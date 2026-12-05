/**
 * Discount rules on the server (website updates Dec 2026, track C). The pure
 * pricing lives in @ms/shared (discounts.ts); this file reads the rules and
 * turns a priced cart into the three sale_order columns.
 */
import { and, eq, isNull } from "drizzle-orm";
import { discountRule, type DbClient } from "@ms/db";
import { bestDiscount, type DiscountChannel, type DiscountLine, type DiscountRule } from "@ms/shared";

type Tx = Parameters<Parameters<DbClient["transaction"]>[0]>[0];
type Reader = DbClient | Tx;
export type DiscountRuleRow = typeof discountRule.$inferSelect;

export function toPricingRule(r: DiscountRuleRow): DiscountRule {
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    minBottles: r.minBottles,
    percentOff: r.percentOff,
    amountOffNgn: r.amountOffNgn,
    freeBottles: r.freeBottles,
    appliesOnline: r.appliesOnline,
    appliesChat: r.appliesChat,
    appliesTill: r.appliesTill,
    isActive: r.isActive,
    startsAt: r.startsAt,
    endsAt: r.endsAt,
    createdAt: r.createdAt,
  };
}

/** Switched-on, not-deleted rules. Dates and channel are checked by the pricing. */
export async function activeDiscountRules(db: Reader): Promise<DiscountRule[]> {
  const rows = await db
    .select()
    .from(discountRule)
    .where(and(eq(discountRule.isActive, true), isNull(discountRule.deletedAt)));
  return rows.map(toPricingRule);
}

export interface OrderDiscount {
  discountNgn: number;
  ruleId: string | null;
  label: string | null;
}

export const NO_DISCOUNT: OrderDiscount = { discountNgn: 0, ruleId: null, label: null };

/** The discount for an order's lines on a channel, right now. */
export async function orderDiscount(
  db: Reader,
  lines: readonly DiscountLine[],
  channel: DiscountChannel,
  now: Date = new Date(),
): Promise<OrderDiscount> {
  const best = bestDiscount(await activeDiscountRules(db), lines, channel, now);
  if (!best) return NO_DISCOUNT;
  return { discountNgn: best.discountNgn, ruleId: best.rule.id, label: best.rule.name };
}
