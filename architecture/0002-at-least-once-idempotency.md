# ADR 0002: At-least-once delivery with idempotent effects

**Status:** Accepted for design
**Date:** 2026-12-04

## Context

Webhook senders and queue publishers retry after timeouts. A receiver may have committed an operation even when the sender did not receive the response. Claiming exactly-once delivery across independent systems would hide this uncertainty.

## Decision

Treat delivery as at least once. Deduplicate inbound events by provider and event ID, compare a canonical payload fingerprint, persist acceptance and outbox record in one transaction, and pass stable operation keys to downstream adapters. Reconcile unknown external outcomes by key before retrying. The same key with changed content is a conflict requiring investigation.

## Consequences

Retries can be safe when every effect honors its key and outcome can be queried. This depends on provider semantics and retention. An external system without idempotency or lookup support may require manual review after an ambiguous timeout. Current code includes an ingestion path and outbox design, but a durable publisher and production adapters remain future work.
