/**
 * The bridge's HTTP server (spec 16, sections 5.3 and 6, "HTTP server").
 *
 * Listens on 127.0.0.1:8090; Caddy publishes it at https://pbx.../bridge.
 * Every route is accepted both with and without the /bridge prefix, so the
 * proxy may strip it or pass it through.
 *
 *   POST /credentials           { user_id, can_answer } → { username, password, expires_at }
 *   POST /calls/:id/redirect    { plan } → 204 (404 unknown call, 409 not connected)
 *   GET  /health                signed: { ok, asterisk, trunk, calls }; unsigned: { ok }
 *
 * Everything except /health needs a valid signature (403 otherwise).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  BridgeCredentialsBody,
  BridgeRedirectBody,
  VOICE_SIGNATURE_HEADER,
  VOICE_TIMESTAMP_HEADER,
  type BridgeCredentialsResponse,
  type BridgeHealthResponse,
  type CallPlan,
} from "@ms/shared";
import type { Logger } from "pino";
import { verifySignature } from "./signing.js";

export const MAX_BODY_BYTES = 64 * 1024;

export interface HttpDeps {
  secret: string;
  logger: Logger;
  mint(userId: string, canAnswer: boolean): Promise<BridgeCredentialsResponse>;
  redirect(callId: string, plan: CallPlan): "ok" | "not_found" | "conflict";
  health(): Promise<{ ok: boolean; asterisk: boolean; trunk: boolean; calls: number }>;
  now?: () => number;
}

class BodyTooLarge extends Error {}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new BodyTooLarge());
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  const raw = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(raw);
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

export function createHttpHandler(d: HttpDeps): (req: IncomingMessage, res: ServerResponse) => void {
  const now = d.now ?? Date.now;
  return (req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://bridge.local");
      const route = url.pathname.replace(/^\/bridge(?=\/|$)/, "") || "/";
      let raw: string;
      try {
        raw = await readBody(req);
      } catch (err) {
        send(res, err instanceof BodyTooLarge ? 413 : 400, { error: "bad_request" });
        return;
      }
      const signed = verifySignature(
        d.secret,
        header(req, VOICE_TIMESTAMP_HEADER),
        header(req, VOICE_SIGNATURE_HEADER),
        raw,
        now(),
      );

      if (route === "/health") {
        if (req.method !== "GET") return send(res, 405, { error: "method_not_allowed" });
        const h = await d.health();
        const body: BridgeHealthResponse = signed ? h : { ok: h.ok };
        return send(res, h.ok ? 200 : 503, body);
      }

      const redirectMatch = /^\/calls\/([^/]+)\/redirect$/.exec(route);
      if (route !== "/credentials" && !redirectMatch) return send(res, 404, { error: "not_found" });
      if (req.method !== "POST") return send(res, 405, { error: "method_not_allowed" });
      if (!signed) {
        d.logger.warn({ route: redirectMatch ? "/calls/:id/redirect" : route }, "bad signature");
        return send(res, 403, { error: "forbidden" });
      }
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        return send(res, 400, { error: "invalid_json" });
      }

      if (route === "/credentials") {
        const parsed = BridgeCredentialsBody.safeParse(json);
        if (!parsed.success) return send(res, 400, { error: "invalid_body" });
        try {
          return send(res, 200, await d.mint(parsed.data.user_id, parsed.data.can_answer));
        } catch (err) {
          d.logger.error({ error: (err as Error).message }, "could not mint a sip login");
          return send(res, 502, { error: "asterisk_unavailable" });
        }
      }

      const parsed = BridgeRedirectBody.safeParse(json);
      if (!parsed.success) return send(res, 400, { error: "invalid_body" });
      const outcome = d.redirect(decodeURIComponent(redirectMatch![1]!), parsed.data.plan);
      if (outcome === "ok") return send(res, 204);
      return send(res, outcome === "not_found" ? 404 : 409, { error: outcome });
    })().catch((err: Error) => {
      d.logger.error({ error: err.message }, "http handler failed");
      if (!res.headersSent) send(res, 500, { error: "internal" });
    });
  };
}

export function startHttpServer(d: HttpDeps, host: string, port: number): Promise<Server> {
  const server = createServer(createHttpHandler(d));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

/** "127.0.0.1, 172.17.0.1" → ["127.0.0.1", "172.17.0.1"] (no blanks, no repeats). */
export function parseHttpHosts(value: string): string[] {
  return [...new Set(value.split(",").map((h) => h.trim()).filter(Boolean))];
}

/**
 * Listen on every address in a comma-separated list. On a shared server the
 * bridge listens on loopback (for the healthcheck) and on Docker's bridge
 * gateway (so the suite API container can reach it), and on nothing public.
 * If any address cannot be bound, the ones already open are closed and the
 * start fails: a half-listening bridge would look healthy while the API
 * cannot reach it.
 */
export async function startHttpServers(d: HttpDeps, hosts: string, port: number): Promise<{ hosts: string[]; close(): void }> {
  const list = parseHttpHosts(hosts);
  if (list.length === 0) throw new Error("BRIDGE_HTTP_HOST names no address to listen on");
  const servers: Server[] = [];
  try {
    for (const host of list) servers.push(await startHttpServer(d, host, port));
  } catch (err) {
    for (const s of servers) s.close();
    throw err;
  }
  return { hosts: list, close: () => servers.forEach((s) => s.close()) };
}
