/**
 * Everything the bridge knows about ARI (the Asterisk REST Interface) lives in
 * this file: the `Ari` interface the rest of the code uses, and `HttpAri`, a
 * real implementation over built-in fetch (commands) and the `ws` package
 * (events). Tests use a fake that implements the same interface.
 *
 * ARI reference (Asterisk 22): https://docs.asterisk.org/Asterisk_22_Documentation/API_Documentation/Asterisk_REST_Interface/
 */
import WebSocket from "ws";
import type { Logger } from "pino";

export const ARI_APP = "msvoice";

// ── Data shapes (the subset of ARI's JSON the bridge reads) ──────────────────

export interface AriCallerId {
  name: string;
  number: string;
}

export interface AriChannel {
  id: string;
  /** e.g. "PJSIP/u-<uuid>-00000012" or "PJSIP/signals-0000000a". */
  name: string;
  /** Down, Rsrvd, OffHook, Dialing, Ring, Ringing, Up, Busy, ... */
  state: string;
  caller: AriCallerId;
  connected?: AriCallerId;
  dialplan?: { context: string; exten: string; priority: number };
}

export interface AriPlayback {
  id: string;
  /** "channel:<id>" or "bridge:<id>". */
  target_uri: string;
  state?: string;
}

export interface AriLiveRecording {
  name: string;
  format?: string;
  state?: string;
  /** "channel:<id>". */
  target_uri: string;
  /** Seconds (present on RecordingFinished in recent Asterisk versions). */
  duration?: number;
  cause?: string;
}

export interface AriEndpoint {
  technology: string;
  resource: string;
  /** "online" when at least one contact is usable, "offline", "unknown". */
  state?: string;
  channel_ids: string[];
}

export interface ConfigTuple {
  attribute: string;
  value: string;
}

// ── Events ───────────────────────────────────────────────────────────────────

export type AriEvent =
  | { type: "StasisStart"; args: string[]; channel: AriChannel }
  | { type: "StasisEnd"; channel: AriChannel }
  | { type: "ChannelDtmfReceived"; digit: string; duration_ms?: number; channel: AriChannel }
  | { type: "ChannelStateChange"; channel: AriChannel }
  | { type: "ChannelHangupRequest"; cause?: number; channel: AriChannel }
  | { type: "ChannelDestroyed"; cause: number; cause_txt: string; channel: AriChannel }
  | { type: "PlaybackStarted"; playback: AriPlayback }
  | { type: "PlaybackFinished"; playback: AriPlayback }
  | { type: "PlaybackFailed"; playback: AriPlayback }
  | { type: "RecordingStarted"; recording: AriLiveRecording }
  | { type: "RecordingFinished"; recording: AriLiveRecording }
  | { type: "RecordingFailed"; recording: AriLiveRecording };

const KNOWN_EVENTS = new Set<string>([
  "StasisStart",
  "StasisEnd",
  "ChannelDtmfReceived",
  "ChannelStateChange",
  "ChannelHangupRequest",
  "ChannelDestroyed",
  "PlaybackStarted",
  "PlaybackFinished",
  "PlaybackFailed",
  "RecordingStarted",
  "RecordingFinished",
  "RecordingFailed",
]);

/** The channel id an event is about (directly, or through a playback/recording target). */
export function eventChannelId(e: AriEvent): string | null {
  if ("channel" in e) return e.channel.id;
  const uri = "playback" in e ? e.playback.target_uri : e.recording.target_uri;
  return uri.startsWith("channel:") ? uri.slice("channel:".length) : null;
}

// ── Command options ──────────────────────────────────────────────────────────

export interface OriginateOptions {
  /** Dial string, e.g. "PJSIP/u-<uuid>". */
  endpoint: string;
  /** Comma-separated Stasis args delivered with StasisStart (on answer). */
  appArgs: string;
  /** Our own id for the new channel. */
  channelId: string;
  /** The channel that caused this one (shares its linkedid). */
  originator?: string;
  /** e.g. `"Ada" <+2348012345678>`. */
  callerId?: string;
  timeoutS: number;
  /** Channel variables, including `PJSIP_HEADER(add,X-Name)` for SIP headers. */
  variables?: Record<string, string>;
}

export interface CreateChannelOptions {
  endpoint: string;
  appArgs: string;
  channelId: string;
  originator?: string;
  variables?: Record<string, string>;
}

export interface RecordOptions {
  name: string;
  format: "wav";
  /** 0 = no limit. */
  maxDurationSeconds: number;
  beep: boolean;
  /** "none", "any", "*", "#". */
  terminateOn: "none" | "#";
}

export type HangupReason = "normal" | "no_answer" | "answered_elsewhere" | "busy";

/**
 * The ARI commands and events the bridge uses. Every method rejects with an
 * `AriError` on a non-2xx answer.
 */
export interface Ari {
  /** Open the event socket (and keep reopening it). Resolves once connected the first time. */
  connect(): Promise<void>;
  close(): Promise<void>;
  isConnected(): boolean;
  onEvent(handler: (e: AriEvent) => void): void;
  /** Called after the event socket comes back following a drop (Asterisk may have restarted). */
  onReconnect(handler: () => void): void;

  /** GET /asterisk/ping — is Asterisk answering. */
  ping(): Promise<boolean>;

  // Channels
  /** POST /channels — originate into the Stasis app; StasisStart arrives when it answers. */
  originate(o: OriginateOptions): Promise<AriChannel>;
  /** POST /channels/create — a channel in Stasis that is not dialled yet (for early media). */
  createChannel(o: CreateChannelOptions): Promise<AriChannel>;
  /** POST /channels/{id}/dial */
  dial(channelId: string, timeoutS: number): Promise<void>;
  answer(channelId: string): Promise<void>;
  hangup(channelId: string, reason?: HangupReason): Promise<void>;
  /** POST /channels/{id}/ring — send ringing to the caller. */
  ring(channelId: string): Promise<void>;
  /** DELETE /channels/{id}/ring */
  ringStop(channelId: string): Promise<void>;
  /** POST /channels/{id}/continue — leave Stasis and go back to the dialplan. */
  continueInDialplan(channelId: string, context: string, extension: string, priority: number): Promise<void>;
  /** GET /channels/{id}/variable — also reads functions, e.g. PJSIP_HEADER(read,X-MS-To). */
  getChannelVar(channelId: string, variable: string): Promise<string | null>;
  /** POST /channels/{id}/variable */
  setChannelVar(channelId: string, variable: string, value: string): Promise<void>;

  // Media
  /** POST /channels/{id}/play/{playbackId} */
  play(channelId: string, media: string, playbackId: string): Promise<void>;
  /** DELETE /playbacks/{id} */
  stopPlayback(playbackId: string): Promise<void>;
  /** POST /channels/{id}/record — records audio coming from that channel. */
  record(channelId: string, o: RecordOptions): Promise<void>;
  /** POST /recordings/live/{name}/stop */
  stopRecording(name: string): Promise<void>;
  /**
   * POST /channels/{id}/snoop/{snoopId}?spy=in — a channel in Stasis that hears
   * the audio coming *from* that channel. Used to record a leg that is in a
   * bridge (ARI refuses to record a bridged channel directly).
   */
  snoop(channelId: string, snoopId: string, appArgs: string): Promise<void>;

  // Bridges
  createBridge(bridgeId: string): Promise<void>;
  destroyBridge(bridgeId: string): Promise<void>;
  addChannel(bridgeId: string, channelId: string): Promise<void>;
  removeChannel(bridgeId: string, channelId: string): Promise<void>;

  // Endpoints
  /** GET /endpoints/{tech}/{resource}; null when it does not exist. */
  getEndpoint(tech: string, resource: string): Promise<AriEndpoint | null>;
  /** GET /endpoints */
  listEndpoints(): Promise<AriEndpoint[]>;

  // Dynamic configuration (sorcery objects)
  /** PUT /asterisk/config/dynamic/{configClass}/{objectType}/{id} — create or update. */
  putConfig(configClass: string, objectType: string, id: string, fields: ConfigTuple[]): Promise<void>;
  /** GET /asterisk/config/dynamic/{configClass}/{objectType}/{id}; null when absent. */
  getConfig(configClass: string, objectType: string, id: string): Promise<ConfigTuple[] | null>;
  /** DELETE /asterisk/config/dynamic/...; resolves quietly when it does not exist. */
  deleteConfig(configClass: string, objectType: string, id: string): Promise<void>;
}

export class AriError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

// ── Real implementation ──────────────────────────────────────────────────────

export interface HttpAriOptions {
  /** e.g. http://127.0.0.1:8088/ari */
  baseUrl: string;
  username: string;
  password: string;
  logger: Logger;
  /** Stasis app name; default "msvoice". */
  app?: string;
  /** Per-request timeout. */
  requestTimeoutMs?: number;
}

const enc = encodeURIComponent;

export class HttpAri implements Ari {
  private ws: WebSocket | null = null;
  private handlers: ((e: AriEvent) => void)[] = [];
  private reconnectHandlers: (() => void)[] = [];
  private readonly app: string;
  private closing = false;
  private connected = false;
  private backoffMs = 1000;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private readonly auth: string;

  constructor(private readonly o: HttpAriOptions) {
    this.auth = "Basic " + Buffer.from(`${o.username}:${o.password}`).toString("base64");
    this.app = o.app ?? ARI_APP;
  }

  onReconnect(handler: () => void): void {
    this.reconnectHandlers.push(handler);
  }

  onEvent(handler: (e: AriEvent) => void): void {
    this.handlers.push(handler);
  }

  isConnected(): boolean {
    return this.connected;
  }

  connect(): Promise<void> {
    return new Promise((resolve) => {
      let first = true;
      const open = (): void => {
        if (this.closing) return;
        const wsUrl =
          this.o.baseUrl.replace(/^http/, "ws") + `/events?app=${enc(this.app)}&subscribeAll=false`;
        const ws = new WebSocket(wsUrl, { headers: { Authorization: this.auth } });
        this.ws = ws;
        ws.on("open", () => {
          this.connected = true;
          this.backoffMs = 1000;
          this.o.logger.info("ari connected");
          if (first) {
            first = false;
            resolve();
          } else {
            for (const h of this.reconnectHandlers) {
              try {
                h();
              } catch (err) {
                this.o.logger.error({ err: (err as Error).message }, "reconnect handler failed");
              }
            }
          }
        });
        ws.on("message", (data) => this.dispatch(data.toString()));
        ws.on("error", (err) => this.o.logger.warn({ err: err.message }, "ari socket error"));
        ws.on("close", () => {
          const was = this.connected;
          this.connected = false;
          this.ws = null;
          if (this.closing) return;
          if (was) this.o.logger.warn("ari socket closed; reconnecting");
          const wait = this.backoffMs;
          this.backoffMs = Math.min(this.backoffMs * 2, 30_000);
          this.reconnectTimer = setTimeout(open, wait);
        });
      };
      open();
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.ws?.close();
    this.connected = false;
  }

  private dispatch(raw: string): void {
    let parsed: { type?: string };
    try {
      parsed = JSON.parse(raw) as { type?: string };
    } catch {
      return;
    }
    if (!parsed.type || !KNOWN_EVENTS.has(parsed.type)) return;
    for (const h of this.handlers) {
      try {
        h(parsed as AriEvent);
      } catch (err) {
        this.o.logger.error({ err: (err as Error).message, type: parsed.type }, "ari handler failed");
      }
    }
  }

  private async req<T>(
    method: string,
    pathAndQuery: string,
    body?: unknown,
    { allow404 = false }: { allow404?: boolean } = {},
  ): Promise<T | null> {
    const res = await fetch(this.o.baseUrl + pathAndQuery, {
      method,
      headers: {
        Authorization: this.auth,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(this.o.requestTimeoutMs ?? 5000),
    });
    if (allow404 && res.status === 404) return null;
    if (!res.ok) {
      // The path is safe to log; bodies may hold passwords, so they are not.
      throw new AriError(`ARI ${method} ${pathAndQuery.split("?")[0]} -> ${res.status}`, res.status);
    }
    const text = await res.text();
    return (text ? JSON.parse(text) : null) as T | null;
  }

  async ping(): Promise<boolean> {
    try {
      await this.req("GET", "/asterisk/ping");
      return true;
    } catch {
      return false;
    }
  }

  async originate(o: OriginateOptions): Promise<AriChannel> {
    const q = new URLSearchParams({
      endpoint: o.endpoint,
      app: this.app,
      appArgs: o.appArgs,
      channelId: o.channelId,
      timeout: String(o.timeoutS),
    });
    if (o.originator) q.set("originator", o.originator);
    if (o.callerId) q.set("callerId", o.callerId);
    const ch = await this.req<AriChannel>("POST", `/channels?${q}`, { variables: o.variables ?? {} });
    return ch!;
  }

  async createChannel(o: CreateChannelOptions): Promise<AriChannel> {
    const q = new URLSearchParams({
      endpoint: o.endpoint,
      app: this.app,
      appArgs: o.appArgs,
      channelId: o.channelId,
    });
    if (o.originator) q.set("originator", o.originator);
    const ch = await this.req<AriChannel>("POST", `/channels/create?${q}`, {
      variables: o.variables ?? {},
    });
    return ch!;
  }

  async dial(channelId: string, timeoutS: number): Promise<void> {
    await this.req("POST", `/channels/${enc(channelId)}/dial?timeout=${timeoutS}`);
  }

  async answer(channelId: string): Promise<void> {
    await this.req("POST", `/channels/${enc(channelId)}/answer`);
  }

  async hangup(channelId: string, reason?: HangupReason): Promise<void> {
    const q = reason ? `?reason=${enc(reason)}` : "";
    try {
      await this.req("DELETE", `/channels/${enc(channelId)}${q}`, undefined, { allow404: true });
    } catch (err) {
      // An older Asterisk may not know a reason code; hang up without one.
      if (reason && err instanceof AriError && err.status === 400) {
        await this.req("DELETE", `/channels/${enc(channelId)}`, undefined, { allow404: true });
        return;
      }
      throw err;
    }
  }

  async ring(channelId: string): Promise<void> {
    await this.req("POST", `/channels/${enc(channelId)}/ring`);
  }

  async ringStop(channelId: string): Promise<void> {
    await this.req("DELETE", `/channels/${enc(channelId)}/ring`, undefined, { allow404: true });
  }

  async continueInDialplan(
    channelId: string,
    context: string,
    extension: string,
    priority: number,
  ): Promise<void> {
    const q = new URLSearchParams({ context, extension, priority: String(priority) });
    await this.req("POST", `/channels/${enc(channelId)}/continue?${q}`);
  }

  async getChannelVar(channelId: string, variable: string): Promise<string | null> {
    try {
      const r = await this.req<{ value: string }>(
        "GET",
        `/channels/${enc(channelId)}/variable?variable=${enc(variable)}`,
        undefined,
        { allow404: true },
      );
      return r?.value ?? null;
    } catch (err) {
      // A missing header is a 400/404 on some versions; treat it as absent.
      if (err instanceof AriError && (err.status === 400 || err.status === 404)) return null;
      throw err;
    }
  }

  async setChannelVar(channelId: string, variable: string, value: string): Promise<void> {
    const q = new URLSearchParams({ variable, value });
    await this.req("POST", `/channels/${enc(channelId)}/variable?${q}`);
  }

  async play(channelId: string, media: string, playbackId: string): Promise<void> {
    await this.req("POST", `/channels/${enc(channelId)}/play/${enc(playbackId)}?media=${enc(media)}`);
  }

  async stopPlayback(playbackId: string): Promise<void> {
    await this.req("DELETE", `/playbacks/${enc(playbackId)}`, undefined, { allow404: true });
  }

  async record(channelId: string, o: RecordOptions): Promise<void> {
    const q = new URLSearchParams({
      name: o.name,
      format: o.format,
      maxDurationSeconds: String(o.maxDurationSeconds),
      maxSilenceSeconds: "0",
      ifExists: "overwrite",
      beep: String(o.beep),
      terminateOn: o.terminateOn,
    });
    await this.req("POST", `/channels/${enc(channelId)}/record?${q}`);
  }

  async stopRecording(name: string): Promise<void> {
    await this.req("POST", `/recordings/live/${enc(name)}/stop`, undefined, { allow404: true });
  }

  async snoop(channelId: string, snoopId: string, appArgs: string): Promise<void> {
    const q = new URLSearchParams({ spy: "in", whisper: "none", app: this.app, appArgs });
    await this.req("POST", `/channels/${enc(channelId)}/snoop/${enc(snoopId)}?${q}`);
  }

  async createBridge(bridgeId: string): Promise<void> {
    await this.req("POST", `/bridges/${enc(bridgeId)}?type=mixing`);
  }

  async destroyBridge(bridgeId: string): Promise<void> {
    await this.req("DELETE", `/bridges/${enc(bridgeId)}`, undefined, { allow404: true });
  }

  async addChannel(bridgeId: string, channelId: string): Promise<void> {
    await this.req("POST", `/bridges/${enc(bridgeId)}/addChannel?channel=${enc(channelId)}`);
  }

  async removeChannel(bridgeId: string, channelId: string): Promise<void> {
    await this.req("POST", `/bridges/${enc(bridgeId)}/removeChannel?channel=${enc(channelId)}`);
  }

  async getEndpoint(tech: string, resource: string): Promise<AriEndpoint | null> {
    return this.req<AriEndpoint>("GET", `/endpoints/${enc(tech)}/${enc(resource)}`, undefined, {
      allow404: true,
    });
  }

  async listEndpoints(): Promise<AriEndpoint[]> {
    return (await this.req<AriEndpoint[]>("GET", "/endpoints")) ?? [];
  }

  private configPath(configClass: string, objectType: string, id: string): string {
    return `/asterisk/config/dynamic/${enc(configClass)}/${enc(objectType)}/${enc(id)}`;
  }

  async putConfig(configClass: string, objectType: string, id: string, fields: ConfigTuple[]): Promise<void> {
    await this.req("PUT", this.configPath(configClass, objectType, id), { fields });
  }

  async getConfig(configClass: string, objectType: string, id: string): Promise<ConfigTuple[] | null> {
    return this.req<ConfigTuple[]>("GET", this.configPath(configClass, objectType, id), undefined, {
      allow404: true,
    });
  }

  async deleteConfig(configClass: string, objectType: string, id: string): Promise<void> {
    await this.req("DELETE", this.configPath(configClass, objectType, id), undefined, { allow404: true });
  }
}
