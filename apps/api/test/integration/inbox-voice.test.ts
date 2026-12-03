import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { createHmac } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  inboxCall,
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
} from "@ms/db";
import { signVoiceRequest, verifyVoiceRequest } from "@ms/domain";
import { VOICE_SIGNATURE_HEADER, VOICE_TIMESTAMP_HEADER, type CallPlan, type CallStep, type VoiceTokenData } from "@ms/shared";
import { loginAs, seedOwner, seedUser, setupTestDb } from "./helpers.js";

/**
 * The voice bridge's webhooks (suite spec 16, 5.2) and the staff voice routes
 * (5.4) against a real Postgres. The bridge itself (POST /credentials, POST
 * /calls/:id/redirect) is a fetch stub: nothing leaves this machine.
 */

const SECRET = "itest-voice-bridge-secret";
const BRIDGE = "https://bridge.itest/bridge";
const TURN_SECRET = "itest-turn-secret";

type BridgeCall = { method: string; path: string; body: unknown; headers: Headers };

describe("unified inbox — voice bridge webhooks", () => {
  let container: StartedPostgreSqlContainer;
  let baseUrl: string;
  let server: ReturnType<typeof serve>;
  let db: Awaited<ReturnType<typeof setupTestDb>>["db"];
  let ownerId: string;
  let openNumber: string;
  let teamId: string;
  let supportTeamId: string;
  let agentId: string;
  let agentCookie: string;
  let seq = 0;
  let menuId: string;
  const bridgeCalls: BridgeCall[] = [];

  /** POST a JSON body to /v1/voice/<path>, signed as the bridge signs it. */
  async function bridge(
    path: string,
    body: unknown,
    opts: { signature?: string; nowS?: number } = {},
  ): Promise<{ status: number; json: unknown }> {
    const raw = JSON.stringify(body);
    const headers = signVoiceRequest(SECRET, raw, opts.nowS);
    if (opts.signature !== undefined) headers[VOICE_SIGNATURE_HEADER] = opts.signature;
    const res = await fetch(`${baseUrl}/v1/voice${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: raw,
    });
    const text = await res.text();
    // A refusal (403) answers in plain text, not JSON.
    const isJson = (res.headers.get("content-type") ?? "").includes("application/json");
    return { status: res.status, json: text && isJson ? (JSON.parse(text) as unknown) : null };
  }

  async function planFrom(path: string, body: unknown): Promise<CallPlan> {
    const res = await bridge(path, body);
    expect(res.status).toBe(200);
    return res.json as CallPlan;
  }

  const nextCallId = () => `1764750000.${++seq}`;
  const incoming = (to: string, extra: Record<string, unknown> = {}) => ({ call_id: nextCallId(), from: "+2347011112222", to, ...extra });
  const kinds = (p: CallPlan) => p.steps.map((s) => s.do);
  const prompts = (p: CallPlan) => p.steps.map((s) => ("audio" in s ? s.audio.prompt : null));

  async function callByProviderId(id: string) {
    const [call] = await db.select().from(inboxCall).where(eq(inboxCall.providerCallId, id));
    return call!;
  }
  async function callById(id: string) {
    const [call] = await db.select().from(inboxCall).where(eq(inboxCall.id, id));
    return call!;
  }

  beforeAll(async () => {
    // Fake storage settings: presigning is local maths, nothing is uploaded.
    process.env.R2_ACCOUNT_ID = "itest";
    process.env.R2_ACCESS_KEY_ID = "itest";
    process.env.R2_SECRET_ACCESS_KEY = "itest";
    process.env.R2_BUCKET = "itest";
    const tdb = await setupTestDb();
    container = tdb.container;
    db = tdb.db;
    process.env.VOICE_BRIDGE_URL = BRIDGE;
    process.env.VOICE_BRIDGE_SECRET = SECRET;
    process.env.PBX_WSS_URL = "wss://pbx.itest/ws";
    process.env.PBX_SIP_DOMAIN = "pbx.itest";
    process.env.TURN_URLS = "turn:turn.itest:3478, turns:turn.itest:5349";
    process.env.TURN_SHARED_SECRET = TURN_SECRET;

    // The bridge: answer its two API calls and remember what was sent.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith(BRIDGE)) return realFetch(input, init);
      const path = url.slice(BRIDGE.length);
      const body = typeof init?.body === "string" && init.body ? (JSON.parse(init.body) as unknown) : null;
      bridgeCalls.push({ method: init?.method ?? "GET", path, body, headers: new Headers(init?.headers) });
      if (path === "/credentials") {
        const userId = (body as { user_id: string }).user_id;
        return new Response(
          JSON.stringify({ username: `u-${userId}`, password: "p".repeat(32), expires_at: new Date(Date.now() + 3_600_000).toISOString() }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (/^\/calls\/[^/]+\/redirect$/.test(path)) return new Response(null, { status: 204 });
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    ownerId = (await seedOwner(db)).id;

    const [team] = await db.insert(inboxTeam).values({ name: "Orders" }).returning();
    teamId = team!.id;
    const [support] = await db.insert(inboxTeam).values({ name: "Support" }).returning();
    supportTeamId = support!.id;

    // Always open: every day 00:00–24:00.
    const [open] = await db.insert(inboxHoursProfile).values({ name: "Always" }).returning();
    await db.insert(inboxHoursRule).values(
      [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ profileId: open!.id, weekday, openTime: "00:00", closeTime: "24:00" })),
    );
    // Never open: a profile with no rules.
    const [closed] = await db.insert(inboxHoursProfile).values({ name: "Closed" }).returning();

    // A menu only runs when it has a recorded greeting (callers cannot hear typed text).
    const [menu] = await db
      .insert(inboxIvrMenu)
      .values({ name: "Main", greetingText: "Press 1 for orders.", greetingAudioKey: "inbox/greetings/main.mp3" })
      .returning();
    menuId = menu!.id;
    await db.insert(inboxIvrOption).values([
      { menuId: menu!.id, digit: "1", label: "Orders", action: "ring_team", teamId },
      { menuId: menu!.id, digit: "9", label: "Address", action: "play", playText: "We are in Lekki.", audioKey: "inbox/greetings/address.mp3" },
    ]);

    const [n1] = await db
      .insert(inboxPhoneNumber)
      .values({
        e164: "+2348100000001",
        label: "Main line",
        channels: "voice",
        voiceProvider: "asterisk",
        inboundMatch: "+2348100000001",
        maxConcurrentCalls: 5,
        hoursProfileId: open!.id,
        ivrMenuId: menu!.id,
        defaultTeamId: teamId,
      })
      .returning();
    openNumber = n1!.id;
    await db.insert(inboxPhoneNumber).values({
      e164: "+2348100000002",
      label: "Night line",
      channels: "voice",
      voiceProvider: "asterisk",
      hoursProfileId: closed!.id,
      defaultTeamId: teamId,
    });
    // An old Twilio line: never answered by the voice server.
    await db.insert(inboxPhoneNumber).values({ e164: "+2348100000003", label: "Old line", channels: "voice", voiceProvider: "twilio" });

    const agent = await seedUser(db, {
      email: "voice-agent@example.com",
      role: "branch_staff",
      granted: ["inbox.view", "calls.answer"],
      revoked: ["calls.outbound"],
    });
    agentId = agent.id;
    await db.insert(inboxTeamMember).values({ teamId, userId: agentId });
    await db.insert(inboxUserNumberAccess).values({ userId: agentId, phoneNumberId: openNumber });

    const { buildApp } = await import("../../src/test-app.js");
    server = serve({ fetch: buildApp().fetch, port: 0 });
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    baseUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
    agentCookie = await loginAs(baseUrl, "voice-agent@example.com", "userpassword123");
  }, 120_000);

  afterAll(async () => {
    server.close();
    await container?.stop();
  });

  // ── Signature ──────────────────────────────────────────────────────────────

  it("rejects a bad signature with 403 and does not log it", async () => {
    const before = await db.select().from(inboxWebhookEvent).where(eq(inboxWebhookEvent.source, "asterisk"));
    const res = await bridge("/incoming", incoming("+2348100000001"), { signature: "0".repeat(64) });
    expect(res.status).toBe(403);
    const after = await db.select().from(inboxWebhookEvent).where(eq(inboxWebhookEvent.source, "asterisk"));
    expect(after).toHaveLength(before.length);
  });

  it("rejects a stale timestamp with 403", async () => {
    const res = await bridge("/incoming", incoming("+2348100000001"), { nowS: Math.floor(Date.now() / 1000) - 301 });
    expect(res.status).toBe(403);
  });

  it("rejects a signed request with an invalid body (400) and logs it as asterisk", async () => {
    const res = await bridge("/incoming", { from: "+2347011112222" });
    expect(res.status).toBe(400);
    const events = await db.select().from(inboxWebhookEvent).where(and(eq(inboxWebhookEvent.source, "asterisk"), eq(inboxWebhookEvent.kind, "incoming")));
    expect(events.some((e) => e.lastError?.includes("invalid body"))).toBe(true);
  });

  // ── Incoming ───────────────────────────────────────────────────────────────

  it("after hours: after-hours voicemail plan, outcome after_hours", async () => {
    const body = incoming("+2348100000002");
    const plan = await planFrom("/incoming", body);
    expect(kinds(plan)).toEqual(["voicemail"]);
    expect(prompts(plan)).toEqual(["after_hours"]);
    const call = await callByProviderId(body.call_id);
    expect(plan.msCallId).toBe(call.id);
    expect(call.outcome).toBe("after_hours");
    expect(call.direction).toBe("in");
    expect(call.twilioCallSid).toBeNull();
  });

  it("open hours: plays the recording notice, then the menu", async () => {
    const plan = await planFrom("/incoming", incoming("+2348100000001"));
    expect(kinds(plan)).toEqual(["play", "gather"]);
    expect(prompts(plan)).toEqual(["recording_notice", "menu_default"]);
    expect(plan.maxConcurrent).toBe(5);
    const gather = plan.steps[1] as Extract<CallStep, { do: "gather" }>;
    expect(gather.attempt).toBe(1);
  });

  it("a duplicate /incoming reuses the call row", async () => {
    const body = incoming("+2348100000001");
    const first = await planFrom("/incoming", body);
    const second = await planFrom("/incoming", body);
    expect(second.msCallId).toBe(first.msCallId);
    expect(await db.select().from(inboxCall).where(eq(inboxCall.providerCallId, body.call_id))).toHaveLength(1);
  });

  it("a withheld caller hears the refusal", async () => {
    const plan = await planFrom("/incoming", incoming("+2348100000001", { from: "anonymous" }));
    expect(plan.msCallId).toBeNull();
    expect(kinds(plan)).toEqual(["play", "hangup"]);
    expect(prompts(plan)[0]).toBe("withheld");
  });

  it("an incoming call never matches a non-phone row", async () => {
    // A Facebook Page row that (wrongly) carries an inbound match value: still never a call target (rule R21).
    await db.insert(inboxPhoneNumber).values({
      kind: "messenger",
      e164: null,
      externalId: "100000000000077",
      pageExternalId: "100000000000077",
      externalName: "Mrs Samuel fruit juice",
      label: "Facebook Page",
      channels: "whatsapp",
      inboundMatch: "+2348100000077",
    });
    const body = incoming("+2348100000077");
    const plan = await planFrom("/incoming", body);
    expect(prompts(plan)[0]).toBe("not_in_service");
    expect(await db.select().from(inboxCall).where(eq(inboxCall.providerCallId, body.call_id))).toHaveLength(0);
  });

  it("a number not on the voice server is not in service", async () => {
    const body = incoming("+2348100000003");
    const plan = await planFrom("/incoming", body);
    expect(kinds(plan)).toEqual(["play", "hangup"]);
    expect(prompts(plan)[0]).toBe("not_in_service");
    expect(await db.select().from(inboxCall).where(eq(inboxCall.providerCallId, body.call_id))).toHaveLength(0);
  });

  it("fallback: creates the call as a voicemail with an empty plan", async () => {
    const body = incoming("+2348100000001", { fallback: true });
    const plan = await planFrom("/incoming", body);
    expect(plan.steps).toEqual([]);
    const call = await callByProviderId(body.call_id);
    expect(plan.msCallId).toBe(call.id);
    expect(call.outcome).toBe("voicemail");
  });

  // ── Menu (nobody online yet) ───────────────────────────────────────────────

  it("menu choice with nobody online goes to voicemail and marks the call missed", async () => {
    const start = await planFrom("/incoming", incoming("+2348100000001"));
    const plan = await planFrom("/menu", { ms_call_id: start.msCallId, digits: "1", attempt: 1 });
    expect(kinds(plan)).toEqual(["voicemail"]);
    expect(prompts(plan)).toEqual(["voicemail"]);
    const call = await callById(start.msCallId!);
    expect(call.outcome).toBe("missed");
    expect(call.ivrChoice).toBe("1");
  });

  it("a wrong key re-prompts once with 'not an option'", async () => {
    const start = await planFrom("/incoming", incoming("+2348100000001"));
    const plan = await planFrom("/menu", { ms_call_id: start.msCallId, digits: "5", attempt: 1 });
    expect(kinds(plan)).toEqual(["play", "gather"]);
    expect(prompts(plan)[0]).toBe("not_an_option");
    expect((plan.steps[1] as Extract<CallStep, { do: "gather" }>).attempt).toBe(2);
  });

  it("no key re-prompts without 'not an option'; no key twice runs the lowest-digit option", async () => {
    const start = await planFrom("/incoming", incoming("+2348100000001"));
    const again = await planFrom("/menu", { ms_call_id: start.msCallId, attempt: 1 });
    expect(kinds(again)).toEqual(["gather"]);
    const fallback = await planFrom("/menu", { ms_call_id: start.msCallId, attempt: 2 });
    // Option 1 (ring Orders); nobody is online, so voicemail.
    expect(kinds(fallback)).toEqual(["voicemail"]);
    const call = await callById(start.msCallId!);
    expect(call.ivrChoice).toBe("1");
    expect(call.outcome).toBe("missed");
  });

  it("an information-only option plays and hangs up, and is not counted as a missed call", async () => {
    const body = incoming("+2348100000001");
    const start = await planFrom("/incoming", body);
    const plan = await planFrom("/menu", { ms_call_id: start.msCallId, digits: "9", attempt: 1 });
    expect(kinds(plan)).toEqual(["play", "hangup"]);
    expect(prompts(plan)[0]).toBe("menu_default");
    const ended = await bridge("/ended", { call_id: body.call_id, duration_s: 12 });
    expect(ended.status).toBe(204);
    const call = await callById(start.msCallId!);
    expect(call.outcome).toBe("information");
    expect(call.durationS).toBe(12);
    expect(call.endedAt).not.toBeNull();
  });

  it("a menu with no recorded greeting is skipped: the call goes straight to the team", async () => {
    await db.update(inboxIvrMenu).set({ greetingAudioKey: null }).where(eq(inboxIvrMenu.id, menuId));
    try {
      const plan = await planFrom("/incoming", incoming("+2348100000001"));
      // Nobody is online yet, so "the team" means voicemail; what matters is there is no gather.
      expect(kinds(plan)).toEqual(["play", "voicemail"]);
      expect(prompts(plan)).toEqual(["recording_notice", "voicemail"]);
    } finally {
      await db.update(inboxIvrMenu).set({ greetingAudioKey: "inbox/greetings/main.mp3" }).where(eq(inboxIvrMenu.id, menuId));
    }
  });

  it("a play option with no recording rings the team instead of hanging up", async () => {
    await db.update(inboxIvrOption).set({ audioKey: null }).where(and(eq(inboxIvrOption.menuId, menuId), eq(inboxIvrOption.digit, "9")));
    try {
      const start = await planFrom("/incoming", incoming("+2348100000001"));
      const plan = await planFrom("/menu", { ms_call_id: start.msCallId, digits: "9", attempt: 1 });
      expect(kinds(plan)).toEqual(["voicemail"]);
      expect((await callById(start.msCallId!)).outcome).toBe("missed");
    } finally {
      await db
        .update(inboxIvrOption)
        .set({ audioKey: "inbox/greetings/address.mp3" })
        .where(and(eq(inboxIvrOption.menuId, menuId), eq(inboxIvrOption.digit, "9")));
    }
  });

  it("a call that ends while still in progress is marked missed", async () => {
    const body = incoming("+2348100000001");
    const start = await planFrom("/incoming", body);
    expect((await bridge("/ended", { call_id: body.call_id, duration_s: 4, cause: "Normal Clearing" })).status).toBe(204);
    expect((await callById(start.msCallId!)).outcome).toBe("missed");
    // A retry changes nothing.
    expect((await bridge("/ended", { call_id: body.call_id, duration_s: 4 })).status).toBe(204);
  });

  // ── Ringing (agent online from here on) ────────────────────────────────────

  it("menu choice rings the online agent in the team", async () => {
    await db.insert(inboxPresence).values({ userId: agentId, available: true, lastSeenAt: new Date() });
    const start = await planFrom("/incoming", incoming("+2348100000001"));
    const plan = await planFrom("/menu", { ms_call_id: start.msCallId, digits: "1", attempt: 1 });
    expect(plan.steps).toEqual([{ do: "ring", userIds: [agentId], timeoutS: 25, record: true }]);
  });

  it("ring-result answered sets answered_by_user_id and keeps the call connected", async () => {
    const start = await planFrom("/incoming", incoming("+2348100000001"));
    await planFrom("/menu", { ms_call_id: start.msCallId, digits: "1", attempt: 1 });
    const plan = await planFrom("/ring-result", {
      ms_call_id: start.msCallId,
      result: "answered",
      answered_by_user_id: agentId,
      answered_at: new Date().toISOString(),
    });
    expect(plan.steps).toEqual([]);
    const call = await callById(start.msCallId!);
    expect(call.outcome).toBe("answered");
    expect(call.answeredByUserId).toBe(agentId);
    expect(call.answeredAt).not.toBeNull();
  });

  it("ring-result no_answer on an inbound call goes to voicemail and marks it missed", async () => {
    const start = await planFrom("/incoming", incoming("+2348100000001"));
    await planFrom("/menu", { ms_call_id: start.msCallId, digits: "1", attempt: 1 });
    const plan = await planFrom("/ring-result", { ms_call_id: start.msCallId, result: "no_answer" });
    expect(kinds(plan)).toEqual(["voicemail"]);
    expect((await callById(start.msCallId!)).outcome).toBe("missed");
  });

  // ── Recordings ─────────────────────────────────────────────────────────────

  it("upload-url then stored creates a stored call recording", async () => {
    const body = incoming("+2348100000001");
    const start = await planFrom("/incoming", body);
    const recordingId = `${body.call_id}:call:1`;
    const upload = {
      ms_call_id: start.msCallId,
      recording_id: recordingId,
      kind: "call",
      duration_s: 61,
      channels: 2,
      content_type: "audio/wav",
    };
    const res = await bridge("/recording/upload-url", upload);
    expect(res.status).toBe(200);
    const out = res.json as { upload_url: string; storage_key: string };
    expect(out.storage_key).toMatch(/^inbox\/recordings\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.wav$/);
    expect(out.upload_url).toContain(out.storage_key);

    // A retry hands back the same key and makes no second row.
    const again = await bridge("/recording/upload-url", upload);
    expect((again.json as { storage_key: string }).storage_key).toBe(out.storage_key);
    const rows = await db.select().from(inboxRecording).where(eq(inboxRecording.providerRecordingId, recordingId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("pending");
    expect(rows[0]!.channels).toBe(2);
    expect(rows[0]!.durationS).toBe(61);

    expect((await bridge("/recording/stored", { recording_id: recordingId })).status).toBe(204);
    expect((await bridge("/recording/stored", { recording_id: recordingId })).status).toBe(204);
    const [rec] = await db.select().from(inboxRecording).where(eq(inboxRecording.providerRecordingId, recordingId));
    expect(rec!.status).toBe("stored");
    expect(rec!.storageKey).toBe(out.storage_key);
    expect(rec!.processedAt).not.toBeNull();
    expect(rec!.twilioRecordingSid).toBeNull();
  });

  it("a stored voicemail sets the call's outcome to voicemail", async () => {
    const body = incoming("+2348100000001");
    const start = await planFrom("/incoming", body);
    await planFrom("/ring-result", { ms_call_id: start.msCallId, result: "no_answer" });
    const recordingId = `${body.call_id}:voicemail:1`;
    const res = await bridge("/recording/upload-url", {
      ms_call_id: start.msCallId,
      recording_id: recordingId,
      kind: "voicemail",
      duration_s: 9,
      channels: 1,
      content_type: "audio/wav",
    });
    expect(res.status).toBe(200);
    expect((await bridge("/recording/stored", { recording_id: recordingId })).status).toBe(204);
    expect((await callById(start.msCallId!)).outcome).toBe("voicemail");
  });

  it("a voicemail after hours keeps the after_hours outcome", async () => {
    const body = incoming("+2348100000002");
    const start = await planFrom("/incoming", body);
    const recordingId = `${body.call_id}:voicemail:1`;
    await bridge("/recording/upload-url", {
      ms_call_id: start.msCallId,
      recording_id: recordingId,
      kind: "voicemail",
      duration_s: 9,
      channels: 1,
      content_type: "audio/wav",
    });
    await bridge("/recording/stored", { recording_id: recordingId });
    expect((await callById(start.msCallId!)).outcome).toBe("after_hours");
  });

  it("upload-url for an unknown call is 404", async () => {
    const res = await bridge("/recording/upload-url", {
      ms_call_id: "00000000-0000-4000-8000-000000000000",
      recording_id: "nope:call:1",
      kind: "call",
      duration_s: 1,
      channels: 1,
      content_type: "audio/wav",
    });
    expect(res.status).toBe(404);
  });

  // ── Outbound ───────────────────────────────────────────────────────────────

  it("outbound allowed: dials the customer from the business number, with the recording notice", async () => {
    const callId = nextCallId();
    const plan = await planFrom("/outbound", { call_id: callId, user_id: ownerId, to: "08031234567", number_id: openNumber });
    expect(plan.steps).toEqual([
      {
        do: "dial",
        toE164: "+2348031234567",
        callerE164: "+2348100000001",
        timeoutS: 30,
        record: true,
        notice: { prompt: "recording_notice" },
      },
    ]);
    const call = await callByProviderId(callId);
    expect(plan.msCallId).toBe(call.id);
    expect(call.direction).toBe("out");
    expect(call.startedByUserId).toBe(ownerId);

    // Answered: answered_by is the person who placed it.
    const answered = await planFrom("/ring-result", { ms_call_id: call.id, result: "answered" });
    expect(answered.steps).toEqual([]);
    const after = await callById(call.id);
    expect(after.outcome).toBe("answered");
    expect(after.answeredByUserId).toBe(ownerId);
  });

  it("outbound not answered is missed (or failed) and hangs up", async () => {
    const callId = nextCallId();
    const plan = await planFrom("/outbound", { call_id: callId, user_id: ownerId, to: "+2348031234568", number_id: openNumber });
    const next = await planFrom("/ring-result", { ms_call_id: plan.msCallId, result: "failed" });
    expect(kinds(next)).toEqual(["hangup"]);
    expect((await callByProviderId(callId)).outcome).toBe("failed");
  });

  it("outbound without the calls.outbound capability is refused", async () => {
    const callId = nextCallId();
    const plan = await planFrom("/outbound", { call_id: callId, user_id: agentId, to: "+2348031234567", number_id: openNumber });
    expect(plan.msCallId).toBeNull();
    expect(kinds(plan)).toEqual(["play", "hangup"]);
    expect(prompts(plan)[0]).toBe("call_not_allowed");
    expect(await db.select().from(inboxCall).where(eq(inboxCall.providerCallId, callId))).toHaveLength(0);
  });

  it("outbound to a non-Nigerian number, or to a premium range, is refused", async () => {
    for (const to of ["+447700900123", "+2349001234567", "+2347001234567"]) {
      const callId = nextCallId();
      const plan = await planFrom("/outbound", { call_id: callId, user_id: ownerId, to, number_id: openNumber });
      expect(prompts(plan)[0]).toBe("call_not_allowed");
      expect(await db.select().from(inboxCall).where(eq(inboxCall.providerCallId, callId))).toHaveLength(0);
    }
  });

  it("outbound from a line that is not on the voice server is refused", async () => {
    const [old] = await db.select().from(inboxPhoneNumber).where(eq(inboxPhoneNumber.e164, "+2348100000003"));
    const plan = await planFrom("/outbound", { call_id: nextCallId(), user_id: ownerId, to: "+2348031234567", number_id: old!.id });
    expect(prompts(plan)[0]).toBe("call_not_allowed");
  });

  // ── Staff routes ───────────────────────────────────────────────────────────

  it("/status says configured, provider asterisk", async () => {
    const res = await fetch(`${baseUrl}/v1/inbox/voice/status`, { headers: { cookie: agentCookie } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { configured: true, provider: "asterisk" } });
  });

  it("/token returns a SIP login from the bridge and TURN credentials that verify", async () => {
    bridgeCalls.length = 0;
    const res = await fetch(`${baseUrl}/v1/inbox/voice/token`, { headers: { cookie: agentCookie } });
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: VoiceTokenData };
    expect(data.provider).toBe("asterisk");
    expect(data.wss_url).toBe("wss://pbx.itest/ws");
    expect(data.username).toBe(`u-${agentId}`);
    expect(data.sip_uri).toBe(`sip:u-${agentId}@pbx.itest`);
    expect(data.password).toHaveLength(32);
    expect(data.ttl).toBeGreaterThan(3500);
    expect(data.ttl).toBeLessThanOrEqual(3600);

    expect(data.ice_servers).toHaveLength(1);
    const ice = data.ice_servers[0]!;
    expect(ice.urls).toEqual(["turn:turn.itest:3478", "turns:turn.itest:5349"]);
    const [expiry, user] = ice.username.split(":");
    expect(user).toBe(agentId);
    expect(Number(expiry)).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(ice.credential).toBe(createHmac("sha1", TURN_SECRET).update(ice.username).digest("base64"));

    // The bridge was asked, signed, for this user.
    expect(bridgeCalls).toHaveLength(1);
    const sent = bridgeCalls[0]!;
    expect(sent.path).toBe("/credentials");
    expect(sent.body).toEqual({ user_id: agentId, can_answer: true });
    const check = verifyVoiceRequest(
      SECRET,
      sent.headers.get(VOICE_TIMESTAMP_HEADER),
      sent.headers.get(VOICE_SIGNATURE_HEADER),
      JSON.stringify(sent.body),
    );
    expect(check.ok).toBe(true);
  });

  it("transfer sends the caller a hold message and a ring for the new team through the bridge", async () => {
    const body = incoming("+2348100000001");
    const start = await planFrom("/incoming", body);
    await planFrom("/menu", { ms_call_id: start.msCallId, digits: "1", attempt: 1 });
    await planFrom("/ring-result", { ms_call_id: start.msCallId, result: "answered", answered_by_user_id: agentId });

    bridgeCalls.length = 0;
    const res = await fetch(`${baseUrl}/v1/inbox/voice/calls/${start.msCallId}/transfer`, {
      method: "POST",
      headers: { cookie: agentCookie, "content-type": "application/json" },
      body: JSON.stringify({ team_id: supportTeamId }),
    });
    expect(res.status).toBe(200);
    expect(bridgeCalls).toHaveLength(1);
    const sent = bridgeCalls[0]!;
    expect(sent.path).toBe(`/calls/${encodeURIComponent(body.call_id)}/redirect`);
    const { plan } = sent.body as { plan: CallPlan };
    expect(plan.msCallId).toBe(start.msCallId);
    expect(prompts(plan)[0]).toBe("hold_transfer");
    // Nobody in Support is online: the caller is offered voicemail.
    expect(kinds(plan)).toEqual(["play", "voicemail"]);
    const call = await callById(start.msCallId!);
    expect(call.teamId).toBe(supportTeamId);
    expect(call.answeredByUserId).toBeNull();
  });
});
