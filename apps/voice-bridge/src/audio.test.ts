import { createHash } from "node:crypto";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AudioResolver, soundUri } from "./audio.js";
import { silentLogger, tempDir, writeWav } from "./test-fakes.js";

describe("soundUri", () => {
  it("is relative to the sounds root, absolute outside it", () => {
    expect(soundUri("/var/lib/asterisk/sounds", "/var/lib/asterisk/sounds/ms-cache/abc")).toBe("sound:ms-cache/abc");
    expect(soundUri("/var/lib/asterisk/sounds", "/srv/other/abc")).toBe("sound:/srv/other/abc");
  });

  it("built-in prompts and the beep live under ms/", async () => {
    const a = new AudioResolver({
      cacheDir: "/var/lib/asterisk/sounds/ms-cache",
      soundsRoot: "/var/lib/asterisk/sounds",
      promptDir: "/var/lib/asterisk/sounds/ms",
      ffmpeg: async () => undefined,
      logger: silentLogger,
    });
    expect(await a.resolve({ prompt: "trouble" })).toBe("sound:ms/ms-trouble");
    expect(a.beep()).toBe("sound:ms/ms-beep");
  });
});

describe("AudioResolver", () => {
  it("plays the built-in prompt when there is no url", async () => {
    const a = new AudioResolver({ cacheDir: await tempDir(), ffmpeg: async () => undefined, logger: silentLogger });
    expect(await a.resolve({ prompt: "after_hours" })).toBe("sound:ms/ms-after-hours");
  });

  it("downloads once, converts to 8 kHz mono WAV and plays the cached file", async () => {
    const cacheDir = await tempDir();
    const ffmpegCalls: string[][] = [];
    let fetches = 0;
    const a = new AudioResolver({
      cacheDir,
      logger: silentLogger,
      ffmpeg: async (args) => {
        ffmpegCalls.push(args);
        await writeWav(args[args.length - 1]!, 2);
      },
      fetchImpl: (async () => {
        fetches++;
        return new Response(new Uint8Array([1, 2, 3]));
      }) as typeof fetch,
    });
    const audio = { prompt: "menu_default" as const, url: "https://r2.example/g.mp3?sig=1", cacheKey: "greetings/g.mp3" };
    const hash = createHash("sha256").update("greetings/g.mp3").digest("hex").slice(0, 40);
    // cacheDir is under the sounds root by default (its parent).
    const expected = `sound:${path.basename(cacheDir)}/${hash}`;
    const [a1, a2] = await Promise.all([a.resolve(audio), a.resolve(audio)]);
    expect(a1).toBe(expected);
    expect(a2).toBe(expected);
    expect(await a.resolve({ ...audio, url: "https://r2.example/g.mp3?sig=2" })).toBe(expected);
    expect(fetches).toBe(1);
    expect(ffmpegCalls[0]).toEqual(expect.arrayContaining(["-ar", "8000", "-ac", "1"]));
  });

  it("falls back to the built-in prompt when the download fails", async () => {
    const a = new AudioResolver({
      cacheDir: await tempDir(),
      logger: silentLogger,
      ffmpeg: async () => undefined,
      fetchImpl: (async () => new Response("no", { status: 403 })) as typeof fetch,
    });
    expect(await a.resolve({ prompt: "after_hours", url: "https://r2.example/x", cacheKey: "k" })).toBe(
      "sound:ms/ms-after-hours",
    );
  });
});
