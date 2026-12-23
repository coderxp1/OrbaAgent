# Real persistence: isolated SQLite adapter and image journal

## Implemented and validated, not deployed

`services/agent-runtime/src/durable/sqliteStore.ts` implements the durable contracts using real SQLite files and Node's built-in `node:sqlite`. Tested: Node 24.22.1 / SQLite 3.53.4. No new product dependency was installed. Export: `@orbaagent/agent-runtime/durable-store`. This is not another orchestrator.

Tests create fresh databases in private temporary directories. `createIsolated` exclusively creates a new 0600 file and initializes schema version 1; it refuses an existing file. `openExisting` requires Orba application/schema markers and never upgrades or initializes existing databases. No shared or production migration was applied. Deployment requires separate review and authorization.

## Transactions and isolation

- Records, project envelope, command receipt and audit commit together. Approval consumption also inserts its dispatch intent in that transaction.
- WAL, synchronous FULL, foreign keys, strict tables and JSON identity checks; bound SQL parameters and tenant/user predicates. The complete scoped graph validates cross-project references. Artifact storage keys have a unique owner mapping.
- Store instances bind to server-authenticated principals; command/scope mismatch fails. Same-tenant/different-user is a separate partition, not automatic sharing.
- Synchronous live server policy is mandatory for reads, mutations, decisions, consumption and dispatch. No default grant; Promise/truthy non-booleans fail. Tests use synthetic policies, not human approval evidence.
- Command keys are unique per tenant/user/project. Declared request digest AND server-computed payload fingerprint must match on replay. CAS runs inside BEGIN IMMEDIATE. Exact replay returns the committed receipt.
- Generic mutation cannot grant or consume approval. The decision method supplies actor/time. Consumption binds exact arguments to the queued execution and checks current project/task state, policy, expiry and version.

## Dispatch and restart recovery

Intents are not provider jobs. Claims are single-winner transactions with opaque lease tokens; read/list methods do not expose tokens. Acknowledgement requires a live fenced lease and stable provider receipt, and atomically updates execution/audit. Policy and active project/task/execution state are rechecked before claiming.

Expired claims become `unknown`, NEVER automatically pending: a dead worker might already have submitted. Unknown outcomes require provider-receipt reconciliation, not blind resubmission. No external job is submitted by the adapter.

22 real disk/process tests cover close/reopen and separate-process reads; CAS/approval/claim races; SQL-trigger rollback; process kill after writes before commit; process kill after a committed claim; restart-to-unknown; replay/substitution; tenant and user isolation; SQL constraints; expiry/live-policy checks; fenced receipts; existing/unrelated/symlink DB refusal. Only newly spawned disposable test processes are killed. No existing service or bridge is restarted/interrupted. CI source now builds shared/runtime packages before these subprocess tests; hosted CI was not run.

## Opt-in normal SDXL workflow

Operator settings `ORBA_PROJECT_PERSISTENCE_ENABLED=true` plus an existing `ORBA_PROJECT_DB_FILE` enable the image journal. They are not client fields. No deployment setting was changed; module import opens no DB. Missing/unrecognized DB fails before model/worker execution.

After successful server image generation, the journal captures/checks delivered bytes and persists a Project, Task, capture Execution, verification Execution and Artifact. Publication waits for commits. The Project is titled **Retain verified generated image**: it captures the delivered output, not a fabricated GPU execution timeline. It does NOT make SDXL job submission restart-safe.

In this mode, artifact reads require persisted tenant+user ownership and recheck the stored hash. Same-tenant foreign users receive 404, other tenants are rejected, altered bytes are not served. Unindexed legacy/upload artifacts are intentionally unavailable until an authorized backfill/ownership policy exists. Do not enable this mode for general rollout yet. With the flag off, legacy tenant-level retrieval remains; per-user ACL completion is not claimed for that mode.

The integration test traverses normal chat/orchestrator/dispatch -> controlled worker response -> actual ingest -> strict image verification -> actual SQLite commits -> reopen -> authenticated retrieval/tamper denial. Model/generation responses are fixtures, not live GPU proof. Original SDXL source is unchanged.

## Remaining acceptance

Human security review; storage suitability/scale; backup/restore and power-loss testing; team membership and credential vault; reviewed migration/backfill/deployment; durable job integration through held paths; live provider reconciliation; general Project UI/API; immutable objects against hostile host writers; real provider evidence. SQLite process recovery is not distributed persistence or production readiness.

## Product and reconciliation increment

Read-only `/api/projects` and `/api/projects/[projectId]` endpoints now expose server-authenticated owner-scoped views, without provider receipts, lease tokens or request digests. `/app/projects` is linked from Orba navigation and polls persisted status only. Artifact locators are optional, path-validated, tenant/storage-key bound and used only for already verified artifacts; existing locator-less records do not gain invented URLs. No database schema migration was needed.

`reconcileProvider` persists a trusted server worker's normalized observation only for an existing bound receipt. Policy, scope, project, execution request digest and optimistic version are checked. Idempotent replay is bound to observation contents; it does not fail merely because the successful original mutation advanced the version. Unknown receipt-less submissions cannot adopt a guessed provider ID. Cancellation request survives a still-running/unknown observation; terminal conflict cannot regress completed execution. Provider success leaves Task/Project completion pending their mandatory artifact evidence.

A dedicated read-only MPT reader maps the inspected reference protocol and checks instance binding before an owned status request. It never submits/deletes a task and cannot establish the installed service's behavior. No public route accepts arbitrary provider IDs or observation objects. Live MPT validation still needs the existing endpoint/root.
