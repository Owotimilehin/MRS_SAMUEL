import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { HttpAri, type AriEvent } from "./ari.js";
import { silentLogger, until } from "./test-fakes.js";

interface Req {
  method: string;
  url: string;
  body: string;
  auth: string | undefined;
}

let server: Server | null = null;
let wss: WebSocketServer | null = null;
let ari: HttpAri | null = null;

afterEach(async () => {
  await ari?.close();
  wss?.close();
  server?.closeAllConnections();
  server?.close();
  ari = null;
  wss = null;
  server = null;
});

async function fakeAsterisk(reply: (r: Req) => { status: number; body?: unknown } = () => ({ status: 200 })) {
  const reqs: Req[] = [];
  const sockets: WebSocket[] = [];
  const wsUrls: string[] = [];
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const r: Req = { method: req.method!, url: req.url!, body, auth: req.headers.authorization };
      reqs.push(r);
      const out = reply(r);
      res.writeHead(out.status, { "Content-Type": "application/json" }).end(out.body ? JSON.stringify(out.body) : "");
    });
  });
  wss = new WebSocketServer({ server });
  wss.on("connection", (s, req) => {
    sockets.push(s);
    wsUrls.push(req.url ?? "");
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/ari`;
  ari = new HttpAri({ baseUrl: base, username: "bridge", password: "pw", logger: silentLogger });
  return { reqs, sockets, wsUrls, ari };
}

describe("HttpAri", () => {
  it("connects the event socket for app msvoice and dispatches known events", async () => {
    const f = await fakeAsterisk();
    const events: AriEvent[] = [];
    f.ari.onEvent((e) => events.push(e));
    await f.ari.connect();
    expect(f.wsUrls[0]).toBe("/ari/events?app=msvoice&subscribeAll=false");
    f.sockets[0]!.send(JSON.stringify({ type: "StasisStart", args: ["inbound"], channel: { id: "1.1" } }));
    f.sockets[0]!.send(JSON.stringify({ type: "SomethingElse" }));
    f.sockets[0]!.send("not json");
    await until(() => events.length === 1);
    expect(events[0]).toMatchObject({ type: "StasisStart", args: ["inbound"] });
  });

  it("reconnects after the socket drops and tells the reconnect handlers", async () => {
    const f = await fakeAsterisk();
    let reconnects = 0;
    f.ari.onReconnect(() => reconnects++);
    await f.ari.connect();
    expect(reconnects).toBe(0);
    f.sockets[0]!.terminate();
    await until(() => !f.ari.isConnected(), 2000);
    await until(() => f.sockets.length === 2 && f.ari.isConnected(), 3000, "reconnect");
    expect(reconnects).toBe(1);
  });

  it("uses the real ARI paths", async () => {
    const f = await fakeAsterisk((r) =>
      r.url.startsWith("/ari/channels?") || r.url.startsWith("/ari/channels/create")
        ? { status: 200, body: { id: "x" } }
        : { status: 200 },
    );
    const a = f.ari;
    await a.originate({
      endpoint: "PJSIP/u-abc",
      appArgs: "leg,1.1,abc",
      channelId: "leg-1",
      originator: "1.1",
      callerId: '"Ada" <+2348012345678>',
      timeoutS: 25,
      variables: { "PJSIP_HEADER(add,X-MS-Call-Id)": "m-1" },
    });
    await a.createChannel({ endpoint: "PJSIP/+2348012345678@signals", appArgs: "dialed,1.1", channelId: "d-1" });
    await a.dial("d-1", 30);
    await a.play("1.1", "sound:ms-trouble", "pb-1");
    await a.record("snoop-1", { name: "n1", format: "wav", maxDurationSeconds: 0, beep: false, terminateOn: "none" });
    await a.snoop("1.1", "snoop-1", "snoop,1.1");
    await a.stopRecording("n1");
    await a.createBridge("b-1");
    await a.addChannel("b-1", "1.1");
    await a.putConfig("res_pjsip", "endpoint", "u-abc", [{ attribute: "webrtc", value: "yes" }]);
    await a.deleteConfig("res_pjsip", "aor", "u-abc");
    await a.getEndpoint("PJSIP", "u-abc");
    await a.continueInDialplan("1.1", "fallback-voicemail", "s", 1);

    const u = (i: number) => decodeURIComponent(f.reqs[i]!.url);
    const q = (i: number) => new URL(`http://x${f.reqs[i]!.url}`).searchParams;
    expect(f.reqs[0]!.method).toBe("POST");
    expect(f.reqs[0]!.url.startsWith("/ari/channels?")).toBe(true);
    expect(Object.fromEntries(q(0))).toEqual({
      endpoint: "PJSIP/u-abc",
      app: "msvoice",
      appArgs: "leg,1.1,abc",
      channelId: "leg-1",
      timeout: "25",
      originator: "1.1",
      callerId: '"Ada" <+2348012345678>',
    });
    expect(JSON.parse(f.reqs[0]!.body)).toEqual({ variables: { "PJSIP_HEADER(add,X-MS-Call-Id)": "m-1" } });
    expect(f.reqs[0]!.auth).toBe("Basic " + Buffer.from("bridge:pw").toString("base64"));
    expect(u(1).startsWith("/ari/channels/create?")).toBe(true);
    expect(u(2)).toBe("/ari/channels/d-1/dial?timeout=30");
    expect(u(3)).toBe("/ari/channels/1.1/play/pb-1?media=sound:ms-trouble");
    expect(u(4).startsWith("/ari/channels/snoop-1/record?")).toBe(true);
    expect(Object.fromEntries(q(4))).toMatchObject({ name: "n1", format: "wav", ifExists: "overwrite", beep: "false" });
    expect(Object.fromEntries(q(5))).toMatchObject({ spy: "in", app: "msvoice", appArgs: "snoop,1.1" });
    expect(u(5).startsWith("/ari/channels/1.1/snoop/snoop-1?")).toBe(true);
    expect(u(6)).toBe("/ari/recordings/live/n1/stop");
    expect(u(7)).toBe("/ari/bridges/b-1?type=mixing");
    expect(u(8)).toBe("/ari/bridges/b-1/addChannel?channel=1.1");
    expect([f.reqs[9]!.method, u(9)]).toEqual(["PUT", "/ari/asterisk/config/dynamic/res_pjsip/endpoint/u-abc"]);
    expect(JSON.parse(f.reqs[9]!.body)).toEqual({ fields: [{ attribute: "webrtc", value: "yes" }] });
    expect([f.reqs[10]!.method, u(10)]).toEqual(["DELETE", "/ari/asterisk/config/dynamic/res_pjsip/aor/u-abc"]);
    expect(u(11)).toBe("/ari/endpoints/PJSIP/u-abc");
    expect(u(12)).toBe("/ari/channels/1.1/continue?context=fallback-voicemail&extension=s&priority=1");
  });

  it("treats 404 as absent and retries a hang-up without an unknown reason", async () => {
    const f = await fakeAsterisk((r) => {
      if (r.url.includes("reason=")) return { status: 400 };
      return { status: 404 };
    });
    await f.ari.hangup("1.1", "answered_elsewhere");
    expect(f.reqs.map((r) => `${r.method} ${r.url}`)).toEqual([
      "DELETE /ari/channels/1.1?reason=answered_elsewhere",
      "DELETE /ari/channels/1.1",
    ]);
    expect(await f.ari.getEndpoint("PJSIP", "u-x")).toBeNull();
    await expect(f.ari.deleteConfig("res_pjsip", "auth", "u-x")).resolves.toBeUndefined();
    await expect(f.ari.answer("1.1")).rejects.toThrow("ARI POST /channels/1.1/answer -> 404");
  });
});
