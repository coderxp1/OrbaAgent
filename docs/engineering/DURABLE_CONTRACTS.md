# Durable project contracts - prepared, not persisted

## Boundary and current implementation

`@orbaagent/shared/durable-contracts` exposes strict versioned schemas, graph consistency checks, compare-and-swap transition checks, idempotent command checks, exact approval binding checks, and the `DurableProjectStore` interface. The held shared root export is untouched. This is preparation for the existing Orba control plane, not another orchestrator or a second project engine.

The initial pure contracts now have an opt-in real SQLite adapter and isolated disk/process tests; see SQLITE_PERSISTENCE.md. Existing orchestration managers remain process-local outside the explicitly integrated path. No shared/production migration, worker activation or runtime permission-engine approval enabling occurred. Pure contract tests remain distinct from the real storage tests.

All untrusted stored/wire records must pass `DurableRecordSchema` and graph validation, not just a per-kind structural schema. The server constructs principal scope from authenticated identity. Client-supplied user/tenant IDs, evidence objects, approval booleans, policy versions and argument hashes are never authority. Authorization and membership must be checked before loading a graph and again at mutation/dispatch time. Default artifact access is owner-only; team sharing requires a separately reviewed membership/ACL contract.

## Records

- **Project:** persistent outcome unit, version, lifecycle, complete task IDs and explicitly mandatory tasks. Completion requires every mandatory task to be complete with valid proof.
- **Task:** frozen specification version, mandatory/optional artifact or check criteria, evidence linked to verifier executions and exact artifact hashes. Even an all-optional specification cannot complete without executed verification. Duplicate IDs/criteria/evidence fail. Verifier evidence must name the same criterion and latest unambiguous attempt; a newer failed check invalidates older success. Tasks cannot complete while executions remain queued, running, cancellation-requested or unknown.
- **Execution:** request digest and idempotency key, attempt, provider receipt, task specification version, start/end/result evidence. `cancel_requested` does not mean terminated. `unknown` is an unresolved provider outcome, not permission to enqueue a second job. Recovery reconciles the existing receipt. No automatic unknown-to-queued transition.
- **Artifact:** tenant/user/Project/Task/producer linkage, immutable SHA-256/byte size/type/storage key, quarantine/verified/rejected lifecycle, verifier linkage. No signed download URL or arbitrary filesystem path is persisted as its storage key. Publication waits for successful, hash-bound verification.
- **Approval:** exact tenant/user/Project/Task/execution/tool/action/target/version/argument-digest/policy binding, decision actor/time, expiry, revocation and at-most-once consumption. Pure usability checks cannot grant permission or replace the live policy engine.

## Required storage transaction semantics

1. Use composite tenant+principal+ID keys for all records and scoped foreign keys; references cannot cross tenant, owner, project or task. UUID/ID secrecy is not authorization.
2. On create, `expectedVersion=null` means absent and initial version is one. On update, an exact expected version is required and incremented once. No blind upsert.
3. Read and validate a complete project snapshot under an appropriate transactional lock/isolation level. Recheck the expected revisions inside the write transaction; a preflight check alone is insufficient.
4. Atomically persist all mutations, append-only audit/outbox intents, and the command receipt. Unique command key: tenant+principal+project+idempotency key. Same key and digest returns the committed receipt; changed digest conflicts. Failed transactions leave no partial records or consumed approval.
5. Approval consumption, current-policy/revocation/expiry checks, expected-version CAS and dispatch-intent creation occur in one transaction. Exactly one competing consumer wins. Retrying the SAME command returns its stored intent, not a second dispatch. The provider call happens after commit through the existing execution/worker boundary.
6. A process crash after provider submission leaves a durable intent/provider receipt for reconciliation. Do not claim exactly-once external execution unless the provider implements that guarantee. Timeout is uncertainty, not proof of cancellation or failure.
7. Storage objects must be immutable/hash-addressed or equivalent. Version/state checks cannot protect a mutable filesystem object from an external writer. Artifact access checks run on every retrieval; a tenant-level filesystem route is not the new per-user ACL adapter.
8. Parameterize database queries and bind scope in every query; add scoped uniqueness/foreign-key constraints (including task/specification/criterion/verification-attempt uniqueness) and defense-in-depth tenant policies for the chosen database. No SQL migrations are shipped or applied here.

## Deliberate initial limits

The transition helper is for lifecycle updates; task specifications, project membership and acceptance definitions are frozen. Editing/replanning an active persistent project needs an explicit future command with invalidation, revision/audit and permission semantics, not a generic patch that can remove mandatory deliverables. Failed/cancelled terminal tasks are not silently reopened. A new reviewed attempt/replan contract is required. Record timestamps are UTC epoch milliseconds supplied by the server; allocation-inventory timestamps in the separate Python experiment are epoch seconds.

## Adapter acceptance status and remaining requirements

The SQLite suite now exercises real restart/reload, partial-write rollback, writer/approval/claim races, duplicate payload handling, expiry/live policy, tenant/user isolation, fenced receipts and process-crash recovery. Image retrieval rejects changed bytes. External-provider reconciliation/cancellation, power-loss/backup tests, distributed storage and production policy integration remain gates. See SQLITE_PERSISTENCE.md for exact evidence and limits.

## Integration order

1. Review contracts and choose the database/auth policy; design migrations for review only.
2. Implement adapter and real transactional conformance tests in disposable test infrastructure after relevant authorization.
3. Wire existing Project/Task execution boundaries and SDXL artifacts to the adapter; reconcile held orchestrator files with their owner.
4. Enable server-owned approvals only after atomic-consumption tests pass. Existing boolean approval stays denied.
5. Apply reviewed migrations, backfill and activate only under separate authorization. M0 acceptance and production readiness remain separate decisions.

## Transaction preconditions added in the packaging increment

`@orbaagent/shared/durable-transactions` provides pure preparation helpers for complete mutation batches. Creation requires initial lifecycle states and version one; callers cannot insert a preapproved grant, completed task or execution with a prior outcome. The helper checks authenticated scope, command/project binding, absent-vs-existing CAS, duplicate mutation IDs, lifecycle invariants and the resulting full graph. It returns a detached proposed snapshot without changing its inputs. A later failed mutation exposes no partially modified in-memory input.

Approval-consumption preparation preserves the decision identity, exact binding, expiry and expected version. It returns a proposed mutation only. It MUST NOT be used to dispatch a tool: real authorization, consumption, command receipt and outbox insertion still require one actual database transaction with live policy checks. These pure tests do not establish database atomicity, restart durability or concurrent exactly-once consumption. No migration, persistence adapter or runtime approval activation was added.
