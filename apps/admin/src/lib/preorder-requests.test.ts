import { describe, expect, it } from "vitest";
import { canDecide, defaultDeliveryDate, itemsSummary, lagosToday, requestStatusLabel } from "./preorder-requests.js";

describe("pre-order requests screen", () => {
  it("summarises items with sizes", () => {
    expect(
      itemsSummary([
        { name: "Zobo", size_ml: 330, quantity: 2, unit_price_ngn: 2000, line_total_ngn: 4000 },
        { name: "Mango", size_ml: 1000, quantity: 1, unit_price_ngn: 5000, line_total_ngn: 5000 },
      ]),
    ).toBe("2× Zobo 330ml, 1× Mango 1L");
  });

  it("starts the delivery date at the customer's wish, never in the past", () => {
    expect(defaultDeliveryDate("2026-12-10", "2026-12-05")).toBe("2026-12-10");
    expect(defaultDeliveryDate("2026-12-01", "2026-12-05")).toBe("2026-12-05");
    expect(defaultDeliveryDate(null, "2026-12-05")).toBe("2026-12-05");
  });

  it("uses the Lagos date", () => {
    expect(lagosToday(new Date("2026-12-05T23:30:00Z"))).toBe("2026-12-06");
  });

  it("labels each stage in plain words", () => {
    expect(requestStatusLabel({ preorder_request_status: "requested", status: "draft", payment_status: "pending" }).text).toBe("Waiting for a reply");
    expect(requestStatusLabel({ preorder_request_status: "accepted", status: "confirmed", payment_status: "pending" }).text).toBe("Accepted · waiting for payment");
    expect(requestStatusLabel({ preorder_request_status: "accepted", status: "paid", payment_status: "paid" }).text).toBe("Accepted · paid");
    expect(requestStatusLabel({ preorder_request_status: "accepted", status: "cancelled", payment_status: "pending" }).text).toBe("Accepted · not paid in time");
    expect(requestStatusLabel({ preorder_request_status: "declined", status: "cancelled", payment_status: "pending" }).text).toBe("Declined");
  });

  it("only orders.manage (or the owner) can decide", () => {
    expect(canDecide([])).toBe(true);
    expect(canDecide(["sales.view", "orders.manage"])).toBe(true);
    expect(canDecide(["sales.view"])).toBe(false);
  });
});
