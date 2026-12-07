/**
 * The HMAC signing scheme shared with the suite API (spec 16, section 5.1).
 *
 * x-ms-signature = lowercase hex of HMAC-SHA256(secret, `${timestamp}.${rawBody}`)
 * where timestamp is the Unix-seconds string sent in x-ms-timestamp and rawBody
 * is the exact body ("" for a GET). The API has its own copy of this in
 * packages/domain/src/inbox/voice-signing.ts; both are tested against the same
 * vector.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  VOICE_SIGNATURE_HEADER,
  VOICE_SIGNATURE_TOLERANCE_S,
  VOICE_TIMESTAMP_HEADER,
} from "@ms/shared";

export function computeSignature(secret: string, timestamp: string, rawBody: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
}

/** Headers to send with a signed request. */
export function signedHeaders(
  secret: string,
  rawBody: string,
  nowMs: number = Date.now(),
): Record<string, string> {
  const timestamp = String(Math.floor(nowMs / 1000));
  return {
    [VOICE_TIMESTAMP_HEADER]: timestamp,
    [VOICE_SIGNATURE_HEADER]: computeSignature(secret, timestamp, rawBody),
  };
}

/**
 * True when the signature matches and the timestamp is within the tolerance.
 * Constant-time compare; never throws.
 */
export function verifySignature(
  secret: string,
  timestamp: string | undefined,
  signature: string | undefined,
  rawBody: string,
  nowMs: number = Date.now(),
): boolean {
  if (!timestamp || !signature) return false;
  if (!/^\d{1,12}$/.test(timestamp)) return false;
  const ts = Number(timestamp);
  if (Math.abs(nowMs / 1000 - ts) > VOICE_SIGNATURE_TOLERANCE_S) return false;
  if (!/^[0-9a-f]{64}$/.test(signature)) return false;
  const expected = Buffer.from(computeSignature(secret, timestamp, rawBody), "hex");
  const given = Buffer.from(signature, "hex");
  return expected.length === given.length && timingSafeEqual(expected, given);
}
