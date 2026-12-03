/**
 * The suite API's calls to the voice bridge (suite spec 16, 5.3): HTTPS to
 * VOICE_BRIDGE_URL, signed as in 5.1, 5 second timeout.
 *
 *   POST /credentials           mint a one-hour SIP login for a staff member
 *   POST /calls/:callId/redirect take the staff leg off and run a new plan for the caller
 *   GET  /health                is Asterisk up, is the trunk reachable, calls in progress
 *
 * Config is read per call (not cached), so it follows the environment.
 * Never logs a password or a signed URL.
 */
import {
  BridgeCredentialsResponse,
  BridgeHealthResponse,
  type BridgeCredentialsBody,
  type BridgeRedirectBody,
  type CallPlan,
} from "@ms/shared";
import { signVoiceRequest } from "@ms/domain";
import { BusinessError } from "../lib/errors.js";

const TIMEOUT_MS = 5_000;

export interface BridgeConfig {
  url: string;
  secret: string;
}

/** The bridge's address and signing secret, or null when either is unset. */
export function bridgeConfigFromEnv(env: NodeJS.ProcessEnv = process.env): BridgeConfig | null {
  const url = env.VOICE_BRIDGE_URL?.trim();
  const secret = env.VOICE_BRIDGE_SECRET?.trim();
  if (!url || !secret) return null;
  return { url: url.replace(/\/+$/, ""), secret };
}

function unavailable(message = "The phone system can't be reached right now"): BusinessError {
  return new BusinessError("service_unavailable", message, 503);
}

async function bridgeRequest(
  method: "GET" | "POST",
  path: string,
  body: unknown,
  cfg: BridgeConfig | null = bridgeConfigFromEnv(),
): Promise<unknown> {
  if (!cfg) throw unavailable("Phone calls are not configured on this server");
  const raw = body === undefined ? "" : JSON.stringify(body);
  let res: Response;
  try {
    res = await fetch(`${cfg.url}${path}`, {
      method,
      headers: {
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
        ...signVoiceRequest(cfg.secret, raw),
      },
      ...(method === "POST" ? { body: raw } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw unavailable();
  }
  if (!res.ok) {
    throw new BusinessError("service_unavailable", `The phone system answered ${res.status}`, 503, { bridge_status: res.status });
  }
  if (res.status === 204) return null;
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw unavailable("The phone system sent an answer we could not read");
  }
}

/** A one-hour SIP login for `userId`. `canAnswer` false = the login is never rung. */
export async function bridgeCredentials(
  userId: string,
  canAnswer: boolean,
  cfg?: BridgeConfig | null,
): Promise<BridgeCredentialsResponse> {
  const body: BridgeCredentialsBody = { user_id: userId, can_answer: canAnswer };
  const out = BridgeCredentialsResponse.safeParse(await bridgeRequest("POST", "/credentials", body, cfg));
  if (!out.success) throw unavailable("The phone system sent an answer we could not read");
  return out.data;
}

/** Run `plan` for the caller on call `providerCallId` (Asterisk's linkedid); the staff leg ends. */
export async function bridgeRedirect(providerCallId: string, plan: CallPlan, cfg?: BridgeConfig | null): Promise<void> {
  const body: BridgeRedirectBody = { plan };
  await bridgeRequest("POST", `/calls/${encodeURIComponent(providerCallId)}/redirect`, body, cfg);
}

/** The bridge's health, signed so the full answer comes back. */
export async function bridgeHealth(cfg?: BridgeConfig | null): Promise<BridgeHealthResponse> {
  const out = BridgeHealthResponse.safeParse(await bridgeRequest("GET", "/health", undefined, cfg));
  if (!out.success) throw unavailable("The phone system sent an answer we could not read");
  return out.data;
}
