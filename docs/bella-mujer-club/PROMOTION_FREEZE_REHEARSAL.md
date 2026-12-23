# Isolated AWS promotion freeze rehearsal

**Future, separately authorized exercise. No live result is recorded here.** Use this before the [production freeze](./PROMOTION_WRITER_OPERATIONS.md#freeze-and-drain). The generator only prints JSON. It has no AWS connection or mutation path. Never use production to test enforcement.

## Isolation and setup

1. Obtain written approval for the isolation mode, account, region, cost limit, expiry, cleanup owner, logging and exact reviewed commit before provisioning. The default mode uses a disposable non-production account with no access or trust path to production. Independently verify both account numbers. For the single-account MVP use the additional controls below. Work in a clean shell with AWS CLI v2, Node, no inherited credentials or endpoint overrides, and private files outside the repository. Disable CLI history and debug output. Set `AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true` and `AWS_MAX_ATTEMPTS=1`. Use explicit named profiles, region and JSON output throughout.
2. Use a unique 16-character lowercase hex suffix from `openssl rand -hex 8`. Require a fresh, empty, tagged `bm-freeze-lab-<suffix>` table, on demand, String HASH `pk`, String RANGE `sk`, no indexes, TTL, replicas, triggers or existing policy. Create only in the separately authorized lab. Record tag, owner, table ARN and TableId. Never adopt an existing table or use a production stack, data, credentials or the production reconciliation CLI.
3. Separate the lab controller (setup, fixture reset outside freeze, policy revisions, observation and cleanup) from two short-lived test identities (`probe` and `operator`). For policy isolation, **both test identities** need independently verified, otherwise sufficient item, batch and PartiQL write grants on just the disposable table. Neither may change controls. This deliberately exercises the explicit denies even with identity allows. Only the lab operator's exact STS UserId is excepted. Do a second pass with production-equivalent restricted operator grants. Test identities, policies and any temporary grants must expire or be removed. Enable CloudTrail management and DynamoDB table data events for the lab.
4. Before **every** control change, fixture reset, request and cleanup, recheck `sts get-caller-identity` against the signed-off account and principal, region, exact ARN, tag and TableId against independent controller reads, isolation and time remaining. Abort on any discrepancy. Check that an identity denied by the policy still has its baseline grants. Use the controller for strong before/after reads. Never log credentials, raw request headers, real customer data or bearer tokens.

## Single-account MVP

This option shares an administrative boundary. It tests policy behavior on a fresh table only. It cannot establish account isolation or prove the deployed configuration. If separation cannot be enforced, stop and use the independent account option. Never change the production reconciliation command or its target for this exercise.

- Restrict the window to at most 24 hours in `us-east-1`. Before setup have the owner independently record the account and actual Club table ARN from the stack and DescribeTable, the reviewed SHA, the random run ID and the UTC deadline. Pin the new TableId from creation in the private record. Set the table tag `BMFreezeRun` to that run ID. Never derive the expected ID from a later read of the table being tested.
- Use separate short-lived lab roles for controller, probe, operator and writer equivalent. The existing admin and dev profiles resolve to the same administrator and cannot serve as lab identities. Restrict trust and sessions to the approved users and window. Limit DynamoDB grants to the exact disposable ARN and explicitly deny access to all other DynamoDB resources. Allow only required actions. Scope bulk job controls separately to supported lab resources, or stop if isolation is unavailable. Verify no role chaining, IAM changes, production invocation or other path to Club resources. Check policies and grants without probing live Club data. The controller alone manages the lab table and policy. Keep administrative setup privileges out of test sessions.
- Use dedicated private S3 storage with lab-only permissions and lifecycle cleanup. Capture management evidence through existing event history where available. Scope new CloudTrail data events to the exact lab table ARN. Never change existing production trails or collect unrelated payloads. Keep evidence outside disposable storage. Stop on unexpected spending, an identity or table change, insufficient time for cleanup or a missing control. Reserve time for cleanup before expiry. If access expires, obtain fresh cleanup authorization and reverify ownership.
- Recheck the exact ARN, TableId, run tag, region, STS identity and expiry before each operation, including deletion. The generator checks supplied metadata offline and cannot authenticate it or enforce permissions. Keep the manifest in the private run directory. Never reuse it across tables, operator sessions or windows.

## Generate the case file locally

From the repository root set `LAB_TABLE_ARN`, `PRODUCTION_ACCOUNT` (verified operational account), `LAB_OPERATOR_USER_ID` and `LAB_DIR` (new private absolute directory). The three-argument form rejects the operational account. The single-account path also requires `--same-account` and a private binding file. Set `LAB_MODE` to `separate` or `same`. For `same`, export `CLUB_TABLE_ARN`, `LAB_RUN_ID`, `LAB_TABLE_ID` and `LAB_EXPIRES_AT` from the approved record (canonical UTC with milliseconds). Set `CONTROLLER_PROFILE` to the verified temporary controller. Use the lab operator's current assumed-role STS UserId, never the administrator ID.

```bash
set -euo pipefail
umask 077
npm run backend:build
: "${LAB_DIR:?}" "${LAB_TABLE_ARN:?}" "${PRODUCTION_ACCOUNT:?}" "${LAB_OPERATOR_USER_ID:?}"
extra=()
case "${LAB_MODE:?}" in
  same)
    # Read lab metadata only after verifying the controller session and approved target.
    [[ "$LAB_RUN_ID" =~ ^[0-9a-f]{16}$ && "$PRODUCTION_ACCOUNT" =~ ^[0-9]{12}$ ]]
    [[ "$LAB_TABLE_ARN" == "arn:aws:dynamodb:us-east-1:$PRODUCTION_ACCOUNT:table/bm-freeze-lab-$LAB_RUN_ID" ]]
    controller=(aws --profile "${CONTROLLER_PROFILE:?}" --region us-east-1 --no-cli-pager --output json)
    "${controller[@]}" dynamodb describe-table --table-name "$LAB_TABLE_ARN" --query 'Table.{TableArn:TableArn,TableId:TableId,TableStatus:TableStatus}' > "$LAB_DIR/table.json"
    "${controller[@]}" dynamodb list-tags-of-resource --resource-arn "$LAB_TABLE_ARN" --query Tags > "$LAB_DIR/tags.json"
    node - "$LAB_DIR" <<'NODE'
const fs = require('node:fs');
const dir = process.argv[2];
const read = name => JSON.parse(fs.readFileSync(dir + '/' + name + '.json', 'utf8'));
const env = process.env;
fs.writeFileSync(dir + '/binding.json', JSON.stringify({
  clubTableArn: env.CLUB_TABLE_ARN, runId: env.LAB_RUN_ID,
  expectedTableId: env.LAB_TABLE_ID, expiresAt: env.LAB_EXPIRES_AT,
  table: read('table'), tags: read('tags')
}), { flag: 'wx' });
NODE
    extra=(--same-account "$LAB_DIR/binding.json")
    ;;
  separate) ;;
  *) exit 1 ;;
esac
node backend/dist/bin/prepare-promotion-freeze-rehearsal.js \
  "$LAB_TABLE_ARN" "$PRODUCTION_ACCOUNT" "$LAB_OPERATOR_USER_ID" "${extra[@]}" > "$LAB_DIR/manifest.json"
node - "$LAB_DIR" <<'NODE'
const fs = require('node:fs');
const dir = process.argv[2];
const manifest = require(dir + '/manifest.json');
const save = (name, value) => fs.writeFileSync(dir + '/' + name + '.json', JSON.stringify(value), {flag:'wx'});
save('policy', manifest.policy);
for (const c of manifest.cases) {
  save(c.name, c.input);
  console.log(c.name, c.caller, c.command, c.frozen);
}
NODE
```

Review the compact policy and each input. These are synthetic key probes, independent of application DTOs. For each case use its listed caller's verified profile, CLI subcommand and input file. For example, after the safeguards above, the mixed batch uses the following command. Gate each request individually and capture the result even when the command fails.

```bash
aws --profile "$PROBE_PROFILE" --region "$LAB_REGION" --no-cli-pager --output json \
  dynamodb batch-write-item --cli-input-json "file://$LAB_DIR/batch-mixed.json"
```

## Baseline, held freeze and restoration

1. **Positive baseline without the freeze.** Run each case with its named lab identity. Require success and verify effects. Before each case reset the affected synthetic keys with the controller. Start Put/INSERT targets absent, seed UPDATE/DELETE targets with the exact key plus `"probe":{"S":"seed"}`. For example, use the key in the corresponding `*-delete.json` as the item, adding the seed attribute. Keep CAPACITY absent before each conditional create. Strongly verify every key via `get-item --consistent-read`, including both sides of mixed requests. A missing positive control invalidates the corresponding deny test.
2. **Prepare frozen state.** Clear the fixtures. Seed the audit, creation-idempotency and balance keys with the seed attribute. Leave catalog, CAPACITY, directory and visit keys absent. Capture the full strong baseline. Verify reads of the synthetic promotion partition and metadata before and throughout the freeze. Preserve any needed audit record outside this disposable table.
3. **Install the reviewed deny.** As controller use `dynamodb put-resource-policy --resource-arn "$LAB_TABLE_ARN" --policy "file://$LAB_DIR/policy.json" --expected-revision-id NO_POLICY`. Save the opaque returned revision. Allow propagation and require repeated matching revision and parsed policy reads. After the [15-second update interval](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/rbac-considerations.html), attempt a change using an intentionally stale revision and a different harmless deny. Require a revision rejection and unchanged readback. A malformed request, permissions failure or rate limit does not test the revision check.
4. **Run the manifest in order without controller resets.** Recheck revision and strong item states before and after every case. Require the listed `frozen` outcomes. Directory Put, Update and Delete must succeed. The two unrelated client and visit transactions must commit fully. All other probe mutations must be denied, including mixed orders, unrelated-only batches and PartiQL. Confirm the entire mixed transaction and both batch keys remain unchanged. Confirm the operator cannot put via transaction, use extra or missing attributes, or write another partition. Only the final operator conditional create succeeds. Verify the exact seven attributes. Repeat that request and require `ConditionalCheckFailedException` and an identical strong reread. This tests the command's condition. IAM alone cannot protect the sort-key value or enforce a create condition.
5. **Classify accurately.** Require an explicit DynamoDB authorization failure attributable to the freeze for each denied request. Inspect every [BatchExecuteStatement response](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_BatchExecuteStatement.html) even on HTTP 200. Require denial of every attempted mutation. For success require no errors or unprocessed items. Validation, throttling, generic cancellation, timeouts, conditional failures outside the explicit retry, and missing or inconclusive evidence all fail the run. Missing IAM context cannot be injected with a normal data request. Keep that coverage labeled as local modeling.
6. **Bulk control.** Within the authorized lab use the [AWS bulk put example](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/BulkPutItems.Requesting.html) and a supported client. Restrict the probe's bulk write permission to the lab table and S3 access to disposable same-account input and output prefixes. Use a single JSON Lines record `{"Item":{"pk":{"S":"STUDIO#bella-mujer#PROMOTIONS"},"sk":{"S":"LAB-BULK"}}}`, format `DYNAMODB_JSON`, output type `ERROR`, separate empty output prefix and fresh token per attempt. Before freeze prove success, verify terminal completion and remove the synthetic row. Under freeze require a DynamoDB authorization denial, no item, and no outstanding job. Inspect the [operation status and data events](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/BulkPutItems.Considerations.html). A missing client feature or S3 error supplies no evidence. Stop on unsupported policy actions or unclear regional coverage.
7. **Restore and repeat.** Verify the exact revision and delete the lab-only policy with that expected revision. Confirm stable absence and repeat the positive controls. Repeat the lifecycle with a pre-existing harmless deny (for example, Scan on this table), generating the merged policy via the runbook's prior-policy procedure. Require the prior deny to remain effective, stale restoration to fail, and conditional restoration to preserve the exact prior document. With restricted operator grants, verify the operator's conditional create and inability to mutate other keys, using independent probe controls. Separately test a disposable equivalent of the deployed writer role against the same lab table. Before and after freeze require scoped transactions to work and direct and out-of-scope writes to fail. During freeze require the protected transaction to fail. Escalate any discrepancy before production.

## Evidence and cleanup

Retain a private, redacted record with exact Git SHA, manifest and policy hashes, UTC times, account/region, tag, table identity, caller IDs, effective grants, revision history, request IDs, expected and observed outcomes, strong before/after comparisons, CloudTrail correlations, control failures and cleanup receipts. Record propagation observations separately from authorization evidence.

On success or failure stop callers, account for outstanding jobs and retain evidence. Verify lab identity and ownership again. Restore the saved policy using revision checks, then delete only the disposable table and verify absence. Remove dedicated fixture objects and versions, empty temporary buckets, temporary grants, test identities and lab-only logging resources as approved. Preserve required retained evidence. Escalate drift or incomplete cleanup to the lab owner. A pass requires every control, evidence review and verified cleanup. It does not replace the separate production preflight, drain or smoke gates.
