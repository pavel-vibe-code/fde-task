# Walkthrough — Korral × Duvo StoreLink MCP server

> **Presenter's briefing.** 5-min walkthrough + Q&A. Audience: Korral IT (technical,
> security-minded) + a Duvo stakeholder. Read/skim live — bolded for scan-ability.

---

## One-line pitch

**We built an agent that does a Korral category buyer's daily detective work against
StoreLink** — resolve a store, check what's about to run out before close, and raise
the replenishment orders — with the buyer confirming every order.

---

## Talk track (~5 min)

### 0:00 — Open (20s)
- "This is the StoreLink MCP server. It lets a Duvo agent do a category buyer's job:
  **find → scan → assess → act → track.** Six tools, the math runs server-side, the
  buyer keeps the judgment call."

### 0:20 — Demo beat: the real buyer task (90s)
- Task: **SKU 8847291 (Madeta butter) at stores 47 and 102.** "Are we about to run out
  before close, and order if so."
- For each store the agent checked **on-hand vs. last-24h POS sell-through** — the same
  detective work the buyer does by hand.
- The buyer's **explicit rule**: order only where the gap exceeds **6 units**.
  - **ST-047** — gap large → **ordered, qty 51.**
  - **ST-102** — gap only **3 units** → **skipped.**
- **The point to land:** the tool's standing recommendation *suggested* an order at 102.
  The agent **followed the buyer's rule over the tool's recommendation** and skipped it.
  The numbers are always exposed, so the rule wins — never an opaque verdict.

### 1:50 — Design decisions that matter (75s)
- **Tools shaped around the buyer's job, not a 1:1 REST wrapper.** A wrapper of
  StoreLink's 8 endpoints would push fetch-POS / compute-velocity / project-stockout onto
  the agent every turn — slow, token-heavy, and exactly the arithmetic an LLM gets subtly
  wrong.
- **Server does the arithmetic; agent does the judgment.** Each tool returns a
  decision-ready shape **with the underlying numbers exposed**, so it's auditable and
  overridable.
- **Hidden vs. exposed:** hidden = **raw POS transactions, supplier records, the bare
  on-hand integer, and the per-store API key**. Exposed = the six task tools (`find_stores`,
  `find_skus`, `scan_store`, `get_stock_status`, `raise_replenishment`, `get_replenishment`).
- **Human-in-the-loop on the only mutating tool.** `raise_replenishment` is the single
  write; **pilot policy is confirm-every-order** — no auto-fire. Reads run freely.

### 3:05 — Trust & ops (75s)
- **Observability — two readers, two sinks.**
  - **FDE debug span** (one JSON line per tool call): trace ID, which REST ops fired,
    retries, latency, **key version**, error code → STDERR → Duvo's GCP logging.
  - **Buyer audit log**: plain-language events ("Scanned… 2 of 3 at risk", "Raised
    order…, operator-confirmed") → Korral's own receiving endpoint.
  - **Keys are never logged** — only a non-reversible fingerprint (sha256 prefix + last-4).
- **Secrets — per-store keys, weekly rotation, zero downtime.**
  - Secret Manager versioning + a cache TTL well below the rotation period → a rotation
    is normally absorbed silently.
  - **Two failure stories, both fail-safe + informative:**
    - **Mid-flight rotation** → server sees 401, **reloads once, retries once**, agent
      never notices. If it still fails → loud `upstream_auth_failed` ("rotation is broken").
    - **No key for a store** → `store_not_provisioned`; never reveals whether the store
      exists (no enumeration leak). Never calls upstream without a key.

### 4:20 — Shipping (30s)
- **Runs entirely inside Korral's GCP.** Internal-only ingress; StoreLink reached over
  the VPC, never the public internet.
- **Claude via Vertex AI, in-region** → no customer data leaves Korral's tenancy.
- **Containerized + versioned CI/CD** → **instant rollback** for an 11pm fix.

### 4:50 — Hand to Q&A (10s)
- "The gating question for us is the Vertex data-residency confirmation — let's start there."

---

## Questions for Korral IT (prioritized for Q&A)

1. **[GATING] Vertex-in-GCP data residency.** Does Claude on Vertex AI — inference via
   Google-operated regional Vertex endpoints, inside your GCP project/region under your DPA
   — satisfy your definition of *"no customer data leaves the tenancy"*? **This gates the
   runtime choice.**
2. **Private/VPC route to StoreLink.** What's the internal path (VPC peering / PSC /
   internal LB) from the MCP container to StoreLink, which is not internet-reachable?
3. **Secret Manager** — naming convention OK (`korral-store-key-${storeId}`), who grants
   the service account access, and **how is the weekly rotation performed** (new enabled
   version + overlap window)?
4. **Deploy-pipeline ownership** — Duvo or Korral? Who owns the CI/CD that pushes new
   container versions?
5. **Audit-log receiving endpoint** — will you stand up `KORRAL_AUDIT_URL` (we proposed a
   contract), and is auth bearer-token or VPC-internal mTLS?
6. **Egress policy under limited networking** — what outbound is permitted for the
   container (Vertex endpoint, audit endpoint, StoreLink)?
7. **Deploy credentials** — who holds them, and what's the approval path for an
   off-hours hotfix?

---

## Anticipated objections — "if they ask"

**Q: Why Vertex, not the Anthropic API?**
A: Because *no customer data may leave your GCP tenancy*. The Anthropic API would route to
`api.anthropic.com`; Vertex keeps inference in-region inside your GCP. (Trade-off: on Vertex
we use the Claude API tool-use loop, not Anthropic Managed Agents, which aren't on Vertex.)

**Q: What if a key rotates mid-request?**
A: The server gets a 401, **reloads the key once and retries once, transparently** — the
agent never sees it. Only if the reloaded key *also* fails do we surface
`upstream_auth_failed`, loudly, as your signal that rotation is broken. A short version
overlap on your side makes the common case seamless.

**Q: What if you don't have a key for a store?**
A: `store_not_provisioned` — we never call upstream without a key, and the message never
reveals whether the store exists (a missing store and an unprovisioned one return the
*identical* error), so the agent can't enumerate your store list.

**Q: Can the agent over-order?**
A: No. `raise_replenishment` is the **only** write, **every order is human-confirmed** in
the pilot, the quantity is explicit (no "auto-order magic"), and an **idempotency key**
makes a retried call safe. The agent never decides on stale or incomplete data — it stops
and hands off.

**Q: Where do our sales numbers go?**
A: **Raw POS never leaves the server** — it's aggregated into a sell-through figure and
never exposed to the agent or any log. Debug traces stay in Duvo's GCP logging; the audit
log goes back to *your* endpoint. Secrets go to neither sink, ever.

**Q: What happens if StoreLink is down?**
A: The server retries 3× with backoff, then **fails loud** — names exactly what couldn't be
fetched and states no recommendation is possible. **It never guesses on stale data.** On a
multi-SKU scan, good lines proceed and the un-checkable ones are explicitly listed — never
silently dropped.
