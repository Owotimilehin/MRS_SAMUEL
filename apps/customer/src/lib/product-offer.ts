import type { Product } from "@/lib/api/mappers";
import type { Size } from "@/lib/visuals";

export type OfferAvailability = "InStock" | "OutOfStock" | "PreOrder";

export interface ProductOffer {
  /** Lowest price (₦) a shopper can actually buy at, given the availability. */
  priceNgn: number;
  availability: OfferAvailability;
}

const SIZES: Size[] = ["330ml", "650ml"];

/**
 * The single Offer for a juice's Product schema, from live catalogue data.
 *
 * - Only sizes the product really sells count (`variantIds`), so the mapper's
 *   price fallback for a missing size never leaks into the schema.
 * - Any size with stock: InStock, priced at the cheapest size that is in stock
 *   (never advertise an in-stock price for a size that is sold out).
 * - Sizes exist but none has stock: OutOfStock at the cheapest size. Since the
 *   December 2026 stock rule the website refuses orders it cannot cover (no
 *   automatic pre-order), so a sold-out juice cannot be bought online.
 * - Out of season: OutOfStock (the API already reports 0 for every size; the
 *   flags are checked too in case an older response lacks that).
 * - No sellable sizes at all: OutOfStock, or null when there is no price.
 */
export function productOffer(
  p: Pick<Product, "prices" | "variantIds" | "availableBySize"> &
    Partial<Pick<Product, "isSeasonal" | "inSeason">>,
): ProductOffer | null {
  const sold = SIZES.filter((s) => p.variantIds[s] && p.prices[s] > 0);
  if (sold.length === 0) {
    const any = SIZES.map((s) => p.prices[s]).filter((n) => n > 0);
    return any.length ? { priceNgn: Math.min(...any), availability: "OutOfStock" } : null;
  }
  const outOfSeason = p.isSeasonal === true && p.inSeason === false;
  const inStock = outOfSeason ? [] : sold.filter((s) => (p.availableBySize[s] ?? 0) > 0);
  const pool = inStock.length ? inStock : sold;
  return {
    priceNgn: Math.min(...pool.map((s) => p.prices[s])),
    availability: inStock.length ? "InStock" : "OutOfStock",
  };
}
