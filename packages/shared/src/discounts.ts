/**
 * Discount rules (website updates, December 2026, track C).
 *
 * Pure pricing used by the API (which decides the money) and by the storefront
 * and shop admin (which only display it). One rule applies to a cart at most:
 * the eligible rule that takes the most off. No stacking.
 *
 * Money is whole naira. Every function here is I/O free.
 */
import { formatNaira } from "./catalogue.js";

export const DISCOUNT_KINDS = ["percent", "amount", "free_bottle"] as const;

/**
 * The most a discount may take off the juice total, as a percentage. A rule
 * that would take more (100% off, more naira than the cart is worth, every
 * bottle free) is cut back to this, so an online order always has something to
 * pay: the payment provider cannot take a ₦0 payment, and an order nobody can
 * pay for sits unpaid until it expires.
 */
export const MAX_DISCOUNT_PERCENT = 90;
export type DiscountKind = (typeof DISCOUNT_KINDS)[number];

/** Where an order comes from. `till` is stored but not used until the new till ships. */
export const DISCOUNT_CHANNELS = ["online", "chat", "till"] as const;
export type DiscountChannel = (typeof DISCOUNT_CHANNELS)[number];

/** The fields of a discount_rule the pricing needs. Dates may be Date or ISO strings. */
export interface DiscountRule {
  id: string;
  name: string;
  kind: DiscountKind;
  minBottles: number;
  percentOff: number | null;
  amountOffNgn: number | null;
  freeBottles: number | null;
  appliesOnline: boolean;
  appliesChat: boolean;
  appliesTill: boolean;
  isActive: boolean;
  startsAt: Date | string | null;
  endsAt: Date | string | null;
  createdAt: Date | string;
}

/** One cart line: the price of one bottle and how many. */
export interface DiscountLine {
  unitPriceNgn: number;
  quantity: number;
}

export interface AppliedDiscount {
  rule: DiscountRule;
  discountNgn: number;
}

export interface NextTier {
  rule: DiscountRule;
  bottlesNeeded: number;
}

export interface CartPricing {
  subtotalNgn: number;
  bottles: number;
  discountNgn: number;
  /** The rule that applied, or null when none did. */
  applied: AppliedDiscount | null;
  nextTier: NextTier | null;
}

function ms(d: Date | string): number {
  return d instanceof Date ? d.getTime() : Date.parse(d);
}

export function cartBottles(lines: readonly DiscountLine[]): number {
  return lines.reduce((n, l) => n + Math.max(0, l.quantity), 0);
}

export function linesSubtotalNgn(lines: readonly DiscountLine[]): number {
  return lines.reduce((n, l) => n + l.unitPriceNgn * Math.max(0, l.quantity), 0);
}

/** Whether the rule is switched on for this channel. */
export function ruleAppliesToChannel(rule: DiscountRule, channel: DiscountChannel): boolean {
  if (channel === "online") return rule.appliesOnline;
  if (channel === "chat") return rule.appliesChat;
  return rule.appliesTill;
}

/**
 * Whether the rule is live right now for the channel: active, inside its dates
 * (starts_at inclusive, ends_at exclusive; null means open), and switched on
 * for the channel. Bottle count is not checked here.
 */
export function isRuleLive(rule: DiscountRule, channel: DiscountChannel, now: Date): boolean {
  if (!rule.isActive) return false;
  if (!ruleAppliesToChannel(rule, channel)) return false;
  const t = now.getTime();
  if (rule.startsAt != null && ms(rule.startsAt) > t) return false;
  if (rule.endsAt != null && ms(rule.endsAt) <= t) return false;
  return true;
}

/**
 * What the rule would take off these lines, ignoring eligibility (bottle count,
 * dates, channel). Never negative, and never more than MAX_DISCOUNT_PERCENT of
 * the subtotal.
 *   percent:     floor(subtotal x percent / 100)
 *   amount:      min(amount, subtotal)
 *   free_bottle: the `free_bottles` cheapest bottles in the cart
 */
export function ruleDiscountNgn(rule: DiscountRule, lines: readonly DiscountLine[]): number {
  const subtotal = linesSubtotalNgn(lines);
  if (subtotal <= 0) return 0;
  let off = 0;
  if (rule.kind === "percent") {
    const pct = Math.min(100, Math.max(0, rule.percentOff ?? 0));
    off = Math.floor((subtotal * pct) / 100);
  } else if (rule.kind === "amount") {
    off = Math.max(0, rule.amountOffNgn ?? 0);
  } else {
    const free = Math.max(0, rule.freeBottles ?? 0);
    const prices: number[] = [];
    for (const l of lines) for (let i = 0; i < l.quantity; i++) prices.push(l.unitPriceNgn);
    prices.sort((a, b) => a - b);
    off = prices.slice(0, free).reduce((n, p) => n + p, 0);
  }
  const most = Math.floor((subtotal * MAX_DISCOUNT_PERCENT) / 100);
  return Math.max(0, Math.min(most, Math.floor(off)));
}

/**
 * The rule's discount when the cart has enough bottles for it, else 0. Dates,
 * channel and the on/off switch are not checked: this is for re-pricing an
 * order whose rule was already granted (editing an order's items).
 */
export function discountForGrantedRule(rule: DiscountRule, lines: readonly DiscountLine[]): number {
  return cartBottles(lines) >= rule.minBottles ? ruleDiscountNgn(rule, lines) : 0;
}

/** Order for ties: higher min_bottles first, then the older rule, then id. */
function tieBreak(a: DiscountRule, b: DiscountRule): number {
  if (a.minBottles !== b.minBottles) return b.minBottles - a.minBottles;
  const ca = ms(a.createdAt);
  const cb = ms(b.createdAt);
  if (ca !== cb) return ca - cb;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * The one rule that applies: the eligible rule with the largest discount.
 * Ties: higher min_bottles, then the older rule. Null when no rule is eligible
 * or the best takes nothing off.
 */
export function bestDiscount(
  rules: readonly DiscountRule[],
  lines: readonly DiscountLine[],
  channel: DiscountChannel,
  now: Date,
): AppliedDiscount | null {
  const bottles = cartBottles(lines);
  let best: AppliedDiscount | null = null;
  for (const rule of rules) {
    if (!isRuleLive(rule, channel, now)) continue;
    if (bottles < rule.minBottles) continue;
    const off = ruleDiscountNgn(rule, lines);
    if (off <= 0) continue;
    if (!best || off > best.discountNgn || (off === best.discountNgn && tieBreak(rule, best.rule) < 0)) {
      best = { rule, discountNgn: off };
    }
  }
  return best;
}

/**
 * The next rule the customer could reach: among live rules for the channel
 * that need more bottles than the cart has, the one with the smallest
 * min_bottles (ties: the older rule). A rule that would save no more than the
 * discount the cart already has is never offered.
 */
export function nextTier(
  rules: readonly DiscountRule[],
  lines: readonly DiscountLine[],
  channel: DiscountChannel,
  now: Date,
): NextTier | null {
  const bottles = cartBottles(lines);
  // A further rule is only worth offering if it beats what the cart already
  // gets. (Measured on today's cart: more bottles never make a rule give less.)
  const current = bestDiscount(rules, lines, channel, now)?.discountNgn ?? 0;
  let next: DiscountRule | null = null;
  for (const rule of rules) {
    if (!isRuleLive(rule, channel, now)) continue;
    if (rule.minBottles <= bottles) continue;
    if (current > 0 && ruleDiscountNgn(rule, lines) <= current) continue;
    if (
      !next ||
      rule.minBottles < next.minBottles ||
      (rule.minBottles === next.minBottles && tieBreak(rule, next) < 0)
    ) {
      next = rule;
    }
  }
  return next ? { rule: next, bottlesNeeded: next.minBottles - bottles } : null;
}

/** Everything a cart summary needs in one call. */
export function priceCart(
  rules: readonly DiscountRule[],
  lines: readonly DiscountLine[],
  channel: DiscountChannel,
  now: Date,
): CartPricing {
  const applied = bestDiscount(rules, lines, channel, now);
  return {
    subtotalNgn: linesSubtotalNgn(lines),
    bottles: cartBottles(lines),
    discountNgn: applied?.discountNgn ?? 0,
    applied,
    nextTier: nextTier(rules, lines, channel, now),
  };
}

/** What the rule gives, in plain words: "5% off", "₦1,000 off", "1 free bottle". */
export function discountHeadline(rule: Pick<DiscountRule, "kind" | "percentOff" | "amountOffNgn" | "freeBottles">): string {
  if (rule.kind === "percent") return `${rule.percentOff ?? 0}% off`;
  if (rule.kind === "amount") return `${formatNaira(rule.amountOffNgn ?? 0)} off`;
  const n = rule.freeBottles ?? 0;
  return `${n} free bottle${n === 1 ? "" : "s"}`;
}

/** The upsell line: "Add 2 more bottles to get 5% off". */
export function nextTierMessage(tier: NextTier): string {
  const n = tier.bottlesNeeded;
  return `Add ${n} more bottle${n === 1 ? "" : "s"} to get ${discountHeadline(tier.rule)}`;
}

/**
 * Problems with a rule's settings, in plain words; empty when it is valid.
 * Shared by the API (which refuses an invalid rule) and the admin form.
 */
export function discountRuleProblems(r: {
  name: string;
  kind: DiscountKind;
  minBottles: number;
  percentOff: number | null;
  amountOffNgn: number | null;
  freeBottles: number | null;
  startsAt: Date | string | null;
  endsAt: Date | string | null;
}): string[] {
  const out: string[] = [];
  if (!r.name.trim()) out.push("Give the discount a name customers will see.");
  if (!Number.isInteger(r.minBottles) || r.minBottles < 1) out.push("The minimum number of bottles must be 1 or more.");
  if (r.kind === "percent") {
    if (
      r.percentOff == null ||
      !Number.isInteger(r.percentOff) ||
      r.percentOff < 1 ||
      r.percentOff > MAX_DISCOUNT_PERCENT
    ) {
      out.push(`The percentage off must be a whole number from 1 to ${MAX_DISCOUNT_PERCENT}.`);
    }
  } else if (r.kind === "amount") {
    if (r.amountOffNgn == null || !Number.isInteger(r.amountOffNgn) || r.amountOffNgn < 1) {
      out.push("The amount off must be a whole number of naira, 1 or more.");
    }
  } else if (r.freeBottles == null || !Number.isInteger(r.freeBottles) || r.freeBottles < 1) {
    out.push("The number of free bottles must be 1 or more.");
  } else if (r.freeBottles >= r.minBottles) {
    out.push("The free bottles must be fewer than the minimum number of bottles, so the customer pays for at least one.");
  }
  if (r.startsAt != null && r.endsAt != null && ms(r.endsAt) <= ms(r.startsAt)) {
    out.push("The end date must be after the start date.");
  }
  return out;
}
