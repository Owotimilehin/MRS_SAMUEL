/** Small file helpers: ffmpeg, WAV length, safe moves. */
import { spawn } from "node:child_process";
import { copyFile, open, rename, stat, unlink } from "node:fs/promises";

/** Runs ffmpeg with these arguments; rejects on a non-zero exit. Injected so tests can fake it. */
export type Ffmpeg = (args: string[]) => Promise<void>;

export function spawnFfmpeg(binary: string): Ffmpeg {
  return (args) =>
    new Promise((resolve, reject) => {
      const child = spawn(binary, ["-hide_banner", "-loglevel", "error", "-nostdin", ...args], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (d: Buffer) => {
        stderr = (stderr + d.toString()).slice(-2000);
      });
      const timer = setTimeout(() => child.kill("SIGKILL"), 5 * 60_000);
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg exited ${code}: ${stderr.trim().split("\n").pop() ?? ""}`));
      });
    });
}

export async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

export async function removeQuietly(file: string): Promise<void> {
  await unlink(file).catch(() => undefined);
}

/** rename, falling back to copy + delete across file systems (Docker volumes). */
export async function moveFile(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    await copyFile(from, to);
    await unlink(from);
  }
}

/**
 * Length of a PCM WAV file in seconds, from its header's byte rate and the
 * file size. Assumes 8 kHz 16-bit mono (Asterisk's "wav") when the header
 * cannot be read.
 */
export async function wavDurationS(file: string): Promise<number> {
  const { size } = await stat(file);
  let byteRate = 16_000;
  let headerBytes = 44;
  const fh = await open(file, "r");
  try {
    const buf = Buffer.alloc(44);
    const { bytesRead } = await fh.read(buf, 0, 44, 0);
    if (bytesRead >= 32 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WAVE") {
      const rate = buf.readUInt32LE(28);
      if (rate > 0) byteRate = rate;
    } else {
      headerBytes = 0;
    }
  } finally {
    await fh.close();
  }
  return Math.max(0, size - headerBytes) / byteRate;
}

/** A string that is safe as a file or ARI object name. */
export function safeName(s: string): string {
  return s.replace(/[^A-Za-z0-9_-]/g, "_");
}
