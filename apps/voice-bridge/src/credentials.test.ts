import { describe, expect, it } from "vitest";
import { Credentials, LOGIN_TTL_MS, generatePassword } from "./credentials.js";
import { FakeAri, silentLogger } from "./test-fakes.js";

const ADA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function setup() {
  const ari = new FakeAri("/tmp");
  let now = 1_000_000;
  const live = new Set<string>();
  const c = new Credentials({ ari, logger: silentLogger, liveUserIds: () => live, now: () => now });
  return { ari, c, live, advance: (ms: number) => (now += ms), now: () => now };
}

describe("Credentials", () => {
  it("generates 32-character passwords", () => {
    const p = generatePassword();
    expect(p).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(generatePassword()).not.toBe(p);
  });

  it("writes auth, aor and endpoint u-<user id> through dynamic config", async () => {
    const t = setup();
    const r = await t.c.mint(ADA, true);
    expect(r.username).toBe(`u-${ADA}`);
    expect(new Date(r.expires_at).getTime()).toBe(t.now() + LOGIN_TTL_MS);
    expect(t.ari.of("putConfig").map((a) => a[1])).toEqual(["auth", "aor", "endpoint"]);
    const fields = (type: string) =>
      Object.fromEntries((t.ari.config.get(`res_pjsip/${type}/u-${ADA}`) ?? []).map((f) => [f.attribute, f.value]));
    expect(fields("auth")).toEqual({ auth_type: "userpass", username: `u-${ADA}`, password: r.password });
    expect(fields("aor")).toEqual({ max_contacts: "3", remove_existing: "yes" });
    expect(fields("endpoint")).toMatchObject({
      webrtc: "yes",
      context: "from-staff",
      allow: "alaw,ulaw",
      auth: `u-${ADA}`,
      aors: `u-${ADA}`,
    });
    expect(t.c.isRingable(ADA)).toBe(true);
  });

  it("is stable per user: a second call returns the same password and extends the expiry", async () => {
    const t = setup();
    const first = await t.c.mint(ADA, false);
    t.advance(50 * 60_000);
    const second = await t.c.mint(ADA, true);
    expect(second.password).toBe(first.password);
    expect(new Date(second.expires_at).getTime()).toBe(t.now() + LOGIN_TTL_MS);
    // Objects are re-asserted (Asterisk may have restarted); can_answer follows the latest call.
    expect(t.ari.of("putConfig")).toHaveLength(6);
    expect(t.c.isRingable(ADA)).toBe(true);
    t.advance(LOGIN_TTL_MS - 1);
    expect(t.c.isRingable(ADA)).toBe(true);
  });

  it("mints a new password once the previous one has expired", async () => {
    const t = setup();
    const first = await t.c.mint(ADA, true);
    t.advance(LOGIN_TTL_MS + 1);
    const second = await t.c.mint(ADA, true);
    expect(second.password).not.toBe(first.password);
    const auth = t.ari.config.get(`res_pjsip/auth/u-${ADA}`)!;
    expect(auth.find((f) => f.attribute === "password")?.value).toBe(second.password);
  });

  it("after Asterisk restarts, re-asserts every unexpired login with the same password", async () => {
    const t = setup();
    const ada = await t.c.mint(ADA, true);
    await t.c.mint(BOB, true);
    t.advance(LOGIN_TTL_MS - 1000);
    await t.c.mint(ADA, true); // ADA renewed; BOB about to lapse
    t.advance(2000);
    t.ari.config.clear(); // the memory store was wiped
    expect(await t.c.reassertAll()).toBe(1);
    const auth = t.ari.config.get(`res_pjsip/auth/u-${ADA}`)!;
    expect(auth.find((f) => f.attribute === "password")?.value).toBe(ada.password);
    expect(t.ari.config.has(`res_pjsip/endpoint/u-${ADA}`)).toBe(true);
    expect(t.ari.config.has(`res_pjsip/endpoint/u-${BOB}`)).toBe(false);
    const ep = Object.fromEntries(t.ari.config.get(`res_pjsip/endpoint/u-${ADA}`)!.map((f) => [f.attribute, f.value]));
    expect(ep.direct_media).toBe("no");
  });

  it("a login that may only place calls is never ringable", async () => {
    const t = setup();
    await t.c.mint(BOB, false);
    expect(t.c.isRingable(BOB)).toBe(false);
  });

  it("the sweep removes logins past their hour, except people on a live call", async () => {
    const t = setup();
    await t.c.mint(ADA, true);
    await t.c.mint(BOB, true);
    expect(await t.c.sweep()).toBe(0);
    t.advance(LOGIN_TTL_MS + 1);
    t.live.add(BOB);
    expect(t.c.isRingable(ADA)).toBe(false);
    expect(await t.c.sweep()).toBe(1);
    expect(t.ari.config.has(`res_pjsip/endpoint/u-${ADA}`)).toBe(false);
    expect(t.ari.config.has(`res_pjsip/auth/u-${ADA}`)).toBe(false);
    expect(t.ari.config.has(`res_pjsip/aor/u-${ADA}`)).toBe(false);
    expect(t.ari.config.has(`res_pjsip/endpoint/u-${BOB}`)).toBe(true);
    // Still on the call a while later: still kept.
    t.advance(10 * 60_000);
    expect(await t.c.sweep()).toBe(0);
    expect(t.ari.config.has(`res_pjsip/auth/u-${BOB}`)).toBe(true);
    t.live.clear();
    expect(await t.c.sweep()).toBe(1);
    expect(t.c.count()).toBe(0);
  });

  it("on start, removes u-* objects left over from a previous run (and nothing else)", async () => {
    const t = setup();
    t.ari.config.set(`res_pjsip/endpoint/u-${ADA}`, []);
    t.ari.config.set(`res_pjsip/aor/u-${ADA}`, []);
    t.ari.config.set(`res_pjsip/auth/u-${ADA}`, []);
    t.ari.extraEndpoints.push({ technology: "PJSIP", resource: "signals", state: "online", channel_ids: [] });
    expect(await t.c.cleanupLeftovers()).toBe(1);
    expect(t.ari.config.size).toBe(0);
    expect(t.ari.of("deleteConfig").map((a) => a[2])).not.toContain("signals");
  });
});
