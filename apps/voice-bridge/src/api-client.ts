/**
 * Signed calls to the suite API's bridge routes (spec 16, section 5.2).
 *
 * Plan requests (/incoming, /menu, /ring-result, /outbound) are tried twice
 * with a 3 second timeout each; the caller falls back to the emergency plan
 * when both fail. /ended and /recording/* return true/false and are driven by
 * the on-disk queue, which retries until a 2xx.
 */
import { readFile } from "node:fs/promises";
import {
  CallPlan,
  VoiceRecordingUploadUrlResponse,
  type VoiceEndedBody,
  type VoiceIncomingBody,
  type VoiceMenuBody,
  type VoiceOutboundBody,
  type VoiceRecordingStoredBody,
  type VoiceRecordingUploadUrlBody,
  type VoiceRingResultBody,
} from "@ms/shared";
import type { Logger } from "pino";
import { signedHeaders } from "./signing.js";

/** What the rest of the bridge needs from the suite API. Tests use a fake. */
export interface VoiceApi {
  incoming(body: VoiceIncomingBody): Promise<CallPlan>;
  menu(body: VoiceMenuBody): Promise<CallPlan>;
  ringResult(body: VoiceRingResultBody): Promise<CallPlan>;
  outbound(body: VoiceOutboundBody): Promise<CallPlan>;
  /** null when the API did not answer with a 2xx and a valid body. */
  recordingUploadUrl(body: VoiceRecordingUploadUrlBody): Promise<VoiceRecordingUploadUrlResponse | null>;
  recordingStored(body: VoiceRecordingStoredBody): Promise<boolean>;
  ended(body: VoiceEndedBody): Promise<boolean>;
  /** PUT a local file to a signed storage link. */
  putFile(url: string, filePath: string, contentType: string): Promise<boolean>;
}

export class PlanRequestFailed extends Error {}

export interface HttpVoiceApiOptions {
  baseUrl: string;
  secret: string;
  logger: Logger;
  planTimeoutMs?: number;
  planAttempts?: number;
  eventTimeoutMs?: number;
}

export class HttpVoiceApi implements VoiceApi {
  private readonly planTimeoutMs: number;
  private readonly planAttempts: number;
  private readonly eventTimeoutMs: number;

  constructor(private readonly o: HttpVoiceApiOptions) {
    this.planTimeoutMs = o.planTimeoutMs ?? 3000;
    this.planAttempts = o.planAttempts ?? 2;
    this.eventTimeoutMs = o.eventTimeoutMs ?? 15_000;
  }

  private async post(path: string, body: unknown, timeoutMs: number): Promise<Response> {
    const raw = JSON.stringify(body);
    return fetch(`${this.o.baseUrl}/v1/voice${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...signedHeaders(this.o.secret, raw) },
      body: raw,
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  private async plan(path: string, body: unknown): Promise<CallPlan> {
    let lastError = "";
    for (let attempt = 1; attempt <= this.planAttempts; attempt++) {
      try {
        const res = await this.post(path, body, this.planTimeoutMs);
        if (!res.ok) {
          lastError = `status ${res.status}`;
          continue;
        }
        const parsed = CallPlan.safeParse(await res.json());
        if (!parsed.success) {
          lastError = "invalid plan";
          continue;
        }
        return parsed.data;
      } catch (err) {
        lastError = (err as Error).name === "TimeoutError" ? "timeout" : (err as Error).message;
      }
    }
    this.o.logger.warn({ path, error: lastError }, "plan request failed");
    throw new PlanRequestFailed(`${path}: ${lastError}`);
  }

  incoming(body: VoiceIncomingBody): Promise<CallPlan> {
    return this.plan("/incoming", body);
  }
  menu(body: VoiceMenuBody): Promise<CallPlan> {
    return this.plan("/menu", body);
  }
  ringResult(body: VoiceRingResultBody): Promise<CallPlan> {
    return this.plan("/ring-result", body);
  }
  outbound(body: VoiceOutboundBody): Promise<CallPlan> {
    return this.plan("/outbound", body);
  }

  private async event(path: string, body: unknown): Promise<Response | null> {
    try {
      return await this.post(path, body, this.eventTimeoutMs);
    } catch (err) {
      this.o.logger.warn({ path, error: (err as Error).message }, "api event failed");
      return null;
    }
  }

  async recordingUploadUrl(
    body: VoiceRecordingUploadUrlBody,
  ): Promise<VoiceRecordingUploadUrlResponse | null> {
    const res = await this.event("/recording/upload-url", body);
    if (!res?.ok) return null;
    const parsed = VoiceRecordingUploadUrlResponse.safeParse(await res.json().catch(() => null));
    return parsed.success ? parsed.data : null;
  }

  async recordingStored(body: VoiceRecordingStoredBody): Promise<boolean> {
    return (await this.event("/recording/stored", body))?.ok ?? false;
  }

  async ended(body: VoiceEndedBody): Promise<boolean> {
    return (await this.event("/ended", body))?.ok ?? false;
  }

  async putFile(url: string, filePath: string, contentType: string): Promise<boolean> {
    try {
      const data = await readFile(filePath);
      const res = await fetch(url, {
        method: "PUT",
        headers: { "Content-Type": contentType, "Content-Length": String(data.length) },
        body: data,
        signal: AbortSignal.timeout(5 * 60_000),
      });
      // Never log the url: it is a signed link.
      if (!res.ok) this.o.logger.warn({ status: res.status }, "recording upload refused");
      return res.ok;
    } catch (err) {
      this.o.logger.warn({ error: (err as Error).name }, "recording upload failed");
      return false;
    }
  }
}
