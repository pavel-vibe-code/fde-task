// Stub StoreLink dataset. In production these are HTTP calls to StoreLink;
// here they're in-memory so the agent-facing surface can be exercised end-to-end.
import type { StoreRec, SkuRec, SupplierRec } from "./compute.js";

export const STORES: StoreRec[] = [
  { store_id: "ST-014", name: "Porto Baixa", region: "Porto", timezone: "Europe/Lisbon", utcOffset: "+01:00", closeHour: 21 },
  { store_id: "ST-021", name: "Lisboa Chiado", region: "Lisboa", timezone: "Europe/Lisbon", utcOffset: "+01:00", closeHour: 22 },
  { store_id: "ST-047", name: "Brno Královo Pole", region: "Brno", timezone: "Europe/Prague", utcOffset: "+02:00", closeHour: 20 },
  { store_id: "ST-102", name: "Praha Vinohrady", region: "Praha", timezone: "Europe/Prague", utcOffset: "+02:00", closeHour: 21 },
  // Exists in the chain but Duvo has NO key for it → demonstrates store_not_provisioned.
  { store_id: "ST-103", name: "Madrid Centro", region: "Madrid", timezone: "Europe/Madrid", utcOffset: "+02:00", closeHour: 22 },
];

export const SUPPLIERS: SupplierRec[] = [
  { supplier_id: "SUP-NORD", name: "Nordmjölk AB", lead_time_days: 2 },
  { supplier_id: "SUP-AVES", name: "Aves do Campo", lead_time_days: 1 },
  { supplier_id: "SUP-PAO", name: "Padaria Lusa", lead_time_days: 1 },
  { supplier_id: "SUP-MAD", name: "Madeta a.s.", lead_time_days: 2 },
];

export const SKUS: SkuRec[] = [
  { sku: "OATM-1L-ORG", name: "Organic Oat Milk 1L", category: "Plant Milk", supplier_id: "SUP-NORD" },
  { sku: "BRWN-EGG-12", name: "Free-Range Brown Eggs (12)", category: "Eggs", supplier_id: "SUP-AVES" },
  { sku: "SOUR-RYE-700", name: "Sourdough Rye 700g", category: "Bakery", supplier_id: "SUP-PAO" },
  { sku: "8847291", name: "Madeta Butter 250g", category: "Butter", supplier_id: "SUP-MAD" },
];

export const INVENTORY: { store_id: string; sku: string; on_hand: number }[] = [
  { store_id: "ST-014", sku: "OATM-1L-ORG", on_hand: 14 },
  { store_id: "ST-014", sku: "BRWN-EGG-12", on_hand: 90 },
  { store_id: "ST-014", sku: "SOUR-RYE-700", on_hand: 12 },
  { store_id: "ST-021", sku: "OATM-1L-ORG", on_hand: 60 },
  { store_id: "ST-021", sku: "BRWN-EGG-12", on_hand: 40 },
  { store_id: "ST-021", sku: "SOUR-RYE-700", on_hand: 30 },
  { store_id: "ST-047", sku: "8847291", on_hand: 5 },
  { store_id: "ST-102", sku: "8847291", on_hand: 12 },
];

// Aggregated recent sales (raw POS transactions are summarised server-side and
// never leave this layer — only the velocity is exposed).
export const POS: { store_id: string; sku: string; units_sold: number; window_days: number; last_24h: number }[] = [
  { store_id: "ST-014", sku: "OATM-1L-ORG", units_sold: 574, window_days: 14, last_24h: 41 },
  { store_id: "ST-014", sku: "BRWN-EGG-12", units_sold: 420, window_days: 14, last_24h: 30 },
  { store_id: "ST-014", sku: "SOUR-RYE-700", units_sold: 280, window_days: 14, last_24h: 20 },
  { store_id: "ST-021", sku: "OATM-1L-ORG", units_sold: 280, window_days: 14, last_24h: 20 },
  { store_id: "ST-021", sku: "BRWN-EGG-12", units_sold: 168, window_days: 14, last_24h: 12 },
  { store_id: "ST-021", sku: "SOUR-RYE-700", units_sold: 210, window_days: 14, last_24h: 15 },
  // Step-2 buyer task: Madeta butter "running empty" at 47 & 102.
  { store_id: "ST-047", sku: "8847291", units_sold: 196, window_days: 14, last_24h: 16 }, // on_hand 5 → 24h gap 11 (> 6 → order)
  { store_id: "ST-102", sku: "8847291", units_sold: 182, window_days: 14, last_24h: 15 }, // on_hand 12 → 24h gap 3 (≤ 6 → no order)
];

// Per-store keys Duvo holds. Real loading (GCP Secret Manager + weekly rotation)
// is Step 5; for now, defaults here, overridable via KORRAL_STORE_KEYS env.
export const KEYS: [string, string][] = [
  ["ST-014", "sk_st014_demo"],
  ["ST-021", "sk_st021_demo"],
  ["ST-047", "sk_st047_demo"],
  ["ST-102", "sk_st102_demo"],
];
