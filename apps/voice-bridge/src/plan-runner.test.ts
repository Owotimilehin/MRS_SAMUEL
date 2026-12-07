import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import type { CallPlan, VoiceRingResultBody } from "@ms/shared";
import { describe, expect, it } from "vitest";
import { AudioResolver } from "./audio.js";
import type { OriginateOptions } from "./ari.js";
import { PlanRunner, endpointFromChannelName } from "./plan-runner.js";
import type { QueueItem } from "./queue.js";
import { Recordings } from "./recording.js";
import { FakeAri, FakeApi, silentLogger, tempDir, tick, until, writeWav } from "./test-fakes.js";

const MS_CALL = "11111111-1111-4111-8111-111111111111";
const ADA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CUSTOMER = "+2348012345678";
const OUR_NUMBER = "+2347127099781";

async function setup() {
  const dir = await tempDir();
  const recDir = path.join(dir, "rec");
  await mkdir(recDir);
  const ari = new FakeAri(recDir);
  const api = new FakeApi();
  const ffmpegCalls: string[][] = [];
  const ffmpeg = async (args: string[]): Promise<void> => {
    ffmpegCalls.push(args);
    await writeWav(args[args.length - 1]!, 5, 2);
  };
  const recordings = new Recordings({
    recordingDir: recDir,
    spoolDir: path.join(dir, "spool"),
    ffmpeg,
    api,
    logger: silentLogger,
  });
  await recordings.init();
  const queued: QueueItem[] = [];
  const queue = { enqueue: async (i: QueueItem) => void queued.push(i) };
  recordings.setQueue(queue);
  const ringable = new Set<string>();
  const runner = new PlanRunner({
    ari,
    api,
    audio: new AudioResolver({ cacheDir: path.join(dir, "cache"), ffmpeg, logger: silentLogger }),
    recordings,
    queue,
    credentials: { isRingable: (u) => ringable.has(u) },
    logger: silentLogger,
    trunkEndpoint: "signals",
    toneZone: "uk",
    msPerSecond: 20,
    recordingWaitMs: 100,
  });
  ari.onEvent((e) => runner.handleEvent(e));
  const ended = () => queued.filter((q) => q.type === "ended");
  const recs = () => queued.filter((q): q is Extract<QueueItem, { type: "recording" }> => q.type === "recording");
  const online = (...users: string[]) => {
    for (const u of users) {
      ringable.add(u);
      ari.online.add(`u-${u}`);
    }
  };
  return { dir, recDir, ari, api, runner, queued, ended, recs, online, ffmpegCalls, recordings };
}

const ringPlan = (userIds: string[], timeoutS = 25): CallPlan => ({
  msCallId: MS_CALL,
  maxConcurrent: 5,
  steps: [
    { do: "play", audio: { prompt: "recording_notice" } },
    { do: "ring", userIds, timeoutS, record: true },
  ],
});

describe("endpointFromChannelName", () => {
  it("reads the endpoint from a PJSIP channel name", () => {
    expect(endpointFromChannelName(`PJSIP/u-${ADA}-0000001a`)).toBe(`u-${ADA}`);
    expect(endpointFromChannelName("Local/foo@bar-00000001;1")).toBeNull();
  });
});

describe("plan runner: simple steps", () => {
  it("play then hangup: answers, plays the built-in prompt, hangs up, reports /ended", async () => {
    const t = await setup();
    t.api.onIncoming = async () => ({
      msCallId: MS_CALL,
      steps: [{ do: "play", audio: { prompt: "not_in_service" } }, { do: "hangup" }],
    });
    t.ari.startInbound("1700.1", CUSTOMER, OUR_NUMBER, "Ada");
    await until(() => t.ended().length === 1, 3000, "/ended");
    expect(t.api.bodies("/incoming")[0]).toEqual({
      call_id: "1700.1",
      from: CUSTOMER,
      to: OUR_NUMBER,
      caller_name: "Ada",
    });
    expect(t.ari.of("answer")).toEqual([["1700.1"]]);
    expect(t.ari.of("play")[0]!.slice(0, 2)).toEqual(["1700.1", "sound:ms/ms-not-in-service"]);
    expect(t.ari.of("hangup").map((a) => a[0])).toContain("1700.1");
    expect(t.ended()[0]).toMatchObject({ type: "ended", body: { call_id: "1700.1" } });
    expect(t.runner.liveCount()).toBe(0);
  });

  it("does not report /ended for a call the API never created", async () => {
    const t = await setup();
    t.api.onIncoming = async () => ({ msCallId: null, steps: [{ do: "play", audio: { prompt: "withheld" } }, { do: "hangup" }] });
    t.ari.startInbound("1700.2", "", OUR_NUMBER);
    await until(() => t.runner.liveCount() === 0 && t.ari.of("hangup").length > 0);
    expect(t.ended()).toHaveLength(0);
  });

  it("gather: a key pressed during the prompt stops it and goes to /menu", async () => {
    const t = await setup();
    t.ari.holdPlayback = true;
    t.api.onIncoming = async () => ({
      msCallId: MS_CALL,
      steps: [{ do: "gather", audio: { prompt: "menu_default" }, timeoutS: 5, attempt: 1 }],
    });
    t.api.onMenu = async () => ({ msCallId: MS_CALL, steps: [{ do: "hangup" }] });
    t.ari.startInbound("1700.3", CUSTOMER, OUR_NUMBER);
    await until(() => t.ari.of("play").length === 1);
    t.ari.dtmf("1700.3", "2");
    await until(() => t.api.bodies("/menu").length === 1);
    expect(t.api.bodies("/menu")[0]).toEqual({ ms_call_id: MS_CALL, digits: "2", attempt: 1 });
    expect(t.ari.of("stopPlayback")).toHaveLength(1);
  });

  it("gather: no key within timeoutS sends /menu without digits", async () => {
    const t = await setup();
    t.api.onIncoming = async () => ({
      msCallId: MS_CALL,
      steps: [{ do: "gather", audio: { prompt: "menu_default" }, timeoutS: 2, attempt: 2 }],
    });
    t.api.onMenu = async () => ({ msCallId: MS_CALL, steps: [{ do: "hangup" }] });
    t.ari.startInbound("1700.4", CUSTOMER, OUR_NUMBER);
    await until(() => t.api.bodies("/menu").length === 1);
    expect(t.api.bodies("/menu")[0]).toEqual({ ms_call_id: MS_CALL, digits: null, attempt: 2 });
  });
});

describe("plan runner: ring", () => {
  it("first answer wins: other legs are cancelled, the call is bridged and recorded, empty plan stays connected", async () => {
    const t = await setup();
    t.online(ADA, BOB);
    t.api.onIncoming = async () => ringPlan([ADA, BOB]);
    t.api.onRingResult = async () => ({ msCallId: MS_CALL, steps: [] });
    t.ari.startInbound("1700.10", CUSTOMER, OUR_NUMBER, "Ada Customer");
    await until(() => t.ari.of("originate").length === 2, 3000, "two legs");

    const legs = t.ari.of("originate").map((a) => a[0] as OriginateOptions);
    for (const leg of legs) {
      expect(leg.variables).toEqual({ "PJSIP_HEADER(add,X-MS-Call-Id)": MS_CALL });
      expect(leg.callerId).toBe(`"Ada Customer" <${CUSTOMER}>`);
      expect(leg.originator).toBe("1700.10");
      expect(leg.appArgs.startsWith("leg,1700.10,")).toBe(true);
    }
    const [bobLeg] = t.ari.legsFor(BOB);
    const [adaLeg] = t.ari.legsFor(ADA);
    t.ari.answerLeg(bobLeg!);
    t.ari.answerLeg(adaLeg!); // too late

    await until(() => t.api.bodies("/ring-result").length === 1, 3000, "ring-result");
    const rr = t.api.bodies("/ring-result")[0] as VoiceRingResultBody;
    expect(rr).toMatchObject({ ms_call_id: MS_CALL, result: "answered", answered_by_user_id: BOB });
    expect(rr.answered_at).toMatch(/^\d{4}-/);
    expect(t.ari.destroyed.has(adaLeg!)).toBe(true);
    expect(t.ari.destroyed.has(bobLeg!)).toBe(false);
    const added = t.ari.of("addChannel").map((a) => a[1]);
    expect(added).toEqual(expect.arrayContaining(["1700.10", bobLeg]));
    // Ringing was indicated with a tone, since the notice had answered the call.
    expect(t.ari.of("play").some((a) => String(a[1]).startsWith("tone:ring"))).toBe(true);
    // Both legs are recorded through snoop channels.
    expect(t.ari.of("snoop").map((a) => a[0])).toEqual(["1700.10", bobLeg]);

    // Stays connected until the staff member hangs up; then the caller is hung up.
    await tick(100);
    expect(t.runner.liveCount()).toBe(1);
    expect(t.runner.liveUserIds().has(BOB)).toBe(true);
    t.ari.remoteHangup(bobLeg!);
    await until(() => t.ended().length === 1 && t.recs().length === 1, 3000, "end + recording");
    expect(t.ari.destroyed.has("1700.10")).toBe(true);
    const rec = t.recs()[0]!;
    expect(rec.body).toMatchObject({
      ms_call_id: MS_CALL,
      recording_id: "1700.10:call:1",
      kind: "call",
      channels: 2,
      content_type: "audio/wav",
    });
    // Customer left (first input), staff right (second input).
    const args = t.ffmpegCalls.at(-1)!;
    expect(args[args.indexOf("-i") + 1]).toContain("-cust.wav");
    expect(args[args.lastIndexOf("-i") + 1]).toContain("-staff.wav");
  });

  it("falls back to the customer leg alone when the join fails", async () => {
    const t = await setup();
    t.online(ADA);
    const recordings = t.recordings as unknown as { o: { ffmpeg: (a: string[]) => Promise<void> } };
    recordings.o.ffmpeg = async () => {
      throw new Error("boom");
    };
    t.api.onIncoming = async () => ringPlan([ADA]);
    t.api.onRingResult = async () => ({ msCallId: MS_CALL, steps: [] });
    t.ari.startInbound("1700.11", CUSTOMER, OUR_NUMBER);
    await until(() => t.ari.legsFor(ADA).length === 1);
    t.ari.answerLeg(t.ari.legsFor(ADA)[0]!);
    await until(() => t.api.bodies("/ring-result").length === 1);
    t.ari.remoteHangup("1700.11");
    await until(() => t.recs().length === 1);
    expect(t.recs()[0]!.body.channels).toBe(1);
  });

  it("nobody registered: no_answer at once, then the voicemail plan", async () => {
    const t = await setup();
    t.api.onIncoming = async () => ringPlan([ADA]); // ADA is not online
    t.api.onRingResult = async () => ({
      msCallId: MS_CALL,
      steps: [{ do: "voicemail", audio: { prompt: "voicemail" }, maxS: 60 }],
    });
    t.ari.startInbound("1700.12", CUSTOMER, OUR_NUMBER);
    await until(() => t.recs().length === 1, 3000, "voicemail queued");
    expect(t.ari.of("originate")).toHaveLength(0);
    expect(t.api.bodies("/ring-result")[0]).toMatchObject({ result: "no_answer", answered_by_user_id: null });
    const rec = t.ari.of("record")[0]!;
    expect(rec[1]).toMatchObject({ beep: false, maxDurationSeconds: 60, terminateOn: "#", format: "wav" });
    // Our own beep plays just before the recording starts.
    expect(t.ari.of("play").map((a) => a[1])).toEqual(["sound:ms/ms-recording-notice", "sound:ms/ms-voicemail", "sound:ms/ms-beep"]);
    expect(t.recs()[0]!.body).toMatchObject({ kind: "voicemail", recording_id: "1700.12:voicemail:1", channels: 1, duration_s: 5 });
  });

  it("a login that cannot answer is not rung", async () => {
    const t = await setup();
    t.ari.online.add(`u-${ADA}`); // registered, but isRingable is false
    t.api.onIncoming = async () => ringPlan([ADA]);
    t.api.onRingResult = async () => ({ msCallId: MS_CALL, steps: [{ do: "hangup" }] });
    t.ari.startInbound("1700.13", CUSTOMER, OUR_NUMBER);
    await until(() => t.api.bodies("/ring-result").length === 1);
    expect(t.ari.of("originate")).toHaveLength(0);
  });

  it("nobody answers within timeoutS: legs are hung up, no_answer", async () => {
    const t = await setup();
    t.online(ADA);
    t.api.onIncoming = async () => ringPlan([ADA], 3);
    t.api.onRingResult = async () => ({ msCallId: MS_CALL, steps: [{ do: "hangup" }] });
    t.ari.startInbound("1700.14", CUSTOMER, OUR_NUMBER);
    await until(() => t.api.bodies("/ring-result").length === 1, 3000);
    expect(t.api.bodies("/ring-result")[0]).toMatchObject({ result: "no_answer" });
    expect(t.ari.destroyed.has(t.ari.legsFor(ADA)[0]!)).toBe(true);
  });

  it("caller hangs up while ringing: every leg is cancelled, /ended, no ring-result", async () => {
    const t = await setup();
    t.online(ADA, BOB);
    t.api.onIncoming = async () => ringPlan([ADA, BOB]);
    t.ari.startInbound("1700.15", CUSTOMER, OUR_NUMBER);
    await until(() => t.ari.of("originate").length === 2);
    t.ari.remoteHangup("1700.15", 16, "Normal Clearing");
    await until(() => t.ended().length === 1);
    for (const leg of [...t.ari.legsFor(ADA), ...t.ari.legsFor(BOB)]) expect(t.ari.destroyed.has(leg)).toBe(true);
    expect(t.api.bodies("/ring-result")).toHaveLength(0);
    expect(t.ended()[0]).toMatchObject({ body: { call_id: "1700.15", cause: "Normal Clearing" } });
  });

  it("concurrency limit: a call above maxConcurrent goes to voicemail", async () => {
    const t = await setup();
    t.online(ADA);
    t.api.onIncoming = async () => ({ ...ringPlan([ADA]), maxConcurrent: 1 });
    t.ari.startInbound("1700.20", CUSTOMER, OUR_NUMBER);
    await until(() => t.ari.of("originate").length === 1);
    t.ari.startInbound("1700.21", "+2348099999999", OUR_NUMBER);
    await until(() => t.ari.of("record").length === 1, 3000, "second caller recorded");
    expect(t.ari.of("record")[0]![0]).toBe("1700.21");
    expect(t.ari.of("play").some((a) => a[0] === "1700.21" && a[1] === "sound:ms/ms-voicemail")).toBe(true);
    expect(t.ari.of("originate")).toHaveLength(1);
  });

  it("transfer (redirect): staff leg ends, the caller runs the new plan", async () => {
    const t = await setup();
    t.online(ADA, BOB);
    let rings = 0;
    t.api.onIncoming = async () => ringPlan([ADA]);
    t.api.onRingResult = async () => {
      rings++;
      return { msCallId: MS_CALL, steps: [] };
    };
    t.ari.startInbound("1700.30", CUSTOMER, OUR_NUMBER);
    await until(() => t.ari.legsFor(ADA).length === 1);
    const adaLeg = t.ari.legsFor(ADA)[0]!;
    expect(t.runner.redirect("1700.30", { msCallId: MS_CALL, steps: [] })).toBe("conflict"); // still ringing
    t.ari.answerLeg(adaLeg);
    await until(() => rings === 1);
    await tick(20);
    expect(t.runner.redirect("nope", { msCallId: MS_CALL, steps: [] })).toBe("not_found");
    expect(
      t.runner.redirect("1700.30", {
        msCallId: MS_CALL,
        steps: [
          { do: "play", audio: { prompt: "hold_transfer" } },
          { do: "ring", userIds: [BOB], timeoutS: 25, record: true },
        ],
      }),
    ).toBe("ok");
    await until(() => t.ari.legsFor(BOB).length === 1, 3000, "bob rung");
    expect(t.ari.destroyed.has(adaLeg)).toBe(true);
    expect(t.ari.destroyed.has("1700.30")).toBe(false);
    expect(t.ari.of("play").some((a) => a[1] === "sound:ms/ms-hold-transfer")).toBe(true);
    // The first leg pair's recording was closed and queued.
    await until(() => t.recs().length === 1);
    expect(t.recs()[0]!.body.recording_id).toBe("1700.30:call:1");
    t.ari.answerLeg(t.ari.legsFor(BOB)[0]!);
    await until(() => rings === 2);
    t.ari.remoteHangup("1700.30");
    await until(() => t.recs().length === 2 && t.ended().length === 1);
    expect(t.recs()[1]!.body.recording_id).toBe("1700.30:call:2");
  });
});

describe("plan runner: voicemail", () => {
  it("discards a voicemail under 2 seconds", async () => {
    const t = await setup();
    t.ari.recordSeconds = () => 1.5;
    t.api.onIncoming = async () => ({
      msCallId: MS_CALL,
      steps: [{ do: "voicemail", audio: { prompt: "after_hours" }, maxS: 120 }],
    });
    t.ari.startInbound("1700.40", CUSTOMER, OUR_NUMBER);
    await until(() => t.ended().length === 1);
    expect(t.recs()).toHaveLength(0);
    expect(await readdir(t.recDir)).toEqual([]);
  });

  it("caller hangs up during the recording: the message is still kept", async () => {
    const t = await setup();
    t.ari.autoFinishVoicemail = false;
    t.api.onIncoming = async () => ({
      msCallId: MS_CALL,
      steps: [{ do: "voicemail", audio: { prompt: "voicemail" }, maxS: 120 }],
    });
    t.ari.startInbound("1700.41", CUSTOMER, OUR_NUMBER);
    await until(() => t.ari.of("record").length === 1);
    t.ari.remoteHangup("1700.41");
    await until(() => t.recs().length === 1);
    expect(t.recs()[0]!.body.kind).toBe("voicemail");
  });
});

describe("plan runner: API down", () => {
  it("incoming fails: trouble prompt, then a voicemail parked for the fallback sweep", async () => {
    const t = await setup();
    t.api.onIncoming = async () => {
      throw new Error("timeout");
    };
    t.ari.startInbound("1700.50", CUSTOMER, OUR_NUMBER);
    await until(() => t.runner.liveCount() === 0 && t.ari.of("record").length === 1, 3000);
    const media = t.ari.of("play").map((a) => a[1]);
    expect(media).toEqual(["sound:ms/ms-trouble", "sound:ms/ms-leave-message", "sound:ms/ms-beep"]);
    expect(t.recs()).toHaveLength(0);
    expect(t.ended()).toHaveLength(0);
    const parked = await readdir(t.recordings.emergencyDir);
    expect(parked).toEqual([`1700.50-${CUSTOMER}-${OUR_NUMBER}.wav`]);
  });

  it("menu fails: emergency plan", async () => {
    const t = await setup();
    t.api.onIncoming = async () => ({
      msCallId: MS_CALL,
      steps: [{ do: "gather", audio: { prompt: "menu_default" }, timeoutS: 1, attempt: 1 }],
    });
    t.api.onMenu = async () => {
      throw new Error("down");
    };
    t.ari.startInbound("1700.51", CUSTOMER, OUR_NUMBER);
    await until(() => t.recs().length === 1, 3000);
    expect(t.ari.of("play").map((a) => a[1])).toContain("sound:ms/ms-trouble");
    expect(t.recs()[0]!.body.kind).toBe("voicemail");
  });

  it("ring-result fails after an answer: stays connected, result queued", async () => {
    const t = await setup();
    t.online(ADA);
    t.api.onIncoming = async () => ringPlan([ADA]);
    t.api.onRingResult = async () => {
      throw new Error("down");
    };
    t.ari.startInbound("1700.52", CUSTOMER, OUR_NUMBER);
    await until(() => t.ari.legsFor(ADA).length === 1);
    t.ari.answerLeg(t.ari.legsFor(ADA)[0]!);
    await until(() => t.queued.some((q) => q.type === "ring-result"));
    await tick(50);
    expect(t.runner.liveCount()).toBe(1);
    expect(t.ari.of("play").map((a) => a[1])).not.toContain("sound:ms/ms-trouble");
  });
});

describe("plan runner: outbound", () => {
  const STAFF_CH = "1800.1";

  it("reads the headers, asks /outbound, dials with caller id, plays the notice, connects and records", async () => {
    const t = await setup();
    t.api.onOutbound = async () => ({
      msCallId: MS_CALL,
      steps: [
        {
          do: "dial",
          toE164: CUSTOMER,
          callerE164: OUR_NUMBER,
          timeoutS: 30,
          record: true,
          notice: { prompt: "recording_notice" },
        },
      ],
    });
    t.api.onRingResult = async () => ({ msCallId: MS_CALL, steps: [] });
    t.ari.startOutbound(STAFF_CH, ADA, { to: "customer-123", numberId: "num-1" });
    await until(() => t.ari.of("dial").length === 1, 3000, "dial");
    expect(t.api.bodies("/outbound")[0]).toEqual({
      call_id: STAFF_CH,
      user_id: ADA,
      to: "customer-123",
      number_id: "num-1",
    });
    const created = t.ari.of("createChannel")[0]![0] as { endpoint: string; channelId: string; originator: string };
    expect(created.endpoint).toBe(`PJSIP/${CUSTOMER}@signals`);
    expect(created.originator).toBe(STAFF_CH);
    const leg = created.channelId;
    expect(t.ari.of("setChannelVar")).toEqual(
      expect.arrayContaining([
        [leg, "CALLERID(num)", OUR_NUMBER],
        [leg, "CONNECTEDLINE(num,i)", OUR_NUMBER],
      ]),
    );
    // Early media: the customer leg is in the bridge before it is dialled.
    const addIdx = t.ari.cmds.findIndex((c) => c.method === "addChannel" && c.args[1] === leg);
    const dialIdx = t.ari.cmds.findIndex((c) => c.method === "dial");
    expect(addIdx).toBeGreaterThan(-1);
    expect(addIdx).toBeLessThan(dialIdx);

    t.ari.answerDialled(leg);
    await until(() => t.api.bodies("/ring-result").length === 1);
    expect(t.ari.of("play").find((a) => a[0] === leg)?.[1]).toBe("sound:ms/ms-recording-notice");
    expect(t.api.bodies("/ring-result")[0]).toMatchObject({ result: "answered", answered_by_user_id: null });
    expect(t.ari.of("snoop").map((a) => a[0])).toEqual([leg, STAFF_CH]); // customer first

    t.ari.remoteHangup(leg);
    await until(() => t.ended().length === 1 && t.recs().length === 1);
    expect(t.ari.destroyed.has(STAFF_CH)).toBe(true);
  });

  it("refuses a dial step to a non-Nigerian number and runs the emergency plan", async () => {
    const t = await setup();
    t.api.onOutbound = async () => ({
      msCallId: MS_CALL,
      steps: [{ do: "dial", toE164: "+14155550100", callerE164: OUR_NUMBER, timeoutS: 30, record: true }],
    });
    t.ari.startOutbound(STAFF_CH, ADA, { to: "+14155550100", numberId: "num-1" });
    await until(() => t.runner.liveCount() === 0 && t.ari.of("hangup").length > 0);
    expect(t.ari.of("createChannel")).toHaveLength(0);
    expect(t.ari.of("play").map((a) => a[1])).toEqual(["sound:ms/ms-trouble"]);
  });

  it("busy customer: ring-result failed", async () => {
    const t = await setup();
    t.api.onOutbound = async () => ({
      msCallId: MS_CALL,
      steps: [{ do: "dial", toE164: CUSTOMER, callerE164: OUR_NUMBER, timeoutS: 30, record: true }],
    });
    t.api.onRingResult = async () => ({ msCallId: MS_CALL, steps: [{ do: "hangup" }] });
    t.ari.startOutbound(STAFF_CH, ADA, { to: CUSTOMER, numberId: "num-1" });
    await until(() => t.ari.of("dial").length === 1);
    t.ari.remoteHangup(String(t.ari.of("dial")[0]![0]), 17, "User busy");
    await until(() => t.api.bodies("/ring-result").length === 1);
    expect(t.api.bodies("/ring-result")[0]).toMatchObject({ result: "failed" });
  });

  it("no answer: ring-result no_answer", async () => {
    const t = await setup();
    t.api.onOutbound = async () => ({
      msCallId: MS_CALL,
      steps: [{ do: "dial", toE164: CUSTOMER, callerE164: OUR_NUMBER, timeoutS: 30, record: true }],
    });
    t.api.onRingResult = async () => ({ msCallId: MS_CALL, steps: [{ do: "hangup" }] });
    t.ari.startOutbound(STAFF_CH, ADA, { to: CUSTOMER, numberId: "num-1" });
    await until(() => t.ari.of("dial").length === 1);
    t.ari.remoteHangup(String(t.ari.of("dial")[0]![0]), 19, "No answer");
    await until(() => t.api.bodies("/ring-result").length === 1);
    expect(t.api.bodies("/ring-result")[0]).toMatchObject({ result: "no_answer" });
  });

  it("API down at /outbound: trouble prompt, hang up", async () => {
    const t = await setup();
    t.api.onOutbound = async () => {
      throw new Error("down");
    };
    t.ari.startOutbound(STAFF_CH, ADA, { to: CUSTOMER, numberId: "num-1" });
    await until(() => t.runner.liveCount() === 0 && t.ari.of("hangup").length > 0);
    expect(t.ari.of("play").map((a) => a[1])).toEqual(["sound:ms/ms-trouble"]);
  });

  it("a channel from something other than a staff login is refused without asking the API", async () => {
    const t = await setup();
    t.ari.emit({
      type: "StasisStart",
      args: ["outbound"],
      channel: { id: "1800.9", name: "PJSIP/signals-00000001", state: "Ring", caller: { name: "", number: "" } },
    });
    await until(() => t.runner.liveCount() === 0 && t.ari.of("hangup").length > 0);
    expect(t.api.bodies("/outbound")).toHaveLength(0);
    expect(t.ari.of("play").map((a) => a[1])).toEqual(["sound:ms/ms-call-not-allowed"]);
  });
});

describe("plan runner: stopping", () => {
  it("while draining, new inbound calls go to the dialplan fallback", async () => {
    const t = await setup();
    t.runner.stopAccepting();
    t.ari.startInbound("1900.1", CUSTOMER, OUR_NUMBER);
    await until(() => t.ari.of("continueInDialplan").length === 1);
    expect(t.ari.of("continueInDialplan")[0]).toEqual(["1900.1", "fallback-voicemail", "s", 1]);
    expect(t.api.bodies("/incoming")).toHaveLength(0);
    expect(await t.runner.whenIdle(100, 5)).toBe(true);
  });

  it("an unexpected leg answering after the ring ended is hung up", async () => {
    const t = await setup();
    t.ari.emit({
      type: "StasisStart",
      args: ["leg", "gone-call", ADA],
      channel: { id: "stray", name: "PJSIP/x-00000001", state: "Up", caller: { name: "", number: "" } },
    });
    await until(() => t.ari.of("hangup").length === 1);
    expect(t.ari.of("hangup")[0]).toEqual(["stray", "answered_elsewhere"]);
  });
});

