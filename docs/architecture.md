# Korral × Duvo — Architecture & Decision Log

How the Duvo Agent, the MCP server, and StoreLink interact — and, deliberately,
**what each layer can and cannot see.**

---

## Visibility model (the whole point)

There are four nested boundaries. Each layer sees only the one directly below it —
never further down. This is what makes the surface safe and the agent effective.

```
┌─ EXPOSED TO THE OPERATOR (human category buyer) ─────────────────────┐
│  Duvo chat surface                                                    │
│    ▸ "Check the Porto store"            ← the ONLY required input     │
│    ▸ plain-language findings + risk summary                          │
│    ▸ proposed order plan → confirm / edit / reject  ← human-in-loop  │
│    ▸ order status updates                                            │
│  Never sees: tool names, JSON, SKUs codes, keys, raw data            │
└──────────────────────────────────────────────────────────────────────┘
        │ natural language                 ▲ summary + confirmation prompt
        ▼                                  │
┌─ THE AGENT (Claude Agent SDK) — reasons; holds NO credentials ───────┐
│  System prompt: "assistant to a Korral category buyer"               │
│  Sees ONLY the MCP tool surface (5 tools):                          │
│    find_stores · find_skus · scan_store ·                           │
│    raise_replenishment · get_replenishment                         │
│  Does: triage at-risk SKUs, classify auto vs escalate, draft plan   │
│  Never sees: REST endpoints, store keys, raw POS, supplier records   │
└──────────────────────────────────────────────────────────────────────┘
        │ tool calls (typed JSON)          ▲ decision-ready JSON
        ▼                                  │
┌─ THE MCP SERVER (StoreLink MCP) — the translation + safety layer ────┐
│  ▸ Maps the dependency chain SERVER-SIDE:                            │
│       store → inventory lines → SKUs → suppliers → lead times        │
│  ▸ Composes + computes: sell-through, stockout projection, reco      │
│  ▸ Aggregates raw POS → velocity   (raw transactions never exposed)  │
│  ▸ Holds & weekly-rotates X-Korral-Store-Key  (NEVER leaves here)    │
│  ▸ Handles pagination / retries / fan-out across a store's SKUs      │
└──────────────────────────────────────────────────────────────────────┘
        │ REST + per-store key             ▲ raw JSON
        ▼                                  │
┌─ HIDDEN BACKEND ─────────────────────────────────────────────────────┐
│  StoreLink API (8 REST endpoints)                                    │
│  + status-polling worker — scheduled, runs out-of-band (not agent)   │
└──────────────────────────────────────────────────────────────────────┘
```

**One-line takeaway:** the operator sees a decision; the agent sees tools; the
server sees REST + secrets; only the server touches a credential.

---

## End-to-end run (the "check a store" flow)

```
Operator: "Check the Porto store, dairy."
   │
   ▼
Agent → find_stores("Porto")            → resolves store_id
Agent → scan_store(store_id, "dairy")   → server fans out, returns at-risk SKUs
   │                                       each with stock status + reco
   ▼
Agent triages → classifies each line:
        ├─ auto-order      (safe, routine, high-confidence, within guardrails)
        └─ escalate        (uncertain, large, anomalous, or policy-bound)
   │
   ▼
Agent → presents ONE plan to operator (auto lines marked, escalations flagged)
   │
   ▼
Operator confirms / edits / rejects     ← human-in-the-loop gate
   │
   ▼
Agent → raise_replenishment(...) per confirmed line  → order_ids
   │
   ▼
Polling worker → get_replenishment(...) on a schedule → surfaces status changes
```

---

## Decision log

### Decided — Step 1 (agent-facing surface)
- **Task-shaped tools, not a 1:1 REST wrapper.** Server does composition + math; agent does judgment. (See README.)
- **5 tools** cover find → assess → act → track.
- **Hidden by design:** raw POS transactions, bare on-hand integer, supplier browsing, auth keys, generic get_store/get_sku detail endpoints.
- **Conventions:** IDs paired with display names; units in field names; ISO-8601 store-local timestamps; compact JSON; one mutating tool with idempotency key.

### Decided — Step 2 (deploy & operate)
- **Trigger / input:** operator names **one store** (single required input), optional category filter. No bulk auto-trigger in the pilot.
- **Chain mapping runs server-side**, not via the agent looping per-SKU. Looping `get_stock_status` across a store's SKUs would be a token/latency non-starter → the deferred **`scan_store`** sweep tool is pulled in now to do the fan-out server-side and return only the at-risk shortlist.
- **Agent owns judgment:** triage the shortlist, classify auto vs escalate, draft the plan.
- **Human-in-the-loop:** every order is confirmed by the operator in the pilot (conservative). Autonomy graduates later via configurable policy thresholds — never a flag day.
- **Status polling is a scheduled worker**, not agent reasoning — it's a cron-shaped job, kept off the agent's hot path.
- **Agent runtime:** Claude Agent SDK (TypeScript). The agent never sees, sends, or rotates a credential — keys live in the MCP server.

### Open — for your call (not deciding unilaterally)
1. **StoreLink data-model gap** (blocking, see below).
2. Auto-vs-escalate **criteria/thresholds** (Korral-specific — parked until #1 is settled).

---

## ✅ Resolved — store-level inventory listing exists

`GET /v1/stores/{store_id}/inventory` with **`sku` as an optional filter**:
omit it → all on-hand lines for the store; include it → a single SKU. Confirmed
with Korral (2026-06-05). This is what `scan_store` calls to enumerate a store's
SKUs server-side, then composes each line's stock status. The "check a store"
flow is unblocked.

---

## Open items to confirm with Korral IT (go-forward)

- **Vertex-in-GCP data residency (gating).** Does Claude on Vertex AI — inference served via Google-operated regional Vertex endpoints, inside Korral's GCP project/region under their DPA — satisfy Korral's definition of "no customer data leaves the tenancy"? **This gates the agent-runtime choice.** If their definition excludes Google-operated endpoints, the runtime must change (and there is no in-tenancy Claude option that doesn't route through a managed endpoint — we'd need a different mitigation). Confirm before committing to the runtime.

## Roadmap — steps 3–5 (logged, not yet built)

3. **End-to-end run via an MCP client** (Claude Desktop / Claude Code / custom) — drive a real buyer task through the live tools.
4. **Observability** — two distinct readers (see Forward-compat below).
5. **Secret handling** — per-store key, weekly rotation; safe+informative failure for mid-flight rotation and unprovisioned stores.
6. **Ship to Korral** — `DEPLOYMENT.md` + runnable artifact. Constraints: StoreLink not on public internet; no customer data leaves Korral's GCP tenancy; frequent post-go-live updates.

## Forward-compatibility — what steps 3–6 change about decisions we're making *now*

These three are worth deciding now so we don't rework the surface or the runtime later:

- **Error contract is part of the agent-facing surface (step 1 territory).** The secret-handling spec forces two named failure shapes that every tool can return, so the agent can relay them cleanly to the buyer instead of leaking a stack trace:
  - `store_not_provisioned` — server holds no key for that store_id (agent says: "I don't have access to that store — IT needs to provision a key"); never reveals whether the store exists.
  - **Key rotation mid-flight is invisible to the agent** — the server detects the `401` from a just-rotated key, reloads, and retries once transparently. The agent only sees an error if the reload *also* fails (`upstream_auth_failed`). → I'll add this error block to the README surface when we formalize it.

- **Data residency pins the agent runtime (step 6 → affects step 2's "Agent SDK" choice).** "No customer data leaves Korral's GCP tenancy" means the model call cannot go to `api.anthropic.com`. The fit is **Claude on Vertex AI**, in-region inside Korral's GCP — inference and the MCP server both stay in GCP. Consequence: on Vertex we use the **Claude API tool-use loop** (or the Agent SDK pointed at Vertex), **not** Anthropic Managed Agents (not available on Vertex). *To confirm with Korral IT: does Vertex-in-GCP satisfy their definition of "stays in the tenancy"?*

- **Observability maps cleanly onto the visibility layers** (validates the design):
  - **FDE @ 11pm** reads the *agent ↔ MCP ↔ REST* boundary: per-call trace IDs, which REST endpoints fired, latency, retries, key-version used, error codes. A debugging trace.
  - **Buyer next morning** reads the *operator* boundary persisted: plain-language "checked Porto/dairy → 3 SKUs at risk → proposed orders X,Y,Z → you confirmed X,Y." An audit log, not a stack trace.
  - These are the same two boundaries already in the visibility model — one persisted as debug spans, one as an audit narrative. No new architecture needed.

## Network & deployment shape (step 6 direction, not yet detailed)

```
        Korral GCP tenancy
   ┌───────────────────────────────────────────────┐
   │  Duvo Agent runtime  ──▶  Claude on Vertex AI  │  (inference in-GCP)
   │        │ MCP (internal)                        │
   │        ▼                                        │
   │  StoreLink MCP server (container, internal     │
   │        │ ingress only)                          │
   │        ▼ REST + per-store key (VPC-internal)    │
   │  StoreLink API (not internet-reachable)         │
   └───────────────────────────────────────────────┘
   Frequent updates → containerized, versioned, CI/CD-deployed.
```
