import { sql } from "drizzle-orm";
import { pgTable, uuid, text, integer, boolean, timestamp, index } from "drizzle-orm/pg-core";
import { adminUser } from "./admin-user.js";

/**
 * A discount the owner sets up (website updates Dec 2026, track C). Exactly
 * one rule applies to an order: the eligible one that takes the most off (see
 * @ms/shared discounts.ts). `kind` is text with a CHECK in the migration
 * (percent | amount | free_bottle), not an enum. Soft-deleted via deleted_at,
 * so an order's discount_rule_id always resolves. Migration 0092.
 */
export const discountRule = pgTable(
  "discount_rule",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Shown to customers. */
    name: text("name").notNull(),
    kind: text("kind").$type<"percent" | "amount" | "free_bottle">().notNull(),
    minBottles: integer("min_bottles").notNull(),
    percentOff: integer("percent_off"),
    amountOffNgn: integer("amount_off_ngn"),
    freeBottles: integer("free_bottles"),
    appliesOnline: boolean("applies_online").notNull().default(true),
    appliesChat: boolean("applies_chat").notNull().default(true),
    // Stored now; used once the new till ships.
    appliesTill: boolean("applies_till").notNull().default(false),
    isActive: boolean("is_active").notNull().default(true),
    startsAt: timestamp("starts_at", { withTimezone: true }),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    createdByUserId: uuid("created_by_user_id").references(() => adminUser.id),
    updatedByUserId: uuid("updated_by_user_id").references(() => adminUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => ({
    idxLive: index("idx_discount_rule_live").on(t.isActive).where(sql`deleted_at IS NULL`),
  }),
);
