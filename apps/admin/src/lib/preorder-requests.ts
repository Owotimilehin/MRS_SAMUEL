/**
 * Pre-order requests screen (website updates, December 2026, track D): the
 * small rules behind the list, kept pure so they are tested.
 */

export type RequestStatus = "requested" | "accepted" | "declined";
export type RequestFilter = RequestStatus | "all";

export interface RequestItem {
  name: string;
  size_ml: number | null;
  quantity: number;
  unit_price_ngn: number;
  line_total_ngn: number;
}

export interface PreorderRequestRow {
  id: string;
  order_number: string;
  status: string;
  payment_status: string;
  preorder_request_status: RequestStatus;
  created_at: string;
  customer_name: string | null;
  customer_phone: string | null;
  customer_email: string | null;
  delivery_address: string | null;
  delivery_state: string | null;
  wanted_date: string | null;
  notes: string | null;
  subtotal_ngn: number;
  discount_ngn: number;
  discount_label: string | null;
  total_ngn: number;
  scheduled_delivery_at: string | null;
  pay_by: string | null;
  decided_at: string | null;
  decided_by_name: string | null;
  notify_method: "whatsapp" | "manual" | null;
  decline_reason: string | null;
  accept_note: string | null;
  items: RequestItem[];
}

/** What the accept/decline call returns. */
export interface DecisionResult {
  order_number: string;
  preorder_request_status: RequestStatus;
  pay_by: string | null;
  notify_method: "whatsapp" | "manual" | null;
  message: { text: string; wa_link: string | null; order_url: string };
  whatsapp: { sent: boolean; problem: string | null } | null;
}

export const FILTERS: ReadonlyArray<{ value: RequestFilter; label: string }> = [
  { value: "requested", label: "Waiting for a reply" },
  { value: "accepted", label: "Accepted" },
  { value: "declined", label: "Declined" },
  { value: "all", label: "All" },
];

const sizeLabel = (ml: number | null): string => (ml == null ? "" : ml >= 1000 ? ` ${ml / 1000}L` : ` ${ml}ml`);

/** "2× Zobo 330ml, 1× Mango 650ml" */
export function itemsSummary(items: readonly RequestItem[]): string {
  return items.map((i) => `${i.quantity}× ${i.name}${sizeLabel(i.size_ml)}`).join(", ");
}

/** Lagos calendar date (YYYY-MM-DD) of an instant. */
export function lagosToday(now: Date = new Date()): string {
  return new Date(now.getTime() + 3_600_000).toISOString().slice(0, 10);
}

/** The delivery date the Accept form starts with: the customer's wish, never before today. */
export function defaultDeliveryDate(wanted: string | null, today: string): string {
  return wanted && wanted >= today ? wanted : today;
}

/** Plain-English label for where a request stands, for staff. */
export function requestStatusLabel(r: Pick<PreorderRequestRow, "preorder_request_status" | "status" | "payment_status">): {
  text: string;
  tone: "warning" | "success" | "danger" | "ink";
} {
  if (r.preorder_request_status === "requested") return { text: "Waiting for a reply", tone: "warning" };
  if (r.preorder_request_status === "declined") return { text: "Declined", tone: "ink" };
  if (r.payment_status === "paid") return { text: "Accepted · paid", tone: "success" };
  if (r.status === "cancelled") return { text: "Accepted · not paid in time", tone: "danger" };
  return { text: "Accepted · waiting for payment", tone: "warning" };
}

/** Can this user accept or decline? Owner sentinel (no capabilities listed) can do everything. */
export function canDecide(capabilities: readonly string[]): boolean {
  return capabilities.length === 0 || capabilities.includes("orders.manage");
}
