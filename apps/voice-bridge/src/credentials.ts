/**
 * One-hour SIP logins for staff browsers (spec 16, section 6, "Credentials").
 *
 * POST /credentials writes three PJSIP objects named u-<user id> through ARI
 * dynamic configuration (auth, aor, endpoint). A login is stable per user:
 * while it is unexpired, another call (a second tab, or the browser's refresh
 * 5 minutes before the hour) returns the SAME password and pushes the expiry
 * out to now + 1 hour, so one tab never breaks another's registration. A new
 * password is minted only once the previous one has expired. Nothing is stored
 * on disk: passwords and expiry times live in memory, a sweep every minute removes logins past their
 * hour that have no live call, and on start any u-* objects left over from a
 * previous run are removed.
 *
 * Needs Asterisk's sorcery to keep res_pjsip endpoint/auth/aor in memory
 * (open question D1 in the spec).
 */
import { randomBytes } from "node:crypto";
import { voiceEndpointFor, type BridgeCredentialsResponse } from "@ms/shared";
import type { Logger } from "pino";
import type { Ari } from "./ari.js";

export const LOGIN_TTL_MS = 60 * 60 * 1000;
const PJSIP = "res_pjsip";

interface Login {
  password: string;
  expiresAt: number;
  canAnswer: boolean;
}

export interface CredentialsOptions {
  ari: Ari;
  logger: Logger;
  /** User ids on a live call right now; their login is kept until the call ends. */
  liveUserIds: () => Set<string>;
  now?: () => number;
}

/** 32 random characters from [A-Za-z0-9_-]. */
export function generatePassword(): string {
  return randomBytes(24).toString("base64url");
}

export class Credentials {
  private logins = new Map<string, Login>();
  private timer: NodeJS.Timeout | null = null;
  private readonly now: () => number;
  /** Mints and sweeps run one at a time so a sweep never deletes a login minted mid-sweep. */
  private lock: Promise<unknown> = Promise.resolve();

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => undefined);
    return run;
  }

  constructor(private readonly o: CredentialsOptions) {
    this.now = o.now ?? Date.now;
  }

  mint(userId: string, canAnswer: boolean): Promise<BridgeCredentialsResponse> {
    return this.serial(() => this.doMint(userId, canAnswer));
  }

  private async doMint(userId: string, canAnswer: boolean): Promise<BridgeCredentialsResponse> {
    const id = voiceEndpointFor(userId);
    const current = this.logins.get(userId);
    const reuse = !!current && current.expiresAt > this.now();
    const password = reuse ? current.password : generatePassword();
    // Written every time, also when reusing: Asterisk may have restarted and lost them.
    await this.writeObjects(id, password);
    const expiresAt = this.now() + LOGIN_TTL_MS;
    this.logins.set(userId, { password, expiresAt, canAnswer });
    this.o.logger.info({ endpoint: id, canAnswer, renewed: reuse }, reuse ? "sip login extended" : "sip login minted");
    return { username: id, password, expires_at: new Date(expiresAt).toISOString() };
  }

  private async writeObjects(id: string, password: string): Promise<void> {
    const { ari } = this.o;
    // Order matters: the endpoint refers to the auth and the aor.
    await ari.putConfig(PJSIP, "auth", id, [
      { attribute: "auth_type", value: "userpass" },
      { attribute: "username", value: id },
      { attribute: "password", value: password },
    ]);
    await ari.putConfig(PJSIP, "aor", id, [
      { attribute: "max_contacts", value: "3" },
      { attribute: "remove_existing", value: "yes" },
    ]);
    await ari.putConfig(PJSIP, "endpoint", id, [
      { attribute: "webrtc", value: "yes" },
      { attribute: "context", value: "from-staff" },
      { attribute: "disallow", value: "all" },
      { attribute: "allow", value: "alaw,ulaw" },
      { attribute: "direct_media", value: "no" },
      { attribute: "auth", value: id },
      { attribute: "aors", value: id },
    ]);
  }

  /**
   * After the ARI socket comes back (Asterisk may have restarted and lost its
   * in-memory objects): write every unexpired login again, same password.
   */
  reassertAll(): Promise<number> {
    return this.serial(async () => {
      let n = 0;
      for (const [userId, login] of [...this.logins]) {
        if (login.expiresAt <= this.now()) continue;
        await this.writeObjects(voiceEndpointFor(userId), login.password).catch((err: Error) =>
          this.o.logger.warn({ endpoint: voiceEndpointFor(userId), error: err.message }, "could not re-assert sip login"),
        );
        n++;
      }
      if (n) this.o.logger.info({ count: n }, "sip logins re-asserted");
      return n;
    });
  }

  /** May this user's browser be rung? (a live, unexpired login that can answer) */
  isRingable(userId: string): boolean {
    const l = this.logins.get(userId);
    return !!l && l.canAnswer && l.expiresAt > this.now();
  }

  count(): number {
    return this.logins.size;
  }

  private async remove(id: string): Promise<void> {
    const { ari } = this.o;
    for (const type of ["endpoint", "aor", "auth"]) {
      await ari.deleteConfig(PJSIP, type, id).catch((err: Error) => {
        this.o.logger.warn({ endpoint: id, type, error: err.message }, "could not delete sip object");
      });
    }
  }

  /** Remove logins past their hour, except for people on a live call. */
  sweep(): Promise<number> {
    return this.serial(() => this.doSweep());
  }

  private async doSweep(): Promise<number> {
    const live = this.o.liveUserIds();
    const now = this.now();
    let removed = 0;
    for (const [userId, login] of [...this.logins]) {
      if (login.expiresAt > now || live.has(userId)) continue;
      await this.remove(voiceEndpointFor(userId));
      this.logins.delete(userId);
      removed++;
    }
    if (removed) this.o.logger.info({ removed }, "expired sip logins removed");
    return removed;
  }

  /** On start: remove every u-* object a previous run left behind. */
  async cleanupLeftovers(): Promise<number> {
    const endpoints = await this.o.ari.listEndpoints();
    const leftovers = endpoints.filter((e) => e.technology === "PJSIP" && e.resource.startsWith("u-"));
    for (const e of leftovers) await this.remove(e.resource);
    if (leftovers.length) this.o.logger.info({ removed: leftovers.length }, "leftover sip logins removed");
    return leftovers.length;
  }

  start(intervalMs = 60_000): void {
    this.stop();
    this.timer = setInterval(() => void this.sweep().catch(() => undefined), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
