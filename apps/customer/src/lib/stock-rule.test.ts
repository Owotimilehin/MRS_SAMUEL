// apps/customer/src/lib/stock-rule.test.ts
import { describe, it, expect } from "vitest";
import {
  inSeasonNow,
  isOutOfSeason,
  sizeAvailable,
  isSoldOut,
  preorderRequestHref,
  cartLineProblem,
  cartLineProblemText,
  clampCartQty,
} from "./stock-rule";

const base = {
  variantIds: { "330ml": "v330", "650ml": "v650" },
  availableBySize: { "330ml": 0, "650ml": 4 },
  isSeasonal: false,
  inSeason: true,
};

describe("isOutOfSeason", () => {
  it("only a seasonal juice switched out of season is out of season", () => {
    expect(isOutOfSeason({ isSeasonal: true, inSeason: false })).toBe(true);
    expect(isOutOfSeason({ isSeasonal: true, inSeason: true })).toBe(false);
    expect(isOutOfSeason({ isSeasonal: false, inSeason: false })).toBe(false);
  });
});

describe("inSeasonNow", () => {
  it("drops only juices that are out of season, keeping the order", () => {
    const list = [
      { id: "a", isSeasonal: false, inSeason: true },
      { id: "b", isSeasonal: true, inSeason: false },
      { id: "c", isSeasonal: true, inSeason: true },
    ];
    expect(inSeasonNow(list).map((p) => p.id)).toEqual(["a", "c"]);
  });
});

describe("sizeAvailable / isSoldOut", () => {
  it("reads the catalogue count per size", () => {
    expect(sizeAvailable(base, "650ml")).toBe(4);
    expect(sizeAvailable(base, "330ml")).toBe(0);
    expect(isSoldOut(base)).toBe(false);
  });

  it("a size the juice does not sell has nothing", () => {
    expect(
      sizeAvailable(
        { ...base, variantIds: { "650ml": "v650" }, availableBySize: { "330ml": 9, "650ml": 4 } },
        "330ml",
      ),
    ).toBe(0);
  });

  it("every size at 0 is sold out", () => {
    expect(isSoldOut({ ...base, availableBySize: { "330ml": 0, "650ml": 0 } })).toBe(true);
  });

  it("an out-of-season juice has nothing and counts as sold out", () => {
    const p = { ...base, isSeasonal: true, inSeason: false };
    expect(sizeAvailable(p, "650ml")).toBe(0);
    expect(isSoldOut(p)).toBe(true);
  });
});

describe("preorderRequestHref", () => {
  it("links to the request form with the juice slug", () => {
    expect(preorderRequestHref("guava-punch")).toBe("/pre-order?juice=guava-punch");
    expect(preorderRequestHref("a b")).toBe("/pre-order?juice=a%20b");
  });
});

describe("cartLineProblem", () => {
  it("is null when the line fits", () => {
    expect(cartLineProblem(base, "650ml", 4)).toBeNull();
  });

  it("names sold out, too many and out of season, in plain words", () => {
    const soldOut = cartLineProblem(base, "330ml", 1)!;
    expect(soldOut).toEqual({ kind: "sold_out" });
    expect(cartLineProblemText(soldOut)).toBe("Sold out. Remove it to check out.");

    const tooMany = cartLineProblem(base, "650ml", 6)!;
    expect(tooMany).toEqual({ kind: "too_many", available: 4 });
    expect(cartLineProblemText(tooMany)).toBe("Only 4 left. Lower the quantity to check out.");

    const season = cartLineProblem({ ...base, isSeasonal: true, inSeason: false }, "650ml", 1)!;
    expect(season).toEqual({ kind: "out_of_season" });
    expect(cartLineProblemText(season)).toBe("Out of season. Remove it to check out.");
  });
});

describe("clampCartQty", () => {
  it("raising stops at what is available", () => {
    expect(clampCartQty(2, 3, 4)).toBe(3);
    expect(clampCartQty(4, 5, 4)).toBe(4);
  });

  it("lowering is always allowed, even below what is available", () => {
    expect(clampCartQty(6, 5, 4)).toBe(5);
    expect(clampCartQty(3, 1, 0)).toBe(1);
  });

  it("never raises a line that is already over", () => {
    expect(clampCartQty(6, 7, 4)).toBe(6);
  });
});
