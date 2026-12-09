import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { Pool } from "pg";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tsxCli = resolve(appDir, "node_modules", "tsx", "dist", "cli.mjs");
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required; apply the OrderBridge and OpsLens migrations first.");
const port = Number(process.env.RELAYOPS_TEST_PORT ?? 4199);
const baseUrl = `http://127.0.0.1:${port}`;
const isWindows = process.platform === "win32";
const pool = new Pool({ connectionString: databaseUrl });

async function approvalCounts(requestId) {
  const result = await pool.query(
    `SELECT (SELECT count(*)::int FROM retry_approval_requests WHERE request_id = $1) AS requests,
            (SELECT count(*)::int FROM retry_approval_status_events WHERE request_id = $1) AS events`,
    [requestId],
  );
  return result.rows[0];
}

function startServer() {
  const child = spawn(process.execPath, [tsxCli, "server.ts"], {
    cwd: appDir,
    env: { ...process.env, PORT: String(port), DATABASE_URL: databaseUrl },
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (chunk) => { logs += chunk.toString(); });
  child.stderr.on("data", (chunk) => { logs += chunk.toString(); });
  child.on("error", (error) => { logs += error.message; });
  return { child, getLogs: () => logs };
}

async function waitForServer(proc) {
  const started = Date.now();
  while (Date.now() - started < 20_000) {
    if (proc.child.exitCode !== null) throw new Error(`RelayOps exited early:\n${proc.getLogs()}`);
    try {
      const response = await fetch(`${baseUrl}/api/orders`);
      if (response.ok) return response.json();
    } catch {}
    await delay(200);
  }
  throw new Error(`RelayOps did not become ready:\n${proc.getLogs()}`);
}

async function stopServer(proc) {
  if (proc.child.exitCode !== null) return;
  proc.child.kill(isWindows ? undefined : "SIGTERM");
  await Promise.race([
    new Promise((resolveExit) => proc.child.once("exit", resolveExit)),
    delay(5_000).then(() => { throw new Error(`RelayOps process did not stop:\n${proc.getLogs()}`); }),
  ]);
}

let server = startServer();
try {
  const first = await waitForServer(server);
  const order = first.orders.find((item) => item.id === "ord_demo_0042");
  assert.ok(order, "seeded invoice-failure order exists");
  assert.equal(order.status, "NEEDS_ATTENTION");

  const requestId = `relayops-persistence-${Date.now()}`;
  const retry = await fetch(`${baseUrl}/api/incidents/inc_ord_demo_0042/retry`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId, reason: "Verify durable approval and workflow state", approved: true }),
  });
  assert.equal(retry.status, 200, `eligible retry should complete; got ${retry.status}`);
  const retryBody = await retry.json();
  assert.equal(retryBody.order.status, "COMPLETED");
  const storedCounts = await approvalCounts(requestId);
  assert.equal(storedCounts.requests, 1, "one approval request is persisted");
  assert.ok(storedCounts.events >= 2, "approval and submission statuses are append-only events");

  await stopServer(server);
  server = startServer();
  const afterRestart = await waitForServer(server);
  const persisted = afterRestart.orders.find((item) => item.id === "ord_demo_0042");
  assert.ok(persisted, "order remains visible after restart");
  assert.equal(persisted.status, "COMPLETED");
  assert.ok(persisted.retryCount >= 1, "retry count survives restart");
  const detailResponse = await fetch(`${baseUrl}/api/orders/ord_demo_0042`);
  assert.equal(detailResponse.status, 200);
  const detail = await detailResponse.json();
  assert.ok(detail.timeline.some((item) => String(item.action).includes("retry")), "approval/retry timeline survives restart");
  const replay = await fetch(`${baseUrl}/api/incidents/inc_ord_demo_0042/retry`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId, reason: "Verify durable approval and workflow state", approved: true }),
  });
  assert.equal(replay.status, 200, "identical approved request is idempotently replayed");
  assert.equal((await approvalCounts(requestId)).events, storedCounts.events, "replay does not append duplicate approval status events");
  const conflict = await fetch(`${baseUrl}/api/incidents/inc_ord_demo_0042/retry`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId, reason: "Changed reason under an existing request ID", approved: true }),
  });
  assert.equal(conflict.status, 409, "request ID cannot be reused with changed approval details");
  assert.equal((await approvalCounts(requestId)).events, storedCounts.events, "conflict does not mutate approval history");
  console.log("PASS: RelayOps workflow state and approved retry audit survive a server restart.");
} finally {
  try { await stopServer(server); } finally { await pool.end(); }
}
