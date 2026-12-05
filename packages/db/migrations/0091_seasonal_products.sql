-- Seasonal Blends. Additive only: two boolean columns on product with constant
-- defaults, so Postgres only updates the catalogue (no table rewrite) and every
-- existing row reads as "not seasonal, in season" = sold exactly as today.
-- Safe to run twice (IF NOT EXISTS; the data update only touches rows that are
-- not yet marked seasonal, and matches nothing if the slugs do not exist).
--   product.is_seasonal  the juice belongs to the "Seasonal Blends" section
--   product.in_season    false = out of season: shown greyed, cannot be ordered
--                        (only read when is_seasonal is true)
-- Owner decision (2 Dec 2026): Tropical Mango and Guava Punch are seasonal and
-- out of season now. Nothing else is touched.
-- Undo: ALTER TABLE "product" DROP COLUMN "in_season";
--       ALTER TABLE "product" DROP COLUMN "is_seasonal";

ALTER TABLE "product" ADD COLUMN IF NOT EXISTS "is_seasonal" boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE "product" ADD COLUMN IF NOT EXISTS "in_season" boolean NOT NULL DEFAULT true;
--> statement-breakpoint
UPDATE "product" SET "is_seasonal" = true, "in_season" = false, "updated_at" = now()
WHERE "slug" IN ('tropical-mango', 'guava-punch') AND "is_seasonal" = false;
