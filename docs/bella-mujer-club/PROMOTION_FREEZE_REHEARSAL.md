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

## Automated single-account workflow

**Preparation only.** The owner selected this mode for the MVP. The [local runner](../../backend/rehearsal/run.py) is separate from CDK and both production commands. It uses the existing compiled TypeScript generator and merger. Python 3.12 with an isolated, pinned boto3 client provides the bulk APIs missing from the repository's Node client. No AWS access occurs in the default command, preview or tests.

```bash
umask 077
npm run backend:build
python3 backend/rehearsal/run.py
# Choose an absolute private work directory outside the checkout.
python3 -m venv "${WORK:?}/venv"
py="$WORK/venv/bin/python"
"$py" -m pip install -r backend/rehearsal/requirements.txt
"$py" -m unittest discover -s backend/rehearsal -v
```

From a trusted clean checkout, independently verify and privately record the following JSON fields in `$WORK/approval.json` (0600). Keep retained evidence on encrypted storage. Review permissions, ownership, spending, existing trail copies, session custody and absence of conflicting automation before signing. Restrict access to the lab resources throughout. Protect the AWS config, CLI, Python installation, PATH and built files. Never use untrusted credential processes or CLI history. The tool cannot enforce exclusive access by the account administrator.

| Required field | Approved value |
|---|---|
| account, region | 12-digit string, `us-east-1` |
| principalArn, userId, profile | Exact IAM user ARN, matching AIDA ID and named CLI v2 temporary login for setup and evidence only. Verify by STS. Neither existing administrator profile is a test role. |
| clubTableArn | Existing Club ARN independently verified from stack output and DescribeTable |
| runId, tableArn | New `openssl rand -hex 8` and exact ARN for `bm-freeze-lab-<runId>` |
| sha, expiresAt | Reviewed merged 40-hex HEAD and canonical UTC timestamp with milliseconds. Reserve 4–24 hours before starting. |
| approvalRef, cleanupOwner, costLimitUSD | Private written authorization reference, owner alias (simple letters, numbers, dot, hyphen or underscore) and approved numeric limit from 0.10 to 5 USD |

```bash
tool=backend/rehearsal/run.py
"$py" "$tool" plan "$WORK/approval.json" > "$WORK/preview.json"
```

Review the digest and full preview including role grants, trust, selectors and 34 cases. The placeholder ID and session in the preview cannot supply a live binding. Approve that digest and action independently. The digest prevents an accidental change of inputs. It does not authenticate consent. Start with no AWS environment variables. **Only after separate written live authorization**, set `APPROVED_DIGEST` from the signed record and use this single command with a new private directory.

```bash
"$py" "$tool" run "$WORK/approval.json" --directory "$WORK/run" --authorize "run-${APPROVED_DIGEST:?}"
```

The command checks tracked HEAD, rebuilds, verifies the pinned custodian, compares stack and Club metadata and rejects a pre-existing table. It creates the lab, pins TableId from CreateTable, regenerates inputs using independent reads and runs three lifecycles (absent policy, prior Scan deny, restricted operator). Each has before, frozen and restored passes. It includes writer transactions, direct and out-of-scope controls, conditional retries, bulk submission and terminal evidence. A failed request, ambiguous cancellation, partial batch, changed policy or missing correlation prevents success. Expect fail-closed stops if AWS normalizes policy documents differently, propagation exceeds the observation interval or the requested evidence is unavailable.

### CloudTrail startup and failure triage

The first live attempt stopped at logging verification before table creation. The owner reported independent confirmation of cleanup. The old combined diagnostic cannot identify the failing check. No data-plane enforcement result was obtained.

Before starting logging, verify the trail, bucket, run tags and exact approved advanced selector. Field order alone is immaterial. Extra conditions, missing conditions, duplicate entries, other resources or basic selectors stop the run. After one StartLogging call, recheck ownership and scope on each observation. Only an explicit false IsLogging at startup permits waiting (13 reads at most, five seconds between attempts). A delivery error, malformed status, API error or later logging loss stops execution immediately. The runner must observe active logging before creating the disposable table.

Inspect private `logging-selectors` and `logging-status` events by phase, attempt and request ID. Delivery errors are recorded as a flag without the raw message. Active status alone cannot establish delivery. Require the existing independent CloudTrail correlation checks. Preserve failure evidence, verify cleanup and use a new preflight, window, run ID and authorization for another attempt. Never replay a prior approval.

### Temporary scope and isolation

Use the preview as the exact IAM review artifact. For prefix `bm-freeze-lab-<runId>`, all five roles use the suffixes below, one inline policy each, an exact custodian and session name, a four-hour maximum STS session and a hard UTC deny. They cannot assume roles, change IAM, invoke Lambda or access other tables. No keys, permanent grants, CloudFormation lab stack, Lambda, API, indexing or replication. Before allowing the run, verify no competing policies, untrusted resource grants, existing sessions or path back to Club. Only the named custodian login may refresh. Lost test credentials invalidate that pass.

| Identity | Resources and permissions |
|---|---|
| controller | One on-demand table named by the prefix. CreateTable, TagResource, DescribeTable, DescribeTimeToLive, DescribeKinesisStreamingDestination, ListTagsOfResource, Get/Put/DeleteResourcePolicy, Get/Put/DeleteItem, Scan and DeleteTable. |
| operator and probe | PutItem, UpdateItem, DeleteItem, BatchWriteItem and three PartiQL mutation actions only on this table. Positive baseline and restored controls validate otherwise sufficient grants. |
| probe only | BulkPutItems on the run-tagged table. StartBulkOperation only on the regional account bulk-operation/* namespace. S3 ListBucket with input prefix, GetObject under in/, PutObject and AbortMultipartUpload under out/. |
| restricted | GetItem/Query for three promotion partitions. Direct catalog PutItem with present leading key and all seven attributes, no extra names, absent enclosure and no returned old values. The command still owns key values and the create condition. |
| writer | Deployed DynamoDB conditions copied for the experiment. GetItem for catalog and creation, transactional PutItem for all three partitions and transactional UpdateItem/DeleteItem for catalog only. |

The existing custodian needs the following capabilities for the run only. Do not create another administrator or grant the test sessions these permissions.

- STS GetCallerIdentity and AssumeRole for those five roles. IAM CreateRole, TagRole, GetRole, ListAttachedRolePolicies, ListRolePolicies, GetRolePolicy, PutRolePolicy, DeleteRolePolicy and DeleteRole on those names. No PassRole.
- CloudFormation DescribeStacks for BellaMujerApiStack and DynamoDB DescribeTable for the Club and lab metadata. Read-only ListBulkOperations across the approved region and DescribeBulkOperation only for the exact returned job. No job cancellation. Stop on any outstanding regional job. No Club item read or write.
- One [account-regional bucket](https://docs.aws.amazon.com/AmazonS3/latest/userguide/gpbucketnamespaces.html) named `<prefix>-<account>-us-east-1-an`. CreateBucket, TagResource, GetBucketTagging, GetBucketVersioning, GetBucketPublicAccessBlock, PutLifecycleConfiguration, GetBucketPolicy, PutBucketPolicy, ListBucket, ListBucketVersions, ListBucketMultipartUploads, DeleteBucket and scoped PutObject (one synthetic input), GetObject (input verification and trail logs), DeleteObject (lab prefixes). Block public access, no versioning, one-day lifecycle with incomplete upload expiry. [CloudTrail delivery](https://docs.aws.amazon.com/awscloudtrail/latest/userguide/create-s3-bucket-policy-for-cloudtrail.html) gets GetBucketAcl and PutObject only under the account log prefix with the exact source trail and owner ACL.
- One regional trail named by the prefix. CreateTrail, AddTags, GetTrail, ListTags, PutEventSelectors, GetEventSelectors, GetTrailStatus, StartLogging, StopLogging, DeleteTrail. LookupEvents for management correlation. No edits to existing trails. [Advanced selectors](https://docs.aws.amazon.com/awscloudtrail/latest/APIReference/API_AdvancedFieldSelector.html) require Data, AWS::DynamoDB::Table and exact ARN equality. Only matching events are retained in the private journal. Management history is filtered by operation then request and principal in memory.

### AWS evidence and open gates

- [DynamoDB authorization](https://docs.aws.amazon.com/service-authorization/latest/reference/list_dynamodb.html) classifies EnclosingOperation as String. [IAM guidance](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_condition-single-vs-multi-valued-context-keys.html) advises against set operators on scalars. The [transaction example](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis-iam.html) and deployed writer use ForAnyValue. Preserve the experiment, require real direct and transactional outcomes, and separately review discrepancies. [LeadingKeys and Attributes](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/specifying-conditions.html) support a narrow temporary operator, subject to live verification and exclusive custody.
- [Bulk permissions](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/BulkPutItems.Considerations.html) expressly say the start checks the table policy. The [general support matrix](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/rbac-iam-actions.html) does not explicitly list bulk. The table action and start are distinct. A job ID does not exist before start. No lab identity gets wildcard monitoring or cancellation. Require independent approval of this start scope with the exact table allow and explicit other-table deny. If that isolation cannot be established, **stop**. Require policy acceptance, a completed positive job, explicit table-action denial and no outstanding job. Correlate StartBulkOperation management records and BulkPutItems service events by operation ARN. A rejected start should create no job.
- [Event history](https://docs.aws.amazon.com/awscloudtrail/latest/userguide/view-cloudtrail-events.html) covers regional management events for 90 days. [DynamoDB data calls](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/logging-using-cloudtrail.html) require explicit logging. Allow delivery lag. Correlation for denials, PartiQL and bulk still needs AWS validation. Never infer a pass from missing records. Independently review request IDs, role custody, deny attribution and cleanup before signing a result. The [production concurrency gate](./PROMOTION_WRITER_OPERATIONS.md#outstanding-production-controls) remains separate.

### Cost and recovery

The offline model made about 44,000 service requests plus STS checks, predominantly metadata. Plan roughly 1.5–3.3 hours at 50–120 ms per call with propagation and delivery margin. Keep 15 minutes for cleanup. In us-east-1, budgeting 10,000 [CloudTrail data events](https://aws.amazon.com/cloudtrail/pricing/) at $0.10 per 100,000, 2,000 writes and 8,000 strong reads at [DynamoDB rates](https://aws.amazon.com/dynamodb/pricing/) of $0.625 and $0.125 per million, three tiny standard bulk rows (1 KB minimum each), 2,000 [S3](https://aws.amazon.com/s3/pricing/) PUT/LIST and 2,000 GET plus brief storage gives about $0.03. Allow $0.10 for the isolated exercise. Each extra paid management copy could add about $2 per 100,000 events. Check existing trails, Config, security tooling, transfer and taxes before approval. The limit is an owner-monitored stop, not a billing cap. Abort on unexpected spend.

On failure the runner attempts evidence collection and verified cleanup. Even an unexpectedly accepted frozen job must reach a verified terminal state before policy restoration and deletion. Preserve the approval, preview, private 0600 journal and atomic state file. Correlate the sanitized receipt with management history and check for leftovers even after a normal exit. With confirmed exclusive custody, a stopped process, unchanged approved window and **separate cleanup authorization**, resume cleanup only.

```bash
"$py" "$tool" cleanup "$WORK/approval.json" --directory "$WORK/run" --authorize "cleanup-${APPROVED_DIGEST:?}"
```

The runner checks ownership, terminal jobs, prior policy and revision, removes the lab table, stops and removes its trail, empties and removes the bucket and removes inline grants and roles. It verifies absence. It never adopts an unreceipted creation or blindly replays a write. An ambiguous creation, policy or bulk response, interrupted delete before service acceptance, active job, changed ID, unexpected objects or versions, expired window or lost state may require owner recovery. Stop callers, inventory exact tagged resources, use original creation and management receipts and obtain fresh cleanup authority before resolving any ambiguity. Never edit the journal to force success. Lifecycle expiration is asynchronous and does not remove the bucket or other resources. Do not reuse the run ID even after cleanup.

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
