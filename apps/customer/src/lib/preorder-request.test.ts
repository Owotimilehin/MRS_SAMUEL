// apps/customer/src/lib/preorder-request.test.ts
import { describe, it, expect } from "vitest";
import type { Product } from "@/lib/api/mappers";
import {
  formatWantedDate,
  preselectFor,
  requestHeading,
  requestOptions,
  requestPageState,
  requestSubtotal,
  wantedDateBounds,
} from "./preorder-request";

function product(over: Partial<Product>): Product {
  return {
    id: "zobo",
    productId: "p1",
    name: "Zobo",
    tagline: "",
    ingredients: [],
    ingredientDetails: [],
    benefits: [],
    story: "",
    pairing: "",
    bestFor: [],
    category: "Classic",
    cluster: "berry",
    palette: { surface: "#fff", accent: "#000", text: "#000" },
    image: "",
    prices: { "330ml": 2000, "650ml": 3500 },
    variantIds: { "330ml": "z330", "650ml": "z650" },
    availableBySize: { "330ml": 5, "650ml": 0 },
    isSeasonal: false,
    inSeason: true,
    ...over,
  } as Product;
}

describe("requestOptions", () => {
  it("lists every size that can be asked for: sold-out ones labelled, out-of-season juices left out", () => {
    const opts = requestOptions([
      product({}),
      product({
        id: "mango",
        name: "Mango",
        variantIds: { "650ml": "m650" },
        isSeasonal: true,
        inSeason: false,
      }),
    ]);
    expect(opts).toEqual([
      { variantId: "z330", slug: "zobo", name: "Zobo", size: "330ml", priceNgn: 2000, label: null },
      {
        variantId: "z650",
        slug: "zobo",
        name: "Zobo",
        size: "650ml",
        priceNgn: 3500,
        label: "Sold out",
      },
    ]);
  });

  it("a link for an out-of-season juice preselects nothing", () => {
    const opts = requestOptions([
      product({}),
      product({
        id: "mango",
        name: "Mango",
        variantIds: { "650ml": "m650" },
        isSeasonal: true,
        inSeason: false,
      }),
    ]);
    expect(preselectFor(opts, "mango")).toBeNull();
  });

  it("preselects the sold-out size of the juice in the link", () => {
    const opts = requestOptions([product({})]);
    expect(preselectFor(opts, "zobo")?.variantId).toBe("z650");
    expect(preselectFor(opts, "nope")).toBeNull();
    expect(preselectFor(opts, undefined)).toBeNull();
  });
});

describe("dates and totals", () => {
  it("allows tomorrow to three months ahead, in Lagos time", () => {
    // 23:30 UTC on 5 Dec is 00:30 on 6 Dec in Lagos: tomorrow is the 7th.
    const b = wantedDateBounds(Date.parse("2026-12-05T23:30:00Z"));
    expect(b.min).toBe("2026-12-07");
    expect(b.max).toBe("2027-03-08");
  });

  it("adds the lines and formats the wanted date", () => {
    expect(
      requestSubtotal([
        { priceNgn: 2000, quantity: 2 },
        { priceNgn: 3500, quantity: 1 },
      ]),
    ).toBe(7500);
    expect(formatWantedDate("2026-12-12")).toBe("Sat 12 Dec");
  });
});

describe("requestPageState", () => {
  const req = { is_preorder_request: true, payment_status: "pending" } as const;
  it("waiting, accepted (pay now), declined, closed", () => {
    expect(
      requestPageState({ ...req, status: "draft", preorder_request_status: "requested" }),
    ).toBe("waiting");
    expect(
      requestPageState({ ...req, status: "confirmed", preorder_request_status: "accepted" }),
    ).toBe("accepted_pay");
    expect(
      requestPageState({ ...req, status: "cancelled", preorder_request_status: "declined" }),
    ).toBe("declined");
    expect(
      requestPageState({ ...req, status: "cancelled", preorder_request_status: "accepted" }),
    ).toBe("closed_unpaid");
  });

  it("is the normal order page once paid, and for any ordinary order", () => {
    expect(
      requestPageState({
        ...req,
        status: "paid",
        payment_status: "paid",
        preorder_request_status: "accepted",
      }),
    ).toBeNull();
    expect(requestPageState({ status: "confirmed", payment_status: "pending" })).toBeNull();
    expect(
      requestPageState({
        status: "confirmed",
        payment_status: "pending",
        is_preorder_request: false,
      }),
    ).toBeNull();
  });

  it("headings are the plain words agreed with the owner", () => {
    expect(requestHeading("waiting")).toBe("Waiting for our reply");
    expect(requestHeading("accepted_pay")).toBe("Accepted: pay now");
    expect(requestHeading("declined")).toBe("We could not do this one");
  });
});
