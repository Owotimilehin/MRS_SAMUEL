/**
 * Website discounts, for display (track C of the December 2026 updates).
 *
 * The server decides the discount when the order is placed; everything here
 * only shows the customer what to expect. The rule maths lives in
 * `@ms/shared` so the cart, checkout and API agree. Pure and I/O-free.
 */
import {
  bestDiscount,
  priceCart,
  type CartPricing,
  type DiscountLine,
  type DiscountRule,
} from "@ms/shared";
import type { ApiDiscountRule } from "@/lib/api/types";

/** The public list only holds live website rules, so the channel flags are fixed. */
export function toPricingRule(r: ApiDiscountRule): DiscountRule {
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    minBottles: r.min_bottles,
    percentOff: r.percent_off,
    amountOffNgn: r.amount_off_ngn,
    freeBottles: r.free_bottles,
    appliesOnline: true,
    appliesChat: false,
    appliesTill: false,
    isActive: true,
    startsAt: r.starts_at,
    endsAt: r.ends_at,
    createdAt: r.created_at,
  };
}

/** Price a basket for the website: subtotal, the discount and the next tier. */
export function priceWebsiteCart(
  rules: readonly ApiDiscountRule[],
  lines: readonly DiscountLine[],
  now: Date = new Date(),
): CartPricing {
  return priceCart(rules.map(toPricingRule), lines, "online", now);
}

export interface UpsellOffer {
  rule: DiscountRule;
  /** What the cart would save after one more bottle of the juice just added. */
  discountNgn: number;
}

/**
 * Should the "Add one more" pop-up show after an add?
 *
 * Yes only when the cart is exactly one bottle short of a rule that has not been
 * offered this session, and one more bottle of the juice just added would really
 * save the customer more than they save now (a smaller rule never replaces a
 * bigger one, so a "deal" that changes nothing is never offered).
 */
export function upsellOffer(args: {
  rules: readonly ApiDiscountRule[];
  lines: readonly DiscountLine[];
  addedUnitPriceNgn: number;
  shownRuleIds: ReadonlySet<string>;
  now?: Date;
}): UpsellOffer | null {
  const now = args.now ?? new Date();
  const pricing = priceWebsiteCart(args.rules, args.lines, now);
  if (pricing.bottles === 0) return null;
  const after = bestDiscount(
    args.rules.map(toPricingRule),
    [...args.lines, { unitPriceNgn: args.addedUnitPriceNgn, quantity: 1 }],
    "online",
    now,
  );
  if (!after) return null;
  // The rule must be one the extra bottle unlocks, not one already reached.
  if (after.rule.minBottles !== pricing.bottles + 1) return null;
  if (after.discountNgn <= pricing.discountNgn || args.shownRuleIds.has(after.rule.id)) return null;
  return { rule: after.rule, discountNgn: after.discountNgn };
}

const SHOWN_KEY = "ms_upsell_shown";

/** Rule ids the pop-up already offered in this browser session. */
export function readShownUpsells(): Set<string> {
  try {
    const raw = sessionStorage.getItem(SHOWN_KEY);
    const ids = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

export function markUpsellShown(ruleId: string): void {
  try {
    const ids = readShownUpsells();
    ids.add(ruleId);
    sessionStorage.setItem(SHOWN_KEY, JSON.stringify([...ids]));
  } catch {
    /* storage unavailable: the pop-up may show again, which is harmless */
  }
}
