/**
 * The one place an online order is created: the storefront's checkout and an
 * order a staff member places from a WhatsApp cart both call this (suite spec
 * 08, section 5.4).
 *
 * This is the transaction body that used to sit inline in POST
 * /v1/public/orders, moved here unchanged: it resolves the customer, prices
 * every line from product_price, checks stock per size by the website's stock
 * rule (shop + factory, see below), works out the delivery schedule, inserts
 * the order, its lines and stock reservations, and queues the owner's
 * "sale.online_placed" alert. Everything before the transaction (idempotent
 * replay, bot check, date checks, delivery-quote verification, reading the
 * cart) and after it (emptying the cart, OPay) stays with the caller.
 *
 * The order is always channel "online", status "confirmed", payment method
 * "card", payment status "pending": the unpaid-order expiry, the payment sweep,
 * the reminder and the online-orders queue all key on channel = 'online'.
 */
import { eq, and, desc, asc, isNull, sql } from "drizzle-orm";
import {
  saleOrder,
  saleOrderItem,
  outboxEvent,
  productPrice,
  productVariant,
  product,
  stockReservation,
  type DbClient,
} from "@ms/db";
import { isOutOfSeason, nextOrderNumber, onlineAvailableVariant } from "@ms/domain";
import { normalizeNigerianPhone, orderSchedule, scheduledIso, type DeliveryWindow } from "@ms/shared";
import { BusinessError } from "./errors.js";
import { resolveCustomer } from "./customers.js";
import { orderDiscount } from "./discounts.js";
import type { PaymentProvider } from "../payments/provider.js";

export const LAGOS_OFFSET_MS = 3_600_000; // UTC+1, no DST

/** Lagos (UTC+1) calendar date (YYYY-MM-DD) for an epoch-ms instant. */
export function lagosDateStr(ms: number): string {
  const l = new Date(ms + LAGOS_OFFSET_MS);
  return [
    l.getUTCFullYear(),
    String(l.getUTCMonth() + 1).padStart(2, "0"),
    String(l.getUTCDate()).padStart(2, "0"),
  ].join("-");
}

type Tx = Parameters<Parameters<DbClient["transaction"]>[0]>[0];

/**
 * pg_advisory_xact_lock key for the online stock check. Every online order
 * takes it while it checks stock, so two orders can never both claim the same
 * factory bottles (or the same shop bottles a factory-backed order counted
 * on). Held to the end of the order's transaction. Fixed, arbitrary number;
 * nothing else in the app uses it.
 */
export const ONLINE_STOCK_LOCK_KEY = 7_202_612_001;

/** One line the shop and factories cannot cover (409 out_of_stock details). */
export interface OutOfStockLine {
  variant_id: string;
  name: string;
  size_ml: number;
  wanted: number;
  available: number;
}

export interface PlaceOnlineOrderInput {
  branchId: string;
  /** uuid; becomes sale_order.idempotency_key (unique). */
  idempotencyKey: string;
  /** Give customerId (chat) OR let the function resolve by phone (storefront). */
  customerId?: string;
  customer: { name: string; phone: string; email: string | null; address: string | null; altPhone: string | null };
  items: ReadonlyArray<{ variant_id?: string | undefined; product_id?: string | undefined; quantity: number }>;
  /** Already decided and verified by the caller. */
  deliveryFeeNgn: number;
  deliveryQuoteRef: string | null;
  deliveryAddressCode: string | null;
  deliveryAddressFormatted: string | null;
  deliveryState: string | null;
  /** ISO datetime, already validated by the caller. */
  scheduledDeliveryAt: string | null;
  deliveryWindow: DeliveryWindow | null;
  notes: string | null;
  paymentProvider: PaymentProvider;
  /**
   * Which discount rules may apply (track C): "online" for the storefront,
   * "chat" for an order a staff member places from a WhatsApp cart.
   */
  discountChannel: "online" | "chat";
}

/** A priced order line: the shop's own price for the size, never the caller's. */
export interface PricedOrderLine {
  productId: string;
  variantId: string;
  priceId: string;
  quantity: number;
  unit: number;
  sizeMl: number;
  name: string;
  outOfSeason: boolean;
  /** The juice and the size are both switched on and not deleted (only pre-order requests check this). */
  active: boolean;
}

/**
 * Who the order is for. A caller that already knows the customer (a WhatsApp
 * chat order) gives customerId and a usable phone; otherwise the phone is
 * normalized and the customer resolved by it, so a returning customer (matched
 * on the normalized phone) reuses their row and online + counter orders roll
 * up together. Shared by placeOnlineOrder and pre-order requests.
 */
export async function resolveOrderCustomer(
  tx: Tx,
  input: { customerId?: string; customer: { name: string; phone: string; email: string | null; address: string | null } },
): Promise<{ customerId: string; normalizedPhone: string }> {
  if (input.customerId !== undefined) {
    return { customerId: input.customerId, normalizedPhone: input.customer.phone };
  }
  const normalizedPhone = normalizeNigerianPhone(input.customer.phone);
  if (!normalizedPhone) {
    throw new BusinessError(
      "validation_failed",
      "phone must be a valid Nigerian number",
      422,
    );
  }
  const customerId = await resolveCustomer(tx, {
    name: input.customer.name,
    phone: normalizedPhone,
    email: input.customer.email,
    defaultAddress: input.customer.address,
    source: "online",
  });
  if (!customerId) throw new BusinessError("internal_error", "customer resolve failed", 500);
  return { customerId, normalizedPhone };
}

/**
 * Resolve each requested line to a concrete size and price it from
 * product_price. Checks nothing about stock or season: the caller decides.
 */
export async function priceOrderLines(
  tx: Tx,
  items: PlaceOnlineOrderInput["items"],
): Promise<{ lines: PricedOrderLine[]; subtotal: number }> {
  let subtotal = 0;
  const lines: PricedOrderLine[] = [];

  for (const it of items) {
    // Resolve to a concrete variant: prefer the explicit variant_id, else
    // the smallest can for the given product_id (legacy callers).
    // The cart-derived path always carries variant_id, so product_id may
    // be undefined.
    const itAny = it as { variant_id?: string; product_id?: string; quantity: number };
    let variantId: string | undefined = itAny.variant_id;
    let productId: string;
    let sizeMl: number;
    let variantActive: boolean;
    if (variantId) {
      const [v] = await tx
        .select()
        .from(productVariant)
        .where(and(eq(productVariant.id, variantId), isNull(productVariant.deletedAt)));
      if (!v) {
        throw new BusinessError("not_found", `variant ${variantId} not found`, 404);
      }
      productId = v.productId;
      sizeMl = v.sizeMl;
      variantActive = v.isActive;
      // If a caller sends both, the supplied product_id must match the variant's parent.
      if (itAny.product_id && itAny.product_id !== v.productId) {
        throw new BusinessError(
          "validation_failed",
          "variant_id does not belong to product_id",
          422,
        );
      }
    } else {
      productId = itAny.product_id!;
      const [v] = await tx
        .select()
        .from(productVariant)
        .where(
          and(eq(productVariant.productId, productId), isNull(productVariant.deletedAt)),
        )
        .orderBy(asc(productVariant.sizeMl))
        .limit(1);
      if (!v) {
        throw new BusinessError("not_found", `no variant for product ${productId}`, 404);
      }
      variantId = v.id;
      sizeMl = v.sizeMl;
      variantActive = v.isActive;
    }

    const [p] = await tx
      .select()
      .from(productPrice)
      .where(and(eq(productPrice.variantId, variantId), isNull(productPrice.validTo)))
      .orderBy(desc(productPrice.validFrom))
      .limit(1);
    if (!p) {
      throw new BusinessError("not_found", `no price for variant ${variantId}`, 404);
    }
    const [prod] = await tx
      .select({
        name: product.name,
        isSeasonal: product.isSeasonal,
        inSeason: product.inSeason,
        isActive: product.isActive,
        deletedAt: product.deletedAt,
      })
      .from(product)
      .where(eq(product.id, productId));
    lines.push({
      productId,
      variantId,
      priceId: p.id,
      quantity: it.quantity,
      unit: p.priceNgn,
      sizeMl,
      name: prod?.name ?? "Juice",
      outOfSeason: prod ? isOutOfSeason(prod) : false,
      active: !!prod && prod.isActive && prod.deletedAt == null && variantActive,
    });
    subtotal += p.priceNgn * it.quantity;
  }

  return { lines, subtotal };
}

export async function placeOnlineOrder(
  tx: Tx,
  input: PlaceOnlineOrderInput,
): Promise<{ order: typeof saleOrder.$inferSelect; customerEmail: string | null }> {
  const { customerId, normalizedPhone } = await resolveOrderCustomer(tx, input);
  const { lines, subtotal } = await priceOrderLines(tx, input.items);

  // Seasonal Blends: an out-of-season juice cannot be ordered at all.
  const outOfSeason = lines.filter((l) => l.outOfSeason);
  if (outOfSeason.length > 0) {
    throw new BusinessError(
      "out_of_season",
      `Out of season: ${[...new Set(outOfSeason.map((l) => l.name))].join(", ")}. Back when the fruit is.`,
      409,
      { lines: outOfSeason.map((l) => ({ variant_id: l.variantId, name: l.name, size_ml: l.sizeMl })) },
    );
  }

  // The website's stock rule (December 2026 spec, track B). Per size, summed
  // over the order's lines:
  //   - every size fits in the online shop's own stock -> reserve it there as
  //     always (is_preorder = false);
  //   - otherwise every size must fit in shop + factory - committed. The order
  //     is saved with is_preorder = true and no reservation: staff bring
  //     bottles from the factory and the stock is deducted at fulfilment;
  //   - a size that fits in neither refuses the whole order (409 out_of_stock).
  // Nothing becomes an automatic paid pre-order any more. In both accepted
  // paths a size must also fit in shop + factory - committed, so shop bottles
  // that a factory-backed order is counting on are never sold twice.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${ONLINE_STOCK_LOCK_KEY})`);
  const wantByVariant = new Map<string, { wanted: number; name: string; sizeMl: number }>();
  for (const l of lines) {
    const w = wantByVariant.get(l.variantId);
    if (w) w.wanted += l.quantity;
    else wantByVariant.set(l.variantId, { wanted: l.quantity, name: l.name, sizeMl: l.sizeMl });
  }
  let shopCoversAll = true;
  const short: OutOfStockLine[] = [];
  for (const [variantId, w] of wantByVariant) {
    const a = await onlineAvailableVariant(tx, { branchId: input.branchId, variantId });
    if (w.wanted > a.shop) shopCoversAll = false;
    if (w.wanted > a.available) {
      short.push({ variant_id: variantId, name: w.name, size_ml: w.sizeMl, wanted: w.wanted, available: a.available });
    }
  }
  if (short.length > 0) {
    throw new BusinessError(
      "out_of_stock",
      // Plain words: the storefront and the chat-order screen show this as is.
      `Not enough left: ${short
        .map((l) => `${l.name} ${l.size_ml}ml (${l.available === 0 ? "sold out" : `only ${l.available} left`})`)
        .join(", ")}.`,
      409,
      { lines: short },
    );
  }
  const orderIsPreorder = !shopCoversAll;

  // Compute server-authoritative delivery schedule from line kinds. Every
  // accepted line is sold as normal ("in stock"), including factory-backed
  // ones: the bottles exist, staff bring them over.
  const lineKinds = lines.map((l) => ({ sizeMl: l.sizeMl, inStock: true }));
  const scheduleNow = new Date();
  const schedResult = orderSchedule(scheduleNow, lineKinds);

  // Honour a customer-chosen delivery date. When they scheduled a day later
  // than the floor, deliver on that day (clamped to >= floor, already capped
  // to <= 3 months above) and allow any of the three windows for it. When no
  // date is sent, or it falls on/before the floor, we keep the floor date.
  let effectiveDate = schedResult.date;
  let scheduledLaterDay = false;
  if (input.scheduledDeliveryAt != null) {
    const requestedDate = lagosDateStr(Date.parse(input.scheduledDeliveryAt));
    if (requestedDate > schedResult.date) {
      effectiveDate = requestedDate;
      scheduledLaterDay = true;
    }
  }

  // Choose the delivery window. On an explicitly-scheduled later day any of
  // the three windows is valid. Otherwise the window must fit the computed
  // schedule: it must equal fixedWindow (fixed schedules) or be present in
  // selectableWindows. Any other value — including undefined — falls back to
  // the server default.
  const requested = input.deliveryWindow;
  let chosenWindow: DeliveryWindow;
  if (scheduledLaterDay) {
    chosenWindow = requested ?? "morning";
  } else {
    const isValidWindow =
      requested != null &&
      (schedResult.fixedWindow
        ? requested === schedResult.fixedWindow
        : schedResult.selectableWindows.includes(requested));
    chosenWindow = isValidWindow
      ? requested!
      : (schedResult.fixedWindow ?? schedResult.selectableWindows[0] ?? "morning");
  }
  const scheduledDeliveryAt = new Date(scheduledIso(effectiveDate, chosenWindow));

  // The one discount rule that applies (track C), decided here from the lines
  // just priced; nothing from the caller is trusted for money.
  const discount = await orderDiscount(
    tx,
    lines.map((l) => ({ unitPriceNgn: l.unit, quantity: l.quantity })),
    input.discountChannel,
  );
  const total = subtotal - discount.discountNgn + input.deliveryFeeNgn;
  const orderNumber = await nextOrderNumber(tx);
  const [o] = await tx
    .insert(saleOrder)
    .values({
      orderNumber,
      branchId: input.branchId,
      channel: "online",
      customerId,
      status: "confirmed",
      isPreorder: orderIsPreorder,
      subtotalNgn: subtotal,
      discountNgn: discount.discountNgn,
      discountRuleId: discount.ruleId,
      discountLabel: discount.label,
      deliveryFeeNgn: input.deliveryFeeNgn,
      totalNgn: total,
      paymentMethod: "card",
      paymentStatus: "pending",
      paymentProvider: input.paymentProvider,
      createdAtLocal: new Date(),
      idempotencyKey: input.idempotencyKey,
      scheduledDeliveryAt,
      deliveryState: input.deliveryState,
      deliveryQuoteRef: input.deliveryQuoteRef,
      deliveryAddressCode: input.deliveryAddressCode,
      deliveryAddressFormatted: input.deliveryAddressFormatted,
      notes: input.notes,
      altPhone: input.customer.altPhone,
    })
    .returning();
  if (!o) throw new BusinessError("internal_error", "order insert failed", 500);

  const expiresAt = new Date(Date.now() + 30 * 60_000); // 30-min hold for online
  for (const l of lines) {
    await tx.insert(saleOrderItem).values({
      saleOrderId: o.id,
      productId: l.productId,
      variantId: l.variantId,
      productPriceId: l.priceId,
      quantity: l.quantity,
      unitPriceNgn: l.unit,
      lineTotalNgn: l.unit * l.quantity,
    });
    // Factory-backed orders deduct stock at fulfilment, not now: nothing to reserve.
    if (!orderIsPreorder) {
      await tx.insert(stockReservation).values({
        saleOrderId: o.id,
        branchId: input.branchId,
        productId: l.productId,
        variantId: l.variantId,
        quantity: l.quantity,
        expiresAt,
      });
    }
  }
  // Gather flavour + size names for the notification line items.
  const itemRows = await tx
    .select({
      qty: saleOrderItem.quantity,
      lineTotal: saleOrderItem.lineTotalNgn,
      name: product.name,
      sizeMl: productVariant.sizeMl,
    })
    .from(saleOrderItem)
    .leftJoin(product, eq(product.id, saleOrderItem.productId))
    .leftJoin(productVariant, eq(productVariant.id, saleOrderItem.variantId))
    .where(eq(saleOrderItem.saleOrderId, o.id));
  const items = itemRows.map((r) => ({
    name: r.name ?? "Item",
    size: r.sizeMl ? `${r.sizeMl}ml` : "",
    qty: r.qty,
    line_total_ngn: r.lineTotal,
  }));
  // Tell the owner (and anyone else subscribed) that a new online order
  // just landed and is waiting on payment.
  await tx.insert(outboxEvent).values({
    eventType: "sale.online_placed",
    payload: {
      sale_order_id: o.id,
      order_number: o.orderNumber,
      total_ngn: total,
      discount_ngn: discount.discountNgn,
      discount_label: discount.label,
      customer_name: input.customer.name,
      customer_phone: normalizedPhone,
      scheduled_delivery_at: o.scheduledDeliveryAt
        ? o.scheduledDeliveryAt.toISOString()
        : null,
      delivery_state: o.deliveryState ?? null,
      items,
    },
  });
  return { order: o, customerEmail: input.customer.email };
}
