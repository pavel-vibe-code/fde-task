// Observability — two readers, two sinks (see docs/observability.md).
//
//   1. DEBUG TRACE  — for the FDE debugging at 11pm. One structured JSON span
//      per tool call, emitted as JSON lines to STDERR (stdout is the MCP
//      protocol channel and must stay clean). Duvo-internal; stays in GCP.
//   2. AUDIT LOG    — for the Korral category buyer next morning. Plain-language
//      events of what the agent did on their behalf, sent to Korral's own
//      endpoint (pluggable; endpoint does not exist yet → stdout fallback).
//
// REDACTION: the per-store X-Korral-Store-Key is NEVER logged in either sink —
// only a short fingerprint (sha256 prefix + last-4). See keyFingerprint().
// Customer data (store names, SKUs, quantities, order ids) may go to BOTH the
// debug trace (Duvo/GCP-internal) and the audit log (Korral's own endpoint) —
// both destinations are inside the trust boundary that already holds this data.
// Secrets (store keys) go to NEITHER.

import { createHash, randomUUID } from "node:crypto";

// ---------------------------------------------------------------------------
// Key fingerprint — the only representation of a store key allowed in any log.
// ---------------------------------------------------------------------------

// Returns a short, non-reversible fingerprint of a per-store key, safe to log.
// Shape: "sha256:ab12cd34/last4" — a hash prefix to correlate across spans plus
// the last 4 chars to eyeball-match against a rotation event. Never the key.
export function keyFingerprint(key: string | undefined | null): string {
  if (!key) return "none";
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 8);
  const last4 = key.length >= 4 ? key.slice(-4) : "****";
  return `sha256:${hash}/${last4}`;
}

// ---------------------------------------------------------------------------
// Redaction of tool arguments before they enter the debug trace.
// ---------------------------------------------------------------------------

// Arg keys whose VALUE is a secret and must never be logged verbatim. We log a
// fingerprint instead. Defensive: the agent surface never carries a key, but if
// one ever leaks into an arg object this still keeps it out of the trace.
const SECRET_ARG_KEYS = new Set(["key", "store_key", "x-korral-store-key", "api_key", "apikey", "authorization", "token"]);

// Produce a log-safe copy of a tool's arguments: secret-valued keys are replaced
// by a fingerprint; everything else (store_id, sku, quantity, reason…) is kept —
// it is business data the buyer is already entitled to see in the audit log.
export function redactArgs(args: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (SECRET_ARG_KEYS.has(k.toLowerCase())) {
      out[k] = typeof v === "string" ? keyFingerprint(v) : "[redacted]";
    } else {
      out[k] = v;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Debug span — one per tool call, JSON line to STDERR.
// ---------------------------------------------------------------------------

export type Outcome = "ok" | "error";

// A single upstream operation inside a tool call (e.g. an /inventory fetch),
// with how many attempts it took (retry/backoff visibility for the FDE).
export interface UpstreamOp {
  op: string; // logical op name, e.g. "inventory" | "pos" | "replenishment"
  attempts: number; // including the successful one
  outcome: Outcome;
  error_code?: string; // when outcome === "error"
}

export interface Span {
  trace_id: string;
  ts: string; // ISO-8601, span end time
  kind: "tool_call";
  tool: string;
  store_id?: string;
  key_fingerprint?: string; // NEVER the key — see keyFingerprint()
  args: Record<string, unknown>; // already redacted
  upstream: UpstreamOp[];
  latency_ms: number;
  outcome: Outcome;
  error_code?: string; // mapped error contract code on failure
}

// Write one span as a JSON line to STDERR. STDERR (not STDOUT) because STDOUT is
// the MCP stdio protocol channel; mixing in log lines would corrupt it.
export function logSpan(span: Span): void {
  process.stderr.write(JSON.stringify(span) + "\n");
}

// A mutable handle the tool/upstream code writes into during a call. The
// withSpan() wrapper fills trace_id/tool/args/latency/outcome automatically;
// handlers add store_id, the key fingerprint, and upstream ops as they go.
export interface SpanContext {
  readonly trace_id: string;
  setStore(storeId: string, key?: string): void;
  // Record an upstream op. Call once per logical upstream operation; pass the
  // attempt count so retries are visible. error_code only on failure.
  addUpstream(op: UpstreamOp): void;
}

// Instrument an async tool handler: builds a span, runs fn, emits the span to
// STDERR on both success and failure, and re-throws so the caller's existing
// error mapping (mapError in index.ts) is unchanged.
//
//   const result = await withSpan("scan_store", args, async (span) => {
//     span.setStore(store_id);                 // optional: key fingerprint too
//     return storelink.scanStore(store_id, category, span); // pass span down
//   });
//
// `classifyError` maps a thrown error to the error-contract code recorded in the
// span (so the trace shows store_not_provisioned / upstream_unavailable / …).
export async function withSpan<T>(
  tool: string,
  args: Readonly<Record<string, unknown>>,
  fn: (span: SpanContext) => Promise<T>,
  classifyError: (err: unknown) => string = defaultClassify,
): Promise<T> {
  const trace_id = randomUUID();
  const started = Date.now();
  const upstream: UpstreamOp[] = [];
  let storeId: string | undefined;
  let keyFp: string | undefined;

  const ctx: SpanContext = {
    trace_id,
    setStore(id, key) {
      storeId = id;
      if (key !== undefined) keyFp = keyFingerprint(key);
    },
    addUpstream(op) {
      upstream.push(op);
    },
  };

  const base = {
    trace_id,
    kind: "tool_call" as const,
    tool,
    args: redactArgs(args),
  };

  try {
    const result = await fn(ctx);
    logSpan({
      ...base,
      ts: new Date().toISOString(),
      store_id: storeId,
      key_fingerprint: keyFp,
      upstream,
      latency_ms: Date.now() - started,
      outcome: "ok",
    });
    return result;
  } catch (err) {
    logSpan({
      ...base,
      ts: new Date().toISOString(),
      store_id: storeId,
      key_fingerprint: keyFp,
      upstream,
      latency_ms: Date.now() - started,
      outcome: "error",
      error_code: classifyError(err),
    });
    throw err;
  }
}

// Fallback error classifier: pulls a leading "code:" prefix off the message
// (matches the storelink.ts error style, e.g. "store_not_provisioned: ST-99"),
// else "internal_error". index.ts can pass its own mapper for exact codes.
function defaultClassify(err: unknown): string {
  if (err instanceof Error) {
    const m = /^([a-z_]+):/.exec(err.message);
    if (m) return m[1];
    return "internal_error";
  }
  return "internal_error";
}

// ---------------------------------------------------------------------------
// Audit log — plain-language events for the Korral buyer.
// ---------------------------------------------------------------------------

export type AuditEventType =
  | "store_scanned"
  | "stock_checked"
  | "order_raised"
  | "order_checked"
  | "coverage_gap"
  | "failure";

// One audit event. `summary` is the human line the buyer reads; the structured
// fields let Korral's system render/group without parsing prose. No secrets.
export interface AuditEvent {
  ts: string; // ISO-8601
  trace_id?: string; // correlates to the debug span, for FDE cross-reference
  type: AuditEventType;
  store_id?: string;
  store_name?: string;
  summary: string; // e.g. "Scanned Porto Baixa (dairy): 2 of 3 SKUs at risk"
  // Optional structured payload (sku, quantity, order_id, counts…). Business
  // data the buyer owns — never a key.
  details?: Record<string, unknown>;
}

export interface AuditSink {
  emit(event: AuditEvent): Promise<void>;
}

// ---------------------------------------------------------------------------
// Event builders — so handlers emit consistent, readable events.
// ---------------------------------------------------------------------------

const nowIso = () => new Date().toISOString();

export const auditEvents = {
  storeScanned(a: {
    store_id: string;
    store_name: string;
    category?: string | null;
    at_risk: number;
    assessed: number;
    not_assessed: number;
    trace_id?: string;
  }): AuditEvent {
    const scope = a.category ? `${a.store_name} (${a.category})` : a.store_name;
    const total = a.at_risk + (a.assessed - a.at_risk);
    let summary = `Scanned ${scope}: ${a.at_risk} of ${total} SKUs at risk`;
    if (a.not_assessed > 0) summary += ` (${a.not_assessed} could not be assessed)`;
    return {
      ts: nowIso(),
      trace_id: a.trace_id,
      type: "store_scanned",
      store_id: a.store_id,
      store_name: a.store_name,
      summary,
      details: { category: a.category ?? null, at_risk: a.at_risk, assessed: a.assessed, not_assessed: a.not_assessed },
    };
  },

  stockChecked(a: {
    store_id: string;
    store_name: string;
    sku: string;
    sku_name: string;
    action: string;
    suggested_quantity: number | null;
    trace_id?: string;
  }): AuditEvent {
    const verdict =
      a.action === "reorder"
        ? `at risk — suggested reorder ${a.suggested_quantity ?? "?"}`
        : a.action === "hold"
          ? "healthy — no reorder needed"
          : "could not be assessed (insufficient data)";
    return {
      ts: nowIso(),
      trace_id: a.trace_id,
      type: "stock_checked",
      store_id: a.store_id,
      store_name: a.store_name,
      summary: `Checked ${a.sku_name} at ${a.store_name}: ${verdict}`,
      details: { sku: a.sku, action: a.action, suggested_quantity: a.suggested_quantity },
    };
  },

  orderRaised(a: {
    store_id: string;
    store_name: string;
    order_id: string;
    sku: string;
    sku_name: string;
    quantity: number;
    operator_confirmed?: boolean;
    trace_id?: string;
  }): AuditEvent {
    const confirm = a.operator_confirmed === false ? "" : " (operator-confirmed)";
    return {
      ts: nowIso(),
      trace_id: a.trace_id,
      type: "order_raised",
      store_id: a.store_id,
      store_name: a.store_name,
      summary: `Raised order ${a.order_id} — ${a.quantity} × ${a.sku_name}${confirm}`,
      details: { order_id: a.order_id, sku: a.sku, quantity: a.quantity, operator_confirmed: a.operator_confirmed ?? true },
    };
  },

  orderChecked(a: {
    store_id: string;
    store_name?: string;
    order_id: string;
    status: string;
    expected_delivery?: string;
    trace_id?: string;
  }): AuditEvent {
    const eta = a.expected_delivery ? `, ETA ${a.expected_delivery}` : "";
    return {
      ts: nowIso(),
      trace_id: a.trace_id,
      type: "order_checked",
      store_id: a.store_id,
      store_name: a.store_name,
      summary: `Checked order ${a.order_id}: ${a.status}${eta}`,
      details: { order_id: a.order_id, status: a.status, expected_delivery: a.expected_delivery ?? null },
    };
  },

  coverageGap(a: {
    store_id: string;
    store_name: string;
    not_assessed: ReadonlyArray<{ sku: string; reason: string }>;
    assessed: number;
    trace_id?: string;
  }): AuditEvent {
    return {
      ts: nowIso(),
      trace_id: a.trace_id,
      type: "coverage_gap",
      store_id: a.store_id,
      store_name: a.store_name,
      summary: `Couldn't check ${a.not_assessed.length} SKU(s) at ${a.store_name}; reviewed the other ${a.assessed}`,
      details: { not_assessed: a.not_assessed.map((n) => n.sku), assessed: a.assessed },
    };
  },

  failure(a: {
    tool: string;
    error_code: string;
    message: string;
    store_id?: string;
    store_name?: string;
    trace_id?: string;
  }): AuditEvent {
    return {
      ts: nowIso(),
      trace_id: a.trace_id,
      type: "failure",
      store_id: a.store_id,
      store_name: a.store_name,
      summary: `Couldn't complete ${a.tool} (${a.error_code}): ${a.message}`,
      details: { tool: a.tool, error_code: a.error_code },
    };
  },
};

// ---------------------------------------------------------------------------
// StdoutAuditSink — fallback when KORRAL_AUDIT_URL is unset.
// ---------------------------------------------------------------------------

// Writes the audit event as a JSON line to STDERR (not STDOUT — STDOUT is the
// MCP protocol channel). Prefixed so it's grep-able and visibly distinct from
// debug spans. Used in dev / before Korral's endpoint exists.
export class StdoutAuditSink implements AuditSink {
  async emit(event: AuditEvent): Promise<void> {
    process.stderr.write("AUDIT " + JSON.stringify(event) + "\n");
  }
}

// ---------------------------------------------------------------------------
// HttpAuditSink — POST to Korral's endpoint (best-effort, never blocks a call).
// ---------------------------------------------------------------------------

export interface HttpAuditSinkOptions {
  url: string;
  authToken?: string; // optional bearer for Korral's endpoint (env KORRAL_AUDIT_TOKEN)
  timeoutMs?: number; // per-request timeout (default 3000)
  maxRetries?: number; // retries on failure (default 2 → 3 attempts total)
  maxBuffer?: number; // cap on in-memory backlog (default 1000); oldest dropped
}

// Best-effort delivery of audit events to Korral's receiving endpoint.
//
// Design intent (per spec): an audit failure must NEVER block or break a tool
// call. So emit() enqueues into a small in-memory buffer and returns
// immediately; a background drainer POSTs with timeout + retry. If Korral's
// endpoint is down, events buffer (bounded) and the failure is logged to the
// debug trace channel (STDERR) — the tool call still succeeds.
//
// This buffer is in-memory only: on container restart, undelivered events are
// lost. That is the deliberate, simple choice for the pilot; docs/observability.md
// names the durable-queue upgrade path. No new deps, global fetch only.
export class HttpAuditSink implements AuditSink {
  private readonly url: string;
  private readonly authToken?: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly maxBuffer: number;
  private readonly queue: AuditEvent[] = [];
  private draining = false;

  constructor(opts: HttpAuditSinkOptions) {
    this.url = opts.url;
    this.authToken = opts.authToken;
    this.timeoutMs = opts.timeoutMs ?? 3000;
    this.maxRetries = opts.maxRetries ?? 2;
    this.maxBuffer = opts.maxBuffer ?? 1000;
  }

  async emit(event: AuditEvent): Promise<void> {
    if (this.queue.length >= this.maxBuffer) {
      const dropped = this.queue.shift();
      process.stderr.write(
        JSON.stringify({ kind: "audit_sink_warn", reason: "buffer_full_dropped_oldest", dropped_ts: dropped?.ts }) + "\n",
      );
    }
    this.queue.push(event);
    // Fire-and-forget the drainer; never await it from the tool path.
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const event = this.queue[0];
        const delivered = await this.post(event);
        if (delivered) {
          this.queue.shift();
        } else {
          // Leave the event at the head; stop draining and let the next emit()
          // (or process activity) retry. Avoids a tight failing loop.
          break;
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private async post(event: AuditEvent): Promise<boolean> {
    for (let attempt = 1; attempt <= this.maxRetries + 1; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (this.authToken) headers.authorization = `Bearer ${this.authToken}`;
        const res = await fetch(this.url, {
          method: "POST",
          headers,
          body: JSON.stringify(event),
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (res.ok) return true;
        // 4xx (except 429) won't get better on retry — give up on this event.
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          process.stderr.write(
            JSON.stringify({ kind: "audit_sink_error", reason: "non_retryable_status", status: res.status, event_ts: event.ts }) + "\n",
          );
          return true; // drop it; do not wedge the queue on a bad request
        }
      } catch (err) {
        clearTimeout(timer);
        // network error / timeout / abort → retryable
        void err;
      }
      if (attempt <= this.maxRetries) await this.sleep(200 * 2 ** (attempt - 1));
    }
    process.stderr.write(
      JSON.stringify({ kind: "audit_sink_error", reason: "delivery_failed_buffered", url: this.url, event_ts: event.ts }) + "\n",
    );
    return false;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }
}

// ---------------------------------------------------------------------------
// Factory — pick the sink from env.
// ---------------------------------------------------------------------------

// KORRAL_AUDIT_URL set  → HttpAuditSink (POSTs to Korral's endpoint).
// KORRAL_AUDIT_URL unset → StdoutAuditSink (dev / pre-endpoint fallback).
// KORRAL_AUDIT_TOKEN: optional bearer token for the endpoint.
export function createAuditSink(env: NodeJS.ProcessEnv = process.env): AuditSink {
  const url = env.KORRAL_AUDIT_URL?.trim();
  if (url) {
    return new HttpAuditSink({ url, authToken: env.KORRAL_AUDIT_TOKEN?.trim() });
  }
  return new StdoutAuditSink();
}
