"""Offline tests. Fake uses botocore's local API models, never clients or credentials."""
import gzip
import io
import json
import os
import tempfile
import time
import unittest
from functools import cache
from pathlib import Path
from unittest.mock import Mock, patch
from uuid import uuid4

import botocore.session
from botocore import xform_name
from botocore.validate import validate_parameters

from exercise import outcome
from lab import NO_POLICY, ATTRS, SCHEMA
from plan import CATALOG, REGION, ROLES, Plan, Stop, compact, digest, utc
from run import Run, live_guard, private
from resources import START_READS, selector_issue


def approval():
    account = '0' * 12
    run = uuid4().hex[:16]
    prefix = f'arn:aws:dynamodb:{REGION}:{account}:table/'
    return dict(account=account, region=REGION, clubTableArn=prefix + 'SyntheticClub',
                tableArn=prefix + 'bm-freeze-lab-' + run, runId=run, sha='a' * 40, expiresAt=utc(time.time() + 7200),
                principalArn=f'arn:aws:iam::{account}:user/qa', userId='AIDA' + 'A' * 17, profile='synthetic',
                approvalRef='offline', costLimitUSD=1, cleanupOwner='qa')


@cache
def shapes(service):
    model = botocore.session.get_session().get_service_model(service)
    return {xform_name(name): model.operation_model(name) for name in model.operation_names}


class Fake(Run):
    table = None
    bucket_exists = trail_exists = False
    doc = None
    revision = NO_POLICY
    interrupt = fail = accept_frozen_bulk = False

    def __init__(self, plan, directory):
        super().__init__(plan, directory)
        self.roles, self.inline, self.items, self.jobs, self.calls = {}, {}, {}, {}, []

    def pages(self, service, operation, **params):
        validate_parameters(params, shapes(service)[operation].input_shape)
        if operation == 'list_objects_v2' and params['Prefix'].startswith('AWSLogs'):
            yield dict(Contents=[dict(Key=params['Prefix'] + 'events.json.gz')])
        elif operation == 'list_objects_v2' and params['Prefix'] == 'in/' and hasattr(self, 'bulk_item'):
            yield dict(Contents=[dict(Key='in/row.jsonl')])
        elif operation == 'list_bulk_operations':
            yield dict(BulkOperationsSummaryList=list(self.jobs.values()))
        elif operation == 'lookup_events':
            yield dict(Events=[])
        else:
            yield {}

    def aws(self, actor, service, operation, errors=(), **params):
        model = shapes(service)[operation]
        validate_parameters(params, model.input_shape)
        self.calls.append(operation)
        result = self.respond(actor, operation, params)
        if 'Error' in result:
            assert result['Error']['Code'] in errors
        result['ResponseMetadata'] = dict(RequestId=str(uuid4()), HTTPStatusCode=400 if 'Error' in result else 200)
        return result

    def respond(self, actor, op, data):
        p = self.plan
        error = lambda code: dict(Error=dict(Code=code))
        name = data.get('RoleName')
        if op == 'describe_stacks':
            return dict(Stacks=[dict(StackId=f'arn:aws:cloudformation:{REGION}:{p.account}:stack/BellaMujerApiStack/test',
                                     StackStatus='UPDATE_COMPLETE', Outputs=[dict(OutputKey='ClubTableName',
                                                                                  OutputValue='SyntheticClub')])])
        if op == 'create_role':
            self.roles[name] = dict(Arn=p.role_prefix + name, RoleId='AROA' + uuid4().hex.upper(), Tags=data['Tags'],
                                    AssumeRolePolicyDocument=json.loads(data['AssumeRolePolicyDocument']))
        if op in ('create_role', 'get_role'):
            return dict(Role=self.roles[name]) if name in self.roles else error('NoSuchEntity')
        if op == 'put_role_policy':
            self.inline[name] = json.loads(data['PolicyDocument'])
        if op == 'get_role_policy':
            return dict(PolicyDocument=self.inline[name])
        if op == 'list_attached_role_policies':
            return dict(AttachedPolicies=[], IsTruncated=False)
        if op == 'list_role_policies':
            return dict(PolicyNames=['lab'] if name in self.inline else [], IsTruncated=False)
        if op == 'delete_role_policy':
            del self.inline[name]
        if op == 'delete_role':
            del self.roles[name]
        if op == 'create_bucket':
            self.bucket_exists = True
        if op == 'delete_bucket':
            self.bucket_exists = False
        if op == 'head_bucket' and not self.bucket_exists:
            return error('404')
        if op == 'get_bucket_tagging':
            return dict(TagSet=p.tags)
        if op == 'get_public_access_block':
            return dict(PublicAccessBlockConfiguration=dict.fromkeys(range(4), True))
        if op == 'get_bucket_policy':
            return dict(Policy=compact(p.bucket_policy))
        if op == 'create_trail':
            self.trail_exists = True
            return dict(TrailARN=p.trail)
        if op == 'delete_trail':
            self.trail_exists = False
        if op == 'get_trail':
            return dict(Trail=dict(TrailARN=p.trail, S3BucketName=p.bucket, IsMultiRegionTrail=False,
                                   IsOrganizationTrail=False)) if self.trail_exists else error('TrailNotFoundException')
        if op == 'list_tags':
            return dict(ResourceTagList=[dict(TagsList=p.tags)])
        if op == 'get_event_selectors':
            return dict(TrailARN=p.trail, AdvancedEventSelectors=p.selectors)
        if op == 'get_trail_status':
            return dict(IsLogging=True)
        if op == 'get_object' and data['Key'] == 'in/row.jsonl':
            return dict(Body=io.BytesIO((compact(dict(Item=self.bulk_item)) + '\n').encode()))
        if op == 'get_object':
            base = dict(awsRegion=REGION, recipientAccountId=p.account, eventSource='dynamodb.amazonaws.com',
                        resources=[dict(ARN=p.arn)])
            rows = [dict(base, eventID=str(uuid4()), eventName='BulkPutItems',
                         serviceEventDetails=dict(BulkOperationArn=j)) for j in self.jobs]
            for req, r in self.requests.items():
                name = shapes('dynamodb')[r['operation']].name
                rows.append(dict(base, errorCode='AccessDenied' if r['observed'] == 'deny' else '',
                                 requestID=req, eventID=str(uuid4()), userIdentity=dict(principalId=r['actor']),
                                 eventName='StartBulkOperation' if name == 'StartBulkPutItems' else name))
            return dict(Body=io.BytesIO(gzip.compress(compact(dict(Records=rows)).encode())))
        if op == 'create_table':
            self.table = dict(TableName=data['TableName'], TableArn=p.arn, TableId=str(uuid4()), TableStatus='ACTIVE',
                              KeySchema=SCHEMA, AttributeDefinitions=ATTRS, BillingModeSummary=dict(BillingMode='PAY_PER_REQUEST'))
            return dict(TableDescription=self.table)
        if op == 'delete_table':
            self.table = None
            if self.interrupt:
                raise KeyboardInterrupt()
        if op == 'describe_table':
            if data['TableName'] == 'SyntheticClub':
                return dict(Table=dict(TableArn=p.record['clubTableArn']))
            return dict(Table=self.table) if self.table else error('ResourceNotFoundException')
        if op == 'describe_time_to_live':
            return dict(TimeToLiveDescription={'TimeToLiveStatus': 'DISABLED'})
        if op == 'list_tags_of_resource':
            return dict(Tags=p.tags)
        if op == 'get_resource_policy':
            return dict(RevisionId=self.revision, Policy=compact(self.doc)) if self.doc else error('PolicyNotFoundException')
        if op in ('put_resource_policy', 'delete_resource_policy'):
            if data['ExpectedRevisionId'] != self.revision:
                return error('PolicyNotFoundException')
            self.doc = json.loads(data.get('Policy', 'null'))
            new = str(uuid4())
            self.revision = new if self.doc else NO_POLICY
            return dict(RevisionId=new)
        if op == 'scan':
            return error('AccessDeniedException') if self.doc and p.prior['Statement'][0] in self.doc['Statement'] else dict(Count=len(self.items))
        if op == 'get_item':
            return dict(Item=self.items.get(compact(data['Key'])))
        if op == 'describe_bulk_operation':
            return dict(BulkOperationDescription=self.jobs[data['BulkOperationArn']])
        if op == 'put_object':
            self.bulk_item = json.loads(data['Body'])['Item']
        if op == 'start_bulk_put_items':
            if self.doc and self.doc != p.prior and not self.accept_frozen_bulk:
                return dict(Error=dict(Code='AccessDeniedException', Message='explicit deny in a resource policy dynamodb:BulkPutItems'))
            arn = p.ddb + 'bulk-operation/' + str(uuid4())
            self.jobs[arn] = dict(BulkOperationArn=arn, BulkOperationStatus='COMPLETED', ClientToken=data['ClientToken'],
                                  TableDetails=[dict(TableName=p.name, TableId=p.table_id)], ProcessedItemCount=1, FailedItemCount=0)
            self.items[compact(self.bulk_item)] = self.bulk_item
            return dict(BulkOperationDescription=self.jobs[arn])
        if op in ('put_item', 'delete_item', 'update_item', 'batch_write_item', 'transact_write_items',
                  'execute_statement', 'execute_transaction', 'batch_execute_statement'):
            return self.write(actor, op, data)
        return {}

    def write(self, actor, op, data):
        frozen = self.doc and self.doc != self.plan.prior
        if self.fail and frozen:
            raise Stop('synthetic failure')
        writes = []
        if op == 'transact_write_items':
            for entry in data['TransactItems']:
                writes.append(next(iter(entry.items())))
        elif op == 'batch_write_item':
            for entry in data['RequestItems'][self.plan.name]:
                k, v = next(iter(entry.items()))
                writes.append((k.removesuffix('Request'), dict(v, TableName=self.plan.name)))
        elif op.startswith('execute_') or op == 'batch_execute_statement':
            for row in data.get('Statements', data.get('TransactStatements', [data])):
                pk, sk = row['Parameters'][-2:]
                kind = row['Statement'].split()[0].title().replace('Insert', 'Put')
                writes.append((kind, dict(TableName=self.plan.name, Key=dict(pk=pk, sk=sk))))
        else:
            writes = [(op.split('_')[0].title(), data)]
        changes = self.items.copy()
        for kind, row in writes:
            assert row["TableName"] in (self.plan.arn, self.plan.name)
            item = row.get('Item', row.get('Key'))
            pk = item['pk']['S']
            k = compact({s: item[s] for s in ('pk', 'sk')})
            denied = actor == 'writer' and (op != 'transact_write_items' or '#PROMOTION' not in pk)
            if actor == 'restricted' or (actor == 'operator' and frozen):
                denied = op != 'put_item' or pk != CATALOG or len(item) != 7 or 'ReturnValues' in row
            elif frozen:
                denied = denied or '#PROMOTION' in pk or op.startswith(('execute', 'batch'))
            if denied:
                if op == 'batch_execute_statement':
                    return dict(Responses=[dict(Error=dict(Code='AccessDenied')) for _ in writes])
                return dict(Error=dict(Code='AccessDeniedException'))
            if 'ConditionExpression' in row and k in changes:
                return dict(Error=dict(Code='ConditionalCheckFailedException'))
            if kind == 'Delete':
                changes.pop(k, None)
            else:
                changes[k] = dict(item, probe={'S': 'changed'}) if kind == 'Update' else item
        self.items = changes
        return dict(Responses=[{} for _ in writes])


class Tests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / 'run'
        self.plan = Plan(approval())
        self.lab = Fake(self.plan, self.path)
        self.addCleanup(lambda: os.close(self.lab.lock))
        delay = patch('time.sleep')
        delay.start()
        self.addCleanup(delay.stop)

    def test_full_run(self):
        self.lab.execute()
        self.assertFalse(self.lab.roles or self.lab.table or self.lab.bucket_exists or self.lab.trail_exists)
        self.assertEqual(len(self.lab.jobs), 3)
        rows = [json.loads(r) for r in (self.path / 'events.jsonl').read_text().splitlines()]
        self.assertEqual(rows[-1]['kind'], 'cleanup-verified')
        self.assertTrue(self.lab.state['evidenceComplete'])
        self.assertNotIn('evidence-incomplete', [r['kind'] for r in rows])
        self.assertEqual(sum(r['kind'] == 'correlated' for r in rows), len(self.lab.requests))
        for name in (c['name'] for c in self.plan.preview()['preview']['cases']):
            self.assertGreaterEqual(sum(r.get('case') == name and r['kind'] == 'verified' for r in rows), 9)
        for f in self.path.iterdir():
            private(f)
            self.assertNotIn('AccessKey', f.read_text())

    def test_unexpected_frozen_job_drained_before_cleanup(self):
        self.lab.accept_frozen_bulk = True
        with self.assertRaisesRegex(Stop, 'unexpected service result'):
            self.lab.execute()
        self.assertEqual(len(self.lab.jobs), 2)
        self.assertEqual(set(self.lab.state['jobs']), set(self.lab.jobs))
        self.assertFalse(self.lab.roles or self.lab.table or self.lab.doc or self.lab.bucket_exists)

    def test_failure_restores_and_cleans(self):
        self.lab.fail = True
        with self.assertRaisesRegex(Stop, 'synthetic failure'):
            self.lab.execute()
        self.assertFalse(self.lab.roles or self.lab.table or self.lab.doc or self.lab.trail_exists)

    def test_resume_interrupted_cleanup(self):
        self.lab.create_roles()
        self.lab.create_table()
        self.lab.interrupt = True
        with self.assertRaises(KeyboardInterrupt):
            self.lab.cleanup()
        os.close(self.lab.lock)
        with self.assertRaises(Stop):
            Run(Plan(approval()), self.path, True)
        resumed = Run(Plan(self.plan.record), self.path, True)
        self.lab.state, self.lab.lock = resumed.state, resumed.lock
        self.lab.cleanup()
        self.assertFalse(self.lab.roles)
        self.assertEqual(self.lab.calls.count('delete_table'), 1)

    def journal(self):
        return [json.loads(line) for line in (self.path / 'events.jsonl').read_text().splitlines()]

    def interrupt_role_deletion(self, accepted):
        self.lab.create_roles()
        original = self.lab.respond
        name = self.plan.role_name('probe')

        def interrupted(actor, operation, data):
            if operation == 'delete_role' and data['RoleName'] == name:
                if accepted:
                    original(actor, operation, data)
                raise KeyboardInterrupt
            return original(actor, operation, data)

        with patch.object(self.lab, 'respond', interrupted), self.assertRaises(KeyboardInterrupt):
            self.lab.cleanup()
        os.close(self.lab.lock)
        resumed = Run(Plan(self.plan.record), self.path, True)
        self.lab.state, self.lab.lock = resumed.state, resumed.lock
        self.assertEqual(self.lab.state['pending'], 'delete-probe')
        self.assertEqual(name in self.lab.roles, not accepted)
        return name

    def test_resume_role_before_service_acceptance(self):
        self.interrupt_role_deletion(False)
        self.lab.cleanup()
        self.assertFalse(self.lab.roles or self.lab.inline or self.lab.state['pending'])
        self.assertEqual(self.lab.calls.count('delete_role'), 6)

    def test_resume_role_after_service_acceptance(self):
        self.interrupt_role_deletion(True)
        self.lab.cleanup()
        self.assertFalse(self.lab.roles or self.lab.inline or self.lab.state['pending'])
        self.assertEqual(self.lab.calls.count('delete_role'), 5)

    def test_resume_role_rejects_replacement_before_other_deletions(self):
        name = self.interrupt_role_deletion(False)
        self.lab.roles[name]['RoleId'] = 'AROAOTHER'
        self.lab.calls.clear()
        with self.assertRaisesRegex(Stop, 'role drift'):
            self.lab.cleanup()
        self.assertNotIn('delete_role_policy', self.lab.calls)
        self.assertNotIn('delete_role', self.lab.calls)

    def stage_job(self, status):
        self.lab.create_roles()
        self.lab.create_logging()
        self.lab.create_table()
        self.lab.freeze(self.plan.prior, None)
        arn = self.plan.ddb + 'bulk-operation/' + str(uuid4())
        token = str(uuid4())
        self.lab.save(job=arn, bulkToken=token)
        self.lab.jobs[arn] = dict(BulkOperationArn=arn, BulkOperationStatus=status, ClientToken=token,
                                  TableDetails=[dict(TableName=self.plan.name, TableId=self.plan.table_id)])
        return self.lab.jobs[arn]

    def test_terminal_failure_is_recorded_and_cleanup_finishes(self):
        self.stage_job('FAILED')
        self.lab.cleanup()
        self.assertFalse(self.lab.table or self.lab.roles or self.lab.doc or self.lab.bucket_exists or self.lab.trail_exists)
        self.assertTrue(any(r['kind'] == 'terminal' and r['status'] == 'FAILED' for r in self.journal()))
        self.assertEqual(self.journal()[-1]['kind'], 'cleanup-verified')

    def test_terminal_errors_still_fail_execution(self):
        self.stage_job('COMPLETED_WITH_ERRORS')
        with self.assertRaisesRegex(Stop, 'bulk job failed'):
            self.lab.finish_job()
        self.lab.cleanup()
        self.assertFalse(self.lab.table or self.lab.roles)

    def test_active_or_mismatched_job_prevents_teardown(self):
        job = self.stage_job('IN_PROGRESS')
        with self.assertRaisesRegex(Stop, 'job still active'):
            self.lab.cleanup()
        job.update(BulkOperationStatus='CANCELLED', ClientToken='different')
        with self.assertRaisesRegex(Stop, 'job drift'):
            self.lab.cleanup()
        self.assertTrue(self.lab.doc and self.lab.table and self.lab.roles)
        self.assertNotIn('delete_table', self.lab.calls)

    def test_empty_failure_collection_marks_missing_before_teardown(self):
        self.lab.fail = True
        objects = self.lab.objects

        def no_logs(prefix):
            return [] if prefix.startswith('AWSLogs/') else objects(prefix)

        with patch.object(self.lab, 'objects', no_logs), self.assertRaisesRegex(Stop, 'synthetic failure'):
            self.lab.execute()
        rows = self.journal()
        marker = next(r for r in rows if r['kind'] == 'evidence-incomplete')
        self.assertGreater(marker['missingRequests'], 0)
        self.assertGreater(marker['missingJobs'], 0)
        self.assertLess(rows.index(marker), next(i for i, r in enumerate(rows) if r.get('resource') == 'trail'))
        self.assertFalse(self.lab.trail_exists or self.lab.bucket_exists)

    def test_resumed_cleanup_cannot_certify_uncollected_logs(self):
        self.lab.create_logging()
        os.close(self.lab.lock)
        resumed = Run(Plan(self.plan.record), self.path, True)
        self.lab.state, self.lab.lock = resumed.state, resumed.lock
        self.assertEqual(self.journal()[-1]['kind'], 'evidence-incomplete')
        self.lab.cleanup()
        self.assertFalse(self.lab.trail_exists or self.lab.bucket_exists)

    def test_partial_evidence_reports_only_missing_correlations(self):
        self.lab.create_roles()
        self.lab.create_logging()
        self.lab.create_table()
        self.lab.state['jobs'] = ['missing-job']
        self.lab.collect(False)
        marker = self.journal()[-1]
        self.assertEqual(marker['kind'], 'evidence-incomplete')
        self.assertEqual((marker['missingRequests'], marker['missingJobs']), (0, 1))

    def test_wrong_target(self):
        self.lab.create_roles()
        self.lab.create_table()
        self.lab.table['TableId'] = str(uuid4())
        with self.assertRaises(Stop):
            self.lab.cleanup()
        self.assertNotIn('delete_table', self.lab.calls)
        for key, value in [('region', 'us-west-2'), ('tableArn', self.plan.record['clubTableArn']),
                           ('runId', 'bad'), ('expiresAt', utc(time.time() + 90000))]:
            with self.assertRaises(Stop):
                Plan(dict(self.plan.record, **{key: value}))

    def test_wrong_identity_expiry_and_approval(self):
        sts = Mock()
        sts.get_caller_identity.return_value = dict(Account=self.plan.account, Arn=self.plan.record['principalArn'], UserId='wrong')
        self.lab.session = lambda _: dict(sts=sts)
        with self.assertRaisesRegex(Stop, 'STS'):
            self.lab.identity('owner')
        with self.assertRaises(Stop):
            live_guard(self.plan, 'run', 'cleanup-' + digest(self.plan.record))
        self.plan.expiry = time.time() - 1
        with self.assertRaises(Stop):
            self.lab.cleanup()

    def test_drift_is_not_a_denial(self):
        self.lab.create_roles()
        self.lab.create_table()
        self.lab.inline[self.plan.role_name('probe')] = {}
        with self.assertRaisesRegex(Stop, 'grant drift'):
            self.lab.controls('probe')
        self.lab.revision = 'unknown'
        self.lab.doc = self.plan.prior
        with self.assertRaisesRegex(Stop, 'policy drift'):
            self.lab.cleanup()
        self.assertNotIn('delete_table', self.lab.calls)

    def test_plan_grants_and_tag_drift(self):
        for role in ROLES:
            grant = self.plan.grants[role]['Statement']
            for s in grant:
                if s['Effect'] == 'Allow':
                    self.assertNotEqual(s['Resource'], '*')
                    self.assertIn('DateLessThan', s['Condition'])
                    self.assertNotIn(self.plan.record['clubTableArn'], compact(s))
                    self.assertFalse(any(a.startswith(('lambda:', 'iam:', 'sts:')) for a in s['Action']))
            deny, = [s for s in grant if s.get('Action') == 'dynamodb:*']
            self.assertIn(self.plan.arn, deny['NotResource'])
        self.lab.create_roles()
        self.lab.create_table()
        original = self.lab.respond
        def drift(actor, op, params):
            return dict(Tags=[]) if op == 'list_tags_of_resource' else original(actor, op, params)
        self.lab.respond = drift
        with self.assertRaisesRegex(Stop, 'tags changed'):
            self.lab.reset({}, None)
        self.assertNotIn('delete_item', self.lab.calls)

    def test_selector_scope_only_ignores_field_order(self):
        selector, = self.plan.selectors
        fields = selector['FieldSelectors']
        config = dict(TrailARN=self.plan.trail, AdvancedEventSelectors=[selector])
        for changed in (dict(config, TrailARN='other'), dict(config, EventSelectors=[{}]),
                        dict(config, AdvancedEventSelectors=[]),
                        dict(config, AdvancedEventSelectors=[selector, selector])):
            self.assertTrue(selector_issue(changed, self.plan))
        for bad in (dict(selector, Name='other'), dict(selector, Extra=True),
                    dict(selector, FieldSelectors=fields[:-1]),
                    dict(selector, FieldSelectors=fields + fields[:1]),
                    dict(selector, FieldSelectors=fields[:2] + fields[:1]),
                    dict(selector, FieldSelectors=fields[:2] + [dict(fields[2], Equals=['other'])]),
                    dict(selector, FieldSelectors=fields[:2] + [dict(fields[2], StartsWith=['*'])])):
            with self.subTest(selector=bad):
                self.assertTrue(selector_issue(dict(config, AdvancedEventSelectors=[bad]), self.plan))

    def test_reordered_fields_and_delayed_start_do_not_repeat_writes(self):
        original = self.lab.respond
        selector, = self.plan.selectors
        reordered = dict(selector, FieldSelectors=selector['FieldSelectors'][::-1])

        def delayed(actor, op, params):
            if op == 'get_event_selectors':
                return dict(TrailARN=self.plan.trail, AdvancedEventSelectors=[reordered])
            if op == 'get_trail_status':
                return dict(IsLogging=self.lab.calls.count(op) == 3)
            return original(actor, op, params)

        with patch.object(self.lab, 'respond', delayed):
            self.lab.create_logging()
        for op in ('put_event_selectors', 'start_logging'):
            self.assertEqual(self.lab.calls.count(op), 1)
        rows = self.journal()
        self.assertEqual([r['enabled'] for r in rows if r['kind'] == 'logging-status'], [False, False, True])
        self.assertEqual(sum(r.get('reordered', False) for r in rows), 4)
        self.lab.cleanup()

    def assert_logging_stop(self, operation, response, reason, nth=1):
        original = self.lab.respond

        def substituted(actor, op, params):
            if op == operation and self.lab.calls.count(op) >= nth:
                return dict(response)
            return original(actor, op, params)

        with patch.object(self.lab, 'respond', substituted), self.assertRaisesRegex(Stop, reason):
            self.lab.execute()
        self.assertNotIn('create_table', self.lab.calls)
        self.assertFalse(self.lab.roles or self.lab.bucket_exists or self.lab.trail_exists)
        self.assertEqual(self.journal()[-1]['kind'], 'cleanup-verified')

    def test_broader_selector_stops_before_start(self):
        self.assert_logging_stop('get_event_selectors', dict(TrailARN=self.plan.trail, EventSelectors=[{}]),
                                 'unexpected basic selectors')
        self.assertNotIn('start_logging', self.lab.calls)

    def test_wrong_trail_after_start_stops_before_table(self):
        self.assert_logging_stop('get_event_selectors', dict(TrailARN='wrong', AdvancedEventSelectors=self.plan.selectors),
                                 'selector trail mismatch', nth=2)
        self.assertEqual(self.lab.calls.count('start_logging'), 1)

    def test_start_timeout_bounds_reads_and_cleans(self):
        self.assert_logging_stop('get_trail_status', dict(IsLogging=False), 'startup timeout')
        self.assertEqual(self.lab.calls.count('get_trail_status'), START_READS)
        self.assertEqual(self.lab.calls.count('get_event_selectors'), START_READS + 1)
        self.assertEqual(self.lab.calls.count('start_logging'), 1)

    def test_start_delivery_error_is_immediate_and_redacted(self):
        self.assert_logging_stop('get_trail_status', dict(IsLogging=False, LatestDeliveryError='do-not-retain'),
                                 'CloudTrail delivery error')
        self.assertEqual(self.lab.calls.count('get_trail_status'), 1)
        self.assertNotIn('do-not-retain', (self.path / 'events.jsonl').read_text())
        self.assertTrue(any(r.get('deliveryError') and r.get('request') for r in self.journal()))

    def test_malformed_status_is_not_a_retry(self):
        self.assert_logging_stop('get_trail_status', dict(IsLogging='false'), 'invalid CloudTrail logging status')
        self.assertEqual(self.lab.calls.count('get_trail_status'), 1)

    def test_active_logging_loss_is_immediate(self):
        self.lab.create_logging()
        original = self.lab.respond

        def inactive(actor, op, params):
            return dict(IsLogging=False) if op == 'get_trail_status' else original(actor, op, params)

        with patch.object(self.lab, 'respond', inactive), self.assertRaisesRegex(Stop, 'logging stopped'):
            self.lab.check_logging()
        self.assertEqual(self.lab.calls.count('get_trail_status'), 2)
        self.lab.cleanup()

    def test_cloudtrail_mismatch_and_redaction(self):
        self.lab.create_roles()
        self.lab.create_logging()
        self.lab.requests['missing'] = dict(actor='probe', operation='put_item', observed='deny')
        with patch.object(self.lab, 'objects', return_value=[]), self.assertRaisesRegex(Stop, 'incomplete CloudTrail'):
            self.lab.collect(True)
        event = dict(awsRegion=REGION, recipientAccountId=self.plan.account, eventSource='dynamodb.amazonaws.com',
                     eventID='synthetic', requestID='missing', userIdentity=dict(principalId='probe'), eventName='PutItem',
                     resources=[dict(ARN=self.plan.arn)], requestParameters=dict(token='do-not-retain'))
        with self.assertRaisesRegex(Stop, 'unconfirmed denial'):
            self.lab.correlate(event, set(), set())
        self.lab.correlate(dict(event, errorCode='AccessDenied'), set(), set())
        self.assertNotIn('do-not-retain', (self.path / 'events.jsonl').read_text())

    def test_errors_fail_closed(self):
        ok = dict(ResponseMetadata=dict(HTTPStatusCode=200))
        for data in [dict(UnprocessedItems={'table': [1]}), dict(Responses=[{}]),
                     dict(Responses=[{}, dict(Error=dict(Code='AccessDenied'))])]:
            with self.assertRaises(Stop):
                outcome('batch_execute_statement', dict(ok, **data), 2)
        with self.assertRaises(Stop):
            outcome('start_bulk_put_items', dict(Error=dict(Code='AccessDeniedException', Message='S3 failure')))
        self.assertEqual(outcome('put_item', dict(Error=dict(Code='TransactionCanceledException'))), 'error')
        self.lab.intent('bulk-start')
        with self.assertRaises(Stop):
            self.lab.cleanup()


if __name__ == '__main__':
    unittest.main()
