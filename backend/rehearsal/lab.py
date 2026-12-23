"""DynamoDB control loop. All item and policy calls go through the pinned controller binding."""
import json
import re
import time
from uuid import uuid4

from exercise import outcome
from plan import Stop, compact, digest, require

SCHEMA = [dict(AttributeName=k, KeyType=t) for k, t in [('pk', 'HASH'), ('sk', 'RANGE')]]
ATTRS = [dict(AttributeName=k, AttributeType='S') for k in ('pk', 'sk')]
NO_POLICY = 'NO_POLICY'


class Table:
    def create_table(self):
        p = self.plan
        self.intent('create-table')
        table = self.aws('controller', 'dynamodb', 'create_table', TableName=p.name, Tags=p.tags,
                         BillingMode='PAY_PER_REQUEST', KeySchema=SCHEMA, AttributeDefinitions=ATTRS)['TableDescription']
        require(table['TableArn'] == p.arn and re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}',
                                                          table['TableId']), 'invalid creation receipt')
        p.table_id = table['TableId']
        self.save(table=p.table_id, pending=None)
        self.note('created', tableId=p.table_id)
        for _ in range(60):
            time.sleep(2)
            if self.describe()['TableStatus'] == 'ACTIVE':
                break
        self.binding()
        self.stable()
        self.scan(False)

    def describe(self):
        p = self.plan
        t = self.aws('controller', 'dynamodb', 'describe_table', TableName=p.arn)['Table']
        require(p.table_id and t['TableId'] == p.table_id and t['TableArn'] == p.arn and t['TableName'] == p.name,
                'table identity changed')
        return t

    def binding(self):
        p = self.plan
        t = self.describe()
        require(t['TableStatus'] == 'ACTIVE' and t['BillingModeSummary']['BillingMode'] == 'PAY_PER_REQUEST'
                and t['KeySchema'] == SCHEMA and sorted(t['AttributeDefinitions'], key=lambda a: a['AttributeName']) == ATTRS
                and not any(t.get(k) for k in ('Replicas', 'GlobalSecondaryIndexes', 'LocalSecondaryIndexes',
                                               'LatestStreamArn', 'VectorIndexes', 'GlobalTableVersion',
                                               'DeletionProtectionEnabled', 'RestoreSummary'))
                and not t.get('StreamSpecification', {}).get('StreamEnabled'), 'table configuration changed')
        reply = self.aws('controller', 'dynamodb', 'list_tags_of_resource', ResourceArn=p.arn)
        require(not reply.get('NextToken') and same_tags(reply['Tags'], p.tags), 'table tags changed')
        return t, reply['Tags']

    def request(self, operation, actor='controller', **params):
        self.binding()
        return self.aws(actor, 'dynamodb', operation, **params)

    def current(self):
        reply = self.request('get_resource_policy', ResourceArn=self.plan.arn, errors=['PolicyNotFoundException'])
        if 'Error' in reply:
            return NO_POLICY, None
        return reply['RevisionId'], json.loads(reply['Policy'])

    def check_policy(self):
        require(self.current() == (self.state['revision'], self.state['policy']), 'policy drift')

    def stable(self):
        for _ in range(2):
            time.sleep(2)
            self.check_policy()
            self.note('readback', revision=self.state['revision'])

    def controls(self, actor):
        self.check_role(actor)
        self.check_policy()
        ttl = self.request('describe_time_to_live', TableName=self.plan.arn)
        streams = self.request('describe_kinesis_streaming_destination', TableName=self.plan.arn)
        require(ttl['TimeToLiveDescription']['TimeToLiveStatus'] == 'DISABLED'
                and not streams.get('KinesisDataStreamDestinations'), 'unexpected background writes')
        self.check_logging()

    def change(self, doc, stale=None):
        time.sleep(max(0, self.state.get('changed', 0) + 16 - time.time()))
        self.stable()
        self.check_role('controller')
        revision = self.state['revision']
        args = dict(ResourceArn=self.plan.arn, ExpectedRevisionId=stale or revision)
        op = 'delete_resource_policy' if doc is None else 'put_resource_policy'
        if doc is not None:
            args['Policy'] = compact(doc)
        self.intent(op)
        reply = self.request(op, errors=['PolicyNotFoundException'], **args)
        self.track('controller', op, reply, 'stale' if stale else 'success')
        if stale:
            require(stale != revision and outcome(op, reply) == 'stale', 'stale revision accepted')
            self.save(pending=None)
        else:
            new = reply['RevisionId']
            require(isinstance(new, str) and new and new not in (NO_POLICY, revision), 'invalid revision')
            self.save(policy=doc, revision=new if doc else NO_POLICY, pending=None, changed=time.time())
            self.note('changed', revision=new, previous=revision, policy=digest(doc))
            time.sleep(16)
        self.stable()

    def freeze(self, doc, prior):
        require(self.state['policy'] == prior)
        self.save(prior=prior, frozen=True)
        old = self.state['revision']
        self.change(doc)
        # A different harmless deny, followed by a stale attempt at actual restoration.
        control = dict(self.plan.prior['Statement'][0], Sid='StaleControl')
        self.change(dict(self.plan.prior, Statement=[control]), stale=old)
        if prior:
            self.scan(True)
            self.change(prior, stale=old)

    def restore(self):
        if self.state.get('frozen'):
            prior = self.state['prior']
            require(prior in (None, self.plan.prior))
            if self.state['policy'] != prior:
                self.change(prior)
            self.stable()
            self.save(frozen=False)
            if prior:
                self.scan(True)

    def scan(self, denied):
        reply = self.attempt('controller', 'prior-scan', 'scan',
                             dict(TableName=self.plan.name, ConsistentRead=True, Select='COUNT'),
                             'deny' if denied else 'success')
        if not denied:
            require(reply['Count'] == 0 and 'LastEvaluatedKey' not in reply, 'unexpected table contents')

    def get(self, key):
        return self.request('get_item', TableName=self.plan.arn, Key=key, ConsistentRead=True).get('Item')

    def reset(self, key, item):
        self.check_policy()
        require(self.state['policy'] in (None, self.plan.prior), 'reset while frozen')
        if item:
            self.request('put_item', TableName=self.plan.arn, Item=item)
        else:
            self.request('delete_item', TableName=self.plan.arn, Key=key)
        require(self.get(key) == item, 'fixture mismatch')

    def track(self, actor, op, reply, expected, case=None, count=0):
        req = reply['ResponseMetadata']['RequestId']
        observed = outcome(op, reply, count)
        record = dict(request=req, actor=self.user_id(actor), operation=op, expected=expected,
                      observed=observed, case=case, revision=self.state['revision'])
        self.note('attempt', **record)
        self.requests[req] = record
        require(observed == expected, 'unexpected service result')

    def attempt(self, actor, case, op, params, expected):
        self.check_policy()
        reply = self.request(op, actor, errors=['AccessDeniedException', 'ConditionalCheckFailedException'], **params)
        self.track(actor, op, reply, expected, case, len(params.get('Statements', [])))
        return reply

    def bulk(self, key, held):
        p = self.plan
        self.controls('probe')
        self.check_bucket()
        require(self.objects('in/') == ['in/row.jsonl'], 'unexpected bulk input')
        with self.owner('s3', 'get_object', **self.bucket, Key='in/row.jsonl')['Body'] as body:
            expected = (compact({'Item': key}) + '\n').encode()
            require(body.read(len(expected) + 1) == expected, 'bulk input changed')
        require(self.get(key) is None)
        token = str(uuid4())
        target = dict(S3Bucket=p.bucket, S3BucketOwner=p.account)
        require(not self.objects('out/' + token + '/'))
        self.check_policy()
        self.save(bulkToken=token)
        self.intent('bulk-start')
        reply = self.request('start_bulk_put_items', 'probe', errors=['AccessDeniedException'],
            ClientToken=token, TableName=p.name, PerformanceTier='STANDARD',
            InputS3Configuration=dict(target, S3KeyPrefix='in/', InputFormat='DYNAMODB_JSON', InputCompressionType='NONE'),
            OutputS3Configuration=dict(target, S3KeyPrefix='out/' + token + '/', OutputType=['ERROR']))
        # Persist even a forbidden acceptance before classifying the control. Cleanup must drain it.
        if 'Error' in reply:
            self.save(pending=None)
        else:
            arn = reply['BulkOperationDescription']['BulkOperationArn']
            require(re.fullmatch(re.escape(p.ddb) + 'bulk-operation/[A-Za-z0-9-]+', arn))
            self.save(job=arn, pending=None)
        self.track('probe', 'start_bulk_put_items', reply, 'deny' if held else 'success', 'bulk')
        if not held:
            self.finish_job()
        self.idle()
        require(self.get(key) == (None if held else key), 'bulk result mismatch')
        self.controls('probe')
        if not held:
            self.reset(key, None)

    def idle(self):
        # Read-only custodian inventory. List has no table filter. Never grant List/Cancel to lab roles.
        self.binding()
        for page in self.pages('dynamodb', 'list_bulk_operations'):
            require(all(j['BulkOperationStatus'] in ('CANCELLED', 'COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED')
                        for j in page['BulkOperationsSummaryList']), 'outstanding regional job')

    def finish_job(self, *, drain_only=False):
        arn = self.state['job']
        for _ in range(120):
            self.binding()
            result = self.aws('owner', 'dynamodb', 'describe_bulk_operation', BulkOperationArn=arn)
            job = result['BulkOperationDescription']
            require(job['BulkOperationArn'] == arn and job['ClientToken'] == self.state['bulkToken']
                    and len(job['TableDetails']) == 1 and job['TableDetails'][0]['TableId'] == self.plan.table_id
                    and job['TableDetails'][0]['TableName'] in (self.plan.name, self.plan.arn), 'job drift')
            status = job['BulkOperationStatus']
            if status in ('COMPLETED', 'COMPLETED_WITH_ERRORS', 'CANCELLED', 'FAILED'):
                success = status == 'COMPLETED' and job.get('ProcessedItemCount') == 1 and job.get('FailedItemCount') == 0
                self.note('terminal', job=arn, status=status, success=success)
                self.save(job=None, jobs=self.state.get('jobs', []) + [arn])
                # A terminal failure fails the exercise but cannot keep writing during teardown.
                if not drain_only:
                    require(success, 'bulk job failed')
                return
            time.sleep(5)
        raise Stop('job still active')

    def drop_table(self):
        if not self.plan.table_id:
            return
        if self.state.get('job'):
            self.finish_job(drain_only=True)
        if self.state['pending'] != 'delete-table':
            self.check_role('controller')
            self.idle()
            self.restore()
            if self.state['policy'] == self.plan.prior:
                self.change(None)
            self.stable()
            require(self.state['policy'] is None)
            self.intent('delete-table')
            self.request('delete_table', TableName=self.plan.arn)
        for _ in range(60):
            t = self.aws('controller', 'dynamodb', 'describe_table', TableName=self.plan.arn,
                         errors=['ResourceNotFoundException'])
            if 'Error' in t:
                self.note('absent', resource='table', tableId=self.plan.table_id)
                self.save(table=None, pending=None)
                self.plan.table_id = None
                return
            require(t['Table']['TableId'] == self.plan.table_id and t['Table']['TableStatus'] == 'DELETING',
                    'uncertain table deletion')
            time.sleep(2)
        raise Stop('table deletion incomplete')


def same_tags(actual, expected):
    return sorted(actual, key=compact) == sorted(expected, key=compact)
