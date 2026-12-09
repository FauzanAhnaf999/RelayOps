import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { OrderBridgeMockAdapters } from "./demo/orderbridge/adapters/orderbridge-adapters.js";
import { PostgresWorkflowStore } from "./demo/orderbridge/workflow/postgres-store.js";
import { OrderToCashWorkflow, stableOperationKey, type OrderInput } from "./demo/orderbridge/workflow/order-to-cash.js";
import { approveRetry, type ApprovalDependencies, type RetryProposal } from "./demo/opslens/approval/approval.js";
import { PostgresApprovalStore, type ApprovalServices } from "./demo/opslens/approval/postgres-store.js";
import { ApprovalConflictError, ApprovalDeniedError } from "./demo/opslens/approval/approval.js";
import { DemoObservability, makeObservationContext, withObservationContext } from "../observability/observability.js";
import { hasOversizedContentLength, isAllowedMutationOrigin, readRelayOpsRuntimeConfig } from "./server-safety.js";

const here = resolve(fileURLToPath(new URL(".", import.meta.url)));
const runtimeConfig = readRelayOpsRuntimeConfig();
const { host, port } = runtimeConfig;
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl && !process.env.PGHOST) {
  throw new Error("Set DATABASE_URL or PGHOST; apply the bundled demo migrations before starting RelayOps.");
}
const pool = new Pool(databaseUrl ? { connectionString: databaseUrl } : {
  host: process.env.PGHOST,
  database: process.env.PGDATABASE,
  user: process.env.PGUSER,
  password: process.env.PGPASSWORD,
});
const store = new PostgresWorkflowStore(pool, "relayops-demo-operator");
const adapters = new OrderBridgeMockAdapters();
const workflow = new OrderToCashWorkflow(store, adapters);
const observability = new DemoObservability();
const inputs = new Map<string, OrderInput>();
const orderIncidents = new Map<string, string>();
// This identity is deliberately fixed demo data. It is never real authentication.
const actor = { id: "finance-operator-demo", roles: ["incident.retry"], kind: "human" as const };
type Runbook = { sourceId: string; title: string; text: string };
const runbooks: Runbook[] = [
  { sourceId: "RB-ACCOUNTING-429-v1", title: "Accounting rate limit", text: "Wait, reconcile by operation key, then request an approved retry." },
  { sourceId: "RB-TAX-VALIDATION-v1", title: "Tax validation failure", text: "Review the canonical tax fields and preserve the original event." },
  { sourceId: "RB-ACCOUNTING-TIMEOUT-v1", title: "Accounting timeout reconciliation", text: "Reconcile by stable operation key before retry." },
];
const importModule = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<{ triageIncident: (incident: Record<string, unknown>, runbooks: Runbook[]) => unknown }>;

function incidentId(orderId: string): string { return `inc_${orderId}`; }

async function seed(): Promise<void> {
  const orders: Array<{ order: OrderInput; scenario: "success" | "failure" | "unknown" }> = [
    { scenario: "success", order: { id: "ord_demo_0044", accountId: "acct_demo_northstar", amountMinor: 1250000, currency: "EUR", correlationId: "corr_demo_0044" } },
    { scenario: "failure", order: { id: "ord_demo_0042", accountId: "acct_demo_meridian", amountMinor: 840000, currency: "EUR", correlationId: "corr_demo_0042" } },
    { scenario: "unknown", order: { id: "ord_demo_0041", accountId: "acct_demo_atlas", amountMinor: 2400000, currency: "EUR", correlationId: "corr_demo_0041" } },
  ];
  for (const { order, scenario } of orders) {
    inputs.set(order.id, order);
    const invoiceKey = stableOperationKey(order.id, "invoice");
    if (scenario === "failure") adapters.accounting.injectFailure("before-effect", invoiceKey);
    // This is a synthetic reconciliation hold: no retry is available until the operator
    // confirms the lookup result, which models an ambiguous provider outcome.
    if (scenario === "unknown") {
      if (await isReconciled(order.id)) adapters.accounting.resolveLookup(invoiceKey);
      else adapters.accounting.injectUnknownLookup(invoiceKey);
    }
    const record = await observability.span("workflow.order-to-cash", () => workflow.run(order), { step: "accounting" });
    if (record.status === "NEEDS_ATTENTION") orderIncidents.set(order.id, incidentId(order.id));
  }
}

function getInput(orderId: string): OrderInput | undefined { return inputs.get(orderId); }

async function getRecord(orderId: string) {
  const order = getInput(orderId);
  return order ? store.getOrCreate(order) : undefined;
}

async function listOrders() {
  const orders = await Promise.all([...inputs.values()].map(async (order) => ({ order, record: await store.getOrCreate(order), reconciled: await isReconciled(order.id) })));
  return orders.map(({ order, record, reconciled }) => {
    const accountName = order.accountId.replace("acct_demo_", "").replaceAll("_", " ");
    return { id: order.id, accountId: order.accountId, accountName, amountMinor: order.amountMinor, currency: order.currency,
      correlationId: order.correlationId, status: record.status, failedStep: record.failedStep ?? null,
      incidentId: record.status === "NEEDS_ATTENTION" ? incidentId(order.id) : null,
      invoiceReference: record.completed.invoice?.reference ?? null, entitlementReference: record.completed.provision?.reference ?? null,
      retryCount: record.retryCount, reconciliationRequired: record.errorCategory === "invoice_outcome_unknown" && !reconciled };
  });
}

async function isReconciled(orderId: string): Promise<boolean> {
  const result = await pool.query("SELECT 1 FROM invoice_reconciliations WHERE operation_key = $1", [stableOperationKey(orderId, "invoice")]);
  return result.rowCount === 1;
}

async function readOrderAudit(orderId: string) {
  const result = await pool.query(
    "SELECT ae.actor, ae.action, ae.reason, ae.occurred_at AS \"occurredAt\", ae.details FROM audit_events ae JOIN orders o ON o.id = ae.entity_id WHERE ae.entity_type = 'ORDER' AND o.workflow_order_key = $1 ORDER BY ae.occurred_at",
    [orderId],
  );
  return result.rows.map((row) => ({ actor: row.actor as string, action: row.action as string,
    fromStatus: (row.details as Record<string, unknown>).fromStatus ?? null,
    toStatus: (row.details as Record<string, unknown>).toStatus ?? null,
    reason: row.reason as string | null, occurredAt: (row.occurredAt as Date).toISOString() }));
}

const approvalServices: ApprovalServices = {
  resolveActor: async (context) => context === serverRequestContext ? actor : null,
  isRetryEligible: async (id) => {
    const orderId = id.slice("inc_".length);
    const record = await getRecord(orderId);
    return Boolean(record && record.status === "NEEDS_ATTENTION" && record.failedStep && (record.errorCategory !== "invoice_outcome_unknown" || await isReconciled(orderId)));
  },
  requestRetry: async (id, _operationKey) => {
    const orderId = id.slice("inc_".length);
    const order = getInput(orderId);
    if (!order) throw new Error("Order not found");
    const result = await workflow.run(order, { retry: true });
    if (result.status === "NEEDS_ATTENTION") throw new Error("Workflow still needs operator attention");
  },
};
const approvalStore = new PostgresApprovalStore(pool, approvalServices);
const approvalDependencies: ApprovalDependencies = approvalStore.dependencies;
const serverRequestContext = Object.freeze({ source: "localhost-demo-auth-middleware" });

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") throw Object.assign(new Error("Content-Type must be application/json"), { status: 415 });
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += Buffer.byteLength(chunk);
    if (size > 8192) throw Object.assign(new Error("Request too large"), { status: 413 });
    chunks.push(Buffer.from(chunk));
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch { throw Object.assign(new Error("Expected a JSON object"), { status: 400 }); }
}

async function requireEmptyBody(request: IncomingMessage): Promise<void> {
  let size = 0;
  for await (const chunk of request) {
    size += Buffer.byteLength(chunk);
    if (size > 8192) throw Object.assign(new Error("Request too large"), { status: 413 });
  }
  if (size > 0) throw Object.assign(new Error("This operation does not accept a body"), { status: 400 });
}

async function orderDetail(orderId: string) {
  const order = getInput(orderId);
  const record = await getRecord(orderId);
  if (!order || !record) return null;
  const incident = incidentId(orderId);
  const needsAttention = record.status === "NEEDS_ATTENTION";
  const eventCode = record.errorCategory === "invoice_outcome_unknown" ? "OUTCOME_UNKNOWN" : record.status === "NEEDS_ATTENTION" ? "ACCOUNTING_TIMEOUT" : "";
  const triagePath = resolve(here, "./demo/opslens/triage/triage.mjs");
  const triageModule = needsAttention ? await importModule(pathToFileURL(triagePath).href) : null;
  const triage = needsAttention ? triageModule!.triageIncident({ incidentId: incident, orderId, correlationId: order.correlationId,
    errorCode: eventCode, failedStep: record.failedStep, attemptCount: record.retryCount,
    workflowStatus: record.status, invoiceReferencePresent: Boolean(record.completed.invoice?.reference) }, runbooks) : null;
  const timeline = await readOrderAudit(orderId);
  const reconciled = await isReconciled(orderId);
  const approvalTimeline = incident ? await approvalStore.listIncidentAudit(incident) : [];
  return { ...(await listOrders()).find((item) => item.id === orderId), timeline: [...timeline, ...approvalTimeline.map((item) => ({
    actor: item.record.actorId, action: `retry.${item.status}`, reason: item.record.reason, occurredAt: item.occurredAt,
  }))], triage,
    retryEligible: Boolean(needsAttention && record.failedStep && (record.errorCategory !== "invoice_outcome_unknown" || reconciled)),
    reconciliationRequired: record.errorCategory === "invoice_outcome_unknown" && !reconciled };
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", `http://${host}:${port}`);
  if (url.pathname.startsWith("/api/")) {
    if (request.method === "POST") {
      if (hasOversizedContentLength(request, 8192)) return json(response, 413, { error: "Request too large" });
      if (!isAllowedMutationOrigin(request, runtimeConfig)) return json(response, 403, { error: "Cross-origin mutation rejected" });
    }
    if (request.method === "GET" && url.pathname === "/api/session") return json(response, 200, { actor: { id: actor.id, roles: actor.roles, demo: true } });
    if (request.method === "GET" && url.pathname === "/api/metrics") return json(response, 200, observability.snapshot());
    const diagnosticsMatch = url.pathname.match(/^\/api\/diagnostics\/([A-Za-z0-9._:-]{1,128})$/);
    if (request.method === "GET" && diagnosticsMatch) return json(response, 200, { correlationId: diagnosticsMatch[1], records: observability.findByCorrelationId(diagnosticsMatch[1]) });
    if (request.method === "GET" && url.pathname === "/api/orders") return json(response, 200, { orders: await listOrders(), synthetic: true });
    const detailMatch = url.pathname.match(/^\/api\/orders\/([A-Za-z0-9_-]+)$/);
    if (request.method === "GET" && detailMatch) {
      const detail = await orderDetail(detailMatch[1]);
      return detail ? json(response, 200, detail) : json(response, 404, { error: "Order not found" });
    }
    const reconcileMatch = url.pathname.match(/^\/api\/incidents\/(inc_[A-Za-z0-9_-]+)\/reconcile$/);
    if (request.method === "POST" && reconcileMatch) {
      await requireEmptyBody(request);
      const orderId = reconcileMatch[1].slice("inc_".length);
      const key = stableOperationKey(orderId, "invoice");
      adapters.accounting.resolveLookup(key);
      const order = getInput(orderId);
      if (!order) return json(response, 404, { error: "Order not found" });
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const reconciliation = await client.query("INSERT INTO invoice_reconciliations(operation_key, order_id, reconciled_by, outcome) VALUES ($1, $2, $3, 'absent_in_synthetic_provider') ON CONFLICT (operation_key) DO NOTHING RETURNING operation_key",
          [key, orderId, actor.id]);
        if (reconciliation.rowCount === 1) {
          await client.query("INSERT INTO audit_events(entity_type, entity_id, action, actor, reason, correlation_id, details) SELECT 'ORDER', id, 'incident.reconciliation_confirmed', $2, 'Synthetic provider lookup confirmed no invoice exists', $3, $4::jsonb FROM orders WHERE workflow_order_key = $1",
            [orderId, actor.id, order.correlationId, JSON.stringify({ operationKey: key, outcome: "absent_in_synthetic_provider" })]);
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
      return json(response, 200, { outcome: "reconciled_absent_in_synthetic_provider", incidentId: reconcileMatch[1] });
    }
    const retryMatch = url.pathname.match(/^\/api\/incidents\/(inc_[A-Za-z0-9_-]+)\/retry$/);
    if (request.method === "POST" && retryMatch) {
      const body = await readJson(request);
      const keys = new Set(["reason", "requestId", "approved"]);
      if (Object.keys(body).some((key) => !keys.has(key))) return json(response, 400, { error: "Unexpected request field" });
      if (typeof body.reason !== "string" || !body.reason.trim() || body.reason.length > 1000
        || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(body.reason)
        || typeof body.requestId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(body.requestId)
        || typeof body.approved !== "boolean") {
        return json(response, 400, { error: "A valid reason, request ID, and explicit approval decision are required" });
      }
      const orderId = retryMatch[1].slice("inc_".length);
      const record = await getRecord(orderId);
      if (record?.errorCategory === "invoice_outcome_unknown" && !await isReconciled(orderId)) return json(response, 409, { error: "Reconcile the provider outcome before requesting a retry" });
      const proposal: RetryProposal = { requestId: body.requestId, incidentId: retryMatch[1],
        operationKey: stableOperationKey(orderId, record?.failedStep ?? "invoice"),
        suggestedBy: "human", suggestedById: actor.id, rationale: "Operator requested recovery from RelayOps" };
      try {
        const outcome = await approveRetry(proposal, { approved: body.approved === true, reason: body.reason }, serverRequestContext, approvalDependencies);
        return json(response, outcome.status === "requested" ? 200 : 202, { ...outcome, order: await orderDetail(orderId) });
      } catch (error) {
        if (error instanceof ApprovalConflictError) return json(response, 409, { error: "Retry request ID conflicts with an earlier request" });
        if (error instanceof ApprovalDeniedError) {
          const conflict = error.message.includes("not currently eligible");
          return json(response, conflict ? 409 : 403, { error: error.message });
        }
        observability.log({ level: "error", event: "retry.approval_failed", service: "relayops-demo", outcome: "failure", operation: "approval boundary unavailable" });
        return json(response, 503, { error: "Retry approval service unavailable" });
      }
    }
    return json(response, 404, { error: "API route not found" });
  }

  const relative = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  const target = resolve(here, relative);
  if (!target.startsWith(here + sep)) return json(response, 403, { error: "Forbidden" });
  try {
    const body = await readFile(target);
    const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
    response.writeHead(200, { "content-type": types[extname(target)] ?? "application/octet-stream", "cache-control": "no-store" });
    response.end(body);
  } catch { response.writeHead(404); response.end("Not found"); }
}

await pool.query("SELECT 1");
await seed();
const server = createServer({ maxHeaderSize: 16 * 1024 }, (request, response) => {
  const context = makeObservationContext({ correlationId: request.headers["x-correlation-id"] });
  response.setHeader("x-correlation-id", context.correlationId);
  withObservationContext(context, () => {
    observability.log({ level: "info", event: "http.request.started", service: "relayops-demo", operation: `${request.method ?? "GET"} ${new URL(request.url ?? "/", `http://${host}`).pathname}` });
    void handle(request, response).catch((error: unknown) => {
      const status = typeof error === "object" && error !== null && "status" in error ? Number(error.status) : 500;
      json(response, status, { error: status === 500 ? "Unexpected local demo error" : (error instanceof Error ? error.message : "Request failed") });
    }).finally(() => observability.log({ level: response.statusCode >= 400 ? "warn" : "info", event: "http.request.completed", service: "relayops-demo", outcome: response.statusCode >= 400 ? "failure" : "success", operation: `${request.method ?? "GET"} request` }));
  });
}).listen(port, host, () => {
  const access = runtimeConfig.localDemo ? "explicit local-demo mode" : "loopback-only mode";
  console.log(`RelayOps persistent demo listening at http://${host}:${port} (${access}; fixed demo identity is not authentication)`);
});

async function shutdown() {
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  await pool.end();
}
process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });
