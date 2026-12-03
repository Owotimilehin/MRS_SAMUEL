/**
 * The SIP.js side of the browser phone: everything that talks to the voice
 * server (Asterisk) over a secure WebSocket. Spec:
 * docs/specs/suite/16-voice-asterisk.md, section 7.
 *
 * inbox-voice.ts (the store the call bar reads) only sees the small SipPhone /
 * SipCall interfaces below, so its logic can be tested with a fake.
 *
 * sip.js is ~250 KB, so it is imported dynamically inside createSipPhone, which
 * inbox-voice.ts only calls for people with calls.answer or calls.outbound.
 * Everything else here (types, the small parsers) costs nothing to import.
 */
import type {
  Invitation,
  Inviter,
  Registerer,
  Session,
  SessionState as SessionStateEnum,
  UserAgent,
  Web,
} from "sip.js";
import {
  VOICE_OUTBOUND_EXTENSION,
  VOICE_SIP_HEADER_CALL_ID,
  VOICE_SIP_HEADER_NUMBER_ID,
  VOICE_SIP_HEADER_TO,
  type VoiceTokenData,
} from "@ms/shared";

// ── The interface inbox-voice.ts uses ───────────────────────────────────────

export interface SipCallEvents {
  /** The far end is ringing (outbound, 180/183). */
  onRinging?(): void;
  /** Media is flowing: the call is connected. */
  onAnswered?(): void;
  /** The call is over, for any reason (hang-up, cancel, reject, failure). */
  onEnded?(reason?: string): void;
  /** The voice server told us our reference for this call (outbound, optional). */
  onRef?(ref: string): void;
}

export interface SipCall {
  /** Set by the store right after it gets the call. */
  events: SipCallEvents;
  /** End the call in whatever state it is in: cancel, reject or bye. Never throws. */
  hangUp(): void;
  isMuted(): boolean;
  /** Switch our microphone off or on (the outgoing audio track). */
  setMuted(muted: boolean): void;
  /** Switch the customer's audio off or on in this browser. False when there is no remote audio yet. */
  setRemoteAudio(enabled: boolean): boolean;
  /** RFC 4733 DTMF through the call's audio sender. */
  sendDigits(digits: string): void;
}

export interface SipIncomingCall extends SipCall {
  /** inbox_call.id from the X-MS-Call-Id header ("" if missing). */
  readonly ref: string;
  /** The caller's number (from the From header). */
  readonly from: string;
  /** Answer with audio only. Rejects if the call is already gone. */
  accept(): Promise<void>;
  /** Turn the call down (486 Busy Here). */
  reject(): void;
}

export interface SipPhoneEvents {
  /** The WebSocket to the voice server came up. */
  onConnected(): void;
  /** The WebSocket dropped. `error` is set when it was not us closing it. */
  onDisconnected(error?: Error): void;
  /** Registration changed: registered (calls can ring us), unregistered, or refused by the server. */
  onRegistration(state: "registered" | "unregistered" | "refused", detail?: string): void;
  /** A call is ringing this browser. */
  onIncoming(call: SipIncomingCall): void;
}

export interface SipPhone {
  /** Open the WebSocket. Rejects if it could not connect. */
  connect(): Promise<void>;
  /** Close it for good (sign-out, page leaving). */
  stop(): Promise<void>;
  isConnected(): boolean;
  /** REGISTER (or refresh the registration). Resolves once sent; the outcome arrives as onRegistration. */
  register(): Promise<void>;
  /** Remove our contact so no call rings this browser. */
  unregister(): Promise<void>;
  /** A fresh token: new SIP password and TURN credentials. Live calls are not touched. */
  updateCredentials(token: VoiceTokenData): void;
  /** Place a call through the voice server. */
  call(opts: { to: string; numberId: string }): SipCall;
}

export type CreateSipPhone = (token: VoiceTokenData, events: SipPhoneEvents) => Promise<SipPhone>;

// ── Small parsers (pure, tested) ────────────────────────────────────────────

/** The host part of a SIP URI: "sip:u-1@pbx.example.com" → "pbx.example.com". */
export function sipDomain(sipUri: string): string {
  const m = /^sips?:(?:[^@]*@)?([^;:>?]+)/i.exec(sipUri.trim());
  return m ? m[1]!.toLowerCase() : "";
}

/** Our call reference from the X-MS-Call-Id header value ("" when missing or not sensible). */
export function callRefFromHeader(value: string | undefined | null): string {
  const v = (value ?? "").trim();
  return /^[A-Za-z0-9._:-]{1,120}$/.test(v) ? v : "";
}

/**
 * The caller's number as staff should see it, from the From header's URI user
 * part (percent-decoded) or, failing that, its display name.
 */
export function callerFromIdentity(user: string | undefined | null, displayName?: string | null): string {
  const decode = (s: string): string => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  const u = decode((user ?? "").trim());
  if (/\d{5,}/.test(u.replace(/\D/g, "")) && !/^anonymous$/i.test(u)) return u;
  const name = (displayName ?? "").trim().replace(/^"|"$/g, "");
  if (name && !/^anonymous$/i.test(name)) return name;
  return "Unknown caller";
}

/**
 * A value safe to put in a SIP header: no line breaks or other control
 * characters, no spaces, at most 80 characters. "" when nothing usable is left.
 */
export function sipHeaderValue(value: string): string {
  const v = value.replace(/[^A-Za-z0-9+._-]/g, "");
  return v.length <= 80 ? v : "";
}

/** The two extra headers on an outbound INVITE. Throws when either value is unusable. */
export function outboundHeaders(to: string, numberId: string): string[] {
  const t = sipHeaderValue(to);
  const n = sipHeaderValue(numberId);
  if (!t) throw new Error("That number can't be called.");
  if (!n) throw new Error("Pick a business number to call from.");
  return [`${VOICE_SIP_HEADER_TO}: ${t}`, `${VOICE_SIP_HEADER_NUMBER_ID}: ${n}`];
}

/** ICE servers for the peer connection, straight from the token. */
export function peerConnectionConfiguration(token: VoiceTokenData): RTCConfiguration {
  return {
    iceServers: token.ice_servers.map((s) => ({ urls: s.urls, username: s.username, credential: s.credential })),
  };
}

// ── The real thing ──────────────────────────────────────────────────────────

const AUDIO_ONLY = { constraints: { audio: true, video: false } };

/**
 * Plays the customer's audio. One hidden <audio> element per call, fed from the
 * session's remote MediaStream (SIP.js keeps adding tracks to the same stream).
 */
class RemoteAudio {
  private el: HTMLAudioElement | null = null;

  attach(stream: MediaStream | undefined): void {
    if (!stream || typeof document === "undefined") return;
    if (!this.el) {
      this.el = document.createElement("audio");
      this.el.autoplay = true;
      this.el.hidden = true;
      document.body.appendChild(this.el);
    }
    if (this.el.srcObject !== stream) this.el.srcObject = stream;
    void this.el.play().catch(() => undefined);
  }

  detach(): void {
    if (!this.el) return;
    try {
      this.el.pause();
      this.el.srcObject = null;
      this.el.remove();
    } catch {
      /* already gone */
    }
    this.el = null;
  }
}

class SessionCall implements SipCall {
  events: SipCallEvents = {};
  private muted = false;
  private audio = new RemoteAudio();
  private ended = false;
  /** Why the call ended, when the server said (set just before Terminated is handled). */
  protected endReason: string | undefined;

  constructor(
    protected readonly session: Session,
    private readonly S: typeof SessionStateEnum,
  ) {
    session.stateChange.addListener((state) => {
      if (state === S.Established) {
        this.attachAudio();
        this.events.onAnswered?.();
      } else if (state === S.Terminated) {
        // SIP.js reports Terminated before it hands us the rejecting response;
        // wait a tick so endReason can be filled in first.
        queueMicrotask(() => this.finish(this.endReason));
      }
    });
  }

  protected sdh(): Web.SessionDescriptionHandler | undefined {
    return this.session.sessionDescriptionHandler as Web.SessionDescriptionHandler | undefined;
  }

  protected attachAudio(): void {
    this.audio.attach(this.sdh()?.remoteMediaStream);
    // A fresh audio sender comes up unmuted; keep the person's choice.
    if (this.muted) this.sdh()?.enableSenderTracks(false);
  }

  protected finish(reason?: string): void {
    if (this.ended) return;
    this.ended = true;
    this.audio.detach();
    this.events.onEnded?.(reason);
  }

  hangUp(): void {
    const s = this.session;
    const S = this.S;
    const done = (p: Promise<unknown> | undefined): void => {
      void p?.catch(() => {
        // The state moved under us; make sure nothing is left behind.
        void s.dispose().catch(() => undefined);
      });
    };
    try {
      switch (s.state) {
        case S.Initial:
        case S.Establishing:
          if ("cancel" in s && typeof (s as Inviter).cancel === "function") done((s as Inviter).cancel());
          else if ("reject" in s && typeof (s as Invitation).reject === "function") done((s as Invitation).reject());
          break;
        case S.Established:
          done(s.bye());
          break;
        default:
          break; // Terminating / Terminated: already on its way out.
      }
    } catch {
      void s.dispose().catch(() => undefined);
    }
  }

  isMuted(): boolean {
    return this.muted;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.sdh()?.enableSenderTracks(!muted);
  }

  setRemoteAudio(enabled: boolean): boolean {
    const stream = this.sdh()?.remoteMediaStream;
    const tracks = stream?.getAudioTracks() ?? [];
    for (const t of tracks) t.enabled = enabled;
    return tracks.length > 0;
  }

  sendDigits(digits: string): void {
    const tones = digits.replace(/[^0-9A-D#*]/gi, "");
    if (!tones) return;
    try {
      this.sdh()?.sendDtmf(tones);
    } catch {
      /* no audio sender yet: nothing to send on */
    }
  }
}

class IncomingSessionCall extends SessionCall implements SipIncomingCall {
  readonly ref: string;
  readonly from: string;

  constructor(
    private readonly invitation: Invitation,
    S: typeof SessionStateEnum,
  ) {
    super(invitation, S);
    this.ref = callRefFromHeader(invitation.request.getHeader(VOICE_SIP_HEADER_CALL_ID));
    const id = invitation.remoteIdentity;
    this.from = callerFromIdentity(id.uri.user, id.displayName);
  }

  accept(): Promise<void> {
    return this.invitation.accept({ sessionDescriptionHandlerOptions: AUDIO_ONLY });
  }

  reject(): void {
    void this.invitation.reject({ statusCode: 486 }).catch(() => undefined);
  }
}

class OutgoingSessionCall extends SessionCall {
  constructor(
    private readonly inviter: Inviter,
    S: typeof SessionStateEnum,
  ) {
    super(inviter, S);
  }

  start(): void {
    const readRef = (msg: { getHeader(name: string): string | undefined }): void => {
      const ref = callRefFromHeader(msg.getHeader(VOICE_SIP_HEADER_CALL_ID));
      if (ref) this.events.onRef?.(ref);
    };
    this.inviter
      .invite({
        requestDelegate: {
          onProgress: (res) => {
            const code = res.message.statusCode ?? 0;
            if (code === 180 || code === 183) this.events.onRinging?.();
            // Early media (the real ring tone from the phone network).
            this.attachAudio();
            readRef(res.message);
          },
          onAccept: (res) => readRef(res.message),
          onReject: (res) => {
            const code = res.message.statusCode ?? 0;
            const busy = code === 486 || code === 600;
            this.endReason = busy ? "The line is busy." : code === 480 || code === 408 ? "No answer." : undefined;
          },
        },
      })
      .catch((err: unknown) => {
        this.finish(err instanceof Error ? err.message : undefined);
      });
  }
}

/** The real SIP.js phone. Loads sip.js on first use. */
export const createSipPhone: CreateSipPhone = async (token, events) => {
  const sip = await import("sip.js");
  const { UserAgent: UA, UserAgentState, Registerer: Reg, Inviter: Inv, SessionState, RegistererState } = sip;

  const uri = UA.makeURI(token.sip_uri);
  if (!uri) throw new Error("The phone server sent an address this browser can't use.");
  const domain = sipDomain(token.sip_uri);
  const target = UA.makeURI(`sip:${VOICE_OUTBOUND_EXTENSION}@${domain}`);
  if (!target) throw new Error("The phone server sent an address this browser can't use.");

  let stopping = false;

  const ua: UserAgent = new UA({
    uri,
    // The socket runs through a proxy that closes idle WebSockets after about
    // 100 seconds; a keep-alive every 30 seconds holds it open between calls.
    transportOptions: { server: token.wss_url, keepAliveInterval: 30 },
    authorizationUsername: token.username,
    authorizationPassword: token.password,
    sessionDescriptionHandlerFactoryOptions: { peerConnectionConfiguration: peerConnectionConfiguration(token) },
    logBuiltinEnabled: false,
    logLevel: "error",
    // inbox-voice.ts does its own reconnect backoff.
    reconnectionAttempts: 0,
    delegate: {
      onConnect: () => events.onConnected(),
      onDisconnect: (error) => {
        if (stopping) return;
        events.onDisconnected(error ?? new Error("Connection to the phone server closed."));
      },
      onInvite: (invitation) => events.onIncoming(new IncomingSessionCall(invitation, SessionState)),
    },
  });

  const registerer: Registerer = new Reg(ua);
  registerer.stateChange.addListener((state) => {
    if (state === RegistererState.Registered) events.onRegistration("registered");
    else if (state === RegistererState.Unregistered) events.onRegistration("unregistered");
  });

  const phone: SipPhone = {
    async connect() {
      if (ua.state === UserAgentState.Started) await ua.reconnect();
      else await ua.start();
    },
    async stop() {
      stopping = true;
      try {
        if (registerer.state === RegistererState.Registered) await registerer.unregister();
      } catch {
        /* best effort */
      }
      await ua.stop().catch(() => undefined);
    },
    isConnected: () => ua.isConnected(),
    async register() {
      await registerer.register({
        requestDelegate: {
          onReject: (res) => {
            const code = res.message.statusCode ?? 0;
            events.onRegistration("refused", `${code} ${res.message.reasonPhrase ?? ""}`.trim());
          },
        },
      });
    },
    async unregister() {
      if (registerer.state !== RegistererState.Registered) return;
      await registerer.unregister();
    },
    updateCredentials(fresh) {
      // SIP.js reads these lazily: the next digest challenge uses the new
      // password, the next call the new TURN credentials. Live calls are untouched.
      const cfg = ua.configuration;
      cfg.authorizationUsername = fresh.username;
      cfg.authorizationPassword = fresh.password;
      cfg.sessionDescriptionHandlerFactoryOptions = {
        peerConnectionConfiguration: peerConnectionConfiguration(fresh),
      };
    },
    call(opts) {
      const inviter = new Inv(ua, target, {
        extraHeaders: outboundHeaders(opts.to, opts.numberId),
        earlyMedia: true,
        sessionDescriptionHandlerOptions: AUDIO_ONLY,
      });
      const call = new OutgoingSessionCall(inviter, SessionState);
      // Start on the next tick so the store can set call.events first.
      queueMicrotask(() => call.start());
      return call;
    },
  };
  return phone;
};
