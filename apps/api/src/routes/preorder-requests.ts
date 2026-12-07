/**
 * Staff side of pre-order requests (website updates, December 2026, track D),
 * mounted at /v1/preorder-requests.
 *
 *   GET  /                 the list, newest first (?status=requested|accepted|declined|all)
 *   GET  /:id/message      the message for a decided request, to copy or open in WhatsApp
 *   POST /:id/accept       { delivery_date, delivery_window?, notify_method, note? }
 *   POST /:id/decline      { reason?, notify_method? }
 *
 * Seeing the list needs sales.view, deciding needs orders.manage: the same
 * capabilities as the online-orders screens, so the owner and the till staff
 * who look after online orders can both use it. Branch staff see only their own
 * branch, as on the online-orders queue. Both decisions are audited.
 */
import { Hono, type Context } from "hono";
import { z } from "zod";
import { and, desc, eq, type SQL } from "drizzle-orm";
import { adminUser, customer, saleOrder, PREORDER_NOTIFY_METHODS, type DbClient } from "@ms/db";
import { requireAuth, requireCapability } from "../middleware/auth.js";
import { writeAudit } from "../middleware/audit.js";
import { BusinessError } from "../lib/errors.js";
import { getActiveProvider } from "../payments/provider.js";
import {
  acceptPreorderRequest,
  customerMessageFor,
  declinePreorderRequest,
  requestItems,
  sendPreorderWhatsapp,
  type WhatsappOutcome,
} from "../lib/preorder-request.js";

const AcceptBody = z
  .object({
    delivery_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose the delivery date."),
    delivery_window: z.enum(["morning", "afternoon", "evening"]).optional(),
    notify_method: z.enum(PREORDER_NOTIFY_METHODS),
    note: z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), z.string().trim().max(500).optional()),
  })
  .strict();

const DeclineBody = z
  .object({
    reason: z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), z.string().trim().max(500).optional()),
    notify_method: z.enum(PREORDER_NOTIFY_METHODS).default("manual"),
  })
  .strict();

const STATUS_FILTER = z.enum(["requested", "accepted", "declined", "all"]).default("requested");

type OrderRow = typeof saleOrder.$inferSelect;

/** Branch staff are kept to their own branch; everyone else sees all. */
function scopedBranch(c: Context): string | null {
  const auth = c.get("auth");
  return auth.role === "branch_staff" ? (auth.branchId ?? "00000000-0000-0000-0000-000000000000") : null;
}

function auditShape(o: OrderRow) {
  return {
    order_number: o.orderNumber,
    status: o.status,
    preorder_request_status: o.preorderRequestStatus,
    is_preorder: o.isPreorder,
    total_ngn: o.totalNgn,
    discount_ngn: o.discountNgn,
    scheduled_delivery_at: o.scheduledDeliveryAt?.toISOString() ?? null,
    preorder_pay_by: o.preorderPayBy?.toISOString() ?? null,
    preorder_notify_method: o.preorderNotifyMethod,
    preorder_decline_reason: o.preorderDeclineReason,
    preorder_accept_note: o.preorderAcceptNote,
  };
}

export function preorderRequestRoutes(db: DbClient) {
  const r = new Hono();
  r.use("*", requireAuth());

  r.get("/", requireCapability("sales.view"), async (c) => {
    const status = STATUS_FILTER.parse(c.req.query("status") ?? undefined);
    const branchId = scopedBranch(c);
    const conds: SQL[] = [eq(saleOrder.isPreorderRequest, true)];
    if (status !== "all") conds.push(eq(saleOrder.preorderRequestStatus, status));
    if (branchId) conds.push(eq(saleOrder.branchId, branchId));
    const rows = await db
      .select({
        o: saleOrder,
        customer_name: customer.name,
        customer_phone: customer.phone,
        customer_email: customer.email,
        decided_by_name: adminUser.name,
      })
      .from(saleOrder)
      .leftJoin(customer, eq(customer.id, saleOrder.customerId))
      .leftJoin(adminUser, eq(adminUser.id, saleOrder.preorderDecidedByUserId))
      .where(and(...conds))
      .orderBy(desc(saleOrder.createdAt))
      .limit(200);
    const items = await requestItems(db, rows.map((x) => x.o.id));
    return c.json({
      data: rows.map(({ o, ...x }) => ({
        id: o.id,
        order_number: o.orderNumber,
        branch_id: o.branchId,
        status: o.status,
        payment_status: o.paymentStatus,
        preorder_request_status: o.preorderRequestStatus,
        created_at: o.createdAt.toISOString(),
        customer_name: x.customer_name,
        customer_phone: x.customer_phone,
        customer_email: x.customer_email,
        delivery_address: o.deliveryAddressFormatted,
        delivery_state: o.deliveryState,
        wanted_date: o.preorderWantedDate,
        notes: o.notes,
        subtotal_ngn: o.subtotalNgn,
        discount_ngn: o.discountNgn,
        discount_label: o.discountLabel,
        total_ngn: o.totalNgn,
        scheduled_delivery_at: o.scheduledDeliveryAt?.toISOString() ?? null,
        pay_by: o.preorderPayBy?.toISOString() ?? null,
        decided_at: o.preorderDecidedAt?.toISOString() ?? null,
        decided_by_name: x.decided_by_name,
        notify_method: o.preorderNotifyMethod,
        decline_reason: o.preorderDeclineReason,
        accept_note: o.preorderAcceptNote,
        items: items.get(o.id) ?? [],
      })),
    });
  });

  async function loadDecided(c: Context, id: string): Promise<OrderRow> {
    if (!z.string().uuid().safeParse(id).success) throw new BusinessError("not_found", "pre-order request not found", 404);
    const branchId = scopedBranch(c);
    const [o] = await db.select().from(saleOrder).where(eq(saleOrder.id, id));
    if (!o || !o.isPreorderRequest || (branchId && o.branchId !== branchId)) {
      throw new BusinessError("not_found", "pre-order request not found", 404);
    }
    return o;
  }

  r.get("/:id/message", requireCapability("sales.view"), async (c) => {
    const o = await loadDecided(c, c.req.param("id"));
    if (o.preorderRequestStatus === "requested") {
      throw new BusinessError("conflict", "This request has not been decided yet.", 409);
    }
    const m = await customerMessageFor(db, o);
    return c.json({ data: { order_number: o.orderNumber, text: m.text, wa_link: m.wa_link, order_url: m.order_url } });
  });

  /** After a decision: the message, and the WhatsApp send when staff chose it. */
  async function respond(c: Context, order: OrderRow, userId: string) {
    const m = await customerMessageFor(db, order);
    let whatsapp: WhatsappOutcome | null = null;
    if (order.preorderNotifyMethod === "whatsapp") {
      whatsapp = await sendPreorderWhatsapp(db, {
        order,
        text: m.text,
        orderUrl: m.order_url,
        customerName: m.name,
        userId,
      });
    }
    return {
      id: order.id,
      order_number: order.orderNumber,
      status: order.status,
      preorder_request_status: order.preorderRequestStatus,
      total_ngn: order.totalNgn,
      pay_by: order.preorderPayBy?.toISOString() ?? null,
      notify_method: order.preorderNotifyMethod,
      message: { text: m.text, wa_link: m.wa_link, order_url: m.order_url },
      whatsapp,
    };
  }

  r.post("/:id/accept", requireCapability("orders.manage"), async (c) => {
    const id = c.req.param("id");
    if (!z.string().uuid().safeParse(id).success) throw new BusinessError("not_found", "pre-order request not found", 404);
    const body = AcceptBody.parse(await c.req.json());
    const auth = c.get("auth");
    const provider = await getActiveProvider(db);
    const { before, order } = await db.transaction((tx) =>
      acceptPreorderRequest(tx, {
        id,
        branchId: scopedBranch(c),
        userId: auth.userId,
        deliveryDate: body.delivery_date,
        deliveryWindow: body.delivery_window ?? null,
        notifyMethod: body.notify_method,
        note: body.note ?? null,
        paymentProvider: provider,
      }),
    );
    const data = await respond(c, order, auth.userId);
    await writeAudit(db, c, {
      action: "preorder_request.accept",
      entityType: "sale_order",
      entityId: order.id,
      before: auditShape(before),
      after: { ...auditShape(order), whatsapp_sent: data.whatsapp?.sent ?? null },
    });
    return c.json({ data });
  });

  r.post("/:id/decline", requireCapability("orders.manage"), async (c) => {
    const id = c.req.param("id");
    if (!z.string().uuid().safeParse(id).success) throw new BusinessError("not_found", "pre-order request not found", 404);
    const body = DeclineBody.parse(await c.req.json().catch(() => ({})));
    const auth = c.get("auth");
    const { before, order } = await db.transaction((tx) =>
      declinePreorderRequest(tx, {
        id,
        branchId: scopedBranch(c),
        userId: auth.userId,
        reason: body.reason ?? null,
        notifyMethod: body.notify_method,
      }),
    );
    const data = await respond(c, order, auth.userId);
    await writeAudit(db, c, {
      action: "preorder_request.decline",
      entityType: "sale_order",
      entityId: order.id,
      before: auditShape(before),
      after: { ...auditShape(order), whatsapp_sent: data.whatsapp?.sent ?? null },
    });
    return c.json({ data });
  });

  return r;
}
