/**
 * Human approval boundary for workflow retries.
 *
 * The HTTP/MCP layer must pass its opaque request/session context here; it must
 * never build an Actor from browser or model fields. Identity and permissions
 * are resolved by trusted authentication middleware through `resolveActor`.
 */
export type Actor = {
  id: string;
  roles: readonly string[];
  kind: "human" | "service" | "ai";
};

export type RetryProposal = {
  requestId: string;
  incidentId: string;
  operationKey: string;
  suggestedBy: "ai" | "human";
  suggestedById: string;
  rationale: string;
};

export type RetryApproval = {
  approved: boolean;
  reason: string;
};

export type ApprovalStatus = "approved_pending" | "submitted" | "submission_unknown";

export type ApprovalAuditRecord = {
  requestId: string;
  incidentId: string;
  operationKey: string;
  action: "retry_approved";
  actorId: string;
  actorKind: Actor["kind"];
  reason: string;
  proposalSource: RetryProposal["suggestedBy"];
  proposalAuthorId: string;
  timestamp: string;
};

export type ApprovalRequest = {
  record: ApprovalAuditRecord;
  status: ApprovalStatus;
};

export interface ApprovalDependencies {
  /** Resolves identity from trusted server middleware context, never user fields. */
  resolveActor(requestContext: unknown): Promise<Actor | null>;
  /** Reads a durable request by unique requestId, including its latest status. */
  getRequest(requestId: string): Promise<ApprovalRequest | null>;
  /** Atomically insert the approval record under a unique requestId. */
  appendApproval(record: ApprovalAuditRecord): Promise<"inserted" | "exists">;
  /** Append-only status event; implementations must not rewrite the approval row. */
  appendStatus(requestId: string, status: ApprovalStatus, timestamp: string): Promise<void>;
  /** Rechecks current server-side incident state; never trust suggestion state. */
  isRetryEligible(incidentId: string, operationKey: string): Promise<boolean>;
  /** Must call the guarded workflow service with requestId as an idempotency key. */
  requestRetry(incidentId: string, operationKey: string, requestId: string): Promise<void>;
  now?: () => Date;
}

export class ApprovalDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApprovalDeniedError";
  }
}

export class ApprovalConflictError extends Error {
  constructor(message = "The approval request ID is already bound to another request.") {
    super(message);
    this.name = "ApprovalConflictError";
  }
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function boundedText(value: unknown, field: string, max: number, pattern?: RegExp): string {
  if (typeof value !== "string") throw new ApprovalDeniedError(`The ${field} is invalid.`);
  const normalized = value.trim();
  // Reject oversized values instead of truncating them. Silent truncation can
  // bind two distinct approval requests to the same idempotency key.
  if (!normalized || normalized.length > max || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(normalized)) {
    throw new ApprovalDeniedError(`The ${field} is invalid.`);
  }
  if (pattern && !pattern.test(normalized)) throw new ApprovalDeniedError(`The ${field} is invalid.`);
  return normalized;
}

function sameRequest(existing: ApprovalAuditRecord, proposal: RetryProposal, actor: Actor, reason: string): boolean {
  return existing.requestId === proposal.requestId
    && existing.incidentId === proposal.incidentId
    && existing.operationKey === proposal.operationKey
    && existing.actorId === actor.id
    && existing.reason === reason
    && existing.proposalSource === proposal.suggestedBy
    && existing.proposalAuthorId === proposal.suggestedById;
}

/**
 * Approves and submits a retry through the workflow service. Durable audit is
 * written first. Reusing a requestId resumes an uncertain submission safely;
 * a different actor, reason, incident or operation with that ID is rejected.
 */
export async function approveRetry(
  proposal: RetryProposal,
  approval: RetryApproval,
  requestContext: unknown,
  dependencies: ApprovalDependencies,
): Promise<{ requestId: string; status: "requested" | "pending" }> {
  const requestId = boundedText(proposal?.requestId, "request ID", 128, ID_PATTERN);
  const incidentId = boundedText(proposal?.incidentId, "incident ID", 128, ID_PATTERN);
  const operationKey = boundedText(proposal?.operationKey, "operation key", 256, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/);
  const proposalAuthorId = boundedText(proposal?.suggestedById, "proposal author ID", 128, ID_PATTERN);
  const reason = boundedText(approval?.reason, "approval reason", 1000);
  boundedText(proposal?.rationale, "proposal rationale", 1000);
  if (proposal.suggestedBy !== "ai" && proposal.suggestedBy !== "human") {
    throw new ApprovalDeniedError("The proposal source is invalid.");
  }
  if (approval?.approved !== true) throw new ApprovalDeniedError("Explicit operator approval is required.");

  const resolvedActor = await dependencies.resolveActor(requestContext);
  if (!resolvedActor) throw new ApprovalDeniedError("An authenticated operator is required.");
  const actorId = boundedText(resolvedActor.id, "authenticated actor ID", 128, ID_PATTERN);
  if (!Array.isArray(resolvedActor.roles) || resolvedActor.roles.some((role) => typeof role !== "string")) {
    throw new ApprovalDeniedError("The authenticated operator context is invalid.");
  }
  const actor: Actor = { ...resolvedActor, id: actorId };
  if (actor.kind !== "human" || !actor.roles.includes("incident.retry")) {
    throw new ApprovalDeniedError("The operator is not authorized to request retries.");
  }
  if (proposal.suggestedBy === "ai" && proposalAuthorId === actor.id) {
    throw new ApprovalDeniedError("An AI principal cannot approve its own proposal.");
  }

  const now = dependencies.now ?? (() => new Date());
  const existing = await dependencies.getRequest(requestId);
  let status: ApprovalStatus;

  if (existing) {
    if (!sameRequest(existing.record, { ...proposal, requestId, incidentId, operationKey }, actor, reason)) {
      throw new ApprovalConflictError();
    }
    status = existing.status;
    if (status === "submitted") return { requestId, status: "requested" };
  } else {
    // This check happens as close to the audit append as possible; the workflow
    // service performs its own second eligibility check at execution time.
    if (!(await dependencies.isRetryEligible(incidentId, operationKey))) {
      throw new ApprovalDeniedError("The incident is not currently eligible for retry.");
    }

    const record: ApprovalAuditRecord = {
      requestId,
      incidentId,
      operationKey,
      action: "retry_approved",
      actorId: actor.id,
      actorKind: actor.kind,
      reason,
      proposalSource: proposal.suggestedBy,
      proposalAuthorId,
      timestamp: now().toISOString(),
    };
    const inserted = await dependencies.appendApproval(record);
    if (inserted === "exists") {
      // Handle a concurrent request with the same ID without creating a second
      // action. Re-read and validate the immutable request identity.
      const raced = await dependencies.getRequest(requestId);
      if (!raced || !sameRequest(raced.record, { ...proposal, requestId, incidentId, operationKey }, actor, reason)) {
        throw new ApprovalConflictError();
      }
      status = raced.status;
      if (status === "submitted") return { requestId, status: "requested" };
    } else {
      status = "approved_pending";
    }
  }

  try {
    // requestId is the workflow's idempotency key. If the network response is
    // lost after acceptance, the next identical call safely reconciles here.
    await dependencies.requestRetry(incidentId, operationKey, requestId);
    await dependencies.appendStatus(requestId, "submitted", now().toISOString());
    return { requestId, status: "requested" };
  } catch {
    // Keep the approval audit and make the outcome explicit. A retry with the
    // same request ID can safely resubmit/reconcile through the workflow API.
    await dependencies.appendStatus(requestId, "submission_unknown", now().toISOString());
    return { requestId, status: "pending" };
  }
}
