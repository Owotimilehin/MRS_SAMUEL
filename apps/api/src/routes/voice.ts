/**
 * Phone calls for the unified inbox: PressOne carries the call, our own
 * Asterisk voice server connects it to staff browsers (suite spec 16).
 *
 * Two routers:
 *   voiceWebhookRoutes(db) – the voice bridge's requests, HMAC-signed. Mount at /v1/voice.
 *   voiceAppRoutes(db)     – staff, authenticated. Mount at /v1/inbox/voice.
 *
 * The bridge asks "what next?" at each step of a call and gets back a short
 * call plan (packages/shared/src/voice.ts). The decisions here (hours, menu,
 * who rings, voicemail) and the database writes are the ones the Twilio
 * webhooks made before; that code is in git history at 785183b.
 *
 * Every bridge request is signed (spec 5.1; 403 otherwise), logged to
 * inbox_webhook_event with source 'asterisk', validated with the contract's
 * zod schemas, and idempotent: the bridge retries.
 *
 * Missed-call / after-hours WhatsApp follow-ups are NOT sent here; the worker
 * picks them up (apps/worker/src/jobs/inbox-voice.ts).
 */
import crypto from "node:crypto";
import { bodyLimit } from "hono/body-limit";
import { Hono, type Context } from "hono";
import { and, asc, eq, gte, inArray, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import {
  adminUser,
  customer,
  inboxCall,
  inboxConversation,
  inboxHoliday,
  inboxHoursProfile,
  inboxHoursRule,
  inboxIvrMenu,
  inboxIvrOption,
  inboxPhoneNumber,
  inboxPresence,
  inboxRecording,
  inboxTeam,
  inboxTeamMember,
  inboxUserNumberAccess,
  inboxWebhookEvent,
  type DbClient,
  type DbExecutor,
} from "@ms/db";
import {
  canSeeConversation,
  findOrCreateCustomer,
  findOrOpenConversation,
  publishInboxEvent,
  recordingStorageKey,
  signalFor,
  touchConversation,
  verifyVoiceRequest,
  type ConversationRow,
} from "@ms/domain";
import {
  CallPlan,
  NIGERIAN_E164_RE,
  VOICE_SIGNATURE_HEADER,
  VOICE_TIMESTAMP_HEADER,
  VoiceEndedBody,
  VoiceIncomingBody,
  VoiceMenuBody,
  VoiceOutboundBody,
  VoiceRecordingStoredBody,
  VoiceRecordingUploadUrlBody,
  VoiceRingResultBody,
  isOpenNow,
  resolveCapabilities,
  toE164,
  type CallStep,
  type Capability,
  type PermissionOverrides,
  type VoiceAudio,
  type VoicePromptId,
  type VoiceRecordingUploadUrlResponse,
  type VoiceStatusData,
  type VoiceTokenData,
} from "@ms/shared";
import { requireAnyCapability, requireAuth, requireCapability } from "../middleware/auth.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { BusinessError } from "../lib/errors.js";
import { logger } from "../logger.js";
import { reloadViewer } from "../inbox/realtime.js";
import { presignInboxGet, presignInboxRecordingPut } from "../lib/r2.js";
import { writeAudit } from "../middleware/audit.js";
import { bridgeConfigFromEnv, bridgeCredentials, bridgeRedirect } from "../voice/bridge-client.js";

export const VOICE_WEBHOOK_PREFIX = "/v1/voice";

const RING_TIMEOUT_S = 25;
const DIAL_TIMEOUT_S = 30;
const GATHER_TIMEOUT_S = 5;
const VOICEMAIL_MAX_S = 120;
/** "Online" = heartbeat within this window. The web app beats every 30s. */
const PRESENCE_FRESH_MS = 90_000;
/** A ring step names at most this many staff (the contract's limit). */
const MAX_RING_USERS = 10;
/** Nigerian premium-rate ranges: never dialled from the suite. */
const PREMIUM_PREFIXES = ["+234700", "+234900"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type NumberRow = typeof inboxPhoneNumber.$inferSelect;
type CallRow = typeof inboxCall.$inferSelect;
type CallCtx = { call: CallRow; num: NumberRow; conv: ConversationRow };

/** Last 4 digits only, for logs. */
function last4(phone: string | null | undefined): string {
  const d = (phone ?? "").replace(/\D/g, "");
  return d ? `…${d.slice(-4)}` : "(none)";
}

// ── Plan building ────────────────────────────────────────────────────────────

function plan(msCallId: string | null, steps: CallStep[], maxConcurrent?: number | null): CallPlan {
  return { msCallId, ...(maxConcurrent !== undefined ? { maxConcurrent } : {}), steps };
}

const play = (audio: VoiceAudio): CallStep => ({ do: "play", audio });
const hangup = (): CallStep => ({ do: "hangup" });
const voicemail = (audio: VoiceAudio): CallStep => ({ do: "voicemail", audio, maxS: VOICEMAIL_MAX_S });
const prompt = (id: VoicePromptId): VoiceAudio => ({ prompt: id });

/** Play `prompt`, then hang up. Used for every refusal. */
function refuse(id: VoicePromptId, msCallId: string | null = null): CallPlan {
  return plan(msCallId, [play(prompt(id)), hangup()]);
}

/**
 * An uploaded greeting when there is one (a signed link the bridge downloads
 * once and caches under the storage key), else the built-in prompt.
 */
async function audioFor(id: VoicePromptId, key: string | null | undefined): Promise<VoiceAudio> {
  if (!key) return prompt(id);
  try {
    const url = await presignInboxGet(key, { expiresIn: 3600 });
    return { prompt: id, url, cacheKey: key };
  } catch {
    return prompt(id); // storage not configured: the built-in prompt plays
  }
}

// ── Bridge request wrapper: signature, raw log, validation, errors ──────────

type Reply = { plan: CallPlan } | { json: Record<string, unknown> } | null;

function bridgeWebhook<S extends z.ZodTypeAny>(
  db: DbClient,
  path: string,
  schema: S,
  handler: (body: z.infer<S>, c: Context) => Promise<Reply>,
) {
  return async (c: Context) => {
    const raw = await c.req.text();
    const check = verifyVoiceRequest(
      process.env.VOICE_BRIDGE_SECRET,
      c.req.header(VOICE_TIMESTAMP_HEADER),
      c.req.header(VOICE_SIGNATURE_HEADER),
      raw,
    );
    if (!check.ok) {
      logger.warn({ path, reason: check.reason }, "voice bridge signature rejected");
      return c.text("forbidden", 403);
    }

    let json: unknown = null;
    try {
      json = raw ? JSON.parse(raw) : null;
    } catch {
      json = null;
    }
    const payload: Record<string, unknown> =
      json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : { raw: raw.slice(0, 2000) };
    const [event] = await db
      .insert(inboxWebhookEvent)
      .values({ source: "asterisk", kind: path.replace(/^\//, ""), payload })
      .returning({ id: inboxWebhookEvent.id });
    const fail = async (message: string) => {
      await db
        .update(inboxWebhookEvent)
        .set({ attempts: sql`${inboxWebhookEvent.attempts} + 1`, lastError: message.slice(0, 1000) })
        .where(eq(inboxWebhookEvent.id, event!.id))
        .catch(() => undefined);
    };

    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      await fail(`invalid body: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
      logger.warn({ path }, "voice bridge request has an invalid body");
      return c.json({ error: { code: "validation_failed", message: "invalid body" } }, 400);
    }

    try {
      const out = await handler(parsed.data, c);
      // Catch a plan this file built wrong here, not on the voice server.
      const body = out && "plan" in out ? CallPlan.parse(out.plan) : out ? out.json : null;
      await db.update(inboxWebhookEvent).set({ processedAt: new Date() }).where(eq(inboxWebhookEvent.id, event!.id));
      return body === null ? c.body(null, 204) : c.json(body);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await fail(message);
      if (err instanceof BusinessError) {
        return c.json({ error: { code: err.code, message: err.message } }, err.status as 400);
      }
      // A 5xx makes the bridge retry, then run its emergency plan (spec 6).
      logger.error({ err, path }, "voice bridge request failed");
      return c.json({ error: { code: "internal", message: "internal error" } }, 500);
    }
  };
}

// ── Lookups ──────────────────────────────────────────────────────────────────

async function findBusinessNumber(db: DbExecutor, to: string | undefined): Promise<NumberRow | null> {
  if (!to) return null;
  const byMatch = await db
    .select()
    .from(inboxPhoneNumber)
    .where(and(eq(inboxPhoneNumber.inboundMatch, to), eq(inboxPhoneNumber.isActive, true), eq(inboxPhoneNumber.kind, "phone")))
    .limit(1);
  if (byMatch[0]) return byMatch[0];
  const e164 = toE164(to);
  if (!e164) return null;
  const [byE164] = await db
    .select()
    .from(inboxPhoneNumber)
    .where(and(eq(inboxPhoneNumber.e164, e164), eq(inboxPhoneNumber.isActive, true), eq(inboxPhoneNumber.kind, "phone")))
    .limit(1);
  return byE164 ?? null;
}

/** A row that can carry calls through the voice server: an active phone line on Asterisk. */
function isCallLine(num: NumberRow | null | undefined): num is NumberRow & { e164: string } {
  return !!num && num.isActive && num.kind === "phone" && num.channels !== "whatsapp" && !!num.e164 && num.voiceProvider === "asterisk";
}

async function isNumberOpen(db: DbExecutor, num: NumberRow, now: Date): Promise<boolean> {
  if (!num.hoursProfileId) return true;
  const [profile] = await db.select().from(inboxHoursProfile).where(eq(inboxHoursProfile.id, num.hoursProfileId));
  if (!profile) return true;
  const rules = await db
    .select({ weekday: inboxHoursRule.weekday, openTime: inboxHoursRule.openTime, closeTime: inboxHoursRule.closeTime })
    .from(inboxHoursRule)
    .where(eq(inboxHoursRule.profileId, profile.id));
  const holidays = await db
    .select({ date: inboxHoliday.date })
    .from(inboxHoliday)
    .where(sql`${inboxHoliday.profileId} = ${profile.id} or ${inboxHoliday.profileId} is null`);
  return isOpenNow(rules, holidays.map((h) => String(h.date)), now, profile.timeZone);
}

async function loadCallContext(db: DbExecutor, callId: string | undefined): Promise<CallCtx | null> {
  if (!callId || !UUID_RE.test(callId)) return null;
  const [row] = await db
    .select({ call: inboxCall, num: inboxPhoneNumber, conv: inboxConversation })
    .from(inboxCall)
    .innerJoin(inboxPhoneNumber, eq(inboxPhoneNumber.id, inboxCall.phoneNumberId))
    .innerJoin(inboxConversation, eq(inboxConversation.id, inboxCall.conversationId))
    .where(eq(inboxCall.id, callId));
  return row ?? null;
}

async function loadMenu(db: DbExecutor, menuId: string | null) {
  if (!menuId) return null;
  const [menu] = await db.select().from(inboxIvrMenu).where(eq(inboxIvrMenu.id, menuId));
  if (!menu) return null;
  const options = await db
    .select()
    .from(inboxIvrOption)
    .where(eq(inboxIvrOption.menuId, menu.id))
    .orderBy(asc(inboxIvrOption.digit));
  return { menu, options };
}

type Menu = NonNullable<Awaited<ReturnType<typeof loadMenu>>>;
type MenuOption = Menu["options"][number];

/**
 * A menu only runs when callers can hear it: it needs options AND a recorded
 * greeting. The voice server cannot read typed text aloud, so a menu without a
 * recording would be silence followed by a wait; the call rings the default
 * team instead.
 */
function usableMenu(menu: Menu | null): menu is Menu {
  return !!menu && menu.options.length > 0 && !!menu.menu.greetingAudioKey;
}

/** The option used when the caller presses nothing: the lowest digit. */
function defaultOption(options: readonly MenuOption[]): MenuOption | null {
  const numeric = options.filter((o) => /^\d$/.test(o.digit)).sort((a, b) => Number(a.digit) - Number(b.digit));
  return numeric[0] ?? options[0] ?? null;
}

function capsOf(user: { role: typeof adminUser.$inferSelect.role; permissionOverrides: unknown }): Capability[] {
  return resolveCapabilities(user.role, user.permissionOverrides as PermissionOverrides);
}

async function hasNumberAccess(db: DbExecutor, userId: string, caps: readonly Capability[], numberId: string) {
  if (caps.includes("inbox.view_all")) return true;
  const [row] = await db
    .select({ userId: inboxUserNumberAccess.userId })
    .from(inboxUserNumberAccess)
    .where(and(eq(inboxUserNumberAccess.userId, userId), eq(inboxUserNumberAccess.phoneNumberId, numberId)));
  return !!row;
}

/**
 * Staff of `teamId` who can be rung on `numberId` right now: available, seen in
 * the last 90s (the suite is open in a browser), active, holding calls.answer,
 * and (unless inbox.view_all) granted that number. Closed mobile apps do not
 * count (suite spec 16, rule 9).
 */
export async function onlineStaffFor(
  db: DbExecutor,
  teamId: string,
  numberId: string,
  now: Date = new Date(),
): Promise<string[]> {
  const rows = await db
    .select({ id: adminUser.id, role: adminUser.role, permissionOverrides: adminUser.permissionOverrides })
    .from(inboxTeamMember)
    .innerJoin(adminUser, eq(adminUser.id, inboxTeamMember.userId))
    .innerJoin(inboxPresence, eq(inboxPresence.userId, adminUser.id))
    .where(
      and(
        eq(inboxTeamMember.teamId, teamId),
        eq(inboxPresence.available, true),
        gte(inboxPresence.lastSeenAt, new Date(now.getTime() - PRESENCE_FRESH_MS)),
        eq(adminUser.isActive, true),
        isNull(adminUser.deletedAt),
      ),
    )
    .orderBy(asc(inboxPresence.lastSeenAt));
  const eligible = rows
    .map((r) => ({ id: r.id, caps: capsOf(r) }))
    .filter((r) => r.caps.includes("calls.answer"));
  const needAccess = eligible.filter((r) => !r.caps.includes("inbox.view_all")).map((r) => r.id);
  const granted = new Set<string>();
  if (needAccess.length > 0) {
    const access = await db
      .select({ userId: inboxUserNumberAccess.userId })
      .from(inboxUserNumberAccess)
      .where(and(eq(inboxUserNumberAccess.phoneNumberId, numberId), inArray(inboxUserNumberAccess.userId, needAccess)));
    for (const a of access) granted.add(a.userId);
  }
  return eligible.filter((r) => r.caps.includes("inbox.view_all") || granted.has(r.id)).map((r) => r.id);
}

// ── Call-state updates ───────────────────────────────────────────────────────

async function publishCall(db: DbExecutor, conv: ConversationRow, callId: string) {
  await publishInboxEvent(db, signalFor("call.updated", conv, callId));
}

/** Mark an unanswered inbound call missed, bump the thread as unread. */
async function markMissed(db: DbExecutor, call: CallRow, preview = "Missed call") {
  const [updated] = await db
    .update(inboxCall)
    .set({ outcome: "missed" })
    .where(and(eq(inboxCall.id, call.id), eq(inboxCall.outcome, "in_progress")))
    .returning({ id: inboxCall.id });
  if (!updated) return;
  const conv = await touchConversation(db, call.conversationId, { preview, unreadIncrement: true });
  await publishCall(db, conv, call.id);
  await publishInboxEvent(db, signalFor("conversation.updated", conv));
}

// ── Plan fragments ───────────────────────────────────────────────────────────

async function menuGather(menu: Menu, attempt: number): Promise<CallStep> {
  return {
    do: "gather",
    audio: await audioFor("menu_default", menu.menu.greetingAudioKey),
    timeoutS: GATHER_TIMEOUT_S,
    attempt,
  };
}

/** Ring the online staff of `teamId`; nobody → missed, voicemail. */
async function ringTeam(db: DbExecutor, ctx: CallCtx, teamId: string | null): Promise<CallStep[]> {
  const { call, num } = ctx;
  if (teamId && teamId !== call.teamId) {
    await db.update(inboxCall).set({ teamId }).where(eq(inboxCall.id, call.id));
  }
  const userIds = teamId ? (await onlineStaffFor(db, teamId, num.id)).slice(0, MAX_RING_USERS) : [];
  if (userIds.length === 0) {
    await markMissed(db, call);
    return [voicemail(prompt("voicemail"))];
  }
  await publishInboxEvent(db, { ...signalFor("call.ringing", ctx.conv, call.id), userIds });
  return [{ do: "ring", userIds, timeoutS: RING_TIMEOUT_S, record: true }];
}

async function runOption(db: DbExecutor, ctx: CallCtx, option: MenuOption): Promise<CallStep[]> {
  await db.update(inboxCall).set({ ivrChoice: option.digit }).where(eq(inboxCall.id, ctx.call.id));
  switch (option.action) {
    case "ring_team":
      return ringTeam(db, ctx, option.teamId ?? ctx.num.defaultTeamId);
    case "voicemail":
      if (option.teamId) await db.update(inboxCall).set({ teamId: option.teamId }).where(eq(inboxCall.id, ctx.call.id));
      return [voicemail(prompt("leave_message"))];
    case "play":
      // No recording to play (the voice server cannot read text aloud): ring the
      // default team rather than hang up on the caller.
      if (!option.audioKey) return ringTeam(db, ctx, option.teamId ?? ctx.num.defaultTeamId);
      // Informational only: not a missed call, so no WhatsApp follow-up.
      await db
        .update(inboxCall)
        .set({ outcome: "information" })
        .where(and(eq(inboxCall.id, ctx.call.id), eq(inboxCall.outcome, "in_progress")));
      return [play(await audioFor("menu_default", option.audioKey)), hangup()];
  }
}

// ── Bridge → API ─────────────────────────────────────────────────────────────

export function voiceWebhookRoutes(db: DbClient) {
  const r = new Hono();
  // Bridge requests are tiny; reject anything large before reading it.
  r.use("*", bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.text("payload too large", 413) }));

  /** A call arrived from the trunk (or, with fallback, a voicemail Asterisk took on its own). */
  r.post(
    "/incoming",
    bridgeWebhook(db, "/incoming", VoiceIncomingBody, async (body) => {
      const now = new Date();
      const num = await findBusinessNumber(db, body.to);
      // Only an active Asterisk phone line takes a call: a Page or an Instagram account never matches (rule R21).
      if (!isCallLine(num)) {
        logger.warn({ to: last4(body.to), callId: body.call_id }, "call to a number that is not an active Asterisk phone line");
        return { plan: refuse("not_in_service") };
      }
      const fromE164 = toE164(body.from);
      if (!fromE164) return { plan: refuse("withheld") };

      const out = await db.transaction(async (tx) => {
        const cust = await findOrCreateCustomer(tx, fromE164, { name: body.caller_name || null, source: "phone" });
        const { conversation } = await findOrOpenConversation(tx, cust.id, num.id, now);
        const inserted = await tx
          .insert(inboxCall)
          .values({
            conversationId: conversation.id,
            customerId: cust.id,
            phoneNumberId: num.id,
            teamId: num.defaultTeamId,
            providerCallId: body.call_id,
            direction: "in",
            fromE164,
            toE164: num.e164,
            startedAt: now,
          })
          .onConflictDoNothing({ target: inboxCall.providerCallId })
          .returning({ id: inboxCall.id });
        // A retry of the same call reuses the row (and does not bump the thread twice).
        const [call] = await tx.select().from(inboxCall).where(eq(inboxCall.providerCallId, body.call_id));
        let conv: ConversationRow;
        if (inserted.length > 0) {
          conv = await touchConversation(tx, conversation.id, { preview: "Incoming call", at: now });
          await publishCall(tx, conv, call!.id);
          await publishInboxEvent(tx, signalFor("conversation.updated", conv));
        } else {
          const [row] = await tx.select().from(inboxConversation).where(eq(inboxConversation.id, call!.conversationId));
          conv = row!;
        }
        const ctx: CallCtx = { call: call!, num, conv };

        if (body.fallback) {
          // Asterisk already took the voicemail; the bridge uploads it next.
          await tx
            .update(inboxCall)
            .set({ outcome: "voicemail" })
            .where(and(eq(inboxCall.id, call!.id), eq(inboxCall.outcome, "in_progress")));
          await publishCall(tx, conv, call!.id);
          return plan(call!.id, []);
        }

        if (!(await isNumberOpen(tx, num, now))) {
          const [closed] = await tx
            .update(inboxCall)
            .set({ outcome: "after_hours" })
            .where(and(eq(inboxCall.id, call!.id), eq(inboxCall.outcome, "in_progress")))
            .returning({ id: inboxCall.id });
          if (closed) {
            const closedConv = await touchConversation(tx, conv.id, { preview: "After-hours call", unreadIncrement: true, at: now });
            await publishCall(tx, closedConv, call!.id);
          }
          return plan(call!.id, [voicemail(await audioFor("after_hours", num.afterHoursAudioKey))], num.maxConcurrentCalls);
        }

        const steps: CallStep[] = [play(prompt("recording_notice"))];
        const menu = await loadMenu(tx, num.ivrMenuId);
        if (!usableMenu(menu)) steps.push(...(await ringTeam(tx, ctx, num.defaultTeamId)));
        else steps.push(await menuGather(menu, 1));
        return plan(call!.id, steps, num.maxConcurrentCalls);
      });
      return { plan: out };
    }),
  );

  /** The caller pressed a key, or the wait ran out. */
  r.post(
    "/menu",
    bridgeWebhook(db, "/menu", VoiceMenuBody, async (body) => {
      const out = await db.transaction(async (tx) => {
        const ctx = await loadCallContext(tx, body.ms_call_id);
        if (!ctx) return refuse("trouble");
        const id = ctx.call.id;
        const menu = await loadMenu(tx, ctx.num.ivrMenuId);
        if (!usableMenu(menu)) return plan(id, await ringTeam(tx, ctx, ctx.num.defaultTeamId));

        const digits = body.digits?.trim();
        const chosen = digits ? menu.options.find((o) => o.digit === digits) : undefined;
        if (chosen) return plan(id, await runOption(tx, ctx, chosen));

        // No input, or a key that isn't on the menu: prompt once more, then fall back.
        if (body.attempt < 2) {
          const steps: CallStep[] = digits ? [play(prompt("not_an_option"))] : [];
          steps.push(await menuGather(menu, body.attempt + 1));
          return plan(id, steps);
        }
        const fallback = defaultOption(menu.options);
        if (!fallback) return plan(id, await ringTeam(tx, ctx, ctx.num.defaultTeamId));
        return plan(id, await runOption(tx, ctx, fallback));
      });
      return { plan: out };
    }),
  );

  /** A ring (inbound) or dial (outbound) step ended. */
  r.post(
    "/ring-result",
    bridgeWebhook(db, "/ring-result", VoiceRingResultBody, async (body) => {
      const out = await db.transaction(async (tx) => {
        const ctx = await loadCallContext(tx, body.ms_call_id);
        if (!ctx) return plan(null, [hangup()]);
        const { call } = ctx;

        if (body.result === "answered") {
          const answeredAt = call.answeredAt ?? (body.answered_at ? new Date(body.answered_at) : new Date());
          // Outbound: the person who placed it. Inbound: the bridge is the authority on who answered.
          const answeredBy =
            call.direction === "out" ? (call.answeredByUserId ?? call.startedByUserId) : (body.answered_by_user_id ?? call.answeredByUserId);
          await tx
            .update(inboxCall)
            .set({ outcome: "answered", answeredAt, ...(answeredBy ? { answeredByUserId: answeredBy } : {}) })
            // "missed" included: a late /ended may have marked it before this ran.
            .where(and(eq(inboxCall.id, call.id), inArray(inboxCall.outcome, ["in_progress", "answered", "missed"])));
          await publishCall(tx, ctx.conv, call.id);
          return plan(call.id, []); // stay connected until someone hangs up
        }

        if (call.direction === "out") {
          await tx
            .update(inboxCall)
            .set({ outcome: body.result === "failed" ? "failed" : "missed" })
            .where(and(eq(inboxCall.id, call.id), eq(inboxCall.outcome, "in_progress")));
          await publishCall(tx, ctx.conv, call.id);
          return plan(call.id, [hangup()]);
        }

        // Inbound and nobody picked up (or someone accepted then the leg failed).
        if (call.outcome === "answered") return plan(call.id, [hangup()]);
        await markMissed(tx, call);
        return plan(call.id, [voicemail(prompt("voicemail"))]);
      });
      return { plan: out };
    }),
  );

  /** A staff browser placed a call. user_id comes from its SIP login, so it is trustworthy. */
  r.post(
    "/outbound",
    bridgeWebhook(db, "/outbound", VoiceOutboundBody, async (body) => {
      const [user] = await db
        .select({ id: adminUser.id, role: adminUser.role, permissionOverrides: adminUser.permissionOverrides })
        .from(adminUser)
        .where(and(eq(adminUser.id, body.user_id), eq(adminUser.isActive, true), isNull(adminUser.deletedAt)));
      if (!user) return { plan: refuse("call_not_allowed") };
      const caps = capsOf(user);
      if (!caps.includes("calls.outbound")) return { plan: refuse("call_not_allowed") };

      const [num] = UUID_RE.test(body.number_id)
        ? await db.select().from(inboxPhoneNumber).where(eq(inboxPhoneNumber.id, body.number_id))
        : [];
      if (!isCallLine(num)) return { plan: refuse("call_not_allowed") };
      if (!(await hasNumberAccess(db, user.id, caps, num.id))) return { plan: refuse("call_not_allowed") };

      // "to" is a customer id or a phone number.
      const rawTo = body.to.trim();
      let customerId: string | null = null;
      let toNumber: string | null = null;
      if (UUID_RE.test(rawTo)) {
        const [cust] = await db
          .select({ id: customer.id, phone: customer.phone })
          .from(customer)
          .where(and(eq(customer.id, rawTo), isNull(customer.deletedAt)));
        if (cust) {
          customerId = cust.id;
          toNumber = toE164(cust.phone);
        }
      } else {
        toNumber = toE164(rawTo);
      }
      // Nigerian numbers only, never the premium ranges (rule 10).
      if (!toNumber || !NIGERIAN_E164_RE.test(toNumber) || PREMIUM_PREFIXES.some((p) => toNumber!.startsWith(p))) {
        logger.warn({ userId: user.id, to: last4(toNumber ?? rawTo) }, "outbound call refused: number not allowed");
        return { plan: refuse("call_not_allowed") };
      }
      const dialTo = toNumber;

      const out = await db.transaction(async (tx) => {
        const custId = customerId ?? (await findOrCreateCustomer(tx, dialTo, { source: "phone" })).id;
        const { conversation } = await findOrOpenConversation(tx, custId, num.id);
        const inserted = await tx
          .insert(inboxCall)
          .values({
            conversationId: conversation.id,
            customerId: custId,
            phoneNumberId: num.id,
            teamId: conversation.teamId,
            providerCallId: body.call_id,
            direction: "out",
            fromE164: num.e164,
            toE164: dialTo,
            startedByUserId: user.id,
          })
          .onConflictDoNothing({ target: inboxCall.providerCallId })
          .returning({ id: inboxCall.id });
        const [call] = await tx.select().from(inboxCall).where(eq(inboxCall.providerCallId, body.call_id));
        if (inserted.length > 0) {
          const conv = await touchConversation(tx, conversation.id, { preview: "Outgoing call" });
          await publishCall(tx, conv, call!.id);
          await publishInboxEvent(tx, signalFor("conversation.updated", conv));
        }
        return plan(
          call!.id,
          [
            {
              do: "dial",
              toE164: call!.toE164,
              callerE164: num.e164,
              timeoutS: DIAL_TIMEOUT_S,
              record: true,
              notice: prompt("recording_notice"),
            },
          ],
          num.maxConcurrentCalls,
        );
      });
      return { plan: out };
    }),
  );

  /** A recording file is ready: make its row (pending) and hand back a signed upload link. */
  r.post(
    "/recording/upload-url",
    bridgeWebhook(db, "/recording/upload-url", VoiceRecordingUploadUrlBody, async (body) => {
      const [call] = UUID_RE.test(body.ms_call_id)
        ? await db.select({ id: inboxCall.id }).from(inboxCall).where(eq(inboxCall.id, body.ms_call_id))
        : [];
      if (!call) throw new BusinessError("not_found", "call not found", 404);
      await db
        .insert(inboxRecording)
        .values({
          callId: call.id,
          providerRecordingId: body.recording_id,
          kind: body.kind,
          status: "pending",
          durationS: body.duration_s,
          channels: body.channels,
        })
        .onConflictDoNothing({ target: inboxRecording.providerRecordingId });
      const [rec] = await db.select().from(inboxRecording).where(eq(inboxRecording.providerRecordingId, body.recording_id));
      if (!rec || rec.callId !== call.id) throw new BusinessError("conflict", "recording belongs to another call", 409);
      const storageKey = recordingStorageKey(rec.id, rec.createdAt);
      const reply: VoiceRecordingUploadUrlResponse = {
        upload_url: await presignInboxRecordingPut(storageKey, body.content_type, { expiresIn: 15 * 60 }),
        storage_key: storageKey,
      };
      return { json: reply };
    }),
  );

  /** The upload finished: the recording is stored, and a voicemail shows in the thread. */
  r.post(
    "/recording/stored",
    bridgeWebhook(db, "/recording/stored", VoiceRecordingStoredBody, async (body) => {
      await db.transaction(async (tx) => {
        const [rec] = await tx.select().from(inboxRecording).where(eq(inboxRecording.providerRecordingId, body.recording_id));
        if (!rec) throw new BusinessError("not_found", "recording not found", 404);
        const now = new Date();
        const [stored] = await tx
          .update(inboxRecording)
          .set({ status: "stored", storageKey: recordingStorageKey(rec.id, rec.createdAt), processedAt: now, lastError: null })
          // "failed" included: the worker gives up on a pending row after 24h, but the bridge keeps retrying for 7 days.
          .where(and(eq(inboxRecording.id, rec.id), inArray(inboxRecording.status, ["pending", "failed"])))
          .returning();
        if (!stored) return; // a retry: already stored (or deleted by staff)

        const ctx = await loadCallContext(tx, rec.callId);
        if (!ctx) return;
        let conv = ctx.conv;
        if (rec.kind === "voicemail") {
          await tx
            .update(inboxCall)
            .set({ outcome: "voicemail" })
            .where(and(eq(inboxCall.id, ctx.call.id), ne(inboxCall.outcome, "after_hours")));
          conv = await touchConversation(tx, ctx.conv.id, { preview: "Voicemail", unreadIncrement: true });
          await publishInboxEvent(tx, signalFor("conversation.updated", conv));
        }
        await publishCall(tx, conv, ctx.call.id);
        await publishInboxEvent(tx, signalFor("recording.processed", conv, rec.id));
      });
      return null;
    }),
  );

  /** The call is over. */
  r.post(
    "/ended",
    bridgeWebhook(db, "/ended", VoiceEndedBody, async (body) => {
      await db.transaction(async (tx) => {
        const [call] = await tx.select().from(inboxCall).where(eq(inboxCall.providerCallId, body.call_id));
        if (!call) {
          logger.warn({ callId: body.call_id }, "end of an unknown call");
          return;
        }
        const neverAnswered = call.outcome === "in_progress" && !call.answeredAt;
        await tx
          .update(inboxCall)
          .set({
            endedAt: call.endedAt ?? new Date(),
            durationS: body.duration_s,
            ...(neverAnswered && call.direction === "out" ? { outcome: "missed" as const } : {}),
          })
          .where(eq(inboxCall.id, call.id));
        if (neverAnswered && call.direction === "in") {
          await markMissed(tx, call);
        }
        const [conv] = await tx.select().from(inboxConversation).where(eq(inboxConversation.id, call.conversationId));
        if (conv) await publishCall(tx, conv, call.id);
      });
      return null;
    }),
  );

  return r;
}

// ── Staff routes ─────────────────────────────────────────────────────────────

const PresenceBody = z.object({ available: z.boolean() });

const TOKEN_TTL_S = 3600;

/** Calls are set up on this server when the bridge and the browser-phone addresses are all known. */
function voiceConfigured(): boolean {
  return Boolean(
    process.env.VOICE_BRIDGE_URL && process.env.VOICE_BRIDGE_SECRET && process.env.PBX_WSS_URL && process.env.PBX_SIP_DOMAIN,
  );
}

/**
 * coturn's shared-secret (TURN REST) logins: username "<unix expiry>:<user id>",
 * credential = base64 HMAC-SHA1 of the username keyed with TURN_SHARED_SECRET.
 * [] when TURN_URLS (or the secret) is not set.
 */
export function turnIceServers(userId: string, expiresAtS: number): VoiceTokenData["ice_servers"] {
  const urls = (process.env.TURN_URLS ?? "")
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);
  const secret = process.env.TURN_SHARED_SECRET;
  if (urls.length === 0 || !secret) return [];
  const username = `${expiresAtS}:${userId}`;
  const credential = crypto.createHmac("sha1", secret).update(username).digest("base64");
  return [{ urls, username, credential }];
}

export function voiceAppRoutes(db: DbClient) {
  const r = new Hono();
  r.use("*", requireAuth());

  /** A one-hour SIP login (minted by the bridge, never stored) plus TURN servers for the browser phone. */
  r.get(
    "/token",
    requireAnyCapability("calls.answer", "calls.outbound"),
    rateLimit({ points: 10, durationSeconds: 60, keyPrefix: "voice-token", keyFn: (c) => `user:${c.get("auth").userId}` }),
    async (c) => {
      const auth = c.get("auth");
      if (!voiceConfigured()) {
        throw new BusinessError("service_unavailable", "Phone calls are not configured on this server", 503);
      }
      const creds = await bridgeCredentials(auth.userId, auth.capabilities.includes("calls.answer"));
      const nowS = Math.floor(Date.now() / 1000);
      const expiresS = Math.floor(new Date(creds.expires_at).getTime() / 1000);
      const ttl = Number.isFinite(expiresS) && expiresS > nowS ? Math.min(expiresS - nowS, TOKEN_TTL_S) : TOKEN_TTL_S;
      const data: VoiceTokenData = {
        provider: "asterisk",
        wss_url: process.env.PBX_WSS_URL!,
        sip_uri: `sip:${creds.username}@${process.env.PBX_SIP_DOMAIN}`,
        username: creds.username,
        password: creds.password,
        ttl,
        ice_servers: turnIceServers(auth.userId, nowS + ttl),
      };
      c.header("cache-control", "no-store");
      return c.json({ data });
    },
  );

  // Is calling set up on this server at all? The admin's call bar hides itself
  // when it is not, so staff never see controls that cannot work.
  r.get("/status", (c) => {
    const data: VoiceStatusData = { configured: voiceConfigured(), provider: "asterisk" };
    return c.json({ data });
  });

  /** What this person last chose, so a new device starts in the same state. */
  r.get("/presence", requireCapability("calls.answer"), async (c) => {
    const [row] = await db.select().from(inboxPresence).where(eq(inboxPresence.userId, c.get("auth").userId));
    return c.json({ data: { available: row?.available ?? false, last_seen_at: row?.lastSeenAt ?? null } });
  });

  /** Heartbeat: the web app calls this every 30s while open. */
  r.post("/presence", requireCapability("calls.answer"), async (c) => {
    const auth = c.get("auth");
    const body = PresenceBody.parse(await c.req.json());
    const now = new Date();
    await db
      .insert(inboxPresence)
      .values({ userId: auth.userId, available: body.available, lastSeenAt: now })
      .onConflictDoUpdate({ target: inboxPresence.userId, set: { available: body.available, lastSeenAt: now } });
    return c.json({ data: { available: body.available, last_seen_at: now.toISOString() } });
  });

  /**
   * The browser accepted a ringing call. `:ref` is the inbox call id (the SIP
   * header X-MS-Call-Id) or the provider call id. First accept wins; the
   * bridge's /ring-result is the authority, this confirms it for the UI.
   */
  r.post("/calls/:ref/accepted", requireCapability("calls.answer"), async (c) => {
    const auth = c.get("auth");
    const ref = c.req.param("ref");
    const now = new Date();
    const result = await db.transaction(async (tx) => {
      const [call] = await tx
        .select()
        .from(inboxCall)
        .where(UUID_RE.test(ref) ? eq(inboxCall.id, ref) : eq(inboxCall.providerCallId, ref));
      if (!call || call.direction !== "in") throw new BusinessError("not_found", "call not found", 404);
      // Fresh permissions (not the JWT): must see the conversation, still hold
      // calls.answer, and be in the team being rung (unless they see everything).
      const viewer = await reloadViewer(db, auth.userId);
      const [convRow] = await tx.select().from(inboxConversation).where(eq(inboxConversation.id, call.conversationId));
      if (!viewer || !convRow || !viewer.capabilities.includes("calls.answer")) {
        throw new BusinessError("not_found", "call not found", 404);
      }
      const routing = { phoneNumberId: call.phoneNumberId, teamId: call.teamId, assigneeId: null };
      const inRungTeam = viewer.capabilities.includes("inbox.view_all") || (call.teamId !== null && viewer.teamIds.includes(call.teamId));
      if (!canSeeConversation(viewer, routing) || !inRungTeam) {
        throw new BusinessError("not_found", "call not found", 404);
      }
      const [updated] = await tx
        .update(inboxCall)
        .set({ answeredByUserId: auth.userId, answeredAt: now, outcome: "answered" })
        .where(and(eq(inboxCall.id, call.id), isNull(inboxCall.answeredByUserId), eq(inboxCall.outcome, "in_progress")))
        .returning();
      if (!updated) {
        if (call.answeredByUserId === auth.userId) return call;
        throw new BusinessError("conflict", "call already answered or ended", 409);
      }
      const [conv] = await tx.select().from(inboxConversation).where(eq(inboxConversation.id, call.conversationId));
      if (conv) await publishCall(tx, conv, call.id);
      return updated;
    });
    return c.json({ data: result });
  });

  /**
   * Transfer a call I answered to another team. The bridge takes my leg off
   * and runs the new plan for the caller: "please hold", then ring that team
   * (voicemail if nobody is online).
   */
  r.post("/calls/:ref/transfer", requireCapability("calls.answer"), async (c) => {
    const auth = c.get("auth");
    const ref = c.req.param("ref");
    const { team_id } = z.object({ team_id: z.string().uuid() }).parse(await c.req.json());
    const cfg = bridgeConfigFromEnv();
    if (!cfg) throw new BusinessError("service_unavailable", "Phone calls are not configured on this server", 503);
    const [call] = await db
      .select()
      .from(inboxCall)
      .where(UUID_RE.test(ref) ? eq(inboxCall.id, ref) : eq(inboxCall.providerCallId, ref));
    if (!call || call.direction !== "in" || call.answeredByUserId !== auth.userId) {
      throw new BusinessError("not_found", "call not found", 404);
    }
    if (call.endedAt || call.outcome !== "answered") {
      throw new BusinessError("conflict", "This call can't be transferred", 409);
    }
    const [team] = await db.select().from(inboxTeam).where(and(eq(inboxTeam.id, team_id), eq(inboxTeam.isActive, true)));
    if (!team) throw new BusinessError("validation_failed", "Pick a team to transfer to", 400);

    // Back to "ringing" for the new team, so their accept works; remember who had it.
    const restore = () =>
      db
        .update(inboxCall)
        .set({ outcome: "answered", answeredByUserId: auth.userId, teamId: call.teamId })
        .where(eq(inboxCall.id, call.id));
    let steps: CallStep[];
    try {
      steps = await db.transaction(async (tx) => {
        const [reset] = await tx
          .update(inboxCall)
          .set({ outcome: "in_progress", answeredByUserId: null, teamId: team_id })
          .where(eq(inboxCall.id, call.id))
          .returning();
        const ctx = await loadCallContext(tx, reset!.id);
        return [play(prompt("hold_transfer")), ...(await ringTeam(tx, ctx!, team_id))];
      });
      await bridgeRedirect(call.providerCallId, plan(call.id, steps), cfg);
    } catch (err) {
      // Put it back: the caller is still talking to this staff member.
      await restore();
      logger.warn({ err, callId: call.id }, "call transfer failed");
      throw new BusinessError("conflict", "Couldn't transfer the call — it may have just ended", 409);
    }
    await writeAudit(db, c, {
      action: "inbox.call_transfer",
      entityType: "inbox_call",
      entityId: call.id,
      after: { team_id, team: team.name },
      notify: false,
    });
    return c.json({ ok: true });
  });

  return r;
}
