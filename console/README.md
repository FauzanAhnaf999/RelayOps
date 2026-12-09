# RelayOps — Operations Workbench

RelayOps gives Sales Operations and Finance Operations one place to investigate orders stalled during provisioning or invoice creation. Operators review workflow state and history, inspect a bounded incident suggestion, reconcile an uncertain invoice outcome, and request an audited retry when eligible.

## Local scenario

The repository bundles a synthetic workflow, approval boundary, and triage module under `demo/` so this app runs on its own. These bundled modules are local demo dependencies, not calls to the other apps. RelayOps does not yet ingest events from AegisRev-Intake. The demo seeds a completed order, an accounting failure eligible for guarded retry, and an order held for invoice-outcome reconciliation.

## Start the app

Requirements: Node.js 22+, PostgreSQL 15+, and `psql`.

From this `console/` directory, install dependencies, set a disposable database URL, apply the bundled migrations, and start the server:

```powershell
npm ci
$env:DATABASE_URL = 'postgres://postgres:YOUR_LOCAL_PASSWORD@127.0.0.1:5432/relayops'
psql $env:DATABASE_URL -v ON_ERROR_STOP=1 -f demo/orderbridge/domain/migrations/001_orderbridge.sql
psql $env:DATABASE_URL -v ON_ERROR_STOP=1 -f demo/orderbridge/domain/migrations/002_relayops_reconciliation.sql
psql $env:DATABASE_URL -v ON_ERROR_STOP=1 -f demo/opslens/approval/migrations/001_retry_approvals.sql
psql $env:DATABASE_URL -v ON_ERROR_STOP=1 -f demo/opslens/approval/migrations/002_approval_invariants.sql
npm run dev
```

Open [http://127.0.0.1:4173](http://127.0.0.1:4173). The service binds to loopback by default. Its fixed operator identity is synthetic demo data, not authentication. Do not expose it to a public or shared network. Provisioning, invoicing, and reconciliation use mock adapters and create no external effects.

## Operator journey and safeguards

The browser reads orders and timelines from the API. It never writes to a database or queue. Retry requests require a reason and explicit approval, are checked against current workflow eligibility, and are recorded before the workflow runs. Unknown invoice outcomes must be reconciled before retry. Correlation IDs and bounded diagnostics help inspect this local process; they are not distributed tracing or APM.

Browser mutations are same-origin only. Request bodies and identifiers are size-bounded and validated by the server. The demo does not include a production identity provider or real operator authorization.

## Verify

From this directory:

```sh
npm run typecheck
npm run test:safety
```

The persistence and browser checks use a disposable PostgreSQL cluster. On Windows with PostgreSQL 18 tools installed, run:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-postgres.ps1
```

The runner applies the bundled schema and audit migrations, checks that workflow and approval state survive a server restart, then runs the Playwright journey against a separate test database. Install Chromium once with `npx playwright install chromium`. CI runs these checks on disposable services.

## Limits

All orders and incident records are synthetic. The bundled workflow/approval/triage source exists to make this repository independently runnable; authoritative versions live in their own applications. There are no live CRM, accounting, cloud, or identity-provider integrations.