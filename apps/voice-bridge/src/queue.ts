/**
 * The on-disk event queue (spec 16, section 6, "Event queue").
 *
 * One JSON line per event in <spool>/queue.jsonl. Each event is replayed until
 * its handler reports success (the API answered 2xx), every minute, for up to
 * 7 days. The file is rewritten atomically (temp file + rename) after each
 * change, so a crash loses at most the event being appended.
 */
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  VoiceEndedBody,
  VoiceRecordingUploadUrlBody,
  VoiceRingResultBody,
} from "@ms/shared";
import type { Logger } from "pino";

export type QueueItem =
  | { type: "ended"; body: VoiceEndedBody }
  /** A ring-result for an answered call whose plan request failed: the call stays connected and the API learns later. */
  | { type: "ring-result"; body: VoiceRingResultBody }
  /** Upload a local file: /recording/upload-url, PUT, /recording/stored, delete the file. */
  | { type: "recording"; body: VoiceRecordingUploadUrlBody; file: string };

export interface QueueEntry {
  id: string;
  createdAt: number;
  attempts: number;
  item: QueueItem;
}

/** "done" removes the entry; "retry" keeps it; "drop" removes it as unrecoverable. */
export type QueueOutcome = "done" | "retry" | "drop";

export interface EventQueueOptions {
  file: string;
  handler: (item: QueueItem) => Promise<QueueOutcome>;
  onExpired?: (entry: QueueEntry) => Promise<void>;
  logger: Logger;
  maxAgeMs?: number;
  now?: () => number;
}

export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export class EventQueue {
  private entries: QueueEntry[] = [];
  private lock: Promise<unknown> = Promise.resolve();
  private flushing: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly now: () => number;
  private readonly maxAgeMs: number;

  constructor(private readonly o: EventQueueOptions) {
    this.now = o.now ?? Date.now;
    this.maxAgeMs = o.maxAgeMs ?? SEVEN_DAYS_MS;
  }

  /** Run fn after every earlier file operation. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => undefined);
    return run;
  }

  async load(): Promise<void> {
    await mkdir(path.dirname(this.o.file), { recursive: true });
    let text = "";
    try {
      text = await readFile(this.o.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    this.entries = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        this.entries.push(JSON.parse(line) as QueueEntry);
      } catch {
        this.o.logger.error("queue: skipped an unreadable line");
      }
    }
    if (this.entries.length) this.o.logger.info({ count: this.entries.length }, "queue: loaded");
  }

  size(): number {
    return this.entries.length;
  }

  /** Persist the event, then try to deliver it straight away. */
  async enqueue(item: QueueItem): Promise<void> {
    const entry: QueueEntry = { id: randomUUID(), createdAt: this.now(), attempts: 0, item };
    await this.serial(async () => {
      this.entries.push(entry);
      await appendFile(this.o.file, JSON.stringify(entry) + "\n");
    });
    void this.flush();
  }

  /** Try every queued event once. Concurrent calls share one run. */
  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.runFlush().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async runFlush(): Promise<void> {
    const snapshot = [...this.entries];
    const remove = new Set<string>();
    const touched = new Set<string>();
    for (const entry of snapshot) {
      if (this.now() - entry.createdAt > this.maxAgeMs) {
        this.o.logger.error({ type: entry.item.type, attempts: entry.attempts }, "queue: gave up after 7 days");
        await this.o.onExpired?.(entry).catch(() => undefined);
        remove.add(entry.id);
        continue;
      }
      let outcome: QueueOutcome;
      try {
        outcome = await this.o.handler(entry.item);
      } catch (err) {
        this.o.logger.warn({ type: entry.item.type, error: (err as Error).message }, "queue: handler threw");
        outcome = "retry";
      }
      entry.attempts += 1;
      touched.add(entry.id);
      if (outcome !== "retry") remove.add(entry.id);
      if (outcome === "drop") this.o.logger.error({ type: entry.item.type }, "queue: dropped an event");
    }
    if (remove.size === 0 && touched.size === 0) return;
    await this.serial(async () => {
      this.entries = this.entries.filter((e) => !remove.has(e.id));
      const tmp = `${this.o.file}.tmp`;
      await writeFile(tmp, this.entries.map((e) => JSON.stringify(e) + "\n").join(""));
      await rename(tmp, this.o.file);
    });
  }

  start(intervalMs = 60_000): void {
    this.stop();
    this.timer = setInterval(() => void this.flush(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
