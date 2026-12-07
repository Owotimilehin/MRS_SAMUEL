/**
 * Browser phone for the unified inbox: SIP.js talking to our own voice server
 * (Asterisk) over a secure WebSocket. Spec: docs/specs/suite/16-voice-asterisk.md,
 * section 7.
 *
 * This file is the store the call bar reads, plus the logic around it
 * (presence heartbeat, ringtone, token refresh, reconnects). Everything that
 * touches SIP.js lives in inbox-voice-sip.ts behind a small interface, and is
 * only loaded (dynamically) for people with calls.answer or calls.outbound.
 * The phone and any live call live at module level, NOT in a component: every
 * page renders its own <Shell>, and a call must survive moving between pages.
 *
 * Contract (apps/api, mounted at /v1/inbox/voice):
 *   GET  /status                → { data: { configured, provider } }
 *   GET  /token                 → { data: VoiceTokenData } (SIP login + TURN, valid `ttl` seconds)
 *   POST /presence {available}  → heartbeat every 30s while available
 *   POST /calls/:ref/accepted   → ref = the X-MS-Call-Id header of the incoming call;
 *                                  409 = someone else answered first
 *   POST /calls/:ref/transfer {team_id} → our leg ends, the customer rings that
 *                                  team; 409 = this call can't be transferred
 *   Outbound: INVITE sip:call@<domain> with X-MS-To and X-MS-Number-Id headers
 *
 * Hold is done in this browser only (the voice server is not told): the
 * microphone is muted and the customer's incoming audio is switched off, so
 * neither side hears the other. There is no hold music — the customer hears
 * silence — and the call keeps being recorded.
 */
import { create } from "zustand";
import type { VoiceStatusData, VoiceTokenData } from "@ms/shared";
import { api, ApiError, humanizeError } from "./api.js";
import { toast } from "./toast.js";
import { unlockSoundOnFirstGesture } from "./inbox-notify.js";
import { startRinging, stopRinging } from "./sounds/player.js";
import type { CreateSipPhone, SipCall, SipIncomingCall, SipPhone, SipPhoneEvents } from "./inbox-voice-sip.js";

const HEARTBEAT_MS = 30_000;
const AVAILABLE_KEY = "ms_inbox_available";
/** Fetch a new login this long before the current one runs out. */
const REFRESH_BEFORE_S = 5 * 60;
/** Quiet reconnect delays after the WebSocket drops; the last one repeats. */
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const NOT_SET_UP = "Phone calls aren't set up on this system yet.";
const REFUSED = "The phone server turned down this browser's login. Refresh the page to try again.";
const LEAVE_WARNING = "You are on a call. Leaving this page will hang up.";

export type VoiceStatus = "idle" | "loading" | "ready" | "unavailable" | "error";

export interface IncomingInfo {
  from: string;
  ref: string;
}

export interface ActiveInfo {
  direction: "in" | "out";
  who: string;
  /** Business number id the call is on, when known (outbound). */
  numberId?: string;
  state: "connecting" | "ringing" | "open";
  startedAt: number | null;
  muted: boolean;
  /** On hold: neither side hears the other (the customer hears silence). */
  held: boolean;
  /** Server reference for this call (the X-MS-Call-Id header), when known. */
  ref?: string;
}

interface VoiceState {
  status: VoiceStatus;
  message: string | null;
  available: boolean;
  canAnswer: boolean;
  canCall: boolean;
  incoming: IncomingInfo | null;
  active: ActiveInfo | null;
}

function readAvailable(): boolean {
  try {
    return localStorage.getItem(AVAILABLE_KEY) === "1";
  } catch {
    return false;
  }
}
function hasStoredAvailable(): boolean {
  try {
    return localStorage.getItem(AVAILABLE_KEY) !== null;
  } catch {
    return false;
  }
}
function writeAvailable(v: boolean): void {
  try {
    localStorage.setItem(AVAILABLE_KEY, v ? "1" : "0");
  } catch {
    /* private mode — fine, it just won't be remembered */
  }
}

export const useVoice = create<VoiceState>(() => ({
  status: "idle",
  message: null,
  available: readAvailable(),
  canAnswer: false,
  canCall: false,
  incoming: null,
  active: null,
}));

const set = useVoice.setState;
const get = useVoice.getState;

let phone: SipPhone | null = null;
let initPromise: Promise<void> | null = null;
/** The WebSocket to the voice server is up. */
let connected = false;
/** Where our registration stands with the voice server. */
let registration: "none" | "registered" | "refused" = "none";
/** A refused registration gets one retry with a fresh login before we give up. */
let retriedRefusal = false;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let incomingCall: SipIncomingCall | null = null;
let activeCall: SipCall | null = null;
let heartbeat: ReturnType<typeof setInterval> | null = null;
let pageHooked = false;
/** Whether the microphone was muted before Hold, so Resume puts it back. */
let mutedBeforeHold = false;

async function loadSip(): Promise<CreateSipPhone> {
  const mod = await import("./inbox-voice-sip.js");
  return mod.createSipPhone;
}

async function fetchToken(): Promise<VoiceTokenData> {
  const res = await api<{ data: VoiceTokenData }>("/inbox/voice/token", {}, { silentError: true });
  return res.data;
}

function beat(available: boolean): void {
  void api("/inbox/voice/presence", { method: "POST", body: JSON.stringify({ available }) }, { silentError: true }).catch(
    () => undefined,
  );
}

function startHeartbeat(): void {
  if (heartbeat) return;
  beat(true);
  heartbeat = setInterval(() => beat(true), HEARTBEAT_MS);
}
function stopHeartbeat(): void {
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = null;
}

/** Should this browser be registered, so calls ring it? */
function wantRegistered(): boolean {
  return get().canAnswer && get().available;
}

/**
 * The call bar's status from the connection and registration:
 * socket down → loading (quiet retries); refused → error; registered (or not
 * needed: away, or calls out only) → ready.
 */
function syncStatus(): void {
  if (!phone) return;
  if (!connected) {
    set({ status: "loading" });
  } else if (wantRegistered() && registration === "refused") {
    set({ status: "error", message: REFUSED });
  } else if (wantRegistered() && registration !== "registered") {
    set({ status: "loading" });
  } else {
    set({ status: "ready" });
  }
}

/** A plain-English reason for a failure, for a toast. */
function describe(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) {
    if (err.name === "NotAllowedError" || err.name === "PermissionDeniedError") {
      return "Allow this site to use the microphone, then try again.";
    }
    if (err.name === "NotFoundError") return "No microphone found on this computer.";
    if (err.message) return err.message;
  }
  return humanizeError(err);
}

// ── Connection, registration, token ─────────────────────────────────────────

const events: SipPhoneEvents = {
  onConnected() {
    connected = true;
    reconnectAttempt = 0;
    clearReconnect();
    if (wantRegistered()) void doRegister();
    syncStatus();
  },
  onDisconnected() {
    connected = false;
    if (registration === "registered") registration = "none";
    syncStatus();
    scheduleReconnect();
  },
  onRegistration(state) {
    if (state === "registered") {
      registration = "registered";
      retriedRefusal = false;
      if (wantRegistered()) startHeartbeat();
      if (get().message === REFUSED) set({ message: null });
    } else if (state === "unregistered") {
      registration = "none";
    } else if (!retriedRefusal) {
      // Most likely an old password (the login was renewed elsewhere): try once with a fresh one.
      retriedRefusal = true;
      void refreshToken();
      return;
    } else {
      registration = "refused";
    }
    syncStatus();
  },
  onIncoming,
};

function clearReconnect(): void {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
}

function scheduleReconnect(): void {
  if (!phone || reconnectTimer) return;
  const delay = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)]!;
  reconnectAttempt++;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectNow();
  }, delay);
}

async function connectNow(): Promise<void> {
  const p = phone;
  if (!p) return;
  clearReconnect();
  try {
    await p.connect();
  } catch {
    if (phone !== p) return;
    connected = false;
    syncStatus();
    scheduleReconnect();
  }
}

async function doRegister(): Promise<void> {
  if (!phone || !connected) return;
  try {
    await phone.register();
  } catch (err) {
    set({ message: `Couldn't switch on incoming calls: ${describe(err)}` });
  }
}

function scheduleRefresh(ttlS: number): void {
  if (refreshTimer) clearTimeout(refreshTimer);
  const inS = Math.max(30, ttlS - REFRESH_BEFORE_S);
  refreshTimer = setTimeout(() => void refreshToken(), inS * 1000);
}

/** A new login before the old one runs out; re-register with it. A live call is not touched. */
async function refreshToken(): Promise<void> {
  if (!phone) return;
  try {
    const token = await fetchToken();
    if (!phone) return;
    phone.updateCredentials(token);
    scheduleRefresh(token.ttl);
    if (wantRegistered()) await doRegister();
  } catch {
    set({ message: "Couldn't renew the phone connection. Refresh the page if calls stop." });
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => void refreshToken(), 60_000);
  }
}

/** Page leaving (sign-out, close, reload): unregister so nothing rings a dead tab. */
function shutdown(): void {
  const p = phone;
  phone = null;
  initPromise = null;
  connected = false;
  registration = "none";
  clearReconnect();
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = null;
  stopHeartbeat();
  void p?.stop().catch(() => undefined);
}

function hookPage(): void {
  if (pageHooked || typeof window === "undefined") return;
  pageHooked = true;
  window.addEventListener("pagehide", shutdown);
  // Back from the browser's page cache: start again.
  window.addEventListener("pageshow", (e) => {
    if (!e.persisted) return;
    const { canAnswer, canCall } = get();
    if (canAnswer || canCall) void initVoice({ canAnswer, canCall });
  });
  // The network came back: don't wait for the next retry.
  window.addEventListener("online", () => {
    if (phone && !connected) void connectNow();
  });
  window.addEventListener("beforeunload", (e) => {
    if (!activeCall) return;
    e.preventDefault();
    e.returnValue = LEAVE_WARNING;
  });
}

/** Load SIP.js and connect once per tab. Safe to call repeatedly. */
export function initVoice(opts: { canAnswer: boolean; canCall: boolean }): Promise<void> {
  set({ canAnswer: opts.canAnswer, canCall: opts.canCall });
  if (!opts.canAnswer && !opts.canCall) return Promise.resolve();
  if (initPromise) return initPromise;
  set({ status: "loading", message: null });
  initPromise = (async () => {
    try {
      const status = await api<{ data: VoiceStatusData }>("/inbox/voice/status", {}, { silentError: true });
      if (!status.data.configured) {
        initPromise = null;
        set({ status: "unavailable", message: NOT_SET_UP });
        return;
      }
      const token = await fetchToken();
      const createSipPhone = await loadSip();
      phone = await createSipPhone(token, events);
      scheduleRefresh(token.ttl);
      hookPage();
      // Browsers stay silent until the first click; wake sound then, so a ring can be heard.
      if (opts.canAnswer) unlockSoundOnFirstGesture();
      // A browser that never chose: start from what this person last chose elsewhere.
      if (opts.canAnswer && !hasStoredAvailable()) {
        const res = await api<{ data: { available: boolean } }>("/inbox/voice/presence", {}, { silentError: true }).catch(
          () => null,
        );
        if (res?.data.available) {
          writeAvailable(true);
          set({ available: true });
        }
      }
      syncStatus();
      await connectNow();
    } catch (err) {
      initPromise = null;
      phone = null;
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = null;
      if (err instanceof ApiError && (err.status === 503 || err.code === "service_unavailable")) {
        set({ status: "unavailable", message: NOT_SET_UP });
      } else {
        set({ status: "error", message: describe(err) });
      }
    }
  })();
  return initPromise;
}

export async function setAvailable(available: boolean): Promise<void> {
  writeAvailable(available);
  set({ available });
  if (!get().canAnswer) return;
  if (available) {
    if (!phone) await initVoice({ canAnswer: get().canAnswer, canCall: get().canCall });
    else if (connected && registration !== "registered") await doRegister();
    else if (registration === "registered") startHeartbeat();
    syncStatus();
  } else {
    stopHeartbeat();
    beat(false);
    syncStatus();
    if (phone && registration === "registered") await phone.unregister().catch(() => undefined);
  }
}

// ── Incoming ────────────────────────────────────────────────────────────────

function onIncoming(call: SipIncomingCall): void {
  if (activeCall || incomingCall || !wantRegistered()) {
    // Busy, or not taking calls: let another colleague take it.
    call.reject();
    return;
  }
  incomingCall = call;
  set({ incoming: { from: call.from, ref: call.ref } });
  startRinging();
  call.events = {
    // Cancelled by the caller, or answered in another tab or by a colleague.
    onEnded: () => {
      if (incomingCall === call) {
        stopRinging();
        incomingCall = null;
        set({ incoming: null });
      }
    },
  };
}

export async function acceptIncoming(): Promise<void> {
  const call = incomingCall;
  const info = get().incoming;
  if (!call || !info) return;
  incomingCall = null;
  stopRinging();
  set({ incoming: null });
  trackActive(call, {
    direction: "in",
    who: info.from,
    state: "connecting",
    startedAt: null,
    muted: false,
    held: false,
    ...(info.ref ? { ref: info.ref } : {}),
  });
  try {
    await call.accept();
  } catch (err) {
    endActive(call);
    call.hangUp();
    toast.error(`Couldn't answer the call: ${describe(err)}`);
    return;
  }
  if (!info.ref) return;
  try {
    await api(`/inbox/voice/calls/${encodeURIComponent(info.ref)}/accepted`, { method: "POST" }, { silentError: true });
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      // Someone else answered first — drop our leg.
      call.hangUp();
      toast.info("Answered by someone else.");
      return;
    }
    toast.info("Call connected, but we couldn't record who answered it.");
  }
}

export function declineIncoming(): void {
  const call = incomingCall;
  incomingCall = null;
  stopRinging();
  set({ incoming: null });
  call?.reject();
}

// ── Outbound ────────────────────────────────────────────────────────────────

export async function startCall(opts: { to: string; numberId: string; who: string }): Promise<void> {
  if (activeCall) {
    toast.error("You're already on a call. Hang up first.");
    return;
  }
  if (!phone) await initVoice({ canAnswer: get().canAnswer, canCall: true });
  if (!phone || !connected) {
    toast.error(get().message ?? "The phone isn't ready yet. Try again in a moment.");
    return;
  }
  try {
    const call = phone.call({ to: opts.to, numberId: opts.numberId });
    trackActive(call, {
      direction: "out",
      who: opts.who,
      numberId: opts.numberId,
      state: "connecting",
      startedAt: null,
      muted: false,
      held: false,
    });
  } catch (err) {
    toast.error(`Couldn't start the call: ${describe(err)}`);
  }
}

// ── In-call ─────────────────────────────────────────────────────────────────

function patchActive(call: SipCall, patch: Partial<ActiveInfo>): void {
  if (activeCall !== call) return;
  const cur = get().active;
  if (cur) set({ active: { ...cur, ...patch } });
}

function endActive(call: SipCall): void {
  if (activeCall !== call) return;
  activeCall = null;
  mutedBeforeHold = false;
  set({ active: null });
}

function trackActive(call: SipCall, info: ActiveInfo): void {
  activeCall = call;
  set({ active: info });
  call.events = {
    onRinging: () => {
      if (get().active?.state === "connecting") patchActive(call, { state: "ringing" });
    },
    onAnswered: () => patchActive(call, { state: "open", startedAt: Date.now() }),
    onRef: (ref) => patchActive(call, { ref }),
    onEnded: (reason) => {
      const wasOpen = activeCall === call && get().active?.state === "open";
      endActive(call);
      if (reason && !wasOpen) toast.info(reason);
    },
  };
}

export function hangUp(): void {
  activeCall?.hangUp();
}

export function toggleMute(): void {
  const call = activeCall;
  if (!call || get().active?.held) return;
  const muted = !call.isMuted();
  call.setMuted(muted);
  patchActive(call, { muted });
}

/**
 * Hold / resume, done in the browser: mute our microphone and silence the
 * customer's audio. The customer hears silence (no hold music).
 */
export function toggleHold(): void {
  const call = activeCall;
  const cur = get().active;
  if (!call || !cur || cur.state !== "open") return;
  if (!cur.held) {
    if (!call.setRemoteAudio(false)) {
      toast.error("Couldn't put the call on hold. Try again in a moment.");
      return;
    }
    mutedBeforeHold = call.isMuted();
    call.setMuted(true);
    patchActive(call, { held: true, muted: true });
  } else {
    call.setRemoteAudio(true);
    call.setMuted(mutedBeforeHold);
    patchActive(call, { held: false, muted: mutedBeforeHold });
  }
}

/**
 * Hand the customer to another team. On success the server ends our leg and
 * rings that team, so there is nothing to hang up here. Returns true if it worked.
 */
export async function transferActive(teamId: string, teamName: string): Promise<boolean> {
  const call = activeCall;
  if (!call) return false;
  const ref = get().active?.ref ?? "";
  if (!ref) {
    toast.error("This call can't be transferred.");
    return false;
  }
  try {
    await api(
      `/inbox/voice/calls/${encodeURIComponent(ref)}/transfer`,
      { method: "POST", body: JSON.stringify({ team_id: teamId }) },
      { silentError: true },
    );
    toast.success(`Transferred to ${teamName}.`);
    return true;
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      toast.error("This call can't be transferred. Stay on the line with the customer.");
    } else {
      toast.error(`Couldn't transfer the call: ${humanizeError(err)}`);
    }
    return false;
  }
}

export function sendDigits(digits: string): void {
  activeCall?.sendDigits(digits);
}
