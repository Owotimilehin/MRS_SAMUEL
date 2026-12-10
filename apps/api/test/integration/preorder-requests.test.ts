/**
 * Pre-order requests (website updates, December 2026, track D): the whole
 * life cycle.
 *
 *   request   POST /v1/public/preorder-requests: a sale_order row in status
 *             'draft', payment pending, no reservation, no payment session, no
 *             stock check (a sold-out juice is fine). It shows in no list,
 *             report, queue or job. An out-of-season juice is refused, on the
 *             request and again on accept.
 *   accept    staff set the delivery date and how the customer is told. Same
 *             row, same order number: confirmed, is_preorder, pay by +48h,
 *             discount worked out again. Pays through the pay-again session.
 *   paid      lands in the existing pre-order fulfilment queue.
 *   decline   cancelled, never paid, nothing owed.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import type { Hono } from "hono";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { v4 as uuid } from "uuid";
import { and, eq, sql } from "drizzle-orm";
import {
  auditLog,
  branch,
  discountRule,
  factory,
  outboxEvent,
  payment,
  product,
  productPrice,
  productVariant,
  saleOrder,
  stockReservation,
  type DbClient,
} from "@ms/db";
import { onlineAvailableVariant } from "@ms/domain";
import { makeTestApp, authOwner, addBranchStock, addFactoryStock, seedUser } from "./helpers.js";
import { expireUnpaidOrders } from "../../../worker/src/jobs/expire-unpaid-orders.js";
import { queuePaymentReminders } from "../../../worker/src/jobs/unpaid-reminder.js";
import { sweepStuckPaymentOrders } from "../../../worker/src/jobs/payment-reconcile.js";

const LAGOS_OFFSET_MS = 3_600_000;
const lagosDate = (ms: number): string => new Date(ms + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
const inDays = (d: number): string => lagosDate(Date.now() + d * 86_400_000);

type Json = Record<string, unknown>;

describe("pre-order requests", () => {
  let app: Hono;
  let db: DbClient;
  let container: StartedPostgreSqlContainer;
  let owner: Record<string, string>;
  let branchId: string;
  let otherBranchId: string;
  let soldOut: { productId: string; v330: string; v650: string };
  let seasonal: { productId: string; v330: string; v650: string };
  let inStock: { productId: string; v330: string; v650: string };
  let phoneSeq = 0;
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    const t = await makeTestApp();
    ({ app, db, container } = t);
    owner = await authOwner(app);
    const [br] = await db
      .insert(branch)
      .values({ name: "Online Shop", code: `ONL-${Date.now()}`, isOnlineDefault: true })
      .returning();
    branchId = br!.id;
    const [other] = await db.insert(branch).values({ name: "Other Shop", code: `OTH-${Date.now()}` }).returning();
    otherBranchId = other!.id;
    await db.insert(factory).values({ name: "Main Factory" });

    soldOut = await juice("Sold Out Zobo");
    seasonal = await juice("Tropical Mango Request");
    await db.update(product).set({ isSeasonal: true, inSeason: false }).where(eq(product.id, seasonal.productId));
    inStock = await juice("Plenty Pineapple");
    await addBranchStock(db, { branchId, productId: inStock.productId, variantId: inStock.v330, qty: 50 });
  }, 120_000);

  afterAll(async () => {
    await container.stop();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A juice with a 330ml (₦2,000) and a 650ml (₦3,500) size. No stock anywhere. */
  async function juice(name: string): Promise<{ productId: string; v330: string; v650: string }> {
    const slug = `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${uuid().slice(0, 6)}`;
    const [p] = await db.insert(product).values({ name, slug, category: "regular" }).returning();
    const [a] = await db.insert(productVariant).values({ productId: p!.id, sizeMl: 330, sku: `${slug}-330` }).returning();
    const [b] = await db.insert(productVariant).values({ productId: p!.id, sizeMl: 650, sku: `${slug}-650` }).returning();
    await db.insert(productPrice).values([
      { productId: p!.id, variantId: a!.id, priceNgn: 2000 },
      { productId: p!.id, variantId: b!.id, priceNgn: 3500 },
    ]);
    return { productId: p!.id, v330: a!.id, v650: b!.id };
  }

  function nextPhone(): string {
    return `0803${String(7000000 + ++phoneSeq)}`;
  }

  async function sendRequest(
    items: Array<{ variant_id: string; quantity: number }>,
    over: Json = {},
    key: string = uuid(),
  ): Promise<{ res: Response; body: Json; phone: string }> {
    const phone = (over["phone"] as string | undefined) ?? nextPhone();
    const res = await app.request("/v1/public/preorder-requests", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({
        items,
        customer: { name: "Ada Request", phone, address: "4 Request Road, Lekki", email: "ada@example.com" },
        delivery_state: "Lagos",
        wanted_date: inDays(3),
        notes: "For a party",
        ...over,
      }),
    });
    return { res, body: (await res.json()) as Json, phone };
  }

  async function place(items: Array<{ variant_id: string; quantity: number }>) {
    const r = await sendRequest(items);
    expect(r.res.status).toBe(201);
    const data = r.body["data"] as { id: string; order_number: string; total_ngn: number };
    return { ...data, phone: r.phone };
  }

  const row = async (id: string) => (await db.select().from(saleOrder).where(eq(saleOrder.id, id)))[0]!;

  async function accept(id: string, body: Json = {}, headers = owner): Promise<Response> {
    return app.request(`/v1/preorder-requests/${id}/accept`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ delivery_date: inDays(4), notify_method: "manual", ...body }),
    });
  }

  async function decline(id: string, body: Json = {}, headers = owner): Promise<Response> {
    return app.request(`/v1/preorder-requests/${id}/decline`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  }

  async function track(orderNumber: string, phone: string): Promise<Json> {
    const res = await app.request(`/v1/public/orders/${orderNumber}?phone=${encodeURIComponent(phone)}`);
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: Json }).data;
  }

  async function salesListIds(branch: string): Promise<string[]> {
    const res = await app.request(`/v1/branches/${branch}/sales`, { headers: owner });
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: Array<{ id: string }> }).data.map((r) => r.id);
  }

  async function queueIds(): Promise<string[]> {
    const res = await app.request("/v1/online-orders/active", { headers: owner });
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: Array<{ id: string }> }).data.map((r) => r.id);
  }

  async function revenue(): Promise<{ gross: number; orders: number }> {
    const res = await app.request(`/v1/reports/revenue?from=${inDays(-1)}&to=${inDays(1)}`, { headers: owner });
    expect(res.status).toBe(200);
    const rows = ((await res.json()) as { data: Array<{ gross_ngn: number; orders: number }> }).data;
    return {
      gross: rows.reduce((s, r) => s + Number(r.gross_ngn), 0),
      orders: rows.reduce((s, r) => s + Number(r.orders), 0),
    };
  }

  /** Stub OPay: record what cashier/create was asked for; cashier/status answers `status`. */
  function stubOpay(status: "PENDING" | "SUCCESS", totalNgn = 0): { creates: Json[] } {
    const creates: Json[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url instanceof Request ? url.url : url);
        if (u.includes("/cashier/create")) {
          creates.push(JSON.parse(String(init?.body ?? "{}")) as Json);
          return new Response(
            JSON.stringify({ code: "00000", data: { cashierUrl: "https://sandboxcashier.opaycheckout.com/req", orderNo: "1" } }),
            { status: 200 },
          );
        }
        if (u.includes("/cashier/status")) {
          return new Response(
            JSON.stringify({
              code: "00000",
              data: { status, orderNo: "OPAY-REQ", amount: { total: totalNgn * 100, currency: "NGN" } },
            }),
            { status: 200 },
          );
        }
        return realFetch(url as Parameters<typeof realFetch>[0], init);
      }),
    );
    return { creates };
  }

  it("saves a request as a draft: sold-out juice included, no reservation, no payment session, no stock taken", async () => {
    const opay = stubOpay("PENDING");
    const before = await onlineAvailableVariant(db, { branchId, variantId: inStock.v330 });
    const r = await sendRequest([
      { variant_id: soldOut.v330, quantity: 2 },
      { variant_id: soldOut.v650, quantity: 1 },
      { variant_id: inStock.v330, quantity: 3 },
    ]);
    expect(r.res.status).toBe(201);
    const data = r.body["data"] as { id: string; order_number: string; preorder_request_status: string; total_ngn: number };
    expect(data.preorder_request_status).toBe("requested");
    expect(data.order_number).toMatch(/\S/);

    const o = await row(data.id);
    expect(o).toMatchObject({
      channel: "online",
      status: "draft",
      paymentStatus: "pending",
      isPreorder: false,
      isPreorderRequest: true,
      preorderRequestStatus: "requested",
      preorderWantedDate: inDays(3),
      branchId,
      subtotalNgn: 2 * 2000 + 3500 + 3 * 2000,
      deliveryFeeNgn: 0,
      paymentProvider: null,
      notes: "For a party",
    });
    expect(o.totalNgn).toBe(o.subtotalNgn - o.discountNgn);
    expect(await db.select().from(stockReservation).where(eq(stockReservation.saleOrderId, o.id))).toHaveLength(0);
    expect(opay.creates).toHaveLength(0);
    // A requested row does not count against what the website can sell.
    const after = await onlineAvailableVariant(db, { branchId, variantId: inStock.v330 });
    expect(after.available).toBe(before.available);

    // The owner is alerted with a request, not an order.
    const events = await db
      .select()
      .from(outboxEvent)
      .where(sql`${outboxEvent.payload}->>'sale_order_id' = ${o.id}`);
    expect(events.map((e) => e.eventType)).toEqual(["sale.preorder_requested"]);
    expect(events[0]!.payload).toMatchObject({ order_number: o.orderNumber, wanted_date: inDays(3) });
  });

  it("a retry with the same key and phone gets the same request back, never a second one", async () => {
    const key = uuid();
    const phone = nextPhone();
    const a = await sendRequest([{ variant_id: soldOut.v330, quantity: 1 }], { phone }, key);
    expect(a.res.status).toBe(201);
    const b = await sendRequest([{ variant_id: soldOut.v330, quantity: 1 }], { phone }, key);
    expect(b.res.status).toBe(201);
    expect((b.body["data"] as Json)["order_number"]).toBe((a.body["data"] as Json)["order_number"]);
  });

  it("refuses bad input in plain words", async () => {
    expect((await sendRequest([{ variant_id: soldOut.v330, quantity: 1 }], { wanted_date: inDays(0) })).res.status).toBe(422);
    expect((await sendRequest([{ variant_id: soldOut.v330, quantity: 1 }], { wanted_date: inDays(120) })).res.status).toBe(422);
    expect((await sendRequest([{ variant_id: soldOut.v330, quantity: 1 }], { phone: "1234567890123" })).res.status).toBe(422);
    const gone = await juice("Retired Ribena");
    await db.update(product).set({ isActive: false }).where(eq(product.id, gone.productId));
    const r = await sendRequest([{ variant_id: gone.v330, quantity: 1 }]);
    expect(r.res.status).toBe(422);
    expect(JSON.stringify(r.body)).toContain("no longer make");
    const noKey = await app.request("/v1/public/preorder-requests", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(noKey.status).toBe(400);
  });

  it("a requested row is not a sale: absent from sales lists, the online queue, revenue, customers and the unpaid jobs", async () => {
    const rev0 = await revenue();
    const req = await place([{ variant_id: soldOut.v330, quantity: 2 }]);

    expect(await salesListIds(branchId)).not.toContain(req.id);
    expect(await queueIds()).not.toContain(req.id);
    expect(await revenue()).toEqual(rev0);

    const custRes = await app.request("/v1/customers", { headers: owner });
    const custs = ((await custRes.json()) as { data: Array<{ lastOrderNumber: string }> }).data;
    expect(custs.map((c) => c.lastOrderNumber)).not.toContain(req.order_number);

    // Order page: waiting for our reply, nothing to pay yet.
    const t = await track(req.order_number, req.phone);
    expect(t).toMatchObject({
      status: "draft",
      is_preorder_request: true,
      preorder_request_status: "requested",
      resume_payment: null,
      preorder_wanted_date: inDays(3),
    });
    const pay = await app.request(`/v1/public/orders/${req.order_number}/opay-session?phone=${req.phone}`, { method: "POST" });
    expect(pay.status).toBe(400);

    // The unpaid-order expiry and the reminder leave it alone, however old.
    const cancelled = await expireUnpaidOrders(db, new Date(Date.now() + 30 * 86_400_000), async () => true);
    expect(cancelled).toBe(0);
    await queuePaymentReminders(db);
    expect((await row(req.id)).status).toBe("draft");
    const reminders = await db
      .select()
      .from(outboxEvent)
      .where(and(eq(outboxEvent.eventType, "sale.payment_reminder"), sql`${outboxEvent.payload}->>'sale_order_id' = ${req.id}`));
    expect(reminders).toHaveLength(0);

    // Staff cannot cancel it as a sale or touch its payment: it is declined instead.
    const cancel = await app.request(`/v1/branches/${branchId}/sales/${req.id}/cancel`, {
      method: "PATCH",
      headers: { "content-type": "application/json", ...owner },
      body: JSON.stringify({ reason: "customer_changed_mind" }),
    });
    expect(cancel.status).toBe(409);
    const cancelRefund = await app.request(`/v1/online-orders/${req.id}/cancel-refund`, {
      method: "POST",
      headers: { "content-type": "application/json", ...owner },
      body: JSON.stringify({ reason: "nope", refundOwed: false }),
    });
    expect(cancelRefund.status).toBe(409);
    // Nor change what the customer asked for.
    const subtotalBefore = (await row(req.id)).subtotalNgn;
    const editItems = await app.request(`/v1/branches/${branchId}/sales/${req.id}/items`, {
      method: "PATCH",
      headers: { "content-type": "application/json", ...owner },
      body: JSON.stringify({ items: [{ productId: soldOut.productId, variantId: soldOut.v650, quantity: 9 }] }),
    });
    expect(editItems.status).toBe(409);
    expect((await row(req.id)).subtotalNgn).toBe(subtotalBefore);
  });

  it("an out-of-season juice cannot be requested: refused, and nothing is saved", async () => {
    const phone = nextPhone();
    const count = async () =>
      (await db.select({ id: saleOrder.id }).from(saleOrder).where(eq(saleOrder.isPreorderRequest, true))).length;
    const before = await count();
    // Alone, and mixed in with a juice that can be asked for.
    for (const items of [
      [{ variant_id: seasonal.v650, quantity: 1 }],
      [
        { variant_id: soldOut.v330, quantity: 2 },
        { variant_id: seasonal.v330, quantity: 1 },
      ],
    ]) {
      const r = await sendRequest(items, { phone });
      expect(r.res.status).toBe(409);
      const err = r.body["error"] as { code: string; message: string };
      expect(err.code).toBe("out_of_season");
      expect(err.message).toBe("Out of season: Tropical Mango Request. Back when the fruit is.");
    }
    expect(await count()).toBe(before);
  });

  it("a juice that goes out of season after the request cannot be accepted, only declined", async () => {
    const mango = await juice("Late Season Mango");
    await db.update(product).set({ isSeasonal: true, inSeason: true }).where(eq(product.id, mango.productId));
    const req = await place([{ variant_id: mango.v650, quantity: 2 }]);
    const stays = await place([{ variant_id: mango.v330, quantity: 1 }]);
    await db.update(product).set({ inSeason: false }).where(eq(product.id, mango.productId));

    const refused = await accept(req.id);
    expect(refused.status).toBe(409);
    const err = ((await refused.json()) as { error: { code: string; message: string } }).error;
    expect(err.code).toBe("out_of_season");
    expect(err.message).toContain("Late Season Mango is out of season");
    expect(await row(req.id)).toMatchObject({ status: "draft", preorderRequestStatus: "requested", isPreorder: false });

    expect((await decline(req.id, { reason: "Out of season" })).status).toBe(200);
    expect(await row(req.id)).toMatchObject({ status: "cancelled", preorderRequestStatus: "declined" });

    // Back in season: the other request can be accepted as normal.
    await db.update(product).set({ inSeason: true }).where(eq(product.id, mango.productId));
    expect((await accept(stays.id)).status).toBe(200);
    expect(await row(stays.id)).toMatchObject({ status: "confirmed", preorderRequestStatus: "accepted" });
  });

  it("lists requests for staff, newest first, with customer, items, total and wanted date", async () => {
    const older = await place([{ variant_id: soldOut.v330, quantity: 1 }]);
    const newer = await place([{ variant_id: soldOut.v650, quantity: 4 }]);
    const res = await app.request("/v1/preorder-requests", { headers: owner });
    expect(res.status).toBe(200);
    const list = ((await res.json()) as { data: Array<Json & { id: string; items: Json[] }> }).data;
    const ids = list.map((r) => r.id);
    expect(ids.indexOf(newer.id)).toBeLessThan(ids.indexOf(older.id));
    const n = list.find((r) => r.id === newer.id)!;
    expect(n).toMatchObject({
      order_number: newer.order_number,
      customer_name: "Ada Request",
      wanted_date: inDays(3),
      preorder_request_status: "requested",
      delivery_address: "4 Request Road, Lekki",
      total_ngn: newer.total_ngn,
    });
    expect(n.items).toEqual([expect.objectContaining({ name: "Sold Out Zobo", size_ml: 650, quantity: 4 })]);
  });

  it("permissions: deciding needs orders.manage; branch staff only see and decide their own branch", async () => {
    const req = await place([{ variant_id: soldOut.v330, quantity: 1 }]);
    expect((await app.request("/v1/preorder-requests")).status).toBe(401);

    async function login(email: string): Promise<Record<string, string>> {
      const res = await app.request("/v1/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password: "userpassword123" }),
      });
      expect(res.status).toBe(200);
      return { cookie: res.headers.get("set-cookie") ?? "" };
    }
    await seedUser(db, { email: "viewer@example.com", role: "branch_staff", branchId, revoked: ["orders.manage"] });
    const viewer = await login("viewer@example.com");
    expect((await app.request("/v1/preorder-requests", { headers: viewer })).status).toBe(200);
    expect((await accept(req.id, {}, viewer)).status).toBe(403);
    expect((await decline(req.id, {}, viewer)).status).toBe(403);

    await seedUser(db, { email: "elsewhere@example.com", role: "branch_staff", branchId: otherBranchId });
    const elsewhere = await login("elsewhere@example.com");
    const list = ((await (await app.request("/v1/preorder-requests", { headers: elsewhere })).json()) as { data: Json[] }).data;
    expect(list).toHaveLength(0);
    expect((await accept(req.id, {}, elsewhere)).status).toBe(404);

    await seedUser(db, { email: "shopstaff@example.com", role: "branch_staff", branchId });
    const staff = await login("shopstaff@example.com");
    const ok = await accept(req.id, {}, staff);
    expect(ok.status).toBe(200);
    expect((await row(req.id)).preorderRequestStatus).toBe("accepted");
  });

  it("accept → pay again → paid: same id and order number, discount worked out again, then in the fulfilment queue", async () => {
    // Three 650ml bottles of a sold-out juice.
    const req = await place([{ variant_id: soldOut.v650, quantity: 3 }]);
    expect(req.total_ngn).toBe(10_500);
    // A rule switched on after the request: the accept works it out again.
    const [rule] = await db
      .insert(discountRule)
      .values({ name: "Three for less", kind: "percent", minBottles: 3, percentOff: 10, appliesOnline: true })
      .returning();
    const committedBefore = await onlineAvailableVariant(db, { branchId, variantId: soldOut.v650 });
    await addFactoryStock(db, { productId: soldOut.productId, variantId: soldOut.v650, qty: 5 });

    const res = await accept(req.id, { delivery_date: inDays(5), notify_method: "manual", note: "Morning delivery" });
    expect(res.status).toBe(200);
    const data = ((await res.json()) as { data: Json & { message: { text: string; wa_link: string; order_url: string } } }).data;
    expect(data).toMatchObject({
      id: req.id,
      order_number: req.order_number,
      status: "confirmed",
      preorder_request_status: "accepted",
      notify_method: "manual",
      whatsapp: null,
      total_ngn: 9450,
    });
    expect(data.message.text).toContain(req.order_number);
    expect(data.message.text).toContain(`/order/${req.order_number}`);
    expect(data.message.text).toContain("Morning delivery");
    expect(data.message.order_url).toMatch(new RegExp(`/order/${req.order_number}$`));
    expect(data.message.wa_link).toMatch(/^https:\/\/wa\.me\/234\d{10}\?text=/);

    const o = await row(req.id);
    expect(o).toMatchObject({
      orderNumber: req.order_number,
      status: "confirmed",
      isPreorder: true,
      isPreorderRequest: true,
      preorderRequestStatus: "accepted",
      preorderNotifyMethod: "manual",
      preorderAcceptNote: "Morning delivery",
      discountNgn: 1050,
      discountRuleId: rule!.id,
      totalNgn: 9450,
      paymentProvider: "opay",
    });
    const payByMs = o.preorderPayBy!.getTime() - o.preorderDecidedAt!.getTime();
    expect(payByMs).toBe(48 * 3_600_000);
    expect(lagosDate(o.scheduledDeliveryAt!.getTime())).toBe(inDays(5));

    // Audited.
    const audits = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entityId, req.id), eq(auditLog.action, "preorder_request.accept")));
    expect(audits).toHaveLength(1);

    // Deciding twice is refused.
    expect((await accept(req.id)).status).toBe(409);
    expect((await decline(req.id)).status).toBe(409);

    // Delivery is five days off: the request does not hold bottles back yet,
    // so the juice is not shown as sold out while stock is on the shelf.
    const farOff = await onlineAvailableVariant(db, { branchId, variantId: soldOut.v650 });
    expect(farOff.committed).toBe(0);
    expect(farOff.available).toBe(committedBefore.available + 5);

    // From the day before delivery it counts against what the website can sell (track B).
    await db
      .update(saleOrder)
      .set({ scheduledDeliveryAt: new Date(Date.now() + 20 * 3_600_000) })
      .where(eq(saleOrder.id, req.id));
    const committedAfter = await onlineAvailableVariant(db, { branchId, variantId: soldOut.v650 });
    expect(committedAfter.committed).toBe(3);
    expect(committedAfter.available).toBe(Math.max(0, committedBefore.available + 5 - 3));

    // The message can be shown again later.
    const msg = await app.request(`/v1/preorder-requests/${req.id}/message`, { headers: owner });
    expect(msg.status).toBe(200);

    // Order page: accepted, pay now, with the pay-by time.
    const t = await track(req.order_number, req.phone);
    expect(t).toMatchObject({
      status: "confirmed",
      preorder_request_status: "accepted",
      preorder_pay_by: o.preorderPayBy!.toISOString(),
      resume_payment: { provider: "opay", reference: req.order_number },
      total_ngn: 9450,
    });

    // Waiting on payment in the online queue, but not yet in the fulfilment queue.
    expect(await queueIds()).toContain(req.id);

    // Pay again: a fresh session for the discounted total.
    const opay = stubOpay("PENDING");
    const pay = await app.request(`/v1/public/orders/${req.order_number}/opay-session?phone=${req.phone}`, { method: "POST" });
    expect(pay.status).toBe(200);
    expect(opay.creates).toHaveLength(1);
    expect(opay.creates[0]!["amount"]).toEqual({ total: 9450 * 100, currency: "NGN" });

    // It is paid.
    vi.unstubAllGlobals();
    stubOpay("SUCCESS", 9450);
    const hook = await app.request("/v1/webhooks/opay", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reference: req.order_number }),
    });
    expect(hook.status).toBe(200);
    const paid = await row(req.id);
    expect(paid).toMatchObject({ status: "paid", paymentStatus: "paid", orderNumber: req.order_number, id: req.id });
    expect(await db.select().from(payment).where(eq(payment.saleOrderId, req.id))).toHaveLength(1);

    const queue = await app.request("/v1/preorders", { headers: owner });
    const open = ((await queue.json()) as { data: Array<{ id: string }> }).data.map((r) => r.id);
    expect(open).toContain(req.id);
    expect(await salesListIds(branchId)).toContain(req.id);
    expect((await revenue()).gross).toBeGreaterThanOrEqual(9450);

    await db.update(discountRule).set({ isActive: false }).where(eq(discountRule.id, rule!.id));
  });

  it("accept with WhatsApp but no chat with the customer: still accepted, staff told to send it by hand", async () => {
    const req = await place([{ variant_id: soldOut.v330, quantity: 1 }]);
    const res = await accept(req.id, { notify_method: "whatsapp" });
    expect(res.status).toBe(200);
    const data = ((await res.json()) as { data: { whatsapp: { sent: boolean; problem: string }; message: { text: string } } }).data;
    expect(data.whatsapp.sent).toBe(false);
    expect(data.whatsapp.problem).toMatch(/by hand/);
    expect(data.message.text).toContain(req.order_number);
    expect((await row(req.id)).preorderNotifyMethod).toBe("whatsapp");
  });

  it("the delivery date must be given and not in the past", async () => {
    const req = await place([{ variant_id: soldOut.v330, quantity: 1 }]);
    const missing = await app.request(`/v1/preorder-requests/${req.id}/accept`, {
      method: "POST",
      headers: { "content-type": "application/json", ...owner },
      body: JSON.stringify({ notify_method: "manual" }),
    });
    expect(missing.status).toBe(400);
    expect((await accept(req.id, { delivery_date: inDays(-1) })).status).toBe(422);
    expect((await row(req.id)).status).toBe("draft");
  });

  it("staff choose the time of day; a Sunday morning is refused and the message names the window", async () => {
    // The next Sunday and the Monday after it, as Lagos calendar dates.
    let d = 1;
    while (new Date(`${inDays(d)}T12:00:00+01:00`).getUTCDay() !== 0) d += 1;
    const sunday = inDays(d);
    const monday = inDays(d + 1);

    const a = await place([{ variant_id: soldOut.v330, quantity: 1 }]);
    expect((await accept(a.id, { delivery_date: sunday, delivery_window: "morning" })).status).toBe(422);
    expect((await row(a.id)).status).toBe("draft");
    // No window given: the first one we deliver in that day (Sunday starts in the afternoon).
    expect((await accept(a.id, { delivery_date: sunday })).status).toBe(200);
    expect((await row(a.id)).scheduledDeliveryAt!.toISOString()).toBe(new Date(`${sunday}T14:00:00+01:00`).toISOString());

    const b = await place([{ variant_id: soldOut.v330, quantity: 1 }]);
    const res = await accept(b.id, { delivery_date: monday, delivery_window: "evening" });
    expect(res.status).toBe(200);
    const text = ((await res.json()) as { data: { message: { text: string } } }).data.message.text;
    expect(text).toContain("evening (4–8pm)");
    expect((await row(b.id)).scheduledDeliveryAt!.toISOString()).toBe(new Date(`${monday}T18:00:00+01:00`).toISOString());
  });

  it("the stuck-payment sweep counts an accepted request from the decision, not from when it was asked", async () => {
    const posted: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        posted.push((JSON.parse(String(init?.body ?? "{}")) as { reference?: string }).reference ?? "");
        return new Response("{}", { status: 200 });
      }),
    );
    const req = await place([{ variant_id: soldOut.v330, quantity: 1 }]);
    // Asked ten days ago, still waiting: a draft is never swept.
    await db
      .update(saleOrder)
      .set({ createdAt: new Date(Date.now() - 10 * 86_400_000) })
      .where(eq(saleOrder.id, req.id));
    await sweepStuckPaymentOrders(db);
    expect(posted).not.toContain(req.order_number);

    // Accepted five minutes ago: inside the window although the request is ten days old.
    expect((await accept(req.id)).status).toBe(200);
    await db
      .update(saleOrder)
      .set({ preorderDecidedAt: new Date(Date.now() - 5 * 60_000) })
      .where(eq(saleOrder.id, req.id));
    await sweepStuckPaymentOrders(db);
    expect(posted).toContain(req.order_number);
  });

  it("an accepted request expires only after its pay-by time, and is reminded before it", async () => {
    const req = await place([{ variant_id: soldOut.v330, quantity: 1 }]);
    // Made two days ago: far past the 60-minute window of an ordinary order.
    await db
      .update(saleOrder)
      .set({ createdAtLocal: new Date(Date.now() - 2 * 86_400_000), createdAt: new Date(Date.now() - 2 * 86_400_000) })
      .where(eq(saleOrder.id, req.id));
    expect((await accept(req.id)).status).toBe(200);
    const o = await row(req.id);

    // An hour after accepting: still open.
    expect(await expireUnpaidOrders(db, new Date(Date.now() + 3_600_000), async () => true)).toBe(0);
    expect((await row(req.id)).status).toBe("confirmed");

    // A reminder once pay-by is close.
    await db.update(saleOrder).set({ preorderPayBy: new Date(Date.now() + 6 * 3_600_000) }).where(eq(saleOrder.id, req.id));
    await queuePaymentReminders(db);
    const reminders = await db
      .select()
      .from(outboxEvent)
      .where(and(eq(outboxEvent.eventType, "sale.payment_reminder"), sql`${outboxEvent.payload}->>'sale_order_id' = ${req.id}`));
    expect(reminders).toHaveLength(1);
    expect(reminders[0]!.payload).toMatchObject({ kind: "preorder_request", order_number: req.order_number });

    // Past pay-by: cancelled as an expired payment.
    await db.update(saleOrder).set({ preorderPayBy: o.preorderPayBy }).where(eq(saleOrder.id, req.id));
    const cancelled = await expireUnpaidOrders(db, new Date(o.preorderPayBy!.getTime() + 60_000), async () => true);
    expect(cancelled).toBeGreaterThanOrEqual(1);
    expect(await row(req.id)).toMatchObject({ status: "cancelled", cancelReason: "payment_expired" });
  });

  it("decline: closed with the reason, never a sale, nothing owed", async () => {
    const req = await place([{ variant_id: soldOut.v650, quantity: 2 }]);
    const res = await decline(req.id, { reason: "No mangoes until March" });
    expect(res.status).toBe(200);
    const data = ((await res.json()) as { data: Json & { message: { text: string }; whatsapp: unknown } }).data;
    expect(data).toMatchObject({ status: "cancelled", preorder_request_status: "declined", whatsapp: null });
    expect(data.message.text).toContain("No mangoes until March");
    expect(data.message.text).toContain(req.order_number);

    const o = await row(req.id);
    expect(o).toMatchObject({
      status: "cancelled",
      paymentStatus: "pending",
      cancelReason: "preorder_declined",
      preorderRequestStatus: "declined",
      preorderDeclineReason: "No mangoes until March",
      refundOwedNgn: null,
    });
    const audits = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entityId, req.id), eq(auditLog.action, "preorder_request.decline")));
    expect(audits).toHaveLength(1);

    const t = await track(req.order_number, req.phone);
    expect(t).toMatchObject({
      status: "cancelled",
      preorder_request_status: "declined",
      preorder_decline_reason: "No mangoes until March",
      resume_payment: null,
    });
    expect(await salesListIds(branchId)).not.toContain(req.id);
    expect(await queueIds()).not.toContain(req.id);

    // Not "needs review" as a payment problem.
    const review = await app.request("/v1/review", { headers: owner });
    expect(JSON.stringify(await review.json())).not.toContain(req.order_number);

    // A decline without a reason is fine too.
    const other = await place([{ variant_id: soldOut.v330, quantity: 1 }]);
    expect((await decline(other.id)).status).toBe(200);
  });
});
