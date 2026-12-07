import { describe, it, expect } from "vitest";
import {
  bestDiscount,
  cartBottles,
  discountForGrantedRule,
  discountHeadline,
  discountRuleProblems,
  isRuleLive,
  linesSubtotalNgn,
  nextTier,
  nextTierMessage,
  priceCart,
  ruleDiscountNgn,
  type DiscountRule,
} from "./discounts.js";

const NOW = new Date("2026-12-10T12:00:00Z");

let seq = 0;
function rule(over: Partial<DiscountRule> = {}): DiscountRule {
  seq += 1;
  return {
    id: `r${String(seq).padStart(3, "0")}`,
    name: `Rule ${seq}`,
    kind: "percent",
    minBottles: 1,
    percentOff: 10,
    amountOffNgn: null,
    freeBottles: null,
    appliesOnline: true,
    appliesChat: true,
    appliesTill: false,
    isActive: true,
    startsAt: null,
    endsAt: null,
    createdAt: "2026-12-01T00:00:00Z",
    ...over,
  };
}

// 3 bottles: 2 x 2,500 + 1 x 4,000 = 9,000
const CART = [
  { unitPriceNgn: 2500, quantity: 2 },
  { unitPriceNgn: 4000, quantity: 1 },
];

describe("cart totals", () => {
  it("counts bottles and the subtotal", () => {
    expect(cartBottles(CART)).toBe(3);
    expect(linesSubtotalNgn(CART)).toBe(9000);
  });
  it("an empty cart has nothing", () => {
    expect(cartBottles([])).toBe(0);
    expect(linesSubtotalNgn([])).toBe(0);
    expect(bestDiscount([rule()], [], "online", NOW)).toBeNull();
    expect(priceCart([rule()], [], "online", NOW)).toMatchObject({ subtotalNgn: 0, bottles: 0, discountNgn: 0, applied: null });
  });
});

describe("ruleDiscountNgn: each kind", () => {
  it("percent rounds down", () => {
    expect(ruleDiscountNgn(rule({ percentOff: 5 }), CART)).toBe(450);
    expect(ruleDiscountNgn(rule({ percentOff: 7 }), [{ unitPriceNgn: 999, quantity: 1 }])).toBe(69); // 69.93
  });
  it("no rule takes more than 90% of the juice total, so there is always something to pay", () => {
    // 100% off, more naira than the cart is worth, every bottle free: all cut back.
    expect(ruleDiscountNgn(rule({ percentOff: 100 }), CART)).toBe(8100);
    expect(ruleDiscountNgn(rule({ kind: "amount", percentOff: null, amountOffNgn: 50_000 }), CART)).toBe(8100);
    expect(ruleDiscountNgn(rule({ kind: "free_bottle", percentOff: null, freeBottles: 9 }), CART)).toBe(8100);
    expect(ruleDiscountNgn(rule({ percentOff: 90 }), CART)).toBe(8100);
  });
  it("amount comes off as given when the cart is worth more", () => {
    expect(ruleDiscountNgn(rule({ kind: "amount", percentOff: null, amountOffNgn: 1000 }), CART)).toBe(1000);
  });
  it("free_bottle takes the cheapest bottles", () => {
    const free = (n: number) => rule({ kind: "free_bottle", percentOff: null, freeBottles: n });
    expect(ruleDiscountNgn(free(1), CART)).toBe(2500);
    expect(ruleDiscountNgn(free(2), CART)).toBe(5000);
  });
  it("free_bottle picks the cheapest even when it is the last line", () => {
    const lines = [
      { unitPriceNgn: 4000, quantity: 2 },
      { unitPriceNgn: 1500, quantity: 1 },
    ];
    expect(ruleDiscountNgn(rule({ kind: "free_bottle", percentOff: null, freeBottles: 2 }), lines)).toBe(5500);
  });
});

describe("eligibility", () => {
  it("needs enough bottles", () => {
    expect(bestDiscount([rule({ minBottles: 4 })], CART, "online", NOW)).toBeNull();
    expect(bestDiscount([rule({ minBottles: 3 })], CART, "online", NOW)?.discountNgn).toBe(900);
  });
  it("needs the rule switched on", () => {
    expect(bestDiscount([rule({ isActive: false })], CART, "online", NOW)).toBeNull();
  });
  it("follows the channel switches", () => {
    const onlineOnly = rule({ appliesChat: false });
    const chatOnly = rule({ appliesOnline: false });
    const tillOnly = rule({ appliesOnline: false, appliesChat: false, appliesTill: true });
    expect(bestDiscount([onlineOnly], CART, "chat", NOW)).toBeNull();
    expect(bestDiscount([onlineOnly], CART, "online", NOW)?.rule.id).toBe(onlineOnly.id);
    expect(bestDiscount([chatOnly], CART, "online", NOW)).toBeNull();
    expect(bestDiscount([chatOnly], CART, "chat", NOW)?.rule.id).toBe(chatOnly.id);
    expect(bestDiscount([tillOnly], CART, "online", NOW)).toBeNull();
    expect(bestDiscount([tillOnly], CART, "till", NOW)?.rule.id).toBe(tillOnly.id);
  });
  it("follows the date window: start inclusive, end exclusive", () => {
    const at = (iso: string) => new Date(iso);
    const r = rule({ startsAt: "2026-12-10T00:00:00Z", endsAt: "2026-12-11T00:00:00Z" });
    expect(isRuleLive(r, "online", at("2026-12-09T23:59:59Z"))).toBe(false);
    expect(isRuleLive(r, "online", at("2026-12-10T00:00:00Z"))).toBe(true);
    expect(isRuleLive(r, "online", at("2026-12-10T23:59:59Z"))).toBe(true);
    expect(isRuleLive(r, "online", at("2026-12-11T00:00:00Z"))).toBe(false);
  });
  it("open-ended dates and Date objects work", () => {
    expect(isRuleLive(rule({ startsAt: new Date("2026-01-01T00:00:00Z") }), "online", NOW)).toBe(true);
    expect(isRuleLive(rule({ endsAt: new Date("2027-01-01T00:00:00Z") }), "online", NOW)).toBe(true);
    expect(isRuleLive(rule({ endsAt: new Date("2026-12-01T00:00:00Z") }), "online", NOW)).toBe(false);
    expect(isRuleLive(rule({ startsAt: new Date("2026-12-31T00:00:00Z") }), "online", NOW)).toBe(false);
  });
});

describe("bestDiscount: exactly one rule applies", () => {
  it("picks the largest discount, never stacks", () => {
    const small = rule({ percentOff: 5 }); // 450
    const big = rule({ kind: "free_bottle", percentOff: null, freeBottles: 1 }); // 2500
    const mid = rule({ kind: "amount", percentOff: null, amountOffNgn: 1000 }); // 1000
    const got = bestDiscount([small, big, mid], CART, "online", NOW);
    expect(got?.rule.id).toBe(big.id);
    expect(got?.discountNgn).toBe(2500);
  });
  it("on a tie prefers the higher min_bottles", () => {
    const low = rule({ kind: "amount", percentOff: null, amountOffNgn: 1000, minBottles: 1 });
    const high = rule({ kind: "amount", percentOff: null, amountOffNgn: 1000, minBottles: 3 });
    expect(bestDiscount([low, high], CART, "online", NOW)?.rule.id).toBe(high.id);
    expect(bestDiscount([high, low], CART, "online", NOW)?.rule.id).toBe(high.id);
  });
  it("then prefers the older rule", () => {
    const newer = rule({ kind: "amount", percentOff: null, amountOffNgn: 1000, createdAt: "2026-12-05T00:00:00Z" });
    const older = rule({ kind: "amount", percentOff: null, amountOffNgn: 1000, createdAt: "2026-11-05T00:00:00Z" });
    expect(bestDiscount([newer, older], CART, "online", NOW)?.rule.id).toBe(older.id);
    expect(bestDiscount([older, newer], CART, "online", NOW)?.rule.id).toBe(older.id);
  });
  it("a rule that would take nothing off does not apply", () => {
    expect(bestDiscount([rule({ percentOff: 1 })], [{ unitPriceNgn: 50, quantity: 1 }], "online", NOW)).toBeNull();
  });
  it("no rules, no discount", () => {
    expect(bestDiscount([], CART, "online", NOW)).toBeNull();
  });
});

describe("discountForGrantedRule (editing an order)", () => {
  it("re-prices with the granted rule even when it is off now", () => {
    const r = rule({ isActive: false, endsAt: "2026-01-01T00:00:00Z", minBottles: 3, percentOff: 10 });
    expect(discountForGrantedRule(r, CART)).toBe(900);
  });
  it("drops to zero when the cart falls below min_bottles", () => {
    const r = rule({ minBottles: 3 });
    expect(discountForGrantedRule(r, [{ unitPriceNgn: 2500, quantity: 2 }])).toBe(0);
  });
});

describe("nextTier", () => {
  it("finds the nearest rule above the bottle count", () => {
    const at5 = rule({ minBottles: 5, percentOff: 5 });
    const at10 = rule({ minBottles: 10, percentOff: 10 });
    const at2 = rule({ minBottles: 2, percentOff: 2 });
    const t = nextTier([at10, at5, at2], CART, "online", NOW);
    expect(t?.rule.id).toBe(at5.id);
    expect(t?.bottlesNeeded).toBe(2);
  });
  it("ties on min_bottles go to the older rule", () => {
    const newer = rule({ minBottles: 4, createdAt: "2026-12-05T00:00:00Z" });
    const older = rule({ minBottles: 4, createdAt: "2026-11-05T00:00:00Z" });
    expect(nextTier([newer, older], CART, "online", NOW)?.rule.id).toBe(older.id);
  });
  it("ignores rules that are off, out of date or on another channel", () => {
    const rules = [
      rule({ minBottles: 4, isActive: false }),
      rule({ minBottles: 4, endsAt: "2026-12-01T00:00:00Z" }),
      rule({ minBottles: 4, appliesOnline: false }),
    ];
    expect(nextTier(rules, CART, "online", NOW)).toBeNull();
  });
  it("is null when every rule is already reached", () => {
    expect(nextTier([rule({ minBottles: 3 })], CART, "online", NOW)).toBeNull();
  });
  it("never offers a rule that saves no more than the discount already on the cart", () => {
    const have10 = rule({ minBottles: 3, percentOff: 10 });
    const worse = rule({ minBottles: 6, percentOff: 5 });
    const better = rule({ minBottles: 8, percentOff: 15 });
    expect(nextTier([have10, worse], CART, "online", NOW)).toBeNull();
    // It skips the worse rule and offers the one that really saves more.
    const t = nextTier([have10, worse, better], CART, "online", NOW);
    expect(t?.rule.id).toBe(better.id);
    expect(t?.bottlesNeeded).toBe(5);
  });
  it("an empty cart is minBottles away", () => {
    expect(nextTier([rule({ minBottles: 2 })], [], "online", NOW)?.bottlesNeeded).toBe(2);
  });
});

describe("priceCart", () => {
  it("returns the subtotal, discount, rule and next tier together", () => {
    const now10 = rule({ minBottles: 3, percentOff: 10 });
    const later = rule({ minBottles: 6, kind: "free_bottle", percentOff: null, freeBottles: 1 });
    const p = priceCart([now10, later], CART, "online", NOW);
    expect(p).toMatchObject({ subtotalNgn: 9000, bottles: 3, discountNgn: 900 });
    expect(p.applied?.rule.id).toBe(now10.id);
    expect(p.nextTier?.rule.id).toBe(later.id);
    expect(p.nextTier?.bottlesNeeded).toBe(3);
  });
});

describe("wording", () => {
  it("headline for each kind", () => {
    expect(discountHeadline(rule({ percentOff: 5 }))).toBe("5% off");
    expect(discountHeadline(rule({ kind: "amount", amountOffNgn: 1000 }))).toBe("₦1,000 off");
    expect(discountHeadline(rule({ kind: "free_bottle", freeBottles: 1 }))).toBe("1 free bottle");
    expect(discountHeadline(rule({ kind: "free_bottle", freeBottles: 2 }))).toBe("2 free bottles");
  });
  it("next-tier message", () => {
    expect(nextTierMessage({ rule: rule({ percentOff: 5 }), bottlesNeeded: 2 })).toBe("Add 2 more bottles to get 5% off");
    expect(nextTierMessage({ rule: rule({ percentOff: 5 }), bottlesNeeded: 1 })).toBe("Add 1 more bottle to get 5% off");
  });
});

describe("discountRuleProblems", () => {
  const base = { name: "Bulk", kind: "percent" as const, minBottles: 3, percentOff: 5, amountOffNgn: null, freeBottles: null, startsAt: null, endsAt: null };
  it("a valid rule has no problems", () => {
    expect(discountRuleProblems(base)).toEqual([]);
  });
  it("catches each bad setting", () => {
    expect(discountRuleProblems({ ...base, name: " " })).toHaveLength(1);
    expect(discountRuleProblems({ ...base, minBottles: 0 })).toHaveLength(1);
    expect(discountRuleProblems({ ...base, percentOff: 0 })).toHaveLength(1);
    expect(discountRuleProblems({ ...base, percentOff: 91 })).toHaveLength(1);
    expect(discountRuleProblems({ ...base, percentOff: 90 })).toEqual([]);
    expect(discountRuleProblems({ ...base, kind: "amount", amountOffNgn: null })).toHaveLength(1);
    expect(discountRuleProblems({ ...base, kind: "free_bottle", freeBottles: 0 })).toHaveLength(1);
    expect(discountRuleProblems({ ...base, kind: "free_bottle", freeBottles: 4 })).toHaveLength(1);
    // Every bottle free would be a ₦0 order.
    expect(discountRuleProblems({ ...base, kind: "free_bottle", freeBottles: 3 })).toHaveLength(1);
    expect(discountRuleProblems({ ...base, kind: "free_bottle", freeBottles: 2 })).toEqual([]);
    expect(discountRuleProblems({ ...base, startsAt: "2026-12-10T00:00:00Z", endsAt: "2026-12-09T00:00:00Z" })).toHaveLength(1);
  });
});
