/**
 * Phone calls on the staff phone app: SWITCHED OFF.
 *
 * Calls now run through our own voice server (Asterisk) and are answered in
 * the suite in a computer browser (docs/specs/suite/16-voice-asterisk.md,
 * section 8). This app no longer starts the Twilio Voice SDK, registers for
 * calls or sets call presence. Every entry point below reports calls as
 * unavailable, so the call buttons stay hidden (they need status "ready") and
 * Settings shows CALLS_IN_SUITE_MESSAGE.
 *
 * The exports are kept so the screens compile unchanged until calling comes
 * back in a later build. `@twilio/voice-react-native-sdk` is still in
 * package.json (removing a native module needs a new app build): see README.
 *
 * Message push notifications do not go through this file and are unaffected.
 */
import { createStore, useStore } from "./store";

/** What staff see wherever a call would have been. */
export const CALLS_IN_SUITE_MESSAGE = "Calls are answered in the suite on a computer.";

export type VoiceStatus = "off" | "starting" | "ready" | "unavailable" | "error";

export interface IncomingInfo {
  from: string;
  ref: string;
}

export interface ActiveInfo {
  direction: "in" | "out";
  who: string;
  state: "connecting" | "ringing" | "open" | "reconnecting";
  startedAt: number | null;
  muted: boolean;
  speaker: boolean;
}

interface VoiceState {
  status: VoiceStatus;
  message: string | null;
  available: boolean;
  canAnswer: boolean;
  canCall: boolean;
  incoming: IncomingInfo | null;
  active: ActiveInfo | null;
  /** One-off message for the person. */
  notice: string | null;
}

export const voiceStore = createStore<VoiceState>({
  status: "off",
  message: null,
  available: false,
  canAnswer: false,
  canCall: false,
  incoming: null,
  active: null,
  notice: null,
});
export function useVoice<S>(select: (s: VoiceState) => S): S {
  return useStore(voiceStore, select);
}

const set = voiceStore.set;

/** Formerly: hand PushKit to the Twilio SDK at launch. Now does nothing. */
export function bootVoiceEarly(): void {
  /* calls are switched off on the phone app */
}

/** Remembers what the person may do, and reports calls as unavailable. Contacts nothing. */
export async function startVoice(caps: { canAnswer: boolean; canCall: boolean }): Promise<void> {
  const any = caps.canAnswer || caps.canCall;
  set({
    canAnswer: caps.canAnswer,
    canCall: caps.canCall,
    available: false,
    status: any ? "unavailable" : "off",
    message: any ? CALLS_IN_SUITE_MESSAGE : null,
  });
}

/** Sign-out. Nothing to undo; just reset the store. */
export async function stopVoice(): Promise<void> {
  set({ status: "off", canAnswer: false, canCall: false, available: false, incoming: null, active: null, message: null });
}

export async function setAvailable(_available: boolean): Promise<void> {
  throw new Error(CALLS_IN_SUITE_MESSAGE);
}

export async function acceptIncoming(): Promise<void> {
  set({ incoming: null });
}

export async function declineIncoming(): Promise<void> {
  set({ incoming: null });
}

export async function startCall(_opts: { to: string; numberId: string; who: string }): Promise<void> {
  throw new Error(CALLS_IN_SUITE_MESSAGE);
}

export async function toggleMute(): Promise<void> {
  /* no calls on the phone app */
}

export async function toggleSpeaker(): Promise<void> {
  /* no calls on the phone app */
}

export async function hangUp(): Promise<void> {
  set({ active: null });
}

export function clearNotice(): void {
  set({ notice: null });
}
