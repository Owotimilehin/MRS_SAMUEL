# Suite build spec 16: Phone calls on Asterisk (replacing Twilio)

Size L, in five phases. Suggested model: Opus for phases 2 and 3 (they touch the call flow and the call bar every staff member uses). Read `00-foundation.md` first; it wins where the two disagree.

Source of the scope: the Claude Doc "Mrs. Samuel Customer Care Line — Asterisk on DigitalOcean: Build Scope" (3 Dec 2026). Owner decision, 3 Dec 2026: move from Twilio to Asterisk. This spec turns that scope into a build that reuses the phone system the suite already has.

**Gate.** Nothing in this spec that costs money or touches a live system starts until PressOne confirms, in writing, a SIP trunk for +234 712 709 9781 on the current plan (section 14, questions P1 to P9). Phase 1 needs a paid Droplet, which the owner approves.

---

## 1. Outcome

A staff member can say:

- "A customer calls +234 712 709 9781. My suite rings, in any page, with the caller's name. I answer in the browser. Nothing about the call bar looks different from before."
- "I call a customer from their chat or order. They see the Mrs. Samuel number."
- "If we are closed, or nobody answers in 25 seconds, the caller leaves a voicemail and it appears in the chat as it does today."
- "Every call has its recording, and (once Fireflies is connected) a transcript and summary, on the customer's thread."

The owner can say: "Twilio is not in the call path, and there is no per-minute fee beyond PressOne."

## 2. What exists today, and what changes

The suite already has a complete phone system built on Twilio Programmable Voice. It is configured on the server but has only carried 9 test calls (22 to 23 Nov 2026) on two US test numbers. No customer has ever called through it, so replacing the carrier breaks nothing live.

| Piece | Where | Under Asterisk |
|---|---|---|
| Call log | `inbox_call` | **Kept.** One new neutral id column (section 4) |
| Recordings, transcripts, summaries | `inbox_recording`, R2 bucket, Fireflies | **Kept.** Recordings arrive already stored, so the worker skips its Twilio download step |
| Opening hours and holidays | `inbox_hours_profile`, `inbox_hours_rule`, `inbox_holiday` | **Kept, unchanged** |
| Phone menu | `inbox_ivr_menu`, `inbox_ivr_option` | **Kept, unchanged** |
| Who rings | `inbox_team`, `inbox_team_member`, `inbox_user_number_access`, `inbox_presence` | **Kept.** Ringing a closed mobile app is lost (section 8, rule 9) |
| Business numbers | `inbox_phone_number` (`voice_provider`, `inbound_match`, `max_concurrent_calls` already exist) | **Kept.** The PressOne number is a row with `voice_provider = 'asterisk'` |
| Call flow (hours → notice → menu → ring → voicemail) | `apps/api/src/routes/voice.ts`, written as Twilio webhooks that answer in TwiML | **Logic kept, wrapper replaced** (section 5.1) |
| Browser phone | `apps/admin/src/lib/inbox-voice.ts` (Twilio Voice SDK), `CallBar.tsx`, `ConversationHeader.tsx`, suite `CallsPage.tsx` | **Screens kept.** Only the module that talks to Twilio gets a SIP.js twin (section 7) |
| Missed-call and after-hours WhatsApp follow-up | `apps/worker/src/jobs/inbox-voice.ts` `sendMissedCallFollowups` | **Kept, unchanged** (it reads `inbox_call.outcome`) |
| Calls page, call log API, metrics | `apps/api/src/routes/inbox-calls.ts`, `apps/suite/src/features/calls/` | **Kept, unchanged** |

The scope doc proposed five new tables (`calls`, `call_recordings`, `call_transcripts`, `voicemails`, `voice_agents`), DigitalOcean Spaces, and a new transcription service. None of those are built: the tables above already hold all of it, recordings stay in R2, and Fireflies stays the transcriber.

New pieces:

1. A voice server (Droplet): Asterisk, coturn, Caddy, and the bridge service.
2. `apps/voice-bridge`: a small TypeScript service on that server. It drives Asterisk and talks to the suite API.
3. A provider-neutral call flow in the API, plus one new webhook route for the bridge.
4. A SIP.js browser phone behind the existing `useVoice` interface.

## 3. Architecture

```
Customer's phone
   │  Nigerian phone network
PressOne  (number +234 712 709 9781, SIP trunk)
   │  SIP + audio (G.711)
Voice Droplet, LON1: pbx.mrssamuel.com  ───────────────────────────┐
   Asterisk 22 LTS (PJSIP)  ◄─ ARI, localhost only ─►  voice-bridge │
   coturn (TURN)       Caddy (TLS for WSS and the bridge's HTTPS)   │
   │  WebRTC: SIP over WSS + DTLS-SRTP audio                        │ HTTPS, signed (HMAC)
Staff browser (suite call bar, SIP.js)                              │
   │  HTTPS (existing session)                                      │
Suite API  api.mrssamuel.com  ◄─────────────────────────────────────┘
   Postgres · R2 (recordings) · worker (Fireflies, WhatsApp follow-up)
```

Three rules shape the design:

- **Asterisk is dumb.** Its dialplan does one thing: hand every call to the bridge (`Stasis(msvoice)`). No hours, menus or ring groups live in Asterisk config. Staff keep editing those in the suite, and nothing is configured twice.
- **The API decides, the bridge executes.** At each step of a call the bridge asks the API "what next?" and gets back a short list of steps (play this, wait for a key, ring these people, take a voicemail). This is the same shape the Twilio code has today: Twilio asks a webhook and gets TwiML. So the existing decision code moves over nearly line for line.
- **A call is never lost.** If the bridge or the API is down, Asterisk itself still answers, apologises and takes a voicemail to local disk (section 8, rules 12 and 13).

### 3.1 The voice server

- Droplet: 2 vCPU / 4 GB, Ubuntu 24.04 LTS, **LON1** (108 ms round trip to `sip.trunk.pressone.co`, measured 3 Dec 2026 from the existing LON1 server, no loss). Reserved IP, so the address PressOne allow-lists never changes.
- Separate from the shop server. That server is shared with another business, and a SIP server draws constant attack traffic.
- DNS: `pbx.mrssamuel.com` and `turn.mrssamuel.com`, both to the Reserved IP.
- Everything runs in Docker Compose with `network_mode: host` (audio uses a wide UDP port range, which Docker's port mapping handles badly).
- Built from the repo: `infra/pbx/` holds `cloud-init.yml`, `docker-compose.yml`, the Asterisk config templates, `Caddyfile`, `turnserver.conf.tmpl` and a `README.md` with the rebuild steps. Rebuild from nothing in under 30 minutes.
- Secrets live in `/opt/pbx/.env` on the Droplet (mode 600), placed there by the owner. Never in the repo or a doc. Names in section 5.6.

### 3.2 Asterisk configuration (`infra/pbx/asterisk/`)

- `pjsip.conf`
  - Transport for the trunk: TLS on 5061 if PressOne supports it (P3), otherwise UDP 5060 open **only** to PressOne's signalling addresses.
  - Transport for browsers: WSS, served by Asterisk's HTTP server on `127.0.0.1:8088` and published by Caddy at `wss://pbx.mrssamuel.com/ws`.
  - Trunk endpoint `pressone`: identified by PressOne's source addresses (`identify`/`match`), or by registration if PressOne uses a username and password (P2). `allow = alaw,ulaw`, `dtmf_mode = rfc4733`, SRTP if offered (P3).
  - Staff endpoints are **not** in the file. The bridge creates them at run time (section 5.4).
  - `alwaysauthreject = yes`; no anonymous endpoint; unknown callers get no answer at all.
- `extensions.conf`, three contexts only:
  - `from-pressone`: `Stasis(msvoice,inbound)`. If Stasis fails (bridge down): the local fallback in rule 12.
  - `from-staff`: `Stasis(msvoice,outbound)`. If Stasis fails: `Hangup()`. Pattern-limited to `_+234XXXXXXXXXX` as a second lock on Nigeria-only calling.
  - `fallback-voicemail`: `Answer`, `Playback(ms-trouble)`, `Record` to `/var/spool/asterisk/ms-fallback/`.
- `ari.conf`, `http.conf`: bound to `127.0.0.1`. `manager.conf`: disabled.
- `rtp.conf`: ports 10000 to 20000, `icesupport = yes`, STUN/TURN pointing at the local coturn.
- Codecs: **G.711 end to end to start with** (`alaw,ulaw` on both the trunk and the browser endpoints). Every browser supports G.711 for WebRTC, the phone-network leg is G.711 anyway, and it avoids transcoding and the separately-licensed Opus module. Add Opus to the browser leg later only if calls on mobile data break up (Opus copes better with packet loss).
- Prompts: fixed prompts ship as audio files in `infra/pbx/sounds/` (section 5.5).

### 3.3 Firewall (DigitalOcean Cloud Firewall, and `ufw` as a second layer)

| Port | Protocol | Open to | Why |
|---|---|---|---|
| 5061 (or 5060, see P3) | TCP/TLS (or UDP) | PressOne signalling addresses only | Trunk signalling |
| 10000 to 20000 | UDP | Anyone | Call audio (PressOne media and browsers) |
| 443 | TCP | Anyone | Browser phone (WSS). `/bridge/*` is limited to the suite server's address in Caddy |
| 3478, 5349 | UDP and TCP | Anyone | TURN |
| 80 | TCP | Anyone | Let's Encrypt renewals only |
| 22 | TCP | Team addresses only, keys only | Admin |

PressOne's addresses come from PressOne (P4, and `GET /platform/endpoints` in their Signals API), written into `/opt/pbx/.env`, never hard-coded in the repo.

Also: `fail2ban` on Asterisk security events; unattended security upgrades; weekly Droplet backups.

## 4. Data

One migration, `packages/db/migrations/0090_voice_provider_ids.sql`. Additive only; check the next free number when you start.

Today `inbox_call.twilio_call_sid` and `inbox_recording.twilio_recording_sid` are `NOT NULL UNIQUE`. An Asterisk call has no Twilio id.

```sql
-- Undo: ALTER TABLE "inbox_call" DROP COLUMN "provider", DROP COLUMN "provider_call_id";
--       ALTER TABLE "inbox_recording" DROP COLUMN "provider_recording_id";
--       (only safe while no Asterisk rows exist: then also re-add the NOT NULLs)
ALTER TABLE "inbox_call" ADD COLUMN IF NOT EXISTS "provider" text NOT NULL DEFAULT 'twilio';
ALTER TABLE "inbox_call" ADD COLUMN IF NOT EXISTS "provider_call_id" text;
UPDATE "inbox_call" SET "provider_call_id" = "twilio_call_sid" WHERE "provider_call_id" IS NULL;
ALTER TABLE "inbox_call" ALTER COLUMN "provider_call_id" SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "uq_inbox_call_provider_id" ON "inbox_call" ("provider", "provider_call_id");
ALTER TABLE "inbox_call" ALTER COLUMN "twilio_call_sid" DROP NOT NULL;

ALTER TABLE "inbox_recording" ADD COLUMN IF NOT EXISTS "provider_recording_id" text;
UPDATE "inbox_recording" SET "provider_recording_id" = "twilio_recording_sid" WHERE "provider_recording_id" IS NULL;
ALTER TABLE "inbox_recording" ALTER COLUMN "provider_recording_id" SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "uq_inbox_recording_provider_id" ON "inbox_recording" ("provider_recording_id");
ALTER TABLE "inbox_recording" ALTER COLUMN "twilio_recording_sid" DROP NOT NULL;
```

The `UPDATE`s touch 9 calls and 0 recordings on production today (checked 3 Dec 2026). The migration runs through the normal deploy (`migrator` service), not by hand.

- `provider_call_id` for Asterisk is the channel's `linkedid`. For recordings it is `<linkedid>:<kind>`.
- Existing Twilio code keeps writing both columns until Twilio is removed (phase 5).
- **No new tables.** Staff SIP logins are not stored: they are minted per session (section 5.4).
- `inbox_phone_number`: the owner adds the PressOne number in the suite (Settings → Numbers) with `voice_provider = 'asterisk'`, `inbound_match` = the number exactly as PressOne sends it (P5), `max_concurrent_calls = 10`. `SettingsNumbers.tsx` gains "Asterisk (PressOne)" in its provider list.

## 5. Server (API)

### 5.1 Provider-neutral call flow

Today each handler in `voice.ts` builds a `TwiML` object (`packages/domain/src/inbox/twilio.ts`) with these verbs: `say`, `play`, `gather`, `record`, `dialClients`, `dialNumber`, `redirect`, `hangup`.

Refactor, with no change in behaviour:

1. New `packages/domain/src/inbox/call-plan.ts`: a plain data type.

```ts
export type CallStep =
  | { do: "say"; prompt: PromptId | { text: string } }          // fixed prompt id, or staff-typed text
  | { do: "play"; audioKey: string }                             // an uploaded greeting in R2
  | { do: "gather"; digits: 1; timeoutS: number; prompt: CallStep[]; next: "menu"; attempt: number }
  | { do: "ring"; userIds: string[]; timeoutS: number; record: boolean }
  | { do: "dial"; toE164: string; callerE164: string; timeoutS: number; record: boolean }
  | { do: "voicemail"; maxS: number; prompt: CallStep[] }
  | { do: "hangup" };
export interface CallPlan { callId: string | null; steps: CallStep[] }
```

2. Move the decision code out of the Twilio wrappers into `apps/api/src/voice/flow.ts`, as functions that take plain inputs and return a `CallPlan`: `onIncoming`, `onMenuInput`, `onRingResult`, `onTransfer`, `onOutbound`, `onRecordingReady`, `onCallEnded`. The database work inside them (find the number, find or create the customer, open the conversation, insert `inbox_call`, `markMissed`, `publishInboxEvent`) moves unchanged.
3. `voice.ts` becomes a thin Twilio adapter: verify the signature, map Twilio's fields to the inputs, call the flow function, render the `CallPlan` to TwiML with `renderTwiml(plan)`. The existing `apps/api/test/integration/inbox-voice.test.ts` must pass **unchanged**. That is the proof the refactor changed nothing.
4. `onlineStaffFor` takes the provider. For `asterisk` it drops the "phone with the app installed" branch (rule 9).

### 5.2 Bridge → API: `POST /v1/voice/asterisk/*`

New file `apps/api/src/routes/voice-asterisk.ts`, mounted at `/v1/voice/asterisk`. Public route, signed. Every request carries `X-MS-Timestamp` and `X-MS-Signature` = HMAC-SHA256 of `timestamp + "." + raw body` with `VOICE_BRIDGE_SECRET`. Reject if the timestamp is more than 5 minutes off, or the signature is wrong (constant-time compare). Each request is logged to `inbox_webhook_event` with `source = 'asterisk'`, as Twilio's are. Body limit 64 KB.

| Route | Sent when | Body | Answer |
|---|---|---|---|
| `POST /incoming` | A call arrives from the trunk | `{ call_id, from, to, caller_name? }` | `CallPlan` |
| `POST /menu` | The caller pressed a key, or the wait ran out | `{ call_id, ms_call_id, digits?, attempt }` | `CallPlan` |
| `POST /ring-result` | Ringing ended | `{ ms_call_id, result: "answered"\|"no_answer"\|"failed", answered_by_user_id?, answered_at? }` | `CallPlan` (voicemail or hangup) |
| `POST /outbound` | A staff browser placed a call | `{ call_id, user_id, to, number_id }` | `CallPlan` (`dial`, or a `say` + `hangup` refusal) |
| `POST /recording/upload-url` | A recording file is ready | `{ ms_call_id, kind: "call"\|"voicemail", duration_s, channels, content_type }` | `{ upload_url, storage_key }` (a signed R2 PUT link, valid 15 minutes) |
| `POST /recording/stored` | The upload finished | `{ ms_call_id, kind, storage_key, duration_s, channels }` | `204` |
| `POST /ended` | The call is over | `{ call_id, ms_call_id?, duration_s, cause }` | `204` |

- `call_id` is Asterisk's `linkedid`; `ms_call_id` is our `inbox_call.id`.
- `user_id` on `/outbound` is trustworthy: the bridge takes it from the SIP login the browser authenticated with (endpoint name `u-<user id>`), never from anything the browser typed.
- Every route is idempotent on `call_id` (the bridge retries). `/incoming` reuses an existing row, as the Twilio handler does today.
- `/recording/stored` sets the reserved `inbox_recording` row to `status = 'stored'` with its `storage_key`. The worker's `processPendingRecordings` already picks up `stored` rows for Fireflies, and never touches Twilio for them. For `kind = 'voicemail'` it sets `outcome = 'voicemail'` and bumps the thread, as today's `/recording` handler does.
- Storage key: made by the API with the existing `recordingStorageKey(recordingId, createdAt)` helper (`apps/worker/src/jobs/inbox-voice.ts`; move it to `@ms/domain` so both can use it). So `/recording/upload-url` reserves the `inbox_recording` row (status `pending`, no Twilio URL) and `/recording/stored` flips it to `stored`. The worker must skip `pending` rows that have no `twilio_recording_url` instead of failing them.
- `/outbound` enforces, in this order: user active, `calls.outbound`, number is a phone line with `voice_provider = 'asterisk'`, the user may use that number, the target parses with `toE164`, and **the target starts `+234`**.

### 5.3 API → bridge

`apps/api/src/voice/bridge-client.ts`. HTTPS to `VOICE_BRIDGE_URL` (`https://pbx.mrssamuel.com/bridge`), signed the same way, 5 second timeout.

| Call | Used by | Purpose |
|---|---|---|
| `POST /bridge/credentials` `{ user_id, can_answer, can_call }` | `GET /v1/inbox/voice/token` | Mint a SIP login for this session (section 5.4) |
| `POST /bridge/calls/:callId/redirect` `{ plan }` | `POST /v1/inbox/voice/calls/:ref/transfer` | Take the staff leg off and run a new plan for the caller. Twilio's `redirectCall` equivalent |
| `GET /bridge/health` | `GET /v1/inbox/voice/status`, monitoring | Trunk registered? Asterisk up? Calls in progress |

### 5.4 Staff routes (existing, `/v1/inbox/voice`)

- `GET /status`: returns `{ configured, provider }`. `provider` is `"asterisk"` when `VOICE_BRIDGE_URL` and `VOICE_BRIDGE_SECRET` are set, else `"twilio"` when the Twilio variables are set. Asterisk wins if both are set. The call bar loads the matching module.
- `GET /token`: when the provider is Asterisk, returns

```json
{ "data": { "provider": "asterisk", "wss_url": "wss://pbx.mrssamuel.com/ws",
            "sip_uri": "sip:u-<user id>@pbx.mrssamuel.com", "username": "u-<user id>",
            "password": "<one-off>", "ttl": 3600,
            "ice_servers": [{ "urls": ["turn:turn.mrssamuel.com:3478", "turns:turn.mrssamuel.com:5349"],
                              "username": "<expiry>:<user id>", "credential": "<hmac>" }] } }
```

  - The SIP password is random, made by the bridge, and valid for one hour. The bridge writes the endpoint, auth and AOR for `u-<user id>` into Asterisk through ARI's dynamic config (`PUT /ari/asterisk/config/dynamic/res_pjsip/...`), with `webrtc = yes`, context `from-staff`, `max_contacts = 3` (a person may have the suite open in more than one tab or device). A sweep every minute removes logins past their hour. Nothing is stored in Postgres, and a leaked password dies within the hour.
  - `can_answer = false` (someone with `calls.outbound` only) gets an endpoint the bridge never rings.
  - TURN credentials use coturn's shared-secret scheme: username `<unix expiry>:<user id>`, credential = base64 HMAC-SHA1 of the username with `TURN_SHARED_SECRET`. The API computes these itself.
  - Rate limit `/token` per user (10 a minute).
- `GET/POST /presence`: unchanged.
- `POST /calls/:ref/accepted`: unchanged for the browser (409 = someone else answered first). Under Asterisk the bridge's `/ring-result` is the authority on who answered; this route then only confirms. `:ref` is the `ms_call_id` from the `X-MS-Call-Id` SIP header.
- `POST /calls/:ref/transfer`: same request and answers. Builds the transfer plan with `onTransfer` and sends it with `bridge-client.redirect`.

### 5.5 Spoken prompts

Twilio read text aloud (`<Say>`, voice Polly.Amy). Asterisk has no voice of its own.

- **Fixed prompts** (7): recording notice, default after-hours message, voicemail prompt, "not an option", "please hold while we transfer your call", "we are having trouble", "cannot make this call". Each has a `PromptId` and a file in `infra/pbx/sounds/` (`ms-recording-notice.wav` and so on, 8 kHz mono). The bridge maps `PromptId` to the file.
- **Staff-typed text** (menu greeting, after-hours text, an option's "play" text): the suite already lets staff upload audio for each of these (`greeting_audio_key`, `after_hours_audio_key`, `audio_key`). Under Asterisk, **uploaded audio is required for the PressOne number**: Settings shows "Add a recording for this message" where one is missing, and until then the matching fixed prompt plays. This keeps a third-party text-to-speech service out of the build. Open question O3 asks the owner whether they would rather have a generated voice.
- Uploaded audio: the plan carries the R2 key; the API includes a signed GET link beside it; the bridge downloads once, converts to 8 kHz WAV with `ffmpeg`, caches by key, and plays the local file.

### 5.6 Configuration (names only; values never go in the repo, a doc or a chat)

Suite server `.env` (the owner adds these):

| Name | What it is |
|---|---|
| `VOICE_BRIDGE_URL` | `https://pbx.mrssamuel.com/bridge` |
| `VOICE_BRIDGE_SECRET` | Shared signing secret, same value on both servers |
| `PBX_WSS_URL`, `PBX_SIP_DOMAIN` | Where the browser phone connects |
| `TURN_URLS`, `TURN_SHARED_SECRET` | coturn addresses and its shared secret |

Voice server `/opt/pbx/.env`:

| Name | What it is |
|---|---|
| `SUITE_API_URL` | `https://api.mrssamuel.com` |
| `VOICE_BRIDGE_SECRET`, `TURN_SHARED_SECRET` | As above |
| `ARI_USERNAME`, `ARI_PASSWORD` | Bridge to Asterisk, localhost only |
| `PRESSONE_SIP_HOST`, `PRESSONE_SIGNALLING_CIDRS`, `PRESSONE_MEDIA_CIDRS` | From PressOne (P4) |
| `PRESSONE_SIP_USERNAME`, `PRESSONE_SIP_PASSWORD` | Only if the trunk registers with a login (P2) |
| `SUITE_SERVER_IP` | The only address allowed to call `/bridge/*` |
| `PUBLIC_IP` | The Reserved IP, for Asterisk and coturn |

Add each to `apps/api/src/env.ts` as optional, the way the Twilio ones are. With none set, the suite behaves exactly as today.

## 6. The bridge service (`apps/voice-bridge`)

TypeScript on Node 22, same toolchain as `apps/worker`. Runs on the voice server only. No database.

- Connects to ARI on `127.0.0.1` (WebSocket for events, HTTP for commands), app name `msvoice`. Reconnects with backoff.
- **Plan runner.** One small state machine per call that runs a `CallPlan`:
  - `say` / `play`: `channels.play`, wait for `PlaybackFinished`.
  - `gather`: play the prompt, wait for one `ChannelDtmfReceived` up to `timeoutS`, then `POST /menu`.
  - `ring`: originate one channel to each `PJSIP/u-<user id>` that has a registered contact, with header `X-MS-Call-Id`. The caller hears ringing. First to answer wins: put caller and that leg in a mixing bridge, hang up the other legs, start recording, `POST /ring-result answered`. Nobody within `timeoutS`, or nobody registered: `POST /ring-result no_answer` and run the plan that comes back.
  - `dial`: originate to `PJSIP/<number>@pressone` with the caller ID. The staff browser hears real ringing (early media). On answer, bridge and record. On failure, `POST /ring-result failed`.
  - `voicemail`: play the prompt, beep, record up to `maxS` (120), end on `#` or hang-up, then upload with `kind = voicemail`. A voicemail shorter than 2 seconds is discarded (silence or a hang-up).
  - `hangup`.
- **Recording, both sides separately.** For an answered call, record each leg on its own (`POST /channels/{id}/record`, which captures the audio coming *from* that channel). At the end, `ffmpeg` joins them into one 2-channel WAV: customer left, staff right. Report `channels: 2`. This matches Twilio's `record-from-answer-dual`, and lets Fireflies tell the speakers apart. If the join fails, upload the customer leg alone with `channels: 1` rather than lose the recording.
- **Uploads.** Ask the API for an upload link, `PUT` the file, confirm with `/recording/stored`, then delete the local file. Files that fail to upload stay in `/var/spool/ms-bridge/pending/` and are retried every minute for 7 days. Alert after 3 failures.
- **Event queue.** Every call to the API goes through a small on-disk queue (one JSON line per event), so `/ended` and `/recording/stored` are delivered even if the API was down when the call finished. Plan requests (`/incoming`, `/menu`, `/ring-result`, `/outbound`) are tried twice with a 3 second timeout each; if both fail, the bridge runs the built-in emergency plan: `say(trouble)` then `voicemail`.
- **Concurrency.** Counts live calls per number. Above `max_concurrent_calls` (returned by `/incoming`) the caller gets voicemail. Never more than 10 legs in one `ring`.
- **Fallback sweep.** On start and every 5 minutes, picks up any voicemails Asterisk recorded on its own in `ms-fallback/` while the bridge was down (rule 12), creates the call with `/incoming` (flag `fallback: true`, which skips the flow and returns only an id), and uploads them.
- **HTTP server** on `127.0.0.1:8090`, published by Caddy at `/bridge/*`: `/credentials`, `/calls/:id/redirect`, `/health` (section 5.3). Verifies the signature on every request.
- **Logs** to stdout as JSON (pino), no phone numbers in full: last 4 digits only. Never log a SIP password.
- Graceful stop: on SIGTERM stop taking new plans, let live calls finish (up to 10 minutes), then exit. A deploy must not cut a customer off.

## 7. Screens (browser phone)

No visible change. `CallBar.tsx`, `ConversationHeader.tsx` and the suite `CallsPage.tsx` keep importing from `inbox-voice.ts` and see the same `useVoice` store and the same functions: `initVoice`, `setAvailable`, `acceptIncoming`, `declineIncoming`, `startCall`, `hangUp`, `toggleMute`, `toggleHold`, `transferActive`, `sendDigits`.

- Split `apps/admin/src/lib/inbox-voice.ts` into:
  - `inbox-voice.ts`: the store, presence heartbeat, ringtone, and a `VoiceDriver` interface. It picks the driver from `GET /status` → `provider`.
  - `inbox-voice-twilio.ts`: today's Twilio code, moved, behaviour unchanged.
  - `inbox-voice-sip.ts`: new, SIP.js (`sip.js` ^0.21, about 250 KB, loaded dynamically only for people with `calls.answer` or `calls.outbound`, as the Twilio SDK is today).
- SIP driver:
  - `GET /token` → build a `UserAgent` with `wss_url`, `sip_uri`, the login, and `ice_servers`. Register. Re-fetch the token and re-register 5 minutes before `ttl` runs out. A live call survives the refresh (the WebSocket and the dialog are kept; only the registration is renewed).
  - Incoming `Invitation`: read `X-MS-Call-Id` for `ref`, the caller's number from `From`. Set `incoming`, start the ringtone. `acceptIncoming` → `invitation.accept()` with audio only, then `POST /calls/:ref/accepted`; on 409, hang up and toast "Answered by someone else", as today.
  - `startCall({ to, numberId })` → `Inviter` to `sip:<to>@<domain>` with extra header `X-MS-Number-Id: <numberId>`. `to` is a customer id or a phone number, exactly as today; the API resolves it in `/outbound`.
  - `toggleMute`: disable the outgoing audio track. `toggleHold`: mute plus silence the incoming audio, in this browser only, as today (no hold music; noted in the existing file header).
  - `sendDigits`: RFC 4733 DTMF through the session's `RTCDTMFSender`.
  - `transferActive`: `POST /calls/:ref/transfer`; the bridge ends our leg.
  - Connection states map to the existing `VoiceStatus`: registered → `ready`; socket lost → `loading` with a quiet retry (1, 2, 5, 10, then every 30 seconds); refused → `error` with a plain message.
  - Microphone: ask once at first accept or first call. If blocked, the call bar shows the existing "microphone is blocked" message.
  - On `pagehide` with a live call: nothing new. On sign-out or "away": unregister, so the bridge has no contact to ring.
- Two tabs: both register (`max_contacts = 3`) and both ring; answering in one cancels the other (Asterisk sends `CANCEL`), and the second tab clears its `incoming`.
- `apps/suite` gets all of this for free through `@admin/*`. Add `sip.js` to both `apps/admin/package.json` and `apps/suite/package.json`, as `@twilio/voice-sdk` is today.

## 8. Rules and edge cases

1. **Closed.** Outside opening hours: `outcome = after_hours`, after-hours message, voicemail. Unchanged logic.
2. **Withheld number.** No usable caller number: play the "withheld" refusal and hang up, as today. (If PressOne passes withheld calls with a placeholder, P6, treat the placeholder as withheld.)
3. **Unknown destination.** `to` matches no active phone line with `voice_provider = 'asterisk'`: play "not in service", hang up, log a warning. This means the trunk is misrouted.
4. **Nobody available.** No registered, available staff: straight to voicemail, `outcome = missed`. The caller does not wait 25 seconds for nothing.
5. **Answer race.** Two staff answer at once: Asterisk gives the call to the first `200 OK`; the other leg gets `CANCEL`. `inbox_call.answered_by_user_id` comes from the bridge.
6. **Caller hangs up while ringing.** Bridge cancels all legs, `POST /ended`; `onCallEnded` marks it missed (same as today's late `/status`).
7. **Staff browser drops mid-call** (tab closed, network lost). The staff leg ends; the bridge ends the call and reports `/ended`. No automatic re-ring in this build.
8. **Transfer.** Staff leg ends, caller hears "please hold", the chosen team rings; nobody answers → voicemail. The recording continues as a second file for the new leg; both attach to the same call.
9. **Closed mobile apps do not ring.** Twilio could wake a phone with the staff app closed (push). Asterisk cannot without a push gateway, which is not in this build. For Asterisk numbers `onlineStaffFor` counts only people whose suite is open and beating (90 second window) **and** who have a registered SIP contact. Tell the owner plainly: someone must have the suite open during opening hours. See O1.
10. **Outbound limits.** Nigerian numbers only (`+234`), checked in three places: the API (`/outbound`), the Asterisk dialplan pattern, and PressOne's outbound policy with a daily spend cap (P8). Short codes and premium ranges: block `+234 700`, `+234 900` in the API unless the owner says otherwise.
11. **Caller ID outbound** is always the business number from `inbox_phone_number.e164`, in the format PressOne requires (P5). Staff cannot choose another.
12. **Bridge down.** `Stasis` fails → dialplan `fallback-voicemail`: answer, "we are having trouble", record to disk. The bridge files it on restart. Staff see it late, but the customer's message is not lost.
13. **API down.** The bridge's emergency plan (section 6). Events queue on disk and are delivered when the API returns.
14. **Voice server down.** PressOne's own failover to a backup mobile, if it has one (P7). Otherwise callers get PressOne's unreachable tone until the Droplet is back. Uptime alert fires within 2 minutes (section 10).
15. **Recording notice.** Every inbound call hears "This call may be recorded for quality and training" before anything else, as today. Outbound calls: no notice is played today; O4 asks the owner.
16. **Deleting a recording** in the suite keeps working: it deletes from R2 by `storage_key`. Nothing remains on the voice server after upload.
17. **Retention.** The scope doc says 12 months. There is no retention job today for recordings. Out of scope here; listed in section 12.
18. **Clocks.** The signature check needs both servers within 5 minutes of real time. Both run `systemd-timesyncd`.
19. **Twilio stays wired** until phase 5. A number row decides its own provider, so the two can run side by side without a switch.

## 9. Tests

- `packages/domain`: `call-plan.test.ts` (plan shapes), `renderTwiml.test.ts` (a plan renders to the same TwiML the old code produced; use the strings from the current tests).
- `apps/api` integration:
  - `inbox-voice.test.ts` passes **unchanged** after the refactor.
  - New `voice-asterisk.test.ts`, mirroring it case by case: open hours → ring plan; closed → after-hours voicemail; menu key, wrong key, no key twice → default option; nobody online → voicemail and `missed`; ring-result answered sets `answered_by_user_id`; outbound allowed, outbound without the capability, outbound to a non-Nigerian number refused; recording stored creates a `stored` row; voicemail sets the outcome; duplicate `/incoming` reuses the row; bad signature → 403; stale timestamp → 403.
  - `/token` with the Asterisk provider: calls the bridge (mocked), returns TURN credentials that verify against the shared-secret formula.
- `apps/voice-bridge`: plan runner against a fake ARI (an in-memory event emitter): each step type; first-answer-wins; caller hangs up while ringing; API timeout → emergency plan; queue redelivery after a failed post; signature check on the HTTP server; credential sweep removes expired logins.
- `apps/admin`: `inbox-voice-sip.test.ts` with SIP.js mocked: token refresh timing, 409 on accept, state mapping, header parsing.
- Note: CI on `master` has 4 failing tests that predate this work (3 in the worker's broadcasts test, 1 online-order quote test). Do not count those against this build; do not fix them in these PRs.

## 10. Manual check (per phase; this is the owner's sign-off list)

**Phase 1, server and trunk**
- Call the number from an MTN and an Airtel mobile: Asterisk answers and plays a test greeting. Audio clear both ways (use an echo test).
- From the Asterisk console, call a Nigerian mobile: it rings and shows +234 712 709 9781.
- A SIP scan from an outside address gets no answer; `fail2ban` bans repeated attempts.

**Phase 2, browser phone**
- Two staff in different browsers both ring; one answers; the other stops.
- Staff calls out from a customer's chat; the customer sees the business number.
- Transfer to another team works.
- Repeat on office Wi-Fi and on MTN, Airtel and Glo mobile data (this is what coturn is for).

**Phase 3, call flow and records**
- After-hours call → voicemail appears in the customer's thread.
- Unanswered call → voicemail, and the missed-call WhatsApp follow-up goes out as before (once WhatsApp sending is live).
- Menu: each key does what Settings says.
- Every test call is on the Calls page, on the right customer, with the right outcome and length.
- Stop the bridge container, call in: the fallback voicemail is taken, and appears after the bridge restarts.

**Phase 4, recording and AI**
- 10 real calls each have a recording that plays in the suite, in stereo.
- With Fireflies connected: transcript and summary within 5 minutes of hang-up; the owner rates the summaries usable.

Monitoring to set up in phase 1: an uptime check on `https://pbx.mrssamuel.com/bridge/health` (public, returns only `ok` or `down`) every minute, alerting the owner's Telegram (the channel the suite already uses for alerts). The worker also checks `bridge-client.health` every 5 minutes and alerts if the trunk is unregistered.

## 11. Done when

- A call to +234 712 709 9781 rings the suite and is answered in the browser.
- Staff place outbound calls from the suite showing the business number.
- Missed and after-hours calls leave a voicemail visible in the suite.
- Every call has a recording in R2 linked to the customer. With Fireflies connected, a transcript and summary too.
- All of the phase checks in section 10 are signed off by the owner.
- Twilio's variables are removed from the server and the Twilio code is deleted (phase 5).

## 12. Out of scope

- Ringing a closed mobile app (push). See O1.
- Hold music, attended ("speak first") transfer, call queues with position announcements, callbacks from a queue.
- An AI voice agent answering calls. WhatsApp calling. SMS.
- A second voice server or automatic failover between servers.
- A retention job that deletes recordings after 12 months.
- Replacing Fireflies. Test another transcriber only if Fireflies does badly on Nigerian English and Pidgin over the first 10 real calls.

## 13. Work order

Each phase is its own PR (or two), merged and deployed by the owner, and signed off before the next starts.

| Phase | PR contents | Needs first | Touches live? |
|---|---|---|---|
| **0** | This spec. PressOne's answers P1 to P9 recorded in section 14 | Nothing | No |
| **1a** | `infra/pbx/` (cloud-init, compose, Asterisk, Caddy, coturn config, fixed prompt audio, README). A test dialplan that plays a greeting | P1 to P5 answered | No (files only) |
| **1b** | Owner: create the Droplet, Reserved IP, DNS records, `/opt/pbx/.env`; PressOne points the trunk. Dev agent: bring it up, run the Phase 1 checks | Owner approves the Droplet (paid) | **Yes**: new server; number routed to it only for the test window |
| **2a** | Migration 0090. `call-plan.ts`, `flow.ts`, `voice.ts` refactor (no behaviour change), `renderTwiml` | Nothing; can start during phase 0 | Deploy only; Twilio path unchanged |
| **2b** | `voice-asterisk.ts`, `bridge-client.ts`, `/token` and `/status` provider support, env names | 2a | Deploy only; inert until the env vars are set |
| **2c** | `apps/voice-bridge` with ring, dial, transfer, credentials | 2b, 1b | Voice server |
| **2d** | SIP.js driver and the `inbox-voice.ts` split | 2b | Deploy only; inert until the provider is Asterisk |
| **3** | Hours, menu, voicemail and fallback paths in the bridge; `SettingsNumbers` provider option and "add a recording" prompts; monitoring | 2c, 2d | Voice server, deploy |
| **4** | Two-leg recording, join, upload, `stored` rows; Fireflies key added by the owner | 3 | Voice server, deploy |
| **Go-live** | Owner switches the number from the PressOne app to the trunk for good | Phase 3 signed off | **Yes** |
| **5** | Remove Twilio: `inbox-voice-twilio.ts`, the Twilio adapter in `voice.ts`, `twilio.ts`, the `@twilio/voice-sdk` dependency, the env names. Owner removes the Twilio variables and releases the two US test numbers | 2 weeks of clean running after go-live | Deploy |

Phase 2a and 2b can be built while waiting for PressOne: they cost nothing and change nothing live.

Who does what:

- **Dev agent:** all code and config, on branches, as PRs. Read-only checks on the servers.
- **Owner:** merges and deploys; creates paid resources; puts secrets on the servers using commands the dev agent supplies (the values never pass through the dev agent, a doc or a chat); switches the number.
- **Browser agent:** PressOne's dashboard and support, DigitalOcean's console under the owner's eye, DNS.

## 14. Open questions

**PressOne (the gate). Browser agent to get these answered and post them in the scope doc.**

- **P1.** Can the Business monthly plan have a SIP trunk that sends +234 712 709 9781 to our own server? If not, which plan, at what price?
- **P2.** How does the trunk authenticate: by our server's IP address, or by registering with a username and password?
- **P3.** Does it support SIP over TLS (port 5061) and encrypted audio (SRTP)? Or only UDP 5060?
- **P4.** Which addresses does signalling come from, and which ranges does audio come from? (Their `GET /platform/endpoints`.)
- **P5.** In what format does our number arrive on an inbound call (`+2347127099781`, `2347127099781` or `07127099781`)? What format must the caller ID be in on outbound calls?
- **P6.** How does a withheld caller number arrive?
- **P7.** Can the trunk fail over to a mobile number when our server does not answer?
- **P8.** Can outbound be limited to Nigerian numbers with a daily spend cap? What are the per-minute rates in and out, and how many calls at once does the plan allow?
- **P9.** Once the number is on a trunk, do PressOne's own recording, IVR and business hours switch off for it? (They must, or callers hear two greetings.)

**Owner.**

- **O1.** Under Asterisk, a closed phone will not ring; someone needs the suite open in a browser during opening hours. Is that acceptable for go-live? If phones must ring when closed, that is a further build (a push gateway and changes to the mobile app).
- **O2.** Opening hours, the ring order (which team, who is in it), and whether to start with a phone menu or none. These are set in the suite; they do not block the build.
- **O3.** Greetings: record them in a staff member's own voice and upload them in Settings (recommended, no extra service), or pay for a generated voice?
- **O4.** Should outbound calls also play "this call may be recorded" to the customer? Nigeria's data protection law expects people to be told; today only inbound callers hear it.
- **O5.** A backup mobile number for failover (if PressOne supports it, P7).
- **O6.** Is the mobile app the Twilio code mentions (`?platform=ios|android`) in use by staff today? It is not in this repo. If it is, it needs its own SIP work or it stops ringing at go-live.

**Dev agent, to settle during the build.**

- **D1.** Confirm ARI dynamic config can create PJSIP endpoints, auths and AORs on Asterisk 22 with the memory wizard, and that they survive a `pjsip reload`. If not: fall back to PJSIP realtime in a small SQLite file on the voice server, written by the bridge.
- **D2.** Confirm early media from PressOne reaches the browser on outbound calls (so staff hear ringing and network announcements).
- **D3.** Measure real call quality from Lagos on mobile data in phase 2; decide then whether Opus on the browser leg is needed.
