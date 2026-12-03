import { describe, expect, it } from "vitest";
import {
  BridgeCredentialsBody,
  BridgeCredentialsResponse,
  BridgeHealthResponse,
  BridgeRedirectBody,
  CallPlan,
  NIGERIAN_E164_RE,
  VOICE_PROMPTS,
  VOICE_PROMPT_TEXT,
  VoiceEndedBody,
  VoiceIncomingBody,
  VoiceMenuBody,
  VoiceOutboundBody,
  VoiceRecordingStoredBody,
  VoiceRecordingUploadUrlBody,
  VoiceRecordingUploadUrlResponse,
  VoiceRingResultBody,
  userIdFromVoiceEndpoint,
  voiceEndpointFor,
  voicePromptFile,
} from "./voice.js";

const CALL = "11111111-2222-4333-8444-555555555555";
const USER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

describe("voice contract: call plans", () => {
  it("accepts every step type", () => {
    const plan = {
      msCallId: CALL,
      maxConcurrent: 5,
      steps: [
        { do: "play", audio: { prompt: "recording_notice" } },
        { do: "gather", audio: { prompt: "menu_default", url: "https://r2.example/g.mp3", cacheKey: "inbox/greetings/g.mp3" }, timeoutS: 5, attempt: 1 },
        { do: "ring", userIds: [USER], timeoutS: 25, record: true },
        { do: "dial", toE164: "+2348012345678", callerE164: "+2347127099781", timeoutS: 30, record: true, notice: { prompt: "recording_notice" } },
        { do: "voicemail", audio: { prompt: "voicemail" }, maxS: 120 },
        { do: "hangup" },
      ],
    };
    expect(CallPlan.parse(plan)).toEqual(plan);
    expect(CallPlan.parse({ msCallId: null, steps: [] })).toEqual({ msCallId: null, steps: [] });
  });

  it("rejects an unknown step, an unknown prompt, a bad url and too many ring targets", () => {
    expect(CallPlan.safeParse({ msCallId: CALL, steps: [{ do: "say", text: "hi" }] }).success).toBe(false);
    expect(CallPlan.safeParse({ msCallId: CALL, steps: [{ do: "play", audio: { prompt: "hello" } }] }).success).toBe(false);
    expect(CallPlan.safeParse({ msCallId: CALL, steps: [{ do: "play", audio: { prompt: "trouble", url: "not a url" } }] }).success).toBe(false);
    expect(
      CallPlan.safeParse({ msCallId: CALL, steps: [{ do: "ring", userIds: Array(11).fill(USER), timeoutS: 25, record: true }] }).success,
    ).toBe(false);
    expect(CallPlan.safeParse({ msCallId: "not-a-uuid", steps: [] }).success).toBe(false);
    expect(
      CallPlan.safeParse({ msCallId: CALL, steps: [{ do: "dial", toE164: "08012345678", callerE164: "+2347127099781", timeoutS: 30, record: true }] })
        .success,
    ).toBe(false);
  });

  it("has a text and a sound file for every prompt", () => {
    expect(VOICE_PROMPTS).toContain("recording_notice");
    expect(VOICE_PROMPTS).toHaveLength(Object.keys(VOICE_PROMPT_TEXT).length);
    expect(voicePromptFile("recording_notice")).toBe("ms-recording-notice");
    expect(voicePromptFile("trouble")).toBe("ms-trouble");
  });
});

describe("voice contract: request bodies", () => {
  it("accepts the documented bridge → API bodies", () => {
    expect(VoiceIncomingBody.parse({ call_id: "1700000000.12", from: "+2348012345678", to: "+2347127099781" }).call_id).toBe("1700000000.12");
    expect(VoiceIncomingBody.parse({ call_id: "x", from: "", to: "+2347127099781", caller_name: null, fallback: true }).fallback).toBe(true);
    expect(VoiceMenuBody.parse({ ms_call_id: CALL, digits: "1", attempt: 1 }).digits).toBe("1");
    expect(VoiceMenuBody.parse({ ms_call_id: CALL, attempt: 2 }).digits).toBeUndefined();
    expect(VoiceRingResultBody.parse({ ms_call_id: CALL, result: "answered", answered_by_user_id: USER, answered_at: "2026-12-03T10:00:00Z" }).result).toBe("answered");
    expect(VoiceRingResultBody.parse({ ms_call_id: CALL, result: "no_answer" }).result).toBe("no_answer");
    expect(VoiceOutboundBody.parse({ call_id: "1700000000.13", user_id: USER, to: "+2348012345678", number_id: CALL }).to).toBe("+2348012345678");
    expect(
      VoiceRecordingUploadUrlBody.parse({
        ms_call_id: CALL,
        recording_id: "1700000000.12:call:1",
        kind: "call",
        duration_s: 61,
        channels: 2,
        content_type: "audio/wav",
      }).channels,
    ).toBe(2);
    expect(VoiceRecordingStoredBody.parse({ recording_id: "1700000000.12:voicemail:1" }).recording_id).toContain("voicemail");
    expect(VoiceEndedBody.parse({ call_id: "1700000000.12", duration_s: 0, cause: "Normal Clearing" }).duration_s).toBe(0);
  });

  it("rejects bad bridge → API bodies", () => {
    expect(VoiceIncomingBody.safeParse({ from: "+234", to: "+234" }).success).toBe(false);
    expect(VoiceIncomingBody.safeParse({ call_id: "", from: "", to: "" }).success).toBe(false);
    expect(VoiceMenuBody.safeParse({ ms_call_id: CALL, attempt: 0 }).success).toBe(false);
    expect(VoiceMenuBody.safeParse({ ms_call_id: "nope", attempt: 1 }).success).toBe(false);
    expect(VoiceRingResultBody.safeParse({ ms_call_id: CALL, result: "busy" }).success).toBe(false);
    expect(VoiceRingResultBody.safeParse({ ms_call_id: CALL, result: "answered", answered_at: "yesterday" }).success).toBe(false);
    expect(VoiceOutboundBody.safeParse({ call_id: "x", user_id: "u-1", to: "+234", number_id: "n" }).success).toBe(false);
    expect(VoiceOutboundBody.safeParse({ call_id: "x", user_id: USER, to: "", number_id: "n" }).success).toBe(false);
    const upload = { ms_call_id: CALL, recording_id: "r", kind: "call", duration_s: 1, channels: 2, content_type: "audio/wav" };
    expect(VoiceRecordingUploadUrlBody.safeParse({ ...upload, channels: 3 }).success).toBe(false);
    expect(VoiceRecordingUploadUrlBody.safeParse({ ...upload, kind: "greeting" }).success).toBe(false);
    expect(VoiceRecordingUploadUrlBody.safeParse({ ...upload, content_type: "audio/mpeg" }).success).toBe(false);
    expect(VoiceRecordingUploadUrlBody.safeParse({ ...upload, duration_s: -1 }).success).toBe(false);
    expect(VoiceRecordingStoredBody.safeParse({}).success).toBe(false);
    expect(VoiceEndedBody.safeParse({ call_id: "x", duration_s: 1.5 }).success).toBe(false);
  });

  it("accepts and rejects API → bridge bodies", () => {
    expect(BridgeCredentialsBody.parse({ user_id: USER, can_answer: true }).can_answer).toBe(true);
    expect(BridgeCredentialsBody.safeParse({ user_id: USER }).success).toBe(false);
    expect(
      BridgeCredentialsResponse.parse({ username: `u-${USER}`, password: "p".repeat(32), expires_at: "2026-12-03T11:00:00Z" }).username,
    ).toBe(`u-${USER}`);
    expect(BridgeCredentialsResponse.safeParse({ username: "u", password: "short", expires_at: "2026-12-03T11:00:00Z" }).success).toBe(false);
    expect(BridgeRedirectBody.parse({ plan: { msCallId: CALL, steps: [{ do: "hangup" }] } }).plan.steps).toHaveLength(1);
    expect(BridgeHealthResponse.parse({ ok: true }).ok).toBe(true);
    expect(BridgeHealthResponse.parse({ ok: false, asterisk: false, trunk: true, calls: 0 }).asterisk).toBe(false);
    expect(VoiceRecordingUploadUrlResponse.safeParse({ upload_url: "nope", storage_key: "k" }).success).toBe(false);
  });
});

describe("voice contract: helpers", () => {
  it("maps users to SIP endpoints and back", () => {
    expect(voiceEndpointFor(USER)).toBe(`u-${USER}`);
    expect(userIdFromVoiceEndpoint(`u-${USER.toUpperCase()}`)).toBe(USER);
    expect(userIdFromVoiceEndpoint("signals")).toBeNull();
    expect(userIdFromVoiceEndpoint(null)).toBeNull();
  });

  it("allows only Nigerian numbers outbound", () => {
    expect(NIGERIAN_E164_RE.test("+2348012345678")).toBe(true);
    expect(NIGERIAN_E164_RE.test("+447700900123")).toBe(false);
    expect(NIGERIAN_E164_RE.test("+23480123456789")).toBe(false);
  });
});
