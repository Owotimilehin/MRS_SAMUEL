/**
 * Recordings (spec 16, section 6, "Recording" and "Uploads").
 *
 * - A connected call records each leg separately (ARI records the audio
 *   coming *from* a channel). When the leg pair ends, ffmpeg joins them into
 *   one 2-channel WAV: customer left, staff right. If the join fails, the
 *   customer leg is uploaded alone as 1 channel.
 * - A voicemail under 2 seconds is discarded.
 * - Uploads go through the event queue: the file waits in <spool>/pending/
 *   until /recording/upload-url, the PUT and /recording/stored all succeed.
 * - A voicemail taken without a call row (the API was down at /incoming) is
 *   parked in <spool>/emergency/ under the fallback file name pattern, and the
 *   fallback sweep files it like one Asterisk took on its own.
 */
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { VoiceRecordingKind, VoiceRecordingUploadUrlBody } from "@ms/shared";
import type { Logger } from "pino";
import type { VoiceApi } from "./api-client.js";
import { exists, moveFile, removeQuietly, safeName, wavDurationS, type Ffmpeg } from "./files.js";
import type { EventQueue, QueueEntry, QueueItem, QueueOutcome } from "./queue.js";

export const MIN_VOICEMAIL_S = 2;

export interface RecordingsOptions {
  /** Where Asterisk writes ARI recordings. */
  recordingDir: string;
  spoolDir: string;
  ffmpeg: Ffmpeg;
  api: VoiceApi;
  logger: Logger;
}

export interface CallRecordingLegs {
  msCallId: string;
  /** "<linkedid>:call:<n>" */
  recordingId: string;
  /** ARI recording names (files are <recordingDir>/<name>.wav). */
  customerName: string;
  staffName: string;
}

export interface VoicemailRecording {
  /** null when the API never made a call row. */
  msCallId: string | null;
  recordingId: string;
  name: string;
  /** For the emergency path: what the fallback sweep needs to create the call. */
  callKey: string;
  from: string;
  to: string;
}

export class Recordings {
  readonly pendingDir: string;
  readonly failedDir: string;
  readonly emergencyDir: string;
  /** Fallback voicemails the API could not attach to a call (withheld or unknown number). */
  readonly rejectedDir: string;
  private queue: Pick<EventQueue, "enqueue"> | null = null;

  constructor(private readonly o: RecordingsOptions) {
    this.pendingDir = path.join(o.spoolDir, "pending");
    this.failedDir = path.join(o.spoolDir, "failed");
    this.emergencyDir = path.join(o.spoolDir, "emergency");
    this.rejectedDir = path.join(o.spoolDir, "rejected");
  }

  setQueue(queue: Pick<EventQueue, "enqueue">): void {
    this.queue = queue;
  }

  async init(): Promise<void> {
    for (const d of [this.pendingDir, this.failedDir, this.emergencyDir, this.rejectedDir]) await mkdir(d, { recursive: true });
  }

  fileFor(name: string): string {
    return path.join(this.o.recordingDir, `${name}.wav`);
  }

  /** Join the two legs of a finished call and queue the upload. Never throws. */
  async finishCall(legs: CallRecordingLegs): Promise<void> {
    const customer = this.fileFor(legs.customerName);
    const staff = this.fileFor(legs.staffName);
    const out = path.join(this.pendingDir, `${safeName(legs.recordingId)}.wav`);
    try {
      if (!(await exists(customer))) {
        this.o.logger.warn({ recordingId: legs.recordingId }, "call recording missing; nothing to upload");
        await removeQuietly(staff);
        return;
      }
      let channels: 1 | 2 = 1;
      if (await exists(staff)) {
        try {
          const longest = Math.max(await wavDurationS(customer), await wavDurationS(staff));
          await this.o.ffmpeg([
            "-y",
            "-i",
            customer,
            "-i",
            staff,
            "-filter_complex",
            "[0:a]aformat=channel_layouts=mono,apad[l];[1:a]aformat=channel_layouts=mono,apad[r];[l][r]amerge=inputs=2[a]",
            "-map",
            "[a]",
            "-t",
            longest.toFixed(3),
            "-ar",
            "8000",
            "-c:a",
            "pcm_s16le",
            out,
          ]);
          channels = 2;
        } catch (err) {
          this.o.logger.warn({ recordingId: legs.recordingId, error: (err as Error).message }, "join failed; uploading the customer leg");
          await removeQuietly(out);
        }
      }
      if (channels === 1) await moveFile(customer, out);
      else await removeQuietly(customer);
      await removeQuietly(staff);
      await this.enqueueFile(out, {
        ms_call_id: legs.msCallId,
        recording_id: legs.recordingId,
        kind: "call",
        duration_s: Math.round(await wavDurationS(out)),
        channels,
        content_type: "audio/wav",
      });
    } catch (err) {
      this.o.logger.error({ recordingId: legs.recordingId, error: (err as Error).message }, "call recording not queued");
    }
  }

  /** Discard a short voicemail, else queue it (or park it for the fallback sweep). Never throws. */
  async finishVoicemail(vm: VoicemailRecording): Promise<"discarded" | "queued" | "parked" | "missing"> {
    const file = this.fileFor(vm.name);
    try {
      if (!(await exists(file))) return "missing";
      const duration = await wavDurationS(file);
      if (duration < MIN_VOICEMAIL_S) {
        await removeQuietly(file);
        return "discarded";
      }
      if (!vm.msCallId) {
        const key = vm.callKey.replace(/-/g, "_");
        const clean = (s: string): string => s.replace(/[^+0-9A-Za-z]/g, "");
        const from = clean(vm.from) || "anonymous";
        const to = clean(vm.to) || "unknown";
        await moveFile(file, path.join(this.emergencyDir, `${key}-${from}-${to}.wav`));
        return "parked";
      }
      await this.enqueueUpload(file, vm.msCallId, vm.recordingId, "voicemail", 1);
      return "queued";
    } catch (err) {
      this.o.logger.error({ recordingId: vm.recordingId, error: (err as Error).message }, "voicemail not queued");
      return "missing";
    }
  }

  /** Move a finished file into pending/ and queue its upload. */
  async enqueueUpload(
    file: string,
    msCallId: string,
    recordingId: string,
    kind: VoiceRecordingKind,
    channels: 1 | 2,
  ): Promise<void> {
    const out = path.join(this.pendingDir, `${safeName(recordingId)}.wav`);
    const duration = Math.round(await wavDurationS(file));
    if (path.resolve(file) !== out) await moveFile(file, out);
    await this.enqueueFile(out, {
      ms_call_id: msCallId,
      recording_id: recordingId,
      kind,
      duration_s: duration,
      channels,
      content_type: "audio/wav",
    });
  }

  private async enqueueFile(file: string, body: VoiceRecordingUploadUrlBody): Promise<void> {
    if (!this.queue) throw new Error("recordings: queue not set");
    await this.queue.enqueue({ type: "recording", body, file });
  }

  /** Queue handler for a "recording" item: upload-url → PUT → stored → delete. */
  async upload(item: Extract<QueueItem, { type: "recording" }>): Promise<QueueOutcome> {
    if (!(await exists(item.file))) {
      this.o.logger.error({ recordingId: item.body.recording_id }, "queued recording file is gone");
      return "drop";
    }
    const link = await this.o.api.recordingUploadUrl(item.body);
    if (!link) return "retry";
    const put = await this.o.api.putFile(link.upload_url, item.file, item.body.content_type);
    if (!put) return "retry";
    if (!(await this.o.api.recordingStored({ recording_id: item.body.recording_id }))) return "retry";
    await removeQuietly(item.file);
    this.o.logger.info({ recordingId: item.body.recording_id, kind: item.body.kind }, "recording stored");
    return "done";
  }

  /** After 7 days a recording moves to failed/ for a person to look at. */
  async expired(entry: QueueEntry): Promise<void> {
    if (entry.item.type !== "recording") return;
    const file = entry.item.file;
    if (await exists(file)) await moveFile(file, path.join(this.failedDir, path.basename(file)));
  }
}
