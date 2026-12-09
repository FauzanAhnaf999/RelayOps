import test from "node:test";
import assert from "node:assert/strict";
import { InvalidOrderInputError, OrderToCashAdapters, OrderInput, OrderToCashWorkflow, WorkflowRecord, WorkflowStore, stableOperationKey } from "./order-to-cash.js";

class MemoryStore implements WorkflowStore {
  record?: WorkflowRecord;
  private tail: Promise<void> = Promise.resolve();
  async withOrderLease<T>(_orderId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try { return await work(); } finally { release(); }
  }
  async getOrCreate(order: OrderInput): Promise<WorkflowRecord> {
    return this.record ??= { orderId: order.id, correlationId: order.correlationId, status: "RECEIVED", completed: {}, retryCount: 0 };
  }
  async save(record: WorkflowRecord): Promise<void> { this.record = structuredClone(record); }
}
const order: OrderInput = { id: "ord-1", accountId: "acct-1", amountMinor: 125000, currency: "EUR", correlationId: "corr-1" };

function adapters(overrides: Partial<OrderToCashAdapters> = {}, calls: string[] = []): OrderToCashAdapters {
  return {
    validate: async (_o, key) => { calls.push(`validate:${key}`); return {}; },
    provision: async (_o, key) => { calls.push(`provision:${key}`); return { reference: "ent-1" }; },
    findProvision: async () => ({ outcome: "absent" }),
    findInvoice: async () => ({ outcome: "absent" }),
    invoice: async (_o, key) => { calls.push(`invoice:${key}`); return { reference: "inv-1" }; },
    notify: async (_o, key) => { calls.push(`notify:${key}`); return {}; },
    ...overrides,
  };
}

test("completes the workflow with stable per-step operation keys", async () => {
  const store = new MemoryStore(); const calls: string[] = [];
  const result = await new OrderToCashWorkflow(store, adapters({}, calls)).run(order);
  assert.equal(result.status, "COMPLETED");
  assert.equal(result.completed.provision?.reference, "ent-1");
  assert.equal(result.completed.invoice?.reference, "inv-1");
  assert.equal(calls.find(x => x.startsWith("invoice:")), `invoice:${stableOperationKey(order.id, "invoice")}`);
});

test("rejects malformed canonical order input before locking or invoking adapters", async () => {
  const store = new MemoryStore(); let lockCalls = 0; let adapterCalls = 0;
  const wrappedStore: WorkflowStore = {
    withOrderLease: async (_id, work) => { lockCalls += 1; return work(); },
    getOrCreate: (input) => store.getOrCreate(input),
    save: (record) => store.save(record),
  };
  const service = new OrderToCashWorkflow(wrappedStore, adapters({
    validate: async () => { adapterCalls += 1; return {}; },
  }));
  for (const bad of [
    { ...order, id: "  " },
    { ...order, accountId: "" },
    { ...order, correlationId: "" },
    { ...order, amountMinor: Number.MAX_SAFE_INTEGER + 1 },
    { ...order, amountMinor: -1 },
    { ...order, currency: "eur" },
  ]) {
    await assert.rejects(() => service.run(bad), InvalidOrderInputError);
  }
  assert.equal(lockCalls, 0);
  assert.equal(adapterCalls, 0);
});

test("retry resumes after invoice failure without repeating completed provisioning", async () => {
  const store = new MemoryStore(); let fail = true; const calls: string[] = [];
  const service = new OrderToCashWorkflow(store, adapters({ invoice: async (_o, key) => {
    calls.push(`invoice:${key}`); if (fail) throw new Error("mock accounting unavailable"); return { reference: "inv-1" };
  } }, calls));
  const failed = await service.run(order);
  assert.equal(failed.status, "NEEDS_ATTENTION");
  assert.equal(failed.failedStep, "invoice");
  assert.equal(failed.completed.provision?.reference, "ent-1");
  fail = false;
  const resumed = await service.run(order, { retry: true });
  assert.equal(resumed.status, "COMPLETED");
  assert.equal(calls.filter(x => x.startsWith("provision:")).length, 1);
  assert.equal(resumed.retryCount, 1);
});

test("unknown invoice outcome blocks automatic replay and keeps provisioning result", async () => {
  const store = new MemoryStore();
  const service = new OrderToCashWorkflow(store, adapters({ findInvoice: async () => ({ outcome: "unknown" }) }));
  const result = await service.run(order);
  assert.equal(result.status, "NEEDS_ATTENTION");
  assert.equal(result.errorCategory, "invoice_outcome_unknown");
  assert.equal(result.completed.provision?.reference, "ent-1");
});

test("completed runs are idempotent and non-retry run does not re-enter attention state", async () => {
  const store = new MemoryStore(); let calls = 0;
  const service = new OrderToCashWorkflow(store, adapters({ provision: async () => { calls++; return {}; } }));
  await service.run(order);
  await service.run(order);
  assert.equal(calls, 1);
  const failedStore = new MemoryStore();
  const failedService = new OrderToCashWorkflow(failedStore, adapters({ validate: async () => { throw new Error("invalid"); } }));
  await failedService.run(order);
  assert.equal((await failedService.run(order)).retryCount, 0);
});
