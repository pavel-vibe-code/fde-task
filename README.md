# Korral × Duvo — StoreLink MCP Server

A custom MCP server that lets a Duvo agent do a Korral category buyer's job against
the StoreLink ordering/stock system.

---

## Step 1 — Agent-facing surface

This step is about the surface, not the plumbing: which tools the agent sees, what we
keep off the surface, the shapes we return, and how we name things. StoreLink calls are
stubbed; the integration is not what's being decided here.

### Design philosophy

**Shape tools around the buyer's job, not StoreLink's REST resources.** A 1:1 wrapper of
the eight endpoints would push the buyer's detective work onto the agent: fetch on-hand,
pull POS, compute sell-through, look up the supplier's lead time, project the stockout
hour, decide a quantity — across many round-trips, every turn. That is slow, token-heavy,
and exactly the arithmetic an LLM gets subtly wrong.

So the server does the **composition and arithmetic**; the agent does the **judgment and
the conversation**. Each tool returns a decision-ready, compact shape — but always exposes
the underlying numbers, so the reasoning is auditable and the buyer can override it. Never
an opaque verdict.

### The buyer's job we're automating

1. Resolve "the Porto store" / "oat milk" to system IDs.
2. Answer **"will this run out before the store closes today?"** — on-hand vs. POS sell-through.
3. Decide and **raise a replenishment order**, with a quantity that accounts for lead time.
4. Track that order.

---

### Tools exposed (the minimum set)

| Tool | Purpose | Maps to |
|------|---------|---------|
| `find_stores` | Resolve a store name/region → `store_id` | `GET /stores` |
| `find_skus` | Search the ~18k catalogue by name/category → `sku` | `GET /skus/{sku}` (+ index) |
| `scan_store` | **Triage entry point.** Sweeps one store (optional category), returns the at-risk SKUs already composed | fans out `/inventory` → per-SKU compose |
| `get_stock_status` | Single-SKU drill-down: stock health + stockout projection + reorder recommendation for one (store, sku) | composes `/inventory`, `/pos`, `/skus`, `/suppliers` |
| `raise_replenishment` | Create a replenishment order (the only mutating tool) | `POST /replenishment` |
| `get_replenishment` | Order status / ETA | `GET /replenishment/{order_id}` |

Six tools cover the whole loop: **find → scan → assess → act → track.**

#### `find_stores`
Input: `{ query?, region?, limit? }`
```json
{ "stores": [
  { "store_id": "ST-014", "name": "Porto Baixa", "region": "Porto",
    "timezone": "Europe/Lisbon", "closes_today": "2026-06-05T21:00:00+01:00" }
]}
```

#### `find_skus`
Input: `{ query, category?, limit? }`
```json
{ "skus": [
  { "sku": "OATM-1L-ORG", "name": "Organic Oat Milk 1L",
    "category": "Plant Milk", "supplier_name": "Nordmjölk AB" }
]}
```

#### `get_stock_status` — the one that collapses the detective work
Input: `{ store_id, sku }`
```json
{
  "store": { "store_id": "ST-014", "name": "Porto Baixa" },
  "sku":   { "sku": "OATM-1L-ORG", "name": "Organic Oat Milk 1L" },
  "on_hand": 23,
  "as_of": "2026-06-05T11:20:00+01:00",
  "sell_through": { "units_per_day": 41, "window_days": 14, "trend": "steady" },
  "projection": {
    "hours_to_stockout": 6.7,
    "projected_stockout_at": "2026-06-05T18:00:00+01:00",
    "store_closes_at":      "2026-06-05T21:00:00+01:00",
    "empty_before_close": true
  },
  "supplier": { "name": "Nordmjölk AB", "lead_time_days": 2 },
  "recommendation": {
    "action": "reorder",
    "suggested_quantity": 120,
    "rationale": "On-hand depletes ~3h before close today; quantity covers demand across the 2-day lead time plus a safety buffer."
  }
}
```

#### `raise_replenishment`
Input: `{ store_id, sku, quantity, need_by?, reason?, idempotency_key? }`
```json
{
  "order_id": "RPL-88231", "store_id": "ST-014", "sku": "OATM-1L-ORG",
  "quantity": 120, "status": "submitted",
  "created_at": "2026-06-05T11:21:00+01:00", "expected_delivery": "2026-06-07"
}
```

#### `get_replenishment`
Input: `{ store_id, order_id }`
```json
{
  "order_id": "RPL-88231", "status": "in_transit", "quantity": 120,
  "expected_delivery": "2026-06-07", "updated_at": "2026-06-06T08:00:00+01:00"
}
```

---

### What we deliberately do **not** expose, and why

- **Raw POS transactions (`GET /pos`)** — a transaction-level dump blows up the context
  window and tempts the agent to compute velocity itself. We surface it only as the
  aggregated `sell_through` block inside `get_stock_status`.
- **A bare on-hand number** — folded into `get_stock_status` so the "empty by afternoon"
  call is always made on full context (velocity + close time), never on a lone integer.
- **Suppliers as a browsable resource (`GET /suppliers`)** — lead time only matters as an
  input to the reorder recommendation, so it's folded in. No supplier-browsing tool.
- **Auth / store keys (`X-Korral-Store-Key`)** — never on the agent surface *at all*. The
  agent never sees, sends, or rotates a credential. The server holds per-store keys and
  handles the weekly rotation. (Operational detail → step 2.)
- **A generic `get_store` / `get_sku` detail tool** — store essentials (name, region,
  local timezone, close time) and SKU essentials are returned where they're actually
  needed. We don't add a detail endpoint until a concrete need appears.

### Now in scope: `scan_store` (single-store sweep)

The portfolio sweep flagged here originally is now the buyer's entry point —
**scoped to one store per call** (`scan_store`), which the operator names. It fans
out across that store's SKUs server-side and returns only the at-risk lines, plus
any SKUs it couldn't assess (coverage gaps are reported, never silently dropped).

### Still deferred (not silently dropped)

- **All-stores sweep** — *"which of my 180 stores are at risk this afternoon?"* The
  cross-store fan-out needs async / caching / scheduling worth designing deliberately.
  `scan_store` is the per-store building block it would sit on.

---

### Naming & shape conventions

- **Verb-first, task-oriented tool names** (`find_`, `get_`, `raise_`) — not resource nouns.
- **Stable identifiers everywhere** (`store_id`, `sku`, `order_id`), and every ID is paired
  with a human display name so the agent can speak the buyer's language ("Porto Baixa",
  not "ST-014").
- **Units live in field names** (`sell_through.units_per_day`, `hours_to_stockout`) — no
  unit ambiguity for the model.
- **Timestamps are ISO-8601 with the store-local timezone** — the "by afternoon" question
  is local-time-sensitive; UTC would be a foot-gun.
- **Compact JSON**, no nested raw-transaction arrays.
- **One mutating tool, explicit quantity, idempotency key** — no "auto-order" magic. The
  agent must state the quantity it intends; the idempotency key makes a retried call safe;
  human confirmation is the MCP host's job, not something the server fakes.

### Edge cases the surface handles explicitly

- **No recent sales** (new/slow SKU): `sell_through: null` with `reason: "no_recent_sales"`,
  and `recommendation.action: "insufficient_data"` — the server states uncertainty rather
  than projecting from nothing.
- **The reorder quantity is advisory.** `suggested_quantity` uses a placeholder policy
  (lead-time demand + safety buffer) to be tuned with Korral; the `rationale` field always
  shows the reasoning so the buyer/agent can override.

### Error contract (every tool)

Tools fail **safely and informatively** — the agent relays these to the buyer, never a
stack trace. Full behaviour in [`docs/decision-policy.md`](docs/decision-policy.md).

| `error` | When | Retried? | What the agent tells the buyer |
|---|---|---|---|
| `store_not_provisioned` | server holds no key for that store | no | "I don't have access to that store — Korral IT needs to provision a key." (never confirms whether the store exists) |
| `upstream_unavailable` | StoreLink unreachable after 3 retries (network / 5xx / timeout) | yes (3, backoff) | "StoreLink is unreachable right now — I won't make a call on stale data." |
| `upstream_auth_failed` | key reload after a mid-flight rotation still failed | retry once, then fail | (loud — signals Korral IT that rotation is broken) |

Failure shape: `{ "error": "<code>", "store_id": "<id?>", "message": "<plain text>" }`, with
the tool result flagged `isError`. The agent never decides on incomplete data — it surfaces
the failure and hands off.

---

## Beyond Step 1

- [`docs/architecture.md`](docs/architecture.md) — visibility model (hidden vs. exposed), runtime topology, deployment shape.
- [`docs/decision-policy.md`](docs/decision-policy.md) — when the agent proceeds, confirms, or escalates.
- [`server/`](server/) — runnable MCP server implementing this surface (StoreLink calls stubbed).
