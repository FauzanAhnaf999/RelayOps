# Operator approval boundary

`approveRetry` accepts an opaque request/session context and resolves its actor through trusted authentication middleware. The browser or model cannot supply an actor ID or role. It requires a human actor with the `incident.retry` role, explicit approval, and a non-empty reason. It rechecks retry eligibility against current server state, appends a durable approval record, and only then calls the guarded workflow retry API.

AI suggestions are proposals only. The model does not receive an actor credential through this interface, and AI/service principals cannot approve actions. The workflow service must still enforce its own authorization, idempotency and state checks; this helper is not a substitute for authorization at the execution boundary.

`appendApproval` must be append-only and enforce a unique `requestId`. A matching duplicate resumes/reconciles the same request; reusing the ID for a different actor, incident, operation or reason is rejected. Status changes are separate append-only events (`submitted` or `submission_unknown`). If retry submission times out after audit append, preserve the approval and retry with the same request ID; the workflow API must treat that ID as an idempotency key. Authentication, role assignment and the retry service are injected interfaces; PostgreSQL approval and status-event persistence is implemented in `postgres-store.ts`. MCP remains read-only and must never invoke this action.

## PostgreSQL persistence

`postgres-store.ts` implements the durable approval records and status history. Apply `migrations/001_retry_approvals.sql` and then `migrations/002_approval_invariants.sql` to the OrderBridge PostgreSQL database before starting the RelayOps API. The second migration adds database triggers that reject updates/deletes and invalid status transitions, including transitions attempted outside this TypeScript store. `PostgresApprovalStore` stores the immutable approval decision under a unique `request_id`; status changes are separate append-only rows. A repeated request ID resolves to the same approval record, while `approveRetry` rejects reuse with a different operator, reason, incident, or operation.

After applying both migrations, verify the database guards against a disposable database:

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f approval/tests/invariants.sql
```

The SQL check inserts only synthetic audit rows. It confirms the allowed pending → unknown → submitted progression, rejects audit updates and status deletes, and rejects regression after `submitted`.

The store does not decide identity or permissions. RelayOps must provide trusted `resolveActor`, current-state `isRetryEligible`, and guarded `requestRetry` functions when constructing it. The database migration creates tables but does not grant a production application role. In deployment, grant the runtime role SELECT/INSERT on approval tables and sequence usage only; the transaction-scoped advisory lock serializes status appends without UPDATE permission. Deny UPDATE/DELETE and use a separately controlled migration role. Database owners can still disable triggers or alter data, so describe this as an append-only application audit trail rather than tamper-proof storage.

Example composition:

```ts
const approvalStore = new PostgresApprovalStore(pool, {
  resolveActor: trustedAuth.resolveActor,
  isRetryEligible: workflowService.isRetryEligible,
  requestRetry: workflowService.requestRetry,
});
const approvalDependencies = approvalStore.dependencies;
```

`listIncidentAudit(incidentId)` returns the approval and status event history for the operator timeline. The demo still uses a seeded local identity; this is not production authentication.
