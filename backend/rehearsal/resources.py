"""Custodian-only lab resources and redacted CloudTrail correlations."""
import gzip
import json
import time
from datetime import datetime, timezone

from lab import Table, same_tags
from plan import ROLES, SESSION, Stop, compact, digest, require

LIFECYCLE = {'Rules': [dict(ID='expire', Status='Enabled', Filter={'Prefix': ''},
                            Expiration={'Days': 1}, AbortIncompleteMultipartUpload={'DaysAfterInitiation': 1})]}
START_READS = 13
START_INTERVAL = 5


def selector_issue(config, plan):
    """The three equality tests are conjunctive. Preserve every field and duplicate."""
    if config.get('TrailARN') != plan.trail:
        return 'selector trail mismatch'
    if config.get('EventSelectors', []) != []:
        return 'unexpected basic selectors'
    selectors = config.get('AdvancedEventSelectors')
    if not isinstance(selectors, list) or len(selectors) != 1:
        return 'advanced selector count mismatch'
    actual = selectors[0]
    expected, = plan.selectors
    if not isinstance(actual, dict) or set(actual) != set(expected) or actual['Name'] != expected['Name']:
        return 'advanced selector shape or name mismatch'
    fields = actual['FieldSelectors']
    if not isinstance(fields, list) or sorted(map(compact, fields)) != sorted(map(compact, expected['FieldSelectors'])):
        return 'advanced selector field mismatch'
    return None


class Resources(Table):
    def owner(self, service, operation, **params):
        if self.plan.table_id:
            self.binding()
        return self.aws('owner', service, operation, **params)

    def check_role(self, role, deleting=False):
        p = self.plan
        args = dict(RoleName=p.role_name(role))
        result = self.owner('iam', 'get_role', **args, errors=['NoSuchEntity'] if deleting else [])
        if 'Error' in result:
            return False
        live = result['Role']
        require(live['RoleId'] == self.state['roles'][role] and live['Arn'] == p.role_prefix + args['RoleName']
                and same_tags(live['Tags'], p.tags) and 'PermissionsBoundary' not in live
                and live['AssumeRolePolicyDocument'] == p.trust(role), 'role drift')
        attached = self.owner('iam', 'list_attached_role_policies', **args)
        inline = self.owner('iam', 'list_role_policies', **args)
        require(not attached['AttachedPolicies'] and not attached['IsTruncated'] and not inline['IsTruncated'])
        if inline['PolicyNames'] or not deleting:
            require(inline['PolicyNames'] == ['lab'])
            doc = self.owner('iam', 'get_role_policy', **args, PolicyName='lab')['PolicyDocument']
            require(doc == p.grants[role], 'grant drift')
            if deleting:
                self.owner('iam', 'delete_role_policy', **args, PolicyName='lab')
        return True

    def create_roles(self):
        p = self.plan
        for role in ROLES:
            name = p.role_name(role)
            self.intent('create-' + role)
            reply = self.owner('iam', 'create_role', RoleName=name, Tags=p.tags, MaxSessionDuration=SESSION,
                               AssumeRolePolicyDocument=compact(p.trust(role)))['Role']
            require(reply['Arn'] == p.role_prefix + name)
            self.save(roles={**self.state['roles'], role: reply['RoleId']}, pending=None)
            staged = self.owner('iam', 'get_role', RoleName=name)['Role']
            require(staged['RoleId'] == reply['RoleId'] and same_tags(staged['Tags'], p.tags)
                    and staged['AssumeRolePolicyDocument'] == p.trust(role))
            self.owner('iam', 'put_role_policy', RoleName=name, PolicyName='lab', PolicyDocument=compact(p.grants[role]))
        time.sleep(15)
        for role in ROLES:
            self.check_role(role)
            self.note('verified-role', actor=self.user_id(role), grants=digest(p.grants[role]), trust=digest(p.trust(role)))

    @property
    def bucket(self):
        return dict(Bucket=self.plan.bucket, ExpectedBucketOwner=self.plan.account)

    def check_bucket(self, configured=True):
        p = self.plan
        require(self.state.get('bucket'))
        reply = self.owner('s3', 'get_bucket_tagging', **self.bucket)
        require(same_tags(reply['TagSet'], p.tags), 'bucket drift')
        require('Status' not in self.owner('s3', 'get_bucket_versioning', **self.bucket), 'unexpected versioning')
        if configured:
            block = self.owner('s3', 'get_public_access_block', **self.bucket)['PublicAccessBlockConfiguration']
            require(len(block) == 4 and all(block.values()))
            require(json.loads(self.owner('s3', 'get_bucket_policy', **self.bucket)['Policy']) == p.bucket_policy)

    def check_trail(self):
        p = self.plan
        require(self.state.get('trail'))
        trail = self.owner('cloudtrail', 'get_trail', Name=p.trail)['Trail']
        require(trail['TrailARN'] == p.trail and trail['S3BucketName'] == p.bucket and not trail['IsMultiRegionTrail']
                and not trail['IsOrganizationTrail'] and not trail.get('S3KeyPrefix'), 'trail drift')
        result = self.owner('cloudtrail', 'list_tags', ResourceIdList=[p.trail])
        require(not result.get('NextToken') and len(result['ResourceTagList']) == 1
                and same_tags(result['ResourceTagList'][0]['TagsList'], p.tags), 'trail tags changed')

    def check_selectors(self, phase, attempt):
        self.check_trail()
        config = self.owner('cloudtrail', 'get_event_selectors', TrailName=self.plan.trail)
        issue = selector_issue(config, self.plan)
        if issue or phase != 'active':
            self.note('logging-selectors', phase=phase, attempt=attempt, issue=issue,
                      request=config['ResponseMetadata']['RequestId'],
                      reordered=not issue and config['AdvancedEventSelectors'] != self.plan.selectors)
        if issue:
            raise Stop(issue)

    def check_logging(self, *, starting=False):
        phase = 'startup' if starting else 'active'
        # Only an explicit false immediately after StartLogging can be transient.
        # Check scope and ownership on each read. Never retry a mutation.
        for attempt in range(1, (START_READS if starting else 1) + 1):
            self.check_selectors(phase, attempt)
            status = self.owner('cloudtrail', 'get_trail_status', Name=self.plan.trail)
            enabled = status.get('IsLogging')
            delivery_error = bool(status.get('LatestDeliveryError'))
            if starting or enabled is not True or delivery_error:
                self.note('logging-status', phase=phase, attempt=attempt,
                          request=status['ResponseMetadata']['RequestId'],
                          enabled=enabled if isinstance(enabled, bool) else None,
                          deliveryError=delivery_error)
            require(not delivery_error, 'CloudTrail delivery error')
            require(isinstance(enabled, bool), 'invalid CloudTrail logging status')
            if enabled:
                return
            require(starting, 'CloudTrail logging stopped')
            if attempt < START_READS:
                time.sleep(START_INTERVAL)
        raise Stop('CloudTrail startup timeout')

    def create_logging(self):
        p = self.plan
        self.intent('create-bucket')
        # Account-regional namespace returns a conflict even for an existing owned us-east-1 bucket.
        self.owner('s3', 'create_bucket', Bucket=p.bucket, BucketNamespace='account-regional',
                   CreateBucketConfiguration={'Tags': p.tags})
        self.save(bucket=True, pending=None)
        self.check_bucket(False)
        self.owner('s3', 'put_bucket_lifecycle_configuration', **self.bucket, LifecycleConfiguration=LIFECYCLE)
        self.owner('s3', 'put_bucket_policy', **self.bucket, Policy=compact(p.bucket_policy))
        self.check_bucket()
        self.intent('create-trail')
        result = self.owner('cloudtrail', 'create_trail', Name=p.name, S3BucketName=p.bucket, TagsList=p.tags,
                            IncludeGlobalServiceEvents=False, IsMultiRegionTrail=False)
        require(result['TrailARN'] == p.trail)
        self.save(trail=True, pending=None)
        self.check_trail()
        self.owner('cloudtrail', 'put_event_selectors', TrailName=p.trail, AdvancedEventSelectors=p.selectors)
        self.check_selectors('before-start', 1)
        self.owner('cloudtrail', 'start_logging', Name=p.trail)
        self.check_logging(starting=True)

    def objects(self, prefix):
        return [row['Key'] for page in self.pages('s3', 'list_objects_v2', Prefix=prefix, **self.bucket)
                for row in page.get('Contents', [])]

    def upload(self, key):
        self.check_bucket()
        require(not self.objects('in/'))
        self.owner('s3', 'put_object', **self.bucket, Key='in/row.jsonl', IfNoneMatch='*',
                   Body=(compact({'Item': key}) + '\n').encode(), ServerSideEncryption='AES256')

    def correlate(self, event, seen, jobs):
        p = self.plan
        if (event.get('awsRegion') != p.record['region'] or event.get('recipientAccountId') != p.account
                or event.get('eventSource') != 'dynamodb.amazonaws.com'):
            return
        event_id = event['eventID']
        name = event['eventName']
        target = any(r.get('ARN') == p.arn for r in event.get('resources', []))
        if name == 'BulkPutItems' and target:
            job = event['serviceEventDetails']['BulkOperationArn']
            if job in self.state.get('jobs', []) and job not in jobs:
                jobs.add(job)
                self.note('bulk-event', job=job, eventId=event_id)
        req = event.get('requestID')
        if req not in self.requests or req in seen:
            return
        record = self.requests[req]
        operation = ''.join(s.title() for s in record['operation'].split('_'))
        management = operation in ('StartBulkPutItems', 'PutResourcePolicy', 'DeleteResourcePolicy')
        if operation == 'StartBulkPutItems':
            operation = 'StartBulkOperation'
        require(name == operation and event['userIdentity']['principalId'] == record['actor']
                and (management or target), 'CloudTrail mismatch')
        seen.add(req)
        error = event.get('errorCode', '').split('.')[-1]
        if record['observed'] == 'success':
            require(not error, 'unexpected CloudTrail error')
        if record['observed'] == 'deny' and operation != 'BatchExecuteStatement':
            require(error in ('AccessDenied', 'AccessDeniedException'), 'unconfirmed denial')
        self.note('correlated', request=req, eventId=event_id, error=bool(error))

    def collect(self, complete):
        seen, jobs, loaded = set(), set(), set()
        for _ in range(30 if complete else 1):
            self.check_bucket()
            for file in self.objects('AWSLogs/' + self.plan.account + '/CloudTrail/'):
                if file in loaded or not file.endswith('.json.gz'):
                    continue
                with self.owner('s3', 'get_object', Key=file, **self.bucket)['Body'] as body:
                    for event in json.loads(gzip.decompress(body.read()))['Records']:
                        self.correlate(event, seen, jobs)
                loaded.add(file)
            for event_name in ('PutResourcePolicy', 'DeleteResourcePolicy', 'StartBulkOperation'):
                for page in self.pages('cloudtrail', 'lookup_events',
                                       StartTime=datetime.fromtimestamp(self.state['start'], timezone.utc),
                                       LookupAttributes=[dict(AttributeKey='EventName', AttributeValue=event_name)]):
                    for row in page['Events']:
                        self.correlate(json.loads(row['CloudTrailEvent']), seen, jobs)
            expected_jobs = set(self.state.get('jobs', []))
            if self.state.get('job'):
                expected_jobs.add(self.state['job'])
            if seen == self.requests.keys() and jobs == expected_jobs:
                if complete:
                    self.save(evidenceComplete=True)
                return
            if not complete:
                self.note('evidence-incomplete', missingRequests=len(self.requests.keys() - seen),
                          missingJobs=len(expected_jobs - jobs))
                return
            time.sleep(30)
        self.note('evidence-incomplete', missingRequests=len(self.requests.keys() - seen),
                  missingJobs=len(expected_jobs - jobs))
        raise Stop('incomplete CloudTrail evidence')

    def drop_logging(self):
        p = self.plan
        if self.state.get('trail'):
            if self.state['pending'] != 'delete-trail':
                self.check_trail()
                self.owner('cloudtrail', 'stop_logging', Name=p.trail)
                self.check_trail()
                self.intent('delete-trail')
                self.owner('cloudtrail', 'delete_trail', Name=p.trail)
            require('Error' in self.owner('cloudtrail', 'get_trail', Name=p.trail, errors=['TrailNotFoundException']))
            self.save(trail=False, pending=None)
            self.note('absent', resource='trail')
        if self.state.get('bucket'):
            if self.state['pending'] != 'delete-bucket':
                self.check_bucket(False)
                for page in self.pages('s3', 'list_multipart_uploads', **self.bucket):
                    require(not page.get('Uploads'), 'unresolved multipart upload')
                for key in self.objects(''):
                    require(key.startswith(('AWSLogs/' + p.account + '/', 'out/')) or key == 'in/row.jsonl',
                            'unexpected object')
                    self.check_bucket(False)
                    self.owner('s3', 'delete_object', Key=key, **self.bucket)
                for page in self.pages('s3', 'list_object_versions', **self.bucket):
                    require(not page.get('Versions') and not page.get('DeleteMarkers'), 'bucket not empty')
                self.check_bucket(False)
                self.intent('delete-bucket')
                self.owner('s3', 'delete_bucket', **self.bucket)
            require('Error' in self.owner('s3', 'head_bucket', Bucket=p.bucket, errors=['404']))
            self.save(bucket=False, pending=None)
            self.note('absent', resource='bucket')

    def cleanup(self):
        self.cleaning = True
        self.plan.check_time(True)
        pending = self.state['pending']
        require(not pending or pending in {'delete-bucket', 'delete-trail', 'delete-table',
                                           *('delete-' + r for r in ROLES)},
                'unresolved operation needs owner review')
        roles = list(self.state['roles'])
        # The journal sorts dictionary keys. Resume the exact outstanding deletion first.
        if pending and pending.removeprefix('delete-') in ROLES:
            first = pending.removeprefix('delete-')
            require(first in roles and not any(self.state.get(k) for k in ('table', 'trail', 'bucket', 'job')),
                    'inconsistent role deletion state')
            roles.remove(first)
            roles.insert(0, first)
        self.drop_table()
        self.drop_logging()
        for role in roles:
            args = dict(RoleName=self.plan.role_name(role))
            if self.check_role(role, deleting=True):
                if self.state['pending'] != 'delete-' + role:
                    self.intent('delete-' + role)
                self.owner('iam', 'delete_role', **args)
            require('Error' in self.owner('iam', 'get_role', **args, errors=['NoSuchEntity']))
            self.save(roles={r: v for r, v in self.state['roles'].items() if r != role}, pending=None)
            self.note('absent', resource=role)
        self.note('cleanup-verified')
