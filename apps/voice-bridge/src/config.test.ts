import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const base = {
  SUITE_API_URL: "https://api.example.com/",
  VOICE_BRIDGE_SECRET: "x",
  ARI_USERNAME: "u",
  ARI_PASSWORD: "p",
};

describe("loadConfig", () => {
  it("names every missing required variable, without values", () => {
    expect(() => loadConfig({ SUITE_API_URL: "https://a", ARI_PASSWORD: "p" })).toThrow(
      "Missing required environment variable(s): VOICE_BRIDGE_SECRET, ARI_USERNAME",
    );
  });

  it("applies the defaults", () => {
    const c = loadConfig(base);
    expect(c).toMatchObject({
      suiteApiUrl: "https://api.example.com",
      ariUrl: "http://127.0.0.1:8088/ari",
      httpHost: "127.0.0.1",
      httpPort: 8090,
      spoolDir: "/var/spool/ms-bridge",
      recordingDir: "/var/spool/asterisk/recording",
      fallbackDir: "/var/spool/asterisk/ms-fallback",
      soundCacheDir: "/var/lib/asterisk/sounds/ms-cache",
      soundsRoot: "/var/lib/asterisk/sounds",
      promptSoundsDir: "/var/lib/asterisk/sounds/ms",
      ariApp: "msvoice",
      trunkEndpoint: "signals",
    });
  });

  it("rejects a bad port and a bad URL", () => {
    expect(() => loadConfig({ ...base, BRIDGE_HTTP_PORT: "nope" })).toThrow("BRIDGE_HTTP_PORT");
    expect(() => loadConfig({ ...base, SUITE_API_URL: "not a url" })).toThrow("SUITE_API_URL");
  });
});
