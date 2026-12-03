import { z } from "zod";

const emptyToUndef = (v: unknown) =>
  typeof v === "string" && v.trim() === "" ? undefined : v;

const Env = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().url(),
  DATABASE_URL_REPLICA: z.preprocess(emptyToUndef, z.string().url().optional()),
  REDIS_URL: z.string().url(),
  JWT_SIGNING_KEY: z.string().min(32),
  JWT_SIGNING_KEY_PREVIOUS: z.preprocess(emptyToUndef, z.string().min(32).optional()),
  SESSION_COOKIE_NAME: z.string().default("ms_session"),
  SENTRY_DSN: z.preprocess(emptyToUndef, z.string().optional()),
  R2_ACCOUNT_ID: z.preprocess(emptyToUndef, z.string().optional()),
  R2_ACCESS_KEY_ID: z.preprocess(emptyToUndef, z.string().optional()),
  R2_SECRET_ACCESS_KEY: z.preprocess(emptyToUndef, z.string().optional()),
  R2_BUCKET: z.preprocess(emptyToUndef, z.string().optional()),
  TURNSTILE_SECRET: z.preprocess(emptyToUndef, z.string().optional()),
  SUPPORT_WHATSAPP: z.preprocess(emptyToUndef, z.string().optional()),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  PUBLIC_API_URL: z.string().url(),
  PUBLIC_ADMIN_URL: z.string().url(),
  PUBLIC_CUSTOMER_URL: z.preprocess(emptyToUndef, z.string().url().optional()),
  PORT: z.coerce.number().default(3001),
  // Unified inbox — all optional so the shop keeps running without them.
  META_APP_SECRET: z.preprocess(emptyToUndef, z.string().optional()),
  META_VERIFY_TOKEN: z.preprocess(emptyToUndef, z.string().optional()),
  META_SYSTEM_USER_TOKEN: z.preprocess(emptyToUndef, z.string().optional()),
  META_GRAPH_VERSION: z.preprocess(emptyToUndef, z.string().optional()),
  /** The Meta app's numeric ID (not a secret). Tells our own Messenger echoes from other apps' (suite spec 02). */
  META_APP_ID: z.preprocess(emptyToUndef, z.string().optional()),
  /** "true" once Meta has approved the Human Agent feature: staff may reply up to 7 days (suite spec 02). */
  META_HUMAN_AGENT_ENABLED: z.preprocess(emptyToUndef, z.string().optional()),
  /**
   * WhatsApp forms, Phase B (suite spec 07, 5.9): the RSA private key for the live-form data endpoint,
   * as the PEM file base64-encoded on one line, and its passphrase if it has one. Secrets. Set by the
   * technical lead on the server only; never logged, stored or returned. Unset = Phase B is off.
   */
  WA_FLOW_PRIVATE_KEY_B64: z.preprocess(emptyToUndef, z.string().optional()),
  WA_FLOW_PRIVATE_KEY_PASSPHRASE: z.preprocess(emptyToUndef, z.string().optional()),
  /**
   * Phone calls (suite spec 16): PressOne + our Asterisk voice server. All optional; with any of the
   * first four unset, /v1/inbox/voice/status says "not configured" and the call bar hides itself.
   *   VOICE_BRIDGE_URL     the bridge's base URL (https://pbx.<domain>/bridge)
   *   VOICE_BRIDGE_SECRET  shared HMAC signing secret, same value on the voice server. Secret.
   *   PBX_WSS_URL, PBX_SIP_DOMAIN  where the browser phone connects
   *   TURN_URLS            coturn addresses, comma-separated; unset = no TURN servers handed out
   *   TURN_SHARED_SECRET   coturn's shared secret for time-limited logins. Secret.
   */
  VOICE_BRIDGE_URL: z.preprocess(emptyToUndef, z.string().url().optional()),
  VOICE_BRIDGE_SECRET: z.preprocess(emptyToUndef, z.string().optional()),
  PBX_WSS_URL: z.preprocess(emptyToUndef, z.string().optional()),
  PBX_SIP_DOMAIN: z.preprocess(emptyToUndef, z.string().optional()),
  TURN_URLS: z.preprocess(emptyToUndef, z.string().optional()),
  TURN_SHARED_SECRET: z.preprocess(emptyToUndef, z.string().optional()),
  // Fireflies.ai webhook signing secret (call transcripts). Unset → the webhook answers 401.
  FIREFLIES_WEBHOOK_SECRET: z.preprocess(emptyToUndef, z.string().optional()),
});

export type Env = z.infer<typeof Env>;

let cached: Env | null = null;

export function loadEnv(): Env {
  if (cached) return cached;
  cached = Env.parse(process.env);
  return cached;
}

// Proxy for ergonomic access: `env.PORT` reads through to the lazily-loaded env.
export const env = new Proxy({} as Env, {
  get(_t, key) {
    return loadEnv()[key as keyof Env];
  },
});
