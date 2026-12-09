# RelayOps observability

RelayOps uses correlation IDs to help Sales Operations and Finance Operations follow an order from intake through provisioning, invoicing and incident review. The local Node.js helper in `observability.ts` provides a request context, JSON logs, bounded metrics and a bounded in-memory event registry. It is intended for one local process; it is not distributed tracing or a production telemetry backend.

## Request integration

At the HTTP boundary, pass the incoming `X-Correlation-ID` value to `DemoObservability.request`. The helper validates the value or creates a new opaque ID, scopes async work with `AsyncLocalStorage`, records sanitized request events, and returns the ID for the response header. Never use this ID as authentication.

```ts
const observed = await observations.request({
  correlationId: request.headers["x-correlation-id"],
  method: request.method,
  route: "/api/orders/:orderId",
}, async () => {
  return observations.span("order.lookup", () => orderStore.get(orderId));
});
response.setHeader("X-Correlation-ID", observed.correlationId);
response.json(observed.value);
```

A caller can inspect a trace using `findByCorrelationId(observed.correlationId)`. Returned entries contain only timestamp, level, event, service, correlation/trace/span IDs, operation, outcome, duration and safe error code. Payloads, diagnostics, credentials and customer data are discarded. The registry retains at most 2,000 records by default and evicts the oldest entries. `snapshot()` reports local metrics and the retained record count; do not expose either endpoint without appropriate authorization.

## Operator workflow

1. Copy the correlation ID shown by RelayOps or returned in the `X-Correlation-ID` response header.
2. Search the local observation records for that ID and read events in timestamp order.
3. Match the operation and safe error code to the incident and runbook; inspect the durable workflow state before requesting a retry.
4. If an accounting result is ambiguous, reconcile by the stable operation key before repeating an external effect.

The UI and server should pass the same correlation ID in API requests and display the server-returned value. Background jobs must persist the ID in their event envelope; AsyncLocalStorage does not cross process boundaries by itself.

## Limits and next step

This helper uses process-local memory and counters, with no persistence, dashboards, alerting, OpenTelemetry exporter, or cross-service trace backend. It proves a useful local debugging path only. A deployment should adopt W3C trace context and OpenTelemetry SDK/exporters, propagate context in queue messages, redact before export, set retention/access policies, and define service objectives and alerts before claiming end-to-end observability.
