/**
 * Pre-order requests (website updates, December 2026, track D).
 *
 * A pre-order is a request: the customer asks for juice we may not have (sold
 * out), staff accept or decline, and the customer pays only after an accept.
 * An out-of-season juice cannot be requested or accepted (owner rule, 7 Dec
 * 2026): it is not for sale in any form until it is switched back in season. The request is a sale_order row from the first moment, so
 * its order number never changes when it becomes an order.
 *
 *   requested  status 'draft', payment pending, no reservation, no payment
 *              session. Ignored by every list, report, queue and job
 *              (liveSaleOrder in @ms/db).
 *   accepted   status 'confirmed', is_preorder = true, pay by preorder_pay_by
 *              (48h, sooner when delivery is near). Pays through the normal "pay again" session; once paid
 *              it is in the existing pre-order fulfilment queue.
 *   declined   status 'cancelled', cancel_reason 'preorder_declined'. Never paid.
 *
 * Unlike placeOnlineOrder there is no stock check and no reservation: any
 * active, in-season juice may be requested, sold out included. Customer
 * and pricing come from the same helpers placeOnlineOrder uses.
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  customer,
  inboxConversation,
  inboxPhoneNumber,
  outboxEvent,
  product,
  productVariant,
  saleOrder,
  saleOrderItem,
  type DbClient,
  type PreorderNotifyMethod,
} from "@ms/db";
import {
  InboxSendError,
  isOutOfSeason,
  metaConfigFromEnv,
  nextOrderNumber,
  orderTemplateApproved,
  sendFromConversation,
} from "@ms/domain";
import {
  greetingName,
  orderPageUrl,
  orderUpdateParams,
  preorderAcceptMessage,
  preorderDeclineMessage,
  preorderPayBy,
  scheduledIso,
  waMeLink,
  windowOfInstant,
  windowsForDate,
  type DeliveryWindow,
} from "@ms/shared";
import { BusinessError } from "./errors.js";
import { orderDiscount } from "./discounts.js";
import { lagosDateStr, priceOrderLines, resolveOrderCustomer, type PlaceOnlineOrderInput } from "./online-order.js";
import type { PaymentProvider } from "../payments/provider.js";
import { logger } from "../logger.js";

type Tx = Parameters<Parameters<DbClient["transaction"]>[0]>[0];
type OrderRow = typeof saleOrder.$inferSelect;

/** cancel_reason on a declined request (kept apart from 'payment_expired', which the late-payment sweep watches). */
export const PREORDER_DECLINED_REASON = "preorder_declined";

/** The customer site, for order page links (same rule as the OPay return URL). */
export function storefrontBase(): string {
  return (
    process.env.PUBLIC_CUSTOMER_URL ||
    (process.env.PUBLIC_ADMIN_URL ?? "https://www.mrssamuel.com").replace("admin.", "www.")
  ).replace(/\/+$/, "");
}

export interface PlacePreorderRequestInput {
  branchId: string;
  idempotencyKey: string;
  customer: { name: string; phone: string; email: string | null; address: string; altPhone: string | null };
  items: PlaceOnlineOrderInput["items"];
  deliveryState: string | null;
  /** Lagos calendar date the customer asked for (YYYY-MM-DD), already validated. */
  wantedDate: string;
  notes: string | null;
}

/** Save a customer's request. Nothing is reserved, charged or promised. */
export async function placePreorderRequest(
  tx: Tx,
  input: PlacePreorderRequestInput,
): Promise<{ order: OrderRow }> {
  const { customerId, normalizedPhone } = await resolveOrderCustomer(tx, input);
  const { lines, subtotal } = await priceOrderLines(tx, input.items);

  const inactive = lines.filter((l) => !l.active);
  if (inactive.length > 0) {
    throw new BusinessError(
      "validation_failed",
      `We no longer make: ${[...new Set(inactive.map((l) => `${l.name} ${l.sizeMl}ml`))].join(", ")}. Remove it and try again.`,
      422,
      { lines: inactive.map((l) => ({ variant_id: l.variantId, name: l.name, size_ml: l.sizeMl })) },
    );
  }

  // Seasonal Blends: an out-of-season juice cannot be pre-ordered either
  // (same code and wording as placeOnlineOrder).
  const outOfSeason = lines.filter((l) => l.outOfSeason);
  if (outOfSeason.length > 0) {
    throw new BusinessError(
      "out_of_season",
      `Out of season: ${[...new Set(outOfSeason.map((l) => l.name))].join(", ")}. Back when the fruit is.`,
      409,
      { lines: outOfSeason.map((l) => ({ variant_id: l.variantId, name: l.name, size_ml: l.sizeMl })) },
    );
  }

  // The discount the customer would get today, shown on their request. It is
  // worked out again when staff accept, from the rules live at that moment.
  const discount = await orderDiscount(
    tx,
    lines.map((l) => ({ unitPriceNgn: l.unit, quantity: l.quantity })),
    "online",
  );
  const total = subtotal - discount.discountNgn;
  const orderNumber = await nextOrderNumber(tx);
  const [o] = await tx
    .insert(saleOrder)
    .values({
      orderNumber,
      branchId: input.branchId,
      channel: "online",
      customerId,
      status: "draft",
      isPreorder: false,
      isPreorderRequest: true,
      preorderRequestStatus: "requested",
      preorderWantedDate: input.wantedDate,
      subtotalNgn: subtotal,
      discountNgn: discount.discountNgn,
      discountRuleId: discount.ruleId,
      discountLabel: discount.label,
      // Like any scheduled website order, a pre-order is delivered at ₦0 here;
      // staff arrange the delivery.
      deliveryFeeNgn: 0,
      totalNgn: total,
      paymentMethod: "card",
      paymentStatus: "pending",
      // Stamped at acceptance, when a payment session can first be opened.
      paymentProvider: null,
      createdAtLocal: new Date(),
      idempotencyKey: input.idempotencyKey,
      deliveryState: input.deliveryState,
      deliveryAddressFormatted: input.customer.address,
      notes: input.notes,
      altPhone: input.customer.altPhone,
    })
    .returning();
  if (!o) throw new BusinessError("internal_error", "request insert failed", 500);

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
  }

  // Tell the owner, the same way a new online order does, worded as a request.
  await tx.insert(outboxEvent).values({
    eventType: "sale.preorder_requested",
    payload: {
      sale_order_id: o.id,
      order_number: o.orderNumber,
      total_ngn: total,
      discount_ngn: discount.discountNgn,
      discount_label: discount.label,
      customer_name: input.customer.name,
      customer_phone: normalizedPhone,
      wanted_date: input.wantedDate,
      delivery_state: o.deliveryState ?? null,
      items: lines.map((l) => ({
        name: l.name,
        size: `${l.sizeMl}ml`,
        qty: l.quantity,
        line_total_ngn: l.unit * l.quantity,
      })),
    },
  });
  return { order: o };
}

/** Lock a request row and check it is still waiting for a decision. */
async function lockRequested(tx: Tx, id: string, branchId: string | null): Promise<OrderRow> {
  const [o] = await tx.select().from(saleOrder).where(eq(saleOrder.id, id)).for("update");
  if (!o || !o.isPreorderRequest || (branchId && o.branchId !== branchId)) {
    throw new BusinessError("not_found", "pre-order request not found", 404);
  }
  if (o.preorderRequestStatus !== "requested" || o.status !== "draft") {
    throw new BusinessError(
      "conflict",
      o.preorderRequestStatus === "accepted"
        ? "This request was already accepted."
        : "This request was already declined.",
      409,
      { reason: "already_decided", preorder_request_status: o.preorderRequestStatus },
    );
  }
  return o;
}

export interface AcceptInput {
  id: string;
  /** Restrict to this branch (branch staff); null = any. */
  branchId: string | null;
  userId: string;
  /** Lagos calendar date (YYYY-MM-DD) staff will deliver on. */
  deliveryDate: string;
  /** The part of the day staff will deliver in; null = the first one offered that day. */
  deliveryWindow: DeliveryWindow | null;
  notifyMethod: PreorderNotifyMethod;
  note: string | null;
  paymentProvider: PaymentProvider;
  now?: Date;
}

/**
 * Staff accept: the request becomes an order waiting for payment. Same row,
 * same order number. The discount is worked out again from today's rules on
 * the prices the customer was shown.
 */
export async function acceptPreorderRequest(
  tx: Tx,
  input: AcceptInput,
): Promise<{ before: OrderRow; order: OrderRow }> {
  const now = input.now ?? new Date();
  if (input.deliveryDate < lagosDateStr(now.getTime())) {
    throw new BusinessError("validation_failed", "The delivery date can't be in the past.", 422);
  }
  // The customer is shown the time of day, so it must be one we deliver in
  // on that date (there are no Sunday mornings).
  const offered = windowsForDate(input.deliveryDate);
  const deliveryWindow = input.deliveryWindow ?? offered[0] ?? "afternoon";
  if (!offered.includes(deliveryWindow)) {
    throw new BusinessError(
      "validation_failed",
      "We don't deliver at that time of day on that date. Choose another time.",
      422,
    );
  }
  const before = await lockRequested(tx, input.id, input.branchId);
  const items = await tx
    .select({
      unit: saleOrderItem.unitPriceNgn,
      qty: saleOrderItem.quantity,
      name: product.name,
      isSeasonal: product.isSeasonal,
      inSeason: product.inSeason,
    })
    .from(saleOrderItem)
    .innerJoin(product, eq(product.id, saleOrderItem.productId))
    .where(eq(saleOrderItem.saleOrderId, before.id));
  // A juice that went out of season after the request was sent: it cannot
  // become an order. Staff decline, or switch the juice back in season first.
  const gone = [...new Set(items.filter((i) => isOutOfSeason(i)).map((i) => i.name))];
  if (gone.length > 0) {
    throw new BusinessError(
      "out_of_season",
      `${gone.join(", ")} is out of season, so this request cannot be accepted. Decline it, or switch the juice back to in season first.`,
      409,
    );
  }
  const discount = await orderDiscount(
    tx,
    items.map((i) => ({ unitPriceNgn: i.unit, quantity: i.qty })),
    "online",
    now,
  );
  const total = before.subtotalNgn - discount.discountNgn + before.deliveryFeeNgn;
  const [order] = await tx
    .update(saleOrder)
    .set({
      status: "confirmed",
      isPreorder: true,
      preorderRequestStatus: "accepted",
      preorderDecidedAt: now,
      preorderDecidedByUserId: input.userId,
      preorderNotifyMethod: input.notifyMethod,
      preorderAcceptNote: input.note,
      preorderPayBy: preorderPayBy(now, input.deliveryDate),
      scheduledDeliveryAt: new Date(scheduledIso(input.deliveryDate, deliveryWindow)),
      discountNgn: discount.discountNgn,
      discountRuleId: discount.ruleId,
      discountLabel: discount.label,
      totalNgn: total,
      paymentProvider: input.paymentProvider,
      updatedAt: now,
    })
    .where(and(eq(saleOrder.id, before.id), eq(saleOrder.status, "draft")))
    .returning();
  if (!order) throw new BusinessError("conflict", "This request was just decided by someone else.", 409);
  return { before, order };
}

export interface DeclineInput {
  id: string;
  branchId: string | null;
  userId: string;
  reason: string | null;
  notifyMethod: PreorderNotifyMethod;
  now?: Date;
}

/** Staff decline: the request is closed. Nothing was charged, so nothing is owed. */
export async function declinePreorderRequest(
  tx: Tx,
  input: DeclineInput,
): Promise<{ before: OrderRow; order: OrderRow }> {
  const now = input.now ?? new Date();
  const before = await lockRequested(tx, input.id, input.branchId);
  const [order] = await tx
    .update(saleOrder)
    .set({
      status: "cancelled",
      cancelReason: PREORDER_DECLINED_REASON,
      cancelledAt: now,
      cancelledByUserId: input.userId,
      preorderRequestStatus: "declined",
      preorderDecidedAt: now,
      preorderDecidedByUserId: input.userId,
      preorderDeclineReason: input.reason,
      preorderNotifyMethod: input.notifyMethod,
      updatedAt: now,
    })
    .where(and(eq(saleOrder.id, before.id), eq(saleOrder.status, "draft")))
    .returning();
  if (!order) throw new BusinessError("conflict", "This request was just decided by someone else.", 409);
  return { before, order };
}

/** The message for a decided request, with what staff need to send it by hand. */
export interface CustomerMessage {
  text: string;
  /** Opens WhatsApp to the customer with the text filled in; null without a usable number. */
  wa_link: string | null;
  order_url: string;
}

export async function customerMessageFor(db: DbClient, order: OrderRow): Promise<CustomerMessage & { name: string | null; phone: string | null }> {
  const [cust] = order.customerId
    ? await db.select({ name: customer.name, phone: customer.phone }).from(customer).where(eq(customer.id, order.customerId))
    : [];
  const orderUrl = orderPageUrl(storefrontBase(), order.orderNumber);
  const text =
    order.preorderRequestStatus === "accepted"
      ? preorderAcceptMessage({
          customerName: cust?.name ?? null,
          orderNumber: order.orderNumber,
          deliveryDate: order.scheduledDeliveryAt
            ? lagosDateStr(order.scheduledDeliveryAt.getTime())
            : (order.preorderWantedDate ?? ""),
          deliveryWindow: order.scheduledDeliveryAt ? windowOfInstant(order.scheduledDeliveryAt) : null,
          totalNgn: order.totalNgn,
          discountNgn: order.discountNgn,
          discountLabel: order.discountLabel,
          payBy: order.preorderPayBy ?? new Date(),
          orderUrl,
          note: order.preorderAcceptNote,
        })
      : preorderDeclineMessage({
          customerName: cust?.name ?? null,
          orderNumber: order.orderNumber,
          reason: order.preorderDeclineReason,
          orderUrl,
        });
  return { text, wa_link: waMeLink(cust?.phone, text), order_url: orderUrl, name: cust?.name ?? null, phone: cust?.phone ?? null };
}

/** What happened to the WhatsApp send. `sent: false` means staff must send it by hand. */
export interface WhatsappOutcome {
  sent: boolean;
  /** Plain-English reason it was not sent (null when sent). */
  problem: string | null;
}

/**
 * Send the decided-request message through the inbox's one send path
 * (sendFromConversation), from the customer's WhatsApp chat. Inside the
 * 24-hour window the full text goes; outside it only an accept can go, as the
 * approved `order_confirmed` template with the order page as its link. Never
 * throws: anything that stops the send is returned as a problem for staff.
 */
export async function sendPreorderWhatsapp(
  db: DbClient,
  args: { order: OrderRow; text: string; orderUrl: string; customerName: string | null; userId: string },
): Promise<WhatsappOutcome> {
  const byHand = (why: string): WhatsappOutcome => ({
    sent: false,
    problem: `Not sent on WhatsApp: ${why.replace(/\.+$/, "")}. Send the message by hand.`,
  });
  try {
    if (!args.order.customerId) return byHand("the request has no customer");
    // The customer's WhatsApp chat on a business phone line, most recently written in first.
    const [conv] = await db
      .select({ id: inboxConversation.id, wabaId: inboxPhoneNumber.wabaId })
      .from(inboxConversation)
      .innerJoin(inboxPhoneNumber, eq(inboxPhoneNumber.id, inboxConversation.phoneNumberId))
      .where(
        and(
          eq(inboxConversation.customerId, args.order.customerId),
          eq(inboxConversation.channel, "whatsapp"),
          eq(inboxPhoneNumber.kind, "phone"),
          inArray(inboxPhoneNumber.channels, ["whatsapp", "both"]),
        ),
      )
      .orderBy(sql`${inboxConversation.lastInboundWaAt} DESC NULLS LAST`, desc(inboxConversation.lastActivityAt))
      .limit(1);
    if (!conv) return byHand("there is no WhatsApp chat with this customer in the inbox yet");

    const cfg = metaConfigFromEnv();
    const check = (msg: { status: string; errorMessage: string | null; payload: unknown }): WhatsappOutcome => {
      if (msg.status !== "failed") return { sent: true, problem: null };
      if ((msg.payload as { unconfirmed?: boolean } | null)?.unconfirmed === true) {
        return {
          sent: false,
          problem: "WhatsApp did not answer, so the message may or may not have been sent. Check the chat before sending it again.",
        };
      }
      return byHand(msg.errorMessage ?? "WhatsApp refused it");
    };
    try {
      const msg = await sendFromConversation(db, cfg, {
        conversationId: conv.id,
        userId: args.userId,
        content: { type: "text", body: args.text },
      });
      return check(msg);
    } catch (err) {
      if (!(err instanceof InboxSendError)) throw err;
      const language = process.env.INBOX_TEMPLATE_LANGUAGE || "en";
      if (
        err.code !== "window_closed" ||
        args.order.preorderRequestStatus !== "accepted" ||
        !(await orderTemplateApproved(db, conv.wabaId ?? null, "order_confirmed", language))
      ) {
        return byHand(err.message);
      }
      // Outside the 24-hour window only an approved template may go (rule R30).
      try {
        const msg = await sendFromConversation(db, cfg, {
          conversationId: conv.id,
          userId: args.userId,
          content: {
            type: "template",
            name: "order_confirmed",
            language,
            bodyParams: orderUpdateParams("order_confirmed", {
              firstName: greetingName(args.customerName),
              orderNumber: args.order.orderNumber,
              totalNgn: args.order.totalNgn,
              paymentLink: args.orderUrl,
            }),
          },
        });
        return check(msg);
      } catch (err2) {
        if (!(err2 instanceof InboxSendError)) throw err2;
        return byHand(err2.message);
      }
    }
  } catch (err) {
    logger.error({ err, orderNumber: args.order.orderNumber }, "pre-order request: WhatsApp send failed");
    return byHand("something went wrong sending it");
  }
}

/** Item lines for the staff list, batched. */
export async function requestItems(
  db: DbClient,
  orderIds: string[],
): Promise<Map<string, Array<{ name: string; size_ml: number | null; quantity: number; unit_price_ngn: number; line_total_ngn: number }>>> {
  const out = new Map<string, Array<{ name: string; size_ml: number | null; quantity: number; unit_price_ngn: number; line_total_ngn: number }>>();
  if (orderIds.length === 0) return out;
  const rows = await db
    .select({
      sale_order_id: saleOrderItem.saleOrderId,
      name: product.name,
      size_ml: productVariant.sizeMl,
      quantity: saleOrderItem.quantity,
      unit_price_ngn: saleOrderItem.unitPriceNgn,
      line_total_ngn: saleOrderItem.lineTotalNgn,
    })
    .from(saleOrderItem)
    .leftJoin(product, eq(product.id, saleOrderItem.productId))
    .leftJoin(productVariant, eq(productVariant.id, saleOrderItem.variantId))
    .where(inArray(saleOrderItem.saleOrderId, orderIds));
  for (const { sale_order_id, name, ...rest } of rows) {
    const list = out.get(sale_order_id) ?? [];
    list.push({ name: name ?? "Juice", ...rest });
    out.set(sale_order_id, list);
  }
  return out;
}
