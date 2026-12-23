# Bella Mujer Club implementation plan

Club will be reconstructed incrementally on the production Bella Mujer Studio stack. The prior prototype supplies product and UX evidence; it does not supply production code.

## Phase 0 — Product blueprint

**Completed.**

Goal: formalize accepted prototype decisions, boundaries, unknowns, and the incremental plan before production Club code is written.

Deliverable: documentation only. No routes, components, APIs, persistence, authentication changes, infrastructure, dependencies, or deployments.

## Phase 1 — Visual foundation and Club shell

**Preview shell implemented.** The `/admin/club` experience uses demonstration-only component state and does not persist or modify Club data.

Goals:

- create reusable Bella Mujer visual primitives/tokens where appropriate;
- create a mocked Club administrator shell;
- establish the `/admin/club` visual experience;
- use the previous prototype as inspiration; and
- test a richer hierarchy without redesigning the entire application.

Boundaries: no DynamoDB Club persistence and no production mock JSON added as a substitute for a backend.

## Phase 2 — Club persistence/domain infrastructure

**Completed and deployed successfully in production.**

Implemented architecture:

- create dedicated Club persistence, separate from Gift Cards;
- use one DynamoDB table with base `pk`/`sk` keys and no secondary indexes initially;
- store the client directory in each `STUDIO#<studioId>` partition;
- store each client's immutable Visits, append-style Ledger, and materialized Balance in a per-client aggregate partition;
- make domain records tenant-aware through `studioId`;
- use consistent direct reads for core aggregate records;
- update Balance with optimistic versioning in the same transaction as Visit and Ledger writes; and
- use immutable visit identity plus a request fingerprint as the persistence half of future API idempotency.

The base-table layout supports bounded client-directory and chronological ledger Queries. A phone/name lookup index will be considered only for a reviewed future access pattern.

Tenant awareness is preparation in the data shape, not a SaaS implementation.

## Phase 3 — Protected Club admin APIs

**Completed, deployed, and production-validated.**

Phase 3 was built as small, independently testable slices.

### Client-management foundation

**Deployed successfully in production and production-smoke-tested.**

The first slice adds protected administrator APIs to:

- create a client with an atomic zero-balance aggregate;
- list client profiles through a bounded DynamoDB Query; and
- read one client profile with its Balance.

All client records are scoped by the server-controlled `CLUB_STUDIO_ID=bella-mujer` configuration. HTTP clients do not submit or select tenant identity. This is tenant-aware data scoping for the current single studio, not multi-tenant authorization. Phone uniqueness, phone/name search, QR, invitations, PINs, and member access are outside this slice.

### Visit, loyalty, and ledger slice

**Deployed successfully in production and production-smoke-tested.**

This slice adds protected administrator APIs for:

- visit registration;
- server-authoritative loyalty computation; and
- ledger/history reads.

The server-controlled `CLUB_STUDIO_ID=bella-mujer` scopes every operation. HTTP clients supply eligible spend but never compute or supply stamps, carry, balance versions, or ledger movements. The confirmed algorithm awards one stamp when accumulated eligible spend reaches `$300 MXN`, caps the result at one stamp per visit, and retains all excess carry.

`Idempotency-Key` maps one-to-one to immutable Visit identity. The same normalized request can be replayed safely without another award; conflicting reuse is rejected. Each new outcome remains one transaction containing immutable Visit and append-style Ledger puts plus an optimistic Balance update. The Ledger remains the audit source, and the history API uses a bounded, newest-first Query without Scan or secondary indexes.

QR identification, rewards, referrals, member access, and an `ADMIN_ADJUSTMENT` mutation API remain separate later capabilities.

Production validation covered authenticated visit registration, the accumulated-spend threshold, the one-stamp-per-visit cap, carry preservation, idempotent replay, ledger/history reads, and final Balance consistency. A production-only Cognito subject-validation defect discovered during smoke testing was corrected and redeployed before Phase 3 was closed.

## Phase 4 — Connect Club admin UI

**Completed.**

The operational administrator UI now uses the protected production APIs. It provides:

- client management;
- current Balance presentation;
- visit registration;
- server-authoritative loyalty outcomes; and
- auditable, paginated ledger/history.

This completed the first operational Club milestone.

## Phase 5 — Member access

Member access is deliberately split into independently reviewed slices; it must not be implemented in one PR.

### Phase 5A — Member-access security architecture

**Selected in this documentation/security-design phase.**

[MEMBER_ACCESS_SECURITY.md](./MEMBER_ACCESS_SECURITY.md) defines:

- dedicated access persistence and bounded primary-key patterns;
- opaque access handles and one-time invitations;
- 6-digit PIN policy, salted/peppered scrypt verification, and throttling;
- opaque in-memory bearer sessions for the current hosting topology;
- member authorization, IAM boundaries, reset, and revocation; and
- security threats, mitigations, and implementation sequencing.

This phase makes no code, infrastructure, or deployment changes.

### Phase 5B — Member-access persistence and backend auth foundation

Implementation status:

- **5B1 complete:** `ClubAccessTable`, persistence, crypto, and pepper foundations;
- **5B2 complete:** administrator invitation and full-reset lifecycle;
- **5B3 complete:** member enrollment, login, logout, and sessions; and
- **5B4 complete:** the separate zero-cache member session Lambda authorizer
  and its minimal authenticated session probe.

**5B1–5B4 are implemented.** Production deployment and security validation are complete.

### Phase 5C — Administrator access-management UI

**Implemented:**

- generate or regenerate access;
- copy or use the native share sheet for the one-time private activation link;
- perform full access reset; and
- present access state safely without redisplaying raw invitation secrets.

One-time activation links remain in component memory only, and lifecycle mutations are never
retried automatically. **Phase 5C is implemented.**

### Phase 5D — Member enrollment/login UI

**Implemented:**

- create the `/club` member route;
- capture and scrub the invitation token;
- enroll and confirm a 6-digit PIN;
- perform later PIN login;
- keep the opaque session in memory only; and
- log out and revoke the session.

**Phase 5D is implemented.** Phase 5 implementation is functionally complete in code.

### Phase 5 production validation

**Phase 5 is implemented, deployed, production-validated, and production-complete.** The exact
application HEAD `d5ff2964cbfe70d639d0eed5015320ab213313d6` deployed successfully, the AWS stack
is stable at `UPDATE_COMPLETE`, and the current GitHub Pages deployment succeeded. A controlled
production member-access smoke successfully covered the administrator flow, synthetic member
fixture lifecycle, invitation and enrollment, replay and invalid-PIN rejection, valid login,
authenticated member authorization, reset-driven invalidation, activation-URL scrubbing, browser
storage safety, and exact fixture cleanup. No member credential material was retained in browser
storage, and the selected security architecture was not weakened.

Real production credential-Lambda path observations were 2.377457 s for enrollment, 1.612907 s
for invalid-PIN verification, and 1.389629 s for valid-login verification. These are end-to-end
credential-path observations, not isolated scrypt execution times; they show the selected scrypt
configuration was exercised in the real Lambda path with substantial headroom against the existing
15-second timeout.

The confirmed experience across these slices remains:

- private invitation/access generation;
- manual WhatsApp delivery;
- 6-digit PIN enrollment;
- secure login and session handling; and
- studio-controlled reset/regeneration.

The selected architecture remains separate from administrative Cognito identity. SMS/Twilio verification is **DISCARDED** and must not be migrated. WhatsApp is transport only, and QR remains separate from login.

```text
5A architecture/security decision
        ↓
5B backend persistence/auth foundation
        ↓
5C admin invitation/reset UI
        ↓
5D member enrollment/login UI
        ↓
production deployment + security validation
        ↓
Phase 5F UI/UX audit and design-system consolidation
        ↓
Phase 6 member Club experience
```

Each implementation slice receives its own model/reasoning recommendation, review, and validation.

## Phase 5F — UI/UX audit and design-system consolidation

Audit and deliberately improve the real Bella Mujer UI/UX before expanding the member-facing
product surface in Phase 6. The application now has enough administrator and member functionality
to evaluate as a coherent product before designing additional screens on unreviewed foundations.

### 5F0 — UI/UX tooling readiness

**Completed.** The project-scoped `frontend-design` and `ui-ux-pro-max` skills are available for
the audit, direction, implementation, and closure work.

### 5F1 — Read-only UI/UX audit

**Completed.** The evidence, 24 findings, and candidate direction are recorded in
[BELLA_MUJER_UI_UX_AUDIT.md](../BELLA_MUJER_UI_UX_AUDIT.md).

The audit evaluated the current production/repository UI across representative mobile, tablet, and
desktop viewports and used the two design skills complementarily:

- `ui-ux-pro-max` for usability, information architecture, accessibility, responsive behavior,
  forms, interaction/state behavior, hierarchy, consistency, and Angular/Material considerations.
- `frontend-design` for visual identity, distinctiveness, typography, composition, spacing, visual
  hierarchy, aesthetic coherence, and avoiding generic/template-like AI-generated UI.

`frontend-design` may challenge the existing visual system strongly. Angular Material and current
Bella Mujer tokens are implementation context, not a prohibition against significant visual
changes. Confirmed product behavior, security, accessibility, and functional correctness remain
hard boundaries. Both audits are read-only: they produce findings and proposed direction without
silently changing application behavior or code.

### 5F2 — Findings prioritization and design direction

**Direction documented.** [BELLA_MUJER_UI_UX_DIRECTION.md](../BELLA_MUJER_UI_UX_DIRECTION.md)
records the approved cross-product grammar, token/type/accessibility decisions, all 24 finding
dispositions, and the ordered Phase 5F3 remediation slices. It is the durable design authority for
remediation; implementation remains in Phase 5F3.

### 5F3 — Atomic UI/UX remediation

**Completed, deployed remediation production-validated.** The approved findings were implemented
through small, reviewable PRs rather than one bundled redesign. Each slice received its own validation
and review gate.

### 5F4 — UI/UX audit closure

**Completed on 2026-11-18.** Phase 5F4 re-audited `main` at
`a5925cac7d50defadffd46aeefe0b258c4c5e5d7`, closed all 14 `FIX_BEFORE_PHASE6` findings and all four
`IMPROVE_BEFORE_PHASE6` findings, confirmed the six deferred findings as non-blocking backlog, and
found no new Critical or High blocker. The closure evidence and 24-row status matrix are recorded in
[BELLA_MUJER_UI_UX_AUDIT.md](../BELLA_MUJER_UI_UX_AUDIT.md). Phase 6 remains separate and was not
started by this closure slice.

## Phase 6 — Client Club experience

**COMPLETED / DEPLOYED / PRODUCTION-VALIDATED.**

Completed member capabilities:

- Mi Club and stamp progress;
- transaction/stamp history;
- opaque identification QR.
- studio-wide active promotion read and member display.

### Phase 6 closure

- **6E0 architecture:** COMPLETE.
- **6E1 backend:** MERGED / DEPLOYED / PRODUCTION-VALIDATED (PR #110).
- **6E2 member UI:** MERGED / DEPLOYED / PRODUCTION-VALIDATED (PR #112).
- **6E:** CLOSED / PRODUCTION-VALIDATED.
- **Phase 6:** CLOSED / PRODUCTION-COMPLETE.

The reviewed 6E2 implementation HEAD was `360c4ec18024486d7e226dcb05f84e95e169f999`; the
production main merge is `01b0ba14da7cc355fffd2a7e7e05f25e73999607`. GitHub Pages workflow #87
completed successfully, including unit tests, Chromium E2E, Pages build, and deployment. Production
validation passed for empty and active member views and the core stamp progress, history, and QR
surfaces at mobile and tablet widths. The controlled temporary fixture was conditionally removed;
cleanup passed, the final promotion row count was zero, and no production data was left by validation.
Configurable administrator promotion management remains future Phase 7 work.

Member screens should emphasize progress, clarity, and beauty-oriented polish rather than administration.

## Phase 7 — Promotions and rewards

**IN PROGRESS — Phase 7A5a.** Phases 6 and 6E and slices 7A0 through 7A4 are closed. 7A5a owns production reconciliation, operator recovery, protected backend writers, and backend production validation. 7A5b owns frontend production capability activation after successful 7A5a production validation. The technical authority is [PROMOTION_ADMIN_ARCHITECTURE.md](./PROMOTION_ADMIN_ARCHITECTURE.md).

Promotion administration is decomposed into these gates:

```text
7A0 architecture authority — COMPLETE
7A1a persistence foundation — COMPLETE
7A1b reconciliation / capacity initialization — COMPLETE
7A2 protected admin read API — MERGED / DEPLOYED / PRODUCTION-VALIDATED / CLOSED
7A3a local-time and DTO foundation — COMPLETE
7A3b mutation handler — COMPLETE
7A3c dormant writer infrastructure — MERGED / DEPLOYED / PRODUCTION-VALIDATED / CLOSED
7A3 admin mutation API — CLOSED
7A4a administrator promotion API client — CLOSED
7A4b read-only administrator promotion catalog — MERGED / DEPLOYED / PRODUCTION-VALIDATED / CLOSED
7A4c1 gated promotion creation UX — MERGED / DEPLOYED / PRODUCTION-VALIDATED / CLOSED
7A4c2 gated promotion administration UX — MERGED / DEPLOYED / PRODUCTION-VALIDATED / CLOSED
7A4 administrator UI — CLOSED
7A5a production reconciliation, recovery, backend writer routes and validation — IN PROGRESS
7A5b production frontend capability — PENDING 7A5a PRODUCTION VALIDATION
```

The project owner confirmed the Phase 7A4c1 production smoke on 2026-11-30 after [PR #125](https://github.com/diegoaranab/bellamujerstudio/pull/125) and GitHub Pages deployment #100. Promotions loaded and rendered the catalog or empty state, Nueva promoción was absent, and production mutations were disabled.

[PR #126](https://github.com/diegoaranab/bellamujerstudio/pull/126) delivered the accepted Phase 7A4c2 workspace. Its P1 was corrected and independently reviewed. [PR #127](https://github.com/diegoaranab/bellamujerstudio/pull/127) stabilized two E2E synchronization tests with test-only changes. The owner confirmed production smoke PASS on 2026-12-01 for [GitHub Pages deployment #102](https://github.com/diegoaranab/bellamujerstudio/actions/runs/46660246101) at `fdc291e4680e9da61ec0a1e669d0f8b89b4bed58`. Promotions loaded and rendered the catalog or empty state. Nueva promoción, Editar, and Eliminar were absent. Navigation between Clientas, Inicio, and Promociones worked.

7A5a preparation includes the [single-account rehearsal tool](./PROMOTION_FREEZE_REHEARSAL.md#automated-single-account-workflow). Its offline exercises do not close the AWS enforcement, production concurrency, current workload inventory or deployment gates.

7A5a uses the [promotion writer operations runbook](./PROMOTION_WRITER_OPERATIONS.md) for target verification, freeze and drain, reconciliation, recovery, controlled route activation, smoke, and rollback. Production completion requires recorded live reconciliation, backend deployment and smoke evidence.

Rewards remain separate from Phase 7A and blocked on explicit economic approval. Reward stamp threshold, monetary amount, complementary-service economics, redemption economics, and referral reward are **NOT APPROVED**. Historical `$80` and `$120` examples are not requirements. No RewardDefinition or redemption implementation is included in Phase 7A. If later approved, validate rewards against the `$120 MXN/hour` average Club profitability reference, which is not a guaranteed per-appointment minimum.

## Phase 8 — Referrals and later features

**FUTURE**, after economics and the core workflow are stable:

- referrals and audited referral rewards;
- notifications;
- appointments inside Club; and
- richer profitability and behavior analytics.

## Prototype-to-production reconstruction

| Prototype concept | Production treatment |
|---|---|
| Client directory | Rebuild against the Club backend. |
| Local/mock client records | Replace with real DynamoDB `ClubClient` records. |
| Visit/payment registration | Rebuild as a protected administrator API and UI workflow. |
| Stamp counter | Replace with an auditable ledger plus derived/materialized balance. |
| Eligible-spend carry | Calculate server-side and preserve across visits. |
| QR | Use an opaque client lookup identifier; never use it as login or automatic stamp issuance. |
| Promotions draft | Rebuild later as configurable `Promotion` data. |
| Reward configuration | Rebuild as `RewardDefinition` only after economic approval. |
| Profitability panel | Treat as later analytics, not initial core scope. |
| Client access link | Implement the Phase 5A one-time digest-stored invitation and opaque access-handle design in Phase 5B–5D. |
| 6-digit PIN | Implement the selected salted, peppered scrypt verifier with authoritative throttling; never store plaintext. |
| Twilio verification | Do not migrate; **DISCARDED**. |
| Visual design | Preserve its spirit and rebuild through the Angular/Bella Mujer design system. |
| Prototype service copy | Reference the canonical Bella Mujer service catalog; do not duplicate/import it. |

The purpose is reconstruction, not code transplantation.

## Cross-phase quality gates

### Phase 6D status

- Phase 6D1: **MERGED / DEPLOYED / PRODUCTION-VALIDATED**.
- Phase 6D2: **MERGED / DEPLOYED / PRODUCTION-VALIDATED**.
- Phase 6D: **CLOSED / PRODUCTION-VALIDATED**.

Closure evidence: PR #107 merged to production as `097ddb37421083da33b762892ed0088b6ac10e2d`;
GitHub Pages workflow #82 succeeded. The production member QR smoke and physical phone-camera
scan passed. The scan remained identification-only and caused no visit or stamp mutation.

Every implementation phase should preserve these confirmed properties:

- administrative operations are authenticated;
- members cannot mutate their own loyalty;
- stamp calculation is server-authoritative;
- movements and administrative adjustments are auditable;
- duplicate processing cannot duplicate rewards;
- PII is absent from QR payloads, access URLs, and operational logs;
- access secrets and PINs are handled securely; and
- AWS permissions follow least privilege.

Decisions still classified **OPEN TECHNICAL DECISION** become confirmed architecture only through the relevant implementation/security review. The member-access security architecture is already selected in Phase 5A. Configurable business values must remain data/configuration rather than hidden constants.

Promotion mutation UX is guarded by a compile-time capability. Production and default local remain false during 7A5a. Only 7A5b may enable production after successful 7A5a validation.
