import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { QueueItem } from "./queue.js";
import { Recordings } from "./recording.js";
import { FakeApi, silentLogger, tempDir, writeWav } from "./test-fakes.js";

const MS_CALL = "11111111-1111-4111-8111-111111111111";

async function setup() {
  const dir = await tempDir();
  const recDir = path.join(dir, "rec");
  await mkdir(recDir);
  const api = new FakeApi();
  const queued: QueueItem[] = [];
  const r = new Recordings({
    recordingDir: recDir,
    spoolDir: path.join(dir, "spool"),
    ffmpeg: async (args) => writeWav(args[args.length - 1]!, 4, 2),
    api,
    logger: silentLogger,
  });
  await r.init();
  r.setQueue({ enqueue: async (i) => void queued.push(i) });
  return { dir, recDir, api, r, queued };
}

describe("Recordings", () => {
  it("uploads: upload-url, PUT, stored, then deletes the local file", async () => {
    const t = await setup();
    await writeWav(path.join(t.recDir, "vm.wav"), 6);
    await t.r.enqueueUpload(path.join(t.recDir, "vm.wav"), MS_CALL, "1.2:voicemail:1", "voicemail", 1);
    const item = t.queued[0] as Extract<QueueItem, { type: "recording" }>;
    expect(item.body).toEqual({
      ms_call_id: MS_CALL,
      recording_id: "1.2:voicemail:1",
      kind: "voicemail",
      duration_s: 6,
      channels: 1,
      content_type: "audio/wav",
    });
    expect(item.file.startsWith(t.r.pendingDir)).toBe(true);

    t.api.putOk = false;
    expect(await t.r.upload(item)).toBe("retry");
    expect(await readdir(t.r.pendingDir)).toHaveLength(1); // stays in pending/

    t.api.putOk = true;
    expect(await t.r.upload(item)).toBe("done");
    expect(t.api.requests.map((x) => x.path)).toEqual([
      "/recording/upload-url",
      "/recording/upload-url",
      "/recording/stored",
    ]);
    expect(t.api.bodies("/recording/stored")[0]).toEqual({ recording_id: "1.2:voicemail:1" });
    expect(await readdir(t.r.pendingDir)).toHaveLength(0);
  });

  it("drops a queued upload whose file has gone", async () => {
    const t = await setup();
    expect(
      await t.r.upload({
        type: "recording",
        file: path.join(t.dir, "missing.wav"),
        body: { ms_call_id: MS_CALL, recording_id: "x", kind: "call", duration_s: 1, channels: 1, content_type: "audio/wav" },
      }),
    ).toBe("drop");
  });

  it("parks a voicemail without a call row in emergency/", async () => {
    const t = await setup();
    await writeWav(path.join(t.recDir, "vm.wav"), 5);
    const out = await t.r.finishVoicemail({
      msCallId: null,
      recordingId: "9.9:voicemail:1",
      name: "vm",
      callKey: "9.9",
      from: "+2348012345678",
      to: "+2347127099781",
    });
    expect(out).toBe("parked");
    expect(await readdir(t.r.emergencyDir)).toEqual(["9.9-+2348012345678-+2347127099781.wav"]);
  });

  it("moves a recording to failed/ when it expires", async () => {
    const t = await setup();
    await writeWav(path.join(t.r.pendingDir, "a.wav"), 3);
    await t.r.expired({
      id: "1",
      createdAt: 0,
      attempts: 9,
      item: {
        type: "recording",
        file: path.join(t.r.pendingDir, "a.wav"),
        body: { ms_call_id: MS_CALL, recording_id: "a", kind: "call", duration_s: 3, channels: 1, content_type: "audio/wav" },
      },
    });
    expect(await readdir(t.r.failedDir)).toEqual(["a.wav"]);
  });
});
