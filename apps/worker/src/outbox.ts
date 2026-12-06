import { eq, asc } from "drizzle-orm";
import {
  outboxEvent,
  customer,
  type DbClient,
} from "@ms/db";
import { isOutsideLagos, templateAlertWording } from "@ms/shared";
import { sendMessage, channels } from "./notifiers/telegram.js";
import { sendEmail } from "./notifiers/email.js";
import { dispatchDeliveryFromEvent } from "./jobs/dispatch-delivery.js";
import { getWorkerDeliveryProvider } from "./delivery-provider.js";
import { sendGaPurchase } from "./ga4.js";
import pino from "pino";

const logger = pino({ base: { service: "ms-worker", part: "outbox" } });
const ADMIN_URL = process.env.PUBLIC_ADMIN_URL ?? "https://admin.mrssamuel.com";
/** The Business Suite (suite spec 02 alerts link to its Channels page). */
const SUITE_URL = (process.env.PUBLIC_SUITE_URL ?? "https://suite.mrssamuel.com").replace(/\/$/, "");

/** Human-friendly delivery time in Lagos, e.g. "Tue 3 Jun, 2:00 PM". */
function lagosTime(iso: unknown): string {
  if (typeof iso !== "string" || !iso) return "the scheduled time";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "the scheduled time";
  return d.toLocaleString("en-NG", {
    timeZone: "Africa/Lagos",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

const LAGOS_OFFSET_MS = 3_600_000; // UTC+1, no DST
const DOW_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Format a stored scheduled_delivery_at ISO string as "Tue 7 Jul · Evening (4–8pm)".
 * The window is derived from the Lagos hour of the instant:
 *   < 12 → Morning (8am–12pm), < 16 → Afternoon (12–4pm), ≥ 16 → Evening (4–8pm).
 * Returns null when the string is absent or invalid.
 */
function lagosDeliveryWindow(iso: unknown): string | null {
  if (typeof iso !== "string" || !iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const l = new Date(d.getTime() + LAGOS_OFFSET_MS);
  const dow = DOW_SHORT[l.getUTCDay()]!;
  const day = l.getUTCDate();
  const mon = MON_SHORT[l.getUTCMonth()]!;
  const h = l.getUTCHours();
  const windowLabel =
    h < 12 ? "Morning (8am–12pm)" : h < 16 ? "Afternoon (12–4pm)" : "Evening (4–8pm)";
  return `${dow} ${day} ${mon} · ${windowLabel}`;
}

function roleLabel(role: string): string {
  return role.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
}

function varianceLines(raw: unknown): string {
  if (!Array.isArray(raw) || raw.length === 0) return "";
  const lines = (raw as Array<{ label?: string; variance?: number; reason?: string | null }>)
    .map((v) => {
      const n = Number(v.variance ?? 0);
      const sign = n > 0 ? "+" : "";
      const reason = v.reason ? ` — ${v.reason}` : "";
      return `• ${v.label ?? "?"}: ${sign}${n}${reason}`;
    })
    .join("\n");
  return `\n${lines}`;
}

function itemLines(payload: Record<string, unknown>): string {
  const items = Array.isArray(payload["items"])
    ? (payload["items"] as Array<Record<string, unknown>>) : [];
  if (!items.length) return "";
  const lines = items.slice(0, 8).map((it) => {
    const qty = Number(it["qty"] ?? 0);
    const name = String(it["name"] ?? "?");
    const size = it["size"] ? ` ${String(it["size"])}` : "";
    const lt = it["line_total_ngn"] != null ? ` — ₦${Number(it["line_total_ngn"]).toLocaleString()}` : "";
    return `• ${qty}× ${name}${size}${lt}`;
  });
  const more = items.length > 8 ? `\n…and ${items.length - 8} more` : "";
  return `\n${lines.join("\n")}${more}`;
}

/**
 * Append the uniform "who · when" footer to a message body. Degrades to the
 * bare body when the event carries no actor (webhook/system events).
 */
export function appendFooter(
  text: string,
  payload: Record<string, unknown>,
  createdAt?: Date | string,
): string {
  if (!text) return text;
  const lines: string[] = [];
  const who: string[] = [];
  if (payload["actor_name"]) who.push(String(payload["actor_name"]));
  if (payload["actor_role"]) who.push(roleLabel(String(payload["actor_role"])));
  if (payload["actor_branch_name"]) who.push(String(payload["actor_branch_name"]));
  if (who.length) lines.push(`👤 ${who.join(" · ")}`);
  if (createdAt) lines.push(`🕒 ${lagosTime(typeof createdAt === "string" ? createdAt : createdAt.toISOString())}`);
  return lines.length ? `${text}\n${lines.join("\n")}` : text;
}

interface FormattedMessage {
  chatIds: (string | undefined)[];
  text: string;
}

/**
 * Map an outbox event onto the channels that care and the message body to
 * send. The owner channel is wired into EVERY event so the owner sees
 * everything that happens in the app. Other channels (branch, factory) are
 * still included where they're directly relevant.
 *
 * Returns chatIds: [] only for events that are processed inline elsewhere
 * (refund requests, delivery requests, payment reminders) so the worker
 * marks them sent without double-dispatching.
 */
export function format(event: { eventType: string; payload: Record<string, unknown> }): FormattedMessage {
  const p = event.payload as Record<string, string>;
  const owner = channels.owner();
  switch (event.eventType) {
    case "stock_transfer.dispatched":
      return {
        chatIds: [channels.branchAjao(), owner],
        text:
          `🚚 *Transfer dispatched*\n` +
          `${p["transfer_number"]}\n` +
          `Factory → Branch\n` +
          `👉 ${ADMIN_URL}/transfers/${p["transfer_id"]}`,
      };
    case "stock_transfer.arrived":
      return {
        chatIds: [channels.factory(), owner],
        text:
          `📦 *Transfer arrived*\n` +
          `${p["transfer_number"]}\n` +
          `Branch is unloading.\n` +
          `👉 ${ADMIN_URL}/transfers/${p["transfer_id"]}`,
      };
    case "stock_transfer.variance_review":
      return {
        chatIds: [owner],
        text:
          `⚠️ *Variance for review*\n` +
          `${p["transfer_number"]}\n` +
          `Please review and approve/dispute.\n` +
          `👉 ${ADMIN_URL}/review`,
      };
    case "stock_transfer.rejected":
      return {
        chatIds: [channels.factory(), owner],
        text:
          `❌ *Transfer rejected*\n` +
          `${p["transfer_number"]}\n` +
          `Reason: ${p["reason"]}\n` +
          `👉 ${ADMIN_URL}/transfers/${p["transfer_id"]}`,
      };
    case "stock_transfer.count_corrected": {
      // Adjusting "sent" moves the factory ledger; "received" moves the
      // branch ledger. Loop the side that moved into the alert so the
      // people whose count just changed see it too.
      const side = p["side"];
      const sideChannel = side === "sent" ? channels.factory() : channels.branchAjao();
      const delta = Number(p["delta"]);
      const sign = delta > 0 ? "+" : "";
      return {
        chatIds: [owner, sideChannel],
        text:
          `🔧 *Count corrected*\n` +
          `${p["transfer_number"]} · ${side} ${p["old_quantity"]} → ${p["new_quantity"]} (${sign}${delta})\n` +
          `Reason: ${p["reason"]}\n` +
          `👉 ${ADMIN_URL}/transfers/${p["transfer_id"]}`,
      };
    }
    case "stock_adjustment.recorded": {
      // Owner-initiated inventory adjustment. Group of one-or-more product
      // balance corrections. Owner always sees it; factory channel sees it
      // for factory adjustments; branch channel sees it for branch adjustments.
      const items = Array.isArray(event.payload["items"])
        ? (event.payload["items"] as Array<Record<string, unknown>>)
        : [];
      const lines = items
        .slice(0, 5)
        .map((it) => {
          const name = String(it["product_name"] ?? it["product_id"] ?? "?");
          const oldQ = Number(it["old_quantity"] ?? 0);
          const newQ = Number(it["new_quantity"] ?? 0);
          const d = Number(it["delta"] ?? 0);
          const sign = d > 0 ? "+" : "";
          return ` • ${name}  ${oldQ} → ${newQ} (${sign}${d})`;
        })
        .join("\n");
      const more = items.length > 5 ? `\n…and ${items.length - 5} more` : "";
      const note = p["reason_note"] ? `\n_${String(p["reason_note"])}_` : "";
      const sideChannel =
        p["location_type"] === "factory" ? channels.factory() : channels.branchAjao();
      return {
        chatIds: [owner, sideChannel],
        text:
          `📒 *Inventory adjustment*\n` +
          `${p["location_type"]} · ${p["reason_code"]}\n` +
          `${lines}${more}${note}\n` +
          `👉 ${ADMIN_URL}/owner/inventory`,
      };
    }
    case "packaging.purchase_recorded": {
      // Owner records a packaging-material purchase. The factory who needs
      // bottles is the audience along with the owner.
      const lines = [
        `🧴 *Packaging purchase*`,
        p["supplier_name"]
          ? `${p["supplier_name"]} · ₦${Number(p["total_cost_ngn"]).toLocaleString()}`
          : `₦${Number(p["total_cost_ngn"]).toLocaleString()}`,
        `${Number(p["quantity"]).toLocaleString()} × ${p["material_name"]}`,
        `👉 ${ADMIN_URL}/owner/packaging`,
      ];
      return {
        chatIds: [owner],
        text: lines.filter(Boolean).join("\n"),
      };
    }
    case "packaging.stock_adjusted": {
      // Owner manually corrected a packaging on-hand count. Owner always sees
      // it; the side channel for the location that moved sees it too.
      const delta = Number(p["delta"]);
      const sign = delta > 0 ? "+" : "";
      const sideChannel =
        p["location_type"] === "factory" ? channels.factory() : channels.branchAjao();
      const note = p["note"] ? `\n_${String(p["note"])}_` : "";
      return {
        chatIds: [owner, sideChannel],
        text:
          `🔧 *Packaging count corrected*\n` +
          `${p["material_name"]}  ${p["old_count"]} → ${p["new_count"]} (${sign}${delta})\n` +
          `Reason: ${p["reason"]}${note}\n` +
          `👉 ${ADMIN_URL}/owner/packaging`,
      };
    }
    case "sale_return.pending_approval":
      return {
        chatIds: [owner],
        text:
          `↩️ *Return pending review*\n` +
          `${p["return_number"]} · ₦${p["refund_amount_ngn"]}\n` +
          `Reason: ${p["reason"]}\n` +
          `👉 ${ADMIN_URL}/review`,
      };
    case "daily_close.late":
      return {
        chatIds: [owner, channels.branchAjao()],
        text:
          `⏰ *Shift-end report overdue*\n` +
          `${p["branch_name"]} hasn't filed for ${p["business_date"]}.\n` +
          `👉 ${ADMIN_URL}/branch/close`,
      };
    case "daily_close.submitted":
      return {
        chatIds: [owner],
        text:
          `📋 *Shift-end report filed*\n` +
          `${p["business_date"]}${p["filed_by"] ? ` · by ${p["filed_by"]}` : ""}\n` +
          `Transfers: ₦${p["transfer_ngn"] ?? "?"} · Variance: ₦${p["variance_ngn"] ?? "0"}` +
          varianceLines(event.payload["variances"]) +
          `\n👉 ${ADMIN_URL}/owner/closes`,
      };
    case "shift_open.submitted":
      return {
        chatIds: [owner],
        text:
          `🌅 *Shift start — opening count filed*\n` +
          `${p["business_date"]}${p["opened_by"] ? ` · by ${p["opened_by"]}` : ""}\n` +
          `Opening variances: ${p["variance_count"] ?? 0}` +
          varianceLines(event.payload["variances"]) +
          `\n👉 ${ADMIN_URL}/branch/shift-start`,
      };
    case "sale.online_placed": {
      const scheduledWindow = lagosDeliveryWindow(event.payload["scheduled_delivery_at"]);
      // Track C: say when the total is after a discount, so it matches the items.
      const discountNgn = Number(event.payload["discount_ngn"] ?? 0);
      const discountLine =
        discountNgn > 0
          ? `\n🏷️ ${String(event.payload["discount_label"] ?? "Discount")}: -₦${discountNgn.toLocaleString()}`
          : "";
      return {
        chatIds: [owner],
        text:
          `🆕 *New online order*\n` +
          `${p["order_number"]} · ₦${p["total_ngn"]}\n` +
          `${p["customer_name"]} · ${p["customer_phone"]}` +
          itemLines(event.payload) +
          discountLine +
          (scheduledWindow ? `\n📅 Scheduled: *${scheduledWindow}*` : "") +
          `\nWaiting on payment.\n` +
          `👉 ${ADMIN_URL}/owner/orders/${p["sale_order_id"]}`,
      };
    }
    case "sale.preorder_requested": {
      // Track D: a customer asked for a pre-order. It is a request, not an
      // order: nothing is reserved or paid until staff accept it.
      const discountNgn = Number(event.payload["discount_ngn"] ?? 0);
      const discountLine =
        discountNgn > 0
          ? `\n🏷️ ${String(event.payload["discount_label"] ?? "Discount")}: -₦${discountNgn.toLocaleString()}`
          : "";
      const wanted = p["wanted_date"];
      return {
        chatIds: [owner],
        text:
          `📝 *New pre-order request*\n` +
          `${p["order_number"]} · ₦${p["total_ngn"]}\n` +
          `${p["customer_name"]} · ${p["customer_phone"]}` +
          itemLines(event.payload) +
          discountLine +
          (wanted ? `\n📅 Wanted for: *${wanted}*` : "") +
          `\nNot an order yet. Accept or decline it.\n` +
          `👉 ${ADMIN_URL}/owner/preorder-requests`,
      };
    }
    case "sale.paid_online": {
      const scheduled = p["scheduled_delivery_at"];
      const state = p["delivery_state"];
      const outsideLagos = isOutsideLagos(state);
      if (scheduled || outsideLagos) {
        const reasons: string[] = [];
        if (scheduled) reasons.push(`📅 Scheduled: *${lagosTime(scheduled)}*`);
        if (outsideLagos) reasons.push(`🚚 Outside Lagos: *${state}* (delivery ₦0)`);
        return {
          chatIds: [owner],
          text:
            `💰 *Online order paid — MANUAL FULFILMENT*\n` +
            `${p["order_number"]} · ₦${p["total_ngn"] ?? "?"}\n` +
            `${reasons.join("\n")}\n` +
            `Rider NOT dispatched — arrange delivery yourself, then mark delivered.\n` +
            `👉 ${ADMIN_URL}/owner/orders/${p["sale_order_id"]}`,
        };
      }
      return {
        chatIds: [owner],
        text:
          `💰 *Online order paid*\n` +
          `${p["order_number"]} · ₦${p["total_ngn"] ?? "?"}\n` +
          `Stock decremented; delivery dispatch queued.\n` +
          `👉 ${ADMIN_URL}/owner/orders/${p["sale_order_id"]}`,
      };
    }
    case "sale.branch_sold":
      return {
        chatIds: [owner],
        text:
          `🛒 *Branch sale*\n` +
          `${p["order_number"]} · ₦${p["total_ngn"]} · ${p["channel"]}` +
          itemLines(event.payload) +
          `\n👉 ${ADMIN_URL}/branch/sales/${p["sale_order_id"]}`,
      };
    case "payment.refund_request":
      return {
        chatIds: [owner],
        text:
          `💸 *Refund initiated*\n` +
          `Return ${p["return_number"] ?? "?"} · ₦${p["amount_ngn"]}\n` +
          `Pay this back manually and mark it settled.`,
      };
    case "sale.payment_reminder":
      // Email reminder handled inline; ping owner so they know one was sent.
      return {
        chatIds: [owner],
        text:
          `⏳ *Payment reminder sent*\n` +
          `${p["order_number"]} · ₦${p["total_ngn"]}\n` +
          (p["kind"] === "preorder_request"
            ? `Accepted pre-order not paid yet; it closes at ${lagosTime(p["pay_by"])} if they don't pay.`
            : `Customer hasn't paid yet; reservation will sweep if they don't.`),
      };
    case "delivery.request":
      // Handled inline below — dispatches the courier + persists delivery_order.
      return { chatIds: [], text: "" };
    case "delivery.completed":
      return {
        chatIds: [owner],
        text:
          `✅ *Delivered*\n` +
          `${p["order_number"]} — customer received their order.\n` +
          `👉 ${ADMIN_URL}/owner/orders/${p["sale_order_id"]}`,
      };
    case "delivery.failed":
      return {
        chatIds: [channels.branchAjao(), owner],
        text:
          `❌ *Delivery failed*\n` +
          `${p["order_number"]}\n` +
          `Reason: ${p["reason"]}\n` +
          `👉 ${ADMIN_URL}/branch/sales/${p["sale_order_id"]}`,
      };
    case "delivery.no_rider":
      return {
        chatIds: [channels.branchAjao(), owner],
        text:
          `⏰ *No rider found*\n` +
          `${p["order_number"]} — customer is waiting.\n` +
          `Dispatch manually via WhatsApp.\n` +
          `👉 ${ADMIN_URL}/branch/sales/${p["sale_order_id"]}`,
      };
    case "sale.fee_shortfall":
      return {
        chatIds: [owner],
        text:
          `🚨 *Payment shortfall*\n` +
          `${p["order_number"]} total ₦${p["total_ngn"]} but net received ₦${p["net_ngn"]} (shortfall ₦${p["shortfall_ngn"]}).\n` +
          `Order parked for reconciliation.\n` +
          `👉 ${ADMIN_URL}/branch/sales/${p["sale_order_id"]}`,
      };
    case "sale.paid_after_cancel":
      return {
        chatIds: [owner],
        text:
          `🚨 *Payment on a CANCELLED order*\n` +
          `${p["order_number"]} — customer paid ₦${p["total_ngn"]} after the order was cancelled.\n` +
          `Refund needed (ref ${p["processor_reference"] ?? "—"}).\n` +
          `👉 ${ADMIN_URL}/owner/orders/${p["sale_order_id"]}`,
      };
    case "sale.refund_owed":
      return {
        chatIds: [owner],
        text:
          `💸 *Refund owed*\n` +
          `${p["order_number"]} — ₦${p["refund_owed_ngn"]} to refund manually.\n` +
          `Mark it refunded once done.\n` +
          `👉 ${ADMIN_URL}/owner/orders/${p["sale_order_id"]}`,
      };
    case "production_run.completed":
      return {
        chatIds: [owner, channels.factory()],
        text:
          `🥤 *Production run complete*\n` +
          `${p["run_date"]} · ${p["bottle_count"] ?? "?"} bottles\n` +
          `👉 ${ADMIN_URL}/factory/production-runs/${p["production_run_id"]}`,
      };
    case "checkout.failed": {
      const who = p["customer_name"] || p["customer_phone"] || "a customer";
      return {
        chatIds: [owner],
        text:
          `⚠️ *Checkout problem* — ${p["stage"] ?? "unknown"}\n` +
          `${who}${p["customer_phone"] ? ` · ${p["customer_phone"]}` : ""}` +
          (p["order_number"] ? `\nOrder: ${p["order_number"]}` : "") +
          (p["error_message"] ? `\nError: ${p["error_message"]}` : "") +
          `\n👉 ${ADMIN_URL}/owner/checkout-log`,
      };
    }
    case "contact.message_received":
      return {
        chatIds: [owner],
        text:
          `✉️ *New contact message*\n` +
          `${p["name"]} · ${p["subject"]}\n` +
          `${p["email"]}${p["phone"] ? ` · ${p["phone"]}` : ""}`,
      };
    case "enquiry.received": {
      const kind = p["enquiry_type"] === "white_label" ? "White label" : "Bulk order";
      return {
        chatIds: [owner],
        text:
          `🤝 *New ${kind} enquiry*
` +
          `${p["name"]} · ${p["phone"]}
` +
          `They were sent to WhatsApp — reply there.
` +
          `👉 ${ADMIN_URL}/owner/leads`,
      };
    }
    case "sale.preorder_fulfilled": {
      const preorderWindow = lagosDeliveryWindow(event.payload["scheduled_delivery_at"]);
      return {
        chatIds: [owner],
        text:
          `🎁 *Preorder fulfilled*\n` +
          `${p["order_number"]} · ${p["channel"] ?? ""}` +
          itemLines(event.payload) +
          (preorderWindow ? `\n📅 Scheduled: *${preorderWindow}*` : "") +
          `\n👉 ${ADMIN_URL}/owner/orders/${p["sale_order_id"]}`,
      };
    }
    case "sale.preorder_paid":
      return {
        chatIds: [owner],
        text:
          `💰 *Preorder paid*\n` +
          `${p["order_number"]} · ₦${p["total_ngn"] ?? "?"}\n` +
          `Customer has paid; ready to fulfil.\n` +
          `👉 ${ADMIN_URL}/owner/orders/${p["sale_order_id"]}`,
      };
    case "inbox.unknown_number":
      return {
        chatIds: [owner],
        text:
          `📵 *WhatsApp message for an unknown number*\n` +
          `Meta sent a message for phone number ID ${String(p["phone_number_ids"] ?? "?")}, which isn't set up in the inbox. ` +
          `Its messages are kept and come in automatically once you add it under Inbox settings → Numbers.\n` +
          `👉 ${ADMIN_URL}/inbox/settings`,
      };
    case "inbox.unknown_channel_account":
      return {
        chatIds: [owner],
        text:
          `📭 *Message for a Page or Instagram account that isn't connected*\n` +
          `Meta sent a message for ${String(p["account"] ?? "?")}. It is kept and will come in once you connect it under Channels.\n` +
          `👉 ${SUITE_URL}/channels`,
      };
    case "inbox.meta_config":
      // The WhatsApp profile screen (suite spec 05) raises this with area "whatsapp_profile".
      if (p["area"] === "whatsapp_profile") {
        return {
          chatIds: [owner],
          text:
            `⚠️ *WhatsApp connection problem*\n` +
            `Meta refused a request from the suite (code ${String(p["code"] ?? "?")}, ${String(p["area"])}). ` +
            `The access token or its permissions need checking.\n` +
            `👉 ${SUITE_URL}/channels`,
        };
      }
      // The forms screens (suite spec 07) raise it with area "whatsapp_flows".
      if (p["area"] === "whatsapp_flows") {
        return {
          chatIds: [owner],
          text:
            `⚠️ *WhatsApp connection problem*\n` +
            `Meta refused a form request from the suite (code ${String(p["code"] ?? "?")}, ${String(p["area"])}). ` +
            `The access token or its permissions need checking.\n` +
            `👉 ${SUITE_URL}/templates/forms`,
        };
      }
      // The broadcast engine (suite spec 14, Phase B) raises it with area "whatsapp_broadcasts" when Meta
      // refuses our access: the broadcast has already stopped itself.
      if (p["area"] === "whatsapp_broadcasts") {
        return {
          chatIds: [owner],
          text:
            `⚠️ *WhatsApp connection problem*\n` +
            `Meta refused a broadcast message (code ${String(p["code"] || "?")}). The broadcast stopped itself. ` +
            `The access token or its permissions need checking. Tell Tes.\n` +
            `👉 ${SUITE_URL}/broadcasts`,
        };
      }
      // The template screens (suite spec 06) raise it with area "whatsapp_templates".
      if (p["area"] === "whatsapp_templates") {
        return {
          chatIds: [owner],
          text:
            `⚠️ *WhatsApp connection problem*\n` +
            `Meta refused a template request from the suite (code ${String(p["code"] ?? "?")}, ${String(p["area"])}). ` +
            `The access token or its permissions need checking.\n` +
            `👉 ${SUITE_URL}/templates`,
        };
      }
      return {
        chatIds: [owner],
        text:
          `⚠️ *Messages are not going out on Facebook or Instagram*\n` +
          `${String(p["text"] ?? "Meta refused a message.")}\n` +
          `Meta code ${String(p["code"] ?? "?")}. Open Channels and press Check connection.\n` +
          `👉 ${SUITE_URL}/channels`,
      };
    case "meta.connection_broken": {
      // The hourly Meta watchdog (blueprint stage 1): raised once when something becomes broken.
      const items = Array.isArray(event.payload["items"])
        ? (event.payload["items"] as Array<{ label?: unknown; reason?: unknown; impact?: unknown }>)
        : [];
      const first = items[0];
      const lines = items
        .slice(0, 5)
        .map((i) => `• ${String(i.label ?? "A connection")}: ${String(i.reason ?? "it stopped working.")}`)
        .join("\n");
      return {
        chatIds: [owner],
        text:
          `🚨 *Meta connection broken*\n` +
          `${String(first?.impact ?? "Customers may not be getting replies")}.\n` +
          (lines ? `${lines}\n` : "") +
          (items.length > 5 ? `…and ${items.length - 5} more\n` : "") +
          `You will not be told again while it stays broken; the suite shows a red banner until it is fixed.\n` +
          `👉 ${SUITE_URL}/channels`,
      };
    }
    // Broadcasts (suite spec 14, Phase B). Each is raised once (raiseBroadcastAlert in @ms/domain).
    case "broadcast.stopped": {
      const id = String(p["broadcast_id"] ?? String(p["account"] ?? "").split(":")[0] ?? "");
      return {
        chatIds: [owner],
        text:
          `⛔ *Broadcast stopped*\n“${String(p["name"] ?? "A broadcast")}”: ${String(p["reason_text"] ?? "it was stopped.")}\n` +
          `Sent so far: ${Number(p["sent"] ?? 0)}. Still waiting: ${Number(p["waiting"] ?? 0)}. Nothing more goes out until someone presses Resume.\n` +
          `👉 ${SUITE_URL}/broadcasts/${id}`,
      };
    }
    case "broadcast.finished": {
      const id = String(p["broadcast_id"] ?? String(p["account"] ?? "").split(":")[0] ?? "");
      return {
        chatIds: [owner],
        text:
          `📣 *Broadcast finished*\n“${String(p["name"] ?? "A broadcast")}”: sent ${Number(p["sent"] ?? 0)}, failed ${Number(p["failed"] ?? 0)}, ` +
          `left out ${Number(p["skipped"] ?? 0)}.\n👉 ${SUITE_URL}/broadcasts/${id}`,
      };
    }
    case "inbox.flow_health": {
      // WhatsApp reports a problem with a form or with our data endpoint (suite spec 07).
      const lines: Record<string, string> = {
        BLOCKED: "WhatsApp has blocked it because our server was failing. Customers cannot open it.",
        THROTTLED: "WhatsApp is limiting it to 10 sends an hour because our server was slow or failing.",
        ENDPOINT_ERROR_RATE: "WhatsApp reports our server is slow or failing for this form.",
        ENDPOINT_LATENCY: "WhatsApp reports our server is slow or failing for this form.",
        ENDPOINT_AVAILABILITY: "WhatsApp reports our server is slow or failing for this form.",
        FLOW_VERSION_EXPIRY_WARNING: "Its format version is about to expire. It needs updating before then.",
      };
      const line = lines[String(p["event"] ?? "")] ?? "WhatsApp reported a problem with it.";
      return {
        chatIds: [owner],
        text: `⚠️ *WhatsApp form problem*\n${String(p["title"] ?? "A form")}: ${line}\n👉 ${SUITE_URL}/templates/forms`,
      };
    }
    case "inbox.flow_complaint":
      // A complaint form was completed on WhatsApp (suite spec 07). No customer details here.
      return {
        chatIds: [owner],
        text:
          `⚠️ *A customer reported a problem*\n` +
          `A complaint form has just been filled in on WhatsApp.\n` +
          `👉 ${SUITE_URL}/inbox/${String(p["conversation_id"] ?? "")}`,
      };
    case "inbox.meta_policy":
      return {
        chatIds: [owner],
        text: `⚠️ *Meta sent a policy warning for the Page*\nOpen Meta Business Suite → Page quality to read it.`,
      };
    case "channels.page_config":
      return {
        chatIds: [owner],
        text:
          `Page details: Facebook refused a change to ${String(p["label"] ?? "a Page")}: ${String(p["message"] ?? "no reason given")} ` +
          `(code ${String(p["code"] ?? "unknown")}).\n` +
          `👉 ${SUITE_URL}/channels`,
      };
    case "catalogue.sync_blocked":
      return {
        chatIds: [owner],
        text: `🛍️ *Catalogue sync stopped*\nMeta refused our access (${String(p["code"] ?? "")}): ${String(p["message"] ?? "")}\n👉 ${SUITE_URL}/catalogue`,
      };
    case "social.publish_config_error":
      // Raised by the publishing worker and the Posts routes (suite spec 09) when Meta refuses for a
      // token or permission reason. At most one per account per 24 hours.
      return {
        chatIds: [owner],
        text:
          `⚠️ *A post could not go out on ${p["network"] === "instagram" ? "Instagram" : "Facebook"}*\n` +
          `Meta refused the suite for ${String(p["label"] ?? "an account")}: ${String(p["message"] ?? "no reason given")} ` +
          `(code ${String(p["code"] ?? "unknown")}). The access token or its permissions need checking. ` +
          `The post is marked "Did not post" and can be tried again once this is fixed.\n` +
          `👉 ${SUITE_URL}/posts`,
      };
    case "insights.config_error":
      // The statistics collector (suite spec 11): the token or a permission stopped a daily read.
      return {
        chatIds: [owner],
        text:
          `⚠️ *Insights: Meta would not share its figures*\n` +
          `${String(p["message"] ?? "Meta refused a request for statistics.")}\n` +
          `${String(p["label"] ?? "Meta")}, Meta code ${String(p["code"] ?? "unknown")}. The figures already collected are kept.\n` +
          `👉 ${SUITE_URL}/insights`,
      };
    case "lead.fetch_blocked":
      return {
        chatIds: [owner],
        text:
          `📋 *Leads cannot be read*\n` +
          `Meta refused (${String(p["code"] ?? "?")}): ${String(p["message"] ?? "no reason given")}\n` +
          `Check Leads Access in Business Settings.\n` +
          `👉 ${SUITE_URL}/leads`,
      };
    // Ads (suite spec 12). Rules and the safety stop can only pause; these tell the owner when they did.
    case "ads.config_error":
      return {
        chatIds: [owner],
        text:
          (p["area"] === "purchases"
            ? `📣 *Ads: Meta refused a purchase report*\nMeta has not given the suite permission to report purchases`
            : `📣 *Ads: the suite cannot read the ad account*\nMeta refused our access to ${String(p["name"] ?? "the ad account")}`) +
          ` (code ${String(p["code"] ?? "unknown")}): ${String(p["message"] ?? "no reason given")}\n👉 ${SUITE_URL}/ads`,
      };
    case "ads.rule_fired":
      return {
        chatIds: [owner],
        text: `📣 *Ads: a rule paused an advert*\n${String(p["summary"] ?? `Rule '${String(p["rule"] ?? "")}' paused '${String(p["advert"] ?? "an advert")}'.`)}\nNothing turns it back on by itself.\n👉 ${SUITE_URL}/ads`,
      };
    case "ads.safety_stop": {
      const cur = String(p["currency"] ?? "NGN") === "NGN" ? "₦" : `${String(p["currency"])} `;
      const paused = Number(p["paused"] ?? 0);
      return {
        chatIds: [owner],
        text:
          `🛑 *Ads: safety stop*\n${cur}${Number(p["spend"] ?? 0).toLocaleString("en-NG")} spent today, at or over your daily cap of ` +
          `${cur}${Number(p["cap"] ?? 0).toLocaleString("en-NG")}.\n` +
          (paused > 0
            ? `${paused} advert${paused === 1 ? "" : "s"} made in the suite ${paused === 1 ? "was" : "were"} paused. Nothing turns ${paused === 1 ? "it" : "them"} back on by itself.`
            : `No advert made in the suite was running. Adverts made in Meta Ads Manager are not paused by the suite: check them there.`) +
          `\n👉 ${SUITE_URL}/ads`,
      };
    }
    case "channels.chat_setup_config":
      return {
        chatIds: [owner],
        text:
          `Chat set-up: Meta refused a change for ${String(p["label"] ?? "a channel")}: ${String(p["message"] ?? "no reason given")} ` +
          `(code ${String(p["code"] ?? "unknown")}). Open Channels in the suite to check the connection.\n` +
          `👉 ${SUITE_URL}/channels`,
      };
    case "social.comments_config":
      // Comments (suite spec 03): Meta refused a read or an answer because of our token or permissions.
      return {
        chatIds: [owner],
        text:
          `Comments: the suite can no longer read or answer comments on ${String(p["label"] ?? "a channel")}. ` +
          `Meta said: ${String(p["message"] ?? "no reason given")} (code ${String(p["code"] ?? "unknown")}). ` +
          `Open Channels in the suite to check the connection.\n` +
          `👉 ${SUITE_URL}/channels`,
      };
    case "inbox.template_alert": {
      // WhatsApp template news (suite spec 06): refused, paused, switched off, re-filed, archived.
      const when = (iso: unknown): string | null => {
        if (typeof iso !== "string" || !iso) return null;
        const d = new Date(iso);
        return Number.isNaN(d.getTime())
          ? null
          : d.toLocaleDateString("en-NG", { timeZone: "Africa/Lagos", day: "numeric", month: "long", year: "numeric" });
      };
      const w = templateAlertWording(String(p["kind"] ?? ""), {
        reason: p["reason"] ?? p["detail"] ?? null,
        recommendation: p["recommendation"] ?? null,
        category: p["category"] ?? null,
        correctCategory: p["correct_category"] ?? null,
        at: when(p["at"]),
      });
      return {
        chatIds: [owner],
        text:
          `📝 *WhatsApp template: ${w.title}*\n` +
          `“${String(p["name"] ?? "?")}” (${String(p["language"] ?? "?")}). ${w.sentence}\n` +
          `👉 ${SUITE_URL}/templates`,
      };
    }
    case "inbox.webhook_dead":
      return {
        chatIds: [owner],
        text:
          `⚠️ *Inbox webhook failed repeatedly*\n` +
          `A WhatsApp event could not be saved after several retries: ${String(p["error"] ?? "unknown error").slice(0, 200)}\n` +
          `Event ${String(p["webhook_event_id"] ?? "?")} — ask a developer to check.`,
      };
    case "audit.logged": {
      // Generic mirror of any audited action that doesn't have a richer,
      // purpose-built event of its own. Renders "<Noun> <verb> — <identifier>
      // (by <Role>)" so the owner sees every change in plain language.
      const VERB: Record<string, string> = {
        create: "created",
        create_draft: "drafted",
        update: "updated",
        update_item: "item edited",
        append_items: "items added",
        delete: "deleted",
        delete_item: "item removed",
        publish: "published",
        invite: "invited",
        reset_password: "password reset",
        approve: "approved",
        confirm: "confirmed",
        hand_over: "handed over",
        mark_delivered: "delivered",
        cancel: "cancelled",
        fulfil: "fulfilled",
      };
      const noun = String(p["entity_noun"] ?? p["entity_type"] ?? "Record");
      const verbKey = String(p["action"] ?? "").split(".")[1] ?? "";
      const verb = VERB[verbKey] ?? verbKey.replace(/_/g, " ") ?? "changed";
      const identifier = p["identifier"] ? ` — ${p["identifier"]}` : "";
      const changes = Array.isArray(event.payload["changes"]) ? (event.payload["changes"] as Array<{ label: string; from: string; to: string }>) : [];
      const changeLines = changes.slice(0, 6).map((c) => `• ${c.label}: ${c.from} → ${c.to}`).join("\n");
      const more = changes.length > 6 ? `\n…and ${changes.length - 6} more` : "";
      const body = `📝 *${noun} ${verb}*${identifier}`
        + (changeLines ? `\n${changeLines}${more}` : "")
        + `\n👉 ${ADMIN_URL}/owner/audit-log`;
      return { chatIds: [owner], text: body };
    }
    default:
      // Unknown event — tell the owner so we never silently drop something new.
      return {
        chatIds: [owner],
        text: `ℹ️ *${event.eventType}*\n${JSON.stringify(event.payload).slice(0, 240)}`,
      };
  }
}

/**
 * Process a batch of pending outbox rows. Each row is dispatched to all
 * subscribed channels; success marks it sent, failure increments retries
 * and records the error. Caller decides cadence (we just process whatever
 * is pending at call time).
 */
export async function drainOutbox(db: DbClient, batchSize = 50): Promise<number> {
  const pending = await db
    .select()
    .from(outboxEvent)
    .where(eq(outboxEvent.status, "pending"))
    .orderBy(asc(outboxEvent.createdAt))
    .limit(batchSize);

  let processed = 0;
  for (const ev of pending) {
    try {
      const { chatIds, text: body } = format(ev);
      const text = appendFooter(body, ev.payload as Record<string, unknown>, ev.createdAt);
      if (text) {
        for (const chatId of chatIds) {
          if (chatId) await sendMessage(chatId, text);
        }
      }

      // Refunds are settled by hand (bank transfer), so there is no processor
      // call here: the Telegram ping above IS the action. The payment row keeps
      // its refund_owed flag until someone marks it settled, which is the
      // record of what is outstanding.

      // delivery.request: kick off a delivery for a freshly-paid online order.
      // The worker performs the HTTP call so the payment webhook stays fast; if
      // it fails the outbox retries with backoff.
      if (ev.eventType === "delivery.request") {
        await dispatchDeliveryFromEvent(
          db,
          getWorkerDeliveryProvider(),
          ev.payload as Record<string, unknown>,
        );
      }

      // GA4 server-side purchase for a paid online order. Off without
      // GA_API_SECRET; never throws (see ga4.ts).
      if (ev.eventType === "sale.paid_online" || ev.eventType === "sale.preorder_paid") {
        const id = (ev.payload as Record<string, unknown>)["sale_order_id"];
        if (typeof id === "string") await sendGaPurchase(db, id);
      }

      // Payment reminder for online orders that have been confirmed but
      // unpaid for ~15 minutes. Fire-and-forget email; reservation will
      // expire on its own if they still don't return.
      if (ev.eventType === "sale.payment_reminder") {
        const p = ev.payload as Record<string, string | number | null>;
        const email = p["customer_email"];
        if (typeof email === "string" && email.length > 0) {
          const name = typeof p["customer_name"] === "string" ? p["customer_name"] : "there";
          const total = typeof p["total_ngn"] === "number" ? p["total_ngn"] : 0;
          const orderNumber = p["order_number"];
          const trackUrl = `${(process.env.PUBLIC_ADMIN_URL ?? "https://www.mrssamuel.com").replace("admin.", "www.")}/order/${orderNumber}`;
          if (p["kind"] === "preorder_request") {
            // An accepted pre-order request (track D): no bottles are held, it
            // simply closes at its pay-by time.
            const payBy = typeof p["pay_by"] === "string" ? lagosTime(p["pay_by"]) : "soon";
            await sendEmail({
              to: email,
              subject: `Your Mrs. Samuel pre-order ${orderNumber} is waiting on payment`,
              text:
                `Hi ${name},\n\n` +
                `We accepted your pre-order of ₦${total.toLocaleString()}, but it hasn't been paid yet. ` +
                `Please pay by ${payBy} to keep it: ${trackUrl}\n\n` +
                `If you've changed your mind, no worries: it will close on its own after that.\n\n— Mrs. Samuel Fruit Juice`,
            });
          } else
          await sendEmail({
            to: email,
            subject: `Your Mrs. Samuel order ${orderNumber} is waiting on payment`,
            text:
              `Hi ${name},\n\n` +
              `We're still holding your bottles — your order of ₦${total.toLocaleString()} ` +
              `hasn't been paid yet. If you'd like to complete it, you can finish ` +
              `checkout via: ${trackUrl}\n\n` +
              `If you've changed your mind, no worries — your reservation will ` +
              `release on its own shortly.\n\n— Mrs. Samuel Fruit Juice`,
          });
        }
      }

      // Customer-facing email for paid online orders
      if (ev.eventType === "sale.paid_online") {
        const p = ev.payload as Record<string, string | null>;
        const customerId = p["customer_id"];
        if (customerId) {
          const [cust] = await db.select().from(customer).where(eq(customer.id, customerId));
          if (cust?.email) {
            const trackUrl = `${(process.env.PUBLIC_ADMIN_URL ?? "https://www.mrssamuel.com").replace("admin.", "www.")}/order/${p["order_number"]}`;
            const scheduled = p["scheduled_delivery_at"];
            const state = p["delivery_state"];
            const outsideLagos = isOutsideLagos(state);
            let middle: string;
            if (outsideLagos) {
              middle =
                `We've received your payment. Since you're in ${state} (outside Lagos), ` +
                `we'll arrange delivery to you and confirm the logistics and any ` +
                `delivery cost separately — we'll be in touch shortly.`;
            } else if (scheduled) {
              middle =
                `We've received your payment. You asked us to deliver around ` +
                `${lagosTime(scheduled)}, so we'll prepare your bottles fresh and ` +
                `bring them to you then.`;
            } else {
              middle =
                `We've received your payment and we're prepping your bottles now.`;
            }
            await sendEmail({
              to: cust.email,
              subject: `Order ${p["order_number"]} confirmed — Mrs. Samuel`,
              text:
                `Hi ${cust.name ?? "there"},\n\n` +
                `Thanks for your order. ${middle}\n\n` +
                `Track your order: ${trackUrl}\n\n` +
                `— Mrs. Samuel Fruit Juice`,
            });
          }
        }
      }

      await db
        .update(outboxEvent)
        .set({ status: "sent", processedAt: new Date() })
        .where(eq(outboxEvent.id, ev.id));
      processed++;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ err: message, eventId: ev.id, eventType: ev.eventType }, "outbox event failed");
      const isFinalFailure = ev.retries >= 9;
      await db
        .update(outboxEvent)
        .set({
          retries: ev.retries + 1,
          lastError: message,
          status: isFinalFailure ? "failed" : "pending",
        })
        .where(eq(outboxEvent.id, ev.id));
      // Final-failure alert: surface to the owner so dead events don't rot
      // silently. Best-effort — if the Telegram channel itself is the thing
      // that's broken, the log line above is the breadcrumb.
      if (isFinalFailure) {
        try {
          const ownerChat = channels.owner();
          if (ownerChat) {
            await sendMessage(
              ownerChat,
              `☠️ *Outbox event dead-lettered*\n` +
                `Type: \`${ev.eventType}\`\n` +
                `Id: \`${ev.id}\`\n` +
                `Last error: ${message}`,
            );
          }
        } catch {
          /* swallow — already logged */
        }
      }
    }
  }
  return processed;
}
