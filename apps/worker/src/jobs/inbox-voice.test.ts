import { describe, expect, it } from "vitest";
import { verifyVoiceRequest } from "@ms/domain";
import { VOICE_SIGNATURE_HEADER, VOICE_TIMESTAMP_HEADER } from "@ms/shared";
import { createVoiceBridgeHealthCheck, recordingContentType } from "./inbox-voice.js";

const logger = { info: () => {}, warn: () => {}, error: () => {} };
const ENV = { VOICE_BRIDGE_URL: "https://pbx.test/bridge/", VOICE_BRIDGE_SECRET: "test-secret" } as NodeJS.ProcessEnv;

type Answer = { status: number; body?: unknown } | "network";

function fakeBridge(answers: Answer[]) {
  const seen: { url: string; headers: Headers }[] = [];
  const fetchFn = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    seen.push({ url: String(input), headers: new Headers(init?.headers) });
    const a = answers.shift() ?? { status: 200, body: { ok: true } };
    if (a === "network") throw new Error("connect ECONNREFUSED");
    return new Response(a.body === undefined ? null : JSON.stringify(a.body), { status: a.status });
  }) as typeof fetch;
  return { fetchFn, seen };
}

function setup(answers: Answer[], opts: { env?: NodeJS.ProcessEnv; failNotify?: number } = {}) {
  const sent: string[] = [];
  let failNotify = opts.failNotify ?? 0;
  const { fetchFn, seen } = fakeBridge(answers);
  const check = createVoiceBridgeHealthCheck(logger, {
    env: opts.env ?? ENV,
    fetchFn,
    notify: async (text) => {
      if (failNotify > 0) {
        failNotify--;
        throw new Error("telegram down");
      }
      sent.push(text);
    },
  });
  return { check, sent, seen };
}

describe("voice bridge health check", () => {
  it("is a no-op when the bridge is not configured", async () => {
    const { check, sent, seen } = setup([], { env: {} as NodeJS.ProcessEnv });
    expect(await check()).toBe("not_configured");
    expect(seen).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("calls GET <url>/health, signed with an empty body", async () => {
    const { check, seen } = setup([{ status: 200, body: { ok: true, asterisk: true, trunk: true, calls: 0 } }]);
    expect(await check()).toBe("healthy");
    expect(seen[0]!.url).toBe("https://pbx.test/bridge/health");
    const h = seen[0]!.headers;
    expect(verifyVoiceRequest("test-secret", h.get(VOICE_TIMESTAMP_HEADER), h.get(VOICE_SIGNATURE_HEADER), "").ok).toBe(true);
  });

  it("alerts once after two failures in a row, and once when it recovers", async () => {
    const { check, sent } = setup([
      "network",
      { status: 502 },
      { status: 200, body: { ok: false, asterisk: false, trunk: true } },
      "network",
      { status: 200, body: { ok: true } },
      { status: 200, body: { ok: true } },
    ]);
    expect(await check()).toBe("unhealthy");
    expect(sent).toHaveLength(0);
    expect(await check()).toBe("alerted_down");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/not answering/);
    expect(await check()).toBe("unhealthy");
    expect(await check()).toBe("unhealthy");
    expect(sent).toHaveLength(1); // no spam while it stays down
    expect(await check()).toBe("alerted_up");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatch(/answering again/);
    expect(await check()).toBe("healthy");
    expect(sent).toHaveLength(2);
  });

  it("a single failure between successes sends nothing", async () => {
    const { check, sent } = setup([{ status: 200, body: { ok: true } }, "network", { status: 200, body: { ok: true } }, "network"]);
    for (let i = 0; i < 4; i++) await check();
    expect(sent).toHaveLength(0);
  });

  it("an unreadable answer counts as a failure", async () => {
    const { check, sent } = setup([{ status: 200, body: "nope" }, { status: 200, body: { status: "fine" } }]);
    await check();
    expect(await check()).toBe("alerted_down");
    expect(sent[0]).toMatch(/unreadable answer/);
  });

  it("tries the alert again on the next check when it could not be sent", async () => {
    const { check, sent } = setup(["network", "network", "network"], { failNotify: 1 });
    await check();
    expect(await check()).toBe("unhealthy"); // alert failed to send
    expect(sent).toHaveLength(0);
    expect(await check()).toBe("alerted_down");
    expect(sent).toHaveLength(1);
  });

  it("keeps Telegram Markdown characters out of the alert", async () => {
    const { check, sent } = setup([{ status: 200, body: { ok: false } }, "network"]);
    await check();
    await check();
    expect(sent[0]).not.toMatch(/[_*`[\]]/);
  });
});

describe("recordingContentType", () => {
  it("reads WAV from new keys and MP3 from Twilio-era keys", () => {
    expect(recordingContentType("inbox/recordings/2026/12/a.wav")).toBe("audio/wav");
    expect(recordingContentType("inbox/recordings/2026/11/a.mp3")).toBe("audio/mpeg");
    expect(recordingContentType(null)).toBe("audio/mpeg");
  });
});
