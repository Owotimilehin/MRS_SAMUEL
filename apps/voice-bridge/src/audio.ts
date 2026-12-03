/**
 * Turns a plan's `VoiceAudio` into an ARI media URI (spec 16, section 5.5).
 *
 * Sound URIs are relative to Asterisk's sounds folder (ASTERISK_SOUNDS_ROOT,
 * /var/lib/asterisk/sounds), without the extension:
 *  - built-in prompts: /var/lib/asterisk/sounds/ms/ms-trouble.wav → `sound:ms/ms-trouble`
 *  - the voicemail beep: `sound:ms/ms-beep` (Asterisk ships no stock sounds)
 *  - cached greetings: the bridge downloads the upload once, converts it to
 *    8 kHz mono WAV with ffmpeg into a temp file, renames it to
 *    /var/lib/asterisk/sounds/ms-cache/<sha256(cacheKey)>.wav (a folder both
 *    containers mount at the same path) and plays `sound:ms-cache/<hash>`.
 *    The hash is used because storage keys contain slashes.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { voicePromptFile, type VoiceAudio } from "@ms/shared";
import type { Logger } from "pino";
import { exists, removeQuietly, type Ffmpeg } from "./files.js";

export interface AudioResolverOptions {
  cacheDir: string;
  /** Asterisk's sounds folder. Default: the parent of cacheDir. */
  soundsRoot?: string;
  /** Folder of the built-in prompts. Default: <soundsRoot>/ms. */
  promptDir?: string;
  ffmpeg: Ffmpeg;
  logger: Logger;
  fetchImpl?: typeof fetch;
  downloadTimeoutMs?: number;
}

/** `sound:` URI for a file (without extension) under the sounds root; absolute if outside it. */
export function soundUri(soundsRoot: string, fileWithoutExt: string): string {
  const rel = path.relative(soundsRoot, fileWithoutExt);
  return `sound:${rel.startsWith("..") || path.isAbsolute(rel) ? fileWithoutExt : rel.split(path.sep).join("/")}`;
}

export class AudioResolver {
  private inflight = new Map<string, Promise<string | null>>();
  private readonly fetchImpl: typeof fetch;
  private readonly soundsRoot: string;
  private readonly promptDir: string;

  constructor(private readonly o: AudioResolverOptions) {
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.soundsRoot = o.soundsRoot ?? path.dirname(o.cacheDir);
    this.promptDir = o.promptDir ?? path.join(this.soundsRoot, "ms");
  }

  /** The built-in recording for a prompt. */
  builtin(audio: Pick<VoiceAudio, "prompt">): string {
    return soundUri(this.soundsRoot, path.join(this.promptDir, voicePromptFile(audio.prompt)));
  }

  /** The tone played before a voicemail recording starts. */
  beep(): string {
    return soundUri(this.soundsRoot, path.join(this.promptDir, "ms-beep"));
  }

  /** The media URI to play. Never throws: any failure falls back to the built-in prompt. */
  async resolve(audio: VoiceAudio): Promise<string> {
    if (!audio.url) return this.builtin(audio);
    // Without a cacheKey the signed link is the only identity; hash it without its query string.
    const key = audio.cacheKey ?? audio.url.split("?")[0]!;
    const hash = createHash("sha256").update(key).digest("hex").slice(0, 40);
    const base = path.join(this.o.cacheDir, hash);
    if (await exists(`${base}.wav`)) return soundUri(this.soundsRoot, base);

    let job = this.inflight.get(hash);
    if (!job) {
      job = this.download(audio.url, base).finally(() => this.inflight.delete(hash));
      this.inflight.set(hash, job);
    }
    const ready = await job;
    return ready ? soundUri(this.soundsRoot, ready) : this.builtin(audio);
  }

  private async download(url: string, base: string): Promise<string | null> {
    const tmpIn = `${base}.${randomUUID()}.download`;
    const tmpOut = `${base}.${randomUUID()}.tmp.wav`;
    try {
      await mkdir(this.o.cacheDir, { recursive: true });
      const res = await this.fetchImpl(url, {
        signal: AbortSignal.timeout(this.o.downloadTimeoutMs ?? 10_000),
      });
      if (!res.ok) throw new Error(`download status ${res.status}`);
      await writeFile(tmpIn, Buffer.from(await res.arrayBuffer()));
      await this.o.ffmpeg(["-y", "-i", tmpIn, "-ar", "8000", "-ac", "1", "-c:a", "pcm_s16le", tmpOut]);
      await rename(tmpOut, `${base}.wav`);
      return base;
    } catch (err) {
      // Never log the url: it is a signed link.
      this.o.logger.warn({ error: (err as Error).message.slice(0, 200) }, "greeting download failed; using the built-in prompt");
      await removeQuietly(tmpOut);
      return null;
    } finally {
      await removeQuietly(tmpIn);
    }
  }
}
