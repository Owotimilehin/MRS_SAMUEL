import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { computeSignature, signedHeaders, verifySignature } from "./signing.js";

describe("signing", () => {
  it("matches the shared vector (spec 5.1)", () => {
    const expected = createHmac("sha256", "test-secret").update('1700000000.{"a":1}').digest("hex");
    expect(computeSignature("test-secret", "1700000000", '{"a":1}')).toBe(expected);
    expect(verifySignature("test-secret", "1700000000", expected, '{"a":1}', 1_700_000_000_000)).toBe(true);
  });

  it("signs with the current Unix seconds and verifies its own headers", () => {
    const now = 1_800_000_123_456;
    const h = signedHeaders("s", "{}", now);
    expect(h["x-ms-timestamp"]).toBe("1800000123");
    expect(verifySignature("s", h["x-ms-timestamp"], h["x-ms-signature"], "{}", now)).toBe(true);
  });

  it("rejects a stale or future timestamp (over 300 s)", () => {
    const sig = computeSignature("s", "1700000000", "");
    expect(verifySignature("s", "1700000000", sig, "", (1_700_000_000 + 301) * 1000)).toBe(false);
    expect(verifySignature("s", "1700000000", sig, "", (1_700_000_000 - 301) * 1000)).toBe(false);
    expect(verifySignature("s", "1700000000", sig, "", (1_700_000_000 + 300) * 1000)).toBe(true);
  });

  it("rejects a tampered body, a wrong secret and malformed headers", () => {
    const now = 1_700_000_000_000;
    const sig = computeSignature("s", "1700000000", '{"a":1}');
    expect(verifySignature("s", "1700000000", sig, '{"a":2}', now)).toBe(false);
    expect(verifySignature("other", "1700000000", sig, '{"a":1}', now)).toBe(false);
    expect(verifySignature("s", undefined, sig, '{"a":1}', now)).toBe(false);
    expect(verifySignature("s", "1700000000", undefined, '{"a":1}', now)).toBe(false);
    expect(verifySignature("s", "abc", sig, '{"a":1}', now)).toBe(false);
    expect(verifySignature("s", "1700000000", sig.toUpperCase(), '{"a":1}', now)).toBe(false);
    expect(verifySignature("s", "1700000000", sig.slice(2), '{"a":1}', now)).toBe(false);
  });
});
