# Canonical domain schema

`schema.sql` is an initial PostgreSQL 15+ migration for the shared entities described in the pillar plan. It is intended to be applied once to an empty database; deploy through a migration runner in a real app.

## Invariants encoded here

- CRM identifiers are unique within `source_system`; repeated deals cannot create a second order.
- Order amount, ISO-style currency code and a JSON terms snapshot are captured at acceptance.
- Each order has at most one subscription and one invoice. Invoice `provider_key` is stable so an adapter can reconcile an ambiguous timeout before retrying.
- An active subscription must have an entitlement reference. `UNKNOWN_OUTCOME` preserves ambiguous accounting outcomes for reconciliation.
- A `NEEDS_ATTENTION` order carries a failed step and error category; diagnostics should be references, not raw secrets or provider payloads.
- Audit records carry actor, reason, time and correlation ID. Grant the runtime role insert/select only. This makes the normal application path append-only, not tamper-proof against database administrators.

## Transaction boundary

Create or resolve the account, insert the order, insert its initial audit record and insert the outbox event within one database transaction. A uniqueness conflict on `(source_system, source_deal_id)` should resolve to the existing operation only when the incoming payload fingerprint matches; conflicting content needs an explicit conflict outcome.

Keep state transition validation in a service/domain layer and write the state update and corresponding audit event in the same transaction. These table checks enforce shape and uniqueness, but they do not prove every transition is legal. The invoice amount/currency must be copied from the immutable order terms snapshot by the service.

## Assumptions and limits

- Currency is represented as three uppercase letters; business support for each currency is an application policy.
- `audit_events.entity_id` is polymorphic, so PostgreSQL cannot enforce a foreign key to all entity tables. The service validates the target entity in the same transaction.
- Provider-specific payloads, tax rules, retention periods and legal audit requirements remain open stakeholder decisions.
- This migration has not been applied to a database; no running application or database is present in the workspace yet.
