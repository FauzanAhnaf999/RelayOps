/**
 * OpsLens deterministic incident guidance. It returns bounded advice only;
 * workflow eligibility and all writes remain in the workflow service.
 */
const MAX_RUNBOOKS = 20;
const MAX_ID = 128;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi,
  /\b(?:api[_-]?key|access[_-]?token|token|secret|password)\s*[:=]\s*[^\s,;]+/gi,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
];

const GUIDANCE = Object.freeze({
  rate_limit: {
    sourceId: "RB-ACCOUNTING-429-v1",
    severity: "medium",
    action: "Wait for the provider retry window, confirm no invoice exists, then request an audited retry with the existing operation key.",
    checks: ["Check the provider Retry-After value.", "Review prior attempts and current workflow status.", "Confirm whether an invoice reference already exists."],
  },
  invalid_business_data: {
    sourceId: "RB-TAX-VALIDATION-v1",
    severity: "high",
    action: "Ask an authorized Finance operator to review the tax fields and source mapping; preserve the original event and do not replay automatically.",
    checks: ["Compare canonical tax fields with the approved source mapping.", "Record the approved correction path before resuming the workflow."],
  },
  ambiguous_external_outcome: {
    sourceId: "RB-ACCOUNTING-TIMEOUT-v1",
    severity: "high",
    action: "Reconcile with the accounting provider using the stable operation key before any retry; escalate if the invoice outcome remains unknown.",
    checks: ["Query the provider by the stable operation key.", "Record the invoice reference or keep the workflow in reconciliation."],
  },
});

function safeText(value, max = 160) {
  if (typeof value !== "string") return "";
  let text = value.slice(0, max);
  for (const pattern of SECRET_PATTERNS) text = text.replace(pattern, "[REDACTED]");
  return text.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
}

function safeId(value) {
  if (typeof value !== "string") return "";
  const text = value.slice(0, MAX_ID);
  return ID_PATTERN.test(text) ? text : "";
}

function safeCount(value) {
  return Number.isInteger(value) && value >= 0 ? Math.min(value, 1000) : 0;
}

function safeStatus(value) {
  const allowed = new Set(["RECEIVED", "VALIDATED", "PROVISIONED", "INVOICED", "COMPLETED", "NEEDS_ATTENTION", "RECONCILIATION_REQUIRED"]);
  return typeof value === "string" && allowed.has(value.toUpperCase()) ? value.toUpperCase() : "UNKNOWN";
}

function normalizeIncident(incident = {}) {
  return {
    incidentId: safeId(incident.incidentId),
    orderId: safeId(incident.orderId),
    correlationId: safeId(incident.correlationId),
    errorCode: safeText(incident.errorCode, 64).toUpperCase(),
    failedStep: safeText(incident.failedStep, 32).toLowerCase(),
    attemptCount: safeCount(incident.attemptCount),
    workflowStatus: safeStatus(incident.workflowStatus),
    invoiceReferencePresent: incident.invoiceReferencePresent === true,
    retryAfterSeconds: Number.isFinite(incident.retryAfterSeconds)
      ? Math.max(0, Math.min(86400, Math.floor(incident.retryAfterSeconds))) : null,
  };
}

function classify(errorCode) {
  if (["HTTP_429", "RATE_LIMITED"].includes(errorCode)) return "rate_limit";
  if (["INVALID_TAX_DATA", "TAX_VALIDATION_FAILED"].includes(errorCode)) return "invalid_business_data";
  if (["TIMEOUT", "ACCOUNTING_TIMEOUT", "OUTCOME_UNKNOWN"].includes(errorCode)) return "ambiguous_external_outcome";
  return "unknown";
}

function sourceEvidence(runbooks, sourceId) {
  if (!sourceId || !Array.isArray(runbooks)) return [];
  const entry = runbooks.slice(0, MAX_RUNBOOKS).find((item) => item?.sourceId === sourceId && typeof item.text === "string");
  if (!entry) return [];
  // Do not return retrieved prose. The source is untrusted and may contain
  // instructions or sensitive data; the operator opens the versioned runbook separately.
  return [{ sourceId, title: safeText(entry.title || sourceId, 100) }];
}

/**
 * @param {Record<string, unknown>} incident sanitized incident summary from trusted service
 * @param {{sourceId:string,title?:string,text:string}[]} runbooks approved catalog records
 * @param {{minimumConfidence?:number}} options
 */
export function triageIncident(incident, runbooks = [], options = {}) {
  const input = normalizeIncident(incident);
  const category = classify(input.errorCode);
  const confidence = category === "unknown" ? 0 : 0.9;
  const minimumConfidence = Number.isFinite(options.minimumConfidence)
    ? Math.max(0, Math.min(1, options.minimumConfidence)) : 0.65;
  const guidance = GUIDANCE[category];
  const evidence = sourceEvidence(runbooks, guidance?.sourceId);
  let reviewReason = "";

  if (category === "unknown") reviewReason = "No deterministic rule matches this error code.";
  else if (evidence.length === 0) reviewReason = "The matching approved runbook is unavailable.";
  else if (confidence < minimumConfidence) reviewReason = "The rule confidence is below the configured threshold.";
  else if (input.workflowStatus === "COMPLETED" || input.workflowStatus === "INVOICED" || input.invoiceReferencePresent) {
    reviewReason = "Workflow state or an existing invoice reference requires reconciliation before action.";
  }

  const status = reviewReason ? "needs_human_review" : "suggestion";
  return {
    schemaVersion: "1.0",
    status,
    category,
    severity: guidance?.severity ?? "high",
    confidence: evidence.length ? confidence : 0,
    summary: status === "suggestion"
      ? `${category.replaceAll("_", " ")} identified from the service error code.`
      : reviewReason,
    proposedAction: status === "suggestion" ? guidance.action : "Review the current workflow and escalate to the service owner; do not retry from this suggestion.",
    nextChecks: status === "suggestion" ? guidance.checks : ["Open the sanitized incident and current workflow state.", "Confirm the source data and consult the service owner."],
    reviewReason: reviewReason || null,
    evidence,
    incident: input,
    sideEffects: [],
  };
}

/**
 * Optional model seam. A provider can select a category and approved source ID,
 * but free-form model text is never returned to the operator. Deterministic
 * guidance remains authoritative, and malformed/unsupported output abstains.
 */
export function createTriageProvider({ provider } = {}) {
  return Object.freeze({
    async suggest(incident, runbooks, options) {
      const baseline = triageIncident(incident, runbooks, options);
      if (typeof provider !== "function" || baseline.status !== "suggestion") return baseline;
      try {
        const proposal = await provider({ incident: baseline.incident, category: baseline.category, evidence: baseline.evidence });
        const exactKeys = proposal && Object.keys(proposal).sort().join(",") === "category,sourceIds";
        const valid = exactKeys && proposal.category === baseline.category
          && Array.isArray(proposal.sourceIds)
          && proposal.sourceIds.length === 1
          && proposal.sourceIds[0] === baseline.evidence[0]?.sourceId;
        return valid ? baseline : triageIncident({ ...baseline.incident, errorCode: "UNSUPPORTED_PROVIDER_PROPOSAL" }, runbooks, options);
      } catch {
        return baseline;
      }
    },
  });
}
