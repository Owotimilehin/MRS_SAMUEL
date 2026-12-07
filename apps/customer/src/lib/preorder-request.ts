// apps/customer/src/lib/preorder-request.ts
//
// Pre-order requests (December 2026 spec, track D). A customer asks for juice
// we may not have; nothing is charged until we accept. These helpers decide
// what the /pre-order form offers and what the order page says for a request.
// The server decides prices, discounts and whether we can do it.
import type { Product } from "@/lib/api/mappers";
import type { Size } from "@/lib/visuals";
import { isOutOfSeason, sizeAvailable } from "@/lib/stock-rule";

const SIZES: Size[] = ["330ml", "650ml"];
const LAGOS_OFFSET_MS = 3_600_000;
/** Matches the API: a request can be for up to three months ahead. */
export const MAX_DAYS_AHEAD = 92;

export interface RequestOption {
  variantId: string;
  slug: string;
  name: string;
  size: Size;
  priceNgn: number;
  /** "Sold out", so the customer knows why they are asking. */
  label: string | null;
}

/** Every juice size that can be asked for: sold-out ones included, out-of-season
 *  juices left out (they cannot be ordered or pre-ordered until back in season). */
export function requestOptions(products: readonly Product[]): RequestOption[] {
  const out: RequestOption[] = [];
  for (const p of products) {
    if (isOutOfSeason(p)) continue;
    for (const size of SIZES) {
      const variantId = p.variantIds[size];
      if (!variantId) continue;
      const label = sizeAvailable(p, size) === 0 ? "Sold out" : null;
      out.push({ variantId, slug: p.id, name: p.name, size, priceNgn: p.prices[size], label });
    }
  }
  return out;
}

/** The size to preselect for `?juice=<slug>`: the first sold-out size, else the first size. */
export function preselectFor(
  options: readonly RequestOption[],
  slug: string | undefined,
): RequestOption | null {
  if (!slug) return null;
  const mine = options.filter((o) => o.slug === slug);
  return mine.find((o) => o.label) ?? mine[0] ?? null;
}

/** Lagos calendar date (YYYY-MM-DD) `days` from now. */
export function lagosDatePlus(now: number, days: number): string {
  return new Date(now + LAGOS_OFFSET_MS + days * 86_400_000).toISOString().slice(0, 10);
}

/** The dates the form allows: from tomorrow to three months ahead. */
export function wantedDateBounds(now: number): { min: string; max: string } {
  return { min: lagosDatePlus(now, 1), max: lagosDatePlus(now, MAX_DAYS_AHEAD) };
}

/** Sum of the lines at today's prices, before any discount. */
export function requestSubtotal(
  lines: ReadonlyArray<{ priceNgn: number; quantity: number }>,
): number {
  return lines.reduce((s, l) => s + l.priceNgn * l.quantity, 0);
}

export type RequestPageState = "waiting" | "accepted_pay" | "closed_unpaid" | "declined";

export interface RequestTrackingLike {
  status: string;
  payment_status: string;
  is_preorder_request?: boolean;
  preorder_request_status?: "requested" | "accepted" | "declined" | null;
}

/**
 * What the order page shows for a pre-order request, or null for the normal
 * order page (any ordinary order, and a request once it is paid).
 */
export function requestPageState(o: RequestTrackingLike): RequestPageState | null {
  if (!o.is_preorder_request) return null;
  switch (o.preorder_request_status) {
    case "requested":
      return "waiting";
    case "declined":
      return "declined";
    case "accepted":
      if (o.payment_status === "paid") return null;
      if (o.status === "confirmed") return "accepted_pay";
      if (o.status === "cancelled") return "closed_unpaid";
      return null;
    default:
      return null;
  }
}

/** The order page heading for a request state. */
export function requestHeading(state: RequestPageState): string {
  switch (state) {
    case "waiting":
      return "Waiting for our reply";
    case "accepted_pay":
      return "Accepted: pay now";
    case "closed_unpaid":
      return "This pre-order has closed";
    case "declined":
      return "We could not do this one";
  }
}

/** "Sat 12 Dec" for a YYYY-MM-DD date. */
export function formatWantedDate(ymd: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return ymd;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12));
  return d.toLocaleDateString("en-GB", {
    timeZone: "UTC",
    weekday: "short",
    day: "numeric",
    month: "short",
  });
}
