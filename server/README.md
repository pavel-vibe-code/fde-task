# korral-storelink-mcp

MCP server exposing StoreLink to a Duvo agent. Implements the six tools in the
[root README](../README.md) — `find_stores`, `find_skus`, `scan_store`,
`get_stock_status`, `raise_replenishment`, `get_replenishment`. **StoreLink calls
are stubbed** (in-memory dataset); the agent-facing surface, the composition
(sell-through → stockout projection → reorder recommendation), and the error
contract are real.

## Run

```bash
cd server
npm install
npm run build && npm start   # or: npm run dev   (tsx, no build step)
```

Transport is **stdio** — it speaks MCP on stdin/stdout (logs go to stderr).

## Connect to a client

**Claude Desktop** — add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "korral-storelink": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/server/dist/index.js"],
      "env": { "KORRAL_STORE_KEYS": "ST-014:sk_demo,ST-021:sk_demo" }
    }
  }
}
```

**Claude Code:**

```bash
claude mcp add korral-storelink -- node /ABSOLUTE/PATH/TO/server/dist/index.js
```

## Try it (the buyer task)

- `find_stores` → `scan_store(ST-014)` → at-risk: Oat Milk + Sourdough Rye, Eggs held.
- `get_stock_status(ST-014, OATM-1L-ORG)` → full projection + reco.
- `raise_replenishment(ST-014, OATM-1L-ORG, 150)` → order; `get_replenishment` to track.

**Exercise the error contract:**
- `scan_store(ST-103)` → `store_not_provisioned` (store exists in the chain, Duvo holds no key).
- `get_stock_status(ST-014, FAIL-TRANSIENT)` → retries 3×, then `upstream_unavailable`.

## Config

- `KORRAL_STORE_KEYS` — `STORE:key` pairs, comma-separated. Overrides the stub key
  set. Real secret loading (GCP Secret Manager + weekly rotation) is Step 5.
