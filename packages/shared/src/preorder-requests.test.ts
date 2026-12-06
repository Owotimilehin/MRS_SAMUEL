import { describe, expect, it } from "vitest";
import {
  formatLagosDateTime,
  formatLagosDay,
  orderPageUrl,
  preorderAcceptMessage,
  preorderDeclineMessage,
  preorderPayBy,
  waMeLink,
} from "./preorder-requests.js";

describe("pre-order request messages", () => {
  const url = orderPageUrl("https://www.mrssamuel.com/", "SO-2026-00042");

  it("builds the order page link without a double slash", () => {
    expect(url).toBe("https://www.mrssamuel.com/order/SO-2026-00042");
  });

  it("formats Lagos days and times", () => {
    expect(formatLagosDay("2026-12-12")).toBe("Sat 12 Dec");
    // 14:00 UTC is 15:00 in Lagos.
    expect(formatLagosDateTime("2026-12-14T14:00:00.000Z")).toBe("Mon 14 Dec, 3:00 pm");
  });

  it("the accept message carries the order number, the order page link, the date, total and pay-by", () => {
    const text = preorderAcceptMessage({
      customerName: "Ada Obi",
      orderNumber: "SO-2026-00042",
      deliveryDate: "2026-12-12",
      deliveryWindow: "afternoon",
      totalNgn: 9000,
      discountNgn: 500,
      discountLabel: "5 for less",
      payBy: "2026-12-07T09:00:00.000Z",
      orderUrl: url,
      note: "We will bring it in the morning",
    });
    expect(text).toContain("Hello Ada");
    expect(text).toContain("SO-2026-00042");
    expect(text).toContain(url);
    expect(text).toContain("Delivery: Sat 12 Dec, afternoon (12–4pm)");
    expect(text).toContain("Total: ₦9,000 (includes ₦500 off: 5 for less)");
    expect(text).toContain("₦9,000");
    expect(text).toContain("5 for less");
    expect(text).toContain("Mon 7 Dec, 10:00 am");
    expect(text).toContain("We will bring it in the morning");
  });

  it("the decline message gives the reason when there is one and says nothing was charged", () => {
    const withReason = preorderDeclineMessage({ customerName: "08031234567", orderNumber: "SO-1", reason: "No mangoes this week", orderUrl: url });
    expect(withReason).toContain("Hello there");
    expect(withReason).toContain("No mangoes this week.");
    expect(withReason).toContain("Nothing has been charged");
    const without = preorderDeclineMessage({ customerName: "Ada", orderNumber: "SO-1", orderUrl: url });
    expect(without).not.toContain("undefined");
    expect(without).toContain("SO-1");
  });

  it("wa.me links use the international number without the plus", () => {
    expect(waMeLink("0803 123 4567", "Hi there")).toBe("https://wa.me/2348031234567?text=Hi%20there");
    expect(waMeLink(null, "x")).toBeNull();
  });

  it("pay-by is 48 hours after the decision", () => {
    expect(preorderPayBy(new Date("2026-12-05T10:00:00Z")).toISOString()).toBe("2026-12-07T10:00:00.000Z");
    // Delivery well ahead: still 48 hours.
    expect(preorderPayBy(new Date("2026-12-05T10:00:00Z"), "2026-12-12").toISOString()).toBe("2026-12-07T10:00:00.000Z");
    // Delivery tomorrow: 6pm Lagos today (17:00 UTC), so it is paid before the juice is made.
    expect(preorderPayBy(new Date("2026-12-05T10:00:00Z"), "2026-12-06").toISOString()).toBe("2026-12-05T17:00:00.000Z");
    // Accepted late for tomorrow, or for today: never less than 3 hours.
    expect(preorderPayBy(new Date("2026-12-05T20:00:00Z"), "2026-12-06").toISOString()).toBe("2026-12-05T23:00:00.000Z");
    expect(preorderPayBy(new Date("2026-12-05T10:00:00Z"), "2026-12-05").toISOString()).toBe("2026-12-05T13:00:00.000Z");
  });
});
