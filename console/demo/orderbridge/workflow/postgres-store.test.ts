import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { PostgresWorkflowStore } from "./postgres-store.js";
import type { OrderInput } from "./order-to-cash.js";

const databaseUrl = process.env.DATABASE_URL;

test("PostgresWorkflowStore persists progress, unknown outcomes, and audit transitions across store instances",
  { skip: !databaseUrl && "Set DATABASE_URL to run PostgreSQL integration coverage." }, async () => {
    const pool = new Pool({ connectionString: databaseUrl });
    const id = "store-test-" + randomUUID();
    const order: OrderInput = { id, accountId: "account-" + id, amountMinor: 12500, currency: "EUR", correlationId: "corr-" + id };
    const first = new PostgresWorkflowStore(pool, "integration-test");
    try {
      await first.withOrderLease(order.id, async () => {
        const record = await first.getOrCreate(order);
        assert.equal(record.status, "RECEIVED");
        await first.save({ ...record, started: { validate: true } });
        await first.save({ ...record, started: { validate: true } }); // Resume the same in-flight attempt after a process restart.
        let validateAttempt = await pool.query<{ attempt_count: number }>(
          "SELECT attempt_count FROM workflow_steps WHERE order_id = $1 AND step = 'validate'",
          [createOrderUuid(id)],
        );
        assert.equal(validateAttempt.rows[0]?.attempt_count, 1);
        await first.save({
          ...record,
          status: "VALIDATED",
          started: {},
          completed: { validate: { reference: "validation-" + id, detail: "terms accepted" } },
        });
        await first.save({
          ...record,
          status: "NEEDS_ATTENTION",
          started: { invoice: true },
          completed: { validate: { reference: "validation-" + id, detail: "terms accepted" } },
          failedStep: "invoice",
          errorCategory: "dependency_error",
          retryCount: 0,
        });
        await first.save({
          ...record,
          status: "NEEDS_ATTENTION",
          started: { invoice: true },
          completed: { validate: { reference: "validation-" + id, detail: "terms accepted" } },
          failedStep: "invoice",
          errorCategory: "dependency_error",
          retryCount: 1,
        });
        const invoiceAttempt = await pool.query<{ attempt_count: number }>(
          "SELECT attempt_count FROM workflow_steps WHERE order_id = $1 AND step = 'invoice'",
          [createOrderUuid(id)],
        );
        assert.equal(invoiceAttempt.rows[0]?.attempt_count, 2);
        await first.save({
          ...record,
          status: "NEEDS_ATTENTION",
          started: { invoice: true },
          completed: { validate: { reference: "validation-" + id, detail: "terms accepted" } },
          failedStep: "invoice",
          errorCategory: "invoice_outcome_unknown",
          diagnosticRef: "diagnostic-" + id,
          retryCount: 2,
        });
      });

      // A fresh store instance simulates a worker restart. It must reload the durable state.
      const restarted = new PostgresWorkflowStore(pool, "integration-test");
      const restored = await restarted.getOrCreate(order);
      assert.equal(restored.status, "NEEDS_ATTENTION");
      assert.equal(restored.retryCount, 2);
      assert.equal(restored.failedStep, "invoice");
      assert.equal(restored.started?.invoice, true);
      assert.deepEqual(restored.completed.validate, { reference: "validation-" + id, detail: "terms accepted" });
      const audit = await pool.query(
        "SELECT action, actor, details FROM audit_events WHERE entity_id = $1 ORDER BY occurred_at",
        [createOrderUuid(id)],
      );
      assert.deepEqual(audit.rows.map((row) => row.action), ["workflow.created", "workflow.started", "workflow.status_changed", "workflow.retry_requested", "workflow.retry_requested"]);
      assert.ok(audit.rows.every((row) => row.actor === "integration-test"));
    } finally {
      const orderUuid = createOrderUuid(id);
      await pool.query("DELETE FROM audit_events WHERE entity_id = $1", [orderUuid]);
      await pool.query("DELETE FROM workflow_steps WHERE order_id = $1", [orderUuid]);
      await pool.query("DELETE FROM invoices WHERE order_id = $1", [orderUuid]);
      await pool.query("DELETE FROM subscriptions WHERE order_id = $1", [orderUuid]);
      await pool.query("DELETE FROM consumed_events WHERE order_id = $1", [orderUuid]);
      await pool.query("DELETE FROM orders WHERE id = $1", [orderUuid]);
      await pool.query("DELETE FROM account_external_refs WHERE external_id = $1", [order.accountId]);
      await pool.query("DELETE FROM accounts WHERE id = $1", [createAccountUuid(order.accountId)]);
      await pool.end();
    }
  });

test("PostgresWorkflowStore serializes workers per order without serializing different orders",
  { skip: !databaseUrl && "Set DATABASE_URL to run PostgreSQL integration coverage." }, async () => {
    const pool = new Pool({ connectionString: databaseUrl });
    const store = new PostgresWorkflowStore(pool);
    let active = 0;
    let maxActive = 0;
    const work = (id: string) => store.withOrderLease(id, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 40));
      active -= 1;
    });
    try {
      await Promise.all([work("lease-same"), work("lease-same")]);
      assert.equal(maxActive, 1);
      maxActive = 0;
      await Promise.all([work("lease-a"), work("lease-b")]);
      assert.equal(maxActive, 2);
    } finally {
      await pool.end();
    }
  });

function createOrderUuid(id: string): string { return stableUuid("order:" + id); }
function createAccountUuid(id: string): string { return stableUuid("account:" + id); }
function stableUuid(value: string): string {
  const hex = createHash("sha256").update("orderbridge:" + value).digest("hex").slice(0, 32);
  return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-5" + hex.slice(13, 16) + "-a" + hex.slice(17, 20) + "-" + hex.slice(20, 32);
}
