-- Discount rules (website updates, December 2026, track C). Additive only: one
-- new table and three columns on sale_order. The new sale_order columns have a
-- constant default or are nullable, so Postgres only updates the catalogue (no
-- table rewrite) and every existing order reads as "no discount".
-- Safe to run twice (IF NOT EXISTS everywhere).
--   discount_rule                 the owner's rules; kind is text with a CHECK, not an enum
--   sale_order.discount_ngn       naira taken off the order; total = subtotal - discount + delivery
--   sale_order.discount_rule_id   the rule that applied (null = none)
--   sale_order.discount_label     the rule's name as the customer saw it
-- Undo: ALTER TABLE "sale_order" DROP COLUMN "discount_label";
--       ALTER TABLE "sale_order" DROP COLUMN "discount_rule_id";
--       ALTER TABLE "sale_order" DROP COLUMN "discount_ngn";
--       DROP TABLE "discount_rule";

CREATE TABLE IF NOT EXISTS "discount_rule" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "name" text NOT NULL,
  "kind" text NOT NULL CHECK ("kind" IN ('percent', 'amount', 'free_bottle')),
  "min_bottles" integer NOT NULL CHECK ("min_bottles" >= 1),
  "percent_off" integer CHECK ("percent_off" BETWEEN 1 AND 100),
  "amount_off_ngn" integer CHECK ("amount_off_ngn" >= 1),
  "free_bottles" integer CHECK ("free_bottles" >= 1),
  "applies_online" boolean NOT NULL DEFAULT true,
  "applies_chat" boolean NOT NULL DEFAULT true,
  "applies_till" boolean NOT NULL DEFAULT false,
  "is_active" boolean NOT NULL DEFAULT true,
  "starts_at" timestamp with time zone,
  "ends_at" timestamp with time zone,
  "created_by_user_id" uuid REFERENCES "admin_user"("id"),
  "updated_by_user_id" uuid REFERENCES "admin_user"("id"),
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "deleted_at" timestamp with time zone,
  -- The amount field that matches the kind must be set.
  CONSTRAINT "discount_rule_kind_amount" CHECK (
    ("kind" = 'percent' AND "percent_off" IS NOT NULL)
    OR ("kind" = 'amount' AND "amount_off_ngn" IS NOT NULL)
    OR ("kind" = 'free_bottle' AND "free_bottles" IS NOT NULL)
  ),
  CONSTRAINT "discount_rule_dates" CHECK ("starts_at" IS NULL OR "ends_at" IS NULL OR "ends_at" > "starts_at")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_discount_rule_live" ON "discount_rule" ("is_active") WHERE "deleted_at" IS NULL;
--> statement-breakpoint
ALTER TABLE "sale_order" ADD COLUMN IF NOT EXISTS "discount_ngn" integer DEFAULT 0 NOT NULL CHECK ("discount_ngn" >= 0);
--> statement-breakpoint
ALTER TABLE "sale_order" ADD COLUMN IF NOT EXISTS "discount_rule_id" uuid REFERENCES "discount_rule"("id");
--> statement-breakpoint
ALTER TABLE "sale_order" ADD COLUMN IF NOT EXISTS "discount_label" text;
