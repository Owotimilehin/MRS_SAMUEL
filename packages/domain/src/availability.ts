import { sql, eq, and, gt, lte, inArray, isNull } from "drizzle-orm";
import {
  stockLedger,
  stockReservation,
  factory,
  saleOrder,
  saleOrderItem,
  product,
  productVariant,
  type DbExecutor,
} from "@ms/db";

/**
 * Stock available to a NEW sale at a branch right now.
 *
 *   available = SUM(ledger.delta for this branch+product)
 *             - SUM(active reservations for this branch+product)
 *
 * "Active" = expires_at in the future. Expired reservations are swept by the
 * worker, but we still subtract only the non-expired ones here so a race
 * between sweep and check doesn't over-sell.
 */
export async function availableAtBranch(
  db: DbExecutor,
  opts: { branchId: string; productId: string },
): Promise<number> {
  const [bal] = await db
    .select({
      sum: sql<number>`COALESCE(SUM(${stockLedger.delta}), 0)::int`,
    })
    .from(stockLedger)
    .where(
      and(
        eq(stockLedger.locationType, "branch"),
        eq(stockLedger.locationId, opts.branchId),
        eq(stockLedger.productId, opts.productId),
      ),
    );
  const [resv] = await db
    .select({
      sum: sql<number>`COALESCE(SUM(${stockReservation.quantity}), 0)::int`,
    })
    .from(stockReservation)
    .where(
      and(
        eq(stockReservation.branchId, opts.branchId),
        eq(stockReservation.productId, opts.productId),
        gt(stockReservation.expiresAt, new Date()),
      ),
    );
  return Number(bal?.sum ?? 0) - Number(resv?.sum ?? 0);
}

/**
 * Stock available to a NEW sale at a branch right now, per variant (per-size).
 *
 *   available = SUM(ledger.delta for this branch+variant)
 *             - SUM(active reservations for this branch+variant)
 *
 * "Active" = expires_at in the future. Expired reservations are swept by the
 * worker, but we still subtract only the non-expired ones here so a race
 * between sweep and check doesn't over-sell.
 */
export async function availableVariantAtBranch(
  db: DbExecutor,
  opts: { branchId: string; variantId: string },
): Promise<number> {
  const [bal] = await db
    .select({ sum: sql<number>`COALESCE(SUM(${stockLedger.delta}), 0)::int` })
    .from(stockLedger)
    .where(
      and(
        eq(stockLedger.locationType, "branch"),
        eq(stockLedger.locationId, opts.branchId),
        eq(stockLedger.variantId, opts.variantId),
      ),
    );
  const [resv] = await db
    .select({ sum: sql<number>`COALESCE(SUM(${stockReservation.quantity}), 0)::int` })
    .from(stockReservation)
    .where(
      and(
        eq(stockReservation.branchId, opts.branchId),
        eq(stockReservation.variantId, opts.variantId),
        gt(stockReservation.expiresAt, new Date()),
      ),
    );
  return Number(bal?.sum ?? 0) - Number(resv?.sum ?? 0);
}

/**
 * Bottles of one size sitting at the factories right now: the ledger balance
 * for the variant summed over every ACTIVE factory. Factory stock is never
 * reserved, so there is nothing to subtract here (see committed below).
 */
export async function factoryVariantStock(
  db: DbExecutor,
  opts: { variantId: string },
): Promise<number> {
  const [row] = await db
    .select({ sum: sql<number>`COALESCE(SUM(${stockLedger.delta}), 0)::int` })
    .from(stockLedger)
    .innerJoin(factory, and(eq(factory.id, stockLedger.locationId), eq(factory.isActive, true)))
    .where(and(eq(stockLedger.locationType, "factory"), eq(stockLedger.variantId, opts.variantId)));
  return Math.max(0, Number(row?.sum ?? 0));
}

/**
 * Bottles of one size already promised to open orders that hold no
 * reservation: orders saved with is_preorder = true that are not yet produced
 * and still live (confirmed = awaiting payment, paid = awaiting fulfilment).
 * Their stock is deducted at fulfilment, so until then they are a claim on
 * shop + factory stock.
 *
 * An accepted pre-order request is made for a later day, so it only holds
 * bottles back from the day before its delivery date (Lagos). Before that it
 * must not make a juice read "sold out" while bottles sit on the shelf.
 */
export async function committedVariantQuantity(
  db: DbExecutor,
  opts: { variantId: string },
): Promise<number> {
  const [row] = await db
    .select({ sum: sql<number>`COALESCE(SUM(${saleOrderItem.quantity}), 0)::int` })
    .from(saleOrderItem)
    .innerJoin(saleOrder, eq(saleOrder.id, saleOrderItem.saleOrderId))
    .where(
      and(
        eq(saleOrderItem.variantId, opts.variantId),
        eq(saleOrder.isPreorder, true),
        isNull(saleOrder.producedAt),
        inArray(saleOrder.status, ["confirmed", "paid"]),
        sql`(NOT ${saleOrder.isPreorderRequest}
             OR ${saleOrder.scheduledDeliveryAt} IS NULL
             OR ${saleOrder.scheduledDeliveryAt} <
                ((date_trunc('day', now() AT TIME ZONE 'Africa/Lagos') + interval '2 days') AT TIME ZONE 'Africa/Lagos'))`,
      ),
    );
  return Number(row?.sum ?? 0);
}

/** Seasonal Blends: a juice is out of season only when it is seasonal AND switched out of season. */
export function isOutOfSeason(p: { isSeasonal: boolean; inSeason: boolean }): boolean {
  return p.isSeasonal && !p.inSeason;
}

export interface OnlineAvailability {
  /** Online-default branch balance minus live reservations (availableVariantAtBranch). */
  shop: number;
  /** Balance over active factories. */
  factory: number;
  /** Quantity on open unreserved (is_preorder) orders. */
  committed: number;
  /** The product is seasonal and out of season: available is 0. */
  outOfSeason: boolean;
  /** What the website may sell: max(0, shop + factory - committed), 0 when out of season or no shop. */
  available: number;
}

/**
 * The website's stock rule (December 2026 spec, track B): a size is sold out
 * online only when the online shop AND the factories both have none.
 *
 *   online_available = max(0, shop + factory - committed)
 *
 * branchId is the online-default branch; with no such branch nothing can be
 * ordered online, so available is 0. An out-of-season juice is always 0.
 */
export async function onlineAvailableVariant(
  db: DbExecutor,
  opts: { branchId: string | null; variantId: string },
): Promise<OnlineAvailability> {
  const [p] = await db
    .select({ isSeasonal: product.isSeasonal, inSeason: product.inSeason })
    .from(productVariant)
    .innerJoin(product, eq(product.id, productVariant.productId))
    .where(eq(productVariant.id, opts.variantId));
  const outOfSeason = p ? isOutOfSeason(p) : false;
  if (opts.branchId === null) {
    return { shop: 0, factory: 0, committed: 0, outOfSeason, available: 0 };
  }
  const shop = await availableVariantAtBranch(db, {
    branchId: opts.branchId,
    variantId: opts.variantId,
  });
  const fac = await factoryVariantStock(db, { variantId: opts.variantId });
  const committed = await committedVariantQuantity(db, { variantId: opts.variantId });
  const available = outOfSeason ? 0 : Math.max(0, shop + fac - committed);
  return { shop, factory: fac, committed, outOfSeason, available };
}

/**
 * Delete every reservation whose expires_at is in the past. Returns the count
 * removed. Called on a 60-second cron from the worker.
 */
export async function sweepExpiredReservations(db: DbExecutor): Promise<number> {
  const result = await db
    .delete(stockReservation)
    .where(lte(stockReservation.expiresAt, new Date()))
    .returning();
  return result.length;
}

/**
 * Mint the next sale order number. Format: SO-{YYYY}-{NNNNN}
 * Must be called inside the confirm transaction.
 */
export async function nextOrderNumber(db: DbExecutor): Promise<string> {
  const rows = await db.execute<{ nextval: string | number }>(
    sql`SELECT nextval('sale_order_seq') AS nextval`,
  );
  const value = rows[0]?.["nextval"];
  if (value === undefined) throw new Error("sale_order_seq returned no value");
  const seq = String(value).padStart(5, "0");
  return `SO-${new Date().getFullYear()}-${seq}`;
}
