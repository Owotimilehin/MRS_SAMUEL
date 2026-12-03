/**
 * The contract between the suite API and the voice bridge (apps/voice-bridge),
 * the service that drives Asterisk on the voice server.
 *
 * Spec: docs/specs/suite/16-voice-asterisk.md, sections 5.1 to 5.3.
 *
 * Types and zod schemas only. No Node-only imports: this file ships to the
 * browser too (the admin app bundles @ms/shared).
 *
 * Wire format: JSON. Request bodies use snake_case (like the rest of the API);
 * a CallPlan uses the camelCase shown here.
 */
import { z } from "zod";

// ── Signing (both directions) ────────────────────────────────────────────────
//
// x-ms-signature = lowercase hex of HMAC-SHA256(VOICE_BRIDGE_SECRET,
//   `${timestamp}.${rawBody}`), where timestamp is the Unix-seconds string sent
//   in x-ms-timestamp and rawBody is the exact body bytes ("" for a GET).
// Reject when |now - timestamp| > VOICE_SIGNATURE_TOLERANCE_S or on mismatch.

export const VOICE_TIMESTAMP_HEADER = "x-ms-timestamp";
export const VOICE_SIGNATURE_HEADER = "x-ms-signature";
export const VOICE_SIGNATURE_TOLERANCE_S = 300;

/** SIP headers the bridge and the browser phone exchange. */
export const VOICE_SIP_HEADER_CALL_ID = "X-MS-Call-Id";
export const VOICE_SIP_HEADER_TO = "X-MS-To";
export const VOICE_SIP_HEADER_NUMBER_ID = "X-MS-Number-Id";

/** The extension a staff browser dials to place a call (the target is in X-MS-To). */
export const VOICE_OUTBOUND_EXTENSION = "call";

/** A staff member's SIP endpoint name on the voice server. */
export function voiceEndpointFor(userId: string): string {
  return `u-${userId}`;
}

/** The user id behind a SIP endpoint name, or null if it is not one of ours. */
export function userIdFromVoiceEndpoint(endpoint: string | null | undefined): string | null {
  const m = /^u-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(endpoint ?? "");
  return m ? m[1]!.toLowerCase() : null;
}

/** Outbound calls may only go to Nigerian numbers: +234 and ten digits. */
export const NIGERIAN_E164_RE = /^\+234\d{10}$/;

// ── Prompts ──────────────────────────────────────────────────────────────────

/**
 * Built-in spoken prompts. Each has an audio file on the voice server
 * (infra/pbx/sounds/ms-<id with dashes>.wav). The text is what the file says.
 */
export const VOICE_PROMPT_TEXT = {
  recording_notice: "This call may be recorded for quality and training.",
  after_hours:
    "Thank you for calling. We are closed right now. Please leave a message after the tone and we will get back to you.",
  voicemail: "Sorry, no one is available to take your call. Please leave a message after the tone.",
  leave_message: "Please leave a message after the tone.",
  not_an_option: "Sorry, that is not an option.",
  hold_transfer: "Please hold while we transfer your call.",
  trouble: "Sorry, we are having trouble right now. Please try again later.",
  not_in_service: "Sorry, this number is not in service. Goodbye.",
  withheld:
    "Sorry, we cannot take calls from withheld numbers. Please call again with your number shown. Goodbye.",
  call_not_allowed: "Sorry, this call is not allowed.",
  menu_default: "Please hold while we connect you.",
} as const;

export type VoicePromptId = keyof typeof VOICE_PROMPT_TEXT;
export const VOICE_PROMPTS = Object.keys(VOICE_PROMPT_TEXT) as [VoicePromptId, ...VoicePromptId[]];

/** The sound file name (no extension) for a prompt on the voice server. */
export function voicePromptFile(id: VoicePromptId): string {
  return `ms-${id.replace(/_/g, "-")}`;
}

// ── Call plan ────────────────────────────────────────────────────────────────

/**
 * One thing to play. `url` (a short-lived signed link to an uploaded greeting)
 * wins when present; `cacheKey` is its storage key, which the bridge caches the
 * converted file under. Without a url, or if the download fails, the built-in
 * `prompt` plays.
 */
export const VoiceAudio = z.object({
  prompt: z.enum(VOICE_PROMPTS),
  url: z.string().url().optional(),
  cacheKey: z.string().min(1).max(500).optional(),
});
export type VoiceAudio = z.infer<typeof VoiceAudio>;

const uuid = z.string().uuid();
const e164 = z.string().regex(/^\+\d{8,15}$/);

export const CallStep = z.discriminatedUnion("do", [
  /** Play one prompt, then go on to the next step. */
  z.object({ do: z.literal("play"), audio: VoiceAudio }),
  /** Play, wait up to timeoutS for one key, then POST /menu. Ends the plan. */
  z.object({
    do: z.literal("gather"),
    audio: VoiceAudio,
    timeoutS: z.number().int().min(1).max(60),
    attempt: z.number().int().min(1),
  }),
  /** Ring these staff at once; first to answer wins. Then POST /ring-result. Ends the plan. */
  z.object({
    do: z.literal("ring"),
    userIds: z.array(uuid).max(10),
    timeoutS: z.number().int().min(1).max(120),
    record: z.boolean(),
  }),
  /**
   * Outbound: call toE164 over the trunk showing callerE164. `notice` plays to
   * the customer when they answer, before they are connected. Then POST
   * /ring-result. Ends the plan.
   */
  z.object({
    do: z.literal("dial"),
    toE164: e164,
    callerE164: e164,
    timeoutS: z.number().int().min(1).max(120),
    record: z.boolean(),
    notice: VoiceAudio.optional(),
  }),
  /** Play, beep, record the caller up to maxS seconds, upload as a voicemail, hang up. Ends the plan. */
  z.object({ do: z.literal("voicemail"), audio: VoiceAudio, maxS: z.number().int().min(1).max(600) }),
  z.object({ do: z.literal("hangup") }),
]);
export type CallStep = z.infer<typeof CallStep>;

/**
 * What the bridge should do next with a call.
 *  - msCallId: our inbox_call.id (null only when no call row could be made).
 *  - maxConcurrent: the business number's limit on calls at once (null = no limit).
 *  - steps: run in order. An empty list after an answered ring/dial means
 *    "stay connected until someone hangs up".
 */
export const CallPlan = z.object({
  msCallId: uuid.nullable(),
  maxConcurrent: z.number().int().positive().nullable().optional(),
  steps: z.array(CallStep).max(20),
});
export type CallPlan = z.infer<typeof CallPlan>;

// ── Bridge → API (POST /v1/voice/*) ──────────────────────────────────────────

/** Asterisk's linkedid for the call: our inbox_call.provider_call_id. */
const providerCallId = z.string().min(1).max(120);

export const VoiceIncomingBody = z.object({
  call_id: providerCallId,
  /** The caller's number as the trunk sent it ("" or "anonymous" when withheld). */
  from: z.string().max(80),
  /** The called number as the trunk sent it. */
  to: z.string().max(80),
  caller_name: z.string().max(200).nullish(),
  /** True for a voicemail Asterisk took by itself while the bridge was down. */
  fallback: z.boolean().optional(),
});
export type VoiceIncomingBody = z.infer<typeof VoiceIncomingBody>;

export const VoiceMenuBody = z.object({
  ms_call_id: uuid,
  /** The key pressed; absent when the wait ran out. */
  digits: z.string().max(4).nullish(),
  attempt: z.number().int().min(1),
});
export type VoiceMenuBody = z.infer<typeof VoiceMenuBody>;

export const VoiceRingResultBody = z.object({
  ms_call_id: uuid,
  result: z.enum(["answered", "no_answer", "failed"]),
  /** Inbound: the staff member whose browser answered. */
  answered_by_user_id: uuid.nullish(),
  /** ISO time the call was answered. */
  answered_at: z.string().datetime().nullish(),
});
export type VoiceRingResultBody = z.infer<typeof VoiceRingResultBody>;

export const VoiceOutboundBody = z.object({
  call_id: providerCallId,
  /** From the SIP login the browser authenticated with; never from a header. */
  user_id: uuid,
  /** A customer id or a phone number (the browser's X-MS-To header). */
  to: z.string().min(1).max(80),
  /** The business number to call from (the browser's X-MS-Number-Id header). */
  number_id: z.string().max(80),
});
export type VoiceOutboundBody = z.infer<typeof VoiceOutboundBody>;

export const VoiceRecordingKind = z.enum(["call", "voicemail"]);
export type VoiceRecordingKind = z.infer<typeof VoiceRecordingKind>;

export const VoiceRecordingUploadUrlBody = z.object({
  ms_call_id: uuid,
  /** "<linkedid>:<kind>:<n>", n from 1. Our inbox_recording.provider_recording_id. */
  recording_id: z.string().min(1).max(200),
  kind: VoiceRecordingKind,
  duration_s: z.number().int().min(0),
  channels: z.union([z.literal(1), z.literal(2)]),
  content_type: z.literal("audio/wav"),
});
export type VoiceRecordingUploadUrlBody = z.infer<typeof VoiceRecordingUploadUrlBody>;

export const VoiceRecordingUploadUrlResponse = z.object({
  /** A signed PUT link, valid 15 minutes. Send the file with the same content type. */
  upload_url: z.string().url(),
  storage_key: z.string().min(1),
});
export type VoiceRecordingUploadUrlResponse = z.infer<typeof VoiceRecordingUploadUrlResponse>;

export const VoiceRecordingStoredBody = z.object({ recording_id: z.string().min(1).max(200) });
export type VoiceRecordingStoredBody = z.infer<typeof VoiceRecordingStoredBody>;

export const VoiceEndedBody = z.object({
  call_id: providerCallId,
  duration_s: z.number().int().min(0),
  /** Asterisk's hang-up cause text, for the log only. */
  cause: z.string().max(120).nullish(),
});
export type VoiceEndedBody = z.infer<typeof VoiceEndedBody>;

// ── API → bridge (<VOICE_BRIDGE_URL>/*) ──────────────────────────────────────

export const BridgeCredentialsBody = z.object({
  user_id: uuid,
  /** False for someone who may only place calls: their login is never rung. */
  can_answer: z.boolean(),
});
export type BridgeCredentialsBody = z.infer<typeof BridgeCredentialsBody>;

export const BridgeCredentialsResponse = z.object({
  username: z.string().min(1),
  password: z.string().min(16),
  /** ISO time the login stops working. */
  expires_at: z.string().datetime(),
});
export type BridgeCredentialsResponse = z.infer<typeof BridgeCredentialsResponse>;

/** POST /calls/:callId/redirect — :callId is the provider_call_id. */
export const BridgeRedirectBody = z.object({ plan: CallPlan });
export type BridgeRedirectBody = z.infer<typeof BridgeRedirectBody>;

export const BridgeHealthResponse = z.object({
  ok: z.boolean(),
  /** Present only for signed callers. */
  asterisk: z.boolean().optional(),
  trunk: z.boolean().optional(),
  calls: z.number().int().min(0).optional(),
});
export type BridgeHealthResponse = z.infer<typeof BridgeHealthResponse>;

// ── Staff token (GET /v1/inbox/voice/token) ──────────────────────────────────

export interface VoiceTokenData {
  provider: "asterisk";
  wss_url: string;
  sip_uri: string;
  username: string;
  password: string;
  /** Seconds until the login stops working. */
  ttl: number;
  ice_servers: { urls: string[]; username: string; credential: string }[];
}

export interface VoiceStatusData {
  configured: boolean;
  provider: "asterisk";
}
