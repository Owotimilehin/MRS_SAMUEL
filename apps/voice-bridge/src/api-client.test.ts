import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { HttpVoiceApi, PlanRequestFailed } from "./api-client.js";
import { verifySignature } from "./signing.js";
import { silentLogger } from "./test-fakes.js";

const SECRET = "s3";
const MS_CALL = "11111111-1111-4111-8111-111111111111";
let server: Server | null = null;

afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = null;
});

async function serve(handler: (req: IncomingMessage, body: string, res: ServerResponse) => void) {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => handler(req, body, res));
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

describe("HttpVoiceApi", () => {
  it("signs requests to /v1/voice/* and parses the plan", async () => {
    let signedOk = false;
    let path = "";
    const base = await serve((req, body, res) => {
      path = req.url ?? "";
      signedOk = verifySignature(
        SECRET,
        req.headers["x-ms-timestamp"] as string,
        req.headers["x-ms-signature"] as string,
        body,
      );
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ msCallId: MS_CALL, steps: [] }));
    });
    const api = new HttpVoiceApi({ baseUrl: base, secret: SECRET, logger: silentLogger });
    const plan = await api.incoming({ call_id: "1.1", from: "+2348012345678", to: "+2347127099781" });
    expect(plan).toEqual({ msCallId: MS_CALL, steps: [] });
    expect(path).toBe("/v1/voice/incoming");
    expect(signedOk).toBe(true);
  });

  it("tries a plan request twice with a timeout each, then fails", async () => {
    let hits = 0;
    const base = await serve(() => {
      hits++; // never answers
    });
    const api = new HttpVoiceApi({ baseUrl: base, secret: SECRET, logger: silentLogger, planTimeoutMs: 100 });
    const started = Date.now();
    await expect(api.menu({ ms_call_id: MS_CALL, attempt: 1 })).rejects.toBeInstanceOf(PlanRequestFailed);
    expect(hits).toBe(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
  });

  it("a second attempt can succeed; an invalid plan counts as a failure", async () => {
    let hits = 0;
    const base = await serve((_req, _body, res) => {
      hits++;
      const body = hits === 1 ? { steps: "nope" } : { msCallId: MS_CALL, steps: [{ do: "hangup" }] };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    });
    const api = new HttpVoiceApi({ baseUrl: base, secret: SECRET, logger: silentLogger });
    expect((await api.ringResult({ ms_call_id: MS_CALL, result: "no_answer" })).steps).toEqual([{ do: "hangup" }]);
    expect(hits).toBe(2);
  });

  it("events report success only on a 2xx", async () => {
    let status = 500;
    const base = await serve((_req, _body, res) => res.writeHead(status).end());
    const api = new HttpVoiceApi({ baseUrl: base, secret: SECRET, logger: silentLogger });
    expect(await api.ended({ call_id: "1.1", duration_s: 4 })).toBe(false);
    status = 204;
    expect(await api.ended({ call_id: "1.1", duration_s: 4 })).toBe(true);
    expect(await api.recordingStored({ recording_id: "1.1:call:1" })).toBe(true);
  });
});
