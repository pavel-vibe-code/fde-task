// The composition layer: turn raw on-hand + velocity + lead time into a
// decision-ready stock status. This is the "detective work" we do server-side
// so the agent reasons over a verdict, not raw rows.

export interface StoreRec {
  store_id: string;
  name: string;
  region: string;
  timezone: string;
  utcOffset: string; // e.g. "+01:00" — used to build today's close time
  closeHour: number; // local hour the store closes
}
export interface SkuRec {
  sku: string;
  name: string;
  category: string;
  supplier_id: string;
}
export interface SupplierRec {
  supplier_id: string;
  name: string;
  lead_time_days: number;
}
export interface PosSummary {
  units_sold: number;
  window_days: number;
  last_24h: number;
}

export interface Recommendation {
  action: "reorder" | "hold" | "insufficient_data";
  suggested_quantity: number | null;
  rationale: string;
  reason?: string;
}
export interface StockStatus {
  store: { store_id: string; name: string };
  sku: { sku: string; name: string };
  on_hand: number;
  as_of: string;
  sell_through: { units_per_day: number; window_days: number; last_24h_units: number } | null;
  projection: {
    hours_to_stockout: number | null;
    projected_stockout_at: string | null;
    store_closes_at: string;
    empty_before_close: boolean;
  };
  supplier: { name: string; lead_time_days: number };
  recommendation: Recommendation;
}

// Tunable policy (placeholders to calibrate with Korral).
const SAFETY_DAYS = 2;
const BUFFER_HOURS = 6;

const round1 = (x: number) => Math.round(x * 10) / 10;

function closeDate(store: StoreRec, now: Date): Date {
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");
  const hh = String(store.closeHour).padStart(2, "0");
  return new Date(`${yyyy}-${mm}-${dd}T${hh}:00:00${store.utcOffset}`);
}

export function buildStockStatus(
  store: StoreRec,
  sku: SkuRec,
  supplier: SupplierRec,
  onHand: number,
  pos: PosSummary,
  now: Date,
): StockStatus {
  const unitsPerDay = pos.window_days > 0 ? pos.units_sold / pos.window_days : 0;
  const perHour = unitsPerDay / 24;
  const hoursToStockout = perHour > 0 ? onHand / perHour : Infinity;
  const stockoutAt = isFinite(hoursToStockout)
    ? new Date(now.getTime() + hoursToStockout * 3_600_000)
    : null;
  const closesAt = closeDate(store, now);
  const emptyBeforeClose = stockoutAt ? stockoutAt < closesAt : false;

  const noSales = unitsPerDay === 0;
  const coverThresholdHours = supplier.lead_time_days * 24 + BUFFER_HOURS;
  const reorder = !noSales && hoursToStockout < coverThresholdHours;

  let recommendation: Recommendation;
  if (noSales) {
    recommendation = {
      action: "insufficient_data",
      reason: "no_recent_sales",
      suggested_quantity: null,
      rationale: "No sales in the window — depletion can't be projected; a human should decide.",
    };
  } else if (reorder) {
    const target = Math.ceil(unitsPerDay * (supplier.lead_time_days + SAFETY_DAYS));
    recommendation = {
      action: "reorder",
      suggested_quantity: Math.max(target - onHand, 0),
      rationale: `On-hand depletes in ~${round1(hoursToStockout)}h — under the ${supplier.lead_time_days}-day lead time + ${SAFETY_DAYS}-day buffer. Quantity covers projected demand across lead time + buffer.`,
    };
  } else {
    recommendation = {
      action: "hold",
      suggested_quantity: 0,
      rationale: `~${round1(hoursToStockout)}h of cover — comfortably above the ${supplier.lead_time_days}-day lead time.`,
    };
  }

  return {
    store: { store_id: store.store_id, name: store.name },
    sku: { sku: sku.sku, name: sku.name },
    on_hand: onHand,
    as_of: now.toISOString(),
    sell_through: noSales ? null : { units_per_day: round1(unitsPerDay), window_days: pos.window_days, last_24h_units: pos.last_24h },
    projection: {
      hours_to_stockout: isFinite(hoursToStockout) ? round1(hoursToStockout) : null,
      projected_stockout_at: stockoutAt ? stockoutAt.toISOString() : null,
      store_closes_at: closesAt.toISOString(),
      empty_before_close: emptyBeforeClose,
    },
    supplier: { name: supplier.name, lead_time_days: supplier.lead_time_days },
    recommendation,
  };
}
