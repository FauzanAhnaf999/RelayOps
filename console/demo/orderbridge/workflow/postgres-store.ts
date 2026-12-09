import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { OrderInput, WorkflowRecord, WorkflowStep, WorkflowStore } from "./order-to-cash.js";

const steps: WorkflowStep[] = ["validate", "provision", "invoice", "notify"];
const validStatuses = new Set<WorkflowRecord["status"]>(["RECEIVED", "VALIDATED", "PROVISIONED", "INVOICED", "COMPLETED", "NEEDS_ATTENTION"]);

function deterministicUuid(value: string): string {
  const hex = createHash("sha256").update("orderbridge:" + value).digest("hex").slice(0, 32);
  return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-5" + hex.slice(13, 16) + "-a" + hex.slice(17, 20) + "-" + hex.slice(20, 32);
}

function operationKey(orderId: string, step: WorkflowStep): string {
  return "orderbridge-" + step + "-" + createHash("sha256").update("orderbridge:" + orderId + ":" + step + ":v1").digest("hex").slice(0, 32);
}

/** PostgreSQL-backed workflow store; no transaction remains open during external calls. */
export class PostgresWorkflowStore implements WorkflowStore {
  constructor(private readonly pool: Pool, private readonly actor = "orderbridge-worker") {}

  async withOrderLease<T>(orderId: string, work: () => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    const lockKey = "orderbridge:" + orderId;
    let locked = false;
    try {
      await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [lockKey]);
      locked = true;
      return await work();
    } finally {
      try {
        if (locked) await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [lockKey]);
      } finally {
        client.release();
      }
    }
  }

  async getOrCreate(order: OrderInput): Promise<WorkflowRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const accountId = deterministicUuid("account:" + order.accountId);
      await client.query("INSERT INTO accounts(id) VALUES ($1) ON CONFLICT (id) DO NOTHING", [accountId]);
      await client.query(
        "INSERT INTO account_external_refs(source, external_id, account_id) VALUES ('orderbridge-demo', $1, $2) ON CONFLICT (source, external_id) DO NOTHING",
        [order.accountId, accountId],
      );
      const inserted = await client.query(
        "INSERT INTO orders(id, workflow_order_key, account_id, source_system, source_deal_id, source_event_id, amount_minor, currency, terms_snapshot, correlation_id) " +
          "VALUES ($1, $2, $3, 'orderbridge-demo', $2, $2, $4, $5, $6::jsonb, $7) ON CONFLICT (workflow_order_key) DO NOTHING RETURNING id",
        [deterministicUuid("order:" + order.id), order.id, accountId, order.amountMinor, order.currency,
          JSON.stringify({ amountMinor: order.amountMinor, currency: order.currency }), order.correlationId],
      );
      if (inserted.rowCount === 1) {
        await client.query(
          "INSERT INTO audit_events(entity_type, entity_id, action, actor, correlation_id, details) VALUES ('ORDER', $1, 'workflow.created', $2, $3, $4::jsonb)",
          [inserted.rows[0].id, this.actor, order.correlationId, JSON.stringify({ status: "RECEIVED" })],
        );
      }
      const orderRows = await client.query<{ id: string; amount_minor: string; currency: string; account_id: string; status: WorkflowRecord["status"]; retry_count: number; failed_step: WorkflowStep | null; error_category: string | null; diagnostic_ref: string | null }>(
        "SELECT id, amount_minor, currency, account_id, status, retry_count, failed_step, error_category, diagnostic_ref FROM orders WHERE workflow_order_key = $1 FOR UPDATE",
        [order.id],
      );
      const storedOrder = orderRows.rows[0];
      if (!storedOrder) throw new Error("orderbridge_order_insert_failed");
      if (Number(storedOrder.amount_minor) !== order.amountMinor || storedOrder.currency.trim() !== order.currency
        || storedOrder.account_id !== accountId) throw new Error("orderbridge_order_input_conflict");
      const stepRows = await client.query<{ step: WorkflowStep; status: string; result: Record<string, unknown>; error_category: string | null }>(
        "SELECT step, status, result, error_category FROM workflow_steps WHERE order_id = $1",
        [storedOrder.id],
      );
      await client.query("COMMIT");
      return this.fromRows(order, storedOrder, stepRows.rows);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async save(record: WorkflowRecord): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const dbOrderId = deterministicUuid("order:" + record.orderId);
      const previous = await client.query<{ status: string; retry_count: number }>("SELECT status, retry_count FROM orders WHERE id = $1 FOR UPDATE", [dbOrderId]);
      const old = previous.rows[0];
      if (!old) throw new Error("orderbridge_order_not_found");
      if (!validStatuses.has(record.status)) throw new Error("invalid_workflow_status");
      await client.query(
        "UPDATE orders SET status = $2, failed_step = $3, error_category = $4, diagnostic_ref = $5, retry_count = $6, correlation_id = $7, updated_at = now() WHERE id = $1",
        [dbOrderId, record.status, record.failedStep ?? null, record.errorCategory ?? null,
          record.diagnosticRef ?? null, record.retryCount, record.correlationId],
      );
      for (const step of steps) {
        const completed = record.completed[step];
        const started = record.started?.[step] === true;
        const failed = record.failedStep === step;
        if (!completed && !started && !failed) continue;
        const status = completed ? "SUCCEEDED" : failed
          ? record.errorCategory?.includes("outcome_unknown") ? "UNKNOWN_OUTCOME" : "FAILED"
          : started ? "STARTED" : "FAILED";
        const result = completed ?? {};
        const retryStarting = started && record.retryCount > old.retry_count;
        await client.query(
          "INSERT INTO workflow_steps(order_id, step, operation_key, status, result_reference, result, error_category, attempt_count, started_at, completed_at, updated_at) " +
            "VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, CASE WHEN $9::boolean THEN 1 ELSE 0 END, CASE WHEN $4 = 'STARTED' THEN now() ELSE NULL END, CASE WHEN $4 = 'SUCCEEDED' THEN now() ELSE NULL END, now()) " +
            "ON CONFLICT (order_id, step) DO UPDATE SET status = EXCLUDED.status, result_reference = EXCLUDED.result_reference, result = EXCLUDED.result, error_category = EXCLUDED.error_category, " +
            "attempt_count = workflow_steps.attempt_count + CASE WHEN $8::boolean THEN 1 ELSE 0 END, " +
            "started_at = CASE WHEN EXCLUDED.status = 'STARTED' THEN COALESCE(workflow_steps.started_at, now()) ELSE workflow_steps.started_at END, completed_at = EXCLUDED.completed_at, updated_at = now()",
          [dbOrderId, step, operationKey(record.orderId, step), status, completed?.reference ?? null,
            JSON.stringify(result), failed ? record.errorCategory ?? "step_failed" : null,
            retryStarting, started],
        );
      }
      if (old.status !== record.status || old.retry_count !== record.retryCount) {
        const details = JSON.stringify({ fromStatus: old.status, toStatus: record.status, failedStep: record.failedStep ?? null, retryCount: record.retryCount });
        const appendAudit = async (action: string, reason: string | null) => client.query(
          "INSERT INTO audit_events(entity_type, entity_id, action, actor, reason, correlation_id, details) VALUES ('ORDER', $1, $2, $3, $4, $5, $6::jsonb)",
          [dbOrderId, action, this.actor, reason, record.correlationId, details],
        );
        if (old.status !== record.status) {
          await appendAudit(old.status === "RECEIVED" ? "workflow.started" : "workflow.status_changed", record.errorCategory ?? null);
        }
        if (old.retry_count !== record.retryCount) await appendAudit("workflow.retry_requested", record.errorCategory ?? null);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  private fromRows(
    order: OrderInput,
    stored: { status: WorkflowRecord["status"]; retry_count: number; failed_step: WorkflowStep | null; error_category: string | null; diagnostic_ref: string | null },
    rows: Array<{ step: WorkflowStep; status: string; result: Record<string, unknown>; error_category: string | null }>,
  ): WorkflowRecord {
    const completed: WorkflowRecord["completed"] = {};
    const started: Partial<Record<WorkflowStep, true>> = {};
    for (const row of rows) {
      if (row.status === "SUCCEEDED") completed[row.step] = {
        ...(typeof row.result.reference === "string" ? { reference: row.result.reference } : {}),
        ...(typeof row.result.detail === "string" ? { detail: row.result.detail } : {}),
      };
      if (row.status === "STARTED" || row.status === "UNKNOWN_OUTCOME" || row.status === "FAILED") started[row.step] = true;
    }
    return {
      orderId: order.id, correlationId: order.correlationId, status: stored.status, completed,
      ...(Object.keys(started).length ? { started } : {}),
      retryCount: stored.retry_count,
      ...(stored.failed_step ? { failedStep: stored.failed_step } : {}),
      ...(stored.error_category ? { errorCategory: stored.error_category } : {}),
      ...(stored.diagnostic_ref ? { diagnosticRef: stored.diagnostic_ref } : {}),
    };
  }
}
