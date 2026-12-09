# Spec 001: Idempotent deal-won ingestion

**Status:** proposed
**Owner:** project author
**Stakeholders:** Sales operations, Finance operations, platform operator

## Problem

CRM providers may deliver the same deal event repeatedly. A second order or invoice causes reconciliation work and damages trust. The service must safely accept a valid event and make processing observable.

## Scope

One mock CRM webhook endpoint, canonical validation, durable acceptance, duplicate detection and a status lookup. Real CRM credentials, payment collection and production deployment are out of scope for this increment.

## Contract and behavior

Use provider plus event ID as the idempotency key. Persist a canonical request fingerprint, response and operation ID. Same key and same content returns the recorded acceptance; same key and different content returns 409. In one database transaction, create the order and outbox record under unique constraints. Authenticate real provider requests before processing. The accepted response means queued for processing, not invoiced or paid.

## Acceptance scenarios

1. **Given** a valid new event, **when** received, **then** respond 202 with an operation ID and persist one order and outbox record.
2. **Given** a previously accepted event, **when** identical requests arrive concurrently, **then** they resolve to the same operation and create no additional order.
3. **Given** an existing key, **when** its business payload differs, **then** respond 409 without mutating the order.
4. **Given** an invalid schema or signature, **when** received, **then** reject it before any business mutation.
5. **Given** the process stops after database commit, **when** the publisher restarts, **then** it can publish the pending event; a duplicate delivery remains safe for the consumer.

## Open decisions

Choose fingerprint canonicalization, response retention, maximum payload size, retry horizon and provider signature scheme based on the actual provider. Define behavior for an existing key whose first request is still in progress. Record the decision before implementing the endpoint.
