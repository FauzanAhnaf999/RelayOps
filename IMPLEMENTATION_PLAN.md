# RelayOps — Implementation Plan

## Implementation status (2026-12-09)

The implementation sequence below records the intended design gates; the current local result is: an API-backed operations console, server-side demo-role checks, durable workflow/reconciliation/approval records, append-only approval audit invariants, guarded retry/reconciliation behavior, safety checks, restart-persistence verification, and a Playwright operator journey. The seeded actor is a local demo identity, not production authentication. The app uses synthetic scenarios and has no deployed service, hosted CI evidence, or live integrations.

## Product purpose

RelayOps is the internal operations workbench for investigating and safely recovering a customer order that crosses sales, provisioning, and accounting systems. A Sales Operations or Finance Operations user opens an order when an entitlement is missing, an invoice is delayed, or a downstream provider timed out. They need one place to see what happened, which action is safe, and who approved a retry.

The application is useful only when it reads the same workflow and audit state as the services. A static page with sample cards is a visual prototype, not the completed use case. The target user journey is: find an order by its public demo ID or correlation ID → inspect current state and the last completed step → review a safe, sourced incident explanation → reconcile ambiguous accounting outcomes → request an eligible retry with an authenticated reason → confirm the recorded result.

All demonstration data remains synthetic. The app must label external systems as simulated until a real connector exists.

## Product name and boundary

**RelayOps — Operations Workbench** is the name for this pillar's app. It owns the operator experience, service-facing API client, accessibility, and user-visible action confirmation. It does not own order rules, provider integrations, incident classification policy, or authorization decisions. Those belong to the order workflow (OrderBridge), connector service (Pillar 1), and AI operations service (Pillar 3). The backend is authoritative for state and permissions; the browser is never allowed to mutate a database or queue directly.

## Current implementation and gap

The repository currently contains a static HTML/CSS/JavaScript console with fictional records and presentation-only retry controls. A local observability helper provides structured logs, per-process correlation context, an in-memory metric snapshot, and span helpers. A GitHub Actions workflow runs selected Node checks. Architecture and CI documentation already describe these limits.

The immediate gap is a real application boundary: there is no API that feeds the console from the workflow store, no durable cross-pillar service composition, and no authenticated operator session. The first implementation should therefore use a local synthetic API and an explicit demo identity mode; it must not make a page control look like a successful recovery when no backend action occurred.

## User roles and permissions

- **Sales Operations:** inspect an order, entitlement and status; cannot approve a finance retry by default.
- **Finance Operations:** inspect invoice attempts and request an eligible retry with a reason; approval permission is explicit and separate from request permission.
- **Integration engineer:** inspect sanitized event, workflow and correlation details; no implicit business approval.
- **Reviewer/developer:** run the documented synthetic demo and reproduce success, duplicate, failure and recovery states.

For the local demo, a clearly labelled seeded actor may stand in for an identity provider. All mutation endpoints still enforce roles server-side. Before external deployment, replace the seeded actor with real authentication and define role mapping with the business owner.

## Implementation sequence

### Milestone 0 — Make the demo contract explicit

Write and agree on the console API contract before wiring the UI. Define stable response models for order list/detail, timeline/audit entries, incident detail, triage suggestions, trace/log references, retry eligibility and retry request/result. Include loading, empty, stale, permission-denied, validation-error and unknown-outcome states. Keep provider payloads and secrets out of browser responses.

**Acceptance:** OpenAPI examples use synthetic IDs and align with the existing webhook, workflow, triage and approval modules. Every button maps to a named API operation or is visibly disabled with an explanation. An ambiguous invoice state offers reconciliation before retry.

### Milestone 1 — Replace static state with a local service

Create a small local API composition layer that reads the current workflow, mock adapter, triage and approval interfaces. Start with a seeded in-memory store so the full operator journey is demonstrable without cloud setup. Add a deterministic scenario switch for successful, duplicate, provisioning-failed, accounting-failed and accounting-outcome-unknown orders. Keep the console as static assets initially or add a small frontend build only if typed API models materially reduce integration errors.

The service should expose read endpoints for orders, workflow history, incidents and trace/correlation lookup, plus a guarded retry request endpoint that calls the Pillar 3 approval boundary and resumes the Pillar 2 workflow. It must return a request/operation ID and explicit outcome; it must not claim success until the workflow confirms it.

**Acceptance:** Running the documented local command shows data from the service rather than hard-coded browser arrays. A deliberately failed accounting call appears as an incident. Retrying an eligible failure resumes only the unfinished step; an ambiguous external outcome cannot be retried before reconciliation. Refreshing the page shows the same state from the demo service for its documented lifetime.

### Milestone 2 — Make the operator journey clear and safe

Build an accessible order queue with status, age, failed step and search by order ID/correlation ID. The detail view presents business context, workflow timeline, sanitized error category, source-cited triage suggestion, relevant runbook, retry eligibility, audit history and correlation ID. Show external connector names with a “simulated” label. Require a reason and a confirmation step for recovery actions; show who acted and the returned operation ID.

Use plain language: distinguish “event accepted,” “workflow running,” “invoice created,” “outcome unknown,” and “retry requested.” Do not represent HTTP 202 as business completion. Add keyboard navigation, visible focus, semantic labels, responsive layouts, and useful empty/error states.

**Acceptance:** A Sales Ops user can diagnose a missing entitlement without seeing finance-only controls. A permitted Finance Ops user can request the recovery flow and see the server's actual result. Unauthorized users cannot trigger actions through direct API calls. The UI handles service errors without hiding the last known state.

### Milestone 3 — Carry correlation and operational evidence end-to-end

Generate or validate a correlation ID at the API boundary and pass it through the service composition, workflow steps, adapters, logs, and returned UI detail. Use the existing allowlisted structured logger and bounded in-memory metrics for local development. Display log/trace references and timing only when generated by the service; do not fabricate distributed trace waterfalls. Add a local diagnostics route limited to synthetic, low-cardinality information.

**Acceptance:** One successful order and one injected failure can be followed by a single correlation ID across API response and structured local logs. Logs omit raw event bodies, credentials, email addresses and untrusted diagnostic instructions. Documentation clearly says local metrics and spans are process-scoped; W3C trace context and an exporter are a later deployment step.

### Milestone 4 — Verify the user journey in CI

Keep the current CI checks and add a browser end-to-end test against the local API for: success, duplicate delivery, accounting failure, unknown outcome, approved recovery, and denied recovery. Add accessibility checks for the main queue and detail path. Run backend integration tests against a disposable Postgres service only after the workflow store is connected to the canonical schemas; until then label those checks as in-memory tests. Pin action versions to a reviewed update policy and use dependency lockfiles.

**Acceptance:** Pull request checks fail on a broken contract, unauthorized retry, duplicate effect, loss of correlation ID, or broken core browser journey. The README links to real hosted runs only after the repository has been pushed and the first GitHub Actions run has completed.

### Milestone 5 — Package and deploy deliberately

First provide a reproducible local launch using the mock CRM, mock provisioning/accounting, synthetic seed data, and the console. Add Docker Compose for local PostgreSQL only when persistent workflow/outbox integration is ready. A cloud deployment is a separate decision: compare the operational value and cost of Cloud Run + Pub/Sub + Cloud SQL with the simpler local deliverable before adding Terraform. If deployed, use least-privilege service identities, a secrets manager, budget limits, data retention, health/readiness checks, and a documented destroy path. Public demo environments must be read-only or use guarded synthetic actions, have no real customer data, and disclose their limits.

**Acceptance:** A clean machine can follow the app README and reproduce the same documented scenarios. Deployment claims link to an actual environment and an actual verification run; otherwise the app remains explicitly local.

## README and repository structure

The app's README should answer, in this order: who uses RelayOps; when they open it; what decision or operational task it helps them complete; a short scenario; architecture and service boundaries; what is real versus simulated; prerequisites and exact local commands; seed scenarios and expected outcomes; tests and CI status; security/data handling; limitations and next steps. Include screenshots only from the running implementation and use synthetic data. Do not describe it as a generic admin dashboard or use the README to claim production operations that have not happened.

Once each pillar becomes an independent app repository, keep its local run instructions self-contained. Link to the other service contracts by versioned file or published schema, not by assuming sibling folders are checked out. Add a root overview only as a map of the four apps, with a clear statement of how to run each.

## Dependencies and ownership

| Dependency | What RelayOps consumes | Owner |
| --- | --- | --- |
| Pillar 1, `AegisRev Connect` (proposed name) | accepted event, order ID, idempotency result, connector failure category | Integration API |
| Pillar 2, `OrderBridge` | canonical order, durable workflow state, step history, retry/resume result | Workflow service |
| Pillar 3, proposed `SignalTriage` | grounded incident suggestion, safe abstention, approval decision | Incident/AI operations service |
| Pillar 4, RelayOps | operator views, service client, accessibility and journey tests | Operator app |

Keep client models generated or checked from the API contracts. Resolve breaking changes with a contract version change and a migration note rather than quietly adapting the UI.

## Fit for the target roles

The current DoiT Applied Software Engineer (AI-Native) description emphasizes internal applications, cross-system event-driven workflows, end-to-end ownership, production readiness, structured logging and tracing, tests/CI, stakeholder discovery, and human-supervised AI operations. RelayOps provides a concrete user-facing proof point when the console consumes the same canonical state as the services and its recovery flow is demonstrably safe. The milestones explicitly exercise API contracts, event/workflow state, idempotency, failure recovery, role checks, observability and a verification loop.

For similar European platform, integration, internal-tools and applied AI engineering roles, the same implementation demonstrates a useful operational workflow, clear service boundaries, accessible UI, API-driven integration, secure action handling, reproducible setup and honest engineering communication. A local mock is evidence of design and implementation skill only; it is not evidence of GCP/AWS production operations, real enterprise platform integration, or years of professional experience.

## Risks and decisions to resolve during implementation

- Confirm which role can request versus approve invoice recovery and whether two-person approval is required.
- Define how long an operator may act on stale state; recheck eligibility on the server at action time.
- Agree which audit fields are safe to expose and their retention policy.
- Decide whether RelayOps remains a static asset bundle backed by a small API or becomes a React app after the API contract stabilizes.
- Define the first persistence boundary and restart behavior before describing workflows as durable.
- Keep the demo's simulated connectors visually and textually distinct from real systems.
