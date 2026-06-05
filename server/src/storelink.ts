// StoreLink client. Real implementation makes HTTP calls with the per-store
// X-Korral-Store-Key header; here the transport is stubbed but the credential
// handling, retry/backoff, and error contract are real — those are what the
// agent and Korral IT are judged on.

import { buildStockStatus, type StockStatus } from "./compute.js";
import { STORES, SKUS, SUPPLIERS, INVENTORY, POS, KEYS } from "./stubData.js";
import { SecretStore, EnvSecretProvider, withFreshKey, StoreNotProvisionedError } from "./secrets.js";

// StoreNotProvisionedError / UpstreamAuthError are owned by secrets.ts (the
// secret layer raises them). Re-export so existing importers (index.ts) are unchanged.
export { StoreNotProvisionedError, UpstreamAuthError } from "./secrets.js";

export class TransientError extends Error {
  constructor(public storeId?: string) { super("upstream_unavailable"); }
}

const RETRY_ATTEMPTS = 3;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class StoreLink {
  private secrets: SecretStore;
  private orders = new Map<string, OrderRecord>();
  private idem = new Map<string, string>(); // idempotency_key -> order_id
  private seq = 88230;

  constructor() {
    // Secret loading. Default to the stub KEYS so local/demo runs need no env;
    // KORRAL_STORE_KEYS overrides. Prod swaps EnvSecretProvider → GcpSecretManagerProvider
    // (one secret per store, weekly rotation) with no other call-site change. See docs/secrets.md.
    const seed = process.env.KORRAL_STORE_KEYS ?? KEYS.map(([id, k]) => `${id}:${k}`).join(",");
    this.secrets = new SecretStore(new EnvSecretProvider(seed));
  }

  // Transport wrapper. withFreshKey resolves the per-store key (throws
  // StoreNotProvisionedError if none → story (b)) and, on a 401 from a rotated
  // key, reloads + retries once → UpstreamAuthError if still rejected (story (a)).
  // The transient retry/backoff sits inside, under the current key.
  private async call<T>(storeId: string, op: () => Promise<T>): Promise<T> {
    return withFreshKey(storeId, this.secrets, () => this.retry(op));
  }

  private async retry<T>(op: () => Promise<T>): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
      try {
        return await op();
      } catch (e) {
        lastErr = e;
        if (e instanceof TransientError) {
          await sleep(100 * 2 ** (attempt - 1)); // 100ms, 200ms, 400ms
          continue;
        }
        throw e;
      }
    }
    throw lastErr instanceof Error ? lastErr : new TransientError();
  }

  // --- catalogue (provisioned stores only) -----------------------------------

  async findStores(query?: string) {
    const q = query?.toLowerCase();
    const out: { store_id: string; name: string; region: string; timezone: string; closes_today: string }[] = [];
    for (const s of STORES) {
      if (!(await this.secrets.has(s.store_id))) continue; // only stores Duvo holds a key for
      if (q && !(s.name.toLowerCase().includes(q) || s.region.toLowerCase().includes(q))) continue;
      out.push({
        store_id: s.store_id,
        name: s.name,
        region: s.region,
        timezone: s.timezone,
        closes_today: this.closesToday(s.store_id),
      });
    }
    return out;
  }

  findSkus(query: string, category?: string) {
    const q = query.toLowerCase();
    return SKUS.filter((s) => s.name.toLowerCase().includes(q) || s.sku.toLowerCase().includes(q))
      .filter((s) => !category || s.category.toLowerCase() === category.toLowerCase())
      .map((s) => ({
        sku: s.sku,
        name: s.name,
        category: s.category,
        supplier_name: SUPPLIERS.find((x) => x.supplier_id === s.supplier_id)?.name ?? "unknown",
      }));
  }

  // --- assessment ------------------------------------------------------------

  async stockStatus(storeId: string, sku: string): Promise<StockStatus> {
    return this.call(storeId, async () => {
      const store = STORES.find((s) => s.store_id === storeId);
      if (!store) throw new StoreNotProvisionedError(storeId);
      const onHand = this.inventoryLine(storeId, sku); // transport call first (may throw TransientError)
      const skuRec = SKUS.find((s) => s.sku === sku);
      if (!skuRec) throw new Error(`unknown_sku: ${sku}`);
      const supplier = SUPPLIERS.find((s) => s.supplier_id === skuRec.supplier_id)!;
      const pos = this.posSummary(storeId, sku);
      return buildStockStatus(store, skuRec, supplier, onHand, pos, new Date());
    });
  }

  async scanStore(storeId: string, category?: string) {
    return this.call(storeId, async () => {
      const store = STORES.find((s) => s.store_id === storeId);
      if (!store) throw new StoreNotProvisionedError(storeId);
      const now = new Date();
      const at_risk: StockStatus[] = [];
      const not_assessed: { sku: string; reason: string }[] = [];
      let assessed = 0;

      for (const line of this.listInventory(storeId)) {
        const skuRec = SKUS.find((s) => s.sku === line.sku);
        if (!skuRec) { not_assessed.push({ sku: line.sku, reason: "sku_details_unavailable" }); continue; }
        if (category && skuRec.category.toLowerCase() !== category.toLowerCase()) continue;
        const supplier = SUPPLIERS.find((s) => s.supplier_id === skuRec.supplier_id);
        if (!supplier) { not_assessed.push({ sku: line.sku, reason: "supplier_unavailable" }); continue; }
        try {
          const status = buildStockStatus(store, skuRec, supplier, line.on_hand, this.posSummary(storeId, line.sku), now);
          assessed++;
          if (status.recommendation.action === "reorder") at_risk.push(status);
        } catch {
          not_assessed.push({ sku: line.sku, reason: "assessment_failed" });
        }
      }

      return {
        store: { store_id: store.store_id, name: store.name },
        category: category ?? null,
        scanned_at: now.toISOString(),
        summary: { skus_assessed: assessed, at_risk: at_risk.length, not_assessed: not_assessed.length },
        at_risk,
        not_assessed,
      };
    });
  }

  // --- action + tracking -----------------------------------------------------

  async raiseReplenishment(a: {
    store_id: string; sku: string; quantity: number;
    need_by?: string; reason?: string; idempotency_key?: string;
  }) {
    return this.call(a.store_id, async () => {
      if (a.idempotency_key && this.idem.has(a.idempotency_key)) {
        return this.orders.get(this.idem.get(a.idempotency_key)!)!; // idempotent replay
      }
      const skuRec = SKUS.find((s) => s.sku === a.sku);
      if (!skuRec) throw new Error(`unknown_sku: ${a.sku}`);
      const lead = SUPPLIERS.find((s) => s.supplier_id === skuRec.supplier_id)?.lead_time_days ?? 2;
      const createdAt = new Date();
      const order: OrderRecord = {
        order_id: `RPL-${++this.seq}`,
        store_id: a.store_id,
        sku: a.sku,
        quantity: a.quantity,
        status: "submitted",
        reason: a.reason ?? null,
        created_at: createdAt.toISOString(),
        expected_delivery: new Date(createdAt.getTime() + lead * 86_400_000).toISOString().slice(0, 10),
      };
      this.orders.set(order.order_id, order);
      if (a.idempotency_key) this.idem.set(a.idempotency_key, order.order_id);
      return order;
    });
  }

  async getReplenishment(storeId: string, orderId: string) {
    return this.call(storeId, async () => {
      const o = this.orders.get(orderId);
      if (!o || o.store_id !== storeId) throw new Error(`unknown_order: ${orderId}`);
      return {
        order_id: o.order_id,
        status: o.status,
        quantity: o.quantity,
        expected_delivery: o.expected_delivery,
        updated_at: new Date().toISOString(),
      };
    });
  }

  // --- stubbed "endpoints" ---------------------------------------------------

  private listInventory(storeId: string) {
    return INVENTORY.filter((i) => i.store_id === storeId).map((l) => ({ sku: l.sku, on_hand: l.on_hand }));
  }
  private inventoryLine(storeId: string, sku: string): number {
    if (sku === "FAIL-TRANSIENT") throw new TransientError(storeId); // exercise retry → escalate
    return INVENTORY.find((i) => i.store_id === storeId && i.sku === sku)?.on_hand ?? 0;
  }
  private posSummary(storeId: string, sku: string) {
    const p = POS.find((x) => x.store_id === storeId && x.sku === sku);
    return { units_sold: p?.units_sold ?? 0, window_days: p?.window_days ?? 14, last_24h: p?.last_24h ?? 0 };
  }
  private closesToday(storeId: string): string {
    const s = STORES.find((x) => x.store_id === storeId)!;
    const d = new Date();
    const date = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
    return `${date}T${String(s.closeHour).padStart(2, "0")}:00:00${s.utcOffset}`;
  }
}

interface OrderRecord {
  order_id: string;
  store_id: string;
  sku: string;
  quantity: number;
  status: string;
  reason: string | null;
  created_at: string;
  expected_delivery: string;
}
