# OrderBridge synthetic provider adapters

Sales Operations and Finance Operations can use these adapters in the local OrderBridge demo to see how an accepted deal becomes an entitlement and invoice, and how the workflow handles provider failures. They are deterministic provider simulators, not real SaaS clients. Their state is in memory and is lost when the process restarts.

`OrderBridgeMockAdapters` implements the workflow adapter contract and maps canonical orders to `MockProvisioningAdapter` and `MockAccountingAdapter`. Its `findProvision` and `findInvoice` methods reconcile effects by stable operation key. A found result is safe to persist; an absent result may be created; an unknown result pauses the workflow for an operator.

Failure injection can target one operation key to avoid changing the outcome of unrelated concurrent demo work:

```ts
const adapters = new OrderBridgeMockAdapters();
const invoiceKey = stableOperationKey("ord_demo_001", "invoice");
adapters.accounting.injectFailure("after-effect", invoiceKey);
```

The next request with that key applies the synthetic invoice then throws an `unknown-outcome` error. On recovery, lookup by that same key returns the existing invoice. `injectUnknownLookup(key)` simulates a provider that cannot currently establish its result; call `resolveLookup(key)` after an operator resolves the uncertainty. Both mocks also accept an untargeted one-shot failure for simple single-threaded demos.

Do not interpret the mock's lookup guarantees as a guarantee from a real provider. A real adapter must document retention, key scope, lookup consistency, rate limits and ambiguous timeout handling before automatic retry is enabled.
