import { describe, expect, it } from "vitest";
import { buildPurchaseBody, fallbackClientId } from "./ga4.js";

describe("buildPurchaseBody", () => {
  const base = {
    orderNumber: "MS-20261128-0042",
    totalNgn: 10500,
    deliveryFeeNgn: 1500,
    items: [{ id: "p1", name: "Green Detox", sizeMl: 500, priceNgn: 4500, quantity: 2 }],
  };
  it("uses the shopper's own GA ids when the checkout saved them", () => {
    const b = buildPurchaseBody({ ...base, clientId: "123.456", sessionId: "1732700000" });
    expect(b.client_id).toBe("123.456");
    const ev = (b.events as { name: string; params: Record<string, unknown> }[])[0]!;
    expect(ev.name).toBe("purchase");
    expect(ev.params).toMatchObject({
      transaction_id: "MS-20261128-0042",
      currency: "NGN",
      value: 10500,
      shipping: 1500,
      session_id: "1732700000",
      items: [{ item_id: "p1", item_name: "Green Detox", item_variant: "500ml", price: 4500, quantity: 2 }],
    });
  });
  it("falls back to a stable client id and no session", () => {
    const a = buildPurchaseBody({ ...base, clientId: null, sessionId: null });
    const b = buildPurchaseBody({ ...base, clientId: null, sessionId: null });
    expect(a.client_id).toBe(b.client_id);
    expect(a.client_id).toBe(fallbackClientId("MS-20261128-0042"));
    const ev = (a.events as { params: Record<string, unknown> }[])[0]!;
    expect(ev.params.session_id).toBeUndefined();
    expect(ev.params.coupon).toBeUndefined();
  });
  it("names the discount as the coupon; value stays the discounted total", () => {
    const b = buildPurchaseBody({ ...base, totalNgn: 10050, discountLabel: "Bulk 5% off", clientId: null, sessionId: null });
    const ev = (b.events as { params: Record<string, unknown> }[])[0]!;
    expect(ev.params).toMatchObject({ value: 10050, coupon: "Bulk 5% off" });
  });
});
