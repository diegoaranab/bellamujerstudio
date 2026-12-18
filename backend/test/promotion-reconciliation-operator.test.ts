import { DescribeTableCommand, DescribeTimeToLiveCommand, DynamoDBClient, GetItemCommand, GetResourcePolicyCommand, PutItemCommand, QueryCommand } from '@aws-sdk/client-dynamodb';
import { expect, it, vi } from 'vitest';
import { verifyLiveFreeze } from '../bin/reconcile-promotion-capacity';
import { ClubPromotion, PromotionCapacity } from '../src/club/club-model';
import { clubPromotionToDynamoItem, DynamoClubPersistence, promotionCapacityToDynamoItem } from '../src/club/club-persistence';
import { promotionFreezePolicy } from '../src/operations/promotion-freeze';
import { parseReconciliationOptions, runPromotionReconciliation } from '../src/operations/promotion-reconciliation';

const timestamp = '2026-10-01T00:00:00.000Z';
const parameters = ['--profile', 'operator',
  '--stack-arn', 'arn:aws:cloudformation:us-east-1:111111111111:stack/BellaMujerApiStack/00000000-0000-0000-0000-000000000000',
  '--table-arn', 'arn:aws:dynamodb:us-east-1:111111111111:table/TestClubTable', '--studio', 'bella-mujer',
  '--freeze-revision', 'fixture-revision', '--drained-at', '2025-10-01T00:00:00.000Z', '--change', 'fixture-001', '--drain-record', 'fixture.json'];
const writerArn = 'arn:aws:lambda:us-east-1:111111111111:function:writer-fixture';
const userId = 'AROAEXAMPLE0000000001:fixture';
const drain = {
  stackArn: parameters[3], tableArn: parameters[5], tableId: 'fixture-id', change: 'fixture-001',
  writerArn, writerRevision: 'writer-1', operatorUserId: userId, previousConcurrency: 'unreserved',
  priorPolicy: null, priorPolicyRevision: 'NO_POLICY', freezeRevision: 'fixture-revision',
  cutoffISO: '2025-09-30T23:59:50.000Z', maxWriterTimeoutSeconds: 10, asyncQueue: 'none',
  drainedAtISO: '2025-10-01T00:00:00.000Z', expiresAtISO: '2099-10-02T00:00:00.000Z',
  scopeApprovalRef: 'scope-1', custodyRef: 'operator-1', rehearsalRef: 'aws-1',
  terminalEvidenceRef: 'logs-1', backgroundChecksRef: 'checks-1', recoveryClearanceRef: 'recovery-1',
  recoveryDisposition: 'no-pending-attempts'
};
const parse = (overrides = {}, args = ['reconcile', ...parameters]) =>
  parseReconciliationOptions(args, () => JSON.stringify({ ...drain, ...overrides }));
const options = parse();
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
  expect(() => parse({}, args)).toThrow();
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

it('detects equal-count edits across complete catalog reads', async () => {
  const fixture = persistenceFixture(capacity(1));
  vi.spyOn(fixture.persistence, 'listPromotions').mockResolvedValueOnce([promotion])
    .mockResolvedValueOnce([{ ...promotion, title: 'Changed' }]);
  await expect(runPromotionReconciliation(options, fixture.persistence, fixture.verifyFreeze)).rejects.toThrow(/changed/);
});

it('treats a matching initializer race as a custody breach without retrying', async () => {
  const fixture = persistenceFixture(capacity(1));
  vi.spyOn(fixture.persistence, 'getPromotionCapacity').mockResolvedValueOnce(undefined);
  const init = vi.spyOn(fixture.persistence, 'initializePromotionCapacityIfAbsent').mockResolvedValue('ALREADY_EXISTS');
  await expect(runPromotionReconciliation(options, fixture.persistence, fixture.verifyFreeze)).rejects.toThrow(/custody/);
  expect(init).toHaveBeenCalledOnce();
});

it.each(Object.keys(drain))('requires %s in the private drain record', (field) => {
  expect(() => parse({ [field]: undefined })).toThrow();
});

it.each([
  { change: 'different' }, { stackArn: 'other' }, { tableArn: 'other' }, { freezeRevision: 'other' },
  { priorPolicyRevision: 'other' }, { priorPolicy: { Version: '2012-10-17', Statement: [] } },
  { previousConcurrency: -1 }, { previousConcurrency: null }, { previousConcurrency: '0' },
  { maxWriterTimeoutSeconds: 11 }, { maxWriterTimeoutSeconds: 0 }, { asyncQueue: 'unknown' },
  { asyncQueue: 'expired' }, { drainedAtISO: '2025-10-02T00:00:00.000Z' }, { cutoffISO: 'invalid' },
  { recoveryDisposition: 'inconclusive' },
  { expiresAtISO: '2025-10-01T00:00:01.000Z' }, { terminalEvidenceRef: ' ' }, { operatorUserId: '*' }
])('rejects unsafe drain records %j', (override) => {
  expect(() => parse(override)).toThrow();
});

it('requires a readable private record and a live revision, even for initial preflight', () => {
  expect(() => parse({}, ['preflight', ...parameters.slice(0, -2)])).toThrow();
  expect(() => parseReconciliationOptions(['preflight', ...parameters], () => '{')).toThrow();
  expect(() => parse({ freezeRevision: 'NO_POLICY' },
    ['reconcile', ...parameters.map((value) => value === options.freezeRevision ? 'NO_POLICY' : value)])).toThrow();
});

it.each([0, 3, 'unreserved'])('records the exact prior concurrency %s through a full async drain', (previousConcurrency) => {
  expect(parse({ previousConcurrency, asyncQueue: 'expired', cutoffISO: '2025-09-30T17:59:50.000Z' })
    .drain.previousConcurrency).toBe(previousConcurrency);
});

it.each(['committed', 'definitively-uncommitted'])('requires documented recovery for %s', (recoveryDisposition) => {
  expect(parse({ recoveryDisposition }).drain.recoveryDisposition).toBe(recoveryDisposition);
  expect(() => parse({ recoveryDisposition, recoveryClearanceRef: null })).toThrow();
});

const writer = { FunctionArn: writerArn, Table: options.target.tableName, Studio: 'bella-mujer',
  Timeout: 10, RevisionId: drain.writerRevision, State: 'Active', LastUpdateStatus: 'Successful' };
const liveTable = { TableArn: options.target.tableArn, TableId: drain.tableId, TableStatus: 'ACTIVE',
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
  AttributeDefinitions: ['pk', 'sk'].map((AttributeName) => ({ AttributeName, AttributeType: 'S' })) };
const routes = ['GET /admin/club/promotions', 'GET /admin/club/promotions/{promotionId}', 'GET /club/me/promotions']
  .map((RouteKey, i) => ({ RouteKey, Target: 'integrations/' + (i === 2 ? 'member' : 'admin') }));
const integrations = ['member', 'admin'].map((IntegrationId) => ({ IntegrationId, IntegrationType: 'AWS_PROXY',
  IntegrationUri: 'arn:aws:lambda:us-east-1:111111111111:function:' + IntegrationId }));
const livePolicy = { Policy: JSON.stringify(promotionFreezePolicy(options.target, userId, null)), RevisionId: options.freezeRevision };

function liveFixture(overrides: Record<string, unknown> = {}, operator = userId) {
  const table = options.target.tableName;
  const writerName = 'writer-fixture';
  const responses: Record<string, unknown> = {
    'CloudFormation stack': { StackId: options.target.stackArn, ClubTableName: table, StackStatus: 'UPDATE_COMPLETE',
      ApiUrl: 'https://api-fixture.execute-api.us-east-1.amazonaws.com' },
    'CloudFormation resources': [
      { LogicalResourceId: 'AdminClubPromotionMutationsFunctionABC', PhysicalResourceId: writerName, ResourceType: 'AWS::Lambda::Function' },
      { LogicalResourceId: 'AdminClubPromotionsFunctionABC', PhysicalResourceId: 'admin', ResourceType: 'AWS::Lambda::Function' },
      { LogicalResourceId: 'MemberClubPromotionsFunctionABC', PhysicalResourceId: 'member', ResourceType: 'AWS::Lambda::Function' },
      { LogicalResourceId: 'BellaMujerHttpApiABC', PhysicalResourceId: 'api-fixture', ResourceType: 'AWS::ApiGatewayV2::Api' },
      { LogicalResourceId: 'ClubTableABC', PhysicalResourceId: table, ResourceType: 'AWS::DynamoDB::Table' }
    ],
    'writer configuration': writer,
    'writer concurrency': { ReservedConcurrentExecutions: 0 },
    'HTTP API routes': routes,
    'HTTP API integrations': integrations,
    table: { Table: liveTable },
    ttl: { TimeToLiveDescription: { TimeToLiveStatus: 'DISABLED' } },
    policy: livePolicy,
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
  return () => verifyLiveFreeze(options, aws, client, operator);
}

it('requires positive freeze evidence from the exact live resource identities', async () => {
  await expect(liveFixture()()).resolves.toBeUndefined();
});

it.each([
  { 'writer concurrency': {} },
  { 'writer concurrency': { ReservedConcurrentExecutions: 1 } },
  { 'writer concurrency': { ReservedConcurrentExecutions: '0' } },
  { 'writer configuration': { ...writer, Timeout: 11 } },
  { 'writer configuration': { ...writer, RevisionId: 'changed' } },
  { 'writer configuration': { ...writer, LastUpdateStatus: 'InProgress' } },
  { 'HTTP API routes': [...routes, { RouteKey: 'POST /admin/club/promotions' }] },
  { 'HTTP API routes': [...routes, { RouteKey: 'ANY /{proxy+}' }] },
  { 'HTTP API integrations': [] },
  { 'HTTP API integrations': [...integrations, { IntegrationId: 'exposed', IntegrationType: 'AWS_PROXY', IntegrationUri: writerArn + ':alias' }] },
  { table: { Table: { ...liveTable, TableArn: 'wrong' } } },
  { table: { Table: { ...liveTable, TableId: 'recreated' } } },
  { table: { Table: { ...liveTable, Replicas: [{}] } } },
  { table: { Table: { ...liveTable, AttributeDefinitions: [] } } },
  { table: { Table: { ...liveTable, KeySchema: liveTable.KeySchema.map((key) => ({ ...key, KeyType: 'HASH' })) } } },
  { ttl: { TimeToLiveDescription: { TimeToLiveStatus: 'ENABLED' } } },
  { policy: { Policy: '{"Statement":[]}', RevisionId: options.freezeRevision } },
  { policy: { ...livePolicy, RevisionId: 'other' } },
  { policy: { Policy: livePolicy.Policy } }
])('refuses missing or mismatched live evidence %j', async (override) => {
  await expect(liveFixture(override)()).rejects.toThrow();
});

it('blocks an incorrect operator even if the policy matches the drain record', async () => {
  await expect(liveFixture({}, userId + '2')()).rejects.toThrow(/Operator/);
});

it.each(['preflight', 'reconcile', 'verify-enable'] as const)('requires zero concurrency before %s reads', async (mode) => {
  const fixture = persistenceFixture(capacity(1));
  await expect(runPromotionReconciliation({ ...options, mode }, fixture.persistence,
    liveFixture({ 'writer concurrency': { ReservedConcurrentExecutions: 2 } }))).rejects.toThrow(/zero/);
  expect(fixture.send).not.toHaveBeenCalled();
});

it('checks the live revision again immediately before initialization and on final verification', async () => {
  const badRevision = liveFixture({ policy: { ...livePolicy, RevisionId: 'next' } });
  for (const final of [false, true]) {
    const fixture = persistenceFixture();
    let checks = 0;
    await expect(runPromotionReconciliation(options, fixture.persistence,
      () => (++checks === (final ? 3 : 2) ? badRevision : liveFixture())())).rejects.toThrow(/revision/);
    expect(commands(fixture, PutItemCommand)).toHaveLength(final ? 1 : 0);
  }
});
