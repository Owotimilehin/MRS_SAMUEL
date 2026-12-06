/**
 * Pre-order requests (website updates, December 2026, track D): the words a
 * customer gets when staff accept or decline a request, and the small rules
 * around them. Pure and browser-safe, so the admin screen shows exactly the text
 * the server sends on WhatsApp.
 *
 * Money is whole naira.
 */
import { formatNaira, greetingName } from "./catalogue.js";
import { toE164, waIdFromE164 } from "./inbox.js";
import { WINDOW_LABELS, type DeliveryWindow } from "./delivery-schedule.js";

/** How long a customer has to pay once staff accept their request. */
export const PREORDER_PAY_WINDOW_HOURS = 48;

/** The furthest ahead a customer may ask for a pre-order, in days. */
export const PREORDER_MAX_DAYS_AHEAD = 92;

/** "Sat 12 Dec" for a Lagos calendar date (YYYY-MM-DD). */
export function formatLagosDay(ymd: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return ymd;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12));
  return d.toLocaleDateString("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });
}

/** "Mon 14 Dec, 3:00 pm" in Lagos time for an instant. */
export function formatLagosDateTime(iso: string | Date): string {
  const d = typeof iso === "string" ? new Date(iso) : iso;
  if (Number.isNaN(d.getTime())) return "";
  const day = d.toLocaleDateString("en-GB", { timeZone: "Africa/Lagos", weekday: "short", day: "numeric", month: "short" });
  const time = d
    .toLocaleTimeString("en-GB", { timeZone: "Africa/Lagos", hour: "numeric", minute: "2-digit", hour12: true })
    .replace(/\s?(am|pm)$/i, (_m, p: string) => ` ${p.toLowerCase()}`);
  return `${day}, ${time}`;
}

/** The customer's order page, where they follow the order and pay. */
export function orderPageUrl(storefrontBase: string, orderNumber: string): string {
  return `${storefrontBase.replace(/\/+$/, "")}/order/${encodeURIComponent(orderNumber)}`;
}

export interface PreorderAcceptMessageInput {
  customerName: string | null;
  orderNumber: string;
  /** Lagos calendar date staff chose (YYYY-MM-DD). */
  deliveryDate: string;
  /** The part of the day staff chose. */
  deliveryWindow?: DeliveryWindow | null;
  totalNgn: number;
  discountNgn?: number;
  discountLabel?: string | null;
  payBy: string | Date;
  orderUrl: string;
  note?: string | null;
}

/** What the customer is told when staff accept: carries the order number and the order page link. */
export function preorderAcceptMessage(o: PreorderAcceptMessageInput): string {
  const discount =
    o.discountNgn && o.discountNgn > 0
      ? ` (includes ${formatNaira(o.discountNgn)} off: ${o.discountLabel?.trim() || "discount"})`
      : "";
  const window = o.deliveryWindow ? `, ${WINDOW_LABELS[o.deliveryWindow].toLowerCase()}` : "";
  const note = o.note?.trim() ? `\n${o.note.trim()}\n` : "";
  return (
    `Hello ${greetingName(o.customerName)}, good news: we can do your pre-order ${o.orderNumber}.\n` +
    `Delivery: ${formatLagosDay(o.deliveryDate)}${window}\n` +
    `Total: ${formatNaira(o.totalNgn)}${discount}\n` +
    note +
    `\nPlease pay by ${formatLagosDateTime(o.payBy)} to confirm it. ` +
    `Pay and follow your order here: ${o.orderUrl}\n\n` +
    `Thank you. Mrs. Samuel Fruit Juice`
  );
}

export interface PreorderDeclineMessageInput {
  customerName: string | null;
  orderNumber: string;
  reason?: string | null;
  orderUrl: string;
}

/** What the customer is told when staff decline. Nothing was charged. */
export function preorderDeclineMessage(o: PreorderDeclineMessageInput): string {
  const reason = o.reason?.trim() ? `\n${o.reason.trim().replace(/\.*$/, ".")}\n` : "";
  return (
    `Hello ${greetingName(o.customerName)}, thank you for your pre-order request ${o.orderNumber}. ` +
    `We are sorry, we can't do this one.\n` +
    reason +
    `\nNothing has been charged. You can see the request here: ${o.orderUrl}\n\n` +
    `Mrs. Samuel Fruit Juice`
  );
}

/** A wa.me link that opens WhatsApp to this customer with the message filled in, or null without a usable number. */
export function waMeLink(phone: string | null | undefined, text: string): string | null {
  const e164 = toE164(phone);
  if (!e164) return null;
  return `https://wa.me/${waIdFromE164(e164)}?text=${encodeURIComponent(text)}`;
}

/** The shortest time a customer is ever given to pay, in hours. */
export const PREORDER_MIN_PAY_HOURS = 3;

/**
 * When an accepted request must be paid by: 48 hours after the decision, or
 * 6pm (Lagos) on the day before delivery when that comes first, so the kitchen
 * knows it is paid before it makes the juice. Never less than 3 hours.
 */
export function preorderPayBy(decidedAt: Date, deliveryDate?: string | null): Date {
  const latest = decidedAt.getTime() + PREORDER_PAY_WINDOW_HOURS * 3_600_000;
  if (!deliveryDate || !/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate)) return new Date(latest);
  // 18:00 Lagos (UTC+1, no DST) the day before delivery.
  const eveBefore = Date.parse(`${deliveryDate}T18:00:00+01:00`) - 24 * 3_600_000;
  const soonest = decidedAt.getTime() + PREORDER_MIN_PAY_HOURS * 3_600_000;
  return new Date(Math.min(latest, Math.max(soonest, eveBefore)));
}
