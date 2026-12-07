-- Phone calls move from Twilio to PressOne + Asterisk (suite spec 16, section 4).
-- Additive only: no column is dropped, so the code running during the deploy
-- keeps working. Safe to run twice (IF NOT EXISTS everywhere).
--   inbox_call.provider_call_id            Asterisk's linkedid for the call (was twilio_call_sid)
--   inbox_recording.provider_recording_id  "<linkedid>:<kind>:<n>" (was twilio_recording_sid)
--   inbox_webhook_source 'asterisk'        the voice bridge's requests are logged with this source
-- The twilio_* columns become nullable; new code never writes them. Dropping them
-- is a later clean-up migration.
-- Undo: ALTER TABLE "inbox_call" DROP COLUMN "provider_call_id";
--       ALTER TABLE "inbox_recording" DROP COLUMN "provider_recording_id";
--       (and re-add the NOT NULLs, only while no Asterisk rows exist)
--       An enum value cannot be dropped; 'asterisk' stays harmlessly.

ALTER TYPE "inbox_webhook_source" ADD VALUE IF NOT EXISTS 'asterisk';
--> statement-breakpoint
ALTER TABLE "inbox_call" ADD COLUMN IF NOT EXISTS "provider_call_id" text;
--> statement-breakpoint
UPDATE "inbox_call" SET "provider_call_id" = "twilio_call_sid" WHERE "provider_call_id" IS NULL;
--> statement-breakpoint
ALTER TABLE "inbox_call" ALTER COLUMN "provider_call_id" SET NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_inbox_call_provider_call_id" ON "inbox_call" ("provider_call_id");
--> statement-breakpoint
ALTER TABLE "inbox_call" ALTER COLUMN "twilio_call_sid" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "inbox_recording" ADD COLUMN IF NOT EXISTS "provider_recording_id" text;
--> statement-breakpoint
UPDATE "inbox_recording" SET "provider_recording_id" = "twilio_recording_sid" WHERE "provider_recording_id" IS NULL;
--> statement-breakpoint
ALTER TABLE "inbox_recording" ALTER COLUMN "provider_recording_id" SET NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_inbox_recording_provider_id" ON "inbox_recording" ("provider_recording_id");
--> statement-breakpoint
ALTER TABLE "inbox_recording" ALTER COLUMN "twilio_recording_sid" DROP NOT NULL;
