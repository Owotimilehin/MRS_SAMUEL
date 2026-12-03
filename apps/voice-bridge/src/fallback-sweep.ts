/**
 * Files voicemails Asterisk took on its own while the bridge was down
 * (spec 16, sections 3.2 and 6, "Fallback sweep").
 *
 * The dialplan's fallback-voicemail context records to
 *   /var/spool/asterisk/ms-fallback/<uniqueid>-<caller>-<called>.wav
 * The bridge also parks voicemails it took without a call row (API down) in
 * <spool>/emergency/ under the same pattern. On start and every 5 minutes,
 * each finished file creates its call with POST /incoming (fallback: true),
 * is queued for upload as a voicemail, and the call is closed with /ended.
 */
import { mkdir, readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { Logger } from "pino";
import type { VoiceApi } from "./api-client.js";
import { moveFile, removeQuietly, wavDurationS } from "./files.js";
import { last4 } from "./log.js";
import type { EventQueue } from "./queue.js";
import { MIN_VOICEMAIL_S, type Recordings } from "./recording.js";

export interface FallbackFile {
  uniqueid: string;
  caller: string;
  called: string;
}

/** "<uniqueid>-<caller>-<called>.wav"; the caller may be empty (withheld). */
export function parseFallbackName(fileName: string): FallbackFile | null {
  if (!fileName.endsWith(".wav")) return null;
  const stem = fileName.slice(0, -4);
  const first = stem.indexOf("-");
  const last = stem.lastIndexOf("-");
  if (first <= 0 || last === first) return null;
  return {
    uniqueid: stem.slice(0, first),
    caller: stem.slice(first + 1, last),
    called: stem.slice(last + 1),
  };
}

export interface FallbackSweepOptions {
  dirs: string[];
  api: VoiceApi;
  recordings: Recordings;
  queue: Pick<EventQueue, "enqueue">;
  logger: Logger;
  /** Skip files younger than this: Asterisk may still be writing (max 120 s). */
  minAgeMs?: number;
  now?: () => number;
}

export class FallbackSweep {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<number> | null = null;
  private readonly minAgeMs: number;
  private readonly now: () => number;

  constructor(private readonly o: FallbackSweepOptions) {
    this.minAgeMs = o.minAgeMs ?? 3 * 60_000;
    this.now = o.now ?? Date.now;
  }

  /** One pass over the folders. Returns how many files were filed. */
  sweep(): Promise<number> {
    if (!this.running) {
      this.running = this.run().finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  private async run(): Promise<number> {
    let filed = 0;
    for (const dir of this.o.dirs) {
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        continue;
      }
      for (const name of names.sort()) {
        const parsed = parseFallbackName(name);
        if (!parsed) continue;
        const file = path.join(dir, name);
        try {
          const info = await stat(file);
          if (this.now() - info.mtimeMs < this.minAgeMs) continue;
          if (await this.fileOne(file, parsed)) filed++;
        } catch (err) {
          this.o.logger.warn({ file: name.split("-")[0], error: (err as Error).message }, "fallback file not filed");
        }
      }
    }
    return filed;
  }

  private async fileOne(file: string, f: FallbackFile): Promise<boolean> {
    let plan;
    try {
      plan = await this.o.api.incoming({ call_id: f.uniqueid, from: f.caller, to: f.called, fallback: true });
    } catch {
      return false; // API still down; next sweep.
    }
    const log = { call: f.uniqueid, from: last4(f.caller), to: last4(f.called) };
    if (!plan.msCallId) {
      // Withheld or an unknown number: there is no call to attach it to. Keep
      // the audio for a person to recover, out of the sweep's way.
      await mkdir(this.o.recordings.rejectedDir, { recursive: true });
      await moveFile(file, path.join(this.o.recordings.rejectedDir, path.basename(file)));
      this.o.logger.warn(log, "fallback voicemail has no call (withheld or unknown number); moved to rejected/");
      return false;
    }
    const duration = await wavDurationS(file);
    if (duration < MIN_VOICEMAIL_S) {
      await removeQuietly(file);
    } else {
      await this.o.recordings.enqueueUpload(file, plan.msCallId, `${f.uniqueid}:voicemail:1`, "voicemail", 1);
    }
    await this.o.queue.enqueue({ type: "ended", body: { call_id: f.uniqueid, duration_s: Math.round(duration) } });
    this.o.logger.info(log, "fallback voicemail filed");
    return true;
  }

  start(intervalMs = 5 * 60_000): void {
    this.stop();
    this.timer = setInterval(() => void this.sweep(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
