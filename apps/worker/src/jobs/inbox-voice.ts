/**
 * Voice background jobs for the unified inbox (suite spec 16, section 10).
 *
 *   processPendingRecordings – transcribe and summarise stored recordings
 *     (when a provider is configured). Recordings arrive already uploaded by
 *     the voice bridge, so there is no download step.
 *   failStalePendingRecordings – a recording row still "pending" after 24
 *     hours (the bridge never finished its upload) is marked failed (rule 17).
 *   sendMissedCallFollowups  – WhatsApp template to callers we missed.
 *   createVoiceBridgeHealthCheck – every 5 minutes, is the voice server up?
 *     One Telegram alert to the owner when it goes down, one when it is back.
 *
 * All are safe to run every tick: they no-op when their providers are not
 * configured.
 */
import { and, eq, gte, inArray, isNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import { customer, inboxCall, inboxConversation, inboxMessage, inboxPhoneNumber, inboxRecording, type DbClient } from "@ms/db";
import {
  InboxSendError,
  findOrOpenConversation,
  metaConfigFromEnv,
  publishInboxEvent,
  sendFromConversation,
  signVoiceRequest,
  signalFor,
} from "@ms/domain";
import { BridgeHealthResponse } from "@ms/shared";
import { recordingStoreFromEnv, type RecordingStore } from "./inbox-recording-store.js";

export interface JobLogger {
  info: (obj: object, msg?: string) => void;
  warn: (obj: object, msg?: string) => void;
  error: (obj: object, msg?: string) => void;
}

// ── Pluggable providers ──────────────────────────────────────────────────────

export interface Transcriber {
  /** Plain-text transcript. For 2-channel audio, channel 1 = customer leg, 2 = staff leg. */
  transcribe(bytes: Buffer, opts: { channels: number | null; contentType: string }): Promise<string>;
}

export interface CallSummary {
  summary: string;
  call_reason: string;
  action_items: string[];
  sentiment: string;
}

export interface Summariser {
  summariseCall(transcript: string): Promise<CallSummary>;
}

/**
 * No real transcription provider is wired yet: returns null (recordings stay
 * at "stored") unless TRANSCRIBE_PROVIDER is set, in which case it warns that
 * the provider still needs implementing. Inject a Transcriber to enable.
 */
export function transcriberFromEnv(env: NodeJS.ProcessEnv = process.env, logger?: JobLogger): Transcriber | null {
  if (!env.TRANSCRIBE_PROVIDER) return null;
  logger?.warn({ provider: env.TRANSCRIBE_PROVIDER }, "TRANSCRIBE_PROVIDER set but no transcriber is implemented");
  return null;
}

export interface RecordingJobDeps {
  store?: RecordingStore | null;
  transcriber?: Transcriber | null;
  /** The lead's Claude summariser. Ignored when LLM_API_KEY is unset and none is injected. */
  summariser?: Summariser | null;
  now?: Date;
  batchSize?: number;
}

const MAX_ATTEMPTS = 5;

type RecordingRow = typeof inboxRecording.$inferSelect;

/** The audio type of a stored recording, from its key (new ones are WAV; the Twilio era's were MP3). */
export function recordingContentType(storageKey: string | null | undefined): string {
  return /\.wav$/i.test(storageKey ?? "") ? "audio/wav" : "audio/mpeg";
}

export async function publishProcessed(db: DbClient, rec: RecordingRow): Promise<void> {
  const [row] = await db
    .select({ conv: inboxConversation })
    .from(inboxCall)
    .innerJoin(inboxConversation, eq(inboxConversation.id, inboxCall.conversationId))
    .where(eq(inboxCall.id, rec.callId));
  if (row) await publishInboxEvent(db, signalFor("recording.processed", row.conv, rec.id));
}

/**
 * Advance recordings through stored → transcribed → summarised.
 * Returns how many recordings moved forward at least one step.
 */
export async function processPendingRecordings(
  db: DbClient,
  logger: JobLogger,
  deps: RecordingJobDeps = {},
): Promise<number> {
  const store = deps.store !== undefined ? deps.store : recordingStoreFromEnv();
  const transcriber = deps.transcriber !== undefined ? deps.transcriber : transcriberFromEnv(process.env, logger);
  const summariser = deps.summariser !== undefined ? deps.summariser : null;
  const now = deps.now ?? new Date();

  const wanted: SQL[] = [];
  if (store && transcriber) wanted.push(eq(inboxRecording.status, "stored"));
  if (summariser) wanted.push(eq(inboxRecording.status, "transcribed"));
  if (wanted.length === 0) return 0;

  const rows = await db
    .select()
    .from(inboxRecording)
    .where(and(lt(inboxRecording.attempts, MAX_ATTEMPTS), or(...wanted)))
    .orderBy(inboxRecording.createdAt)
    .limit(deps.batchSize ?? 10);

  let advanced = 0;
  for (const original of rows) {
    let rec = original;
    let moved = false;
    try {
      // 1. Transcribe.
      if (rec.status === "stored" && transcriber && store) {
        const bytes = await store.get(rec.storageKey!);
        const transcript = await transcriber.transcribe(bytes, {
          channels: rec.channels,
          contentType: recordingContentType(rec.storageKey),
        });
        [rec] = (await db
          .update(inboxRecording)
          .set({ transcript, status: "transcribed", lastError: null, processedAt: now })
          .where(eq(inboxRecording.id, rec.id))
          .returning()) as [RecordingRow];
        moved = true;
      }

      // 2. Summarise.
      if (rec.status === "transcribed" && summariser && rec.transcript) {
        const summary = await summariser.summariseCall(rec.transcript);
        [rec] = (await db
          .update(inboxRecording)
          .set({ summaryJson: summary, status: "summarised", lastError: null, processedAt: now })
          .where(eq(inboxRecording.id, rec.id))
          .returning()) as [RecordingRow];
        moved = true;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const attempts = rec.attempts + 1;
      logger.warn({ err, recordingId: rec.id, status: rec.status, attempts }, "recording processing failed");
      // Later stages keep their status; only the attempt count and the error change.
      await db.update(inboxRecording).set({ attempts, lastError: message.slice(0, 1000) }).where(eq(inboxRecording.id, rec.id));
    }
    if (moved) {
      advanced++;
      await publishProcessed(db, rec);
    }
  }
  return advanced;
}

// ── Stale uploads (rule 17) ──────────────────────────────────────────────────

/** A recording the bridge has not finished uploading after this long is given up on. */
export const STALE_PENDING_MS = 24 * 60 * 60 * 1000;

/**
 * Mark recordings still "pending" after 24 hours as failed. The API still
 * accepts a late "stored" from the bridge (which retries for 7 days), so a
 * failed row can come back. Returns how many rows were marked.
 */
export async function failStalePendingRecordings(
  db: DbClient,
  logger: JobLogger,
  opts: { now?: Date } = {},
): Promise<number> {
  const now = opts.now ?? new Date();
  const rows = await db
    .update(inboxRecording)
    .set({ status: "failed", lastError: "upload not finished within 24 hours" })
    .where(and(eq(inboxRecording.status, "pending"), lt(inboxRecording.createdAt, new Date(now.getTime() - STALE_PENDING_MS))))
    .returning();
  for (const rec of rows) {
    logger.warn({ recordingId: rec.id, callId: rec.callId }, "recording upload never finished; marked failed");
    await publishProcessed(db, rec);
  }
  return rows.length;
}

// ── Voice server health ──────────────────────────────────────────────────────

/** Alert after this many failed checks in a row. */
const HEALTH_FAILURES_BEFORE_ALERT = 2;
const HEALTH_TIMEOUT_MS = 10_000;
const TELEGRAM_MARKDOWN_RE = /[_*`[\]]/g;

export interface VoiceBridgeHealthDeps {
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  /** Sends one message to the owner (Telegram in production). */
  notify: (text: string) => Promise<void>;
}

export type VoiceBridgeHealthResult = "not_configured" | "healthy" | "unhealthy" | "alerted_down" | "alerted_up";

/**
 * A health check with its own memory: call the returned function every 5
 * minutes. After 2 failures in a row it sends one "down" message; when the
 * bridge answers healthy again it sends one "back" message. Nothing in
 * between, so no alert spam. A no-op when VOICE_BRIDGE_URL is not set.
 * If a message fails to send, the state is not changed, so it is tried again
 * on the next check.
 */
export function createVoiceBridgeHealthCheck(logger: JobLogger, deps: VoiceBridgeHealthDeps) {
  let failures = 0;
  let down = false;
  return async function checkVoiceBridgeHealth(): Promise<VoiceBridgeHealthResult> {
    const env = deps.env ?? process.env;
    const base = env.VOICE_BRIDGE_URL?.trim().replace(/\/+$/, "");
    if (!base) return "not_configured";
    const secret = env.VOICE_BRIDGE_SECRET?.trim();

    let healthy = false;
    let detail = "";
    try {
      const res = await (deps.fetchFn ?? fetch)(`${base}/health`, {
        headers: secret ? signVoiceRequest(secret, "") : {},
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      if (!res.ok) {
        detail = `answered ${res.status}`;
      } else {
        const body = BridgeHealthResponse.safeParse(await res.json().catch(() => null));
        healthy = body.success && body.data.ok;
        if (!healthy) {
          detail = body.success
            ? `asterisk ${body.data.asterisk === false ? "down" : "up"}, trunk ${body.data.trunk === false ? "down" : "up"}`
            : "unreadable answer";
        }
      }
    } catch (err) {
      detail = err instanceof Error ? err.message : String(err);
    }

    if (healthy) {
      failures = 0;
      if (!down) return "healthy";
      try {
        await deps.notify("Phone line: the voice server is answering again. Calls are getting through.");
        down = false;
        logger.info({}, "voice bridge recovered; owner told");
        return "alerted_up";
      } catch (err) {
        logger.warn({ err }, "voice bridge recovered but the alert could not be sent");
        return "healthy";
      }
    }

    failures++;
    logger.warn({ failures, detail }, "voice bridge health check failed");
    if (down || failures < HEALTH_FAILURES_BEFORE_ALERT) return "unhealthy";
    // Telegram reads the message as Markdown: keep its special characters out of the detail.
    const safeDetail = detail.replace(TELEGRAM_MARKDOWN_RE, " ").slice(0, 120);
    try {
      await deps.notify(
        `Phone line alert: the voice server is not answering (${safeDetail}). Callers may not get through until it is back.`,
      );
      down = true;
      return "alerted_down";
    } catch (err) {
      logger.warn({ err }, "voice bridge is down but the alert could not be sent");
      return "unhealthy";
    }
  };
}

// ── Missed-call follow-up ────────────────────────────────────────────────────

const FOLLOWUP_WINDOW_MS = 6 * 60 * 60 * 1000;
const FOLLOWUP_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const FOLLOWUP_MAX_TRIES = 3;
/** Calls with no final status callback are treated as over after this long. */
const STALE_CALL_MS = 15 * 60 * 1000;
export const MISSED_CALL_TEMPLATE = "missed_call_followup";

export function firstNameOrThere(name: string | null | undefined): string {
  const first = name?.trim().split(/\s+/)[0];
  return first ? first : "there";
}

/**
 * WhatsApp the callers we missed (missed / voicemail / after_hours, inbound,
 * never answered, within the last 6h). At-most-once: each call is claimed by
 * setting followup_sent_at before sending and the claim is never released.
 * Skipped when the customer already had a follow-up in the last 6h or staff
 * have messaged them since the call.
 */
export async function sendMissedCallFollowups(
  db: DbClient,
  logger: JobLogger,
  opts: { now?: Date; batchSize?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<number> {
  const env = opts.env ?? process.env;
  const cfg = metaConfigFromEnv(env);
  if (!cfg) return 0;
  const now = opts.now ?? new Date();
  const language = env.INBOX_TEMPLATE_LANGUAGE || "en";

  const calls = await db
    .select({
      call: inboxCall,
      channels: inboxPhoneNumber.channels,
      waPhoneNumberId: inboxPhoneNumber.waPhoneNumberId,
      fallbackId: inboxPhoneNumber.waFallbackNumberId,
      customerName: customer.name,
    })
    .from(inboxCall)
    // Only phone lines take calls; a Page or Instagram account never sends a follow-up.
    .innerJoin(inboxPhoneNumber, and(eq(inboxPhoneNumber.id, inboxCall.phoneNumberId), eq(inboxPhoneNumber.kind, "phone")))
    .innerJoin(customer, eq(customer.id, inboxCall.customerId))
    .where(
      and(
        eq(inboxCall.direction, "in"),
        inArray(inboxCall.outcome, ["missed", "voicemail", "after_hours"]),
        isNull(inboxCall.followupSentAt),
        // A call someone picked up is never "missed", whatever the callbacks said.
        isNull(inboxCall.answeredAt),
        gte(inboxCall.startedAt, new Date(now.getTime() - FOLLOWUP_WINDOW_MS)),
        // Wait until the caller has hung up (or the call is clearly over).
        or(sql`${inboxCall.endedAt} is not null`, lt(inboxCall.startedAt, new Date(now.getTime() - STALE_CALL_MS))),
      ),
    )
    .orderBy(inboxCall.startedAt)
    .limit(opts.batchSize ?? 20);

  let sent = 0;
  for (const row of calls) {
    const { call } = row;
    const [claimed] = await db
      .update(inboxCall)
      .set({ followupSentAt: now })
      .where(and(eq(inboxCall.id, call.id), isNull(inboxCall.followupSentAt)))
      .returning({ id: inboxCall.id });
    if (!claimed) continue;

    // One follow-up per customer per 6 hours, and none if staff already replied.
    const since = new Date(now.getTime() - FOLLOWUP_COOLDOWN_MS);
    const [recentFollowup] = await db
      .select({ id: inboxCall.id })
      .from(inboxCall)
      .where(and(eq(inboxCall.customerId, call.customerId), ne(inboxCall.id, call.id), gte(inboxCall.followupSentAt, since)))
      .limit(1);
    const [staffReply] = await db
      .select({ id: inboxMessage.id })
      .from(inboxMessage)
      .innerJoin(inboxConversation, eq(inboxConversation.id, inboxMessage.conversationId))
      .where(
        and(
          eq(inboxConversation.customerId, call.customerId),
          eq(inboxMessage.direction, "out"),
          ne(inboxMessage.status, "failed"),
          gte(inboxMessage.createdAt, call.startedAt),
        ),
      )
      .limit(1);
    if (recentFollowup || staffReply) {
      logger.info({ callId: call.id }, "missed-call follow-up skipped: already contacted");
      continue;
    }

    let conversationId: string | null = null;
    try {
      if (row.channels !== "voice" && row.waPhoneNumberId) {
        conversationId = call.conversationId;
      } else if (row.fallbackId) {
        // The fallback must be a WhatsApp phone line too, never a Page.
        const [fallback] = await db
          .select({ id: inboxPhoneNumber.id })
          .from(inboxPhoneNumber)
          .where(and(eq(inboxPhoneNumber.id, row.fallbackId), eq(inboxPhoneNumber.kind, "phone")));
        if (fallback) {
          const { conversation } = await findOrOpenConversation(db, call.customerId, fallback.id, now);
          conversationId = conversation.id;
        }
      }
      if (!conversationId) {
        logger.info({ callId: call.id }, "missed-call follow-up skipped: no WhatsApp number to send from");
        continue;
      }
      const msg = await sendFromConversation(
        db,
        cfg,
        {
          conversationId,
          userId: null,
          content: {
            type: "template",
            name: MISSED_CALL_TEMPLATE,
            language,
            bodyParams: [firstNameOrThere(row.customerName)],
          },
        },
        now,
      );
      if (msg.status === "failed") {
        // Retry only when it certainly did not go out (never when unconfirmed,
        // which could double-send), and at most FOLLOWUP_MAX_TRIES times.
        const retryable = (msg.payload as { retryable?: boolean } | null)?.retryable === true;
        const [tries] = await db
          .select({ n: sql<number>`count(*)::int` })
          .from(inboxMessage)
          .where(
            and(
              eq(inboxMessage.conversationId, conversationId),
              eq(inboxMessage.templateName, MISSED_CALL_TEMPLATE),
              eq(inboxMessage.status, "failed"),
              gte(inboxMessage.createdAt, call.startedAt),
            ),
          );
        if (retryable && (tries?.n ?? 0) < FOLLOWUP_MAX_TRIES) {
          await db.update(inboxCall).set({ followupSentAt: null }).where(eq(inboxCall.id, call.id));
          logger.warn({ callId: call.id, error: msg.errorMessage }, "missed-call follow-up not sent; will retry");
        } else {
          logger.warn({ callId: call.id, messageId: msg.id, error: msg.errorMessage }, "missed-call follow-up failed");
        }
      } else {
        sent++;
      }
    } catch (err) {
      if (err instanceof InboxSendError) {
        // Not retryable (template not approved, no WhatsApp, …): keep the claim so it doesn't loop.
        logger.warn({ callId: call.id, code: err.code, err: err.message }, "missed-call follow-up not sent");
      } else {
        // At most once: the send may already have reached Meta before this
        // error, so the claim is never released (no double messages).
        logger.error({ err, callId: call.id }, "missed-call follow-up error; not retried");
      }
    }
  }
  return sent;
}
