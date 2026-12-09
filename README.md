# RelayOps — Operations Workbench

RelayOps gives Sales Operations and Finance Operations a workbench for investigating orders that are stalled during provisioning or invoice creation. Operators review the order state and audit timeline, inspect a bounded incident suggestion, reconcile an uncertain invoice outcome, and request a guarded retry when the server allows it.

## Local scenario

The repository includes a synthetic workflow composition under `console/demo/`. It contains the workflow, approval, and triage components used by the local demo so RelayOps can be cloned and run by itself. These bundled components are demo dependencies; they do not call AegisRev-Intake, OrderBridge, OpsLens, CRM, or accounting services over a network. This app does not yet ingest AegisRev events.

The demo seeds three fictional orders: a completed order, an accounting failure eligible for a guarded retry, and an order held for invoice-outcome reconciliation. Choose an order, inspect its timeline, reconcile the unknown outcome before retrying, or request an approved retry with a reason.

## Start the app

Requirements: Node.js 22+, PostgreSQL 15+, and `psql`.

From the `console/` directory, install dependencies, configure a disposable local database, apply the bundled migrations, and start the server:

```powershell
npm ci
$env:DATABASE_URL = 'postgres://postgres:YOUR_LOCAL_PASSWORD@127.0.0.1:5432/relayops'
psql $env:DATABASE_URL -v ON_ERROR_STOP=1 -f demo/orderbridge/domain/migrations/001_orderbridge.sql
psql $env:DATABASE_URL -v ON_ERROR_STOP=1 -f demo/orderbridge/domain/migrations/002_relayops_reconciliation.sql
psql $env:DATABASE_URL -v ON_ERROR_STOP=1 -f demo/opslens/approval/migrations/001_retry_approvals.sql
psql $env:DATABASE_URL -v ON_ERROR_STOP=1 -f demo/opslens/approval/migrations/002_approval_invariants.sql
npm run dev
```

Open [http://127.0.0.1:4173](http://127.0.0.1:4173). The server binds to loopback by default. The fixed operator identity is seeded demo data, not authentication. Do not expose this demo on a public or shared network. Provisioning, invoice creation, and reconciliation use synthetic adapters and produce no real external effects.

## Safety behavior

- Browser code reads the API and never writes directly to a database or queue.
- Mutation requests are same-origin only, bounded in size, and validated by the server.
- Retry requests require an explicit decision, a reason, current workflow eligibility, and an audit record before the workflow is called.
- An unknown invoice outcome must be reconciled before retry; the app does not assume a timeout means no invoice exists.
- Correlation IDs and local diagnostics help follow one demo request. They are not distributed tracing or an APM backend.

## Verify

From `console/`, run the unit/safety checks:

```sh
npm run typecheck
npm run test:safety
```

The browser E2E and persistence checks require a disposable PostgreSQL database and Chromium. On Windows with PostgreSQL 18 tools installed, the isolated runner creates and removes its own database cluster, applies the bundled migrations, verifies state across a server restart, and runs the Playwright journey:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-postgres.ps1
```

Install Chromium once with `npx playwright install chromium`. The CI workflow runs the migration, SQL invariants, persistence check, and browser journey on disposable services.

## Boundaries

RelayOps owns the operator experience and API composition for this local scenario. The included workflow, approval, and triage source is bundled to keep this repository self-contained; the source of truth for the other apps remains in their own repositories. The app uses synthetic records, a fixed demo identity, and mock external effects. It is not connected to live services or a production identity provider.