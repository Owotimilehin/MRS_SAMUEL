/**
 * The website stock rule and Seasonal Blends (December 2026 spec, track B).
 *
 *   shop      = online-default branch balance - live reservations
 *   factory   = balance over active factories
 *   committed = open unreserved orders (is_preorder, not produced, confirmed/paid)
 *   online_available = max(0, shop + factory - committed)
 *
 * Placing an online order: every size fits the shop -> reserved there as
 * always; else every size fits online_available -> saved with is_preorder =
 * true and no reservation; else 409 out_of_stock with details. An
 * out-of-season juice is refused with 409 out_of_season and shows 0.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Hono } from "hono";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { v4 as uuid } from "uuid";
import { and, eq, count, sql } from "drizzle-orm";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  branch,
  factory,
  product,
  productVariant,
  productPrice,
  saleOrder,
  saleOrderItem,
  stockLedger,
  stockReservation,
  type DbClient,
} from "@ms/db";
import { onlineAvailableVariant } from "@ms/domain";
import { makeTestApp, authOwner, addBranchStock, addFactoryStock } from "./helpers.js";

type CatalogProduct = {
  id: string;
  slug: string;
  is_seasonal: boolean;
  in_season: boolean;
  available: number;
  variants: Array<{ id: string; size_ml: number; available: number }>;
};
type OrderError = {
  error: {
    code: string;
    message: string;
    details: {
      lines: Array<{
        variant_id: string;
        name: string;
        size_ml: number;
        wanted?: number;
        available?: number;
      }>;
    };
  };
};

describe("website stock rule (shop + factory) and Seasonal Blends", () => {
  let app: Hono;
  let db: DbClient;
  let container: StartedPostgreSqlContainer;
  let owner: Record<string, string>;
  let branchId: string;
  let factoryId: string;
  let phoneSeq = 0;

  beforeAll(async () => {
    const t = await makeTestApp();
    ({ app, db, container } = t);
    owner = await authOwner(app);
    const [br] = await db
      .insert(branch)
      .values({ name: "Online Shop", code: `ONL-${Date.now()}`, isOnlineDefault: true })
      .returning();
    branchId = br!.id;
    const [f] = await db.insert(factory).values({ name: "Main Factory" }).returning();
    factoryId = f!.id;
  }, 120_000);

  afterAll(async () => {
    await container.stop();
  });

  /** A juice with a 330ml (₦2,000) and a 650ml (₦3,500) size. */
  async function juice(
    name: string,
  ): Promise<{ productId: string; slug: string; v330: string; v650: string }> {
    const slug = `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${uuid().slice(0, 6)}`;
    const [p] = await db.insert(product).values({ name, slug, category: "regular" }).returning();
    const [a] = await db
      .insert(productVariant)
      .values({ productId: p!.id, sizeMl: 330, sku: `${slug}-330` })
      .returning();
    const [b] = await db
      .insert(productVariant)
      .values({ productId: p!.id, sizeMl: 650, sku: `${slug}-650` })
      .returning();
    await db.insert(productPrice).values([
      { productId: p!.id, variantId: a!.id, priceNgn: 2000 },
      { productId: p!.id, variantId: b!.id, priceNgn: 3500 },
    ]);
    return { productId: p!.id, slug, v330: a!.id, v650: b!.id };
  }

  function place(items: Array<{ variant_id: string; quantity: number }>): Promise<Response> {
    const phone = `+2348036${String(100000 + ++phoneSeq)}`;
    return Promise.resolve(
      app.request("/v1/public/orders", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": uuid() },
        body: JSON.stringify({
          branch_id: branchId,
          delivery_fee_ngn: 0,
          customer: { name: "Stock Rule Tester", phone, address: "1 Rule Road" },
          items,
        }),
      }),
    );
  }

  async function placed(items: Array<{ variant_id: string; quantity: number }>) {
    const res = await place(items);
    expect(res.status).toBe(201);
    const body = (await res.json()) as { data: { id: string; is_preorder: boolean } };
    const reservations = await db
      .select()
      .from(stockReservation)
      .where(eq(stockReservation.saleOrderId, body.data.id));
    return { id: body.data.id, isPreorder: body.data.is_preorder, reservations };
  }

  async function catalogue(slug: string): Promise<CatalogProduct> {
    const res = await app.request(`/v1/public/catalog/products/${slug}`);
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: CatalogProduct }).data;
  }

  const variantAvailable = (p: CatalogProduct, variantId: string) =>
    p.variants.find((v) => v.id === variantId)!.available;

  async function orderCount(): Promise<number> {
    const [row] = await db.select({ n: count() }).from(saleOrder);
    return Number(row!.n);
  }

  it("catalogue: available = shop + active factories - committed; an inactive factory does not count", async () => {
    const j = await juice("Catalogue Sunrise");
    await addBranchStock(db, { branchId, productId: j.productId, variantId: j.v650, qty: 3 });
    await addFactoryStock(db, { productId: j.productId, variantId: j.v650, qty: 7, factoryId });
    // A closed factory's bottles are not offered online.
    const [closed] = await db
      .insert(factory)
      .values({ name: "Closed Factory", isActive: false })
      .returning();
    await addFactoryStock(db, {
      productId: j.productId,
      variantId: j.v650,
      qty: 50,
      factoryId: closed!.id,
    });
    // 330ml: nothing anywhere.

    let p = await catalogue(j.slug);
    expect(variantAvailable(p, j.v650)).toBe(10);
    expect(variantAvailable(p, j.v330)).toBe(0);
    expect(p.available).toBe(10);
    expect(p).toMatchObject({ is_seasonal: false, in_season: true });

    // A live reservation at the shop reduces the shop part (as before).
    const shopOnly = await placed([{ variant_id: j.v650, quantity: 1 }]);
    expect(shopOnly.isPreorder).toBe(false);
    p = await catalogue(j.slug);
    expect(variantAvailable(p, j.v650)).toBe(9);

    // The list endpoint agrees with the detail endpoint.
    const list = (await (await app.request("/v1/public/catalog/products")).json()) as {
      data: CatalogProduct[];
    };
    const fromList = list.data.find((x) => x.slug === j.slug)!;
    expect(variantAvailable(fromList, j.v650)).toBe(9);
    expect(fromList.is_seasonal).toBe(false);
  });

  it("shop covers every line: reserved at the shop, is_preorder false (unchanged path)", async () => {
    const j = await juice("Shop Only Guava");
    await addBranchStock(db, { branchId, productId: j.productId, variantId: j.v330, qty: 5 });
    await addFactoryStock(db, { productId: j.productId, variantId: j.v330, qty: 5, factoryId });
    const o = await placed([{ variant_id: j.v330, quantity: 5 }]);
    expect(o.isPreorder).toBe(false);
    expect(o.reservations).toHaveLength(1);
    expect(o.reservations[0]).toMatchObject({ branchId, variantId: j.v330, quantity: 5 });
  });

  it("factory-backed: the shop is short but shop + factory covers it -> is_preorder true, nothing reserved; committed reduces what is left; a sold-out order is refused with details", async () => {
    const j = await juice("Factory Mango");
    await addBranchStock(db, { branchId, productId: j.productId, variantId: j.v650, qty: 2 });
    await addFactoryStock(db, { productId: j.productId, variantId: j.v650, qty: 5, factoryId });

    const o = await placed([{ variant_id: j.v650, quantity: 4 }]);
    expect(o.isPreorder).toBe(true);
    expect(o.reservations).toHaveLength(0);
    const [row] = await db.select().from(saleOrder).where(eq(saleOrder.id, o.id));
    expect(row).toMatchObject({ status: "confirmed", isPreorder: true, producedAt: null });

    // 2 + 5 - 4 committed = 3 left.
    expect(variantAvailable(await catalogue(j.slug), j.v650)).toBe(3);
    expect(await onlineAvailableVariant(db, { branchId, variantId: j.v650 })).toMatchObject({
      shop: 2,
      factory: 5,
      committed: 4,
      outOfSeason: false,
      available: 3,
    });

    // 4 more is more than is left: refused, nothing saved.
    const before = await orderCount();
    const res = await place([{ variant_id: j.v650, quantity: 4 }]);
    expect(res.status).toBe(409);
    const body = (await res.json()) as OrderError;
    expect(body.error.code).toBe("out_of_stock");
    expect(body.error.details.lines).toEqual([
      { variant_id: j.v650, name: "Factory Mango", size_ml: 650, wanted: 4, available: 3 },
    ]);
    expect(body.error.message).toBe("Not enough left: Factory Mango 650ml (only 3 left).");
    expect(await orderCount()).toBe(before);

    // The shop still has 2 on its shelf, but those bottles are promised to the
    // factory-backed order: 2 more would oversell (2 + 5 - 4 = 3, fine), 4 would not.
    const fits = await placed([{ variant_id: j.v650, quantity: 2 }]);
    expect(fits.isPreorder).toBe(false);
    expect(variantAvailable(await catalogue(j.slug), j.v650)).toBe(1);
  });

  it("shop bottles promised to an open factory-backed order are not sold twice", async () => {
    const j = await juice("Promised Zobo");
    await addBranchStock(db, { branchId, productId: j.productId, variantId: j.v330, qty: 2 });
    // An open, unreserved order already claims both bottles.
    const [o] = await db
      .insert(saleOrder)
      .values({
        orderNumber: `TEST-${uuid().slice(0, 8)}`,
        branchId,
        channel: "online",
        status: "paid",
        isPreorder: true,
        subtotalNgn: 4000,
        totalNgn: 4000,
        paymentMethod: "card",
        paymentStatus: "paid",
        createdAtLocal: new Date(),
        idempotencyKey: uuid(),
      })
      .returning();
    const [price] = await db.select().from(productPrice).where(eq(productPrice.variantId, j.v330));
    await db.insert(saleOrderItem).values({
      saleOrderId: o!.id,
      productId: j.productId,
      variantId: j.v330,
      productPriceId: price!.id,
      quantity: 2,
      unitPriceNgn: 2000,
      lineTotalNgn: 4000,
    });
    expect(variantAvailable(await catalogue(j.slug), j.v330)).toBe(0);
    const res = await place([{ variant_id: j.v330, quantity: 1 }]);
    expect(res.status).toBe(409);
    expect(((await res.json()) as OrderError).error.code).toBe("out_of_stock");

    // A cancelled or produced order no longer counts.
    await db.update(saleOrder).set({ status: "cancelled" }).where(eq(saleOrder.id, o!.id));
    expect(variantAvailable(await catalogue(j.slug), j.v330)).toBe(2);
  });

  it("a mixed order (one size from the shop, one needing the factory) is factory-backed as a whole, with no reservations", async () => {
    const j = await juice("Mixed Punch");
    await addBranchStock(db, { branchId, productId: j.productId, variantId: j.v330, qty: 4 });
    await addFactoryStock(db, { productId: j.productId, variantId: j.v650, qty: 4, factoryId });
    const o = await placed([
      { variant_id: j.v330, quantity: 2 },
      { variant_id: j.v650, quantity: 2 },
    ]);
    expect(o.isPreorder).toBe(true);
    expect(o.reservations).toHaveLength(0);
  });

  it("a factory-backed order is fulfilled through the existing pre-order screen after bottles are transferred", async () => {
    const j = await juice("Transfer Lime");
    await addFactoryStock(db, { productId: j.productId, variantId: j.v330, qty: 6, factoryId });
    const o = await placed([{ variant_id: j.v330, quantity: 3 }]);
    expect(o.isPreorder).toBe(true);

    // Paid, then fulfilled before any bottles reach the shop: refused.
    await db
      .update(saleOrder)
      .set({ status: "paid", paymentStatus: "paid" })
      .where(eq(saleOrder.id, o.id));
    const fulfil = () =>
      app.request(`/v1/preorders/${o.id}/fulfil`, {
        method: "PATCH",
        headers: { ...owner, "content-type": "application/json", "idempotency-key": uuid() },
      });
    const early = await fulfil();
    expect(early.status).toBe(422);
    expect(
      ((await early.json()) as { error: { details: { code: string } } }).error.details.code,
    ).toBe("preorder_unfulfillable");

    // Staff move 3 bottles from the factory to the shop (the normal transfer flow).
    const xf = await app.request("/v1/transfers", {
      method: "POST",
      headers: { ...owner, "content-type": "application/json", "idempotency-key": uuid() },
      body: JSON.stringify({
        factory_id: factoryId,
        branch_id: branchId,
        items: [{ product_id: j.productId, variant_id: j.v330, quantity_sent: 3 }],
      }),
    });
    expect(xf.status).toBe(201);
    const xfId = ((await xf.json()) as { data: { id: string } }).data.id;
    expect(
      (
        await app.request(`/v1/transfers/${xfId}/arrive`, {
          method: "PATCH",
          headers: { ...owner, "idempotency-key": uuid() },
        })
      ).status,
    ).toBe(200);
    const detail = (await (
      await app.request(`/v1/transfers/${xfId}`, { headers: owner })
    ).json()) as {
      data: { items: Array<{ id: string }> };
    };
    const recv = await app.request(`/v1/transfers/${xfId}/receive`, {
      method: "PATCH",
      headers: { ...owner, "content-type": "application/json", "idempotency-key": uuid() },
      body: JSON.stringify({
        items: [{ item_id: detail.data.items[0]!.id, quantity_received: 3 }],
      }),
    });
    expect(recv.status).toBe(200);
    // Shop 3, factory 3, committed 3: still 3 for the website, as before the move.
    expect(variantAvailable(await catalogue(j.slug), j.v330)).toBe(3);

    const done = await fulfil();
    expect(done.status).toBe(200);
    const [row] = await db.select().from(saleOrder).where(eq(saleOrder.id, o.id));
    expect(row!.producedAt).not.toBeNull();
    // The shop's stock was deducted at fulfilment and the order no longer counts as committed.
    const shopRows = await db
      .select()
      .from(stockLedger)
      .where(
        and(
          eq(stockLedger.locationType, "branch"),
          eq(stockLedger.locationId, branchId),
          eq(stockLedger.variantId, j.v330),
        ),
      );
    expect(shopRows.reduce((n, r) => n + r.delta, 0)).toBe(0);
    expect(await onlineAvailableVariant(db, { branchId, variantId: j.v330 })).toMatchObject({
      shop: 0,
      factory: 3,
      committed: 0,
      available: 3,
    });
  });

  it("out of season: catalogue shows the flags and 0 on every size; ordering is refused with 409 out_of_season", async () => {
    const j = await juice("Seasonal Guava");
    await addBranchStock(db, { branchId, productId: j.productId, variantId: j.v650, qty: 10 });
    await addFactoryStock(db, { productId: j.productId, variantId: j.v330, qty: 10, factoryId });
    await db
      .update(product)
      .set({ isSeasonal: true, inSeason: false })
      .where(eq(product.id, j.productId));

    const p = await catalogue(j.slug);
    expect(p).toMatchObject({ is_seasonal: true, in_season: false, available: 0 });
    expect(p.variants.every((v) => v.available === 0)).toBe(true);

    const before = await orderCount();
    const res = await place([{ variant_id: j.v650, quantity: 1 }]);
    expect(res.status).toBe(409);
    const body = (await res.json()) as OrderError;
    expect(body.error.code).toBe("out_of_season");
    expect(body.error.details.lines).toEqual([
      { variant_id: j.v650, name: "Seasonal Guava", size_ml: 650 },
    ]);
    expect(body.error.message).toBe("Out of season: Seasonal Guava. Back when the fruit is.");
    expect(await orderCount()).toBe(before);

    // Back in season: sold as normal again (shop path).
    await db.update(product).set({ inSeason: true }).where(eq(product.id, j.productId));
    const back = await catalogue(j.slug);
    expect(back).toMatchObject({ is_seasonal: true, in_season: true });
    expect(variantAvailable(back, j.v650)).toBe(10);
    const o = await placed([{ variant_id: j.v650, quantity: 1 }]);
    expect(o.isPreorder).toBe(false);
  });

  it("owner switches: PATCH /products/:id sets is_seasonal and in_season", async () => {
    const j = await juice("Switch Juice");
    const res = await app.request(`/v1/products/${j.productId}`, {
      method: "PATCH",
      headers: { ...owner, "content-type": "application/json", "idempotency-key": uuid() },
      body: JSON.stringify({ is_seasonal: true, in_season: false }),
    });
    expect(res.status).toBe(200);
    const got = (await (
      await app.request(`/v1/products/${j.productId}`, { headers: owner })
    ).json()) as {
      data: { isSeasonal: boolean; inSeason: boolean };
    };
    expect(got.data).toMatchObject({ isSeasonal: true, inSeason: false });
  });

  it("migration 0091: re-running it is safe, and its data update touches only tropical-mango and guava-punch", async () => {
    const file = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../../packages/db/migrations/0091_seasonal_products.sql",
    );
    const statements = readFileSync(file, "utf8")
      .split("--> statement-breakpoint")
      .map((st) => st.replace(/^--.*$/gm, "").trim())
      .filter(Boolean);
    expect(statements).toHaveLength(3);
    // Already applied by the test db setup; running it again changes nothing
    // and fails on nothing (there is no tropical-mango yet).
    for (const st of statements) await db.execute(sql.raw(st));

    const [mango] = await db
      .insert(product)
      .values({ name: "Tropical Mango", slug: "tropical-mango", category: "regular" })
      .returning();
    const [other] = await db
      .insert(product)
      .values({
        name: "Not Seasonal",
        slug: `not-seasonal-${uuid().slice(0, 6)}`,
        category: "regular",
      })
      .returning();
    await db.execute(sql.raw(statements[2]!));
    const [m] = await db.select().from(product).where(eq(product.id, mango!.id));
    const [o] = await db.select().from(product).where(eq(product.id, other!.id));
    expect(m).toMatchObject({ isSeasonal: true, inSeason: false });
    expect(o).toMatchObject({ isSeasonal: false, inSeason: true });

    // An owner who later switches it back in season is not overridden by a re-run.
    await db.update(product).set({ inSeason: true }).where(eq(product.id, mango!.id));
    await db.execute(sql.raw(statements[2]!));
    const [again] = await db.select().from(product).where(eq(product.id, mango!.id));
    expect(again).toMatchObject({ isSeasonal: true, inSeason: true });
  });
});
