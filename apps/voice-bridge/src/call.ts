/**
 * The state of one live call, and a small way to wait for its events.
 *
 * Terms used across the bridge:
 *  - primary: the channel that started the call. Inbound: the customer's
 *    channel from the trunk. Outbound: the staff browser's channel.
 *  - peer: the leg connected to the primary in the mixing bridge. Inbound:
 *    the staff member who answered. Outbound: the customer's trunk leg.
 *  - key: the provider call id we report to the API (`call_id`). It is the
 *    primary channel's id, which is also Asterisk's linkedid for the call,
 *    because every other leg is created with the primary as its originator.
 */
import type { CallPlan } from "@ms/shared";
import type { AriEvent } from "./ari.js";

export type CallEvent = AriEvent | { type: "_Redirect" };

export type WaitResult<T> =
  | { kind: "event"; value: T }
  | { kind: "timeout" }
  | { kind: "gone" }
  | { kind: "cancelled" };

export interface Waiter<T> {
  result: Promise<WaitResult<T>>;
  cancel(): void;
}

export interface ActiveRecording {
  /** "<linkedid>:call:<n>" */
  id: string;
  customerName: string;
  staffName: string;
  snoopIds: string[];
}

export function isEndEvent(e: CallEvent): e is Extract<AriEvent, { channel: unknown }> {
  return e.type === "StasisEnd" || e.type === "ChannelDestroyed" || e.type === "ChannelHangupRequest";
}

export class Call {
  readonly key: string;
  readonly direction: "inbound" | "outbound";
  readonly primary: string;
  /** Inbound: the caller's number as the trunk sent it. */
  readonly from: string;
  /** Inbound: the called number as the trunk sent it. */
  readonly to: string;
  readonly callerName: string;
  readonly startedAt: number;

  msCallId: string | null = null;
  /** Outbound: the staff member who placed the call. */
  userId: string | null = null;
  primaryAnswered = false;
  phase: "running" | "ringing" | "bridged" = "running";
  gone = false;
  goneCause: string | null = null;
  finished = false;

  bridgeId: string | null = null;
  peer: string | null = null;
  peerUserId: string | null = null;
  /** While ringing: leg channel id → user id, for legs not yet ended. */
  ringLegs: Map<string, string> | null = null;
  /** Every extra channel made for this call (ring legs, the dialled leg). */
  readonly extraChannels = new Set<string>();
  /** Channels of this call that have hung up. */
  readonly endedChannels = new Set<string>();

  recording: ActiveRecording | null = null;
  readonly seq = { call: 0, voicemail: 0 };
  pendingRedirect: CallPlan | null = null;

  private listeners = new Set<(e: CallEvent) => void>();
  private goneListeners = new Set<() => void>();
  readonly gonePromise: Promise<void>;
  private resolveGone!: () => void;

  constructor(o: {
    key: string;
    direction: "inbound" | "outbound";
    primary: string;
    from?: string;
    to?: string;
    callerName?: string;
    now: number;
  }) {
    this.key = o.key;
    this.direction = o.direction;
    this.primary = o.primary;
    this.from = o.from ?? "";
    this.to = o.to ?? "";
    this.callerName = o.callerName ?? "";
    this.startedAt = o.now;
    this.gonePromise = new Promise((r) => (this.resolveGone = r));
  }

  deliver(e: CallEvent): void {
    if (isEndEvent(e)) this.endedChannels.add(e.channel.id);
    for (const l of [...this.listeners]) l(e);
  }

  markGone(cause: string | null): void {
    if (this.gone) return;
    this.gone = true;
    this.goneCause = cause;
    this.resolveGone();
    for (const l of [...this.goneListeners]) l();
  }

  isEnded(channelId: string | null): boolean {
    return !!channelId && this.endedChannels.has(channelId);
  }

  /**
   * Wait for the first event `match` maps to a value (undefined = keep
   * waiting), the timeout, or the primary hanging up. Registers at once, so
   * start the wait *before* the command whose event you expect.
   */
  wait<T>(match: (e: CallEvent) => T | undefined, timeoutMs?: number): Waiter<T> {
    let cancel: () => void = () => undefined;
    const result = new Promise<WaitResult<T>>((resolve) => {
      if (this.gone) {
        resolve({ kind: "gone" });
        return;
      }
      let timer: NodeJS.Timeout | undefined;
      const done = (r: WaitResult<T>): void => {
        if (timer) clearTimeout(timer);
        this.listeners.delete(listener);
        this.goneListeners.delete(onGone);
        resolve(r);
      };
      const listener = (e: CallEvent): void => {
        const v = match(e);
        if (v !== undefined) done({ kind: "event", value: v });
      };
      const onGone = (): void => done({ kind: "gone" });
      this.listeners.add(listener);
      this.goneListeners.add(onGone);
      if (timeoutMs !== undefined) timer = setTimeout(() => done({ kind: "timeout" }), timeoutMs);
      cancel = () => done({ kind: "cancelled" });
    });
    return { result, cancel: () => cancel() };
  }

  waitFor<T>(match: (e: CallEvent) => T | undefined, timeoutMs?: number): Promise<WaitResult<T>> {
    return this.wait(match, timeoutMs).result;
  }
}
