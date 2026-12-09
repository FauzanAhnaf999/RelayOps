import type { OrderInput, OrderToCashAdapters, StepResult } from "../workflow/order-to-cash.js";
import {
  MockAccountingAdapter,
  MockProvisioningAdapter,
  type InvoiceRequest,
  type ProvisionRequest,
} from "./mock-adapters.js";

/** Adapts the local synthetic providers to OrderBridge's workflow contract. */
export class OrderBridgeMockAdapters implements OrderToCashAdapters {
  constructor(
    readonly provisioning = new MockProvisioningAdapter(),
    readonly accounting = new MockAccountingAdapter(),
  ) {}

  async validate(order: OrderInput): Promise<StepResult> {
    if (!order.id.trim() || !order.accountId.trim() || !order.correlationId.trim()) {
      throw new Error("Order identifiers and correlationId are required");
    }
    if (!Number.isSafeInteger(order.amountMinor) || order.amountMinor <= 0) {
      throw new Error("amountMinor must be a positive safe integer");
    }
    if (!/^[A-Z]{3}$/.test(order.currency)) throw new Error("currency must be an uppercase ISO-style code");
    return { reference: order.id, detail: "synthetic order validated" };
  }

  async provision(order: OrderInput, operationKey: string): Promise<StepResult> {
    const request: ProvisionRequest = {
      operationKey,
      orderId: order.id,
      accountId: order.accountId,
      correlationId: order.correlationId,
    };
    const result = await this.provisioning.provision(request);
    return { reference: result.entitlementRef, detail: result.created ? "entitlement created in mock" : "existing mock entitlement reused" };
  }

  async findProvision(operationKey: string): Promise<{ outcome: "found"; result: StepResult } | { outcome: "absent" } | { outcome: "unknown" }> {
    if (this.provisioning.lookupIsUnknown(operationKey)) return { outcome: "unknown" };
    const result = await this.provisioning.findByOperationKey(operationKey);
    return result
      ? { outcome: "found", result: { reference: result.entitlementRef, detail: "reconciled by stable operation key" } }
      : { outcome: "absent" };
  }

  async findInvoice(operationKey: string): Promise<{ outcome: "found"; result: StepResult } | { outcome: "absent" } | { outcome: "unknown" }> {
    if (this.accounting.lookupIsUnknown(operationKey)) return { outcome: "unknown" };
    const result = await this.accounting.findInvoiceByOperationKey(operationKey);
    return result
      ? { outcome: "found", result: { reference: result.invoiceRef, detail: "reconciled by stable operation key" } }
      : { outcome: "absent" };
  }

  async invoice(order: OrderInput, operationKey: string): Promise<StepResult> {
    const request: InvoiceRequest = {
      operationKey,
      orderId: order.id,
      accountId: order.accountId,
      amountMinor: order.amountMinor,
      currency: order.currency,
      correlationId: order.correlationId,
    };
    const result = await this.accounting.createInvoice(request);
    return { reference: result.invoiceRef, detail: result.created ? "invoice created in mock" : "existing mock invoice reused" };
  }

  async notify(order: OrderInput, operationKey: string): Promise<StepResult> {
    return { reference: `notification:${operationKey}`, detail: `synthetic completion notice for ${order.id}` };
  }
}

export type { OrderToCashAdapters };
