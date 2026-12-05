// apps/customer/src/lib/cart.test.ts
import { describe, it, expect } from "vitest";
import { isUnavailableLine, quickAddSize } from "./cart";
import type { Product } from "@/lib/api/mappers";
import type { Size } from "@/lib/visuals";

/** Build a minimal Product stub with just the fields cart helpers need. */
function makeProduct(
  overrides: { availableBySize?: Partial<Record<Size, number>>; isSeasonal?: boolean; inSeason?: boolean } = {},
): Product {
  return {
    id: "test-juice",
    productId: "uuid-test",
    name: "Test Juice",
    tagline: "Tasty",
    ingredients: [],
    ingredientDetails: [],
    benefits: [],
    story: "",
    pairing: "",
    bestFor: [],
    category: "Classic",
    cluster: "citrus",
    palette: { surface: "#fff", accent: "#f80", text: "#000" },
    image: "bottle.png",
    prices: { "330ml": 2500, "650ml": 4200 },
    variantIds: { "330ml": "v330", "650ml": "v650" },
    availableBySize: overrides.availableBySize ?? { "330ml": 0, "650ml": 0 },
    isSeasonal: overrides.isSeasonal ?? false,
    inSeason: overrides.inSeason ?? true,
  };
}

// The automatic "preorder" line is gone (December 2026 stock rule): a line
// the website cannot cover is now unavailable and blocks checkout.
describe("isUnavailableLine", () => {
  it("flags a line when qty exceeds what can be sold", () => {
    const p = makeProduct({ availableBySize: { "650ml": 3, "330ml": 0 } });
    expect(isUnavailableLine(p, "650ml", 3)).toBe(false);
    expect(isUnavailableLine(p, "650ml", 4)).toBe(true);
    expect(isUnavailableLine(p, "330ml", 1)).toBe(true);
  });

  it("returns false when qty is exactly at stock level", () => {
    const p = makeProduct({ availableBySize: { "650ml": 5, "330ml": 2 } });
    expect(isUnavailableLine(p, "650ml", 5)).toBe(false);
    expect(isUnavailableLine(p, "330ml", 2)).toBe(false);
  });

  it("returns true for any qty when size is absent from availableBySize (defaults to 0)", () => {
    const p = makeProduct({ availableBySize: {} });
    expect(isUnavailableLine(p, "650ml", 1)).toBe(true);
    expect(isUnavailableLine(p, "330ml", 1)).toBe(true);
  });

  it("flags every line of an out-of-season juice", () => {
    const p = makeProduct({ availableBySize: { "650ml": 5 }, isSeasonal: true, inSeason: false });
    expect(isUnavailableLine(p, "650ml", 1)).toBe(true);
  });
});

describe("quickAddSize", () => {
  it("prefers the largest size with stock", () => {
    expect(quickAddSize(makeProduct({ availableBySize: { "650ml": 2, "330ml": 4 } }))).toBe("650ml");
    expect(quickAddSize(makeProduct({ availableBySize: { "650ml": 0, "330ml": 4 } }))).toBe("330ml");
  });

  it("falls back to the largest size sold when everything is sold out", () => {
    expect(quickAddSize(makeProduct({ availableBySize: { "650ml": 0, "330ml": 0 } }))).toBe("650ml");
  });
});
