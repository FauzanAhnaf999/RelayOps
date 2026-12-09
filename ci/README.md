# RelayOps verification

The repository CI runs its checks from this repository alone. It installs the console lockfile, applies the bundled demo migrations to disposable PostgreSQL, checks approval audit invariants, typechecks the API, runs request-safety and persistence checks, then exercises the operator journey in Playwright.

## Local checks

From `console/`:

```sh
npm ci
npm run typecheck
npm run test:safety
```

The full Windows PostgreSQL and browser flow is documented in [the console README](../console/README.md). A green local run is evidence for this synthetic app only; it does not demonstrate a cloud deployment, production identity provider, real CRM/accounting integration, or cross-service tracing. Hosted checks become visible after the repository is pushed and GitHub Actions completes a run.