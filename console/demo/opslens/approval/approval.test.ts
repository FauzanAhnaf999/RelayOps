import assert from "node:assert/strict";
import test from "node:test";
import {
  ApprovalDeniedError,
  ApprovalConflictError,
  approveRetry,
  type Actor,
  type ApprovalAuditRecord,
  type ApprovalDependencies,
  type ApprovalRequest,
  type ApprovalStatus,
  type RetryProposal,
} from "./approval.js";

const proposal: RetryProposal = {
  requestId: "req-001",
  incidentId: "inc-001",
  operationKey: "invoice:ord-001:v1",
  suggestedBy: "ai",
  suggestedById: "triage-agent",
  rationale: "The provider reports a rate limit and no invoice reference is present.",
};
const approval = { approved: true, reason: "Verified the provider retry window and current workflow state." };
const actor: Actor = { id: "operator-001", roles: ["incident.retry"], kind: "human" };

function fakeDependencies(overrides: Partial<ApprovalDependencies> = {}) {
  const calls: string[] = [];
  const records = new Map<string, ApprovalAuditRecord>();
  const statuses = new Map<string, ApprovalStatus>();
  const dependencies: ApprovalDependencies = {
    resolveActor: async () => actor,
    getRequest: async (requestId) => {
      const record = records.get(requestId);
      const status = statuses.get(requestId);
      return record && status ? { record, status } : null;
    },
    appendApproval: async (record) => {
      if (records.has(record.requestId)) return "exists";
      records.set(record.requestId, record);
      statuses.set(record.requestId, "approved_pending");
      calls.push("audit");
      return "inserted";
    },
    appendStatus: async (requestId, status) => {
      statuses.set(requestId, status);
      calls.push(`status:${status}`);
    },
    isRetryEligible: async () => true,
    requestRetry: async () => { calls.push("retry"); },
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
  return { dependencies, calls, records, statuses };
}

test("writes durable approval before requesting retry and records terminal status", async () => {
  const f = fakeDependencies();
  const result = await approveRetry(proposal, approval, {}, f.dependencies);
  assert.deepEqual(result, { requestId: proposal.requestId, status: "requested" });
  assert.deepEqual(f.calls, ["audit", "retry", "status:submitted"]);
  assert.equal(f.records.get(proposal.requestId)?.actorId, actor.id);
});

test("rejects untrusted, malformed, oversized, or unauthorized approval input before side effects", async (t) => {
  const cases: Array<[string, RetryProposal, typeof approval, Partial<ApprovalDependencies>]> = [
    ["missing actor", proposal, approval, { resolveActor: async () => null }],
    ["service actor", proposal, approval, { resolveActor: async () => ({ ...actor, kind: "service" }) }],
    ["missing role", proposal, approval, { resolveActor: async () => ({ ...actor, roles: [] }) }],
    ["ineligible workflow", proposal, approval, { isRetryEligible: async () => false }],
    ["false consent", proposal, { ...approval, approved: false }, {}],
    ["oversized request id", { ...proposal, requestId: ` ${"x".repeat(130)} ` }, approval, {}],
    ["invalid request id", { ...proposal, requestId: "id with spaces" }, approval, {}],
    ["oversized reason", proposal, { ...approval, reason: "x".repeat(1001) }, {}],
    ["invalid proposal source", { ...proposal, suggestedBy: "system" as "ai" }, approval, {}],
  ];

  for (const [name, currentProposal, currentApproval, overrides] of cases) {
    await t.test(name, async () => {
      const f = fakeDependencies(overrides);
      await assert.rejects(approveRetry(currentProposal, currentApproval, {}, f.dependencies), ApprovalDeniedError);
      assert.deepEqual(f.calls, []);
    });
  }
});

test("request id cannot be rebound to a different operation or reason", async () => {
  const f = fakeDependencies();
  await approveRetry(proposal, approval, {}, f.dependencies);
  await assert.rejects(
    approveRetry({ ...proposal, operationKey: "invoice:other-order:v1" }, approval, {}, f.dependencies),
    ApprovalConflictError,
  );
  await assert.rejects(
    approveRetry(proposal, { ...approval, reason: "A different approval reason." }, {}, f.dependencies),
    ApprovalConflictError,
  );
  assert.equal(f.calls.filter((call) => call === "retry").length, 1);
});

test("unknown submission can resume with the same idempotency key", async () => {
  const f = fakeDependencies({
    requestRetry: async (_incidentId, _operationKey, requestId) => {
      f.calls.push(`retry:${requestId}`);
      if (f.calls.filter((call) => call.startsWith("retry:")).length === 1) throw new Error("response lost");
    },
  });
  const first = await approveRetry(proposal, approval, {}, f.dependencies);
  const second = await approveRetry(proposal, approval, {}, f.dependencies);
  assert.deepEqual(first, { requestId: proposal.requestId, status: "pending" });
  assert.deepEqual(second, { requestId: proposal.requestId, status: "requested" });
  assert.deepEqual(f.calls, ["audit", `retry:${proposal.requestId}`, "status:submission_unknown", `retry:${proposal.requestId}`, "status:submitted"]);
});

test("already submitted duplicate is idempotent", async () => {
  let request: ApprovalRequest = {
    record: {
      requestId: proposal.requestId,
      incidentId: proposal.incidentId,
      operationKey: proposal.operationKey,
      action: "retry_approved",
      actorId: actor.id,
      actorKind: "human",
      reason: approval.reason,
      proposalSource: proposal.suggestedBy,
      proposalAuthorId: proposal.suggestedById,
      timestamp: "2026-01-01T00:00:00.000Z",
    },
    status: "submitted",
  };
  const f = fakeDependencies({ getRequest: async () => request });
  const result = await approveRetry(proposal, approval, {}, f.dependencies);
  assert.deepEqual(result, { requestId: proposal.requestId, status: "requested" });
  assert.deepEqual(f.calls, []);
  request = { ...request, status: "submission_unknown" };
});
