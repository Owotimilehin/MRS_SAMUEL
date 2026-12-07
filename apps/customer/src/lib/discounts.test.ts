import { describe, expect, it } from "vitest";
import type { ApiDiscountRule } from "@/lib/api/types";
import { priceWebsiteCart, toPricingRule, upsellOffer } from "./discounts";

const NOW = new Date("2026-12-10T12:00:00Z");

function rule(
  over: Partial<ApiDiscountRule> & Pick<ApiDiscountRule, "id" | "kind" | "min_bottles">,
): ApiDiscountRule {
  return {
    name: `Rule ${over.id}`,
    percent_off: null,
    amount_off_ngn: null,
    free_bottles: null,
    starts_at: null,
    ends_at: null,
    created_at: "2026-12-01T00:00:00Z",
    ...over,
  };
}

const fivePct = rule({ id: "p5", kind: "percent", min_bottles: 6, percent_off: 5 });
const freeOne = rule({ id: "f1", kind: "free_bottle", min_bottles: 12, free_bottles: 1 });

describe("toPricingRule", () => {
  it("maps a public rule to a live website rule", () => {
    const r = toPricingRule(fivePct);
    expect(r).toMatchObject({
      id: "p5",
      minBottles: 6,
      percentOff: 5,
      appliesOnline: true,
      appliesChat: false,
      isActive: true,
    });
  });
});

describe("priceWebsiteCart", () => {
  it("applies the rule the basket reaches and names the next one", () => {
    const p = priceWebsiteCart([fivePct, freeOne], [{ unitPriceNgn: 2000, quantity: 6 }], NOW);
    expect(p.subtotalNgn).toBe(12000);
    expect(p.discountNgn).toBe(600);
    expect(p.applied?.rule.id).toBe("p5");
    expect(p.nextTier).toMatchObject({ bottlesNeeded: 6 });
  });

  it("gives nothing when no rule fits, or there are no rules", () => {
    expect(
      priceWebsiteCart([fivePct], [{ unitPriceNgn: 2000, quantity: 2 }], NOW).discountNgn,
    ).toBe(0);
    expect(priceWebsiteCart([], [{ unitPriceNgn: 2000, quantity: 20 }], NOW).discountNgn).toBe(0);
  });

  it("ignores a rule that has not started yet", () => {
    const later = rule({
      id: "l",
      kind: "amount",
      min_bottles: 1,
      amount_off_ngn: 500,
      starts_at: "2027-01-01T00:00:00Z",
    });
    expect(priceWebsiteCart([later], [{ unitPriceNgn: 2000, quantity: 3 }], NOW).discountNgn).toBe(
      0,
    );
  });
});

describe("upsellOffer", () => {
  const five = [{ unitPriceNgn: 2000, quantity: 5 }];

  it("offers the rule one more bottle unlocks", () => {
    const offer = upsellOffer({
      rules: [fivePct],
      lines: five,
      addedUnitPriceNgn: 2000,
      shownRuleIds: new Set(),
      now: NOW,
    });
    expect(offer?.rule.id).toBe("p5");
    expect(offer?.discountNgn).toBe(600);
  });

  it("does not offer when the cart is two or more bottles short", () => {
    const four = [{ unitPriceNgn: 2000, quantity: 4 }];
    expect(
      upsellOffer({
        rules: [fivePct],
        lines: four,
        addedUnitPriceNgn: 2000,
        shownRuleIds: new Set(),
        now: NOW,
      }),
    ).toBeNull();
  });

  it("offers each rule at most once a session", () => {
    expect(
      upsellOffer({
        rules: [fivePct],
        lines: five,
        addedUnitPriceNgn: 2000,
        shownRuleIds: new Set(["p5"]),
        now: NOW,
      }),
    ).toBeNull();
  });

  it("does not offer a rule that would save less than the customer already saves", () => {
    const bigAmount = rule({ id: "a", kind: "amount", min_bottles: 3, amount_off_ngn: 3000 });
    expect(
      upsellOffer({
        rules: [bigAmount, fivePct],
        lines: five,
        addedUnitPriceNgn: 2000,
        shownRuleIds: new Set(),
        now: NOW,
      }),
    ).toBeNull();
  });

  it("does not offer anything for an empty cart or with no rules", () => {
    expect(
      upsellOffer({
        rules: [fivePct],
        lines: [],
        addedUnitPriceNgn: 2000,
        shownRuleIds: new Set(),
        now: NOW,
      }),
    ).toBeNull();
    expect(
      upsellOffer({
        rules: [],
        lines: five,
        addedUnitPriceNgn: 2000,
        shownRuleIds: new Set(),
        now: NOW,
      }),
    ).toBeNull();
  });
});
