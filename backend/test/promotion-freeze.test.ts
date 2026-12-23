import { describe, expect, it } from 'vitest';
import { prepareRehearsal } from '../bin/prepare-promotion-freeze-rehearsal';
import { promotionFreezePolicy, promotionFreezeStatements, verifyPromotionFreezePolicy } from '../src/operations/promotion-freeze';

const target = { tableArn: 'arn:aws:dynamodb:us-east-1:111111111111:table/TestClubTable', studioId: 'bella-mujer' };
const operator = 'AROAEXAMPLE0000000001:reconciliation';
const catalog = 'STUDIO#bella-mujer#PROMOTIONS';
const audit = 'STUDIO#bella-mujer#PROMOTION_AUDIT';
const idempotency = 'STUDIO#bella-mujer#PROMOTION_IDEMPOTENCY';
const protectedKeys = [catalog, audit, idempotency];
const directory = 'STUDIO#bella-mujer';
const client = directory + '#CLIENT#synthetic';
const unrelated = [directory, client, 'STUDIO#other#PROMOTIONS'];
const attributes = ['pk', 'sk', 'entityType', 'studioId', 'count', 'state', 'reconciledAtISO'];
const statements = promotionFreezeStatements(target, operator);
const mutations = ['PutItem', 'UpdateItem', 'DeleteItem'];
const partiQL = ['PartiQLInsert', 'PartiQLUpdate', 'PartiQLDelete'];

// Truth table for just the emitted Deny conditions. Inputs model documented request
// contexts. A false result means no freeze deny matched, never an IAM grant.
function denied(action: string, keys?: string[], user: string | undefined = 'other', enclosing?: string,
  names: string[] | null = attributes) {
  const context: Record<string, string[] | undefined> = {
    'dynamodb:LeadingKeys': keys,
    'dynamodb:Attributes': names ?? undefined,
    'dynamodb:EnclosingOperation': enclosing ? [enclosing] : undefined,
    'aws:userid': user ? [user] : undefined
  };
  return statements.some((statement) => {
    const actions = [statement.Action].flat();
    if (!actions.includes('dynamodb:' + action)) return false;
    if (!('Condition' in statement)) return true;
    return Object.entries(statement.Condition).every(([op, conditions]) =>
      Object.entries(conditions).every(([key, expected]) => {
        const values = context[key] ?? [];
        const matches = (value: string) => [expected].flat().includes(value);
        switch (op) {
          case 'Null': return (values.length === 0) === (expected === 'true');
          case 'StringEquals': return values.length === 1 && matches(values[0]);
          case 'StringNotEquals': return !values.some(matches);
          case 'ForAllValues:StringEquals': return values.every(matches);
          case 'ForAllValues:StringNotEquals': return !values.some(matches);
          case 'ForAnyValue:StringNotEquals': return values.some((value) => !matches(value));
          default: throw new Error('Unmodelled condition ' + op);
        }
      }));
  });
}

describe('temporary Club policy structure and local deny matrix', () => {
  it('only denies the exact table, uses ForAllValues for key comparisons and scalar enclosure checks', () => {
    for (const statement of statements) {
      expect(statement).toMatchObject({ Resource: target.tableArn, Effect: 'Deny', Principal: '*' });
      if (!('Condition' in statement)) continue;
      for (const [op, fields] of Object.entries(statement.Condition)) {
        if ('dynamodb:LeadingKeys' in fields) expect(['Null', 'ForAllValues:StringEquals', 'ForAllValues:StringNotEquals']).toContain(op);
        if ('dynamodb:EnclosingOperation' in fields) expect(op).toBe('Null');
        if ('dynamodb:Attributes' in fields) expect(statement.Action).toBe('dynamodb:PutItem');
      }
    }
    expect(new Set(statements.map((s) => s.Sid)).size).toBe(statements.length);
  });

  it.each(mutations)('denies protected direct and transactional %s and preserves unrelated writes', (action) => {
    for (const enclosing of [undefined, 'TransactWriteItems']) {
      for (const pk of protectedKeys) expect(denied(action, [pk], 'other', enclosing)).toBe(true);
      for (const pk of unrelated) expect(denied(action, [pk], 'other', enclosing, ['pk', 'sk', 'balance'])).toBe(false);
      for (const missing of [undefined, []]) {
        for (const user of ['other', operator]) expect(denied(action, missing, user, enclosing)).toBe(true);
      }
    }
  });

  it('models per-item transaction checks including a mixed transaction and a normal client creation', () => {
    const transactionDenied = (keys: string[]) => keys.some((pk) => denied('PutItem', [pk], 'writer', 'TransactWriteItems'));
    for (const pk of protectedKeys) expect(transactionDenied([directory, pk])).toBe(true);
    expect(transactionDenied([directory, client])).toBe(false);
    for (const read of ['ConditionCheckItem', 'GetItem', 'Query', 'BatchGetItem', 'PartiQLSelect']) {
      expect(denied(read, protectedKeys)).toBe(false);
    }
  });

  it.each(['BatchWriteItem', ...partiQL, 'BulkPutItems'])('denies %s regardless of key grouping or missing context', (action) => {
    const policy = statements.find((s) => [s.Action].flat().includes('dynamodb:' + action));
    expect(policy).toBeDefined();
    expect(policy).not.toHaveProperty('Condition');
    for (const keys of [undefined, [], unrelated, protectedKeys, [catalog, directory], [client, audit], [idempotency, client]]) {
      for (const user of [operator, 'other']) expect(denied(action, keys, user, undefined, null)).toBe(true);
    }
  });

  it('narrows the operator exception to a direct, capacity-shaped catalog Put', () => {
    expect(denied('PutItem', [catalog], operator)).toBe(false);
    for (const invalid of ['', operator + '-other', 'other']) expect(denied('PutItem', [catalog], invalid)).toBe(true);
    for (const enclosure of ['TransactWriteItems', 'unknown']) {
      expect(denied('PutItem', [catalog], operator, enclosure)).toBe(true);
    }
    for (const pk of [...unrelated, audit, idempotency]) expect(denied('PutItem', [pk], operator)).toBe(true);
    for (const pk of [...unrelated, ...protectedKeys]) {
      for (const action of ['UpdateItem', 'DeleteItem']) expect(denied(action, [pk], operator)).toBe(true);
    }
    for (const names of [null, [], [...attributes, 'title'], ...attributes.map((name) => attributes.filter((a) => a !== name))]) {
      expect(denied('PutItem', [catalog], operator, undefined, names)).toBe(true);
    }
  });

  it('preserves the prior policy and rejects missing, duplicate, weakened or additional statements', () => {
    const existing = { Effect: 'Deny', Sid: 'Existing', Principal: '*', Action: 'dynamodb:Scan', Resource: target.tableArn };
    const prior = { Version: '2012-10-17', Statement: existing };
    const current = promotionFreezePolicy(target, operator, prior);
    expect(current.Statement).toEqual([existing, ...statements]);
    expect(() => verifyPromotionFreezePolicy(current, target, operator, prior)).not.toThrow();
    for (const changed of [statements, current.Statement.slice(0, -1), [...current.Statement, statements[0]],
      [...current.Statement, { ...existing, Effect: 'Allow' }],
      [existing, { ...statements[0], Action: 'dynamodb:BatchWriteItem' }, ...statements.slice(1)]]) {
      expect(() => verifyPromotionFreezePolicy({ ...current, Statement: changed }, target, operator, prior)).toThrow();
    }
    expect(() => verifyPromotionFreezePolicy(current, target, operator + '2', prior)).toThrow();
    expect(() => promotionFreezePolicy(target, operator, current)).toThrow();
    expect(() => promotionFreezePolicy(target, operator, { ...prior, Id: 'a'.repeat(20480) })).toThrow();
    expect(() => promotionFreezeStatements({ ...target, tableArn: '*' }, operator)).toThrow();
    expect(() => promotionFreezeStatements(target, '*')).toThrow();
  });
});

it('only prepares offline controls for a separate disposable table with the reviewed policy', () => {
  const tableArn = target.tableArn.replace('TestClubTable', 'bm-freeze-lab-0123456789abcdef');
  expect(() => prepareRehearsal(target.tableArn, '222222222222', operator)).toThrow();
  expect(() => prepareRehearsal(tableArn, '111111111111', operator)).toThrow();
  expect(() => prepareRehearsal(tableArn, '', operator)).toThrow();
  const manifest = prepareRehearsal(tableArn, '222222222222', operator);
  verifyPromotionFreezePolicy(manifest.policy, { ...target, tableArn }, operator, null);
  expect(new Set(manifest.cases.map((c) => c.name)).size).toBe(manifest.cases.length);
  expect(manifest.cases.filter((c) => c.frozen === 'success').map((c) => c.name)).toEqual([
    'directory-put', 'directory-update', 'directory-delete', 'tx-client', 'tx-visit', 'operator-create'
  ]);
  for (const c of manifest.cases) expect(JSON.stringify(c.input)).toContain('bm-freeze-lab-0123456789abcdef');
});

describe('explicit same-account rehearsal', () => {
  const account = '111111111111';
  const runId = '0123456789abcdef';
  const tableArn = target.tableArn.replace('TestClubTable', 'bm-freeze-lab-' + runId);
  const expectedTableId = '12345678-abcd-4000-8000-123456789abc';
  const table = { TableArn: tableArn, TableId: expectedTableId, TableStatus: 'ACTIVE' };
  const tags = [{ Key: 'BMFreezeRun', Value: runId }];
  const lab = { clubTableArn: target.tableArn, runId, expectedTableId, table, tags,
    expiresAt: new Date(Date.now() + 3600000).toISOString() };

  it('binds all 34 cases and the unchanged deny policy to the temporary table', () => {
    const manifest = prepareRehearsal(tableArn, account, operator, lab);
    expect(manifest.sharedLab).toEqual({ runId, tableId: expectedTableId, expiresAt: lab.expiresAt });
    verifyPromotionFreezePolicy(manifest.policy, { ...target, tableArn }, operator, null);
    expect(manifest.cases.length).toBe(34);
    expect(manifest.cases).toEqual(prepareRehearsal(tableArn, '222222222222', operator).cases);
    expect(JSON.stringify(manifest)).not.toContain('TestClubTable');
  });

  it('rejects mismatched accounts, regions, targets, roles, evidence and validity windows', () => {
    expect(() => prepareRehearsal(tableArn, '222222222222', operator, lab)).toThrow();
    expect(() => prepareRehearsal(target.tableArn, account, operator, lab)).toThrow();
    expect(() => prepareRehearsal(tableArn, account, 'AIDAEXAMPLE', lab)).toThrow();
    const west = tableArn.replace('east-1', 'west-2');
    expect(() => prepareRehearsal(west, account, operator, { ...lab,
      clubTableArn: target.tableArn.replace('east-1', 'west-2'), table: { ...table, TableArn: west } })).toThrow();
    for (const changes of [
      { clubTableArn: tableArn }, { clubTableArn: target.tableArn.replace(account, '222222222222') },
      { runId: 'aaaaaaaaaaaaaaaa' }, { expectedTableId: 'invalid' },
      { table: { ...table, TableId: '22345678-abcd-4000-8000-123456789abc' } },
      { table: { ...table, TableArn: target.tableArn } }, { table: { ...table, TableStatus: 'DELETING' } },
      { tags: [] }, { tags: [...tags, ...tags] }, { tags: [{ Key: 'BMFreezeRun', Value: 'wrong' }] },
      { expiresAt: 'invalid' }, { expiresAt: new Date(0).toISOString() },
      { expiresAt: new Date(Date.now() + 172800000).toISOString() }
    ]) {
      expect(() => prepareRehearsal(tableArn, account, operator, { ...lab, ...changes })).toThrow();
    }
  });
});
