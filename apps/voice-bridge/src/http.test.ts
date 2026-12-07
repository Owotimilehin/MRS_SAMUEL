import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { CallPlan } from "@ms/shared";
import { afterEach, describe, expect, it } from "vitest";
import { startHttpServer, type HttpDeps } from "./http.js";
import { signedHeaders } from "./signing.js";
import { silentLogger } from "./test-fakes.js";

const SECRET = "test-secret";
const ADA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
let server: Server | null = null;

afterEach(() => {
  server?.close();
  server = null;
});

async function start(overrides: Partial<HttpDeps> = {}) {
  const redirects: { id: string; plan: CallPlan }[] = [];
  const deps: HttpDeps = {
    secret: SECRET,
    logger: silentLogger,
    mint: async (userId) => ({
      username: `u-${userId}`,
      password: "p".repeat(32),
      expires_at: "2026-12-03T12:00:00.000Z",
    }),
    redirect: (id, plan) => {
      redirects.push({ id, plan });
      return id === "live" ? "ok" : id === "ringing" ? "conflict" : "not_found";
    },
    health: async () => ({ ok: true, asterisk: true, trunk: false, calls: 2 }),
    ...overrides,
  };
  server = await startHttpServer(deps, "127.0.0.1", 0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (method: string, p: string, body?: unknown, sign = true, headers: Record<string, string> = {}) => {
    const raw = body === undefined ? "" : JSON.stringify(body);
    return fetch(base + p, {
      method,
      headers: { "Content-Type": "application/json", ...(sign ? signedHeaders(SECRET, raw) : {}), ...headers },
      ...(method === "GET" ? {} : { body: raw }),
    });
  };
  return { call, redirects };
}

describe("bridge HTTP server", () => {
  it("/health tells unsigned callers only { ok }, signed callers everything", async () => {
    const s = await start();
    const unsigned = await s.call("GET", "/health", undefined, false);
    expect(unsigned.status).toBe(200);
    expect(await unsigned.json()).toEqual({ ok: true });
    const signed = await s.call("GET", "/bridge/health");
    expect(await signed.json()).toEqual({ ok: true, asterisk: true, trunk: false, calls: 2 });
  });

  it("/health is 503 when Asterisk is not reachable", async () => {
    const s = await start({ health: async () => ({ ok: false, asterisk: false, trunk: false, calls: 0 }) });
    const r = await s.call("GET", "/health", undefined, false);
    expect(r.status).toBe(503);
  });

  it("/credentials needs a valid signature", async () => {
    const s = await start();
    expect((await s.call("POST", "/credentials", { user_id: ADA, can_answer: true }, false)).status).toBe(403);
    const stale = await s.call("POST", "/credentials", { user_id: ADA, can_answer: true }, false, {
      "x-ms-timestamp": "1700000000",
      "x-ms-signature": "0".repeat(64),
    });
    expect(stale.status).toBe(403);
    const ok = await s.call("POST", "/bridge/credentials", { user_id: ADA, can_answer: true });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ username: `u-${ADA}` });
  });

  it("a signature over a different body is refused", async () => {
    const s = await start();
    const headers = signedHeaders(SECRET, JSON.stringify({ user_id: ADA, can_answer: false }));
    const r = await s.call("POST", "/credentials", { user_id: ADA, can_answer: true }, false, headers);
    expect(r.status).toBe(403);
  });

  it("/credentials validates the body and reports Asterisk failures as 502", async () => {
    const s = await start({
      mint: async () => {
        throw new Error("ari down");
      },
    });
    expect((await s.call("POST", "/credentials", { user_id: "nope", can_answer: true })).status).toBe(400);
    expect((await s.call("POST", "/credentials", { user_id: ADA, can_answer: true })).status).toBe(502);
  });

  it("/calls/:id/redirect: 204, 409 and 404", async () => {
    const s = await start();
    const plan: CallPlan = { msCallId: null, steps: [{ do: "play", audio: { prompt: "hold_transfer" } }] };
    expect((await s.call("POST", "/calls/live/redirect", { plan })).status).toBe(204);
    expect((await s.call("POST", "/bridge/calls/ringing/redirect", { plan })).status).toBe(409);
    expect((await s.call("POST", "/calls/unknown/redirect", { plan })).status).toBe(404);
    expect((await s.call("POST", "/calls/live/redirect", { plan: { steps: "x" } })).status).toBe(400);
    expect((await s.call("POST", "/calls/live/redirect", { plan }, false)).status).toBe(403);
    expect(s.redirects[0]).toEqual({ id: "live", plan });
  });

  it("unknown routes are 404", async () => {
    const s = await start();
    expect((await s.call("GET", "/nope")).status).toBe(404);
    expect((await s.call("GET", "/credentials")).status).toBe(405);
  });
});

describe("listening on several addresses", () => {
  it("parses a comma-separated host list, dropping blanks and repeats", async () => {
    const { parseHttpHosts } = await import("./http.js");
    expect(parseHttpHosts("127.0.0.1, 172.17.0.1,,127.0.0.1 ")).toEqual(["127.0.0.1", "172.17.0.1"]);
    expect(parseHttpHosts(" ")).toEqual([]);
  });
});
