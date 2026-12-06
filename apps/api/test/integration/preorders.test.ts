import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { v4 as uuid } from "uuid";
import { setupTestDb, seedOwner, loginAs } from "./helpers.js";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";

/**
 * Workstream D Task 2 — Preorder-aware order creation.
 *
 * Rules under test (updated for the December 2026 website stock rule, which
 * removed the automatic paid pre-order):
 *  - An online line with nothing at the shop and nothing at a factory is
 *    refused (409 out_of_stock) whether or not the size is `preorder_only`;
 *    no order and no reservation are written. (Factory-backed orders are
 *    covered in online-stock-rule.test.ts.)
 *  - An in-stock normal order (stock >= qty) behaves exactly as before:
 *    `is_preorder=false`, a stock_reservation row exists.
 *  - The till is unchanged.
 *
 * Stock is seeded directly via `stock_ledger` rows to avoid the production-run
 * pipeline (which requires variant + bottle material from migration 0032+).
 */
describe("Preorder-aware order creation", () => {
  let container: StartedPostgreSqlContainer;
  let baseUrl: string;
  let cookies: string;
  let server: ReturnType<typeof serve>;
  let branchId: string;
  /** Product whose 330ml variant will be flagged preorder_only */
  let preorderProductId: string;
  /** Variant id of the preorder_only variant */
  let preorderVariantId: string;
  /** Product whose variants are NOT preorder_only but branch has 0 stock */
  let noStockProductId: string;
  /** Variant id of the no-stock variant */
  let noStockVariantId: string;
  /** Product with real stock — standard path */
  let inStockProductId: string;
  /** Variant id of the in-stock product */
  let inStockVariantId: string;

  let db: Awaited<ReturnType<typeof setupTestDb>>["db"];

  beforeAll(async () => {
    const tdb = await setupTestDb();
    container = tdb.container;
    db = tdb.db;
    await seedOwner(tdb.db);
    const { buildApp } = await import("../../src/test-app.js");
    server = serve({ fetch: buildApp().fetch, port: 0 });
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://localhost:${addr.port}`;
    cookies = await loginAs(baseUrl, "owner@example.com", "ownerpassword123");

    // Create a branch (no delivery zones needed — delivery_fee_ngn stays 0).
    const bRes = await fetch(`${baseUrl}/v1/branches`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookies, "idempotency-key": uuid() },
      body: JSON.stringify({ name: "Preorder Branch", code: "PRB" }),
    });
    branchId = ((await bRes.json()) as { data: { id: string } }).data.id;

    // Open a shift so the till-path sale-creation gate (test (d)) is satisfied.
    const today = new Date().toISOString().slice(0, 10);
    await fetch(`${baseUrl}/v1/branches/${branchId}/shift-open`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookies, "idempotency-key": uuid() },
      body: JSON.stringify({ business_date: today, stock_counts: [] }),
    });

    const { productVariant, stockLedger } = await import("@ms/db");
    const { eq } = await import("drizzle-orm");

    // ── Product A: preorder_only ──────────────────────────────────────────
    const pARes = await fetch(`${baseUrl}/v1/products`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookies, "idempotency-key": uuid() },
      body: JSON.stringify({
        name: "Preorder Sunrise",
        slug: "preorder-sunrise",
        category: "regular",
        initial_price_ngn: 1800,
      }),
    });
    preorderProductId = ((await pARes.json()) as { data: { id: string } }).data.id;

    // The API creates a default variant. Grab it and flip preorder_only=true.
    const [varA] = await tdb.db
      .select()
      .from(productVariant)
      .where(eq(productVariant.productId, preorderProductId));
    if (!varA) throw new Error("variant A not found");
    preorderVariantId = varA.id;
    await tdb.db
      .update(productVariant)
      .set({ preorderOnly: true })
      .where(eq(productVariant.id, preorderVariantId));
    // No stock — branch has 0 for this product.

    // ── Product B: NOT preorder_only, 0 branch stock ──────────────────────
    const pBRes = await fetch(`${baseUrl}/v1/products`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookies, "idempotency-key": uuid() },
      body: JSON.stringify({
        name: "No Stock Mango",
        slug: "no-stock-mango",
        category: "regular",
        initial_price_ngn: 2200,
      }),
    });
    noStockProductId = ((await pBRes.json()) as { data: { id: string } }).data.id;

    const [varB] = await tdb.db
      .select()
      .from(productVariant)
      .where(eq(productVariant.productId, noStockProductId));
    if (!varB) throw new Error("variant B not found");
    noStockVariantId = varB.id;
    // preorder_only stays false; stock stays at 0.

    // ── Product C: in-stock normal product ────────────────────────────────
    const pCRes = await fetch(`${baseUrl}/v1/products`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookies, "idempotency-key": uuid() },
      body: JSON.stringify({
        name: "In Stock Guava",
        slug: "in-stock-guava",
        category: "regular",
        initial_price_ngn: 2500,
      }),
    });
    inStockProductId = ((await pCRes.json()) as { data: { id: string } }).data.id;

    const [varC] = await tdb.db
      .select()
      .from(productVariant)
      .where(eq(productVariant.productId, inStockProductId));
    if (!varC) throw new Error("variant C not found");
    inStockVariantId = varC.id;

    // Seed 10 bottles directly into the branch stock_ledger.
    // This bypasses the production-run pipeline (which requires bottle materials
    // from migration 0032+) while still exercising the real availability query.
    await tdb.db.insert(stockLedger).values({
      locationType: "branch",
      locationId: branchId,
      productId: inStockProductId,
      variantId: inStockVariantId,
      delta: 10,
      sourceType: "adjustment",
      sourceId: inStockProductId, // arbitrary stable UUID
      note: "Test seed — in-stock product for preorder tests",
    });
  }, 90_000);

  afterAll(async () => {
    server.close();
    await container.stop();
  });

  async function placeRefused(phone: string, item: { variant_id: string; product_id: string }) {
    const { saleOrder, customer } = await import("@ms/db");
    const { eq } = await import("drizzle-orm");
    const res = await fetch(`${baseUrl}/v1/public/orders`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": uuid() },
      body: JSON.stringify({
        branch_id: branchId,
        delivery_fee_ngn: 0,
        customer: { name: "Sold Out Customer", phone, address: "1 Sold Out Lane" },
        items: [{ ...item, quantity: 1 }],
      }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string; details: { lines: Array<{ variant_id: string; wanted: number; available: number }> } } };
    expect(body.error.code).toBe("out_of_stock");
    expect(body.error.details.lines).toEqual([
      expect.objectContaining({ variant_id: item.variant_id, wanted: 1, available: 0 }),
    ]);
    // Nothing was saved: the transaction rolled back (no order for this customer).
    const orders = await db
      .select({ id: saleOrder.id })
      .from(saleOrder)
      .innerJoin(customer, eq(customer.id, saleOrder.customerId))
      .where(eq(customer.phone, phone));
    expect(orders).toHaveLength(0);
  }

  // ── (a) preorder_only variant with 0 stock ────────────────────────────────
  it("(a) preorder_only variant with nothing at the shop or a factory is refused (409 out_of_stock)", async () => {
    await placeRefused("+2348031110001", { variant_id: preorderVariantId, product_id: preorderProductId });
  });

  // ── (b) out-of-stock normal item is refused, not turned into a preorder ───
  it("(b) out-of-stock normal item is refused (409 out_of_stock), no automatic pre-order", async () => {
    await placeRefused("+2348031110002", { variant_id: noStockVariantId, product_id: noStockProductId });
  });

  // ── (d) till: in-stock preorder_only line is an instant sale ────────────
  it("till: an in-stock preorder_only (330ml) line is an instant sale, not forced to preorder", async () => {
    // preorderProductId/preorderVariantId is the 330ml preorder_only variant.
    // Seed stock so it CAN be handed over at the counter.
    const { stockLedger } = await import("@ms/db");
    await db.insert(stockLedger).values({
      locationType: "branch",
      locationId: branchId,
      productId: preorderProductId,
      variantId: preorderVariantId,
      delta: 10,
      sourceType: "adjustment",
      sourceId: uuid(),
    });

    const res = await fetch(`${baseUrl}/v1/branches/${branchId}/sales`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookies, "idempotency-key": uuid() },
      body: JSON.stringify({
        channel: "walkup",
        payment_method: "cash",
        items: [{ variant_id: preorderVariantId, quantity: 1 }],
        created_at_local: new Date().toISOString(),
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { data: { isPreorder: boolean } };
    expect(body.data.isPreorder).toBe(false);
  });

  // ── (c) in-stock normal order: NOT a preorder, DOES reserve ──────────────
  it("(c) in-stock normal order is NOT a preorder and DOES create a reservation", async () => {
    const { saleOrder, stockReservation } = await import("@ms/db");
    const { eq } = await import("drizzle-orm");

    const res = await fetch(`${baseUrl}/v1/public/orders`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": uuid() },
      body: JSON.stringify({
        branch_id: branchId,
        delivery_fee_ngn: 0,
        customer: {
          name: "Normal Customer",
          phone: "+2348031110003",
          address: "3 In Stock Avenue",
        },
        items: [{ variant_id: inStockVariantId, product_id: inStockProductId, quantity: 2 }],
      }),
    });

    expect(res.status, "in-stock order should be 201").toBe(201);
    const body = (await res.json()) as { data: { id: string; order_number: string } };

    const [order] = await db.select().from(saleOrder).where(eq(saleOrder.id, body.data.id));
    expect(order, "order row must exist").toBeDefined();
    expect(order!.isPreorder, "in-stock order must NOT be a preorder").toBe(false);

    const reservations = await db
      .select()
      .from(stockReservation)
      .where(eq(stockReservation.saleOrderId, body.data.id));
    expect(reservations.length, "in-stock order must have at least one reservation").toBeGreaterThan(0);
  });
});
