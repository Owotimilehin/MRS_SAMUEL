import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Hono } from "hono";
import { v4 as uuid } from "uuid";
import { and, eq } from "drizzle-orm";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  auditLog,
  branch,
  discountRule,
  product,
  productPrice,
  productVariant,
  saleOrder,
  saleOrderItem,
  stockLedger,
  type DbClient,
} from "@ms/db";
import { authOwner, makeTestApp, seedUser } from "./helpers.js";

/**
 * Discount rules (website updates Dec 2026, track C): the owner's rules, the
 * public list, the discount stored on a storefront order and charged at OPay,
 * the cart preview, editing an order's items, refunds and reports.
 * OPay is the fake cashier every integration test gets; this file also records
 * the amount each cashier/create asked for.
 */
type Rule = typeof discountRule.$inferSelect;
type Placed = { data: { id: string; order_number: string; total_ngn: number; discount_ngn: number; discount_label: string | null } };

const PHONE = "+2348025557777";
const opayAmountsNgn: number[] = [];

describe("discount rules", () => {
  let container: StartedPostgreSqlContainer;
  let app: Hono;
  let db: DbClient;
  let owner: Record<string, string>;
  let admin: Record<string, string>;
  let granted: Record<string, string>;
  let branchId: string;
  let productId: string;
  // 330ml ₦2,000 and 650ml ₦3,000, plenty in stock at the online branch.
  let v330: string;
  let v650: string;
  let realFetch: typeof fetch;

  const call = (who: Record<string, string> | null, method: string, path: string, body?: unknown) =>
    app.request(`/v1${path}`, {
      method,
      headers: {
        ...(who ?? {}),
        "idempotency-key": uuid(),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  async function login(email: string): Promise<Record<string, string>> {
    const res = await app.request("/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "userpassword123" }),
    });
    if (!res.ok) throw new Error(`login failed ${res.status}`);
    return { cookie: res.headers.get("set-cookie") ?? "" };
  }

  /** Only these rules are live (every earlier rule is soft-deleted first). */
  async function onlyRules(rules: Record<string, unknown>[]): Promise<Rule[]> {
    await db.update(discountRule).set({ deletedAt: new Date(), isActive: false });
    const out: Rule[] = [];
    for (const r of rules) {
      const res = await call(owner, "POST", "/discounts", r);
      expect(res.status).toBe(201);
      out.push(((await res.json()) as { data: Rule }).data);
    }
    return out;
  }

  async function placeOrder(items: { variant_id: string; quantity: number }[]): Promise<Placed["data"]> {
    const res = await call(null, "POST", "/public/orders", {
      branch_id: branchId,
      delivery_fee_ngn: 0,
      customer: { name: "Discount Customer", phone: PHONE, address: "4 Test Road, Yaba, Lagos" },
      items,
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as Placed).data;
  }

  const orderRow = async (id: string) => (await db.select().from(saleOrder).where(eq(saleOrder.id, id)))[0]!;

  beforeAll(async () => {
    const t = await makeTestApp();
    ({ app, db, container } = t);
    realFetch = globalThis.fetch;
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/cashier/create") && init?.body) {
        const b = JSON.parse(String(init.body)) as { amount: { total: number } };
        opayAmountsNgn.push(b.amount.total / 100);
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const [br] = await db.insert(branch).values({ name: "Online Shop", code: "DSC", isOnlineDefault: true }).returning();
    branchId = br!.id;
    const [p] = await db.insert(product).values({ name: "Discount Juice", slug: "discount-juice", category: "regular" }).returning();
    productId = p!.id;
    for (const [size, price] of [
      [330, 2000],
      [650, 3000],
    ] as const) {
      const [v] = await db.insert(productVariant).values({ productId, sizeMl: size, sku: `dj-${size}` }).returning();
      await db.insert(productPrice).values({ productId, variantId: v!.id, priceNgn: price });
      await db.insert(stockLedger).values({ locationType: "branch", locationId: branchId, productId, variantId: v!.id, delta: 500, sourceType: "opening_balance", sourceId: uuid() });
      if (size === 330) v330 = v!.id;
      else v650 = v!.id;
    }

    owner = await authOwner(app);
    await seedUser(db, { email: "admin@example.com", role: "admin" });
    await seedUser(db, { email: "granted@example.com", role: "admin", granted: ["discounts.manage"] });
    admin = await login("admin@example.com");
    granted = await login("granted@example.com");
  }, 120_000);

  afterAll(async () => {
    globalThis.fetch = realFetch;
    await container.stop();
  });

  // ── The owner's screen ──────────────────────────────────────────────────

  it("only discounts.manage may list or change rules (owner by default; admin only when granted)", async () => {
    const body = { name: "Bulk 5% off", kind: "percent", min_bottles: 3, percent_off: 5 };
    expect((await call(admin, "GET", "/discounts")).status).toBe(403);
    expect((await call(admin, "POST", "/discounts", body)).status).toBe(403);
    expect((await call(null, "GET", "/discounts")).status).toBe(401);

    const made = await call(granted, "POST", "/discounts", body);
    expect(made.status).toBe(201);
    const rule = ((await made.json()) as { data: Rule }).data;
    expect((await call(admin, "PATCH", `/discounts/${rule.id}`, { is_active: false })).status).toBe(403);
    expect((await call(admin, "DELETE", `/discounts/${rule.id}`)).status).toBe(403);
    expect((await call(owner, "GET", "/discounts")).status).toBe(200);
  });

  it("create, edit, switch off and delete; every write is audited; the till switch cannot be set", async () => {
    const res = await call(owner, "POST", "/discounts", {
      name: "Buy 6 get 1 free",
      kind: "free_bottle",
      min_bottles: 6,
      free_bottles: 1,
      percent_off: 50, // not for this kind: dropped
      applies_chat: false,
      applies_till: true, // ignored until the new till ships
    });
    expect(res.status).toBe(201);
    const rule = ((await res.json()) as { data: Rule }).data;
    expect(rule).toMatchObject({ kind: "free_bottle", freeBottles: 1, percentOff: null, appliesOnline: true, appliesChat: false, appliesTill: false, isActive: true });
    expect(rule.createdByUserId).not.toBeNull();

    const edited = await call(owner, "PATCH", `/discounts/${rule.id}`, { kind: "amount", amount_off_ngn: 1500, applies_chat: true });
    expect(edited.status).toBe(200);
    expect(((await edited.json()) as { data: Rule }).data).toMatchObject({ kind: "amount", amountOffNgn: 1500, freeBottles: null, appliesChat: true });

    const off = await call(owner, "PATCH", `/discounts/${rule.id}`, { is_active: false });
    expect(((await off.json()) as { data: Rule }).data.isActive).toBe(false);

    expect((await call(owner, "DELETE", `/discounts/${rule.id}`)).status).toBe(200);
    const list = ((await (await call(owner, "GET", "/discounts")).json()) as { data: Rule[] }).data;
    expect(list.find((r) => r.id === rule.id)).toBeUndefined();
    const [row] = await db.select().from(discountRule).where(eq(discountRule.id, rule.id));
    expect(row!.deletedAt).not.toBeNull(); // soft delete: orders can still point at it
    expect((await call(owner, "DELETE", `/discounts/${rule.id}`)).status).toBe(404);

    const actions = (await db.select().from(auditLog).where(and(eq(auditLog.entityType, "discount_rule"), eq(auditLog.entityId, rule.id)))).map((a) => a.action);
    expect(actions.sort()).toEqual(["discount_rule.create", "discount_rule.delete", "discount_rule.update", "discount_rule.update"]);
  });

  it("refuses a rule that makes no sense, in plain words", async () => {
    const bad = [
      { name: "No amount", kind: "amount", min_bottles: 2 },
      { name: "Too many free", kind: "free_bottle", min_bottles: 2, free_bottles: 3 },
      { name: "Backwards", kind: "percent", min_bottles: 2, percent_off: 5, starts_at: "2026-12-10T00:00:00Z", ends_at: "2026-12-01T00:00:00Z" },
    ];
    for (const b of bad) {
      const res = await call(owner, "POST", "/discounts", b);
      expect(res.status).toBe(422);
    }
    expect((await call(owner, "POST", "/discounts", { name: "x", kind: "percent", min_bottles: 0, percent_off: 5 })).status).toBe(400);
  });

  // ── Public list ─────────────────────────────────────────────────────────

  it("GET /public/discounts lists only switched-on website rules that have not ended", async () => {
    const [live, , , , future] = await onlyRules([
      { name: "Live", kind: "percent", min_bottles: 3, percent_off: 5 },
      { name: "Off", kind: "percent", min_bottles: 3, percent_off: 5, is_active: false },
      { name: "Chat only", kind: "percent", min_bottles: 3, percent_off: 5, applies_online: false },
      { name: "Ended", kind: "percent", min_bottles: 3, percent_off: 5, starts_at: "2026-01-01T00:00:00Z", ends_at: "2026-02-01T00:00:00Z" },
      { name: "Starts later", kind: "amount", min_bottles: 4, amount_off_ngn: 500, starts_at: "2099-01-01T00:00:00Z" },
    ]);
    const res = await call(null, "GET", "/public/discounts");
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: Array<Record<string, unknown>> };
    expect(data.map((r) => r["name"])).toEqual(["Live", "Starts later"]);
    expect(data[0]).toEqual({
      id: live!.id,
      name: "Live",
      kind: "percent",
      min_bottles: 3,
      percent_off: 5,
      amount_off_ngn: null,
      free_bottles: null,
      starts_at: null,
      ends_at: null,
      created_at: live!.createdAt,
    });
    // Not started yet: listed with its date so the storefront can wait for it, but no order gets it.
    expect(data[1]!["starts_at"]).toBe(new Date("2099-01-01T00:00:00Z").toISOString());
    expect(future).toBeDefined();
  });

  // ── Orders ──────────────────────────────────────────────────────────────

  it("percent: stored columns, total and the amount sent to OPay are all after the discount", async () => {
    const [rule] = await onlyRules([{ name: "Bulk 5% off", kind: "percent", min_bottles: 3, percent_off: 5 }]);
    const before = opayAmountsNgn.length;
    // 2 x 2,000 + 1 x 3,000 = 7,000; 5% = 350.
    const placed = await placeOrder([
      { variant_id: v330, quantity: 2 },
      { variant_id: v650, quantity: 1 },
    ]);
    expect(placed).toMatchObject({ total_ngn: 6650, discount_ngn: 350, discount_label: "Bulk 5% off" });
    expect(await orderRow(placed.id)).toMatchObject({ subtotalNgn: 7000, discountNgn: 350, discountRuleId: rule!.id, discountLabel: "Bulk 5% off", deliveryFeeNgn: 0, totalNgn: 6650 });
    expect(opayAmountsNgn.slice(before)).toEqual([6650]);

    // The tracking page shows the discount; "pay again" charges the same discounted total.
    const track = await call(null, "GET", `/public/orders/${placed.order_number}?phone=${encodeURIComponent(PHONE)}`);
    expect(((await track.json()) as { data: Record<string, unknown> }).data).toMatchObject({ subtotal_ngn: 7000, discount_ngn: 350, discount_label: "Bulk 5% off", total_ngn: 6650 });
    const again = await call(null, "POST", `/public/orders/${placed.order_number}/opay-session?phone=${encodeURIComponent(PHONE)}`);
    expect(again.status).toBe(200);
    expect(opayAmountsNgn.slice(before)).toEqual([6650, 6650]);
  });

  it("amount: takes the fixed naira off", async () => {
    await onlyRules([{ name: "₦1,000 off 4+", kind: "amount", min_bottles: 4, amount_off_ngn: 1000 }]);
    const placed = await placeOrder([{ variant_id: v330, quantity: 4 }]);
    expect(await orderRow(placed.id)).toMatchObject({ subtotalNgn: 8000, discountNgn: 1000, totalNgn: 7000 });
  });

  it("free_bottle: the cheapest bottle is free", async () => {
    await onlyRules([{ name: "Buy 3 get the cheapest free", kind: "free_bottle", min_bottles: 3, free_bottles: 1 }]);
    const placed = await placeOrder([
      { variant_id: v650, quantity: 2 },
      { variant_id: v330, quantity: 1 },
    ]);
    expect(await orderRow(placed.id)).toMatchObject({ subtotalNgn: 8000, discountNgn: 2000, totalNgn: 6000, discountLabel: "Buy 3 get the cheapest free" });
  });

  it("only the best rule applies; none when no rule fits", async () => {
    await onlyRules([
      { name: "5% off 3+", kind: "percent", min_bottles: 3, percent_off: 5 },
      { name: "₦1,500 off 3+", kind: "amount", min_bottles: 3, amount_off_ngn: 1500 },
      { name: "Chat only", kind: "amount", min_bottles: 1, amount_off_ngn: 5000, applies_online: false },
      { name: "Not yet", kind: "amount", min_bottles: 1, amount_off_ngn: 5000, starts_at: "2099-01-01T00:00:00Z" },
    ]);
    const best = await placeOrder([{ variant_id: v330, quantity: 3 }]);
    expect(await orderRow(best.id)).toMatchObject({ subtotalNgn: 6000, discountNgn: 1500, discountLabel: "₦1,500 off 3+", totalNgn: 4500 });

    const before = opayAmountsNgn.length;
    const none = await placeOrder([{ variant_id: v330, quantity: 2 }]);
    expect(await orderRow(none.id)).toMatchObject({ subtotalNgn: 4000, discountNgn: 0, discountRuleId: null, discountLabel: null, totalNgn: 4000 });
    expect(opayAmountsNgn.slice(before)).toEqual([4000]);

    // The owner's alert carries the discount.
    const { outboxEvent } = await import("@ms/db");
    const events = (await db.select().from(outboxEvent).where(eq(outboxEvent.eventType, "sale.online_placed"))).filter((e) => e.payload["sale_order_id"] === best.id);
    expect(events[0]!.payload).toMatchObject({ total_ngn: 4500, discount_ngn: 1500, discount_label: "₦1,500 off 3+" });
  });

  it("the public cart shows the same discount checkout will charge", async () => {
    await onlyRules([{ name: "Bulk 5% off", kind: "percent", min_bottles: 3, percent_off: 5 }]);
    const res = await call(null, "POST", "/public/cart/lines", { variant_id: v650, quantity: 3 });
    const { data } = (await res.json()) as { data: { subtotal_ngn: number; discount_ngn: number; discount_label: string | null } };
    expect(data).toMatchObject({ subtotal_ngn: 9000, discount_ngn: 450, discount_label: "Bulk 5% off" });
  });

  // ── After the order ─────────────────────────────────────────────────────

  it("editing items re-prices the granted rule, and drops it below the rule's bottle count", async () => {
    const [rule] = await onlyRules([{ name: "Bulk 10% off", kind: "percent", min_bottles: 3, percent_off: 10 }]);
    const placed = await placeOrder([{ variant_id: v330, quantity: 3 }]); // 6,000 - 600
    // Switching the rule off later must not take the discount from an order that has it.
    await call(owner, "PATCH", `/discounts/${rule!.id}`, { is_active: false });

    const more = await call(owner, "PATCH", `/branches/${branchId}/sales/${placed.id}/items`, {
      items: [{ productId, variantId: v330, quantity: 4 }],
    });
    expect(more.status).toBe(200);
    expect(await orderRow(placed.id)).toMatchObject({ subtotalNgn: 8000, discountNgn: 800, discountRuleId: rule!.id, totalNgn: 7200 });

    const detail = ((await (await call(owner, "GET", `/branches/${branchId}/sales/${placed.id}`)).json()) as { data: { discountRule: { id: string } | null } }).data;
    expect(detail.discountRule?.id).toBe(rule!.id);

    const fewer = await call(owner, "PATCH", `/branches/${branchId}/sales/${placed.id}/items`, {
      items: [{ productId, variantId: v330, quantity: 2 }],
    });
    expect(fewer.status).toBe(200);
    expect(await orderRow(placed.id)).toMatchObject({ subtotalNgn: 4000, discountNgn: 0, discountRuleId: null, discountLabel: null, totalNgn: 4000 });
  });

  it("a refund on a discounted order is what the bottles really cost, and never more than was paid", async () => {
    await onlyRules([{ name: "Buy 2 get 1 free", kind: "free_bottle", min_bottles: 2, free_bottles: 1 }]);
    const placed = await placeOrder([{ variant_id: v330, quantity: 3 }]); // 6,000 - 2,000 = 4,000 paid
    await db.update(saleOrder).set({ status: "paid", paymentStatus: "paid" }).where(eq(saleOrder.id, placed.id));
    const [line] = await db.select().from(saleOrderItem).where(eq(saleOrderItem.saleOrderId, placed.id));

    const ret = (qty: number) =>
      call(owner, "POST", `/branches/${branchId}/returns`, {
        original_sale_order_id: placed.id,
        reason_category: "quality_issue", // held for approval: no stock or payment effects in this test
        refund_method: "transfer",
        items: [{ sale_order_item_id: line!.id, quantity_returned: qty, disposition: "restocked" }],
      });
    const first = await ret(2);
    expect(first.status).toBe(201);
    // Each bottle cost 2,000 x 4,000 / 6,000 = 1,333 after the discount.
    expect(((await first.json()) as { data: { refundAmountNgn: number } }).data.refundAmountNgn).toBe(2666);
    const last = await ret(1);
    expect(((await last.json()) as { data: { refundAmountNgn: number } }).data.refundAmountNgn).toBe(1333);
    // All three bottles back: 3,999, never above the 4,000 paid.
  });

  it("reports count product revenue net of the discount", async () => {
    await onlyRules([{ name: "Bulk 5% off", kind: "percent", min_bottles: 3, percent_off: 5 }]);
    // A fresh product so earlier orders do not mix in.
    const [p] = await db.insert(product).values({ name: "Report Juice", slug: "report-juice", category: "special" }).returning();
    const [v] = await db.insert(productVariant).values({ productId: p!.id, sizeMl: 330, sku: "rj-330" }).returning();
    await db.insert(productPrice).values({ productId: p!.id, variantId: v!.id, priceNgn: 2000 });
    await db.insert(stockLedger).values({ locationType: "branch", locationId: branchId, productId: p!.id, variantId: v!.id, delta: 50, sourceType: "opening_balance", sourceId: uuid() });
    const placed = await placeOrder([{ variant_id: v!.id, quantity: 4 }]); // 8,000 - 400
    await db.update(saleOrder).set({ status: "paid", paymentStatus: "paid" }).where(eq(saleOrder.id, placed.id));

    const top = ((await (await call(owner, "GET", "/reports/top-products?limit=50")).json()) as { data: Array<{ product_id: string; revenue_ngn: number }> }).data;
    expect(top.find((r) => r.product_id === p!.id)?.revenue_ngn).toBe(7600);

    const today = new Date();
    const d = (offset: number) => new Date(today.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
    const daily = ((await (await call(owner, "GET", `/reports/daily?from=${d(-1)}&to=${d(1)}`)).json()) as {
      data: { revenue_ngn: number; product_sales_ngn: number; delivery_fees_ngn: number; discounts_ngn: number; other_adjustments_ngn: number };
    }).data;
    expect(daily.discounts_ngn).toBeGreaterThanOrEqual(400);
    // The footer still balances with product sales net of discounts.
    expect(daily.product_sales_ngn + daily.delivery_fees_ngn + daily.other_adjustments_ngn).toBe(daily.revenue_ngn);
  });
});
