import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { VOICE_SIGNATURE_HEADER, VOICE_TIMESTAMP_HEADER } from "@ms/shared";
import { recordingStorageKey, signVoiceRequest, verifyVoiceRequest, voiceSignature } from "./voice-signing.js";

const SECRET = "test-secret";
const NOW = 1_700_000_000;

describe("voice bridge signing", () => {
  it("matches the shared test vector (secret test-secret, timestamp 1700000000, body {\"a\":1})", () => {
    const expected = createHmac("sha256", "test-secret").update('1700000000.{"a":1}').digest("hex");
    expect(voiceSignature("test-secret", "1700000000", '{"a":1}')).toBe(expected);
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
  });

  it("signs with both headers and verifies its own signature", () => {
    const body = JSON.stringify({ call_id: "1700000000.1", from: "+2348012345678", to: "+2347127099781" });
    const headers = signVoiceRequest(SECRET, body, NOW);
    expect(headers[VOICE_TIMESTAMP_HEADER]).toBe(String(NOW));
    expect(headers[VOICE_SIGNATURE_HEADER]).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyVoiceRequest(SECRET, headers[VOICE_TIMESTAMP_HEADER], headers[VOICE_SIGNATURE_HEADER], body, NOW)).toEqual({ ok: true });
  });

  it("signs a GET as an empty body", () => {
    const h = signVoiceRequest(SECRET, "", NOW);
    expect(verifyVoiceRequest(SECRET, h[VOICE_TIMESTAMP_HEADER], h[VOICE_SIGNATURE_HEADER], "", NOW).ok).toBe(true);
  });

  it("accepts a timestamp within 300 seconds either way", () => {
    const h = signVoiceRequest(SECRET, "x", NOW);
    expect(verifyVoiceRequest(SECRET, h[VOICE_TIMESTAMP_HEADER], h[VOICE_SIGNATURE_HEADER], "x", NOW + 300).ok).toBe(true);
    expect(verifyVoiceRequest(SECRET, h[VOICE_TIMESTAMP_HEADER], h[VOICE_SIGNATURE_HEADER], "x", NOW - 300).ok).toBe(true);
  });

  it("rejects a stale or future timestamp", () => {
    const h = signVoiceRequest(SECRET, "x", NOW);
    expect(verifyVoiceRequest(SECRET, h[VOICE_TIMESTAMP_HEADER], h[VOICE_SIGNATURE_HEADER], "x", NOW + 301)).toEqual({ ok: false, reason: "stale" });
    expect(verifyVoiceRequest(SECRET, h[VOICE_TIMESTAMP_HEADER], h[VOICE_SIGNATURE_HEADER], "x", NOW - 301)).toEqual({ ok: false, reason: "stale" });
    expect(verifyVoiceRequest(SECRET, "not-a-number", h[VOICE_SIGNATURE_HEADER], "x", NOW).ok).toBe(false);
  });

  it("rejects a tampered body, a wrong secret and a tampered timestamp", () => {
    const h = signVoiceRequest(SECRET, '{"a":1}', NOW);
    expect(verifyVoiceRequest(SECRET, h[VOICE_TIMESTAMP_HEADER], h[VOICE_SIGNATURE_HEADER], '{"a":2}', NOW)).toEqual({ ok: false, reason: "mismatch" });
    expect(verifyVoiceRequest("other", h[VOICE_TIMESTAMP_HEADER], h[VOICE_SIGNATURE_HEADER], '{"a":1}', NOW).ok).toBe(false);
    expect(verifyVoiceRequest(SECRET, String(NOW + 1), h[VOICE_SIGNATURE_HEADER], '{"a":1}', NOW).ok).toBe(false);
  });

  it("rejects missing headers, a short signature and an unset secret", () => {
    const h = signVoiceRequest(SECRET, "x", NOW);
    expect(verifyVoiceRequest(SECRET, null, h[VOICE_SIGNATURE_HEADER], "x", NOW)).toEqual({ ok: false, reason: "missing" });
    expect(verifyVoiceRequest(SECRET, h[VOICE_TIMESTAMP_HEADER], undefined, "x", NOW)).toEqual({ ok: false, reason: "missing" });
    expect(verifyVoiceRequest(SECRET, h[VOICE_TIMESTAMP_HEADER], "abc", "x", NOW)).toEqual({ ok: false, reason: "mismatch" });
    expect(verifyVoiceRequest("", h[VOICE_TIMESTAMP_HEADER], h[VOICE_SIGNATURE_HEADER], "x", NOW)).toEqual({ ok: false, reason: "no_secret" });
    expect(verifyVoiceRequest(undefined, h[VOICE_TIMESTAMP_HEADER], h[VOICE_SIGNATURE_HEADER], "x", NOW).ok).toBe(false);
  });
});

describe("recordingStorageKey", () => {
  it("puts recordings under the UTC month as .wav", () => {
    expect(recordingStorageKey("abc", new Date("2026-12-31T23:30:00Z"))).toBe("inbox/recordings/2026/12/abc.wav");
    expect(recordingStorageKey("abc", new Date("2027-01-01T00:30:00+01:00"))).toBe("inbox/recordings/2026/12/abc.wav");
    expect(recordingStorageKey("r1", new Date("2027-03-05T10:00:00Z"))).toBe("inbox/recordings/2027/03/r1.wav");
  });
});
