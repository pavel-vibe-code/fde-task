# Observability — two readers, two sinks

The visibility model in [`architecture.md`](architecture.md) has two boundaries
worth persisting. Each has a different reader, so each gets its own sink. They
are **not** the same log written twice — different audience, different content,
different destination, different redaction.

| Reader | When | Wants | Sink | Destination |
|---|---|---|---|---|
| **FDE** | debugging at 11pm | a technical trace — what fired, how long, how many retries, which key version, what error code | **debug trace** — one JSON span per tool call | STDERR → Duvo's GCP logging only |
| **Korral category buyer** | next morning | plain-language record of what the agent did on their behalf | **audit log** — readable events | Korral's own receiving endpoint (or STDERR fallback) |

These map exactly onto two layers already in the visibility model — the
`agent ↔ MCP ↔ REST` boundary (debug) and the `operator` boundary (audit). No
new architecture; just two persistence shapes.

Implementation: [`server/src/observability.ts`](../server/src/observability.ts).
No new npm dependencies — node stdlib (`crypto`) + the global `fetch` only.

---

## Why STDERR, not STDOUT

The MCP server speaks the protocol over **STDOUT** (`StdioServerTransport`).
Any stray write to STDOUT corrupts the protocol stream. So **all** local log
output — debug spans and the stdout-fallback audit sink — goes to **STDERR**.
This matches the existing `console.error(...)` startup line in `index.ts`.

In GCP (Cloud Run / GKE) STDERR is captured by Cloud Logging automatically;
JSON lines are parsed into structured log entries with no extra agent.

---

## 1. Debug trace — span schema

One span per tool call, emitted as a single JSON line to STDERR.

```json
{
  "trace_id": "8f3c…",            // uuid, correlates with audit events
  "ts": "2026-06-05T22:14:03.120Z",
  "kind": "tool_call",
  "tool": "scan_store",
  "store_id": "ST-014",
  "key_fingerprint": "sha256:ab12cd34/9f2e",   // NEVER the key itself
  "args": { "store_id": "ST-014", "category": "dairy" },  // redacted
  "upstream": [
    { "op": "inventory", "attempts": 1, "outcome": "ok" },
    { "op": "pos",       "attempts": 3, "outcome": "error", "error_code": "upstream_unavailable" }
  ],
  "latency_ms": 842,
  "outcome": "error",
  "error_code": "upstream_unavailable"
}
```

| Field | Meaning |
|---|---|
| `trace_id` | per-call uuid; also stamped on the audit event so the FDE can jump from a buyer's line to the technical span |
| `tool` | tool name (`scan_store`, `raise_replenishment`, …) |
| `store_id` | the store, when the call is store-scoped |
| `key_fingerprint` | hash-prefix + last-4 of the store key used — for the FDE to confirm *which key version* was in play after a rotation. Never the key. |
| `args` | the tool arguments, **after redaction** (see policy) |
| `upstream` | one entry per logical upstream op, with attempt count — makes retry/backoff behaviour from `decision-policy.md` visible |
| `latency_ms` | wall time of the whole tool call |
| `outcome` / `error_code` | `ok`, or `error` + the error-contract code (`store_not_provisioned`, `upstream_unavailable`, `upstream_auth_failed`, `internal_error`) |

---

## 2. Audit log — event schema

Plain-language events the buyer can read without knowing tools, SKUs codes, or
JSON. Each carries a `summary` line plus structured `details` so Korral's system
can group/render without parsing prose.

```json
{
  "ts": "2026-06-05T11:21:00.000Z",
  "trace_id": "8f3c…",
  "type": "order_raised",
  "store_id": "ST-014",
  "store_name": "Porto Baixa",
  "summary": "Raised order RPL-88231 — 150 × Organic Oat Milk 1L (operator-confirmed)",
  "details": { "order_id": "RPL-88231", "sku": "OATM-1L-ORG", "quantity": 150, "operator_confirmed": true }
}
```

Event types and example summaries (built by `auditEvents.*` in code):

| `type` | Example `summary` |
|---|---|
| `store_scanned` | `Scanned Porto Baixa (dairy): 2 of 3 SKUs at risk` |
| `stock_checked` | `Checked Organic Oat Milk 1L at Porto Baixa: at risk — suggested reorder 120` |
| `order_raised` | `Raised order RPL-88231 — 150 × Organic Oat Milk 1L (operator-confirmed)` |
| `order_checked` | `Checked order RPL-88231: in_transit, ETA 2026-06-07` |
| `coverage_gap` | `Couldn't check 2 SKUs at Porto Baixa; reviewed the other 38` |
| `failure` | `Couldn't complete scan_store (upstream_unavailable): StoreLink is unreachable…` |

`coverage_gap` and `failure` are the plain-language half of the escalation rules
in [`decision-policy.md`](decision-policy.md) — the buyer-facing side of the same
event the FDE sees as an error span.

---

## Redaction policy (Korral IT will judge this)

**The per-store `X-Korral-Store-Key` is never written to any sink, in any form,
ever.** The only permitted representation is a fingerprint:

```
keyFingerprint(key) → "sha256:<8 hex of sha256>/<last 4 chars>"
```

- non-reversible (sha256 prefix), so a log leak doesn't leak the key;
- stable, so the FDE can correlate "same key" across spans;
- last-4 lets IT eyeball-match against a rotation record.

`redactArgs()` additionally scrubs any argument whose key name looks like a
secret (`key`, `store_key`, `authorization`, `token`, …) before it enters a
span — defensive depth, even though the agent surface never carries a credential.

### What counts as customer data, and where each sink may send it

| Data class | Examples | Debug trace (Duvo/GCP) | Audit log (Korral endpoint) |
|---|---|---|---|
| **Secret** | store key | fingerprint only | never (not even fingerprint) |
| **Business / customer data** | store name, SKU, quantity, order id, reason | allowed | allowed |
| **Raw POS transactions** | per-transaction rows | never (already not exposed past the server) | never |

Both destinations sit **inside trust boundaries that already hold this business
data**: the debug trace stays in Duvo's GCP logging (never leaves the tenancy,
per `architecture.md` — "no customer data leaves GCP except to Korral's own
systems"); the audit log goes to **Korral's own** receiving endpoint, i.e. back
to the data owner. Neither sink ever transmits a secret. Raw POS never leaves the
server in either direction.

---

## Pluggable audit sink

The Korral receiving endpoint **does not exist yet**, so the sink is pluggable
behind one interface:

```ts
interface AuditSink { emit(event: AuditEvent): Promise<void> }
```

- **`HttpAuditSink`** — POSTs to `KORRAL_AUDIT_URL` using global `fetch`, with a
  small bounded in-memory buffer, per-request timeout (3s), and retry
  (3 attempts, exponential backoff). **Best-effort: `emit()` enqueues and returns
  immediately; an audit-delivery failure NEVER blocks or breaks a tool call.**
  Delivery failures are logged to STDERR (the debug channel) and the event stays
  buffered for the next drain. Buffer is bounded (default 1000); on overflow the
  oldest event is dropped with a warning. Non-retryable `4xx` (except `429`) is
  logged and dropped rather than wedging the queue.
- **`StdoutAuditSink`** — fallback when `KORRAL_AUDIT_URL` is unset; writes
  `AUDIT <json>` lines to STDERR. Used in dev and before the endpoint exists.
- **`createAuditSink(env)`** — factory: returns `HttpAuditSink` if
  `KORRAL_AUDIT_URL` is set, else `StdoutAuditSink`.

**Durability note (pilot scope):** the buffer is in-memory, so undelivered
events are lost on container restart. That is the deliberate simple choice for
the pilot. The upgrade path, if Korral needs at-least-once audit delivery, is to
back the sink with a durable queue (Cloud Pub/Sub or a small Firestore outbox) —
same `AuditSink` interface, no handler changes.

### Environment variables

| Var | Effect |
|---|---|
| `KORRAL_AUDIT_URL` | set → POST audit events here; unset → STDERR fallback |
| `KORRAL_AUDIT_TOKEN` | optional bearer token for the endpoint |

---

## Proposed Korral audit endpoint contract (to hand IT)

The receiving endpoint does not exist yet. This is the contract we propose so
Korral IT can stand one up; `HttpAuditSink` already speaks it.

```
POST  {KORRAL_AUDIT_URL}                 # e.g. https://audit.korral.internal/v1/duvo/events
Authorization: Bearer {KORRAL_AUDIT_TOKEN}   # optional; omit if VPC-internal mTLS
Content-Type: application/json

Body: one AuditEvent (see schema above)

Response:
  2xx  → accepted (event removed from buffer)
  429  → retryable (we back off and retry)
  5xx  → retryable
  4xx  → non-retryable; we log and drop (signals a contract/auth bug to fix)
```

Notes for IT:
- **Idempotency:** events carry `ts` + `trace_id`; the endpoint should treat
  `(trace_id, type, ts)` as an idempotency key so a retried POST after a slow 2xx
  isn't double-counted.
- **No secrets in the payload** — by policy a store key never appears; the
  endpoint can reject any body containing a `key`-like field as a tripwire.
- **Batching** (optional future): if event volume warrants, we can switch to
  `POST …/events:batch` with a JSON array — same auth, same shape. Not needed for
  the pilot.

---

## How this ships inside GCP

- Both sinks run **inside** the StoreLink MCP container in Korral's GCP tenancy
  (see the network diagram in `architecture.md`). Nothing new is deployed.
- **Debug trace** → STDERR → Cloud Logging. Stays in the tenancy; the FDE reads
  it via Cloud Logging / `gcloud logging read`. Never leaves GCP.
- **Audit log** → `KORRAL_AUDIT_URL`, a Korral-owned internal endpoint
  (VPC-internal). Data goes back to its owner; it does not transit the public
  internet. Until that endpoint exists, the STDERR fallback keeps the audit
  narrative captured in Cloud Logging alongside the spans.
- Config is env-only (`KORRAL_AUDIT_URL`, `KORRAL_AUDIT_TOKEN`), set per
  environment in the deployment — no code change between dev and prod.
```
