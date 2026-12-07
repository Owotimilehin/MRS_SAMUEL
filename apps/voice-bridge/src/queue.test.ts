import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EventQueue, SEVEN_DAYS_MS, type QueueItem, type QueueOutcome } from "./queue.js";
import { silentLogger, tempDir, until } from "./test-fakes.js";

const ended = (id: string): QueueItem => ({ type: "ended", body: { call_id: id, duration_s: 3 } });

describe("EventQueue", () => {
  it("redelivers until the handler succeeds, and survives a restart", async () => {
    const file = path.join(await tempDir(), "queue.jsonl");
    let ok = false;
    const seen: string[] = [];
    const handler = async (item: QueueItem): Promise<QueueOutcome> => {
      if (item.type === "ended") seen.push(item.body.call_id);
      return ok ? "done" : "retry";
    };
    const q1 = new EventQueue({ file, handler, logger: silentLogger });
    await q1.load();
    await q1.enqueue(ended("a"));
    await q1.enqueue(ended("b"));
    await until(() => seen.length >= 2);
    await q1.flush();
    expect(q1.size()).toBe(2);

    // A new process loads the same file and delivers once the API is back.
    ok = true;
    const q2 = new EventQueue({ file, handler, logger: silentLogger });
    await q2.load();
    expect(q2.size()).toBe(2);
    await q2.flush();
    expect(q2.size()).toBe(0);
    expect((await readFile(file, "utf8")).trim()).toBe("");
    expect(seen.filter((s) => s === "a").length).toBeGreaterThanOrEqual(2);
  });

  it("keeps a failing event without blocking the others", async () => {
    const file = path.join(await tempDir(), "queue.jsonl");
    const q = new EventQueue({
      file,
      logger: silentLogger,
      handler: async (item) => (item.type === "ended" && item.body.call_id === "bad" ? "retry" : "done"),
    });
    await q.load();
    await q.enqueue(ended("bad"));
    await q.enqueue(ended("good"));
    await q.flush();
    await q.flush();
    expect(q.size()).toBe(1);
    const lines = (await readFile(file, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!).item.body.call_id).toBe("bad");
  });

  it("gives up after 7 days and calls onExpired", async () => {
    const file = path.join(await tempDir(), "queue.jsonl");
    let now = 1_000_000;
    const expired: string[] = [];
    const q = new EventQueue({
      file,
      logger: silentLogger,
      now: () => now,
      handler: async () => "retry",
      onExpired: async (e) => void expired.push(e.item.type),
    });
    await q.load();
    await q.enqueue(ended("x"));
    await q.flush();
    expect(q.size()).toBe(1);
    now += SEVEN_DAYS_MS + 1;
    await q.flush();
    expect(q.size()).toBe(0);
    expect(expired).toEqual(["ended"]);
  });
});
