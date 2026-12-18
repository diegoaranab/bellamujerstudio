#!/usr/bin/env node
// Offline only. Produces AWS CLI inputs, never resolves credentials or submits requests.
import { promotionCapacityToDynamoItem } from '../src/club/club-persistence';
import { promotionFreezePolicy, tableArnPattern } from '../src/operations/promotion-freeze';

export function prepareRehearsal(tableArn: string, productionAccount: string, operatorUserId: string) {
  const match = tableArnPattern.exec(tableArn);
  if (!match || !/^bm-freeze-lab-[a-f0-9]{16}$/.test(match[3]) || !/^\d{12}$/.test(productionAccount) ||
      match[2] === productionAccount) {
    throw new Error('Require a disposable bm-freeze-lab table in a separate account');
  }
  const TableName = match[3];
  const studioId = 'bella-mujer';
  const policy = promotionFreezePolicy({ tableArn, studioId }, operatorUserId, null);
  const capacity = promotionCapacityToDynamoItem({
    studioId, count: 0, state: 'READY', reconciledAtISO: '2026-01-01T00:00:00.000Z'
  });
  const key = (pk: string, sk: string) => ({ pk: { S: pk }, sk: { S: sk } });
  const catalog = key('STUDIO#bella-mujer#PROMOTIONS', 'PROMOTION#00000000-0000-4000-8000-000000000001');
  const audit = key('STUDIO#bella-mujer#PROMOTION_AUDIT', 'EVENT#2026-01-01T00:00:00.000Z#00000000-0000-4000-8000-000000000002');
  const creation = key('STUDIO#bella-mujer#PROMOTION_IDEMPOTENCY', 'CREATE#' + '0'.repeat(64));
  const directory = key('STUDIO#bella-mujer', 'CLIENT#synthetic');
  const balance = key('STUDIO#bella-mujer#CLIENT#synthetic', 'BALANCE');
  const put = (Item: object) => ({ TableName, Item });
  const update = (Key: object) => ({ TableName, Key, UpdateExpression: 'SET probe = :v',
    ExpressionAttributeValues: { ':v': { S: 'changed' } } });
  const remove = (Key: object) => ({ TableName, Key });
  const tx = (...TransactItems: object[]) => ({ TransactItems });
  const batch = (Item: object, Key: object) => ({
    RequestItems: { [TableName]: [{ PutRequest: { Item } }, { DeleteRequest: { Key } }] }
  });
  const insert = (item: typeof catalog) => ({
    Statement: 'INSERT INTO "' + TableName + '" VALUE {\'pk\': ?, \'sk\': ?}', Parameters: [item.pk, item.sk]
  });
  const edit = (item: typeof catalog) => ({
    Statement: 'UPDATE "' + TableName + '" SET probe = ? WHERE pk = ? AND sk = ?',
    Parameters: [{ S: 'changed' }, item.pk, item.sk]
  });
  const drop = (item: typeof catalog) => ({
    Statement: 'DELETE FROM "' + TableName + '" WHERE pk = ? AND sk = ?', Parameters: [item.pk, item.sk]
  });
  const init = { ...put(capacity), ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)' };
  const cases: { name: string; command: string; input: object; frozen: 'deny' | 'success'; caller: 'probe' | 'operator' }[] = [];
  function add(name: string, command: string, input: object, frozen: 'deny' | 'success' = 'deny',
    caller: 'probe' | 'operator' = 'probe') {
    cases.push({ name, command, input, frozen, caller });
  }

  for (const [name, item] of Object.entries({ catalog, audit, creation, directory })) {
    const expected = name === 'directory' ? 'success' : 'deny';
    add(name + '-put', 'put-item', put(item), expected);
    add(name + '-update', 'update-item', update(item), expected);
    add(name + '-delete', 'delete-item', remove(item), expected);
  }
  add('capacity-other', 'put-item', init);
  add('batch-mixed', 'batch-write-item', batch(catalog, balance));
  add('batch-mixed-delete', 'batch-write-item', batch(directory, creation));
  add('batch-protected', 'batch-write-item', batch(catalog, audit));
  add('batch-unrelated', 'batch-write-item', batch(directory, balance));
  add('tx-mixed-put', 'transact-write-items', tx({ Put: put(directory) }, { Put: put(audit) }));
  add('tx-mixed-update', 'transact-write-items', tx({ Update: update(creation) }, { Put: put(directory) }));
  add('tx-mixed-delete', 'transact-write-items', tx({ Put: put(directory) }, { Delete: remove(catalog) }));
  add('tx-client', 'transact-write-items', tx({ Put: put(directory) }, { Put: put(balance) }), 'success');
  add('tx-visit', 'transact-write-items', tx({ Put: put({ ...balance, sk: { S: 'VISIT#synthetic' } }) },
    { Update: update(balance) }), 'success');
  add('sql-insert', 'execute-statement', insert(catalog));
  add('sql-update', 'execute-statement', edit(audit));
  add('sql-delete', 'execute-statement', drop(creation));
  add('sql-unrelated', 'execute-statement', edit(balance));
  add('sql-batch', 'batch-execute-statement', { Statements: [insert(catalog), edit(balance)] });
  add('sql-tx', 'execute-transaction', { TransactStatements: [drop(audit), edit(balance)] });
  add('operator-tx', 'transact-write-items', tx({ Put: init }), 'deny', 'operator');
  add('operator-extra', 'put-item', put({ ...capacity, title: { S: 'extra' } }), 'deny', 'operator');
  add('operator-incomplete', 'put-item', put({ pk: capacity.pk, sk: capacity.sk }), 'deny', 'operator');
  add('operator-wrong-key', 'put-item', put({ ...capacity, ...directory }), 'deny', 'operator');
  add('operator-audit', 'put-item', put({ ...capacity, ...audit }), 'deny', 'operator');
  add('operator-create', 'put-item', init, 'success', 'operator');
  return { tableArn, operatorUserId, policy, cases };
}

if (require.main === module) {
  const [tableArn, productionAccount, operatorUserId] = process.argv.slice(2);
  console.log(JSON.stringify(prepareRehearsal(tableArn, productionAccount, operatorUserId), null, 2));
}
