"""Offline, deterministic single-account plan. No AWS clients or credentials here."""
import hashlib
import json
import re
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
REGION = 'us-east-1'
STUDIO = 'STUDIO#bella-mujer'
CATALOG, AUDIT, CREATE = (STUDIO + '#' + s for s in ('PROMOTIONS', 'PROMOTION_AUDIT', 'PROMOTION_IDEMPOTENCY'))
ROLES = ('controller', 'probe', 'operator', 'restricted', 'writer')
RESERVE = 15 * 60
SESSION = 4 * 3600


class Stop(Exception):
    """Only fixed diagnostics. Never interpolate service messages or operator input."""


def require(ok, message='control mismatch'):
    if not ok:
        raise Stop(message)


def compact(obj):
    return json.dumps(obj, sort_keys=True, separators=(',', ':'))


def digest(obj):
    return hashlib.sha256(compact(obj).encode()).hexdigest()


def utc(t):
    return datetime.fromtimestamp(t, timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def policy(*statements):
    return {'Version': '2012-10-17', 'Statement': list(statements)}


def tags(mapping):
    return [{'Key': k, 'Value': v} for k, v in mapping.items()]


def manifest(plan, table, run_tags, operator, prior=None):
    binding = dict(clubTableArn=plan.record['clubTableArn'], runId=plan.run,
                   expectedTableId=plan.table_id, expiresAt=plan.record['expiresAt'],
                   table={k: table[k] for k in ('TableArn', 'TableId', 'TableStatus')}, tags=run_tags)
    # Use the reviewed generator and merger for both lifecycles, never load commands from disk.
    script = """
const lab = JSON.parse(require('fs').readFileSync(0, 'utf8'));
const {prepareRehearsal} = require('./backend/dist/bin/prepare-promotion-freeze-rehearsal');
const {promotionFreezePolicy} = require('./backend/dist/src/operations/promotion-freeze');
const m = prepareRehearsal(lab.arn, lab.account, lab.operator, lab.binding);
m.policy = promotionFreezePolicy({tableArn: lab.arn, studioId: 'bella-mujer'}, lab.operator, lab.prior);
process.stdout.write(JSON.stringify(m));
"""
    request = dict(arn=plan.arn, account=plan.account, operator=operator, binding=binding, prior=prior)
    data = json.loads(subprocess.check_output(['node', '-e', script], cwd=ROOT, input=compact(request),
                                              text=True, stderr=subprocess.DEVNULL))
    require(len({x['name'] for x in data['cases']}) == len(data['cases']) == 34, 'manifest changed')
    return data


class Plan:
    def __init__(self, record, cleanup=False):
        self.record = record
        self.account, self.run = record['account'], record['runId']
        self.name = 'bm-freeze-lab-' + self.run
        self.ddb = f'arn:aws:dynamodb:{REGION}:{self.account}:'
        self.arn = self.ddb + 'table/' + self.name
        self.trail = f'arn:aws:cloudtrail:{REGION}:{self.account}:trail/{self.name}'
        self.bucket = f'{self.name}-{self.account}-{REGION}-an'
        self.s3 = 'arn:aws:s3:::' + self.bucket
        self.table_id = None
        self.expiry = datetime.fromisoformat(record['expiresAt']).timestamp()
        self.tags = tags(dict(BMFreezeRun=self.run, BMExpires=record['expiresAt'], BMOwner=record['cleanupOwner']))
        self.role_prefix = f'arn:aws:iam::{self.account}:role/'
        require(set(record) == set('account runId region clubTableArn tableArn expiresAt cleanupOwner '
                                   'sha userId principalArn profile approvalRef costLimitUSD'.split()))
        require(record['region'] == REGION and re.fullmatch('[0-9]{12}', self.account)
                and re.fullmatch('[0-9a-f]{16}', self.run) and record['tableArn'] == self.arn
                and re.fullmatch(re.escape(self.ddb) + r'table/(?!bm-freeze-lab-)[\w.-]{3,255}',
                                 record['clubTableArn'], re.ASCII), 'wrong target')
        require(re.fullmatch('[a-f0-9]{40}', record['sha']) and utc(self.expiry) == record['expiresAt']
                and type(record['costLimitUSD']) in (int, float) and 0.1 <= record['costLimitUSD'] <= 5
                and all(re.fullmatch(r'[\w.-]{1,64}', record[k], re.ASCII)
                        for k in ('profile', 'cleanupOwner', 'approvalRef')), 'invalid approval')
        require(re.fullmatch(f'arn:aws:iam::{self.account}:user/' + r'[\w+=,.@/-]+', record['principalArn'], re.ASCII)
                and re.fullmatch('AIDA[A-Z0-9]{12,}', record['userId']), 'require a pinned IAM user custodian')
        self.check_time(cleanup)
        self.prior = policy(dict(Effect='Deny', Sid='LabPrior', Principal='*',
                                 Action='dynamodb:Scan', Resource=self.arn))
        self.selectors = [dict(Name='OnlyLab', FieldSelectors=[
            dict(Field=k, Equals=[v]) for k, v in [('eventCategory', 'Data'),
                ('resources.type', 'AWS::DynamoDB::Table'), ('resources.ARN', self.arn)]])]
        self.bucket_policy = policy(*[
            dict(Effect='Allow', Principal={'Service': 'cloudtrail.amazonaws.com'}, Resource=self.s3 + suffix,
                 Action=action, Condition={'StringEquals': {'aws:SourceArn': self.trail, **conditions}})
            for action, suffix, conditions in [
                ('s3:GetBucketAcl', '', {}),
                ('s3:PutObject', '/AWSLogs/' + self.account + '/*', {'s3:x-amz-acl': 'bucket-owner-full-control'})]])
        self.grants = {r: self.grant(r) for r in ROLES}

    def check_time(self, cleanup=False):
        require((0 if cleanup else RESERVE) < self.expiry - time.time() <= 86400, 'outside approved window')

    def role_name(self, role):
        require(role in ROLES)
        return self.name + '-' + role

    def trust(self, role):
        return policy(dict(Effect='Allow', Principal={'AWS': self.record['principalArn']}, Action='sts:AssumeRole',
                           Condition={'StringEquals': {'aws:userid': self.record['userId'],
                                                       'sts:RoleSessionName': self.role_name(role)},
                                      'DateLessThan': {'aws:CurrentTime': self.record['expiresAt']}}))

    def grant(self, role):
        require(role in ROLES)
        scope = [self.arn]
        statements = []

        def allow(actions, resource=self.arn, condition=None):
            actions = [a if ':' in a else 'dynamodb:' + a for a in actions.split()]
            statements.append(dict(Effect='Allow', Action=actions, Resource=resource,
                                   Condition={'DateLessThan': {'aws:CurrentTime': self.record['expiresAt']},
                                              **(condition or {})}))

        if role == 'controller':
            allow('CreateTable TagResource DescribeTable DescribeTimeToLive DescribeKinesisStreamingDestination '
                  'ListTagsOfResource GetResourcePolicy PutResourcePolicy DeleteResourcePolicy DeleteTable '
                  'GetItem PutItem DeleteItem Scan')
        elif role in ('probe', 'operator'):
            allow('PutItem UpdateItem DeleteItem BatchWriteItem PartiQLInsert PartiQLUpdate PartiQLDelete')
            if role == 'probe':
                # Start has no job ID yet. Never allow listing, describing or cancelling arbitrary jobs.
                scope.append(self.ddb + 'bulk-operation/*')
                allow('StartBulkOperation', scope[-1])
                allow('BulkPutItems', condition={'StringEquals': {'aws:ResourceTag/BMFreezeRun': self.run}})
                allow('s3:ListBucket', self.s3, {'StringLike': {'s3:prefix': 'in/*'}})
                allow('s3:GetObject', self.s3 + '/in/*')
                allow('s3:PutObject s3:AbortMultipartUpload', self.s3 + '/out/*')
        elif role == 'restricted':
            names = ['pk', 'sk', 'entityType', 'studioId', 'count', 'state', 'reconciledAtISO']
            keys, attrs = 'dynamodb:LeadingKeys', 'dynamodb:Attributes'
            allow('PutItem', condition={
                'ForAllValues:StringEquals': {keys: [CATALOG], attrs: names},
                'Null': {keys: 'false', attrs: 'false', 'dynamodb:EnclosingOperation': 'true'},
                'StringEqualsIfExists': {'dynamodb:ReturnValues': 'NONE'}})
            for name in names:
                statements.append(dict(Effect='Deny', Action='dynamodb:PutItem', Resource=self.arn,
                                       Condition={'ForAllValues:StringNotEquals': {attrs: [name]}}))
            allow('GetItem Query', condition={'ForAllValues:StringEquals': {keys: [CATALOG, AUDIT, CREATE]},
                                              'Null': {keys: 'false'}})
        else:
            # Preserve the deployed writer's conditions verbatim for the experiment.
            for actions, keys in [('GetItem', [CATALOG, CREATE]), ('PutItem', [CATALOG, CREATE, AUDIT]),
                                  ('UpdateItem DeleteItem', [CATALOG])]:
                condition = {'ForAllValues:StringEquals': {'dynamodb:LeadingKeys': keys}}
                if actions != 'GetItem':
                    condition['ForAnyValue:StringEquals'] = {'dynamodb:EnclosingOperation': ['TransactWriteItems']}
                allow(actions, condition=condition)
        # Also fence resource-based grants, including same-account grants to sessions.
        allowed = [a for s in statements if s['Effect'] == 'Allow' for a in s['Action']]
        return policy(*statements,
                      dict(Effect='Deny', NotAction=allowed + ['sts:GetCallerIdentity'], Resource='*'),
                      dict(Effect='Deny', Action='dynamodb:*', NotResource=scope),
                      dict(Effect='Deny', Action='s3:*', NotResource=[self.s3, self.s3 + '/in/*', self.s3 + '/out/*']),
                      dict(Effect='Deny', Action='*', Resource='*',
                           Condition={'DateGreaterThanEquals': {'aws:CurrentTime': self.record['expiresAt']}}))

    def preview(self):
        # Explicit placeholders only in memory. Live always starts with a new Plan and CreateTable receipt.
        self.table_id = '00000000-0000-4000-8000-000000000000'
        table = dict(TableArn=self.arn, TableStatus='ACTIVE', TableId=self.table_id)
        try:
            return dict(mode='OFFLINE ONLY', approval=self.record, digest=digest(self.record), tags=self.tags,
                        grants=self.grants, trust={r: self.trust(r) for r in ROLES}, bucket=self.bucket,
                        bucketPolicy=self.bucket_policy, trail=self.trail, selectors=self.selectors, prior=self.prior,
                        preview=manifest(self, table, self.tags, 'AROAPREVIEW:placeholder'))
        finally:
            self.table_id = None
