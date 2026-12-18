#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { DescribeTableCommand, DescribeTimeToLiveCommand, DynamoDBClient, GetResourcePolicyCommand } from '@aws-sdk/client-dynamodb';
import { DynamoClubPersistence } from '../src/club/club-persistence';
import { ReconciliationError, verifyPromotionFreezePolicy } from '../src/operations/promotion-freeze';
import {
  parseReconciliationOptions, ReconciliationOptions, runPromotionReconciliation, verifyDrainRecord
} from '../src/operations/promotion-reconciliation';

interface ProfileCredentials {
  AccessKeyId: string;
  SecretAccessKey: string;
  SessionToken?: string;
  Expiration?: string;
}

const baseAwsEnvironment = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('AWS_'))),
  AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true'
};

function readAws<T>(stage: string, args: string[], env: NodeJS.ProcessEnv): T {
  try {
    return JSON.parse(execFileSync('aws', ['--no-cli-pager', '--output', 'json', ...args], {
      env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000
    })) as T;
  } catch {
    throw new ReconciliationError(`AWS verification failed at ${stage}`);
  }
}

async function connect(options: ReconciliationOptions) {
  const { target } = options;
  const profile = readAws<ProfileCredentials>('credential resolution', ['--profile', options.profile, '--region', target.region,
    'configure', 'export-credentials', '--format', 'process'], baseAwsEnvironment);
  const expiration = profile.Expiration ? new Date(profile.Expiration) : undefined;
  if (!profile.AccessKeyId || !profile.SecretAccessKey || (expiration && !(expiration.getTime() > Date.now()))) {
    throw new ReconciliationError('Profile credentials are missing or invalid');
  }
  const awsEnvironment = {
    ...baseAwsEnvironment, AWS_ACCESS_KEY_ID: profile.AccessKeyId, AWS_SECRET_ACCESS_KEY: profile.SecretAccessKey,
    ...(profile.SessionToken ? { AWS_SESSION_TOKEN: profile.SessionToken } : {})
  };
  const aws = <T>(stage: string, ...args: string[]) => readAws<T>(stage, ['--region', target.region, ...args], awsEnvironment);
  const identity = aws<{ Account: string; UserId: string; Arn: string }>('caller identity', 'sts', 'get-caller-identity');
  if (identity.Account !== target.account || identity.UserId !== options.drain.operatorUserId ||
      !(identity.Arn?.startsWith(`arn:aws:iam::${target.account}:user/`) ||
        identity.Arn?.startsWith(`arn:aws:sts::${target.account}:assumed-role/`))) {
    throw new ReconciliationError('Profile identity does not match the target account or is not a dedicated operator');
  }
  const client = new DynamoDBClient({
    region: target.region, maxAttempts: 1,
    endpoint: `https://dynamodb.${target.region}.amazonaws.com`,
    credentials: { accessKeyId: profile.AccessKeyId, secretAccessKey: profile.SecretAccessKey,
      sessionToken: profile.SessionToken, expiration }
  });
  return { aws, client, operatorUserId: identity.UserId };
}

type ReadAws = <T>(stage: string, ...args: string[]) => T;

export async function verifyLiveFreeze(options: ReconciliationOptions, aws: ReadAws, client: DynamoDBClient, operatorUserId: string) {
  const { target, freezeRevision, drain } = options;
  verifyDrainRecord(options);
  if (operatorUserId !== drain.operatorUserId) throw new ReconciliationError('Operator differs from the drain record');
  const stack = aws<{ StackId: string; StackStatus: string; ClubTableName?: string; ApiUrl?: string }>(
    'CloudFormation stack', 'cloudformation', 'describe-stacks', '--stack-name', target.stackArn,
    '--query', 'Stacks[0].{StackId:StackId,StackStatus:StackStatus,ClubTableName:Outputs[?OutputKey==`ClubTableName`].OutputValue | [0],ApiUrl:Outputs[?OutputKey==`ApiUrl`].OutputValue | [0]}'
  );
  if (stack.StackId !== target.stackArn || stack.ClubTableName !== target.tableName ||
      !['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'].includes(stack.StackStatus)) {
    throw new ReconciliationError('CloudFormation target is inconsistent or not stable');
  }
  const resources = aws<{ LogicalResourceId: string; PhysicalResourceId: string; ResourceType: string }[]>(
    'CloudFormation resources', 'cloudformation', 'list-stack-resources', '--stack-name', target.stackArn,
    '--query', 'StackResourceSummaries'
  );
  const identify = (prefix: string, type: string) => {
    const matches = resources.filter((resource) => resource.ResourceType === type &&
      resource.LogicalResourceId.startsWith(prefix));
    if (matches.length !== 1 || !matches[0].PhysicalResourceId) {
      throw new ReconciliationError('CloudFormation resource identity is ambiguous');
    }
    return matches[0].PhysicalResourceId;
  };
  const apiId = identify('BellaMujerHttpApi', 'AWS::ApiGatewayV2::Api');
  const writerName = identify('AdminClubPromotionMutationsFunction', 'AWS::Lambda::Function');
  const writerArn = `arn:aws:lambda:${target.region}:${target.account}:function:${writerName}`;
  if (writerArn !== drain.writerArn || identify('ClubTable', 'AWS::DynamoDB::Table') !== target.tableName ||
      stack.ApiUrl !== `https://${apiId}.execute-api.${target.region}.amazonaws.com`) {
    throw new ReconciliationError('Stack outputs and physical resources disagree');
  }
  const writer = aws<{ FunctionArn: string; Timeout: number; RevisionId: string; Table: string; Studio: string; State: string; LastUpdateStatus: string }>(
    'writer configuration', 'lambda', 'get-function-configuration', '--function-name', writerArn, '--query',
    '{FunctionArn:FunctionArn,Timeout:Timeout,RevisionId:RevisionId,Table:Environment.Variables.CLUB_TABLE_NAME,Studio:Environment.Variables.CLUB_STUDIO_ID,State:State,LastUpdateStatus:LastUpdateStatus}'
  );
  const concurrency = aws<{ ReservedConcurrentExecutions?: number }>(
    'writer concurrency', 'lambda', 'get-function-concurrency', '--function-name', writerArn
  );
  if (writer.FunctionArn !== writerArn || writer.Table !== target.tableName || writer.Studio !== target.studioId ||
      writer.RevisionId !== drain.writerRevision || !Number.isInteger(writer.Timeout) ||
      writer.Timeout < 1 || writer.Timeout > drain.maxWriterTimeoutSeconds ||
      writer.State !== 'Active' || writer.LastUpdateStatus !== 'Successful' || concurrency.ReservedConcurrentExecutions !== 0) {
    throw new ReconciliationError('Writer target is inconsistent, updating or not throttled to zero');
  }
  const routes = aws<{ RouteKey: string; Target: string }[]>('HTTP API routes', 'apigatewayv2', 'get-routes',
    '--api-id', apiId, '--query', 'Items[].{RouteKey:RouteKey,Target:Target}');
  const integrations = aws<{ IntegrationId: string; IntegrationType: string; IntegrationUri: string }[]>(
    'HTTP API integrations', 'apigatewayv2', 'get-integrations', '--api-id', apiId,
    '--query', 'Items[].{IntegrationId:IntegrationId,IntegrationType:IntegrationType,IntegrationUri:IntegrationUri}');
  const reader = (key: string, prefix: string) => {
    const route = routes.find(({ RouteKey }) => RouteKey === key);
    const name = identify(prefix, 'AWS::Lambda::Function');
    return integrations.some(({ IntegrationId, IntegrationUri }) =>
      route?.Target === 'integrations/' + IntegrationId &&
      IntegrationUri === `arn:aws:lambda:${target.region}:${target.account}:function:${name}`);
  };
  if (!Array.isArray(routes) || !Array.isArray(integrations) ||
      routes.some(({ RouteKey: key }) => !key || key === '$default' || key.includes('+}') ||
        (/\/promotions(?:\b|\/)/.test(key) && !key.startsWith('GET '))) ||
      integrations.some(({ IntegrationId, IntegrationType, IntegrationUri }) => !IntegrationId ||
        IntegrationType !== 'AWS_PROXY' || !IntegrationUri || IntegrationUri.includes(writerArn)) ||
      !reader('GET /admin/club/promotions', 'AdminClubPromotionsFunction') ||
      !reader('GET /admin/club/promotions/{promotionId}', 'AdminClubPromotionsFunction') ||
      !reader('GET /club/me/promotions', 'MemberClubPromotionsFunction')) {
    throw new ReconciliationError('HTTP API promotion readers or dormant writer exposure differ from the required baseline');
  }
  const { Table: table } = await client.send(new DescribeTableCommand({ TableName: target.tableArn }));
  if (table?.TableArn !== target.tableArn || table.TableId !== drain.tableId ||
      table.TableStatus !== 'ACTIVE' || table.Replicas?.length || table.GlobalTableVersion ||
      table.LocalSecondaryIndexes?.length || table.GlobalSecondaryIndexes?.length ||
      table.KeySchema?.length !== 2 || table.AttributeDefinitions?.length !== 2 ||
      !['pk', 'sk'].every((name, i) => table.KeySchema?.some((key) =>
        key.AttributeName === name && key.KeyType === (i === 0 ? 'HASH' : 'RANGE')) &&
        table.AttributeDefinitions?.some((attr) => attr.AttributeName === name && attr.AttributeType === 'S'))) {
    throw new ReconciliationError('Club table identity, state or replication differs from the required baseline');
  }
  const ttl = await client.send(new DescribeTimeToLiveCommand({ TableName: target.tableArn }));
  if (ttl.TimeToLiveDescription?.TimeToLiveStatus !== 'DISABLED') {
    throw new ReconciliationError('Club table has an unverified background expiry path');
  }
  const policy = await client.send(new GetResourcePolicyCommand({ ResourceArn: target.tableArn }));
  if (!policy.Policy || policy.RevisionId !== freezeRevision) {
    throw new ReconciliationError('Live Club table freeze revision does not match the drained revision');
  }
  verifyPromotionFreezePolicy(JSON.parse(policy.Policy), target, operatorUserId, drain.priorPolicy);
  verifyDrainRecord(options); // The window must still be open after control-plane reads.
}

async function main() {
  const options = parseReconciliationOptions(process.argv.slice(2));
  const { client, aws, operatorUserId } = await connect(options);
  try {
    // Use the verified full ARN on the data plane as well as on the control plane.
    const persistence = Object.assign(new DynamoClubPersistence(client, options.target.tableArn), { now: () => new Date() });
    const evidence = await runPromotionReconciliation(options, persistence,
      () => verifyLiveFreeze(options, aws, client, operatorUserId));
    console.log(JSON.stringify({ ...options.target, change: options.change, freezeRevision: options.freezeRevision,
      drainedAtISO: options.drainedAtISO, ...evidence }));
  } finally {
    client.destroy();
  }
}

if (require.main === module) {
  main().catch((error: unknown) => {
    // Do not emit CLI stderr, DynamoDB rows, request parameters, or credentials.
    console.error(error instanceof ReconciliationError ? error.message :
      'Promotion reconciliation stopped during AWS access or canonical catalog/capacity validation. Keep the write freeze in place.');
    process.exitCode = 1;
  });
}
