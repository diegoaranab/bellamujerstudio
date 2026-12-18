import { isDeepStrictEqual } from 'node:util';
import { readFileSync } from 'node:fs';
import { PromotionCapacity } from '../club/club-model';
import { promotionFreezePolicy, ReconciliationError, tableArnPattern } from './promotion-freeze';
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
  drain: DrainRecord;
}

interface DrainRecord {
  change: string;
  stackArn: string;
  tableArn: string;
  tableId: string;
  writerArn: string;
  writerRevision: string;
  operatorUserId: string;
  previousConcurrency: 'unreserved' | number;
  priorPolicy: unknown;
  priorPolicyRevision: string;
  freezeRevision: string;
  cutoffISO: string;
  maxWriterTimeoutSeconds: number;
  asyncQueue: 'none' | 'expired';
  drainedAtISO: string;
  expiresAtISO: string;
  scopeApprovalRef: string;
  custodyRef: string;
  rehearsalRef: string;
  terminalEvidenceRef: string;
  backgroundChecksRef: string;
  recoveryClearanceRef: string;
  recoveryDisposition: 'no-pending-attempts' | 'committed' | 'definitively-uncommitted';
}

const revision = (value: unknown) => typeof value === 'string' && value !== 'NO_POLICY' && /^[!-~]{1,255}$/.test(value);
const utc = (value: string) => {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
};

// These references bind the command to the reviewed, private change record. Only the
// custodian can establish terminal outcomes and exclusivity from actual service evidence.
export function verifyDrainRecord({ drain, target, change, freezeRevision, drainedAtISO }: ReconciliationOptions) {
  if (!drain || drain.change !== change || drain.stackArn !== target.stackArn || drain.tableArn !== target.tableArn ||
      !['no-pending-attempts', 'committed', 'definitively-uncommitted'].includes(drain.recoveryDisposition) ||
      drain.freezeRevision !== freezeRevision || drain.drainedAtISO !== drainedAtISO ||
      ![drain.tableId, drain.writerArn, drain.writerRevision, drain.scopeApprovalRef, drain.custodyRef,
        drain.rehearsalRef, drain.terminalEvidenceRef, drain.backgroundChecksRef, drain.recoveryClearanceRef]
        .every((value) => typeof value === 'string' && /^[A-Za-z0-9_.:/#-]{1,256}$/.test(value)) ||
      (drain.previousConcurrency !== 'unreserved' &&
        (!Number.isSafeInteger(drain.previousConcurrency) || drain.previousConcurrency < 0)) ||
      (drain.priorPolicy === null ? drain.priorPolicyRevision !== 'NO_POLICY' :
        !revision(drain.priorPolicyRevision) || drain.priorPolicyRevision === freezeRevision)) {
    throw new ReconciliationError('Incomplete or mismatched freeze and drain record');
  }
  const timeout = drain.maxWriterTimeoutSeconds;
  const queueDelay = drain.asyncQueue === 'none' ? 0 : drain.asyncQueue === 'expired' ? 6 * 3600 : NaN;
  const earliest = utc(drain.cutoffISO) + (timeout + queueDelay) * 1000;
  const drainedAt = utc(drainedAtISO);
  const now = Date.now();
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 900 ||
      !(earliest <= drainedAt && drainedAt <= now && now < utc(drain.expiresAtISO))) {
    throw new ReconciliationError('Incomplete drain interval or expired freeze window');
  }
  promotionFreezePolicy(target, drain.operatorUserId, drain.priorPolicy);
}

export function parseReconciliationOptions(
  args: string[],
  readRecord = (path: string) => readFileSync(path, 'utf8')
): ReconciliationOptions {
  const [mode, ...parameters] = args;
  if (mode !== 'preflight' && mode !== 'reconcile' && mode !== 'verify-enable') {
    throw new ReconciliationError('Specify preflight, reconcile or verify-enable');
  }
  const flags = ['--profile', '--stack-arn', '--table-arn', '--studio', '--freeze-revision', '--drained-at', '--change', '--drain-record'];
  const values = new Map<string, string>();
  for (let index = 0; index < parameters.length; index += 2) {
    const flag = parameters[index];
    const value = parameters[index + 1];
    if (!flags.includes(flag) || values.has(flag) || !value || value.startsWith('-')) {
      throw new ReconciliationError('Invalid or repeated reconciliation argument');
    }
    values.set(flag, value);
  }
  const [profile, stackArn, tableArn, studioId, freezeRevision, drainedAtISO, change, recordPath] =
    flags.map((flag) => values.get(flag) ?? '');
  const stack = /^arn:aws:cloudformation:(us-[a-z]+-\d):(\d{12}):stack\/BellaMujerApiStack\/[\da-f-]{36}$/.exec(stackArn);
  const table = tableArnPattern.exec(tableArn);
  if (!stack || !table || stack[1] !== table[1] || stack[2] !== table[2] || studioId !== 'bella-mujer' ||
      !/^[A-Za-z0-9_.-]{1,100}$/.test(profile) || !revision(freezeRevision) ||
      !/^[A-Za-z0-9_.-]{1,100}$/.test(change) || !recordPath) {
    throw new ReconciliationError('Invalid target, freeze revision, drain time or change reference');
  }
  let drain: DrainRecord;
  try {
    drain = JSON.parse(readRecord(recordPath));
  } catch {
    throw new ReconciliationError('Cannot read the required JSON drain record');
  }
  const options: ReconciliationOptions = {
    mode, profile, freezeRevision, drainedAtISO, change, drain,
    target: { account: table[2], region: table[1], stackArn, tableArn, tableName: table[3], studioId }
  };
  verifyDrainRecord(options);
  return options;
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
  let catalog: Awaited<ReturnType<typeof persistence.listPromotions>> | undefined;
  const readCatalog = async () => {
    const rows = await persistence.listPromotions(studioId);
    if (rows.length > 100) throw new ReconciliationError('Promotion catalog capacity exceeded');
    if (catalog && !isDeepStrictEqual(catalog, rows)) {
      throw new ReconciliationError('Canonical catalog changed under the freeze');
    }
    catalog = rows;
    return rows;
  };

  await verifyFreeze();
  let capacity: PromotionCapacity | undefined;
  let count: number;
  let status: string;
  if (mode === 'reconcile') {
    const result = await reconcilePromotionCapacity(studioId, {
      listPromotions: readCatalog,
      getPromotionCapacity: (id) => persistence.getPromotionCapacity(id),
      initializePromotionCapacityIfAbsent: async (candidate) => {
        await verifyFreeze();
        return persistence.initializePromotionCapacityIfAbsent(candidate);
      },
      now: () => persistence.now()
    });
    if (result.status === 'VERIFIED_AFTER_RACE') {
      throw new ReconciliationError('Unexpected concurrent capacity initialization under exclusive custody');
    }
    ({ capacity, status } = result);
    count = capacity.count;
  } else {
    count = (await readCatalog()).length;
    capacity = await readCapacity(count);
    if (mode === 'verify-enable' && !capacity) {
      throw new ReconciliationError('Writer enablement requires reconciled capacity');
    }
    status = mode === 'verify-enable' ? 'ENABLEMENT_READY' : 'PREFLIGHT';
  }

  const finalCount = (await readCatalog()).length;
  const finalCapacity = await readCapacity(finalCount);
  if (finalCount !== count || !isDeepStrictEqual(finalCapacity, capacity)) {
    throw new ReconciliationError('Catalog count or capacity changed during reconciliation');
  }
  await verifyFreeze();
  return { status, count: finalCount, capacityState: finalCapacity?.state ?? 'ABSENT',
    ...(finalCapacity ? { reconciledAtISO: finalCapacity.reconciledAtISO } : {}) };
}
