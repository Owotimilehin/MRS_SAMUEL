# @ms/voice-bridge

A small Node 22 service that runs on the voice server next to Asterisk. It drives Asterisk through ARI (the Asterisk REST Interface) and asks the suite API what to do with each call, over signed HTTPS.

Spec: `docs/specs/suite/16-voice-asterisk.md`, section 6. The contract it shares with the API is `packages/shared/src/voice.ts`.

- **Asterisk is dumb.** Every call enters the Stasis app `msvoice`. Hours, menus and ring groups live in the suite.
- **The API decides, the bridge executes.** The bridge asks `/v1/voice/*` for a call plan, runs its steps, reports back, runs the next plan.
- **No database.** State is per call, in memory. Events that must reach the API wait in an on-disk queue.

## Running

```
pnpm --filter @ms/voice-bridge build
node apps/voice-bridge/dist/index.js
```

Needs `ffmpeg` on the PATH (or `FFMPEG_PATH`). Logs are JSON on stdout. On SIGTERM it stops taking calls (new inbound calls are sent to the dialplan's `fallback-voicemail`), waits up to 10 minutes for live calls to end, flushes the queue and exits.

## Environment (names only)

Required (spec 5.6). A missing one stops the service at start with the variable's name:

| Name | What it is |
|---|---|
| `SUITE_API_URL` | The suite API base, e.g. the production API host. The bridge calls `<SUITE_API_URL>/v1/voice/*` |
| `VOICE_BRIDGE_SECRET` | Shared HMAC signing secret (same value as on the suite server) |
| `ARI_USERNAME`, `ARI_PASSWORD` | The ARI user in `ari.conf` |

Optional, with defaults that match the voice server layout below:

| Name | Default | What it is |
|---|---|---|
| `ARI_URL` | `http://127.0.0.1:8088/ari` | ARI base (HTTP and WebSocket) |
| `ARI_APP` | `msvoice` | Stasis application name |
| `BRIDGE_HTTP_HOST` | `127.0.0.1` | Where the bridge's HTTP server listens. A comma-separated list is allowed: on the shared suite server it is `127.0.0.1,172.17.0.1` (loopback for the healthcheck, Docker's bridge gateway so the suite API container can reach it). Never a public address |
| `BRIDGE_HTTP_PORT` | `8090` | |
| `BRIDGE_SPOOL_DIR` | `/var/spool/ms-bridge` | `queue/events.jsonl`, `pending/`, `failed/`, `emergency/`, `rejected/` |
| `ASTERISK_RECORDING_DIR` | `/var/spool/asterisk/recording` | Where Asterisk writes ARI recordings (`<name>.wav`) |
| `ASTERISK_FALLBACK_DIR` | `/var/spool/asterisk/ms-fallback` | The dialplan's fallback voicemail folder |
| `ASTERISK_SOUNDS_ROOT` | `/var/lib/asterisk/sounds` | `sound:` URIs are relative to this |
| `VOICE_SOUNDS_DIR` | `/var/lib/asterisk/sounds/ms` | Built-in prompts and `ms-beep.wav` (played as `sound:ms/<file>`) |
| `VOICE_SOUND_CACHE_DIR` | `/var/lib/asterisk/sounds/ms-cache` | Converted greetings (played as `sound:ms-cache/<hash>`) |
| `TRUNK_ENDPOINT` | `signals` | PJSIP endpoint name of the PressOne trunk |
| `RING_TONE_ZONE` | `uk` | Tone zone for the ringing tone an already-answered caller hears |
| `FFMPEG_PATH` | `ffmpeg` | |
| `LOG_LEVEL` | `info` | |

`TURN_SHARED_SECRET`, `PRESSONE_*`, `PUBLIC_IP` and the domain names are for Asterisk, coturn and Caddy, not the bridge.

## What the voice server must provide (piece D)

**Asterisk**

- ARI enabled in `http.conf` and `ari.conf`, bound to `127.0.0.1:8088`, with a user matching `ARI_USERNAME`/`ARI_PASSWORD`. The bridge uses Basic auth on both the REST calls and the event WebSocket (`/ari/events?app=msvoice&subscribeAll=false`).
- `extensions.conf`:
  - `from-signals`: `Stasis(msvoice,inbound,<called number>)` (the called number is also in `MS_CALLED`), and `Goto(fallback-voicemail,s,1)` when Stasis fails. The bridge sends the second Stasis argument to `/incoming` as `to` (falling back to the extension). The caller's number is `CALLERID(num)`.
  - `from-staff`: extension `call` → `Stasis(msvoice,outbound)`; anything else `Hangup()`.
  - `fallback-voicemail`, extension `s`: answer, play `ms/ms-trouble`, record to `/var/spool/asterisk/ms-fallback/<uniqueid>-<caller>-<called>.wav` (max 120 s). The uniqueid has no dashes; caller and called are `+` and digits, or `anonymous` / `unknown`. The bridge also sends calls here (`POST /channels/{id}/continue`, context `fallback-voicemail`, extension `s`, priority 1) while it is shutting down, so the context must take the called number from `MS_CALLED`, not `${EXTEN}`.
- `sorcery.conf`: `res_pjsip` `endpoint`, `auth` and `aor` must accept objects created at run time through ARI dynamic config (memory wizard, open question D1). Staff endpoints are named `u-<user id>`; nothing named `u-*` should be in `pjsip.conf`.
- The trunk endpoint is named `signals` (or set `TRUNK_ENDPOINT`). Give its AOR a `qualify_frequency` so `/health` can report the trunk (`trunk` = endpoint state `online`).
- The built-in prompts (`ms-recording-notice.wav`, `ms-trouble.wav`, … one per `VoicePromptId`) and `ms-beep.wav` live in `/var/lib/asterisk/sounds/ms/` and play as `sound:ms/ms-trouble`. Asterisk ships no stock sounds, so the bridge plays `sound:ms/ms-beep` itself before a voicemail recording (it records with `beep=false`).
- The `uk` tone zone (or whatever `RING_TONE_ZONE` names) exists in `indications.conf` (it ships by default).

**Shared directories.** Both containers mount these at the **same path**, and both must be able to read and write them (same uid, or group-writable):

| Path | Written by | Read by |
|---|---|---|
| `/var/spool/asterisk/recording` | Asterisk (ARI recordings) | bridge (joins, uploads, deletes) |
| `/var/spool/asterisk/ms-fallback` | Asterisk (fallback dialplan) | bridge (files and deletes) |
| `/var/lib/asterisk/sounds/ms-cache` | bridge (converted greetings) | Asterisk (plays them) |
| `/var/spool/ms-bridge` | bridge only | — |

**Network.** The bridge's HTTP server listens on `127.0.0.1:8090`. Caddy publishes it at `https://<pbx domain>/bridge/*` without stripping the prefix; the compose healthcheck calls the bare `GET /health`. The bridge accepts every route **with or without** the `/bridge` prefix. Limit `/bridge/*` to `SUITE_SERVER_IP` except `/bridge/health`.

**Container.** Node 22, `ffmpeg` installed, `network_mode: host` like the others (it only talks to `127.0.0.1` and the suite API). `node dist/index.js` after `pnpm --filter @ms/voice-bridge build`.

## HTTP routes it serves

| Route | Signed | Answer |
|---|---|---|
| `POST /credentials` `{ user_id, can_answer }` | yes | `{ username, password, expires_at }` |
| `POST /calls/:callId/redirect` `{ plan }` | yes | `204`; `404` no such live call; `409` call is not connected (or is outbound) |
| `GET /health` | optional | unsigned: `{ ok }`; signed: `{ ok, asterisk, trunk, calls }`. `503` when Asterisk is unreachable |

Bad or stale signature: `403`. Bodies over 64 KB: `413`.

## How calls map to ARI

**Inbound** (`StasisStart` args `inbound`)

1. `POST /v1/voice/incoming` `{ call_id: <channel id>, from: caller.number, to: <second Stasis arg>, caller_name }`. The call id is the customer channel's id, which is the call's `linkedid` because every other leg is created with it as `originator`.
2. `play` → `POST /channels/{id}/answer` (once), `POST /channels/{id}/play/{playbackId}?media=sound:…`, wait for `PlaybackFinished`.
3. `gather` → play; the first `ChannelDtmfReceived` stops the prompt (`DELETE /playbacks/{id}`); else wait `timeoutS` after the prompt; `POST /menu`.
4. `ring` → for each user with a live login and `GET /endpoints/PJSIP/u-<id>` state `online`: `POST /channels?endpoint=PJSIP/u-<id>&app=msvoice&appArgs=leg,<call>,<user>&originator=<customer channel>&callerId=…&timeout=…` with body `{"variables":{"PJSIP_HEADER(add,X-MS-Call-Id)":"<ms_call_id>"}}`. The caller hears `POST /channels/{id}/ring` (or a `tone:ring` playback if already answered). The first leg to send `StasisStart` wins; the rest get `DELETE /channels/{id}?reason=answered_elsewhere`. Winner: `POST /bridges/{id}?type=mixing`, add both, start recording, `POST /ring-result answered`.
5. `voicemail` → play, play `sound:ms/ms-beep`, `POST /channels/{id}/record?beep=false&terminateOn=%23&maxDurationSeconds=<maxS>&format=wav`, wait for `RecordingFinished` (or hang-up), discard under 2 s, else upload.
6. An empty plan after `answered` keeps the bridge until either side hangs up (`StasisEnd`/`ChannelDestroyed`/`ChannelHangupRequest`); the other leg is then hung up, recordings close, `/ended` is queued.

**Outbound** (`StasisStart` args `outbound`, from a staff browser dialling `call`)

1. The user id comes from the channel name `PJSIP/u-<user id>-xxxxxxxx`. `X-MS-To` and `X-MS-Number-Id` are read with `GET /channels/{id}/variable?variable=PJSIP_HEADER(read,X-MS-To)`.
2. `POST /v1/voice/outbound`; the plan has a `dial` step.
3. `dial` → refuse unless `toE164` is `+234` and ten digits (emergency plan instead). Answer the staff channel, create a mixing bridge with it, `POST /channels/create?endpoint=PJSIP/<toE164>@signals&app=msvoice&appArgs=dialed,<call>&originator=<staff channel>`, set `CALLERID(num)` and `CONNECTEDLINE(num,i)` to `callerE164`, add it to the bridge **before** `POST /channels/{id}/dial?timeout=…` so ringing and early media reach the browser. `ChannelStateChange` to `Up` = answered: take the customer out of the bridge, play the notice to them, put them back, record, `POST /ring-result answered`. `ChannelDestroyed` before answer: cause 18/19 → `no_answer`, else `failed`.

**Recording.** ARI refuses to record a channel that is in a bridge, so each leg gets a snoop channel (`POST /channels/{id}/snoop/{snoopId}?spy=in&app=msvoice&appArgs=snoop,<call>`, the audio coming *from* that leg) and the snoop channel is recorded. At the end ffmpeg joins customer (left) and staff (right) into one 2-channel 8 kHz WAV; if that fails the customer leg is uploaded alone as 1 channel. Recording ids are `<call id>:call:<n>` and `<call id>:voicemail:<n>`.

**Uploads and the queue.** `/ended`, `/recording/*` and a `/ring-result` that failed after an answer go into `<spool>/queue/events.jsonl` (one JSON line each), retried every minute until a 2xx, for 7 days. A recording waits in `<spool>/pending/` until `upload-url` → `PUT` → `stored` all succeed; after 7 days it moves to `<spool>/failed/`.

**API down.** Plan requests are tried twice, 3 s each. Then inbound callers hear `trouble` and leave a voicemail; it has no call row yet, so it is parked in `<spool>/emergency/` under the fallback file name and the fallback sweep files it (`/incoming` with `fallback: true`) once the API is back. Outbound: `trouble`, hang up. If `/ring-result` fails **after** someone answered, the call stays connected and the result is queued (never the trouble prompt mid-call).

**Fallback sweep.** On start and every 5 minutes: each `*.wav` older than 3 minutes in the fallback folder and `<spool>/emergency/` → `/incoming` (`fallback: true`) → upload as voicemail (under 2 s: discarded, the call is still logged) → `/ended`. When the API answers `msCallId: null` (withheld caller or unknown called number) the file is moved to `<spool>/rejected/` with a warning, and is not retried, so a person can still recover it.

**Credentials.** `POST /credentials` writes `PUT /asterisk/config/dynamic/res_pjsip/{auth|aor|endpoint}/u-<user id>` (auth `userpass` with a 32-character random password; aor `max_contacts=3`, `remove_existing=yes`; endpoint `webrtc=yes`, `context=from-staff`, `disallow=all`, `allow=alaw,ulaw`, `direct_media=no`). A login is stable per user: while it is unexpired, another `/credentials` call (a second tab, or the browser's refresh before the hour) returns the **same** password, moves the expiry to now + 1 hour, re-writes the three objects (in case Asterisk restarted) and takes the latest `can_answer`. A new password is made only after the old one has expired. When the ARI socket comes back after a drop (Asterisk may have restarted and wiped its memory store), every unexpired login is written again with its same password. Passwords and expiry are kept in memory only; a sweep every minute deletes logins past their hour unless that person is on a live call. On start every `u-*` endpoint is deleted. A login made with `can_answer: false` is never rung.

## To check on a real server (cannot be tested without Asterisk)

- **D1** ARI dynamic config creates PJSIP endpoint/auth/aor on Asterisk 22 with the memory wizard, and `GET /endpoints/PJSIP/u-<id>` reports `online` once a browser registers (no qualify on browser contacts).
- **D2** Early media from PressOne reaches the browser through the bridge when the customer leg is bridged before `dial`. If PressOne only sends `180 Ringing` without audio, the browser hears silence until answer: then play `tone:ring` to the staff channel while dialling.
- Caller ID on outbound: that `CONNECTEDLINE(num,i)` set before `dial` ends up in the `From` header PressOne checks.
- `PJSIP_HEADER(add,X-MS-Call-Id)` passed in the originate `variables` reaches the browser's INVITE.
- `DELETE /channels/{id}?reason=answered_elsewhere` (the bridge retries without a reason if Asterisk rejects it).
- Snoop recording (`spy=in`) gives one clean leg each, and `RecordingFinished` arrives after a hang-up.
- `RecordingFinished` duration: the bridge measures the WAV file instead, so it does not depend on it.
- The `tone:ring;tonezone=uk` media URI.
- **D3** call quality from Lagos on mobile data.
