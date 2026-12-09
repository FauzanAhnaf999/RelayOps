# Architecture and decisions

This directory explains the current portfolio implementation and records design choices. It describes a local synthetic demonstration assembled from separate pillar modules. It is not a deployed production architecture.

## Current shape

```mermaid
flowchart LR
  CRM[Mock CRM event] --> API[Webhook API
Pillar 1]
  API --> DB[(PostgreSQL schema
contracts + outbox)]
  DB --> O[Optional outbox publisher
GCP Pub/Sub or AWS SQS]
  O --> Q[Authenticated Pub/Sub push]
  Q --> C[OrderBridge event consumer
durable deduplication]
  C --> D[(Canonical order + audit
PostgreSQL)]
  W[Order-to-cash workflow
Pillar 2] --> D
  W --> P[Mock provisioning adapter]
  W --> A[Mock accounting adapter]
  W --> I[Operator incident]
  I --> T[Deterministic triage
Pillar 3]
  I --> M[Read-only MCP tools
Pillar 3]
  I --> H[Human approval boundary]
  H --> W
```

The code includes a PostgreSQL-backed webhook/outbox, optional Pub/Sub and SQS publishers, an authenticated Pub/Sub push handler and an SQS polling worker, durable OrderBridge event deduplication, a Postgres workflow store, deterministic OpsLens triage and approval boundary, and the RelayOps API/console. These pieces are verified locally in focused tests. The diagram shows the GCP push path; on AWS, the publisher sends to SQS and OrderBridge polls the queue. Neither path has live cloud evidence. The diagram is a component map, not a claim that the full chain runs as one deployed service: the accepted-event consumer currently records the canonical order but does not automatically launch the mock order-to-cash workflow. RelayOps demonstrates that workflow against its own seeded synthetic scenarios. OpsLens adapters are also synthetic/injected rather than connected to production records.

## Boundary and data flow

The webhook validates a versioned canonical event, scopes duplicate detection by source/event ID and commits acceptance with an outbox record. The intended publisher delivers at least once. The workflow uses stable per-step keys to make repeated calls safe and preserves successful provisioning if accounting needs recovery. Mock adapters model success, failure and ambiguous outcomes. Incident triage returns a bounded suggestion with runbook citations or abstains. MCP exposes read-only incident, workflow and trace lookups against demo data. Any retry requires a separate authenticated human approval path.

All fixture data is synthetic. Provider-specific authentication, real SaaS connectors, production credentials, distributed tracing and live cloud deployment are not part of the current evidence.

## Decisions

- [ADR 0001: Local synthetic vertical slice](0001-local-synthetic-slice.md)
- [ADR 0002: At-least-once delivery with idempotent effects](0002-at-least-once-idempotency.md)
- [ADR 0003: Human-approved operational actions](0003-human-approved-actions.md)

## Evidence status

| Capability | Current evidence | Status |
| --- | --- | --- |
| Webhook contract, event schema and ingestion | OpenAPI, JSON Schema, TypeScript service and tests in Pillar 1 | Implemented locally; mock source |
| Idempotency, signed intake and outbox | PostgreSQL implementation, versioned contract, replay/conflict tests, leased Pub/Sub and SQS publishers | Implemented locally; provider delivery needs cloud credentials and live infrastructure to verify |
| Event handoff to OrderBridge | Authenticated Pub/Sub push handler and SQS polling consumer with durable event/deal deduplication | Handlers and PostgreSQL tests exist; end-to-end cloud delivery not run |
| Order workflow and recovery | TypeScript state machine, Postgres store, failure injection and reconciliation | Local workflow and persistence checks; provider effects remain mock, and consumed events are not yet executed through this workflow automatically |
| Operator console | API-backed RelayOps UI, durable audit/approval data and Playwright journey | Local synthetic scenario; seeded actor is a demo identity, not deployment authentication |
| AI/MCP operations | Deterministic runbook triage, abstention, read-only MCP and human approval tests | Local synthetic/injected data; no live LLM or production identity provider |
| GCP infrastructure | Terraform for private Cloud SQL, Cloud Run, Pub/Sub, Secret Manager and scoped service identities | Formatting and validation pass locally; no apply, deployment or live delivery evidence |
| AWS infrastructure | Opt-in Terraform for private RDS/ECS, ALB, SQS + DLQ, ECR, Secrets Manager and scoped task roles | Formatting passes; AWS provider download stalled, so local schema validation is pending. No apply or live delivery evidence |
| CI and observability | GitHub Actions verification, local sanitized logs and bounded metrics | Workflow files are present in the workspace; no hosted run yet. No deployed APM, alerting or cross-service trace backend |
