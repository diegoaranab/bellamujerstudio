import { isDeepStrictEqual } from 'node:util';
import { promotionAuditKey, promotionCreateIdempotencyKey, promotionPartitionKey } from '../club/club-keys';
import { promotionCapacityToDynamoItem } from '../club/club-persistence';

export class ReconciliationError extends Error {}

interface FreezeTarget {
  tableArn: string;
  studioId: string;
}

export const tableArnPattern = /^arn:aws:dynamodb:(us-[a-z]+-\d):(\d{12}):table\/([A-Za-z0-9_.-]{3,255})$/;

export function promotionFreezeStatements(target: FreezeTarget, operatorUserId: string) {
  if (!tableArnPattern.test(target.tableArn) || target.studioId !== 'bella-mujer' ||
      typeof operatorUserId !== 'string' || !/^(AIDA[A-Z0-9]+|AROA[A-Z0-9]+:[\w+=,.@-]{2,64})$/.test(operatorUserId)) {
    throw new ReconciliationError('Expected one Club table and a dedicated IAM user or assumed role session');
  }
  const studioId = target.studioId;
  const promotion = promotionPartitionKey(studioId);
  const timestamp = '2000-01-01T00:00:00.000Z';
  const metadata = [
    promotionAuditKey(studioId, timestamp, '00000000-0000-4000-8000-000000000001').pk,
    promotionCreateIdempotencyKey(studioId, '0'.repeat(64)).pk
  ];
  const capacityAttributes = Object.keys(promotionCapacityToDynamoItem({
    studioId, count: 0, state: 'READY', reconciledAtISO: timestamp
  }));
  const denial = { Effect: 'Deny', Principal: '*', Resource: target.tableArn };
  const put = 'dynamodb:PutItem';
  const changes = ['dynamodb:UpdateItem', 'dynamodb:DeleteItem'];
  const onPartitions = (keys: string[]) => ({ 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': keys } });
  const operator = { StringEquals: { 'aws:userid': operatorUserId } };
  const onCatalog = onPartitions([promotion]);

  return [
    // BatchWriteItem presents the complete key set. An all-protected test misses mixed batches.
    // No Club workload uses these APIs. Inventory and approve this table-wide scope first.
    { ...denial, Sid: 'PromotionFreezeMultiItemWrites', Action: [
      'dynamodb:BatchWriteItem', 'dynamodb:PartiQLInsert', 'dynamodb:PartiQLUpdate', 'dynamodb:PartiQLDelete',
      'dynamodb:BulkPutItems'
    ] },
    // Direct and TransactWriteItems mutations are authorized per item, including each Put.
    { ...denial, Sid: 'PromotionFreezeUnscopedWrite', Action: [put, ...changes],
      Condition: { Null: { 'dynamodb:LeadingKeys': 'true' } } },
    { ...denial, Sid: 'PromotionFreezeChanges', Action: changes, Condition: onPartitions([promotion, ...metadata]) },
    { ...denial, Sid: 'PromotionFreezeMetadata', Action: put, Condition: onPartitions(metadata) },
    { ...denial, Sid: 'PromotionFreezeOtherPrincipals', Action: put,
      Condition: { ...onCatalog, StringNotEquals: { 'aws:userid': operatorUserId } } },
    { ...denial, Sid: 'PromotionFreezeOperatorChanges', Action: changes, Condition: operator },
    { ...denial, Sid: 'PromotionFreezeOperatorOtherPartitions', Action: put,
      Condition: { ...operator, 'ForAllValues:StringNotEquals': { 'dynamodb:LeadingKeys': [promotion] } } },
    // Only an unenclosed Put is eligible. EnclosingOperation is a scalar, independent of LeadingKeys.
    { ...denial, Sid: 'PromotionFreezeEnclosedPut', Action: put,
      Condition: { ...onCatalog, Null: { 'dynamodb:EnclosingOperation': 'false' } } },
    { ...denial, Sid: 'PromotionFreezeUnscopedPutAttributes', Action: put,
      Condition: { ...onCatalog, Null: { 'dynamodb:Attributes': 'true' } } },
    { ...denial, Sid: 'PromotionFreezeUnexpectedAttribute', Action: put,
      Condition: { ...onCatalog, 'ForAnyValue:StringNotEquals': { 'dynamodb:Attributes': capacityAttributes } } },
    // An allowlist alone permits a subset. Deny if no requested name matches a required name.
    // IAM cannot check sk values, field contents or the create-only condition. Custody is mandatory.
    ...capacityAttributes.map((name) => ({
      ...denial, Sid: 'PromotionFreezeRequire' + name, Action: put,
      Condition: { ...onCatalog, 'ForAllValues:StringNotEquals': { 'dynamodb:Attributes': [name] } }
    }))
  ];
}

export function promotionFreezePolicy(target: FreezeTarget, operatorUserId: string, priorPolicy: unknown) {
  const prior = (priorPolicy === null ? { Version: '2012-10-17', Statement: [] } : priorPolicy) as
    { Version: string; Statement: unknown };
  const statements = Array.isArray(prior?.Statement) ? prior.Statement : [prior?.Statement];
  if (prior?.Version !== '2012-10-17' || statements.some((s) =>
    !s || typeof s !== 'object' || Array.isArray(s) || String(s.Sid).startsWith('PromotionFreeze'))) {
    throw new ReconciliationError('Invalid prior policy or a promotion freeze already exists');
  }
  const policy = { ...prior, Statement: [...statements, ...promotionFreezeStatements(target, operatorUserId)] };
  if (Buffer.byteLength(JSON.stringify(policy)) > 20 * 1024) {
    throw new ReconciliationError('Merged table policy exceeds the DynamoDB policy size limit');
  }
  return policy;
}

export function verifyPromotionFreezePolicy(policy: unknown, target: FreezeTarget, operatorUserId: string, priorPolicy: unknown) {
  if (!isDeepStrictEqual(policy, promotionFreezePolicy(target, operatorUserId, priorPolicy))) {
    throw new ReconciliationError('Live table policy differs from the recorded prior policy plus the required freeze');
  }
}
