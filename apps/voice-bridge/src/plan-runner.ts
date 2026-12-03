/**
 * Runs call plans from the suite API against Asterisk (spec 16, section 6).
 *
 * One `Call` per live call. The runner receives every ARI event, routes it to
 * the call that owns the channel, and drives each call with plain async code:
 * ask the API for a plan, run its steps, report back, run the next plan.
 *
 * Stasis arguments the dialplan and the bridge use:
 *   inbound,<called>   a call from the trunk (from-signals); the called number is
 *                      also in the channel variable MS_CALLED
 *   outbound           a staff browser dialled "call" (from-staff)
 *   leg,<key>,<user>   a staff browser we rang has answered
 *   dialed,<key>       the customer leg of an outbound call (created, not yet answered)
 *   snoop,<key>        a recording tap on one leg
 */
import { randomUUID } from "node:crypto";
import {
  NIGERIAN_E164_RE,
  VOICE_OUTBOUND_EXTENSION,
  VOICE_SIP_HEADER_CALL_ID,
  VOICE_SIP_HEADER_NUMBER_ID,
  VOICE_SIP_HEADER_TO,
  userIdFromVoiceEndpoint,
  voiceEndpointFor,
  type CallPlan,
  type CallStep,
  type VoiceAudio,
  type VoiceRingResultBody,
} from "@ms/shared";
import type { Logger } from "pino";
import type { VoiceApi } from "./api-client.js";
import { eventChannelId, type Ari, type AriChannel, type AriEvent } from "./ari.js";
import type { AudioResolver } from "./audio.js";
import { Call, isEndEvent, type CallEvent } from "./call.js";
import { removeQuietly, safeName } from "./files.js";
import { last4 } from "./log.js";
import type { EventQueue } from "./queue.js";
import type { Recordings } from "./recording.js";

type GatherStep = Extract<CallStep, { do: "gather" }>;
type RingStep = Extract<CallStep, { do: "ring" }>;
type DialStep = Extract<CallStep, { do: "dial" }>;
type VoicemailStep = Extract<CallStep, { do: "voicemail" }>;

/** API unreachable on an inbound call: apologise and take a message. */
export const EMERGENCY_INBOUND: CallStep[] = [
  { do: "play", audio: { prompt: "trouble" } },
  { do: "voicemail", audio: { prompt: "leave_message" }, maxS: 120 },
];
/** API unreachable (or a bad dial target) on an outbound call. */
export const EMERGENCY_OUTBOUND: CallStep[] = [{ do: "play", audio: { prompt: "trouble" } }, { do: "hangup" }];
/** Too many calls to one number at once. */
export const OVER_LIMIT_STEPS: CallStep[] = [{ do: "voicemail", audio: { prompt: "voicemail" }, maxS: 120 }];

const NO_ANSWER_CAUSES = new Set([18, 19]); // no user responding, no answer
const MAX_PLAYBACK_MS = 30 * 60_000;

type ConnectResult =
  | { result: "answered"; userId: string | null; at: string }
  | { result: "no_answer" | "failed" }
  | "gone";

export interface PlanRunnerOptions {
  ari: Ari;
  api: VoiceApi;
  audio: Pick<AudioResolver, "resolve" | "beep">;
  recordings: Recordings;
  queue: Pick<EventQueue, "enqueue">;
  credentials: { isRingable(userId: string): boolean };
  logger: Logger;
  trunkEndpoint: string;
  toneZone: string;
  /** Test hook: how long a plan "second" lasts. */
  msPerSecond?: number;
  /** How long to wait for Asterisk to close a recording file. */
  recordingWaitMs?: number;
  now?: () => number;
}

interface RecordingWait {
  promise: Promise<void>;
  resolve: () => void;
}

/** "PJSIP/u-<uuid>-0000001a" → "u-<uuid>" */
export function endpointFromChannelName(name: string): string | null {
  const m = /^PJSIP\/(.+)-[0-9a-f]{8}$/i.exec(name);
  return m ? m[1]! : null;
}

export class PlanRunner {
  private calls = new Map<string, Call>();
  private byChannel = new Map<string, Call>();
  private recordingWaits = new Map<string, RecordingWait>();
  private draining = false;
  private readonly sec: number;
  private readonly recWaitMs: number;
  private readonly now: () => number;
  private readonly log: Logger;

  constructor(private readonly o: PlanRunnerOptions) {
    this.sec = o.msPerSecond ?? 1000;
    this.recWaitMs = o.recordingWaitMs ?? 5000;
    this.now = o.now ?? Date.now;
    this.log = o.logger;
  }

  // ── Public surface ─────────────────────────────────────────────────────────

  liveCount(): number {
    return this.calls.size;
  }

  /** Staff on a live call or being rung (their login must not be swept). */
  liveUserIds(): Set<string> {
    const ids = new Set<string>();
    for (const c of this.calls.values()) {
      if (c.userId) ids.add(c.userId);
      if (c.peerUserId) ids.add(c.peerUserId);
      for (const u of c.ringLegs?.values() ?? []) ids.add(u);
    }
    return ids;
  }

  /** SIGTERM: new calls go to the dialplan fallback; live calls carry on. */
  stopAccepting(): void {
    this.draining = true;
  }

  /** Resolves true when no call is live, false if the time ran out. */
  async whenIdle(timeoutMs: number, pollMs = 1000): Promise<boolean> {
    const until = Date.now() + timeoutMs;
    while (this.calls.size > 0) {
      if (Date.now() >= until) return false;
      await new Promise((r) => setTimeout(r, pollMs));
    }
    return true;
  }

  /**
   * POST /calls/:id/redirect: take the staff leg off a connected inbound call
   * and run a new plan for the caller (a transfer).
   */
  redirect(key: string, plan: CallPlan): "ok" | "not_found" | "conflict" {
    const call = this.calls.get(key);
    if (!call || call.finished || call.gone) return "not_found";
    if (call.direction !== "inbound" || call.phase !== "bridged" || call.pendingRedirect) return "conflict";
    call.pendingRedirect = plan;
    call.deliver({ type: "_Redirect" });
    return "ok";
  }

  /** Every ARI event comes through here. */
  handleEvent(e: AriEvent): void {
    if (e.type === "RecordingFinished" || e.type === "RecordingFailed") {
      this.recordingWaits.get(e.recording.name)?.resolve();
    }
    if (e.type === "StasisStart") {
      this.onStasisStart(e.args, e.channel);
      return;
    }
    const channelId = eventChannelId(e);
    if (!channelId) return;
    const call = this.byChannel.get(channelId);
    if (!call) return;
    call.deliver(e);
    if (channelId === call.primary && isEndEvent(e)) {
      // ChannelHangupRequest usually comes first; the cause text arrives with ChannelDestroyed.
      if (e.type === "ChannelDestroyed" && !call.goneCause) call.goneCause = e.cause_txt;
      call.markGone(call.goneCause);
    }
  }

  // ── Starting calls ─────────────────────────────────────────────────────────

  private onStasisStart(args: string[], channel: AriChannel): void {
    const [kind] = args;
    if (kind === "inbound") {
      void this.startInbound(channel, args[1]);
      return;
    }
    if (kind === "outbound") {
      void this.startOutbound(channel);
      return;
    }
    const call = this.byChannel.get(channel.id);
    if (kind === "leg") {
      // Only a leg that is still ringing may win; anything late is hung up.
      if (call?.ringLegs?.has(channel.id)) call.deliver({ type: "StasisStart", args, channel });
      else void this.o.ari.hangup(channel.id, "answered_elsewhere").catch(() => undefined);
      return;
    }
    if (kind === "dialed" || kind === "snoop") {
      if (call) call.deliver({ type: "StasisStart", args, channel });
      return;
    }
    this.log.warn({ args }, "unexpected Stasis start; hanging up");
    void this.o.ari.hangup(channel.id).catch(() => undefined);
  }

  private register(call: Call): void {
    this.calls.set(call.key, call);
    this.byChannel.set(call.primary, call);
  }

  private index(call: Call, channelId: string): void {
    call.extraChannels.add(channelId);
    this.byChannel.set(channelId, call);
  }

  private countInbound(to: string): number {
    let n = 0;
    for (const c of this.calls.values()) if (c.direction === "inbound" && c.to === to && !c.finished) n++;
    return n;
  }

  async startInbound(channel: AriChannel, calledArg?: string): Promise<void> {
    if (this.draining) {
      // Shutting down: let Asterisk's own fallback take a message.
      await this.o.ari
        .continueInDialplan(channel.id, "fallback-voicemail", "s", 1)
        .catch(() => this.o.ari.hangup(channel.id).catch(() => undefined));
      return;
    }
    const call = new Call({
      key: channel.id,
      direction: "inbound",
      primary: channel.id,
      from: channel.caller?.number ?? "",
      // Stasis(msvoice,inbound,<called>) passes it; the extension is the fallback.
      to: calledArg || channel.dialplan?.exten || "",
      callerName: channel.caller?.name ?? "",
      now: this.now(),
    });
    this.register(call);
    this.log.info({ call: call.key, from: last4(call.from), to: last4(call.to) }, "inbound call");

    let plan: CallPlan;
    try {
      plan = await this.o.api.incoming({
        call_id: call.key,
        from: call.from,
        to: call.to,
        caller_name: call.callerName || null,
      });
    } catch {
      this.log.error({ call: call.key }, "incoming plan unavailable; emergency plan");
      plan = { msCallId: null, steps: EMERGENCY_INBOUND };
    }
    if (plan.maxConcurrent && this.countInbound(call.to) > plan.maxConcurrent) {
      this.log.warn({ call: call.key, limit: plan.maxConcurrent }, "too many calls to this number; voicemail");
      plan = { ...plan, steps: OVER_LIMIT_STEPS };
    }
    await this.drive(call, plan);
  }

  async startOutbound(channel: AriChannel): Promise<void> {
    const call = new Call({ key: channel.id, direction: "outbound", primary: channel.id, now: this.now() });
    this.register(call);
    const userId = userIdFromVoiceEndpoint(endpointFromChannelName(channel.name));
    call.userId = userId;
    if (this.draining) {
      await this.drive(call, { msCallId: null, steps: EMERGENCY_OUTBOUND });
      return;
    }
    if (!userId || (channel.dialplan && channel.dialplan.exten !== VOICE_OUTBOUND_EXTENSION)) {
      this.log.warn({ call: call.key }, "outbound call from an unknown login; refused");
      await this.drive(call, { msCallId: null, steps: [{ do: "play", audio: { prompt: "call_not_allowed" } }, { do: "hangup" }] });
      return;
    }
    const [to, numberId] = await Promise.all([
      this.o.ari.getChannelVar(channel.id, `PJSIP_HEADER(read,${VOICE_SIP_HEADER_TO})`).catch(() => null),
      this.o.ari.getChannelVar(channel.id, `PJSIP_HEADER(read,${VOICE_SIP_HEADER_NUMBER_ID})`).catch(() => null),
    ]);
    this.log.info({ call: call.key, user: userId, to: last4(to) }, "outbound call");
    let plan: CallPlan;
    if (!to) {
      plan = { msCallId: null, steps: [{ do: "play", audio: { prompt: "call_not_allowed" } }, { do: "hangup" }] };
    } else {
      try {
        plan = await this.o.api.outbound({ call_id: call.key, user_id: userId, to, number_id: numberId ?? "" });
      } catch {
        this.log.error({ call: call.key }, "outbound plan unavailable; emergency plan");
        plan = { msCallId: null, steps: EMERGENCY_OUTBOUND };
      }
    }
    await this.drive(call, plan);
  }

  private async drive(call: Call, plan: CallPlan): Promise<void> {
    try {
      await this.runPlan(call, plan);
    } catch (err) {
      this.log.error({ call: call.key, error: (err as Error).message }, "plan runner failed");
    } finally {
      await this.finish(call);
    }
  }

  // ── Plans ──────────────────────────────────────────────────────────────────

  private emergency(call: Call): CallPlan {
    return {
      msCallId: call.msCallId,
      steps: call.direction === "inbound" ? EMERGENCY_INBOUND : EMERGENCY_OUTBOUND,
    };
  }

  private async nextPlan(call: Call, request: () => Promise<CallPlan>): Promise<CallPlan> {
    if (!call.msCallId) return this.emergency(call);
    try {
      return await request();
    } catch {
      this.log.error({ call: call.key }, "plan request failed; emergency plan");
      return this.emergency(call);
    }
  }

  private async runPlan(call: Call, plan: CallPlan): Promise<void> {
    if (plan.msCallId && !call.msCallId) call.msCallId = plan.msCallId;
    for (const step of plan.steps) {
      if (call.gone) return;
      switch (step.do) {
        case "play":
          await this.answerPrimary(call);
          await this.playAudio(call, call.primary, step.audio);
          break;
        case "gather": {
          const digit = await this.gather(call, step);
          if (digit === "gone" || call.gone) return;
          const msCallId = call.msCallId;
          const next = await this.nextPlan(call, () =>
            this.o.api.menu({ ms_call_id: msCallId!, digits: digit, attempt: step.attempt }),
          );
          return this.runPlan(call, next);
        }
        case "ring":
          return this.afterConnect(call, await this.ring(call, step));
        case "dial":
          if (!NIGERIAN_E164_RE.test(step.toE164)) {
            this.log.warn({ call: call.key, to: last4(step.toE164) }, "dial target is not a Nigerian number; refused");
            return this.runPlan(call, { msCallId: call.msCallId, steps: EMERGENCY_OUTBOUND });
          }
          return this.afterConnect(call, await this.dial(call, step));
        case "voicemail":
          await this.voicemail(call, step);
          return;
        case "hangup":
          return;
      }
    }
    // A plan that ends without a final step: stay connected if we are.
    if (call.peer && !call.gone) return this.stayBridged(call);
  }

  /** Report a ring/dial result and run what comes next. */
  private async afterConnect(call: Call, r: ConnectResult): Promise<void> {
    if (r === "gone" || call.gone) return;
    if (!call.msCallId) {
      if (r.result === "answered") return this.stayBridged(call);
      return this.runPlan(call, this.emergency(call));
    }
    const body: VoiceRingResultBody = {
      ms_call_id: call.msCallId,
      result: r.result,
      answered_by_user_id: r.result === "answered" && call.direction === "inbound" ? r.userId : null,
      answered_at: r.result === "answered" ? r.at : null,
    };
    if (r.result === "answered") {
      let next: CallPlan;
      try {
        next = await this.o.api.ringResult(body);
      } catch {
        // Never drop a connected call into the emergency plan: stay connected
        // and let the queue tell the API who answered.
        this.log.error({ call: call.key }, "ring-result failed after answer; staying connected, queued");
        await this.o.queue.enqueue({ type: "ring-result", body });
        next = { msCallId: call.msCallId, steps: [] };
      }
      if (next.steps.length === 0) return this.stayBridged(call);
      return this.runPlan(call, next);
    }
    const next = await this.nextPlan(call, () => this.o.api.ringResult(body));
    return this.runPlan(call, next);
  }

  /** Connected: wait until either side hangs up, or a transfer arrives. */
  private async stayBridged(call: Call): Promise<void> {
    call.phase = "bridged";
    for (;;) {
      if (call.gone) return;
      if (call.pendingRedirect) {
        const plan = call.pendingRedirect;
        call.pendingRedirect = null;
        call.phase = "running";
        this.log.info({ call: call.key }, "transfer: running the new plan");
        await this.releasePeer(call);
        return this.runPlan(call, plan);
      }
      if (!call.peer || call.isEnded(call.peer)) return; // the other side hung up: finish() ends ours
      const peer = call.peer;
      await call.waitFor((e: CallEvent) =>
        e.type === "_Redirect" || (isEndEvent(e) && e.channel.id === peer) ? true : undefined,
      );
    }
  }

  // ── Steps ──────────────────────────────────────────────────────────────────

  private async answerPrimary(call: Call): Promise<void> {
    if (call.primaryAnswered || call.gone) return;
    try {
      await this.o.ari.answer(call.primary);
      call.primaryAnswered = true;
    } catch (err) {
      this.log.warn({ call: call.key, error: (err as Error).message }, "answer failed");
    }
  }

  private async playAudio(call: Call, channelId: string, audio: VoiceAudio): Promise<void> {
    const media = await this.o.audio.resolve(audio);
    await this.playMedia(call, channelId, media);
  }

  /** Play and wait for it to finish (or the caller to hang up). */
  private async playMedia(call: Call, channelId: string, media: string): Promise<void> {
    const id = randomUUID();
    const w = call.wait(
      (e) =>
        (e.type === "PlaybackFinished" || e.type === "PlaybackFailed") && e.playback.id === id ? true : undefined,
      MAX_PLAYBACK_MS,
    );
    try {
      await this.o.ari.play(channelId, media, id);
    } catch (err) {
      w.cancel();
      this.log.warn({ call: call.key, error: (err as Error).message }, "play failed");
    }
    await w.result;
  }

  /** Returns the key pressed, null when the wait ran out, or "gone". */
  private async gather(call: Call, step: GatherStep): Promise<string | null | "gone"> {
    await this.answerPrimary(call);
    const media = await this.o.audio.resolve(step.audio);
    const playbackId = randomUUID();
    const isDigit = (e: CallEvent): string | undefined =>
      e.type === "ChannelDtmfReceived" && e.channel.id === call.primary ? e.digit : undefined;

    const during = call.wait<{ digit: string } | { finished: true }>((e) => {
      const d = isDigit(e);
      if (d !== undefined) return { digit: d };
      if ((e.type === "PlaybackFinished" || e.type === "PlaybackFailed") && e.playback.id === playbackId) {
        return { finished: true };
      }
      return undefined;
    }, MAX_PLAYBACK_MS);
    try {
      await this.o.ari.play(call.primary, media, playbackId);
    } catch (err) {
      during.cancel();
      this.log.warn({ call: call.key, error: (err as Error).message }, "menu prompt failed");
    }
    const first = await during.result;
    if (first.kind === "gone") return "gone";
    if (first.kind === "event" && "digit" in first.value) {
      await this.o.ari.stopPlayback(playbackId).catch(() => undefined);
      return first.value.digit;
    }
    const after = await call.waitFor(isDigit, step.timeoutS * this.sec);
    if (after.kind === "gone") return "gone";
    return after.kind === "event" ? after.value : null;
  }

  /** Let the caller hear ringing; returns how to stop it. */
  private async startRingIndication(call: Call): Promise<() => Promise<void>> {
    const { ari } = this.o;
    if (call.primaryAnswered) {
      // An answered channel cannot be sent "ringing"; play the tone instead.
      const id = randomUUID();
      await ari.play(call.primary, `tone:ring;tonezone=${this.o.toneZone}`, id).catch(() => undefined);
      return () => ari.stopPlayback(id).catch(() => undefined);
    }
    await ari.ring(call.primary).catch(() => undefined);
    return () => ari.ringStop(call.primary).catch(() => undefined);
  }

  private callerIdFor(call: Call): string | undefined {
    if (!call.from) return undefined;
    const name = call.callerName.replace(/["<>]/g, "").trim();
    return name ? `"${name}" <${call.from}>` : call.from;
  }

  /** Ring staff browsers at once; the first to answer is connected. */
  private async ring(call: Call, step: RingStep): Promise<ConnectResult> {
    const { ari } = this.o;
    const online: string[] = [];
    for (const userId of step.userIds) {
      if (!this.o.credentials.isRingable(userId)) continue;
      const ep = await ari.getEndpoint("PJSIP", voiceEndpointFor(userId)).catch(() => null);
      if (ep?.state === "online") online.push(userId);
    }
    if (call.gone) return "gone";
    if (online.length === 0) {
      this.log.info({ call: call.key }, "nobody registered to ring");
      return { result: "no_answer" };
    }

    const stopIndication = await this.startRingIndication(call);
    const pending = new Map<string, string>(); // legs still ringing
    const started = new Map<string, string>(); // every leg we made
    let originating = true;
    call.ringLegs = pending;
    call.phase = "ringing";

    const w = call.wait<{ winner: string } | { none: true }>((e) => {
      if (e.type === "StasisStart" && pending.has(e.channel.id)) {
        call.ringLegs = null; // nobody else can win from here on
        return { winner: e.channel.id };
      }
      if (e.type === "ChannelDestroyed" && pending.delete(e.channel.id) && pending.size === 0 && !originating) {
        return { none: true };
      }
      return undefined;
    }, step.timeoutS * this.sec);

    for (const userId of online) {
      const id = randomUUID();
      pending.set(id, userId);
      started.set(id, userId);
      this.index(call, id);
      try {
        await ari.originate({
          endpoint: `PJSIP/${voiceEndpointFor(userId)}`,
          appArgs: `leg,${call.key},${userId}`,
          channelId: id,
          originator: call.primary,
          ...(this.callerIdFor(call) ? { callerId: this.callerIdFor(call)! } : {}),
          timeoutS: step.timeoutS,
          variables: { [`PJSIP_HEADER(add,${VOICE_SIP_HEADER_CALL_ID})`]: call.msCallId ?? "" },
        });
      } catch (err) {
        pending.delete(id);
        this.log.warn({ call: call.key, user: userId, error: (err as Error).message }, "could not ring");
      }
    }
    originating = false;
    if (pending.size === 0) w.cancel();

    const r = await w.result;
    call.ringLegs = null;
    call.phase = "running";
    const winner = r.kind === "event" && "winner" in r.value ? r.value.winner : null;
    for (const id of started.keys()) {
      if (id !== winner && !call.isEnded(id)) {
        void ari.hangup(id, winner ? "answered_elsewhere" : "normal").catch(() => undefined);
      }
    }
    if (!call.gone) await stopIndication();
    if (r.kind === "gone" || call.gone) {
      if (winner) void ari.hangup(winner).catch(() => undefined);
      return "gone";
    }
    if (!winner) return { result: "no_answer" };

    const userId = started.get(winner)!;
    this.log.info({ call: call.key, user: userId }, "answered");
    await this.answerPrimary(call);
    await this.connect(call, winner, userId);
    if (step.record) await this.startRecording(call, call.primary, winner);
    return { result: "answered", userId, at: new Date(this.now()).toISOString() };
  }

  private async ensureBridge(call: Call): Promise<string> {
    if (call.bridgeId) return call.bridgeId;
    const id = randomUUID();
    await this.o.ari.createBridge(id);
    call.bridgeId = id;
    await this.o.ari.addChannel(id, call.primary);
    return id;
  }

  private async connect(call: Call, peer: string, peerUserId: string | null): Promise<void> {
    const bridgeId = await this.ensureBridge(call);
    await this.o.ari.addChannel(bridgeId, peer);
    call.peer = peer;
    call.peerUserId = peerUserId;
  }

  /** Outbound: call a customer over the trunk; the staff browser hears early media. */
  private async dial(call: Call, step: DialStep): Promise<ConnectResult> {
    const { ari } = this.o;
    await this.answerPrimary(call);
    if (call.gone) return "gone";
    const legId = randomUUID();
    this.index(call, legId);
    const w = call.wait<{ up: true } | { cause: number }>((e) => {
      if (e.type === "ChannelStateChange" && e.channel.id === legId && e.channel.state === "Up") return { up: true };
      if (e.type === "ChannelDestroyed" && e.channel.id === legId) return { cause: e.cause };
      return undefined;
    }, (step.timeoutS + 5) * this.sec);
    let bridgeId: string;
    try {
      bridgeId = await this.ensureBridge(call);
      await ari.createChannel({
        endpoint: `PJSIP/${step.toE164}@${this.o.trunkEndpoint}`,
        appArgs: `dialed,${call.key}`,
        channelId: legId,
        originator: call.primary,
      });
      // The From header PressOne checks is built from the connected line on
      // an outgoing PJSIP channel; set the caller id too for the CDR.
      await ari.setChannelVar(legId, "CALLERID(num)", step.callerE164);
      await ari.setChannelVar(legId, "CONNECTEDLINE(num,i)", step.callerE164);
      // In the bridge before dialling, so ringing/early media reaches the browser.
      await ari.addChannel(bridgeId, legId);
      await ari.dial(legId, step.timeoutS);
    } catch (err) {
      w.cancel();
      this.log.warn({ call: call.key, error: (err as Error).message }, "dial failed");
      void ari.hangup(legId).catch(() => undefined);
      return { result: "failed" };
    }
    const r = await w.result;
    if (r.kind === "gone") {
      void ari.hangup(legId).catch(() => undefined);
      return "gone";
    }
    if (r.kind !== "event") {
      void ari.hangup(legId, "no_answer").catch(() => undefined);
      return { result: "no_answer" };
    }
    if ("cause" in r.value) {
      return { result: NO_ANSWER_CAUSES.has(r.value.cause) ? "no_answer" : "failed" };
    }

    // Answered. The customer hears the notice on their own, then is connected.
    call.peer = legId;
    if (step.notice) {
      await ari.removeChannel(bridgeId, legId).catch(() => undefined);
      await this.playAudio(call, legId, step.notice);
      if (!call.gone && !call.isEnded(legId)) await ari.addChannel(bridgeId, legId).catch(() => undefined);
    }
    if (call.gone) return "gone";
    if (step.record && !call.isEnded(legId)) await this.startRecording(call, legId, call.primary);
    this.log.info({ call: call.key }, "outbound answered");
    return { result: "answered", userId: call.userId, at: new Date(this.now()).toISOString() };
  }

  private expectRecording(name: string): RecordingWait {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    const wait = { promise, resolve };
    this.recordingWaits.set(name, wait);
    void promise.then(() => this.recordingWaits.delete(name));
    return wait;
  }

  private async waitRecording(wait: RecordingWait | undefined): Promise<void> {
    if (!wait) return;
    await Promise.race([wait.promise, new Promise((r) => setTimeout(r, this.recWaitMs))]);
    wait.resolve();
  }

  private async voicemail(call: Call, step: VoicemailStep): Promise<void> {
    const { ari } = this.o;
    await this.answerPrimary(call);
    await this.playAudio(call, call.primary, step.audio);
    if (call.gone) return;
    // Our own beep: Asterisk ships no stock "beep" sound for record?beep=true.
    await this.playMedia(call, call.primary, this.o.audio.beep());
    if (call.gone) return;
    const n = ++call.seq.voicemail;
    const recordingId = `${call.key}:voicemail:${n}`;
    const name = `ms-${safeName(call.key)}-vm-${n}`;
    const done = this.expectRecording(name);
    try {
      await ari.record(call.primary, {
        name,
        format: "wav",
        maxDurationSeconds: step.maxS,
        beep: false,
        terminateOn: "#",
      });
    } catch (err) {
      done.resolve();
      this.log.error({ call: call.key, error: (err as Error).message }, "voicemail recording failed to start");
      return;
    }
    await Promise.race([done.promise, call.gonePromise]);
    // On hang-up Asterisk still closes the file; give it a moment.
    await this.waitRecording(done);
    const outcome = await this.o.recordings.finishVoicemail({
      msCallId: call.msCallId,
      recordingId,
      name,
      callKey: call.key,
      from: call.from,
      to: call.to,
    });
    this.log.info({ call: call.key, outcome }, "voicemail");
  }

  // ── Recording a connected call ─────────────────────────────────────────────

  private async startRecording(call: Call, customer: string, staff: string): Promise<void> {
    const { ari } = this.o;
    const n = ++call.seq.call;
    const base = `ms-${safeName(call.key)}-call-${n}`;
    const rec = {
      id: `${call.key}:call:${n}`,
      customerName: `${base}-cust`,
      staffName: `${base}-staff`,
      snoopIds: [] as string[],
    };
    call.recording = rec;
    for (const [channel, name] of [
      [customer, rec.customerName],
      [staff, rec.staffName],
    ] as const) {
      const snoopId = randomUUID();
      this.expectRecording(name);
      try {
        await ari.snoop(channel, snoopId, `snoop,${call.key}`);
        rec.snoopIds.push(snoopId);
        await ari.record(snoopId, { name, format: "wav", maxDurationSeconds: 0, beep: false, terminateOn: "none" });
      } catch (err) {
        this.recordingWaits.get(name)?.resolve();
        this.log.warn({ call: call.key, error: (err as Error).message }, "leg recording failed to start");
      }
    }
  }

  /** Stop the current leg pair's recording and hand the files to the uploader. */
  private async finishRecording(call: Call): Promise<void> {
    const rec = call.recording;
    if (!rec) return;
    call.recording = null;
    const { ari } = this.o;
    const waits = [this.recordingWaits.get(rec.customerName), this.recordingWaits.get(rec.staffName)];
    await Promise.all([
      ari.stopRecording(rec.customerName).catch(() => undefined),
      ari.stopRecording(rec.staffName).catch(() => undefined),
    ]);
    await Promise.all(waits.map((w) => this.waitRecording(w)));
    for (const id of rec.snoopIds) void ari.hangup(id).catch(() => undefined);
    if (!call.msCallId) {
      await removeQuietly(this.o.recordings.fileFor(rec.customerName));
      await removeQuietly(this.o.recordings.fileFor(rec.staffName));
      return;
    }
    await this.o.recordings.finishCall({
      msCallId: call.msCallId,
      recordingId: rec.id,
      customerName: rec.customerName,
      staffName: rec.staffName,
    });
  }

  /** Transfer: end the staff leg, keep the caller, start afresh. */
  private async releasePeer(call: Call): Promise<void> {
    const { ari } = this.o;
    const peer = call.peer;
    call.peer = null;
    call.peerUserId = null;
    await this.finishRecording(call);
    if (call.bridgeId) {
      // A fresh bridge for the next leg; the caller must not stay bridged
      // (a bridged channel cannot be recorded for voicemail).
      await ari.destroyBridge(call.bridgeId).catch(() => undefined);
      call.bridgeId = null;
    }
    if (peer) await ari.hangup(peer).catch(() => undefined);
  }

  // ── Ending ─────────────────────────────────────────────────────────────────

  private async finish(call: Call): Promise<void> {
    if (call.finished) return;
    call.finished = true;
    const { ari } = this.o;
    // Hang up first so nobody sits in silence while the recording closes.
    for (const id of call.extraChannels) {
      if (!call.isEnded(id)) await ari.hangup(id).catch(() => undefined);
    }
    if (!call.gone) await ari.hangup(call.primary).catch(() => undefined);
    await this.finishRecording(call).catch(() => undefined);
    if (call.bridgeId) await ari.destroyBridge(call.bridgeId).catch(() => undefined);

    if (call.msCallId) {
      const durationS = Math.max(0, Math.round((this.now() - call.startedAt) / 1000));
      await this.o.queue
        .enqueue({
          type: "ended",
          body: { call_id: call.key, duration_s: durationS, cause: call.goneCause?.slice(0, 120) ?? null },
        })
        .catch((err: Error) => this.log.error({ call: call.key, error: err.message }, "could not queue /ended"));
    }
    for (const id of call.extraChannels) this.byChannel.delete(id);
    this.byChannel.delete(call.primary);
    this.calls.delete(call.key);
    this.log.info({ call: call.key, cause: call.goneCause }, "call ended");
  }
}
