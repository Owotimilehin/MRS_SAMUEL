/**
 * The voice bridge: drives Asterisk through ARI and talks to the suite API.
 * Spec: docs/specs/suite/16-voice-asterisk.md, section 6.
 */
import path from "node:path";
import { HttpVoiceApi } from "./api-client.js";
import { HttpAri } from "./ari.js";
import { AudioResolver } from "./audio.js";
import { ConfigError, loadConfig, type BridgeConfig } from "./config.js";
import { Credentials } from "./credentials.js";
import { FallbackSweep } from "./fallback-sweep.js";
import { spawnFfmpeg } from "./files.js";
import { startHttpServer } from "./http.js";
import { createLogger } from "./log.js";
import { PlanRunner } from "./plan-runner.js";
import { EventQueue } from "./queue.js";
import { Recordings } from "./recording.js";

const DRAIN_LIMIT_MS = 10 * 60_000;

async function main(): Promise<void> {
  let config: BridgeConfig;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
  const logger = createLogger(config.logLevel);
  const ffmpeg = spawnFfmpeg(config.ffmpegPath);

  const ari = new HttpAri({
    baseUrl: config.ariUrl,
    username: config.ariUsername,
    password: config.ariPassword,
    app: config.ariApp,
    logger,
  });
  const api = new HttpVoiceApi({ baseUrl: config.suiteApiUrl, secret: config.voiceBridgeSecret, logger });
  const recordings = new Recordings({
    recordingDir: config.recordingDir,
    spoolDir: config.spoolDir,
    ffmpeg,
    api,
    logger,
  });
  await recordings.init();

  const queue = new EventQueue({
    file: path.join(config.spoolDir, "queue", "events.jsonl"),
    logger,
    handler: async (item) => {
      switch (item.type) {
        case "recording":
          return recordings.upload(item);
        case "ended":
          return (await api.ended(item.body)) ? "done" : "retry";
        case "ring-result":
          try {
            await api.ringResult(item.body);
            return "done";
          } catch {
            return "retry";
          }
      }
    },
    onExpired: (entry) => recordings.expired(entry),
  });
  await queue.load();
  recordings.setQueue(queue);

  const audio = new AudioResolver({
    cacheDir: config.soundCacheDir,
    soundsRoot: config.soundsRoot,
    promptDir: config.promptSoundsDir,
    ffmpeg,
    logger,
  });

  // The runner and the credentials need each other: logins of people on a
  // live call are never swept, and only live logins are rung.
  let runner: PlanRunner | null = null;
  const credentials = new Credentials({
    ari,
    logger,
    liveUserIds: () => runner?.liveUserIds() ?? new Set(),
  });
  runner = new PlanRunner({
    ari,
    api,
    audio,
    recordings,
    queue,
    credentials,
    logger,
    trunkEndpoint: config.trunkEndpoint,
    toneZone: config.toneZone,
  });
  const liveRunner = runner;
  ari.onEvent((e) => liveRunner.handleEvent(e));
  // Asterisk keeps staff logins in memory only: after a reconnect, write them again.
  ari.onReconnect(() => void credentials.reassertAll());

  const sweep = new FallbackSweep({
    dirs: [config.fallbackDir, recordings.emergencyDir],
    api,
    recordings,
    queue,
    logger,
  });

  const server = await startHttpServer(
    {
      secret: config.voiceBridgeSecret,
      logger,
      mint: (userId, canAnswer) => credentials.mint(userId, canAnswer),
      redirect: (callId, plan) => liveRunner.redirect(callId, plan),
      health: async () => {
        const asterisk = ari.isConnected() && (await ari.ping());
        const trunkEp = asterisk
          ? await ari.getEndpoint("PJSIP", config.trunkEndpoint).catch(() => null)
          : null;
        return {
          ok: asterisk,
          asterisk,
          trunk: trunkEp?.state === "online",
          calls: liveRunner.liveCount(),
        };
      },
    },
    config.httpHost,
    config.httpPort,
  );
  logger.info({ host: config.httpHost, port: config.httpPort }, "http listening");

  await ari.connect();
  await credentials.cleanupLeftovers().catch((err: Error) =>
    logger.error({ error: err.message }, "could not clean up leftover sip logins"),
  );
  credentials.start();
  queue.start();
  void queue.flush();
  void sweep.sweep();
  sweep.start();
  logger.info("voice bridge ready");

  let stopping = false;
  const stop = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal, calls: liveRunner.liveCount() }, "stopping: no new calls, waiting for live ones");
    liveRunner.stopAccepting();
    const idle = await liveRunner.whenIdle(DRAIN_LIMIT_MS);
    if (!idle) logger.warn({ calls: liveRunner.liveCount() }, "stopping with calls still live");
    sweep.stop();
    credentials.stop();
    queue.stop();
    await queue.flush().catch(() => undefined);
    server.close();
    await ari.close();
    logger.info("stopped");
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));
}

main().catch((err: Error) => {
  console.error(`voice bridge failed to start: ${err.message}`);
  process.exit(1);
});
