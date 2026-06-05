# Decision policy — when the agent proceeds, asks, or stops

Every step the agent takes resolves to one of three outcomes. The guiding rule:
**the agent never recommends or orders on incomplete or stale data.** If it
can't trust its inputs, it stops and hands the decision to the human — loudly.

---

## 1. PROCEED automatically — deterministic reads

Read-only, no side effects, no judgment. The agent runs these without asking:

- `find_stores`, `find_skus` — lookups
- `scan_store`, `get_stock_status` — gather + compute
- `get_replenishment` — status check

These can't harm anything and are the "detective work" we're automating, so they
fire freely. The only way they reach the human is if they *fail* (bucket 3).

## 2. CONFIRM with the human — the replenishment write

`raise_replenishment` is the only mutating tool. **Pilot policy: every order is
human-confirmed — no auto-orders.** Raising an order isn't deterministic (it
carries a quantity judgment and a cash/waste consequence), so it never qualifies
for bucket 1. The agent presents the proposed quantity + rationale; the operator
approves, edits, or rejects.

> Auto-ordering is **deferred**, not rejected. A later step can graduate the
> safe subset (low value, high-confidence projection, routine SKU, no in-flight
> duplicate, within Korral-set guardrails) to auto-fire. Start confirm-all,
> earn autonomy.

## 3. STOP & SURFACE — escalate on failure

Two failure classes. Both end at the human; the agent makes **no decision** on
the affected items.

### a) Technical failure (transient) — retry, then fail loud
Network error, timeout, 5xx, 429 from StoreLink:
- The MCP server retries with **exponential backoff + jitter, up to 3 attempts**.
- A `401` from a just-rotated key is a special transient case: the server
  reloads the key and retries **once, transparently** — the agent never sees it.
- If retries are exhausted: surface **loudly** — name exactly what couldn't be
  fetched, state that no recommendation is possible, hand the decision to the
  operator. The agent does not guess.

### b) Non-transient — surface immediately, no retry
- **`store_not_provisioned`** — the server holds no key for that `store_id`.
  Agent tells the operator: *"I don't have access to that store — Korral IT needs
  to provision a key."* Never reveals whether the store exists (no enumeration leak).
- **`upstream_auth_failed`** — the key reload in (a) also failed. Loud; this is
  the signal for Korral IT that rotation is broken.
- Malformed request / unexpected 4xx — surface; shouldn't happen with the typed surface.

### Partial coverage (the nuanced "fail loud")
On a `scan_store` sweep, if most SKUs compose but a few fail (e.g. a supplier
lookup errors for 2 of 40 lines): **proceed with the good lines, and explicitly
list the SKUs it couldn't assess** so the buyer knows the coverage gap. Never
silently drop them — silent truncation reads as "all clear" when it isn't.

---

## How this lands in the two audiences (observability)

- **Buyer audit log:** every escalation is a plain-language line — *"Couldn't
  check 2 SKUs (supplier data unavailable); reviewed the other 38."*
- **FDE trace:** the same event with the error code, attempt count, latency, and
  key version — enough to debug at 11pm.

---

## Summary table

| Situation | Outcome | Retry? | Who decides |
|---|---|---|---|
| Lookups, sweep, stock status, order status | **Proceed** | n/a | Agent |
| Raise a replenishment order | **Confirm** | n/a | Human (pilot: always) |
| Network / 5xx / timeout / 429 | **Stop & surface** | Yes (3, backoff) | Human |
| Key rotated mid-flight (401) | retry once, transparent | Yes (1, silent) | Agent (if reload works) |
| Key reload failed | **Stop & surface** (`upstream_auth_failed`) | No | Human + IT |
| Store has no provisioned key | **Stop & surface** (`store_not_provisioned`) | No | Human + IT |
| Some SKUs fail in a sweep | **Proceed + flag the gap** | per-line | Human (informed) |
