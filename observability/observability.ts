import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export interface ObservationContext {
  correlationId: string;
  traceId?: string;
  spanId?: string;
}

const contextStorage = new AsyncLocalStorage<ObservationContext>();
const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const TRACE_ID = /^[a-f0-9]{32}$/i;

/** Use a caller ID only after validating it; otherwise create a fresh opaque ID. */
export function makeObservationContext(input: {
  correlationId?: unknown;
  traceId?: unknown;
  spanId?: unknown;
} = {}): ObservationContext {
  const correlationId = typeof input.correlationId === "string" && SAFE_ID.test(input.correlationId)
    ? input.correlationId
    : randomUUID();
  const traceId = typeof input.traceId === "string" && TRACE_ID.test(input.traceId) && !/^0+$/.test(input.traceId)
    ? input.traceId
    : undefined;
  const spanId = typeof input.spanId === "string" && /^[a-f0-9]{16}$/i.test(input.spanId) && !/^0+$/.test(input.spanId)
    ? input.spanId
    : undefined;
  return { correlationId, ...(traceId ? { traceId } : {}), ...(spanId ? { spanId } : {}) };
}

export function withObservationContext<T>(context: ObservationContext, work: () => T): T {
  return contextStorage.run(context, work);
}

export function currentObservationContext(): ObservationContext | undefined {
  return contextStorage.getStore();
}

export type LogLevel = "info" | "warn" | "error";
export interface LogRecord {
  level: LogLevel;
  event: string;
  service: string;
  operation?: string;
  outcome?: "success" | "failure" | "unknown";
  durationMs?: number;
  errorCode?: string;
  [key: string]: unknown;
}

const SAFE_VALUE = /^[A-Za-z0-9_.:/ -]{1,100}$/;
const SECRET_KEY = /secret|password|authorization|cookie|token|payload|email|customer|account_name/i;

/** Allowlisted structured logging: arbitrary fields and payloads are intentionally dropped. */
export function writeLog(record: LogRecord, sink: (line: string) => void = (line) => process.stdout.write(`${line}\n`)): void {
  const context = currentObservationContext();
  const clean: Record<string, string | number> = {
    timestamp: new Date().toISOString(),
    level: record.level,
    event: safeText(record.event, "unknown"),
    service: safeText(record.service, "aegisrev-demo"),
  };
  if (context?.correlationId) clean.correlation_id = context.correlationId;
  if (context?.traceId) clean.trace_id = context.traceId;
  if (context?.spanId) clean.span_id = context.spanId;
  if (record.operation) clean.operation = safeText(record.operation, "unknown");
  if (record.outcome) clean.outcome = record.outcome;
  if (Number.isFinite(record.durationMs)) clean.duration_ms = Math.max(0, Math.round(record.durationMs!));
  if (record.errorCode) clean.error_code = safeText(record.errorCode, "unspecified");
  // Defense in depth if callers spread untrusted objects into a record.
  for (const key of Object.keys(record)) if (SECRET_KEY.test(key)) delete clean[key];
  sink(JSON.stringify(clean));
}

function safeText(value: string, fallback: string): string {
  return SAFE_VALUE.test(value) ? value : fallback;
}

type MetricName = "http_requests_total" | "workflow_steps_total" | "workflow_step_duration_ms" | "integration_retries_total";
const allowedMetrics = new Set<MetricName>([
  "http_requests_total", "workflow_steps_total", "workflow_step_duration_ms", "integration_retries_total",
]);
const allowedLabelValues = new Set(["accepted", "duplicate", "rejected", "success", "failure", "unknown", "provisioning", "accounting"]);
const allowedLabelKeys = new Set(["step", "outcome"]);

/** Small process-local counters/histograms for the mock demo; bounded label values prevent cardinality leaks. */
export class DemoMetrics {
  private readonly counters = new Map<string, number>();
  private readonly durations = new Map<string, number[]>();

  increment(name: MetricName, labels: Record<string, string> = {}, by = 1): void {
    if (!allowedMetrics.has(name) || !Number.isFinite(by) || by <= 0) return;
    const key = this.key(name, labels);
    this.counters.set(key, (this.counters.get(key) ?? 0) + Math.floor(by));
  }

  observeDuration(name: "workflow_step_duration_ms", valueMs: number, labels: Record<string, string> = {}): void {
    if (!Number.isFinite(valueMs) || valueMs < 0) return;
    const key = this.key(name, labels);
    const samples = this.durations.get(key) ?? [];
    if (samples.length < 1000) samples.push(Math.round(valueMs));
    this.durations.set(key, samples);
  }

  snapshot(): { counters: Record<string, number>; durations: Record<string, { count: number; averageMs: number; maxMs: number }> } {
    const counters = Object.fromEntries(this.counters);
    const durations = Object.fromEntries([...this.durations].map(([key, samples]) => [key, {
      count: samples.length,
      averageMs: samples.length ? Math.round(samples.reduce((a, b) => a + b, 0) / samples.length) : 0,
      maxMs: samples.length ? Math.max(...samples) : 0,
    }]));
    return { counters, durations };
  }

  private key(name: string, labels: Record<string, string>): string {
    const safeLabels = Object.entries(labels)
      .filter(([key, value]) => allowedLabelKeys.has(key) && allowedLabelValues.has(value))
      .sort(([a], [b]) => a.localeCompare(b));
    return `${name}${safeLabels.map(([key, value]) => `|${key}=${value}`).join("")}`;
  }
}

export async function withSpan<T>(
  name: string,
  work: () => Promise<T>,
  options: { service?: string; metrics?: DemoMetrics; labels?: Record<string, string>; sink?: (line: string) => void } = {},
): Promise<T> {
  const started = performance.now();
  try {
    const result = await work();
    const durationMs = performance.now() - started;
    options.metrics?.increment("workflow_steps_total", { ...options.labels, outcome: "success" });
    options.metrics?.observeDuration("workflow_step_duration_ms", durationMs, options.labels);
    writeLog({ level: "info", event: "span.completed", service: options.service ?? "aegisrev-demo", operation: name, outcome: "success", durationMs }, options.sink);
    return result;
  } catch (error) {
    const durationMs = performance.now() - started;
    options.metrics?.increment("workflow_steps_total", { ...options.labels, outcome: "failure" });
    options.metrics?.observeDuration("workflow_step_duration_ms", durationMs, options.labels);
    const errorCode = error instanceof Error && /^[A-Z0-9_]{1,48}$/.test(error.name) ? error.name : "OPERATION_FAILED";
    writeLog({ level: "error", event: "span.failed", service: options.service ?? "aegisrev-demo", operation: name, outcome: "failure", durationMs, errorCode }, options.sink);
    throw error;
  }
}

export interface DemoObservationRecord {
  timestamp: string;
  level: LogLevel;
  event: string;
  service: string;
  correlation_id?: string;
  trace_id?: string;
  span_id?: string;
  operation?: string;
  outcome?: "success" | "failure" | "unknown";
  duration_ms?: number;
  error_code?: string;
}

/**
 * In-process observation registry for the local operator demo. It stores only
 * allowlisted structured records and evicts oldest records at a fixed bound.
 */
export class DemoObservability {
  readonly metrics = new DemoMetrics();
  private readonly records: DemoObservationRecord[] = [];

  constructor(private readonly maxRecords = 2000) {
    if (!Number.isInteger(maxRecords) || maxRecords < 1 || maxRecords > 10000) {
      throw new Error("maxRecords must be between 1 and 10000");
    }
  }

  log(record: LogRecord): void {
    writeLog(record, (line) => {
      try {
        const clean = JSON.parse(line) as DemoObservationRecord;
        this.records.push(clean);
        if (this.records.length > this.maxRecords) this.records.splice(0, this.records.length - this.maxRecords);
      } catch {
        // A malformed record is discarded; diagnostics must never break business work.
      }
    });
  }

  /**
   * Run one request in a correlation context. Return correlationId with the
   * result so an HTTP adapter can expose it in the `X-Correlation-ID` header.
   */
  async request<T>(input: { correlationId?: unknown; traceId?: unknown; spanId?: unknown; method: string; route: string }, work: () => Promise<T>): Promise<{ correlationId: string; value: T }> {
    const context = makeObservationContext(input);
    return withObservationContext(context, async () => {
      const started = performance.now();
      const method = /^[A-Z]{1,10}$/.test(input.method) ? input.method : "UNKNOWN";
      const route = safeText(input.route, "unknown-route");
      this.log({ level: "info", event: "http.request.started", service: "relayops-demo", operation: `${method} ${route}` });
      try {
        const value = await work();
        this.metrics.increment("http_requests_total", { outcome: "success" });
        this.log({ level: "info", event: "http.request.completed", service: "relayops-demo", operation: `${method} ${route}`, outcome: "success", durationMs: performance.now() - started });
        return { correlationId: context.correlationId, value };
      } catch (error) {
        const errorCode = error instanceof Error && /^[A-Z0-9_]{1,48}$/.test(error.name) ? error.name : "REQUEST_FAILED";
        this.metrics.increment("http_requests_total", { outcome: "failure" });
        this.log({ level: "error", event: "http.request.failed", service: "relayops-demo", operation: `${method} ${route}`, outcome: "failure", durationMs: performance.now() - started, errorCode });
        throw error;
      }
    });
  }

  async span<T>(name: string, work: () => Promise<T>, labels: Record<string, string> = {}): Promise<T> {
    return withSpan(name, work, { service: "relayops-demo", metrics: this.metrics, labels, sink: (line) => {
      try {
        const clean = JSON.parse(line) as DemoObservationRecord;
        this.records.push(clean);
        if (this.records.length > this.maxRecords) this.records.splice(0, this.records.length - this.maxRecords);
      } catch {
        // Observability failures are intentionally isolated from request behavior.
      }
    } });
  }

  findByCorrelationId(correlationId: unknown): DemoObservationRecord[] {
    if (typeof correlationId !== "string" || !SAFE_ID.test(correlationId)) return [];
    return this.records.filter((record) => record.correlation_id === correlationId).map((record) => ({ ...record }));
  }

  snapshot(): { metrics: ReturnType<DemoMetrics["snapshot"]>; retainedRecords: number } {
    return { metrics: this.metrics.snapshot(), retainedRecords: this.records.length };
  }
}
