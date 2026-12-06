// apps/customer/src/components/StockBanner.test.ts
// Tests the pure deriveStockSummary helper exported from stock-summary.ts (node env, no DOM).
import { describe, it, expect } from "vitest";
import { deriveStockSummary } from "@/lib/stock-summary";
import { buildBannerMessages } from "./StockBanner";
import type { Product } from "@/lib/api/mappers";
import type { Size } from "@/lib/visuals";

/** Minimal Product stub with just the fields deriveStockSummary needs. */
function makeProduct(availableBySize: Partial<Record<Size, number>>): Product {
  return {
    id: "test",
    productId: "uuid-test",
    name: "Test Juice",
    tagline: "",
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
    variantIds: {},
    availableBySize,
    isSeasonal: false,
    inSeason: true,
  };
}

describe("deriveStockSummary", () => {
  it("marks 650ml in_stock and 330ml sold_out when only 650ml has stock", () => {
    const products = [makeProduct({ "650ml": 10, "330ml": 0 })];
    const summary = deriveStockSummary(products);
    // "650ml" → delivery
    expect(summary["650ml"]).toBe("in_stock");
    // "330ml" → sold out
    expect(summary["330ml"]).toBe("sold_out");
  });

  it("marks a size in_stock if ANY product has stock for that size", () => {
    const products = [
      makeProduct({ "650ml": 0, "330ml": 0 }),
      makeProduct({ "650ml": 3, "330ml": 0 }),
    ];
    const summary = deriveStockSummary(products);
    expect(summary["650ml"]).toBe("in_stock");
    expect(summary["330ml"]).toBe("sold_out");
  });

  it("marks both sizes sold_out when no products have stock", () => {
    const products = [makeProduct({ "650ml": 0, "330ml": 0 })];
    const summary = deriveStockSummary(products);
    expect(summary["650ml"]).toBe("sold_out");
    expect(summary["330ml"]).toBe("sold_out");
  });

  it("marks both sizes in_stock when all sizes have stock", () => {
    const products = [makeProduct({ "650ml": 5, "330ml": 2 })];
    const summary = deriveStockSummary(products);
    expect(summary["650ml"]).toBe("in_stock");
    expect(summary["330ml"]).toBe("in_stock");
  });

  it("returns sold_out for a size absent from availableBySize (defaults to 0)", () => {
    const products = [makeProduct({})];
    const summary = deriveStockSummary(products);
    expect(summary["650ml"]).toBe("sold_out");
    expect(summary["330ml"]).toBe("sold_out");
  });

  it("returns sold_out for all sizes on an empty product list", () => {
    const summary = deriveStockSummary([]);
    expect(summary["650ml"]).toBe("sold_out");
    expect(summary["330ml"]).toBe("sold_out");
  });
});

describe("buildBannerMessages", () => {
  it("assembles in_stock message with 'delivery' text and size for 650ml", () => {
    const summary = { "650ml": "in_stock" as const, "330ml": "sold_out" as const };
    const messages = buildBannerMessages(summary);
    expect(messages["650ml"]).toBeDefined();
    expect(messages["650ml"]!.toLowerCase()).toContain("delivery");
    expect(messages["650ml"]).toContain("650ml");
  });

  it("gives a sold-out size no message: nothing is promised for it", () => {
    const summary = { "650ml": "in_stock" as const, "330ml": "sold_out" as const };
    const messages = buildBannerMessages(summary);
    expect(messages["330ml"]).toBeUndefined();
  });

  it("handles all in_stock sizes", () => {
    const summary = { "650ml": "in_stock" as const, "330ml": "in_stock" as const };
    const messages = buildBannerMessages(summary);
    expect(messages["650ml"]!.toLowerCase()).toContain("delivery");
    expect(messages["330ml"]!.toLowerCase()).toContain("delivery");
  });

  it("has no messages when every size is sold out", () => {
    const summary = { "650ml": "sold_out" as const, "330ml": "sold_out" as const };
    expect(buildBannerMessages(summary)).toEqual({});
  });
});
