import type {
  Actor,
  ApprovalAuditRecord,
  ApprovalDependencies,
  ApprovalRequest,
  ApprovalStatus,
} from "./approval.js";

export type ApprovalQueryResult<Row> = { rows: Row[]; rowCount?: number | null };
export interface ApprovalSqlClient {
  query<Row = Record<string, unknown>>(sql: string, values?: readonly unknown[]): Promise<ApprovalQueryResult<Row>>;
  release(): void;
}
export interface ApprovalSqlPool {
  query<Row = Record<string, unknown>>(sql: string, values?: readonly unknown[]): Promise<ApprovalQueryResult<Row>>;
  connect(): Promise<ApprovalSqlClient>;
}

export type ApprovalServices = Pick<ApprovalDependencies, "resolveActor" | "isRetryEligible" | "requestRetry" | "now">;

const statuses = new Set<ApprovalStatus>(["approved_pending", "submitted", "submission_unknown"]);
type ApprovalRow = {
  request_id: string; incident_id: string; operation_key: string; action: "retry_approved";
  actor_id: string; actor_kind: Actor["kind"]; reason: string; proposal_source: "ai" | "human";
  proposal_author_id: string; approved_at: Date | string;
};
type StatusRow = { status: ApprovalStatus; occurred_at: Date | string };

function auditRecord(row: ApprovalRow): ApprovalAuditRecord {
  return {
    requestId: row.request_id, incidentId: row.incident_id, operationKey: row.operation_key,
    action: row.action, actorId: row.actor_id, actorKind: row.actor_kind, reason: row.reason,
    proposalSource: row.proposal_source, proposalAuthorId: row.proposal_author_id,
    timestamp: new Date(row.approved_at).toISOString(),
  };
}

/**
 * PostgreSQL-backed persistence for the approval boundary. Identity, eligibility,
 * and retry execution remain injected from trusted server-side services.
 */
export class PostgresApprovalStore {
  readonly dependencies: ApprovalDependencies;

  constructor(private readonly pool: ApprovalSqlPool, private readonly services: ApprovalServices) {
    this.dependencies = {
      resolveActor: (context) => this.services.resolveActor(context),
      isRetryEligible: (incidentId, operationKey) => this.services.isRetryEligible(incidentId, operationKey),
      requestRetry: (incidentId, operationKey, requestId) => this.services.requestRetry(incidentId, operationKey, requestId),
      now: this.services.now,
      getRequest: (requestId) => this.getRequest(requestId),
      appendApproval: (record) => this.appendApproval(record),
      appendStatus: (requestId, status, timestamp) => this.appendStatus(requestId, status, timestamp),
    };
  }

  async getRequest(requestId: string): Promise<ApprovalRequest | null> {
    const result = await this.pool.query<ApprovalRow>("SELECT * FROM retry_approval_requests WHERE request_id = $1", [requestId]);
    const row = result.rows[0];
    if (!row) return null;
    const latest = await this.pool.query<StatusRow>(
      "SELECT status, occurred_at FROM retry_approval_status_events WHERE request_id = $1 ORDER BY event_id DESC LIMIT 1",
      [requestId],
    );
    const status = latest.rows[0]?.status;
    if (!status || !statuses.has(status)) throw new Error("approval_status_event_missing");
    return { record: auditRecord(row), status };
  }

  async appendApproval(record: ApprovalAuditRecord): Promise<"inserted" | "exists"> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const inserted = await client.query<{ request_id: string }>(
        `INSERT INTO retry_approval_requests
          (request_id, incident_id, operation_key, action, actor_id, actor_kind, reason,
           proposal_source, proposal_author_id, approved_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (request_id) DO NOTHING RETURNING request_id`,
        [record.requestId, record.incidentId, record.operationKey, record.action, record.actorId,
          record.actorKind, record.reason, record.proposalSource, record.proposalAuthorId, record.timestamp],
      );
      if ((inserted.rowCount ?? inserted.rows.length) === 0) {
        await client.query("COMMIT");
        return "exists";
      }
      await client.query(
        "INSERT INTO retry_approval_status_events(request_id,status,occurred_at) VALUES ($1,'approved_pending',$2)",
        [record.requestId, record.timestamp],
      );
      await client.query("COMMIT");
      return "inserted";
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async appendStatus(requestId: string, status: ApprovalStatus, timestamp: string): Promise<void> {
    if (!statuses.has(status)) throw new Error("approval_status_invalid");
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Serialize audit transitions without requiring UPDATE permission on the
      // immutable approval row. The same transaction-scoped lock is used by
      // the database trigger for direct event inserts.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [requestId]);
      const request = await client.query<{ request_id: string }>(
        "SELECT request_id FROM retry_approval_requests WHERE request_id = $1", [requestId],
      );
      if (!request.rows[0]) throw new Error("approval_request_not_found");
      const latest = await client.query<StatusRow>(
        "SELECT status, occurred_at FROM retry_approval_status_events WHERE request_id = $1 ORDER BY event_id DESC LIMIT 1",
        [requestId],
      );
      const current = latest.rows[0]?.status;
      if (!current) throw new Error("approval_status_event_missing");
      // submitted is terminal; a late/uncertain response cannot regress it.
      if (current === "submitted" && status !== "submitted") {
        await client.query("COMMIT");
        return;
      }
      const allowed = current === "approved_pending"
        ? status === "submitted" || status === "submission_unknown"
        : current === "submission_unknown"
          ? status === "submitted" || status === "submission_unknown"
          : status === "submitted";
      if (!allowed) throw new Error("approval_status_transition_invalid");
      await client.query(
        "INSERT INTO retry_approval_status_events(request_id,status,occurred_at) VALUES ($1,$2,$3)",
        [requestId, status, timestamp],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async listIncidentAudit(incidentId: string): Promise<Array<{ record: ApprovalAuditRecord; status: ApprovalStatus; occurredAt: string }>> {
    const result = await this.pool.query<ApprovalRow & { status: ApprovalStatus; occurred_at: Date | string }>(
      `SELECT r.*, e.status, e.occurred_at
       FROM retry_approval_requests AS r
       JOIN retry_approval_status_events AS e USING (request_id)
       WHERE r.incident_id = $1
       ORDER BY e.event_id`, [incidentId],
    );
    return result.rows.map((row) => ({ record: auditRecord(row), status: row.status, occurredAt: new Date(row.occurred_at).toISOString() }));
  }
}

export function createPostgresApprovalDependencies(pool: ApprovalSqlPool, services: ApprovalServices): ApprovalDependencies {
  return new PostgresApprovalStore(pool, services).dependencies;
}
