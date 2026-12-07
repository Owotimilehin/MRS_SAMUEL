import { mkdir, readdir, utimes } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FallbackSweep, parseFallbackName } from "./fallback-sweep.js";
import type { QueueItem } from "./queue.js";
import { Recordings } from "./recording.js";
import { FakeApi, silentLogger, tempDir, writeWav } from "./test-fakes.js";

const MS_CALL = "11111111-1111-4111-8111-111111111111";

async function setup() {
  const dir = await tempDir();
  const fallbackDir = path.join(dir, "ms-fallback");
  await mkdir(fallbackDir);
  const api = new FakeApi();
  api.onIncoming = async () => ({ msCallId: MS_CALL, steps: [] });
  const queued: QueueItem[] = [];
  const queue = { enqueue: async (i: QueueItem) => void queued.push(i) };
  const recordings = new Recordings({
    recordingDir: path.join(dir, "rec"),
    spoolDir: path.join(dir, "spool"),
    ffmpeg: async () => undefined,
    api,
    logger: silentLogger,
  });
  await recordings.init();
  recordings.setQueue(queue);
  const sweep = new FallbackSweep({
    dirs: [fallbackDir, recordings.emergencyDir],
    api,
    recordings,
    queue,
    logger: silentLogger,
  });
  const old = async (file: string) => {
    const t = new Date(Date.now() - 10 * 60_000);
    await utimes(file, t, t);
  };
  return { fallbackDir, api, queued, recordings, sweep, old };
}

describe("parseFallbackName", () => {
  it("reads uniqueid, caller and called", () => {
    expect(parseFallbackName("1733212345.42-+2348012345678-+2347127099781.wav")).toEqual({
      uniqueid: "1733212345.42",
      caller: "+2348012345678",
      called: "+2347127099781",
    });
    expect(parseFallbackName("1733212345.42--+2347127099781.wav")).toMatchObject({ caller: "" });
    expect(parseFallbackName("notes.txt")).toBeNull();
    expect(parseFallbackName("nodash.wav")).toBeNull();
  });
});

describe("FallbackSweep", () => {
  it("creates the call with fallback: true, queues the voicemail and /ended", async () => {
    const t = await setup();
    const file = path.join(t.fallbackDir, "1733.1-+2348012345678-+2347127099781.wav");
    await writeWav(file, 8);
    await t.old(file);
    expect(await t.sweep.sweep()).toBe(1);
    expect(t.api.bodies("/incoming")[0]).toEqual({
      call_id: "1733.1",
      from: "+2348012345678",
      to: "+2347127099781",
      fallback: true,
    });
    expect(t.queued.map((q) => q.type)).toEqual(["recording", "ended"]);
    expect(t.queued[0]).toMatchObject({
      body: { ms_call_id: MS_CALL, recording_id: "1733.1:voicemail:1", kind: "voicemail", duration_s: 8 },
    });
    expect(await readdir(t.fallbackDir)).toEqual([]);
  });

  it("skips a file Asterisk may still be writing", async () => {
    const t = await setup();
    await writeWav(path.join(t.fallbackDir, "1733.2-+2348012345678-+2347127099781.wav"), 8);
    expect(await t.sweep.sweep()).toBe(0);
    expect(t.api.requests).toHaveLength(0);
  });

  it("leaves the file for the next sweep while the API is down", async () => {
    const t = await setup();
    t.api.onIncoming = async () => {
      throw new Error("down");
    };
    const file = path.join(t.fallbackDir, "1733.3-+2348012345678-+2347127099781.wav");
    await writeWav(file, 8);
    await t.old(file);
    expect(await t.sweep.sweep()).toBe(0);
    expect(await readdir(t.fallbackDir)).toHaveLength(1);
  });

  it("logs the call but discards a recording under 2 seconds; also sweeps the bridge's emergency folder", async () => {
    const t = await setup();
    const file = path.join(t.recordings.emergencyDir, "1733.4-+2348012345678-+2347127099781.wav");
    await writeWav(file, 1);
    await t.old(file);
    expect(await t.sweep.sweep()).toBe(1);
    expect(t.queued.map((q) => q.type)).toEqual(["ended"]);
    expect(await readdir(t.recordings.emergencyDir)).toEqual([]);
  });

  it("moves a file with no call (withheld or unknown number) to rejected/ and does not retry it", async () => {
    const t = await setup();
    t.api.onIncoming = async () => ({ msCallId: null, steps: [] });
    const file = path.join(t.fallbackDir, "1733.5--+2347127099781.wav");
    await writeWav(file, 8);
    await t.old(file);
    await t.sweep.sweep();
    expect(await readdir(t.recordings.rejectedDir)).toEqual(["1733.5--+2347127099781.wav"]);
    expect(await readdir(t.fallbackDir)).toEqual([]);
    await t.sweep.sweep();
    expect(t.api.bodies("/incoming")).toHaveLength(1);
  });
});
