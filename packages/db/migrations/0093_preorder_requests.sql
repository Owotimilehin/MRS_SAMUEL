-- Pre-order requests (website updates, December 2026, track D). Additive only:
-- nine columns on sale_order and one partial index. Every new column is either
-- nullable or has a constant default, so Postgres only updates the catalogue (no
-- table rewrite) and every existing order reads as "not a request".
-- Status and notify method are text with a CHECK, not new enum types.
-- Safe to run twice (IF NOT EXISTS everywhere).
--   sale_order.is_preorder_request          true = the order began as a customer's pre-order request
--   sale_order.preorder_request_status      requested | accepted | declined (null when not a request)
--   sale_order.preorder_wanted_date         the day the customer asked for (Lagos calendar date)
--   sale_order.preorder_decided_at          when staff accepted or declined
--   sale_order.preorder_decided_by_user_id  who did
--   sale_order.preorder_decline_reason      optional reason shown to the customer on a decline
--   sale_order.preorder_accept_note         optional note shown to the customer on an accept
--   sale_order.preorder_notify_method       whatsapp | manual: how staff chose to tell the customer
--   sale_order.preorder_pay_by              an accepted request must be paid by this time
-- Undo: DROP INDEX "idx_sale_order_preorder_request";
--       ALTER TABLE "sale_order" DROP CONSTRAINT "sale_order_preorder_request_shape";
--       ALTER TABLE "sale_order" DROP COLUMN "preorder_pay_by";
--       ALTER TABLE "sale_order" DROP COLUMN "preorder_notify_method";
--       ALTER TABLE "sale_order" DROP COLUMN "preorder_accept_note";
--       ALTER TABLE "sale_order" DROP COLUMN "preorder_decline_reason";
--       ALTER TABLE "sale_order" DROP COLUMN "preorder_decided_by_user_id";
--       ALTER TABLE "sale_order" DROP COLUMN "preorder_decided_at";
--       ALTER TABLE "sale_order" DROP COLUMN "preorder_wanted_date";
--       ALTER TABLE "sale_order" DROP COLUMN "preorder_request_status";
--       ALTER TABLE "sale_order" DROP COLUMN "is_preorder_request";

ALTER TABLE "sale_order" ADD COLUMN IF NOT EXISTS "is_preorder_request" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "sale_order" ADD COLUMN IF NOT EXISTS "preorder_request_status" text CHECK ("preorder_request_status" IN ('requested', 'accepted', 'declined'));
--> statement-breakpoint
ALTER TABLE "sale_order" ADD COLUMN IF NOT EXISTS "preorder_wanted_date" date;
--> statement-breakpoint
ALTER TABLE "sale_order" ADD COLUMN IF NOT EXISTS "preorder_decided_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "sale_order" ADD COLUMN IF NOT EXISTS "preorder_decided_by_user_id" uuid REFERENCES "admin_user"("id");
--> statement-breakpoint
ALTER TABLE "sale_order" ADD COLUMN IF NOT EXISTS "preorder_decline_reason" text;
--> statement-breakpoint
ALTER TABLE "sale_order" ADD COLUMN IF NOT EXISTS "preorder_accept_note" text;
--> statement-breakpoint
ALTER TABLE "sale_order" ADD COLUMN IF NOT EXISTS "preorder_notify_method" text CHECK ("preorder_notify_method" IN ('whatsapp', 'manual'));
--> statement-breakpoint
ALTER TABLE "sale_order" ADD COLUMN IF NOT EXISTS "preorder_pay_by" timestamp with time zone;
--> statement-breakpoint
-- A request always has a request status, and only a request has one.
DO $$ BEGIN
  ALTER TABLE "sale_order" ADD CONSTRAINT "sale_order_preorder_request_shape"
    CHECK (("is_preorder_request" AND "preorder_request_status" IS NOT NULL)
        OR (NOT "is_preorder_request" AND "preorder_request_status" IS NULL));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
-- The staff list and the expiry job read requests only; keep that off the big table scan.
CREATE INDEX IF NOT EXISTS "idx_sale_order_preorder_request" ON "sale_order" ("preorder_request_status", "created_at") WHERE "is_preorder_request";
