/**
 * Test doubles: an in-memory ARI and suite API, plus small helpers. Only the
 * tests import this file.
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CallPlan, VoiceRecordingUploadUrlResponse } from "@ms/shared";
import pino from "pino";
import type { VoiceApi } from "./api-client.js";
import type {
  Ari,
  AriChannel,
  AriEndpoint,
  AriEvent,
  ConfigTuple,
  CreateChannelOptions,
  HangupReason,
  OriginateOptions,
  RecordOptions,
} from "./ari.js";

export const silentLogger = pino({ level: "silent" });

export async function tempDir(prefix = "vb-"): Promise<string> {
  return mkdtemp(path.join(tmpdir(), prefix));
}

/** A PCM WAV file of the given length (8 kHz, 16-bit). */
export async function writeWav(file: string, seconds: number, channels = 1): Promise<void> {
  const rate = 8000;
  const byteRate = rate * 2 * channels;
  const dataLen = Math.round(seconds * byteRate);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii");
  h.writeUInt32LE(36 + dataLen, 4);
  h.write("WAVE", 8, "ascii");
  h.write("fmt ", 12, "ascii");
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(byteRate, 28);
  h.writeUInt16LE(2 * channels, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36, "ascii");
  h.writeUInt32LE(dataLen, 40);
  await writeFile(file, Buffer.concat([h, Buffer.alloc(dataLen)]));
}

export async function until(cond: () => boolean, timeoutMs = 3000, label = "condition"): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function channel(id: string, o: Partial<AriChannel> = {}): AriChannel {
  return { id, name: `PJSIP/signals-${id.slice(0, 8)}`, state: "Ring", caller: { name: "", number: "" }, ...o };
}

interface Cmd {
  method: string;
  args: unknown[];
}

interface FakeRecording {
  name: string;
  target: string;
  seconds: number;
}

/**
 * An in-memory ARI. Commands are recorded in `cmds`; playbacks finish on
 * their own a tick later (unless `holdPlayback`), recordings write a WAV file
 * into `recordingDir` and finish on stop or hang-up (or at once for a
 * voicemail when `autoFinishVoicemail`).
 */
export class FakeAri implements Ari {
  cmds: Cmd[] = [];
  handlers: ((e: AriEvent) => void)[] = [];
  connected = true;
  online = new Set<string>();
  config = new Map<string, ConfigTuple[]>();
  extraEndpoints: AriEndpoint[] = [];
  vars = new Map<string, string>();
  destroyed = new Set<string>();
  originated = new Map<string, OriginateOptions>();
  created = new Map<string, CreateChannelOptions>();
  recordings = new Map<string, FakeRecording>();
  /** channel → snoop ids */
  snoops = new Map<string, string[]>();
  holdPlayback = false;
  autoFinishVoicemail = true;
  /** Seconds of audio each recording produces, by name prefix match. */
  recordSeconds: (name: string) => number = () => 5;
  failOriginate = false;

  constructor(readonly recordingDir: string) {}

  emit(e: AriEvent): void {
    for (const h of this.handlers) h(e);
  }
  of(method: string): unknown[][] {
    return this.cmds.filter((c) => c.method === method).map((c) => c.args);
  }
  private log(method: string, ...args: unknown[]): void {
    this.cmds.push({ method, args });
  }

  // Test drivers ---------------------------------------------------------------

  startInbound(id: string, from: string, to: string, callerName = ""): void {
    this.emit({
      type: "StasisStart",
      args: ["inbound", to],
      channel: channel(id, {
        caller: { name: callerName, number: from },
        dialplan: { context: "from-signals", exten: "s", priority: 1 },
      }),
    });
  }

  startOutbound(id: string, userId: string, headers: { to?: string; numberId?: string }): void {
    if (headers.to) this.vars.set(`${id}|PJSIP_HEADER(read,X-MS-To)`, headers.to);
    if (headers.numberId) this.vars.set(`${id}|PJSIP_HEADER(read,X-MS-Number-Id)`, headers.numberId);
    this.emit({
      type: "StasisStart",
      args: ["outbound"],
      channel: channel(id, {
        name: `PJSIP/u-${userId}-0000001a`,
        dialplan: { context: "from-staff", exten: "call", priority: 1 },
      }),
    });
  }

  /** A rung browser answers: its originated channel enters Stasis. */
  answerLeg(id: string): void {
    const o = this.originated.get(id);
    if (!o) throw new Error(`no leg ${id}`);
    this.emit({ type: "StasisStart", args: o.appArgs.split(","), channel: channel(id, { state: "Up" }) });
  }

  /** The outbound customer leg answers. */
  answerDialled(id: string): void {
    this.emit({ type: "ChannelStateChange", channel: channel(id, { state: "Up" }) });
  }

  /** A channel hangs up on its own. */
  remoteHangup(id: string, cause = 16, causeTxt = "Normal Clearing"): void {
    this.destroy(id, cause, causeTxt);
  }

  dtmf(id: string, digit: string): void {
    this.emit({ type: "ChannelDtmfReceived", digit, channel: channel(id) });
  }

  legsFor(userId: string): string[] {
    return [...this.originated.entries()].filter(([, o]) => o.endpoint === `PJSIP/u-${userId}`).map(([id]) => id);
  }

  private destroy(id: string, cause = 16, causeTxt = "Normal Clearing"): void {
    if (this.destroyed.has(id)) return;
    this.destroyed.add(id);
    for (const s of this.snoops.get(id) ?? []) this.destroy(s);
    for (const r of [...this.recordings.values()]) if (r.target === id) this.finishRecording(r.name);
    this.emit({ type: "ChannelHangupRequest", channel: channel(id) });
    this.emit({ type: "StasisEnd", channel: channel(id) });
    this.emit({ type: "ChannelDestroyed", cause, cause_txt: causeTxt, channel: channel(id) });
  }

  private finishRecording(name: string): void {
    const r = this.recordings.get(name);
    if (!r) return;
    this.recordings.delete(name);
    void writeWav(path.join(this.recordingDir, `${name}.wav`), r.seconds).then(() =>
      this.emit({ type: "RecordingFinished", recording: { name, target_uri: `channel:${r.target}` } }),
    );
  }

  // Ari ------------------------------------------------------------------------

  async connect(): Promise<void> {}
  async close(): Promise<void> {}
  isConnected(): boolean {
    return this.connected;
  }
  onEvent(handler: (e: AriEvent) => void): void {
    this.handlers.push(handler);
  }
  onReconnect(): void {}
  async ping(): Promise<boolean> {
    return this.connected;
  }
  async originate(o: OriginateOptions): Promise<AriChannel> {
    this.log("originate", o);
    if (this.failOriginate) throw new Error("originate failed");
    this.originated.set(o.channelId, o);
    return channel(o.channelId, { state: "Down" });
  }
  async createChannel(o: CreateChannelOptions): Promise<AriChannel> {
    this.log("createChannel", o);
    this.created.set(o.channelId, o);
    setImmediate(() =>
      this.emit({ type: "StasisStart", args: o.appArgs.split(","), channel: channel(o.channelId, { state: "Down" }) }),
    );
    return channel(o.channelId, { state: "Down" });
  }
  async dial(channelId: string, timeoutS: number): Promise<void> {
    this.log("dial", channelId, timeoutS);
  }
  async answer(channelId: string): Promise<void> {
    this.log("answer", channelId);
  }
  async hangup(channelId: string, reason?: HangupReason): Promise<void> {
    this.log("hangup", channelId, reason);
    this.destroy(channelId);
  }
  async ring(channelId: string): Promise<void> {
    this.log("ring", channelId);
  }
  async ringStop(channelId: string): Promise<void> {
    this.log("ringStop", channelId);
  }
  async continueInDialplan(channelId: string, context: string, extension: string, priority: number): Promise<void> {
    this.log("continueInDialplan", channelId, context, extension, priority);
  }
  async getChannelVar(channelId: string, variable: string): Promise<string | null> {
    return this.vars.get(`${channelId}|${variable}`) ?? null;
  }
  async setChannelVar(channelId: string, variable: string, value: string): Promise<void> {
    this.log("setChannelVar", channelId, variable, value);
  }
  async play(channelId: string, media: string, playbackId: string): Promise<void> {
    this.log("play", channelId, media, playbackId);
    if (this.holdPlayback || media.startsWith("tone:")) return;
    setImmediate(() =>
      this.emit({ type: "PlaybackFinished", playback: { id: playbackId, target_uri: `channel:${channelId}` } }),
    );
  }
  async stopPlayback(playbackId: string): Promise<void> {
    this.log("stopPlayback", playbackId);
    const play = this.of("play").find((a) => a[2] === playbackId);
    if (play) {
      this.emit({ type: "PlaybackFinished", playback: { id: playbackId, target_uri: `channel:${String(play[0])}` } });
    }
  }
  async record(channelId: string, o: RecordOptions): Promise<void> {
    this.log("record", channelId, o);
    this.recordings.set(o.name, { name: o.name, target: channelId, seconds: this.recordSeconds(o.name) });
    if (o.terminateOn === "#" && this.autoFinishVoicemail) setImmediate(() => this.finishRecording(o.name));
  }
  async stopRecording(name: string): Promise<void> {
    this.log("stopRecording", name);
    this.finishRecording(name);
  }
  async snoop(channelId: string, snoopId: string, appArgs: string): Promise<void> {
    this.log("snoop", channelId, snoopId, appArgs);
    this.snoops.set(channelId, [...(this.snoops.get(channelId) ?? []), snoopId]);
  }
  async createBridge(bridgeId: string): Promise<void> {
    this.log("createBridge", bridgeId);
  }
  async destroyBridge(bridgeId: string): Promise<void> {
    this.log("destroyBridge", bridgeId);
  }
  async addChannel(bridgeId: string, channelId: string): Promise<void> {
    this.log("addChannel", bridgeId, channelId);
  }
  async removeChannel(bridgeId: string, channelId: string): Promise<void> {
    this.log("removeChannel", bridgeId, channelId);
  }
  async getEndpoint(tech: string, resource: string): Promise<AriEndpoint | null> {
    return {
      technology: tech,
      resource,
      state: this.online.has(resource) ? "online" : "offline",
      channel_ids: [],
    };
  }
  async listEndpoints(): Promise<AriEndpoint[]> {
    const ids = new Set<string>();
    for (const key of this.config.keys()) {
      const [, type, id] = key.split("/");
      if (type === "endpoint") ids.add(id!);
    }
    return [
      ...[...ids].map((resource) => ({ technology: "PJSIP", resource, state: "offline", channel_ids: [] })),
      ...this.extraEndpoints,
    ];
  }
  async putConfig(configClass: string, objectType: string, id: string, fields: ConfigTuple[]): Promise<void> {
    this.log("putConfig", configClass, objectType, id);
    this.config.set(`${configClass}/${objectType}/${id}`, fields);
  }
  async getConfig(configClass: string, objectType: string, id: string): Promise<ConfigTuple[] | null> {
    return this.config.get(`${configClass}/${objectType}/${id}`) ?? null;
  }
  async deleteConfig(configClass: string, objectType: string, id: string): Promise<void> {
    this.log("deleteConfig", configClass, objectType, id);
    this.config.delete(`${configClass}/${objectType}/${id}`);
  }
}

type Handler<B> = (body: B) => Promise<CallPlan>;

/** An in-memory suite API. Set the handlers per test; requests are recorded. */
export class FakeApi implements VoiceApi {
  requests: { path: string; body: unknown }[] = [];
  onIncoming: Handler<Parameters<VoiceApi["incoming"]>[0]> = async () => ({ msCallId: null, steps: [] });
  onMenu: Handler<Parameters<VoiceApi["menu"]>[0]> = async () => ({ msCallId: null, steps: [] });
  onRingResult: Handler<Parameters<VoiceApi["ringResult"]>[0]> = async () => ({ msCallId: null, steps: [] });
  onOutbound: Handler<Parameters<VoiceApi["outbound"]>[0]> = async () => ({ msCallId: null, steps: [] });
  uploadOk = true;
  putOk = true;
  storedOk = true;
  endedOk = true;
  puts: { url: string; file: string }[] = [];

  bodies(p: string): unknown[] {
    return this.requests.filter((r) => r.path === p).map((r) => r.body);
  }

  incoming: VoiceApi["incoming"] = async (b) => {
    this.requests.push({ path: "/incoming", body: b });
    return this.onIncoming(b);
  };
  menu: VoiceApi["menu"] = async (b) => {
    this.requests.push({ path: "/menu", body: b });
    return this.onMenu(b);
  };
  ringResult: VoiceApi["ringResult"] = async (b) => {
    this.requests.push({ path: "/ring-result", body: b });
    return this.onRingResult(b);
  };
  outbound: VoiceApi["outbound"] = async (b) => {
    this.requests.push({ path: "/outbound", body: b });
    return this.onOutbound(b);
  };
  recordingUploadUrl = async (b: unknown): Promise<VoiceRecordingUploadUrlResponse | null> => {
    this.requests.push({ path: "/recording/upload-url", body: b });
    return this.uploadOk ? { upload_url: "https://r2.example/put?sig=x", storage_key: "k" } : null;
  };
  recordingStored = async (b: unknown): Promise<boolean> => {
    this.requests.push({ path: "/recording/stored", body: b });
    return this.storedOk;
  };
  ended = async (b: unknown): Promise<boolean> => {
    this.requests.push({ path: "/ended", body: b });
    return this.endedOk;
  };
  putFile = async (url: string, file: string): Promise<boolean> => {
    this.puts.push({ url, file });
    return this.putOk;
  };
}
