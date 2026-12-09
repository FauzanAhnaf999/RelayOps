import { createHash } from "node:crypto";

export type WorkflowStatus = "RECEIVED" | "VALIDATED" | "PROVISIONED" | "INVOICED" | "COMPLETED" | "NEEDS_ATTENTION";
export type WorkflowStep = "validate" | "provision" | "invoice" | "notify";
export type StepResult = { reference?: string; detail?: string };
export type WorkflowRecord = {
  orderId: string;
  correlationId: string;
  status: WorkflowStatus;
  completed: Partial<Record<WorkflowStep, StepResult>>;
  /** Persist before each external side effect so a restart can reconcile the same key. */
  started?: Partial<Record<WorkflowStep, true>>;
  failedStep?: WorkflowStep;
  errorCategory?: string;
  diagnosticRef?: string;
  retryCount: number;
};

export type OrderInput = { id: string; accountId: string; amountMinor: number; currency: string; correlationId: string };

export class InvalidOrderInputError extends Error {
  constructor(readonly field: string) { super(`invalid_order_${field}`); }
}

/** Reject malformed canonical orders before taking a lock or calling an adapter. */
export function validateOrderInput(order: OrderInput): void {
  if (!order || typeof order !== "object") throw new InvalidOrderInputError("object");
  for (const field of ["id", "accountId", "correlationId"] as const) {
    const value = order[field];
    if (typeof value !== "string" || value.trim().length === 0 || value.length > 200) {
      throw new InvalidOrderInputError(field);
    }
  }
  if (!Number.isSafeInteger(order.amountMinor) || order.amountMinor <= 0) {
    throw new InvalidOrderInputError("amountMinor");
  }
  if (typeof order.currency !== "string" || !/^[A-Z]{3}$/.test(order.currency)) {
    throw new InvalidOrderInputError("currency");
  }
}

/** Implement with transactional persistence; completed step results must survive worker restarts. */
export interface WorkflowStore {
  /** Serialize work for one order with a durable lease/advisory lock; never hold a DB tx over network calls. */
  withOrderLease<T>(orderId: string, work: () => Promise<T>): Promise<T>;
  getOrCreate(order: OrderInput): Promise<WorkflowRecord>;
  /** Persist state and any new audit transitions atomically before the next effect. */
  save(record: WorkflowRecord): Promise<void>;
}

export interface OrderToCashAdapters {
  validate(order: OrderInput, operationKey: string): Promise<StepResult>;
  provision(order: OrderInput, operationKey: string): Promise<StepResult>;
  /** Reconcile a provision request whose effect may have completed before its result was saved. */
  findProvision(operationKey: string): Promise<{ outcome: "found"; result: StepResult } | { outcome: "absent" } | { outcome: "unknown" }>;
  /** Reconcile before retrying an ambiguous prior request. `unknown` means stop for an operator. */
  findInvoice(operationKey: string): Promise<{ outcome: "found"; result: StepResult } | { outcome: "absent" } | { outcome: "unknown" }>;
  invoice(order: OrderInput, operationKey: string): Promise<StepResult>;
  notify(order: OrderInput, operationKey: string): Promise<StepResult>;
}

export class AmbiguousOutcomeError extends Error {
  constructor(readonly category: string, readonly diagnosticRef: string) { super("External outcome is ambiguous"); }
}

export function stableOperationKey(orderId: string, step: WorkflowStep): string {
  const digest = createHash("sha256").update(`orderbridge:${orderId}:${step}:v1`).digest("hex").slice(0, 32);
  return `orderbridge-${step}-${digest}`;
}

function transition(record: WorkflowRecord, status: WorkflowStatus): WorkflowRecord {
  return { ...record, status, failedStep: undefined, errorCategory: undefined, diagnosticRef: undefined };
}

/** Replays only unfinished steps. Each successful step is saved before the next side effect starts. */
export class OrderToCashWorkflow {
  constructor(private readonly store: WorkflowStore, private readonly adapters: OrderToCashAdapters) {}

  async run(order: OrderInput, options: { retry?: boolean } = {}): Promise<WorkflowRecord> {
    validateOrderInput(order);
    return this.store.withOrderLease(order.id, () => this.runWithLease(order, options));
  }

  private async runWithLease(order: OrderInput, options: { retry?: boolean }): Promise<WorkflowRecord> {
    let record = await this.store.getOrCreate(order);
    if (record.orderId !== order.id) throw new Error("Workflow store returned a mismatched order");
    if (record.status === "COMPLETED") return record;
    if (record.status === "NEEDS_ATTENTION" && !options.retry) return record;
    if (record.status === "NEEDS_ATTENTION") {
      if (!record.failedStep) throw new Error("Cannot retry a workflow without a failed step");
      record = { ...record, retryCount: record.retryCount + 1 };
      await this.store.save(record);
    }

    const markStarted = async (step: WorkflowStep) => {
      record = { ...record, started: { ...record.started, [step]: true } };
      await this.store.save(record);
    };

    const persist = async (status: WorkflowStatus, step: WorkflowStep, result: StepResult) => {
      const started = { ...record.started };
      delete started[step];
      record = transition({ ...record, started, completed: { ...record.completed, [step]: result } }, status);
      await this.store.save(record);
    };

    try {
      if (!record.completed.validate) {
        const key = stableOperationKey(order.id, "validate");
        if (record.started?.validate) {
          // Validation is side-effect free; safely repeat it after a crash.
          await persist("VALIDATED", "validate", await this.adapters.validate(order, key));
        } else {
          await markStarted("validate");
          await persist("VALIDATED", "validate", await this.adapters.validate(order, key));
        }
      }
      if (!record.completed.provision) {
        const key = stableOperationKey(order.id, "provision");
        if (record.started?.provision) {
          const prior = await this.adapters.findProvision(key);
          if (prior.outcome === "unknown") throw new AmbiguousOutcomeError("provision_outcome_unknown", key);
          const result = prior.outcome === "found" ? prior.result : await this.adapters.provision(order, key);
          await persist("PROVISIONED", "provision", result);
        } else {
          await markStarted("provision");
          await persist("PROVISIONED", "provision", await this.adapters.provision(order, key));
        }
      }
      if (!record.completed.invoice) {
        const key = stableOperationKey(order.id, "invoice");
        // Even on first orchestration, check the provider's stable key before creating an
        // invoice: a prior worker may have committed an external effect before local state.
        const prior = await this.adapters.findInvoice(key);
        if (prior.outcome === "unknown") throw new AmbiguousOutcomeError("invoice_outcome_unknown", key);
        let result: StepResult;
        if (prior.outcome === "found") {
          result = prior.result;
        } else {
          if (!record.started?.invoice) {
          await markStarted("invoice");
          }
          result = await this.adapters.invoice(order, key);
        }
        await persist("INVOICED", "invoice", result);
      }
      if (!record.completed.notify) {
        const key = stableOperationKey(order.id, "notify");
        if (!record.started?.notify) await markStarted("notify");
        await persist("INVOICED", "notify", await this.adapters.notify(order, key));
      }
      record = transition(record, "COMPLETED");
      await this.store.save(record);
      return record;
    } catch (error) {
      const step: WorkflowStep = record.started?.notify ? "notify" : record.started?.invoice || record.completed.provision ? "invoice" : record.started?.provision || record.completed.validate ? "provision" : "validate";
      const ambiguous = error instanceof AmbiguousOutcomeError;
      record = { ...record, status: "NEEDS_ATTENTION", failedStep: step,
        errorCategory: ambiguous ? error.category : "dependency_error",
        diagnosticRef: ambiguous ? error.diagnosticRef : undefined };
      await this.store.save(record);
      return record;
    }
  }
}
