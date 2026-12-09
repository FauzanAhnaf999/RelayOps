# OpsLens incident guidance

This module helps a Finance Operations analyst or integration engineer investigate a failed invoice sync. It classifies known service error codes, finds the matching approved runbook ID, and gives the operator a short set of checks before they ask the workflow service for an eligible retry. It has no LLM dependency and cannot execute retries or mutate workflow state.

```js
import { readFile } from "node:fs/promises";
import { triageIncident } from "./triage.mjs";
const runbooks = JSON.parse(await readFile(new URL("./runbooks.json", import.meta.url)));
const suggestion = triageIncident({
  incidentId: "inc_demo_1",
  orderId: "ord_demo_1",
  errorCode: "ACCOUNTING_TIMEOUT",
  failedStep: "invoice",
  attemptCount: 3,
  correlationId: "corr_demo_1",
  workflowStatus: "NEEDS_ATTENTION",
  invoiceReferencePresent: false
}, runbooks);
console.log(suggestion);
```

The result has a versioned, bounded shape: `status`, `category`, `severity`, `confidence`, `summary`, `proposedAction`, `nextChecks`, `reviewReason`, `evidence`, a normalized incident summary, and `sideEffects`. A completed/invoiced workflow or an existing invoice reference forces human review. Unknown errors, missing runbooks, or low confidence also abstain.

The incident diagnostic is deliberately excluded from the output. Runbook prose is also never copied into the suggestion: only a versioned source ID and title are returned, so untrusted instructions inside a log or document cannot become operator guidance. Inputs are bounded and common bearer tokens, credential-like key/value pairs, and email addresses are scrubbed. Redaction is defense in depth and does not replace data minimization at ingestion.

The output's `sideEffects` is always empty. Human review and authorization must occur in the workflow service or operator console; this module never authorizes an action. Confidence is a deterministic rule-match indicator, not measured model accuracy.

`createTriageProvider` is an optional seam for a later model experiment. The provider may only return the already selected category and its one approved source ID; free-form model text is discarded, and malformed or conflicting output abstains. Keep the deterministic result as the operator-facing baseline until a reviewed incident set shows that a model improves runbook selection without weakening safety.
