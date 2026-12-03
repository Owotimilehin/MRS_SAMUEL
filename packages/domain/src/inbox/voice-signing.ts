/**
 * Signing for requests between the suite API and the voice bridge (suite spec
 * 16, section 5.1). Both directions use the same scheme:
 *
 *   x-ms-timestamp = Unix seconds, as a string
 *   x-ms-signature = lowercase hex of HMAC-SHA256(secret, `${timestamp}.${rawBody}`)
 *
 * rawBody is the exact body bytes ("" for a GET). A request is rejected when the
 * timestamp is more than VOICE_SIGNATURE_TOLERANCE_S from now, or the signature
 * does not match (constant-time compare). The bridge has its own copy of this in
 * apps/voice-bridge/src/signing.ts; both are tested against the same vector.
 */
import crypto from "node:crypto";
import { VOICE_SIGNATURE_HEADER, VOICE_SIGNATURE_TOLERANCE_S, VOICE_TIMESTAMP_HEADER } from "@ms/shared";

/** The lowercase hex HMAC-SHA256 of `${timestamp}.${rawBody}`. */
export function voiceSignature(secret: string, timestamp: string, rawBody: string): string {
  return crypto.createHmac("sha256", secret).update(`${timestamp}.${rawBody}`, "utf8").digest("hex");
}

/** Headers to send with a signed request. `nowS` is injectable for tests. */
export function signVoiceRequest(
  secret: string,
  rawBody: string,
  nowS: number = Math.floor(Date.now() / 1000),
): Record<string, string> {
  const timestamp = String(nowS);
  return {
    [VOICE_TIMESTAMP_HEADER]: timestamp,
    [VOICE_SIGNATURE_HEADER]: voiceSignature(secret, timestamp, rawBody),
  };
}

export type VoiceVerifyResult = { ok: true } | { ok: false; reason: "no_secret" | "missing" | "stale" | "mismatch" };

/**
 * Check a signed request. `timestamp` and `signature` are the raw header values.
 * Never throws; an unset secret always fails.
 */
export function verifyVoiceRequest(
  secret: string | null | undefined,
  timestamp: string | null | undefined,
  signature: string | null | undefined,
  rawBody: string,
  nowS: number = Math.floor(Date.now() / 1000),
): VoiceVerifyResult {
  if (!secret) return { ok: false, reason: "no_secret" };
  if (!timestamp || !signature) return { ok: false, reason: "missing" };
  if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: "stale" };
  if (Math.abs(nowS - Number(timestamp)) > VOICE_SIGNATURE_TOLERANCE_S) return { ok: false, reason: "stale" };
  const expected = Buffer.from(voiceSignature(secret, timestamp, rawBody), "utf8");
  const given = Buffer.from(signature.trim().toLowerCase(), "utf8");
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return { ok: false, reason: "mismatch" };
  }
  return { ok: true };
}

/**
 * Where a call recording lives in private storage:
 * inbox/recordings/YYYY/MM/<id>.wav (UTC month of the recording row).
 * Recordings from the Twilio era were stored as .mp3; their keys are already
 * saved on the row and are never rebuilt.
 */
export function recordingStorageKey(id: string, createdAt: Date): string {
  const yyyy = createdAt.getUTCFullYear();
  const mm = String(createdAt.getUTCMonth() + 1).padStart(2, "0");
  return `inbox/recordings/${yyyy}/${mm}/${id}.wav`;
}
