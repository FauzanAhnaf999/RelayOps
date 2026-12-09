export type ProvisionRequest = {
  operationKey: string;
  orderId: string;
  accountId: string;
  correlationId: string;
};

export type ProvisionResult = {
  entitlementRef: string;
  operationKey: string;
  created: boolean;
};

export type InvoiceRequest = {
  operationKey: string;
  orderId: string;
  accountId: string;
  amountMinor: number;
  currency: string;
  correlationId: string;
};

export type InvoiceResult = {
  invoiceRef: string;
  operationKey: string;
  amountMinor: number;
  currency: string;
  created: boolean;
};

export type InjectedFailure = "before-effect" | "after-effect";

export class AdapterFailure extends Error {
  constructor(
    message: string,
    readonly outcome: "known-failure" | "unknown-outcome",
  ) {
    super(message);
    this.name = "AdapterFailure";
  }
}

export class IdempotencyConflict extends Error {
  constructor(readonly operationKey: string) {
    super(`Operation key ${operationKey} was reused with different input`);
    this.name = "IdempotencyConflict";
  }
}

type Entry<T> = { fingerprint: string; result: T };

function stableFingerprint(value: unknown): string {
  // Inputs are flat records of primitive values; sort keys to make key order irrelevant.
  const record = value as Record<string, unknown>;
  return JSON.stringify(Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]])));
}

function validateOperationKey(key: string): void {
  if (!key.trim() || key.length > 200) throw new Error("operationKey must contain 1–200 characters");
}

/** In-memory mock for local demos only. Restarting the process clears its records. */
export class MockProvisioningAdapter {
  private readonly records = new Map<string, Entry<ProvisionResult>>();
  private nextFailure?: InjectedFailure;
  private readonly failuresByKey = new Map<string, InjectedFailure>();
  private readonly unknownLookups = new Set<string>();
  private sequence = 0;

  injectFailure(failure: InjectedFailure, operationKey?: string): void {
    if (operationKey) this.failuresByKey.set(operationKey, failure);
    else this.nextFailure = failure;
  }

  injectUnknownLookup(operationKey: string): void {
    validateOperationKey(operationKey);
    this.unknownLookups.add(operationKey);
  }

  resolveLookup(operationKey: string): void {
    this.unknownLookups.delete(operationKey);
  }

  async provision(request: ProvisionRequest): Promise<ProvisionResult> {
    validateOperationKey(request.operationKey);
    const fingerprint = stableFingerprint(request);
    const existing = this.records.get(request.operationKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new IdempotencyConflict(request.operationKey);
      return { ...existing.result, created: false };
    }
    this.failBeforeEffect(request.operationKey);
    const result: ProvisionResult = {
      operationKey: request.operationKey,
      entitlementRef: `ent_demo_${++this.sequence}`,
      created: true,
    };
    this.records.set(request.operationKey, { fingerprint, result });
    this.failAfterEffect(request.operationKey);
    return result;
  }

  async findByOperationKey(operationKey: string): Promise<ProvisionResult | undefined> {
    if (this.unknownLookups.has(operationKey)) return undefined;
    const entry = this.records.get(operationKey);
    return entry ? { ...entry.result, created: false } : undefined;
  }

  lookupIsUnknown(operationKey: string): boolean {
    return this.unknownLookups.has(operationKey);
  }

  private failBeforeEffect(operationKey: string): void {
    if (this.consumeFailure(operationKey) !== "before-effect") return;
    throw new AdapterFailure("Provisioning mock failed before creating entitlement", "known-failure");
  }

  private failAfterEffect(operationKey: string): void {
    if (this.consumeFailure(operationKey) !== "after-effect") return;
    throw new AdapterFailure("Provisioning response was lost after the entitlement was created", "unknown-outcome");
  }

  private consumeFailure(operationKey?: string): InjectedFailure | undefined {
    const scopedKey = operationKey;
    if (scopedKey && this.failuresByKey.has(scopedKey)) {
      const failure = this.failuresByKey.get(scopedKey);
      this.failuresByKey.delete(scopedKey);
      return failure;
    }
    const failure = this.nextFailure;
    this.nextFailure = undefined;
    return failure;
  }
}

/** In-memory accounting mock. Reconcile unknown outcomes by key before another create call. */
export class MockAccountingAdapter {
  private readonly records = new Map<string, Entry<InvoiceResult>>();
  private nextFailure?: InjectedFailure;
  private readonly failuresByKey = new Map<string, InjectedFailure>();
  private readonly unknownLookups = new Set<string>();
  private sequence = 0;

  injectFailure(failure: InjectedFailure, operationKey?: string): void {
    if (operationKey) this.failuresByKey.set(operationKey, failure);
    else this.nextFailure = failure;
  }

  injectUnknownLookup(operationKey: string): void {
    validateOperationKey(operationKey);
    this.unknownLookups.add(operationKey);
  }

  resolveLookup(operationKey: string): void {
    this.unknownLookups.delete(operationKey);
  }

  async createInvoice(request: InvoiceRequest): Promise<InvoiceResult> {
    validateOperationKey(request.operationKey);
    if (!Number.isSafeInteger(request.amountMinor) || request.amountMinor <= 0) {
      throw new Error("amountMinor must be a positive safe integer");
    }
    if (!/^[A-Z]{3}$/.test(request.currency)) throw new Error("currency must be an uppercase ISO-style code");
    const fingerprint = stableFingerprint(request);
    const existing = this.records.get(request.operationKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new IdempotencyConflict(request.operationKey);
      return { ...existing.result, created: false };
    }
    this.failBeforeEffect(request.operationKey);
    const result: InvoiceResult = {
      operationKey: request.operationKey,
      invoiceRef: `inv_demo_${++this.sequence}`,
      amountMinor: request.amountMinor,
      currency: request.currency,
      created: true,
    };
    this.records.set(request.operationKey, { fingerprint, result });
    this.failAfterEffect(request.operationKey);
    return result;
  }

  async findInvoiceByOperationKey(operationKey: string): Promise<InvoiceResult | undefined> {
    if (this.unknownLookups.has(operationKey)) return undefined;
    const entry = this.records.get(operationKey);
    return entry ? { ...entry.result, created: false } : undefined;
  }

  lookupIsUnknown(operationKey: string): boolean {
    return this.unknownLookups.has(operationKey);
  }

  private failBeforeEffect(operationKey: string): void {
    if (this.consumeFailure(operationKey) !== "before-effect") return;
    throw new AdapterFailure("Accounting mock failed before creating invoice", "known-failure");
  }

  private failAfterEffect(operationKey: string): void {
    if (this.consumeFailure(operationKey) !== "after-effect") return;
    throw new AdapterFailure("Accounting response was lost after the invoice was created", "unknown-outcome");
  }

  private consumeFailure(operationKey?: string): InjectedFailure | undefined {
    const scopedKey = operationKey;
    if (scopedKey && this.failuresByKey.has(scopedKey)) {
      const failure = this.failuresByKey.get(scopedKey);
      this.failuresByKey.delete(scopedKey);
      return failure;
    }
    const failure = this.nextFailure;
    this.nextFailure = undefined;
    return failure;
  }
}
