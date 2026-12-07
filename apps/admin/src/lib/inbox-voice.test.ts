import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceTokenData } from "@ms/shared";
import type { SipCallEvents, SipIncomingCall, SipPhone, SipPhoneEvents } from "./inbox-voice-sip.js";
import {
  callerFromIdentity,
  callRefFromHeader,
  outboundHeaders,
  peerConnectionConfiguration,
  sipDomain,
  sipHeaderValue,
} from "./inbox-voice-sip.js";
import { ApiError } from "./api.js";
import type * as VoiceModule from "./inbox-voice.js";

// ── Fakes ───────────────────────────────────────────────────────────────────

const h = vi.hoisted(() => ({
  api: vi.fn(),
  createSipPhone: vi.fn(),
  toast: { info: vi.fn(), error: vi.fn(), success: vi.fn() },
  startRinging: vi.fn(),
  stopRinging: vi.fn(),
  /** The real api module, loaded once so ApiError stays one class across vi.resetModules(). */
  apiModule: null as object | null,
}));

vi.mock("./api.js", async (importOriginal) => {
  h.apiModule ??= await importOriginal<object>();
  return { ...h.apiModule, api: h.api };
});
vi.mock("./toast.js", () => ({ toast: h.toast }));
vi.mock("./inbox-notify.js", () => ({ unlockSoundOnFirstGesture: vi.fn() }));
vi.mock("./sounds/player.js", () => ({ startRinging: h.startRinging, stopRinging: h.stopRinging }));
vi.mock("./inbox-voice-sip.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createSipPhone: h.createSipPhone,
}));

class FakeCall implements SipIncomingCall {
  events: SipCallEvents = {};
  muted = false;
  remoteOn = true;
  hasRemote = true;
  hungUp = 0;
  rejected = 0;
  digits: string[] = [];
  accept = vi.fn(async () => undefined);
  constructor(
    readonly ref = "",
    readonly from = "",
  ) {}
  hangUp(): void {
    this.hungUp++;
  }
  reject(): void {
    this.rejected++;
  }
  isMuted(): boolean {
    return this.muted;
  }
  setMuted(m: boolean): void {
    this.muted = m;
  }
  setRemoteAudio(on: boolean): boolean {
    if (!this.hasRemote) return false;
    this.remoteOn = on;
    return true;
  }
  sendDigits(d: string): void {
    this.digits.push(d);
  }
}

class FakePhone implements SipPhone {
  connected = false;
  connectCalls = 0;
  /** How many connects fail before one works. */
  failConnects = 0;
  registerCalls = 0;
  unregisterCalls = 0;
  /** What the server says to a REGISTER. */
  registerAnswer: "registered" | "refused" = "registered";
  credentials: VoiceTokenData[] = [];
  placed: { opts: { to: string; numberId: string }; call: FakeCall }[] = [];
  constructor(readonly events: SipPhoneEvents) {}
  async connect(): Promise<void> {
    this.connectCalls++;
    if (this.failConnects > 0) {
      this.failConnects--;
      throw new Error("socket refused");
    }
    this.connected = true;
    this.events.onConnected();
  }
  async stop(): Promise<void> {}
  isConnected(): boolean {
    return this.connected;
  }
  async register(): Promise<void> {
    this.registerCalls++;
    this.events.onRegistration(this.registerAnswer, this.registerAnswer === "refused" ? "403 Forbidden" : undefined);
  }
  async unregister(): Promise<void> {
    this.unregisterCalls++;
    this.events.onRegistration("unregistered");
  }
  updateCredentials(t: VoiceTokenData): void {
    this.credentials.push(t);
  }
  call(opts: { to: string; numberId: string }): FakeCall {
    const call = new FakeCall();
    this.placed.push({ opts, call });
    return call;
  }
  /** Simulate the WebSocket dropping. */
  drop(): void {
    this.connected = false;
    this.events.onDisconnected(new Error("closed"));
  }
}

function token(n: number, ttl = 3600): VoiceTokenData {
  return {
    provider: "asterisk",
    wss_url: "wss://pbx.example.com/ws",
    sip_uri: "sip:u-1@pbx.example.com",
    username: "u-1",
    password: `password-${n}`,
    ttl,
    ice_servers: [{ urls: ["turn:turn.example.com:3478"], username: "1700000000:1", credential: "abc" }],
  };
}

let phone: FakePhone;
let tokensIssued = 0;
let configured = true;
let ttl = 3600;
let tokenError: unknown = null;
let acceptedError: unknown = null;
let presenceAvailable = false;

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, String(v)),
  };
}

type Voice = typeof VoiceModule;
async function load(): Promise<Voice> {
  vi.resetModules();
  return import("./inbox-voice.js");
}

function calls(path: string, method = "GET"): unknown[][] {
  return h.api.mock.calls.filter((c) => c[0] === path && ((c[1] as RequestInit | undefined)?.method ?? "GET") === method);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("localStorage", memoryStorage());
  tokensIssued = 0;
  configured = true;
  ttl = 3600;
  tokenError = null;
  acceptedError = null;
  presenceAvailable = false;
  h.api.mockReset();
  h.api.mockImplementation(async (path: string) => {
    if (path === "/inbox/voice/status") return { data: { configured, provider: "asterisk" } };
    if (path === "/inbox/voice/token") {
      if (tokenError) throw tokenError;
      return { data: token(++tokensIssued, ttl) };
    }
    if (path === "/inbox/voice/presence") return { data: { available: presenceAvailable } };
    if (path.endsWith("/accepted") && acceptedError) throw acceptedError;
    return {};
  });
  h.createSipPhone.mockReset();
  h.createSipPhone.mockImplementation(async (_t: VoiceTokenData, events: SipPhoneEvents) => {
    phone = new FakePhone(events);
    return phone;
  });
  for (const f of [h.toast.info, h.toast.error, h.toast.success, h.startRinging, h.stopRinging]) f.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Phone up, taking calls, registered. */
async function readyToAnswer(): Promise<Voice> {
  const v = await load();
  localStorage.setItem("ms_inbox_available", "1");
  v.useVoice.setState({ available: true });
  await v.initVoice({ canAnswer: true, canCall: true });
  return v;
}

// ── Setup and status ────────────────────────────────────────────────────────

describe("initVoice", () => {
  it("reports unavailable when /status says calls are not configured, without loading SIP", async () => {
    configured = false;
    const v = await load();
    await v.initVoice({ canAnswer: true, canCall: false });
    expect(v.useVoice.getState().status).toBe("unavailable");
    expect(v.useVoice.getState().message).toMatch(/aren't set up/);
    expect(calls("/inbox/voice/token")).toHaveLength(0);
    expect(h.createSipPhone).not.toHaveBeenCalled();
  });

  it("reports unavailable when the token route answers 503", async () => {
    tokenError = new ApiError(503, "service_unavailable", "Phone calls are not configured on this server");
    const v = await load();
    await v.initVoice({ canAnswer: true, canCall: false });
    expect(v.useVoice.getState().status).toBe("unavailable");
  });

  it("does nothing for people who can neither answer nor call", async () => {
    const v = await load();
    await v.initVoice({ canAnswer: false, canCall: false });
    expect(h.api).not.toHaveBeenCalled();
    expect(v.useVoice.getState().status).toBe("idle");
  });

  it("is ready once connected when not taking calls (no registration)", async () => {
    const v = await load();
    await v.initVoice({ canAnswer: true, canCall: true });
    expect(v.useVoice.getState().status).toBe("ready");
    expect(phone.registerCalls).toBe(0);
  });

  it("registers and starts the presence heartbeat when available", async () => {
    const v = await readyToAnswer();
    expect(phone.registerCalls).toBe(1);
    expect(v.useVoice.getState().status).toBe("ready");
    expect(calls("/inbox/voice/presence", "POST")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls("/inbox/voice/presence", "POST")).toHaveLength(2);
  });

  it("starts from the server's presence when this browser never chose", async () => {
    presenceAvailable = true;
    const v = await load();
    await v.initVoice({ canAnswer: true, canCall: false });
    expect(v.useVoice.getState().available).toBe(true);
    expect(phone.registerCalls).toBe(1);
  });

  it("shows loading while registering and error when the server refuses twice", async () => {
    const v = await load();
    localStorage.setItem("ms_inbox_available", "1");
    v.useVoice.setState({ available: true });
    h.createSipPhone.mockImplementation(async (_t: VoiceTokenData, events: SipPhoneEvents) => {
      phone = new FakePhone(events);
      phone.registerAnswer = "refused";
      return phone;
    });
    await v.initVoice({ canAnswer: true, canCall: false });
    await vi.advanceTimersByTimeAsync(0);
    // First refusal: one retry with a fresh login.
    expect(calls("/inbox/voice/token")).toHaveLength(2);
    expect(phone.credentials.map((c) => c.password)).toEqual(["password-2"]);
    expect(phone.registerCalls).toBe(2);
    expect(v.useVoice.getState().status).toBe("error");
    expect(v.useVoice.getState().message).toMatch(/turned down/);
  });
});

describe("reconnects", () => {
  it("goes to loading when the socket drops and retries after 1, 2, 5, 10, then every 30 seconds", async () => {
    const v = await readyToAnswer();
    phone.failConnects = 100;
    phone.drop();
    expect(v.useVoice.getState().status).toBe("loading");
    const before = phone.connectCalls;
    const at = async (ms: number, expected: number): Promise<void> => {
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(phone.connectCalls - before).toBe(expected - 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(phone.connectCalls - before).toBe(expected);
    };
    await at(1_000, 1);
    await at(2_000, 2);
    await at(5_000, 3);
    await at(10_000, 4);
    await at(30_000, 5);
    await at(30_000, 6);
    expect(v.useVoice.getState().status).toBe("loading");
    expect(v.useVoice.getState().message).toBeNull();
  });

  it("re-registers when the socket comes back, and starts the backoff again next time", async () => {
    const v = await readyToAnswer();
    phone.failConnects = 1;
    phone.drop();
    await vi.advanceTimersByTimeAsync(1_000); // fails
    await vi.advanceTimersByTimeAsync(2_000); // works
    expect(phone.registerCalls).toBe(2);
    expect(v.useVoice.getState().status).toBe("ready");
    phone.drop();
    const before = phone.connectCalls;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(phone.connectCalls - before).toBe(1);
  });
});

describe("token refresh", () => {
  it("fetches a new login 5 minutes before ttl, re-registers, and keeps a live call", async () => {
    const v = await readyToAnswer();
    await v.startCall({ to: "+2348012345678", numberId: "num-1", who: "Ada" });
    const live = phone.placed[0]!.call;
    live.events.onAnswered?.();
    expect(calls("/inbox/voice/token")).toHaveLength(1);

    await vi.advanceTimersByTimeAsync((3600 - 300) * 1000 - 1);
    expect(calls("/inbox/voice/token")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls("/inbox/voice/token")).toHaveLength(2);
    expect(phone.credentials.map((c) => c.password)).toEqual(["password-2"]);
    expect(phone.registerCalls).toBe(2);
    expect(live.hungUp).toBe(0);
    expect(v.useVoice.getState().active?.state).toBe("open");

    // And again, one ttl later.
    await vi.advanceTimersByTimeAsync((3600 - 300) * 1000);
    expect(calls("/inbox/voice/token")).toHaveLength(3);
  });

  it("refreshes without registering for someone who only places calls", async () => {
    const v = await load();
    await v.initVoice({ canAnswer: false, canCall: true });
    await vi.advanceTimersByTimeAsync((3600 - 300) * 1000);
    expect(phone.credentials).toHaveLength(1);
    expect(phone.registerCalls).toBe(0);
  });

  it("retries a failed refresh after a minute", async () => {
    const v = await readyToAnswer();
    tokenError = new Error("offline");
    await vi.advanceTimersByTimeAsync((3600 - 300) * 1000);
    expect(v.useVoice.getState().message).toMatch(/Couldn't renew/);
    tokenError = null;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(phone.credentials).toHaveLength(1);
  });
});

describe("availability", () => {
  it("unregisters and tells the server when switched off", async () => {
    const v = await readyToAnswer();
    await v.setAvailable(false);
    expect(phone.unregisterCalls).toBe(1);
    const posts = calls("/inbox/voice/presence", "POST").map((c) => JSON.parse(String((c[1] as RequestInit).body)));
    expect(posts.at(-1)).toEqual({ available: false });
    expect(v.useVoice.getState().status).toBe("ready");
    expect(localStorage.getItem("ms_inbox_available")).toBe("0");
  });

  it("registers again when switched back on", async () => {
    const v = await readyToAnswer();
    await v.setAvailable(false);
    await v.setAvailable(true);
    expect(phone.registerCalls).toBe(2);
  });
});

// ── Incoming ────────────────────────────────────────────────────────────────

describe("incoming calls", () => {
  const REF = "6f1c2d3e-4b5a-4c6d-8e7f-0123456789ab";

  it("rings with the caller's number and ref, then answers and confirms", async () => {
    const v = await readyToAnswer();
    const call = new FakeCall(REF, "+2348012345678");
    phone.events.onIncoming(call);
    expect(v.useVoice.getState().incoming).toEqual({ from: "+2348012345678", ref: REF });
    expect(h.startRinging).toHaveBeenCalledTimes(1);

    await v.acceptIncoming();
    expect(call.accept).toHaveBeenCalledTimes(1);
    expect(h.stopRinging).toHaveBeenCalled();
    expect(calls(`/inbox/voice/calls/${REF}/accepted`, "POST")).toHaveLength(1);
    expect(v.useVoice.getState().active).toMatchObject({ direction: "in", who: "+2348012345678", ref: REF, state: "connecting" });
    call.events.onAnswered?.();
    expect(v.useVoice.getState().active?.state).toBe("open");
  });

  it("hangs up and says so when someone else answered first (409)", async () => {
    acceptedError = new ApiError(409, "conflict", "Already answered");
    const v = await readyToAnswer();
    const call = new FakeCall(REF, "+2348012345678");
    phone.events.onIncoming(call);
    await v.acceptIncoming();
    expect(call.hungUp).toBe(1);
    expect(h.toast.info).toHaveBeenCalledWith("Answered by someone else.");
    call.events.onEnded?.();
    expect(v.useVoice.getState().active).toBeNull();
  });

  it("clears the ringing card when the caller hangs up or another tab answers", async () => {
    const v = await readyToAnswer();
    const call = new FakeCall(REF, "+2348012345678");
    phone.events.onIncoming(call);
    call.events.onEnded?.();
    expect(v.useVoice.getState().incoming).toBeNull();
    expect(h.stopRinging).toHaveBeenCalled();
  });

  it("turns down a second call while busy", async () => {
    const v = await readyToAnswer();
    phone.events.onIncoming(new FakeCall(REF, "+2348012345678"));
    const second = new FakeCall("other", "+2348098765432");
    phone.events.onIncoming(second);
    expect(second.rejected).toBe(1);
    expect(v.useVoice.getState().incoming?.ref).toBe(REF);
  });

  it("declines", async () => {
    const v = await readyToAnswer();
    const call = new FakeCall(REF, "+2348012345678");
    phone.events.onIncoming(call);
    v.declineIncoming();
    expect(call.rejected).toBe(1);
    expect(v.useVoice.getState().incoming).toBeNull();
  });

  it("drops the call and explains when answering fails (microphone blocked)", async () => {
    const v = await readyToAnswer();
    const call = new FakeCall(REF, "+2348012345678");
    const denied = new Error("Permission denied");
    denied.name = "NotAllowedError";
    call.accept.mockRejectedValueOnce(denied);
    phone.events.onIncoming(call);
    await v.acceptIncoming();
    expect(v.useVoice.getState().active).toBeNull();
    expect(h.toast.error).toHaveBeenCalledWith(expect.stringMatching(/microphone/));
    expect(calls(`/inbox/voice/calls/${REF}/accepted`, "POST")).toHaveLength(0);
  });
});

// ── Outbound and in-call ────────────────────────────────────────────────────

describe("outbound and in-call controls", () => {
  async function onCall(): Promise<{ v: Voice; call: FakeCall }> {
    const v = await readyToAnswer();
    await v.startCall({ to: "+2348012345678", numberId: "num-1", who: "Ada" });
    const call = phone.placed[0]!.call;
    return { v, call };
  }

  it("places the call with the target and business number, then follows its state", async () => {
    const { v, call } = await onCall();
    expect(phone.placed[0]!.opts).toEqual({ to: "+2348012345678", numberId: "num-1" });
    expect(v.useVoice.getState().active).toMatchObject({ direction: "out", who: "Ada", numberId: "num-1", state: "connecting" });
    call.events.onRinging?.();
    expect(v.useVoice.getState().active?.state).toBe("ringing");
    call.events.onRef?.("ref-9");
    call.events.onAnswered?.();
    expect(v.useVoice.getState().active).toMatchObject({ state: "open", ref: "ref-9" });
    expect(v.useVoice.getState().active?.startedAt).toEqual(expect.any(Number));
    call.events.onEnded?.();
    expect(v.useVoice.getState().active).toBeNull();
  });

  it("says why an unanswered outbound call ended", async () => {
    const { call } = await onCall();
    call.events.onEnded?.("The line is busy.");
    expect(h.toast.info).toHaveBeenCalledWith("The line is busy.");
  });

  it("refuses a second call", async () => {
    const { v } = await onCall();
    await v.startCall({ to: "+2348011111111", numberId: "num-1", who: "Bola" });
    expect(phone.placed).toHaveLength(1);
    expect(h.toast.error).toHaveBeenCalledWith(expect.stringMatching(/already on a call/));
  });

  it("mutes and unmutes", async () => {
    const { v, call } = await onCall();
    call.events.onAnswered?.();
    v.toggleMute();
    expect(call.muted).toBe(true);
    expect(v.useVoice.getState().active?.muted).toBe(true);
    v.toggleMute();
    expect(call.muted).toBe(false);
    expect(v.useVoice.getState().active?.muted).toBe(false);
  });

  it("holds (mic off, customer silenced) and resumes to the earlier mute state", async () => {
    const { v, call } = await onCall();
    call.events.onAnswered?.();
    v.toggleMute(); // muted before hold
    v.toggleHold();
    expect(call.remoteOn).toBe(false);
    expect(call.muted).toBe(true);
    expect(v.useVoice.getState().active).toMatchObject({ held: true, muted: true });
    v.toggleMute(); // ignored while held
    expect(call.muted).toBe(true);
    v.toggleHold();
    expect(call.remoteOn).toBe(true);
    expect(call.muted).toBe(true);
    expect(v.useVoice.getState().active).toMatchObject({ held: false, muted: true });

    v.toggleMute();
    v.toggleHold();
    v.toggleHold();
    expect(call.muted).toBe(false);
  });

  it("will not hold before the call is connected, or without customer audio", async () => {
    const { v, call } = await onCall();
    v.toggleHold();
    expect(v.useVoice.getState().active?.held).toBe(false);
    call.events.onAnswered?.();
    call.hasRemote = false;
    v.toggleHold();
    expect(v.useVoice.getState().active?.held).toBe(false);
    expect(h.toast.error).toHaveBeenCalledWith(expect.stringMatching(/hold/));
  });

  it("sends digits and hangs up through the call", async () => {
    const { v, call } = await onCall();
    v.sendDigits("5");
    v.hangUp();
    expect(call.digits).toEqual(["5"]);
    expect(call.hungUp).toBe(1);
  });

  it("transfers with the call's ref", async () => {
    const { v, call } = await onCall();
    call.events.onRef?.("ref-9");
    expect(await v.transferActive("team-1", "Sales")).toBe(true);
    const t = calls("/inbox/voice/calls/ref-9/transfer", "POST");
    expect(t).toHaveLength(1);
    expect(JSON.parse(String((t[0]![1] as RequestInit).body))).toEqual({ team_id: "team-1" });
  });
});

// ── SIP parsing (pure) ──────────────────────────────────────────────────────

describe("SIP helpers", () => {
  it("reads the call ref from X-MS-Call-Id", () => {
    expect(callRefFromHeader(" 6f1c2d3e-4b5a-4c6d-8e7f-0123456789ab ")).toBe("6f1c2d3e-4b5a-4c6d-8e7f-0123456789ab");
    expect(callRefFromHeader(undefined)).toBe("");
    expect(callRefFromHeader("")).toBe("");
    expect(callRefFromHeader("bad value; with stuff")).toBe("");
  });

  it("reads the caller's number from From", () => {
    expect(callerFromIdentity("+2348012345678", "Customer")).toBe("+2348012345678");
    expect(callerFromIdentity("%2B2348012345678")).toBe("+2348012345678");
    expect(callerFromIdentity("08012345678")).toBe("08012345678");
    expect(callerFromIdentity("anonymous", "Anonymous")).toBe("Unknown caller");
    expect(callerFromIdentity("", "\"Ada\"")).toBe("Ada");
    expect(callerFromIdentity(undefined, undefined)).toBe("Unknown caller");
  });

  it("finds the SIP domain for the outbound target", () => {
    expect(sipDomain("sip:u-1@pbx.example.com")).toBe("pbx.example.com");
    expect(sipDomain("sip:u-1@PBX.example.com:5061;transport=wss")).toBe("pbx.example.com");
    expect(sipDomain("nonsense")).toBe("");
  });

  it("builds the outbound headers and strips anything that could break a header", () => {
    expect(outboundHeaders("+2348012345678", "a1b2")).toEqual(["X-MS-To: +2348012345678", "X-MS-Number-Id: a1b2"]);
    expect(sipHeaderValue("+234 801\r\nX-Evil: 1")).toBe("+234801X-Evil1");
    expect(() => outboundHeaders("\r\n", "a1b2")).toThrow();
    expect(() => outboundHeaders("+2348012345678", "")).toThrow();
  });

  it("passes the token's ICE servers to the peer connection", () => {
    expect(peerConnectionConfiguration(token(1))).toEqual({
      iceServers: [{ urls: ["turn:turn.example.com:3478"], username: "1700000000:1", credential: "abc" }],
    });
  });
});
