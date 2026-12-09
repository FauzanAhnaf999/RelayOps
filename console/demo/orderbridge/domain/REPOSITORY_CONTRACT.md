# OrderBridge persistence boundary

OrderBridge owns its own PostgreSQL database. It consumes AegisRev Intake events, so its tables are not a second copy of the webhook service's acceptance/outbox tables. The inbound consumer uses `(source, event_id)` in `consumed_events` to deduplicate at-least-once delivery and records a payload fingerprint. The canonical order remains unique by `(source_system, source_deal_id)`.

## Transaction boundaries

For a first event, one transaction should resolve/create the account and external reference, insert the canonical order, insert the initial audit event, and mark the inbound event consumed with its order ID. A duplicate event with the same fingerprint returns the stored order; the same event identity with a different fingerprint is an integrity conflict. A unique deal conflict from a distinct event must be reconciled against the existing order and business terms before returning success.

Each workflow step uses one stable `operation_key` per order and step. Before an external call, persist its `STARTED` state. On a proven result, persist the result reference and `SUCCEEDED` status. An ambiguous invoice response is stored as `UNKNOWN_OUTCOME`; query the adapter using the same provider key before any repeat request. Never convert an unknown result directly into `FAILED` or automatically create another invoice.

An order state transition, its workflow-step outcome, and its audit event should commit together. Retry eligibility is rechecked inside the transaction and identified by a unique `request_id`, operator identity and reason. External effects remain at-least-once: database transactions cannot make a remote provider call exactly once.

## Status mapping

`orders.status` is the operator-facing aggregate status. `workflow_steps` is the durable record of each step and its idempotency key. `invoices.status = UNKNOWN_OUTCOME` is more precise than setting the whole order to a generic failure. Keep raw provider payloads and secrets out of `diagnostic_ref`, audit details and ordinary logs.

## Migration and permissions

Apply [`migrations/001_orderbridge.sql`](migrations/001_orderbridge.sql) once to a new OrderBridge database with a migration runner. Do not apply it to the Pillar 1 database: both applications own separate databases and separate order lifecycles. In deployment, the runtime role must not own tables; grant only necessary access, with `audit_events` restricted to `SELECT` and `INSERT`. This is application-level append-only behavior, not protection from database administrators.

This migration is a local implementation target and has not been applied to a live database. The workflow repository adapter still needs to implement these transaction boundaries before claiming durable restart recovery.
