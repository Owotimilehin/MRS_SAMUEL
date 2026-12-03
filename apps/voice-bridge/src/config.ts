/**
 * The bridge's configuration, parsed once from the environment at start.
 *
 * Required names come from spec 16, section 5.6 (voice server). The optional
 * ones have defaults that match the voice server layout described in the
 * README. A missing required value fails at start naming the variable; values
 * are never logged.
 */
import path from "node:path";

export interface BridgeConfig {
  /** https://api.mrssamuel.com — the suite API, without a trailing slash. */
  suiteApiUrl: string;
  /** Shared HMAC secret for both directions. */
  voiceBridgeSecret: string;
  ariUsername: string;
  ariPassword: string;
  /** Base URL of ARI, e.g. http://127.0.0.1:8088/ari (no trailing slash). */
  ariUrl: string;
  /** The Stasis application name the dialplan hands calls to. */
  ariApp: string;
  /** Where the HTTP server listens. */
  httpHost: string;
  httpPort: number;
  /** The bridge's own spool: queue file and pending/ uploads. */
  spoolDir: string;
  /** Where Asterisk writes ARI recordings (astspooldir/recording). Shared with Asterisk. */
  recordingDir: string;
  /** The dialplan's fallback voicemail folder (spec 3.2). Shared with Asterisk. */
  fallbackDir: string;
  /** Asterisk's sounds folder; sound: URIs are relative to it. */
  soundsRoot: string;
  /** Built-in prompts (ms-*.wav and ms-beep.wav), under soundsRoot. */
  promptSoundsDir: string;
  /** Converted greetings live here, under soundsRoot. Shared with Asterisk. */
  soundCacheDir: string;
  /** The PJSIP endpoint name of the PressOne trunk. */
  trunkEndpoint: string;
  /** Asterisk tone zone for the ringing tone played to an answered caller. */
  toneZone: string;
  ffmpegPath: string;
  logLevel: string;
}

type Env = Record<string, string | undefined>;

const REQUIRED = ["SUITE_API_URL", "VOICE_BRIDGE_SECRET", "ARI_USERNAME", "ARI_PASSWORD"] as const;

export class ConfigError extends Error {}

function trimSlash(s: string): string {
  return s.replace(/\/+$/, "");
}

export function loadConfig(env: Env): BridgeConfig {
  const missing = REQUIRED.filter((k) => !env[k] || env[k]!.trim() === "");
  if (missing.length > 0) {
    throw new ConfigError(`Missing required environment variable(s): ${missing.join(", ")}`);
  }
  const get = (k: string, fallback: string): string => {
    const v = env[k];
    return v && v.trim() !== "" ? v.trim() : fallback;
  };

  const suiteApiUrl = trimSlash(env.SUITE_API_URL!.trim());
  try {
    new URL(suiteApiUrl);
  } catch {
    throw new ConfigError("SUITE_API_URL is not a valid URL");
  }

  const portRaw = get("BRIDGE_HTTP_PORT", "8090");
  const httpPort = Number(portRaw);
  if (!Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535) {
    throw new ConfigError("BRIDGE_HTTP_PORT is not a valid port");
  }

  return {
    suiteApiUrl,
    voiceBridgeSecret: env.VOICE_BRIDGE_SECRET!,
    ariUsername: env.ARI_USERNAME!,
    ariPassword: env.ARI_PASSWORD!,
    ariUrl: trimSlash(get("ARI_URL", "http://127.0.0.1:8088/ari")),
    ariApp: get("ARI_APP", "msvoice"),
    httpHost: get("BRIDGE_HTTP_HOST", "127.0.0.1"),
    httpPort,
    spoolDir: path.resolve(get("BRIDGE_SPOOL_DIR", "/var/spool/ms-bridge")),
    recordingDir: path.resolve(get("ASTERISK_RECORDING_DIR", "/var/spool/asterisk/recording")),
    fallbackDir: path.resolve(get("ASTERISK_FALLBACK_DIR", "/var/spool/asterisk/ms-fallback")),
    soundsRoot: path.resolve(get("ASTERISK_SOUNDS_ROOT", "/var/lib/asterisk/sounds")),
    promptSoundsDir: path.resolve(get("VOICE_SOUNDS_DIR", "/var/lib/asterisk/sounds/ms")),
    soundCacheDir: path.resolve(get("VOICE_SOUND_CACHE_DIR", "/var/lib/asterisk/sounds/ms-cache")),
    trunkEndpoint: get("TRUNK_ENDPOINT", "signals"),
    toneZone: get("RING_TONE_ZONE", "uk"),
    ffmpegPath: get("FFMPEG_PATH", "ffmpeg"),
    logLevel: get("LOG_LEVEL", "info"),
  };
}
