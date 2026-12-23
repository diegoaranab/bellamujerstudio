"""Single-account promotion freeze lab. The default command cannot access AWS."""
import argparse
import fcntl
import json
import os
import stat
import subprocess
import sys
import time
from pathlib import Path

from exercise import Exercise
from lab import NO_POLICY
from plan import ROOT, REGION, RESERVE, SESSION, Plan, Stop, compact, digest, require, utc
from resources import Resources


def private(path):
    info = path.lstat()
    require(info.st_uid == os.getuid() and not info.st_mode & 0o077 and not stat.S_ISLNK(info.st_mode)
            and path.is_absolute() and path.resolve() == path and not path.is_relative_to(ROOT),
            'use private absolute paths outside the checkout')


def flush(file, data):
    file.write(compact(data) + '\n')
    file.flush()
    os.fsync(file.fileno())


class Run(Resources):
    def __init__(self, plan, directory, cleanup=False):
        self.plan, self.directory, self.cleaning = plan, directory, cleanup
        self.sessions, self.requests = {}, {}
        if not cleanup:
            directory.mkdir(mode=0o700)
        private(directory)
        self.lock = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.state = dict(approval=digest(plan.record), start=time.time(), roles={}, pending=None,
                              policy=None, revision=NO_POLICY, table=None)
            if cleanup:
                path = directory / 'state.json'
                private(path)
                self.state = json.loads(path.read_text())
                require(self.state['approval'] == digest(plan.record), 'approval mismatch')
                plan.table_id = self.state['table']
            self.save()
            self.note('cleanup-start' if cleanup else 'start', approval=plan.record)
            if cleanup and self.state.get('trail') and not self.state.get('evidenceComplete'):
                # A new process has no in-memory request list to prove complete correlation.
                self.note('evidence-incomplete', reason='interrupted collection')
        except BaseException:
            os.close(self.lock)
            raise

    def save(self, **updates):
        self.state.update(updates)
        with open(self.directory / 'next', 'w', opener=no_follow) as f:
            flush(f, self.state)
        (self.directory / 'next').replace(self.directory / 'state.json')
        os.fsync(self.lock)

    def intent(self, name):
        require(not self.state['pending'], 'incomplete operation')
        self.save(pending=name)

    def note(self, kind, **fields):
        with open(self.directory / 'events.jsonl', 'a', opener=no_follow) as f:
            flush(f, dict(utc=utc(time.time()), kind=kind, **fields))

    def user_id(self, role):
        if role == 'owner':
            return self.plan.record['userId']
        return self.state['roles'][role] + ':' + self.plan.role_name(role)

    def session(self, role):
        import boto3
        from botocore.config import Config
        p = self.plan
        if role == 'owner' and role in self.sessions and self.sessions[role][1] < time.time() + 300:
            # Refresh only the named custodian login. Never swap test sessions during a hold.
            del self.sessions[role]
        if role not in self.sessions:
            if role == 'owner':
                # Use the named CLI v2 login, never the SDK default credential chain.
                raw = subprocess.check_output(['aws', '--profile', p.record['profile'], '--no-cli-pager',
                                               '--region', REGION, 'configure', 'export-credentials', '--format', 'process'],
                                              stderr=subprocess.DEVNULL)
                creds = json.loads(raw)
                end = datetime_epoch(creds['Expiration'])
                require(creds['SessionToken'] and end > min(time.time() + 300, p.expiry), 'renew temporary login')
            else:
                result = self.aws('owner', 'sts', 'assume_role', RoleArn=p.role_prefix + p.role_name(role),
                                  RoleSessionName=p.role_name(role), DurationSeconds=SESSION)
                require(result['AssumedRoleUser']['AssumedRoleId'] == self.user_id(role))
                creds = result['Credentials']
                end = creds['Expiration'].timestamp()
            session = boto3.Session(aws_access_key_id=creds['AccessKeyId'], aws_secret_access_key=creds['SecretAccessKey'],
                                    aws_session_token=creds['SessionToken'], region_name=REGION)
            config = Config(retries={'total_max_attempts': 1}, ignore_configured_endpoint_urls=True,
                            connect_timeout=5, read_timeout=20, proxies={}, s3={'us_east_1_regional_endpoint': 'regional'})
            services = ['sts', 'dynamodb']
            if role == 'owner':
                services += ['cloudformation', 'iam', 's3', 'cloudtrail']
            clients = {s: session.client(s, config=config) for s in services}
            require('StartBulkPutItems' in clients['dynamodb'].meta.service_model.operation_names, 'SDK too old')
            self.sessions[role] = (clients, end)
        clients, end = self.sessions[role]
        margin = 0 if self.cleaning or role == 'owner' else RESERVE
        require(time.time() < end - margin, 'session cleanup reserve')
        return clients

    def identity(self, role):
        self.plan.check_time(self.cleaning)
        clients = self.session(role)
        identity = clients['sts'].get_caller_identity()
        expected = self.plan.record['principalArn']
        if role != 'owner':
            name = self.plan.role_name(role)
            expected = f'arn:aws:sts::{self.plan.account}:assumed-role/{name}/{name}'
        require(identity['Account'] == self.plan.account and identity['Arn'] == expected
                and identity['UserId'] == self.user_id(role), 'wrong STS identity')
        self.plan.check_time(self.cleaning)
        return clients

    def aws(self, actor, service, operation, errors=(), **params):
        from botocore.exceptions import ClientError
        client = self.identity(actor)[service]
        try:
            return getattr(client, operation)(**params)
        except ClientError as exc:
            if exc.response['Error']['Code'] in errors:
                return exc.response
            # A service rejection is different from a lost response. Leave uncertain intents for review.
            if exc.response['ResponseMetadata']['HTTPStatusCode'] == 400 and operation in (
                    'create_role', 'create_bucket', 'create_trail', 'create_table',
                    'put_resource_policy', 'delete_resource_policy', 'start_bulk_put_items'):
                self.save(pending=None)
            self.note('api-failure', actor=actor, operation=operation,
                      request=exc.response.get('ResponseMetadata', {}).get('RequestId'))
            raise Stop('unexpected AWS error') from None

    def pages(self, service, operation, **params):
        pages = iter(self.identity('owner')[service].get_paginator(operation).paginate(**params))
        while True:
            if self.plan.table_id:
                self.binding()
            self.identity('owner')
            if operation == 'lookup_events':
                time.sleep(0.6)
            page = next(pages, None)
            if page is None:
                break
            yield page

    def preflight(self):
        p = self.plan
        stack, = self.owner('cloudformation', 'describe_stacks', StackName='BellaMujerApiStack')['Stacks']
        name, = [v['OutputValue'] for v in stack['Outputs'] if v['OutputKey'] == 'ClubTableName']
        require(stack['StackId'].startswith(f'arn:aws:cloudformation:{REGION}:{p.account}:stack/BellaMujerApiStack/')
                and stack['StackStatus'] in ('CREATE_COMPLETE', 'UPDATE_COMPLETE')
                and p.ddb + 'table/' + name == p.record['clubTableArn'] != p.arn, 'Club target mismatch')
        require(self.owner('dynamodb', 'describe_table', TableName=name)['Table']['TableArn'] == p.record['clubTableArn'])
        require('Error' in self.owner('dynamodb', 'describe_table', TableName=p.name, errors=['ResourceNotFoundException']),
                'never adopt an existing table')

    def execute(self):
        self.preflight()
        try:
            self.create_roles()
            self.create_logging()
            self.create_table()
            self.idle()
            Exercise(self).run()
            self.collect(True)
        except BaseException as exc:
            self.note('failed', reason=str(exc) if isinstance(exc, Stop) else type(exc).__name__)
            if self.state.get('trail') and self.requests:
                try:
                    self.collect(False)
                except Exception:
                    self.note('evidence-incomplete')
            elif self.state.get('trail'):
                self.note('evidence-incomplete', reason='no tracked requests')
            raise
        finally:
            self.cleanup()


def no_follow(path, flags):
    return os.open(path, flags | os.O_NOFOLLOW, 0o600)


def datetime_epoch(value):
    from datetime import datetime
    return datetime.fromisoformat(value).timestamp()


def live_guard(plan, action, approval):
    require(approval == action + '-' + digest(plan.record), 'explicit action and approval digest required')
    require(not any(k.startswith('AWS_') for k in os.environ), 'start with a clean AWS environment')
    os.environ.update(AWS_IGNORE_CONFIGURED_ENDPOINT_URLS='true', AWS_MAX_ATTEMPTS='1',
                      AWS_EC2_METADATA_DISABLED='true', AWS_CLI_AUTO_PROMPT='off', AWS_PAGER='')
    head = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip()
    require(head == plan.record['sha'] and not subprocess.check_output(
        ['git', 'status', '--porcelain', '--untracked-files=no'], cwd=ROOT), 'reviewed clean HEAD required')
    if action == 'run':
        require(plan.expiry - time.time() >= SESSION, 'reserve the full session for execution and cleanup')
        subprocess.run(['npm', 'run', 'backend:build'], cwd=ROOT, check=True, stdout=subprocess.DEVNULL)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('action', choices=('plan', 'run', 'cleanup'), default='plan', nargs='?')
    parser.add_argument('record', type=Path, nargs='?')
    parser.add_argument('--directory', type=Path)
    parser.add_argument('--authorize')
    args = parser.parse_args()
    try:
        if args.action == 'plan' and not args.record:
            print('OFFLINE ONLY | 34 cases | baseline, freeze, restore | absent, prior, restricted | writer, bulk, audit, cleanup')
            return 0
        private(args.record)
        cleanup = args.action == 'cleanup'
        plan = Plan(json.loads(args.record.read_text()), cleanup)
        if args.action == 'plan':
            print(json.dumps(plan.preview(), indent=2))
            return 0
        require(args.directory and args.directory.is_absolute() and not args.directory.resolve().is_relative_to(ROOT))
        live_guard(plan, args.action, args.authorize)
        lab = Run(plan, args.directory, cleanup)
        if cleanup:
            lab.cleanup()
        else:
            lab.execute()
        print('Cleanup verified. Independent evidence review still required.')
        return 0
    except (Exception, KeyboardInterrupt) as exc:
        print('STOP:', str(exc) if isinstance(exc, Stop) else type(exc).__name__,
              'Inspect the private journal and verify cleanup.', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
