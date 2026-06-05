#!/usr/bin/env node
// Korral × Duvo — StoreLink MCP server.
// Exposes the six agent-facing tools from the README over stdio. StoreLink calls
// are stubbed; the tool surface, composition, error contract, observability, and
// secret handling are real.
//
// Each handler is wrapped in withSpan() → one JSON debug span per call to STDERR
// (for the FDE), and emits a plain-language audit event (for the buyer). STDOUT
// is the MCP protocol channel and is never written to by logs.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  StoreLink,
  StoreNotProvisionedError,
  UpstreamAuthError,
  TransientError,
} from "./storelink.js";
import { withSpan, createAuditSink, auditEvents } from "./observability.js";

const storelink = new StoreLink();
const audit = createAuditSink(); // HttpAuditSink if KORRAL_AUDIT_URL set, else stderr fallback
const server = new McpServer({ name: "korral-storelink-mcp", version: "0.1.0" });

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const ok = (data: unknown): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
});
const fail = (error: string, message: string, store_id?: string): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify({ error, store_id, message }, null, 2) }],
  isError: true,
});

// Map a thrown error to its error-contract code (used by both the span and the audit failure event).
function classify(err: unknown): string {
  if (err instanceof StoreNotProvisionedError) return "store_not_provisioned";
  if (err instanceof UpstreamAuthError) return "upstream_auth_failed";
  if (err instanceof TransientError) return "upstream_unavailable";
  return "internal_error";
}
const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function mapError(err: unknown): ToolResult {
  if (err instanceof StoreNotProvisionedError)
    return fail("store_not_provisioned", "No StoreLink key for that store — Korral IT must provision one before Duvo can access it. (This does not confirm whether the store exists.)", err.storeId);
  if (err instanceof UpstreamAuthError)
    return fail("upstream_auth_failed", "StoreLink rejected the store key even after reloading it — likely a broken rotation. Korral IT should check.", err.storeId);
  if (err instanceof TransientError)
    return fail("upstream_unavailable", "StoreLink is unreachable after 3 attempts — no recommendation possible on stale data. Try again shortly.", err.storeId);
  return fail("internal_error", errMessage(err));
}

server.registerTool(
  "find_stores",
  {
    title: "Find stores",
    description:
      "List or search the stores Duvo is provisioned for. Resolves a human name or region to a store_id. Returns store_id paired with display name, region, local timezone, and today's closing time.",
    inputSchema: {
      query: z.string().optional().describe("Name or region fragment, e.g. 'Porto'. Omit to list all provisioned stores."),
    },
  },
  async ({ query }) => {
    try {
      const stores = await withSpan("find_stores", { query }, () => storelink.findStores(query), classify);
      return ok({ stores });
    } catch (e) { return mapError(e); }
  },
);

server.registerTool(
  "find_skus",
  {
    title: "Find SKUs",
    description:
      "Search the SKU catalogue by name or category. Resolves a product name (e.g. 'oat milk') to a sku. Returns sku, name, category, and supplier name.",
    inputSchema: {
      query: z.string().describe("Product name fragment, e.g. 'oat milk'."),
      category: z.string().optional().describe("Optional category filter, e.g. 'Plant Milk'."),
    },
  },
  async ({ query, category }) => {
    try {
      const skus = await withSpan("find_skus", { query, category }, async () => storelink.findSkus(query, category), classify);
      return ok({ skus });
    } catch (e) { return mapError(e); }
  },
);

server.registerTool(
  "scan_store",
  {
    title: "Scan store",
    description:
      "Triage one store: sweep its on-hand SKUs (optionally one category) and return the at-risk ones, each already composed with stock status and a reorder recommendation. The detective work, done server-side. Returns a summary, the at-risk lines, and any SKUs that couldn't be assessed — coverage gaps are reported, never silently dropped. Start here when a buyer says 'check the Porto store'.",
    inputSchema: {
      store_id: z.string().describe("Store id, e.g. 'ST-014' (resolve via find_stores)."),
      category: z.string().optional().describe("Optional category to scope the sweep, e.g. 'Plant Milk'."),
    },
  },
  async ({ store_id, category }) => {
    let trace_id: string | undefined;
    try {
      const result = await withSpan("scan_store", { store_id, category }, async (span) => {
        trace_id = span.trace_id;
        span.setStore(store_id);
        return storelink.scanStore(store_id, category);
      }, classify);
      await audit.emit(auditEvents.storeScanned({
        store_id, store_name: result.store.name, category,
        at_risk: result.summary.at_risk, assessed: result.summary.skus_assessed,
        not_assessed: result.summary.not_assessed, trace_id,
      }));
      if (result.not_assessed.length > 0) {
        await audit.emit(auditEvents.coverageGap({
          store_id, store_name: result.store.name,
          not_assessed: result.not_assessed, assessed: result.summary.skus_assessed, trace_id,
        }));
      }
      return ok(result);
    } catch (e) {
      await audit.emit(auditEvents.failure({ tool: "scan_store", error_code: classify(e), message: errMessage(e), store_id, trace_id }));
      return mapError(e);
    }
  },
);

server.registerTool(
  "get_stock_status",
  {
    title: "Get stock status",
    description:
      "Single-SKU drill-down for one (store, sku): on-hand, recent sell-through velocity (incl. last-24h units), projected stockout time vs. store close, supplier lead time, and a reorder recommendation with rationale. Use this to investigate one product; use scan_store to triage a whole store.",
    inputSchema: {
      store_id: z.string().describe("Store id, e.g. 'ST-014' (resolve via find_stores)."),
      sku: z.string().describe("SKU code (resolve via find_skus)."),
    },
  },
  async ({ store_id, sku }) => {
    let trace_id: string | undefined;
    try {
      const result = await withSpan("get_stock_status", { store_id, sku }, async (span) => {
        trace_id = span.trace_id;
        span.setStore(store_id);
        return storelink.stockStatus(store_id, sku);
      }, classify);
      await audit.emit(auditEvents.stockChecked({
        store_id, store_name: result.store.name, sku, sku_name: result.sku.name,
        action: result.recommendation.action, suggested_quantity: result.recommendation.suggested_quantity, trace_id,
      }));
      return ok(result);
    } catch (e) {
      await audit.emit(auditEvents.failure({ tool: "get_stock_status", error_code: classify(e), message: errMessage(e), store_id, trace_id }));
      return mapError(e);
    }
  },
);

server.registerTool(
  "raise_replenishment",
  {
    title: "Raise replenishment order",
    description:
      "Create a replenishment order. The only tool with a side effect — state an explicit quantity (do not auto-derive), and confirm the order with the operator before calling. Idempotent via idempotency_key: a retried call with the same key returns the existing order instead of duplicating it.",
    inputSchema: {
      store_id: z.string().describe("Store id."),
      sku: z.string().describe("SKU code."),
      quantity: z.number().int().positive().describe("Units to order. State explicitly."),
      need_by: z.string().optional().describe("Optional ISO date the stock is needed by."),
      reason: z.string().optional().describe("Optional short reason, surfaced in the audit log."),
      idempotency_key: z.string().optional().describe("Optional key to make retries safe."),
    },
  },
  async (args) => {
    let trace_id: string | undefined;
    try {
      const order = await withSpan("raise_replenishment", args, async (span) => {
        trace_id = span.trace_id;
        span.setStore(args.store_id);
        return storelink.raiseReplenishment(args);
      }, classify);
      await audit.emit(auditEvents.orderRaised({
        store_id: order.store_id, store_name: order.store_id, order_id: order.order_id,
        sku: order.sku, sku_name: order.sku, quantity: order.quantity, trace_id,
      }));
      return ok(order);
    } catch (e) {
      await audit.emit(auditEvents.failure({ tool: "raise_replenishment", error_code: classify(e), message: errMessage(e), store_id: args.store_id, trace_id }));
      return mapError(e);
    }
  },
);

server.registerTool(
  "get_replenishment",
  {
    title: "Get replenishment status",
    description: "Check the status and ETA of a replenishment order raised earlier.",
    inputSchema: {
      store_id: z.string().describe("Store id."),
      order_id: z.string().describe("Order id from raise_replenishment, e.g. 'RPL-88231'."),
    },
  },
  async ({ store_id, order_id }) => {
    let trace_id: string | undefined;
    try {
      const status = await withSpan("get_replenishment", { store_id, order_id }, async (span) => {
        trace_id = span.trace_id;
        span.setStore(store_id);
        return storelink.getReplenishment(store_id, order_id);
      }, classify);
      await audit.emit(auditEvents.orderChecked({
        store_id, order_id: status.order_id, status: status.status, expected_delivery: status.expected_delivery, trace_id,
      }));
      return ok(status);
    } catch (e) {
      await audit.emit(auditEvents.failure({ tool: "get_replenishment", error_code: classify(e), message: errMessage(e), store_id, trace_id }));
      return mapError(e);
    }
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("korral-storelink-mcp running on stdio");
