/**
 * Server-side GA4 `purchase` for paid online orders (GA4 Measurement Protocol).
 *
 * Why: the browser's `purchase` only fires if the shopper comes back to the
 * order page after OPay in the same browser. On phones (and inside the
 * Instagram/Facebook in-app browsers) that often fails, so GA4 showed 0
 * purchases in Nov 2026 while 20 online orders were paid after GA went live.
 *
 * Off unless GA_API_SECRET is set (GA4 → Admin → Data streams → the web stream
 * → Measurement Protocol API secrets). It sends as the shopper's own GA client
 * and session when the checkout saved them (checkout_attempt_log,
 * stage "payment_redirect"), so the sale keeps its traffic source and GA can
 * dedupe it against the browser's `purchase` by transaction_id.
 *
 * Never throws: analytics must not make the outbox retry an event (which would
 * resend the owner's Telegram alert and the customer's email).
 */
import { and, desc, eq } from "drizzle-orm";
import { checkoutAttemptLog, product, productVariant, saleOrder, saleOrderItem, type DbClient } from "@ms/db";
import pino from "pino";

const logger = pino({ name: "ga4" });

/** Same web stream as apps/customer/src/lib/analytics.ts (public, not a secret). */
const DEFAULT_MEASUREMENT_ID = "G-CDQFRG2K0M";

export interface GaPurchaseInput {
  orderNumber: string;
  totalNgn: number;
  deliveryFeeNgn: number;
  /** The discount rule's name when the order had one (track C); sent as GA4's `coupon`. */
  discountLabel?: string | null;
  clientId: string | null;
  sessionId: string | null;
  items: { id: string; name: string; sizeMl: number | null; priceNgn: number; quantity: number }[];
}

/**
 * A stand-in client id when the shopper's own is unknown. Stable per order, so
 * a retried send is still the same "visitor" and GA dedupes it.
 */
export function fallbackClientId(orderNumber: string): string {
  let h = 0;
  for (const ch of orderNumber) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `${h}.${orderNumber.replace(/\D/g, "").slice(-10) || "0"}`;
}

/** The Measurement Protocol body. Pure, for tests. */
export function buildPurchaseBody(input: GaPurchaseInput): Record<string, unknown> {
  const params: Record<string, unknown> = {
    transaction_id: input.orderNumber,
    currency: "NGN",
    value: input.totalNgn,
    shipping: input.deliveryFeeNgn,
    items: input.items.map((i) => ({
      item_id: i.id,
      item_name: i.name,
      ...(i.sizeMl ? { item_variant: `${i.sizeMl}ml` } : {}),
      price: i.priceNgn,
      quantity: i.quantity,
    })),
  };
  // `value` is the order total, which is already after any discount.
  if (input.discountLabel) params.coupon = input.discountLabel;
  if (input.sessionId) params.session_id = input.sessionId;
  return {
    client_id: input.clientId ?? fallbackClientId(input.orderNumber),
    events: [{ name: "purchase", params }],
  };
}

/** Load the order and send its `purchase`. Online orders only. Never throws. */
export async function sendGaPurchase(db: DbClient, saleOrderId: string): Promise<void> {
  const secret = process.env.GA_API_SECRET;
  if (!secret) return;
  const measurementId = process.env.GA_MEASUREMENT_ID || DEFAULT_MEASUREMENT_ID;
  try {
    const [o] = await db
      .select({
        orderNumber: saleOrder.orderNumber,
        channel: saleOrder.channel,
        totalNgn: saleOrder.totalNgn,
        deliveryFeeNgn: saleOrder.deliveryFeeNgn,
        discountNgn: saleOrder.discountNgn,
        discountLabel: saleOrder.discountLabel,
      })
      .from(saleOrder)
      .where(eq(saleOrder.id, saleOrderId));
    if (!o || o.channel !== "online") return;

    const lines = await db
      .select({
        id: product.id,
        name: product.name,
        sizeMl: productVariant.sizeMl,
        priceNgn: saleOrderItem.unitPriceNgn,
        quantity: saleOrderItem.quantity,
      })
      .from(saleOrderItem)
      .innerJoin(product, eq(product.id, saleOrderItem.productId))
      .leftJoin(productVariant, eq(productVariant.id, saleOrderItem.variantId))
      .where(eq(saleOrderItem.saleOrderId, saleOrderId));

    const [log] = await db
      .select({ response: checkoutAttemptLog.responseJson })
      .from(checkoutAttemptLog)
      .where(and(eq(checkoutAttemptLog.orderNumber, o.orderNumber), eq(checkoutAttemptLog.stage, "payment_redirect")))
      .orderBy(desc(checkoutAttemptLog.createdAt))
      .limit(1);
    const r = (log?.response ?? {}) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" && /^[\d.]+$/.test(v) ? v : null);

    const body = buildPurchaseBody({
      orderNumber: o.orderNumber,
      totalNgn: o.totalNgn,
      deliveryFeeNgn: o.deliveryFeeNgn ?? 0,
      discountLabel: o.discountNgn > 0 ? o.discountLabel : null,
      clientId: str(r.ga_client_id),
      sessionId: str(r.ga_session_id),
      items: lines.map((l) => ({ ...l, sizeMl: l.sizeMl ?? null })),
    });
    const url =
      `https://www.google-analytics.com/mp/collect?measurement_id=${encodeURIComponent(measurementId)}` +
      `&api_secret=${encodeURIComponent(secret)}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) logger.warn({ status: res.status, orderNumber: o.orderNumber }, "ga4 purchase not accepted");
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err), saleOrderId }, "ga4 purchase failed");
  }
}
