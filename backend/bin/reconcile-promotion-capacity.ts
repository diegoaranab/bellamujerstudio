#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { DescribeTableCommand, DescribeTimeToLiveCommand, DynamoDBClient, GetResourcePolicyCommand } from '@aws-sdk/client-dynamodb';
import { DynamoClubPersistence } from '../src/club/club-persistence';
import {
  parseReconciliationOptions, ReconciliationError, ReconciliationOptions, runPromotionReconciliation,
  verifyPromotionFreezePolicy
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
  if (!profile.AccessKeyId || !profile.SecretAccessKey || (expiration && !Number.isFinite(expiration.getTime()))) {
    throw new ReconciliationError('Profile credentials are missing or invalid');
  }
  const awsEnvironment = {
    ...baseAwsEnvironment, AWS_ACCESS_KEY_ID: profile.AccessKeyId, AWS_SECRET_ACCESS_KEY: profile.SecretAccessKey,
    ...(profile.SessionToken ? { AWS_SESSION_TOKEN: profile.SessionToken } : {})
  };
  const aws = <T>(stage: string, ...args: string[]) => readAws<T>(stage, ['--region', target.region, ...args], awsEnvironment);
  const identity = aws<{ Account: string; UserId: string; Arn: string }>('caller identity', 'sts', 'get-caller-identity');
  if (identity.Account !== target.account || !/^[A-Za-z0-9_+=,.@:-]{1,160}$/.test(identity.UserId) ||
      !identity.Arn || identity.Arn.endsWith(':root')) {
    throw new ReconciliationError('Profile identity does not match the target account or is not a dedicated operator');
  }
  const client = new DynamoDBClient({
    region: target.region,
    endpoint: `https://dynamodb.${target.region}.amazonaws.com`,
    credentials: { accessKeyId: profile.AccessKeyId, secretAccessKey: profile.SecretAccessKey,
      sessionToken: profile.SessionToken, expiration }
  });
  return { aws, client, operatorUserId: identity.UserId };
}

type ReadAws = <T>(stage: string, ...args: string[]) => T;

export async function verifyLiveFreeze(options: ReconciliationOptions, aws: ReadAws, client: DynamoDBClient, operatorUserId: string) {
  const { target, freezeRevision } = options;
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
  if (identify('ClubTable', 'AWS::DynamoDB::Table') !== target.tableName ||
      stack.ApiUrl !== `https://${apiId}.execute-api.${target.region}.amazonaws.com`) {
    throw new ReconciliationError('Stack outputs and physical resources disagree');
  }
  const writer = aws<{ FunctionArn: string; Table: string; Studio: string; State: string; LastUpdateStatus: string }>(
    'writer configuration', 'lambda', 'get-function-configuration', '--function-name', writerArn, '--query',
    '{FunctionArn:FunctionArn,Table:Environment.Variables.CLUB_TABLE_NAME,Studio:Environment.Variables.CLUB_STUDIO_ID,State:State,LastUpdateStatus:LastUpdateStatus}'
  );
  const concurrency = aws<{ ReservedConcurrentExecutions?: number }>(
    'writer concurrency', 'lambda', 'get-function-concurrency', '--function-name', writerArn
  );
  if (writer.FunctionArn !== writerArn || writer.Table !== target.tableName || writer.Studio !== target.studioId ||
      writer.State !== 'Active' || writer.LastUpdateStatus !== 'Successful' || concurrency.ReservedConcurrentExecutions !== 0) {
    throw new ReconciliationError('Writer target is inconsistent, updating or not throttled to zero');
  }
  const routes = aws<string[]>('HTTP API routes', 'apigatewayv2', 'get-routes', '--api-id', apiId,
    '--query', 'Items[].RouteKey');
  const integrations = aws<{ IntegrationType: string; IntegrationUri?: string }[]>(
    'HTTP API integrations', 'apigatewayv2', 'get-integrations', '--api-id', apiId,
    '--query', 'Items[].{IntegrationType:IntegrationType,IntegrationUri:IntegrationUri}');
  if (!Array.isArray(routes) || !routes.includes('GET /admin/club/promotions') ||
      !routes.includes('GET /admin/club/promotions/{promotionId}') || !routes.includes('GET /club/me/promotions') ||
      routes.some((key) => key === '$default' || (/\/promotions(?:\b|\/)/.test(key) && !key.startsWith('GET '))) ||
      !Array.isArray(integrations) || integrations.some(({ IntegrationUri }) => IntegrationUri?.includes(writerArn))) {
    throw new ReconciliationError('HTTP API promotion readers or dormant writer exposure differ from the required baseline');
  }
  const { Table: table } = await client.send(new DescribeTableCommand({ TableName: target.tableArn }));
  if (table?.TableArn !== target.tableArn || table.TableStatus !== 'ACTIVE' || table.Replicas?.length) {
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
  verifyPromotionFreezePolicy(JSON.parse(policy.Policy), target, operatorUserId);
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
