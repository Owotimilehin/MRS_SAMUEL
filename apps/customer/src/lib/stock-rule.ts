// apps/customer/src/lib/stock-rule.ts
//
// What the storefront shows and allows for stock and Seasonal Blends
// (December 2026 spec, track B). The server decides: `availableBySize` is the
// API's count of what the website can sell (online shop + factories, minus
// bottles already promised), and it is 0 for every size of an out-of-season
// juice. These helpers only read it.
import type { Product } from "@/lib/api/mappers";
import type { Size } from "@/lib/visuals";

const SIZES: Size[] = ["330ml", "650ml"];

type StockFields = Pick<Product, "variantIds" | "availableBySize" | "isSeasonal" | "inSeason">;

/** A seasonal juice that is switched out of season: greyed and cannot be added. */
export function isOutOfSeason(p: Pick<Product, "isSeasonal" | "inSeason">): boolean {
  return p.isSeasonal && !p.inSeason;
}

/**
 * Juices to show where we are selling, not listing: the home page, "you might
 * also like" and the delivery-area pages. Out-of-season juices stay on the
 * juices page (Seasonal Blends) and on their own page, nowhere else.
 */
export function inSeasonNow<T extends Pick<Product, "isSeasonal" | "inSeason">>(
  products: readonly T[],
): T[] {
  return products.filter((p) => !isOutOfSeason(p));
}

/** How many of a size can be put in the cart. 0 when not sold, sold out or out of season. */
export function sizeAvailable(p: StockFields, size: Size): number {
  if (!p.variantIds[size] || isOutOfSeason(p)) return 0;
  return Math.max(0, p.availableBySize[size] ?? 0);
}

/** Every size the juice sells is sold out (an out-of-season juice counts too). */
export function isSoldOut(p: StockFields): boolean {
  return SIZES.every((s) => sizeAvailable(p, s) === 0);
}

/** The "Request a pre-order" page (routes/pre-order.tsx), with this juice preselected. */
export function preorderRequestHref(slug: string): string {
  return `/pre-order?juice=${encodeURIComponent(slug)}`;
}

export type CartLineProblem =
  | { kind: "out_of_season" }
  | { kind: "sold_out" }
  | { kind: "too_many"; available: number };

/**
 * Why a cart line cannot be checked out as it stands, or null when it can.
 * A cart holds a copy of the product from when it was added; the cart
 * refreshes it from the catalogue, so this flags lines that sold out since.
 */
export function cartLineProblem(p: StockFields, size: Size, qty: number): CartLineProblem | null {
  if (isOutOfSeason(p)) return { kind: "out_of_season" };
  const available = sizeAvailable(p, size);
  if (available === 0) return { kind: "sold_out" };
  if (qty > available) return { kind: "too_many", available };
  return null;
}

/** Plain-English note for a cart line problem. */
export function cartLineProblemText(problem: CartLineProblem): string {
  switch (problem.kind) {
    case "out_of_season":
      return "Out of season. Remove it to check out.";
    case "sold_out":
      return "Sold out. Remove it to check out.";
    case "too_many":
      return `Only ${problem.available} left. Lower the quantity to check out.`;
  }
}

/**
 * The quantity a cart line may move to. Lowering is always allowed. Raising
 * stops at what is available, and never raises a line that is already over it.
 */
export function clampCartQty(current: number, wanted: number, available: number): number {
  if (wanted <= current) return wanted;
  return Math.min(wanted, Math.max(available, current));
}
