import { DescribeTableCommand, DescribeTimeToLiveCommand, DynamoDBClient, GetItemCommand, GetResourcePolicyCommand, PutItemCommand, QueryCommand } from '@aws-sdk/client-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import { verifyLiveFreeze } from '../bin/reconcile-promotion-capacity';
import { ClubPromotion, PromotionCapacity } from '../src/club/club-model';
import { clubPromotionToDynamoItem, DynamoClubPersistence, promotionCapacityToDynamoItem } from '../src/club/club-persistence';
import { parseReconciliationOptions, promotionFreezeStatements, runPromotionReconciliation } from '../src/operations/promotion-reconciliation';

const timestamp = '2026-10-01T00:00:00.000Z';
const parameters = ['--profile', 'operator',
  '--stack-arn', 'arn:aws:cloudformation:us-east-1:111111111111:stack/BellaMujerApiStack/00000000-0000-0000-0000-000000000000',
  '--table-arn', 'arn:aws:dynamodb:us-east-1:111111111111:table/TestClubTable', '--studio', 'bella-mujer',
  '--freeze-revision', 'fixture-revision', '--drained-at', '2025-10-01T00:00:00.000Z', '--change', 'fixture-001'];
const options = parseReconciliationOptions(['reconcile', ...parameters]);
const promotion: ClubPromotion = {
  studioId: options.target.studioId, promotionId: '00000000-0000-4000-8000-000000000001',
  title: 'Synthetic', description: 'Isolated fixture', status: 'inactive', startsAtISO: timestamp,
  endsAtISO: '2027-01-01T00:00:00.000Z', createdAtISO: timestamp, updatedAtISO: timestamp
};

function persistenceFixture(initialCapacity?: PromotionCapacity) {
  let capacity = initialCapacity ? promotionCapacityToDynamoItem(initialCapacity) : undefined;
  let item = clubPromotionToDynamoItem(promotion);
  const client = new DynamoDBClient({});
  const send = vi.spyOn(client, 'send').mockImplementation(async (command) => {
    expect(command.input).toMatchObject({ TableName: options.target.tableArn });
    if (command instanceof QueryCommand) {
      expect(command.input).toMatchObject({ ConsistentRead: true, ExpressionAttributeValues: {
        ':pk': { S: 'STUDIO#bella-mujer#PROMOTIONS' }, ':prefix': { S: 'PROMOTION#' }
      } });
      if (command.input.ExclusiveStartKey) return { Items: [] };
      return { Items: [item], LastEvaluatedKey: { pk: item.pk, sk: item.sk } };
    }
    if (command instanceof GetItemCommand) {
      expect(command.input).toMatchObject({ ConsistentRead: true, Key: { sk: { S: 'CAPACITY' } } });
      return { Item: capacity };
    }
    if (command instanceof PutItemCommand) {
      expect(capacity).toBeUndefined();
      expect(command.input).toMatchObject({ ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)',
        Item: { sk: { S: 'CAPACITY' }, entityType: { S: 'PROMOTION_CAPACITY' } } });
      capacity = command.input.Item;
      return {};
    }
    throw new Error('Unexpected DynamoDB command');
  });
  return { send, persistence: Object.assign(new DynamoClubPersistence(client, options.target.tableArn), { now: () => new Date(timestamp) }),
    verifyFreeze: vi.fn().mockResolvedValue(undefined), corruptPromotion: () => { item = { ...item, unexpected: { B: new Uint8Array() } }; } };
}

const capacity = (count: number): PromotionCapacity => ({ studioId: options.target.studioId, count,
  state: 'READY', reconciledAtISO: timestamp });
const commands = <T>(fixture: ReturnType<typeof persistenceFixture>, type: new (...args: never[]) => T) =>
  fixture.send.mock.calls.filter(([command]) => command instanceof type);

it.each([
  ['reconcile'], ['preview', ...parameters], ['reconcile', ...parameters, '--profile', 'second'],
  ['reconcile', ...parameters.map((value) => value === 'bella-mujer' ? 'other' : value)],
  ['reconcile', ...parameters.map((value) => value.startsWith('arn:aws:dynamodb') ? value.replace('111111111111', '222222222222') : value)],
  ['reconcile', ...parameters.map((value) => value === 'fixture-revision' ? 'operator says yes' : value)]
])('rejects invalid or incomplete operator parameters', (...args) => {
  expect(() => parseReconciliationOptions(args)).toThrow();
});

it('performs a read-only strong preflight across every page', async () => {
  const fixture = persistenceFixture();
  expect(await runPromotionReconciliation({ ...options, mode: 'preflight' }, fixture.persistence, fixture.verifyFreeze))
    .toEqual({ status: 'PREFLIGHT', count: 1, capacityState: 'ABSENT' });
  expect(commands(fixture, QueryCommand)).toHaveLength(4);
  expect(commands(fixture, PutItemCommand)).toHaveLength(0);
});

it('initializes conditionally, verifies twice and preserves the original capacity on rerun', async () => {
  const fixture = persistenceFixture();
  expect(await runPromotionReconciliation(options, fixture.persistence, fixture.verifyFreeze)).toEqual({
    status: 'INITIALIZED', count: 1, capacityState: 'READY', reconciledAtISO: timestamp
  });
  expect(commands(fixture, QueryCommand)).toHaveLength(4);
  expect(commands(fixture, GetItemCommand)).toHaveLength(3);
  expect(fixture.verifyFreeze).toHaveBeenCalledTimes(3);
  expect(await runPromotionReconciliation(options, fixture.persistence, fixture.verifyFreeze)).toMatchObject({
    status: 'VERIFIED', reconciledAtISO: timestamp
  });
  expect(await runPromotionReconciliation({ ...options, mode: 'verify-enable' }, fixture.persistence, fixture.verifyFreeze))
    .toMatchObject({ status: 'ENABLEMENT_READY' });
  expect(commands(fixture, PutItemCommand)).toHaveLength(1);
});

it.each([undefined, capacity(99)])('blocks enablement if capacity is absent or mismatched', async (initial) => {
  const fixture = persistenceFixture(initial);
  await expect(runPromotionReconciliation({ ...options, mode: 'verify-enable' }, fixture.persistence, fixture.verifyFreeze))
    .rejects.toThrow(/requires reconciled capacity|mismatch/);
  expect(commands(fixture, PutItemCommand)).toHaveLength(0);
});

it('refuses to initialize when the freeze is lost before the only possible write', async () => {
  const fixture = persistenceFixture();
  fixture.verifyFreeze.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('freeze lost'));
  await expect(runPromotionReconciliation(options, fixture.persistence, fixture.verifyFreeze)).rejects.toThrow('freeze lost');
  expect(commands(fixture, PutItemCommand)).toHaveLength(0);
});

it('refuses malformed canonical rows before reading or initializing capacity', async () => {
  const fixture = persistenceFixture();
  fixture.corruptPromotion();
  await expect(runPromotionReconciliation(options, fixture.persistence, fixture.verifyFreeze)).rejects.toThrow(/promotion attributes/);
  expect(commands(fixture, GetItemCommand)).toHaveLength(0);
  expect(commands(fixture, PutItemCommand)).toHaveLength(0);
});

it('fails verification if a fresh count differs, even with matching metadata at each read', async () => {
  const fixture = persistenceFixture(capacity(1));
  vi.spyOn(fixture.persistence, 'listPromotions').mockResolvedValueOnce([promotion]).mockResolvedValueOnce([]);
  vi.spyOn(fixture.persistence, 'getPromotionCapacity').mockResolvedValueOnce(capacity(1)).mockResolvedValueOnce(capacity(0));
  await expect(runPromotionReconciliation(options, fixture.persistence, fixture.verifyFreeze)).rejects.toThrow(/changed/);
});

function liveFixture(overrides: Record<string, unknown> = {}) {
  const table = options.target.tableName;
  const writerName = 'writer-fixture';
  const writerArn = `arn:aws:lambda:us-east-1:111111111111:function:${writerName}`;
  const userId = 'operator-fixture';
  const responses: Record<string, unknown> = {
    'CloudFormation stack': { StackId: options.target.stackArn, ClubTableName: table, StackStatus: 'UPDATE_COMPLETE',
      ApiUrl: 'https://api-fixture.execute-api.us-east-1.amazonaws.com' },
    'CloudFormation resources': [
      { LogicalResourceId: 'AdminClubPromotionMutationsFunctionABC', PhysicalResourceId: writerName, ResourceType: 'AWS::Lambda::Function' },
      { LogicalResourceId: 'BellaMujerHttpApiABC', PhysicalResourceId: 'api-fixture', ResourceType: 'AWS::ApiGatewayV2::Api' },
      { LogicalResourceId: 'ClubTableABC', PhysicalResourceId: table, ResourceType: 'AWS::DynamoDB::Table' }
    ],
    'writer configuration': { FunctionArn: writerArn, Table: table, Studio: 'bella-mujer', State: 'Active', LastUpdateStatus: 'Successful' },
    'writer concurrency': { ReservedConcurrentExecutions: 0 },
    'HTTP API routes': ['GET /admin/club/promotions', 'GET /admin/club/promotions/{promotionId}', 'GET /club/me/promotions'],
    'HTTP API integrations': [],
    'table': { Table: { TableArn: options.target.tableArn, TableStatus: 'ACTIVE' } },
    'ttl': { TimeToLiveDescription: { TimeToLiveStatus: 'DISABLED' } },
    'policy': { Policy: JSON.stringify({ Statement: promotionFreezeStatements(options.target, userId) }), RevisionId: options.freezeRevision },
    ...overrides
  };
  const aws = <T>(stage: string) => responses[stage] as T;
  const client = new DynamoDBClient({});
  vi.spyOn(client, 'send').mockImplementation(async (command) => {
    if (command instanceof DescribeTableCommand) return responses.table;
    if (command instanceof DescribeTimeToLiveCommand) return responses.ttl;
    if (command instanceof GetResourcePolicyCommand) return responses.policy;
    throw new Error('Unexpected DynamoDB command');
  });
  return () => verifyLiveFreeze(options, aws, client, userId);
}

it('requires positive freeze evidence from the exact live resource identities', async () => {
  await expect(liveFixture()()).resolves.toBeUndefined();
});

it.each([
  { 'writer concurrency': {} },
  { 'HTTP API routes': ['GET /admin/club/promotions', 'GET /admin/club/promotions/{promotionId}', 'GET /club/me/promotions', 'POST /admin/club/promotions'] },
  { 'HTTP API integrations': [{ IntegrationUri: 'arn:aws:lambda:us-east-1:111111111111:function:writer-fixture' }] },
  { table: { Table: { TableArn: 'wrong', TableStatus: 'ACTIVE' } } },
  { ttl: { TimeToLiveDescription: { TimeToLiveStatus: 'ENABLED' } } },
  { policy: { Policy: '{"Statement":[]}', RevisionId: options.freezeRevision } },
  { policy: { Policy: '{"Statement":[]}', RevisionId: 'other' } }
])('refuses missing or mismatched live evidence %j', async (override) => {
  await expect(liveFixture(override)()).rejects.toThrow();
});
