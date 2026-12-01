import { isDeepStrictEqual } from 'node:util';
import { promotionAuditKey, promotionCreateIdempotencyKey, promotionPartitionKey } from '../club/club-keys';
import { PromotionCapacity } from '../club/club-model';
import { promotionCapacityToDynamoItem } from '../club/club-persistence';
import { PromotionCapacityReconciliationDependencies, reconcilePromotionCapacity } from '../club/promotion-capacity-reconciliation';

export interface ReconciliationTarget {
  account: string;
  region: string;
  stackArn: string;
  tableArn: string;
  tableName: string;
  studioId: string;
}

export interface ReconciliationOptions {
  mode: 'preflight' | 'reconcile' | 'verify-enable';
  target: ReconciliationTarget;
  profile: string;
  freezeRevision: string;
  drainedAtISO: string;
  change: string;
}

export class ReconciliationError extends Error {}

export function parseReconciliationOptions(args: string[]): ReconciliationOptions {
  const [mode, ...parameters] = args;
  if (mode !== 'preflight' && mode !== 'reconcile' && mode !== 'verify-enable') {
    throw new ReconciliationError('Specify preflight, reconcile or verify-enable');
  }
  const flags = ['--profile', '--stack-arn', '--table-arn', '--studio', '--freeze-revision', '--drained-at', '--change'];
  const values = new Map<string, string>();
  for (let index = 0; index < parameters.length; index += 2) {
    const flag = parameters[index];
    const value = parameters[index + 1];
    if (!flags.includes(flag) || values.has(flag) || !value || value.startsWith('-')) {
      throw new ReconciliationError('Invalid or repeated reconciliation argument');
    }
    values.set(flag, value);
  }
  const [profile, stackArn, tableArn, studioId, freezeRevision, drainedAtISO, change] =
    flags.map((flag) => values.get(flag) ?? '');
  const stack = /^arn:aws:cloudformation:(us-[a-z]+-\d):(\d{12}):stack\/BellaMujerApiStack\/[\da-f-]{36}$/.exec(stackArn);
  const table = /^arn:aws:dynamodb:(us-[a-z]+-\d):(\d{12}):table\/([A-Za-z0-9_.-]{3,255})$/.exec(tableArn);
  const drainedAt = new Date(drainedAtISO);
  if (!stack || !table || stack[1] !== table[1] || stack[2] !== table[2] || studioId !== 'bella-mujer' ||
      !/^[A-Za-z0-9_.-]{1,100}$/.test(profile) || !/^[A-Za-z0-9_+=/-]{1,256}$/.test(freezeRevision) ||
      !/^[A-Za-z0-9_.-]{1,100}$/.test(change) || !Number.isFinite(drainedAt.getTime()) ||
      drainedAt.toISOString() !== drainedAtISO || drainedAt.getTime() > Date.now()) {
    throw new ReconciliationError('Invalid target, freeze revision, drain time or change reference');
  }
  return {
    mode, profile, freezeRevision, drainedAtISO, change,
    target: { account: table[2], region: table[1], stackArn, tableArn, tableName: table[3], studioId }
  };
}

export function promotionFreezeStatements(target: ReconciliationTarget, operatorUserId: string) {
  const studioId = target.studioId;
  const promotion = promotionPartitionKey(studioId);
  const timestamp = '2000-01-01T00:00:00.000Z';
  const metadata = [
    promotionAuditKey(studioId, timestamp, '00000000-0000-4000-8000-000000000001').pk,
    promotionCreateIdempotencyKey(studioId, '0'.repeat(64)).pk
  ];
  const partitions = [promotion, ...metadata];
  const capacityAttributes = Object.keys(promotionCapacityToDynamoItem({
    studioId, count: 0, state: 'READY', reconciledAtISO: timestamp
  }));
  const writeActions = ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem',
    'dynamodb:BatchWriteItem', 'dynamodb:PartiQLInsert', 'dynamodb:PartiQLUpdate', 'dynamodb:PartiQLDelete'];
  const denial = { Effect: 'Deny', Principal: '*', Resource: target.tableArn };
  const onPartitions = (keys: string[]) => ({ 'ForAnyValue:StringEquals': { 'dynamodb:LeadingKeys': keys } });

  return [
    { ...denial, Sid: 'PromotionFreezeMetadata', Action: writeActions, Condition: onPartitions(metadata) },
    { ...denial, Sid: 'PromotionFreezeOtherWrites', Action: writeActions.slice(1), Condition: onPartitions([promotion]) },
    { ...denial, Sid: 'PromotionFreezeOtherPrincipals', Action: 'dynamodb:PutItem', Condition: {
      ...onPartitions([promotion]), StringNotEquals: { 'aws:userid': operatorUserId }
    } },
    { ...denial, Sid: 'PromotionFreezeTransactionalPut', Action: 'dynamodb:PutItem', Condition: {
      'ForAnyValue:StringEquals': { 'dynamodb:LeadingKeys': [promotion], 'dynamodb:EnclosingOperation': ['TransactWriteItems'] }
    } },
    { ...denial, Sid: 'PromotionFreezePutAttributeAllowlist', Action: 'dynamodb:PutItem', Condition: {
      ...onPartitions([promotion]), 'ForAnyValue:StringNotEquals': { 'dynamodb:Attributes': capacityAttributes }
    } },
    { ...denial, Sid: 'PromotionFreezeUnscopedWrite', Action: writeActions, Condition: {
      Null: { 'dynamodb:LeadingKeys': 'true' }
    } },
    { ...denial, Sid: 'PromotionFreezeUnscopedPutAttributes', Action: 'dynamodb:PutItem', Condition: {
      ...onPartitions(partitions), Null: { 'dynamodb:Attributes': 'true' }
    } }
  ];
}

export function verifyPromotionFreezePolicy(policy: unknown, target: ReconciliationTarget, operatorUserId: string) {
  const statements = (policy as { Statement?: unknown } | null)?.Statement;
  if (!Array.isArray(statements) || !promotionFreezeStatements(target, operatorUserId).every((expected) =>
    statements.filter((statement) => statement?.Sid === expected.Sid).length === 1 &&
    statements.some((statement) => isDeepStrictEqual(statement, expected)))) {
    throw new ReconciliationError('Required promotion write denies are missing from the live table policy');
  }
}

export async function runPromotionReconciliation(
  options: ReconciliationOptions,
  persistence: PromotionCapacityReconciliationDependencies,
  verifyFreeze: () => Promise<void>
) {
  const { mode, target: { studioId } } = options;
  const readCapacity = async (count: number) => {
    const capacity = await persistence.getPromotionCapacity(studioId);
    if (capacity && (capacity.studioId !== studioId || capacity.count !== count || capacity.state !== 'READY')) {
      throw new ReconciliationError('Promotion capacity reconciliation mismatch');
    }
    return capacity;
  };
  const countCatalog = async () => {
    const count = (await persistence.listPromotions(studioId)).length;
    if (count > 100) throw new ReconciliationError('Promotion catalog capacity exceeded');
    return count;
  };

  await verifyFreeze();
  let capacity: PromotionCapacity | undefined;
  let count: number;
  let status: string;
  if (mode === 'reconcile') {
    const result = await reconcilePromotionCapacity(studioId, {
      listPromotions: (id) => persistence.listPromotions(id),
      getPromotionCapacity: (id) => persistence.getPromotionCapacity(id),
      initializePromotionCapacityIfAbsent: async (candidate) => {
        await verifyFreeze();
        return persistence.initializePromotionCapacityIfAbsent(candidate);
      },
      now: () => persistence.now()
    });
    ({ capacity, status } = result);
    count = capacity.count;
  } else {
    count = await countCatalog();
    capacity = await readCapacity(count);
    if (mode === 'verify-enable' && !capacity) {
      throw new ReconciliationError('Writer enablement requires reconciled capacity');
    }
    status = mode === 'verify-enable' ? 'ENABLEMENT_READY' : 'PREFLIGHT';
  }

  const finalCount = await countCatalog();
  const finalCapacity = await readCapacity(finalCount);
  if (finalCount !== count || !isDeepStrictEqual(finalCapacity, capacity)) {
    throw new ReconciliationError('Catalog count or capacity changed during reconciliation');
  }
  await verifyFreeze();
  return { status, count: finalCount, capacityState: finalCapacity?.state ?? 'ABSENT',
    ...(finalCapacity ? { reconciledAtISO: finalCapacity.reconciledAtISO } : {}) };
}
