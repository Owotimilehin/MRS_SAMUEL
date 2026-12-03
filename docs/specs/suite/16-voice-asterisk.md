# Suite build spec 16: Phone calls on PressOne + Asterisk (replacing Twilio)

Size L. Suggested model: Opus for the API and the browser phone (they touch the call flow and the call bar every staff member uses). Read `00-foundation.md` first; it wins where the two disagree.

Source of the scope: the Claude Doc "Mrs. Samuel Customer Care Line — Asterisk on DigitalOcean: Build Scope" (3 Dec 2026).

Owner decisions, 3 Dec 2026:

1. Move from Twilio to PressOne + Asterisk. **Remove the Twilio phone code in this build** (it has never carried a customer call; it stays in git history).
2. **Browser only.** The staff mobile app (`mobile/`) is not used for calls. Its calling is switched off until a later build. Someone must have the suite open in a browser for calls to ring.
3. **Greetings are staff recordings**, uploaded in the suite. No text-to-speech service. Until a recording is uploaded, a built-in recorded prompt plays.
4. **Outbound calls also play "this call may be recorded"** to the customer when they answer.

---

## 0. What PressOne provides (researched 3 Dec 2026)

PressOne has three developer products. Only one of them can do this job.

| PressOne product | What it is | Use for us |
|---|---|---|
| **PressOne app + Developer API** (`api-docs.pressone.africa`, `cak_` keys) | The phone app staff use today. The API reads call history, recordings and contacts, and sends webhooks (`call.completed`, `call.missed`, `voicemail.received`, `recording.ready`). PressOne's pricing page says: "Calling is designed for the desktop and mobile apps." | **No.** Calls can only be answered in the PressOne app. No browser calling, no SDK, no embed |
| **Signals Programmable Voice** (`docs.pressone.africa`) | A hosted, Twilio-compatible call API: webhooks answered with OneML (derived from TwiML), signed with `X-Twilio-Signature` | **No, for one reason.** `<Dial>` rings phone numbers only. `<Client>` and `<Sip>` targets are "not available for Programmable Voice", so it cannot ring a browser. Useful later as a safety net (section 12) |
| **Signals Intelligent SIP Trunks** | Sends the number's calls to our own phone server over SIP, and carries our outbound calls. The docs say: "To reach your own PBX, dial a Signals number that is routed to your SIP trunk." Their docs include an Asterisk (PJSIP) example | **Yes. This is the route.** Asterisk is what turns a phone call into a browser call |

So PressOne carries the call, and our own Asterisk is required for the browser leg. Nothing PressOne sells replaces it.

### 0.1 What a trunk needs on the PressOne account

| Need | State on 3 Dec 2026 |
|---|---|
| Signals **Base plan = PressOne "Business annual", ₦500,000 a year** (excluding VAT). Includes one Nigerian number, five simultaneous calls, 500 recordings a month | Account is on Business **monthly**, ₦53,750 a month (₦645,000 a year). The monthly plan does not unlock Signals |
| Full KYC: liveness check and NIN | Selfie done. NIN under review |
| **Developer Mode** enabled (Account Settings) | Off |
| A Signals API key with the Admin or Engineer role (`sk_live_…`) | Not created. It is a secret: the owner holds it |
| Wallet balance for call minutes | ₦200. Needs a top-up |

Call charges: ₦14 to ₦19.50 a minute, all Nigerian networks, VAT included, billed per second. Trunks have no setup fee and no approval step; changes apply within a minute. PressOne's optional "assisted implementation" (₦500,000 monthly usage commitment or ₦1.5 million one-off) is **not** needed: we configure our own side.

### 0.2 Trunk facts the design is built on

From `docs.pressone.africa/sip-trunks/*` and the Signals API reference. Anything marked *test live* is not in their docs.

- **Authentication:** an IP allow list (our server's public address) or a username and password. No registration. We use the **IP allow list** with our Reserved IP, and `source_validation: strict`. No SIP password exists to leak.
- **Signalling:** `sip.trunk.pressone.co`; each trunk gets its own name under it (`<trunk-name>.sip.trunk.pressone.co`). UDP 5060, TCP 5060, **TLS 5061**. We set `require_tls: true`.
- **Audio:** always passes through Signals' media addresses. RTP on UDP 10000 to 20000. Codecs PCMA, PCMU, G722, OPUS, G729. Encryption `sdes_srtp_required` (keys travel in SIP, which is why TLS goes with it). DTMF as RFC 4733.
- **Addresses** (signalling nodes, media ranges) come from `GET https://api.signals.pressone.africa/platform/endpoints`. They can change; never hard-code them.
- **Inbound:** a number is routed to a trunk with `PUT /numbers/blocks/{block_id}/routes`. Calls go to the trunk's targets (`sip:<our address>:5061`, transport `tls`), lowest priority first. The called number is in the request URI. Exact number format on the wire: *test live* (examples use E.164 with `+`).
- **Outbound:** send to the trunk's signalling name. Numbers in E.164 with `+`. The caller ID must be a number routed to the trunk. A trunk with **no outbound policy refuses every outbound call**. A policy holds the allowed countries (new policies allow Nigeria), `daily_spend_limit_minor`, `concurrency`, `cps` and `max_call_duration_seconds`.
- **Failover:** only between SIP targets. There is no "forward to a mobile" on a trunk, and Signals does not probe our server. Section 12 covers what we do instead.
- **Reporting:** `GET /trunks/{id}/metrics` (estimated MOS, packet loss, one-way and no-audio calls) and `GET /calls` (per-call cost and outcome).

Open with PressOne (section 15): whether the number the account already has, +234 712 709 9781, becomes the Base plan's included number and can be routed to a trunk.

---

## 1. Outcome

A staff member can say:

- "A customer calls +234 712 709 9781. My suite rings, on any page, with the caller's name. I answer in the browser. The call bar looks the same as before."
- "I call a customer from their chat or order. They see the Mrs. Samuel number, and hear that the call may be recorded."
- "If we are closed, or nobody answers in 25 seconds, the caller leaves a voicemail and it appears in the chat."
- "Every call has its recording, and (once Fireflies is connected) a transcript and summary, on the customer's thread."

The owner can say: "Twilio is gone from the code and the server. PressOne carries the calls; our own server connects them to the suite."

## 2. What exists today, and what changes

The suite has a complete phone system built on Twilio. It carried 9 test calls (22 to 23 Nov 2026) on two US test numbers and no customer calls.

| Piece | Where | In this build |
|---|---|---|
| Call log | `inbox_call` | **Kept.** One new id column (section 4) |
| Recordings, transcripts, summaries | `inbox_recording`, R2 bucket, Fireflies | **Kept.** Recordings arrive already uploaded; the worker's Twilio download step is removed |
| Opening hours and holidays | `inbox_hours_profile`, `inbox_hours_rule`, `inbox_holiday` | **Kept, unchanged** |
| Phone menu | `inbox_ivr_menu`, `inbox_ivr_option` | **Kept, unchanged** |
| Who rings | `inbox_team`, `inbox_team_member`, `inbox_user_number_access`, `inbox_presence` | **Kept.** Closed mobile apps no longer count as reachable |
| Business numbers | `inbox_phone_number` (`voice_provider`, `inbound_match`, `max_concurrent_calls` exist) | **Kept** |
| Call flow (hours → notice → menu → ring → voicemail) | `apps/api/src/routes/voice.ts`: Twilio webhooks that answer in TwiML | **Rewritten** as bridge webhooks that answer with a call plan (section 5). Same decisions, same database writes |
| Twilio helpers | `packages/domain/src/inbox/twilio.ts` | **Deleted** |
| Browser phone | `apps/admin/src/lib/inbox-voice.ts` (Twilio Voice SDK) | **Rewritten** on SIP.js. Same exported functions and store, so `CallBar.tsx`, `ConversationHeader.tsx` and the suite `CallsPage.tsx` do not change |
| Missed-call and after-hours WhatsApp follow-up | `apps/worker/src/jobs/inbox-voice.ts` `sendMissedCallFollowups` | **Kept, unchanged** |
| Calls page, call log API, metrics | `apps/api/src/routes/inbox-calls.ts`, `apps/suite/src/features/calls/` | **Kept, unchanged** |
| Mobile app calling | `mobile/src/lib/voice.ts` (Twilio React Native SDK) | **Switched off** (section 8) |

The scope doc proposed five new tables, DigitalOcean Spaces and a new transcription service. None are built: the tables above hold all of it, recordings stay in R2, Fireflies stays the transcriber.

New pieces:

1. A voice server (Droplet): Asterisk, coturn, Caddy and the bridge service. Config in `infra/pbx/`.
2. `apps/voice-bridge`: a small TypeScript service on that server. It drives Asterisk and talks to the suite API.
3. The call-plan contract in `packages/shared/src/voice.ts`, used by the API and the bridge.

## 3. Architecture

```
Customer's phone
   │  Nigerian phone network
PressOne Signals SIP trunk  (number +234 712 709 9781)
   │  SIP over TLS 5061 + SRTP audio (G.711)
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

- **Asterisk is dumb.** Its dialplan hands every call to the bridge (`Stasis(msvoice)`). No hours, menus or ring groups live in Asterisk config. Staff keep editing those in the suite; nothing is configured twice.
- **The API decides, the bridge executes.** At each step the bridge asks the API "what next?" and gets back a short list of steps. This is the shape the Twilio code had (Twilio asked a webhook and got TwiML), so the decision code carries over nearly line for line.
- **A call is never lost.** If the bridge or the API is down, Asterisk itself answers, apologises and takes a voicemail to local disk (section 9, rules 12 and 13).

### 3.0 Where it runs (owner decision, 3 Dec 2026): the existing suite server

The owner chose to run the voice stack on the **existing suite server**, not a new Droplet. Suite updates are deployed out of hours, so they do not disturb calls. `infra/pbx/README.md` and `infra/pbx/ROOT-STEPS.md` are the authority for the server layout. Where sections 3.1, 3.3, 3.4 and 5.6 below describe a separate Droplet, this section wins:

- **No new server, Reserved IP, DNS record, Caddy certificate or cloud-init.** The stack is its own Compose project (`pbx`), run by the deploy user from `/opt/mrs-samuel/infra/pbx`, so a suite deploy never restarts Asterisk. Its settings file lives in `/opt/pbx`.
- **Browsers** reach `wss://pbx.mrssamuel.com/ws` through the **Cloudflare Tunnel the suite already uses**. A tiny local proxy (`127.0.0.1:8089`) passes only `/ws` to Asterisk, so the tunnel can never expose Asterisk's control interface. One step in Cloudflare Zero Trust adds the hostname.
- **The bridge is not on the internet at all.** The suite API reaches it at `http://host.docker.internal:8090/bridge` (Docker's bridge gateway); the bridge reaches the API at `http://127.0.0.1:3001`. `SUITE_SERVER_IP` is gone.
- **PressOne** allow-lists the server's own public address. The trunk's TLS certificate is self-signed to start with; if PressOne refuses it, the fallbacks are in the README.
- **TURN** is plain (no TLS) on 3478, addressed by IP: `TURN_URLS=turn:<public ip>:3478?transport=udp,turn:<public ip>:3478?transport=tcp`.
- **Ports opened to the internet:** TCP 5061 from PressOne's addresses only; UDP 10000 to 20000 (call audio); UDP and TCP 3478 (TURN); UDP 24000 to 28999 (TURN relay). Nothing else. A firewall rule fences the TURN relay so it can only reach Asterisk's audio ports on this server.
- **Limits:** every service has memory and CPU caps (about 650 MB in total) so the phone system cannot starve the shop. The first Asterisk build compiles from source and takes 45 to 90 minutes; run it out of hours.
- **Root is needed once**, for the short list in `ROOT-STEPS.md` (a folder, the firewall openings, the relay fence). The owner has root.
- **Trade-off accepted:** the phone ports are open on the machine that holds the shop database, and the server is shared with another business. Moving the stack to its own server later is a small job (README, "Moving to its own server later").

### 3.1 The voice server

- Droplet: **1 vCPU / 2 GB** (`s-1vcpu-2gb`, $12 a month, about $14.40 with weekly backups), Ubuntu 24.04 LTS, **LON1** (108 ms round trip to `sip.trunk.pressone.co`, measured 3 Dec 2026, no loss). A **Reserved IP**: it is the address on PressOne's allow list.
- Sizing: five calls at once in G.711 with no transcoding is a light load (a few percent of one core, under 500 MB with coturn, Caddy and the bridge). Resize up in place if call volume grows.
- Separate from the shop server (owner approved, 3 Dec 2026). That server has the spare capacity, but it is shared with another business, it holds the shop database, and every suite deploy builds images on it, which would make live calls choppy. A SIP server also draws constant attack traffic.
- DNS: `pbx.mrssamuel.com` and `turn.mrssamuel.com`, both to the Reserved IP.
- Docker Compose with `network_mode: host` (audio uses a wide UDP port range).
- Built from the repo: `infra/pbx/` holds `cloud-init.yml`, `docker-compose.yml`, the Asterisk config templates, `Caddyfile`, `turnserver.conf.tmpl`, the prompt audio and a `README.md` with rebuild steps. Rebuild from nothing in under 30 minutes.
- Secrets live in `/opt/pbx/.env` on the Droplet (mode 600), placed by the owner. Never in the repo or a doc. Names in section 5.6.

### 3.2 Asterisk configuration (`infra/pbx/asterisk/`)

Follows PressOne's own Asterisk example (`docs.pressone.africa/sip-trunks/connect-your-pbx`), which targets Asterisk 18+ with PJSIP.

- `pjsip.conf` (rendered from a template at container start, from `/opt/pbx/.env`)
  - `transport-tls`: `0.0.0.0:5061`, the Let's Encrypt certificate for `pbx.mrssamuel.com`, `external_signaling_address` and `external_media_address` = the Reserved IP.
  - `transport-wss`: browsers. Served by Asterisk's HTTP server on `127.0.0.1:8088`, published by Caddy at `wss://pbx.mrssamuel.com/ws`.
  - Trunk endpoint `signals`: context `from-signals`, `allow = alaw,ulaw`, `direct_media = no`, `rtp_symmetric = yes`, `force_rport = yes`, `rewrite_contact = yes`, `dtmf_mode = rfc4733`, `media_encryption = sdes`. AOR contact `sip:<PRESSONE_TRUNK_FQDN>:5061;transport=tls`. An `identify` section with one `match` per address in `PRESSONE_SIGNALLING_CIDRS`. No auth section (IP allow list).
  - Staff endpoints are **not** in the file. The bridge creates them at run time (section 5.4).
  - `alwaysauthreject = yes`; no anonymous endpoint.
- `extensions.conf`, three contexts only:
  - `from-signals`: `Stasis(msvoice,inbound)`. If Stasis fails (bridge down): `Goto(fallback-voicemail,s,1)`.
  - `from-staff`: extension `call` only → `Stasis(msvoice,outbound)`. Anything else: `Hangup()`. A staff login can never dial the trunk directly; the number to call travels in a header and is checked by the API and again by the bridge.
  - `fallback-voicemail`: `Answer`, `Playback(ms-trouble)`, `Record` to `/var/spool/asterisk/ms-fallback/<uniqueid>-<caller>-<called>.wav` (max 120 s).
- `ari.conf`, `http.conf`: bound to `127.0.0.1`. `manager.conf`: disabled.
- `rtp.conf`: ports 10000 to 20000, `icesupport = yes`, TURN pointing at the local coturn.
- Codecs: **G.711 end to end to start** (`alaw,ulaw` on the trunk and on browser endpoints). Every browser supports G.711 for WebRTC, the phone-network leg is G.711 anyway, and it avoids transcoding. PressOne's trunk also accepts Opus; add it later only if calls on mobile data break up.
- TLS certificate: Caddy obtains and renews it. Its certificate folder is mounted read-only into the Asterisk container; a daily job runs `pjsip reload` so a renewed certificate is picked up.

### 3.3 Firewall (DigitalOcean Cloud Firewall, and `ufw` as a second layer)

| Port | Protocol | Open to | Why |
|---|---|---|---|
| 5061 | TCP (SIP over TLS) | PressOne signalling addresses only | Trunk signalling |
| 10000 to 20000 | UDP | Anyone | Call audio (PressOne media and browsers) |
| 443 | TCP | Anyone | Browser phone (WSS). `/bridge/*` is limited to the suite server's address in Caddy, except `/bridge/health` |
| 3478, 5349 | UDP and TCP | Anyone | TURN |
| 80 | TCP | Anyone | Let's Encrypt renewals only |
| 22 | TCP | Team addresses only, keys only | Admin |

Port 5060 stays closed. Also: `fail2ban` on Asterisk security events; unattended security upgrades; weekly Droplet backups.

### 3.4 The PressOne side (done once, in the Signals console or API, by the owner or the browser agent)

1. Create an **outbound policy**: Nigeria only, `daily_spend_limit_minor` (owner picks the cap, section 15 O2), `concurrency` 5, `max_call_duration_seconds` 3600, recording off (we record on our side).
2. Create the **trunk**: `direction: both`, `auth_mode: ip_allow_list`, `sources: ["<Reserved IP>/32"]`, `require_tls: true`, `source_validation: strict`, one target `sip:<Reserved IP>:5061` transport `tls`, `codecs: ["PCMA","PCMU"]`, `media_security: sdes_srtp_required`, `limits.concurrency: 5`, the policy above.
3. **Route the number** to the trunk.
4. Read `GET /platform/endpoints` and put the signalling and media addresses into `/opt/pbx/.env` and the firewall.

A helper script for steps 1 to 4 (`infra/pbx/scripts/signals-setup.mjs`, dry-run by default) is written **after** Developer Mode is on, against the live API's real responses. It is not part of this build, because PressOne's API cannot be reached yet.

## 4. Data

One migration, `packages/db/migrations/0090_voice_provider_ids.sql` (check the next free number when you start). Additive: no column is dropped, so the code running during the deploy keeps working.

```sql
-- Undo: ALTER TABLE "inbox_call" DROP COLUMN "provider_call_id";
--       ALTER TABLE "inbox_recording" DROP COLUMN "provider_recording_id";
--       (and re-add the NOT NULLs, only while no Asterisk rows exist)
ALTER TABLE "inbox_call" ADD COLUMN IF NOT EXISTS "provider_call_id" text;
UPDATE "inbox_call" SET "provider_call_id" = "twilio_call_sid" WHERE "provider_call_id" IS NULL;
ALTER TABLE "inbox_call" ALTER COLUMN "provider_call_id" SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "uq_inbox_call_provider_call_id" ON "inbox_call" ("provider_call_id");
ALTER TABLE "inbox_call" ALTER COLUMN "twilio_call_sid" DROP NOT NULL;

ALTER TABLE "inbox_recording" ADD COLUMN IF NOT EXISTS "provider_recording_id" text;
UPDATE "inbox_recording" SET "provider_recording_id" = "twilio_recording_sid" WHERE "provider_recording_id" IS NULL;
ALTER TABLE "inbox_recording" ALTER COLUMN "provider_recording_id" SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "uq_inbox_recording_provider_id" ON "inbox_recording" ("provider_recording_id");
ALTER TABLE "inbox_recording" ALTER COLUMN "twilio_recording_sid" DROP NOT NULL;
```

The `UPDATE`s touch 9 calls and 0 recordings on production (checked 3 Dec 2026). The migration runs through the normal deploy (`migrator`), never by hand.

- `provider_call_id` is Asterisk's `linkedid` for the call. `provider_recording_id` is `<linkedid>:<kind>:<n>` (`n` counts from 1; a transferred call has more than one recording).
- In the Drizzle schema, `twilioCallSid`, `twilioRecordingSid` and `twilioRecordingUrl` become nullable and are marked deprecated. New code never writes them. Dropping them is a later clean-up migration.
- **No new tables.** Staff SIP logins are minted per session (section 5.4), not stored.
- `inbox_phone_number`: the owner adds the PressOne number in the suite (Settings → Numbers) with voice provider "PressOne (Asterisk)" (`voice_provider = 'asterisk'`), `inbound_match` = the number exactly as PressOne sends it, `max_concurrent_calls = 5`. In `SettingsNumbers.tsx` the free-text provider box becomes a fixed choice of that one value; the form default changes from `"twilio"` to `"asterisk"`.

## 5. Server (API)

### 5.1 The contract: `packages/shared/src/voice.ts`

Types and zod schemas only (no Node-only imports: the admin app bundles `@ms/shared`). Exported from the package index. The API validates with these schemas; the bridge parses plans with them.

```ts
export const VOICE_PROMPTS = [
  "recording_notice",     // "This call may be recorded for quality and training."
  "after_hours",          // default closed message
  "voicemail",            // "Sorry, no one is available... leave a message after the tone."
  "leave_message",        // "Please leave a message after the tone."
  "not_an_option",        // "Sorry, that is not an option."
  "hold_transfer",        // "Please hold while we transfer your call."
  "trouble",              // "Sorry, we are having trouble right now..."
  "not_in_service",       // "Sorry, this number is not in service. Goodbye."
  "withheld",             // "Sorry, we cannot take calls from withheld numbers..."
  "call_not_allowed",     // outbound refusal, heard by the staff member
  "menu_default",         // "Please hold while we connect you." (menu greeting with no recording yet)
] as const;
export type VoicePromptId = (typeof VOICE_PROMPTS)[number];

/** One thing to play: an uploaded recording when there is one, else a built-in prompt. */
export interface VoiceAudio { prompt: VoicePromptId; url?: string; cacheKey?: string }

export type CallStep =
  | { do: "play"; audio: VoiceAudio }
  | { do: "gather"; audio: VoiceAudio; timeoutS: number; attempt: number }   // one key; then POST /menu
  | { do: "ring"; userIds: string[]; timeoutS: number; record: boolean }      // then POST /ring-result
  | { do: "dial"; toE164: string; callerE164: string; timeoutS: number; record: boolean; notice?: VoiceAudio } // then POST /ring-result
  | { do: "voicemail"; audio: VoiceAudio; maxS: number }
  | { do: "hangup" };

export interface CallPlan { msCallId: string | null; maxConcurrent?: number | null; steps: CallStep[] }
```

- `url` is a short-lived signed R2 link for an uploaded greeting; `cacheKey` is its R2 key (the bridge caches the converted file under it). If `url` is absent, or the download fails, the bridge plays the built-in `prompt`.
- `gather`, `ring`, `dial` and `voicemail` end the plan: the bridge reports back and runs whatever plan comes next. `play` steps before them run in order.
- The file also exports zod schemas for every request and response body in 5.2 and 5.3 (`VoiceIncomingBody`, `VoiceMenuBody`, …), and the signing constants: header names `x-ms-timestamp`, `x-ms-signature`, tolerance 300 s.

**Signing scheme** (both directions). `x-ms-signature` = lowercase hex of HMAC-SHA256, key `VOICE_BRIDGE_SECRET`, message `` `${timestamp}.${rawBody}` `` where `timestamp` is Unix seconds as sent in `x-ms-timestamp` and `rawBody` is the exact request body bytes (empty string for a GET). Reject if the timestamp is more than 300 s from now, or on mismatch (constant-time compare). The API's implementation lives in `packages/domain/src/inbox/voice-signing.ts`; the bridge has its own copy in `apps/voice-bridge/src/signing.ts`. Both are tested against this vector: secret `test-secret`, timestamp `1700000000`, body `{"a":1}` → the tests compute the expected value with Node's `createHmac` and assert the two implementations agree.

### 5.2 Bridge → API: `/v1/voice/*`

`apps/api/src/routes/voice.ts` is rewritten. `voiceWebhookRoutes(db)` stays the export name and the mount point stays `/v1/voice` (`app.ts`, `test-app.ts` unchanged). Body limit 64 KB. Every request is verified (403 on failure), then logged to `inbox_webhook_event` with `source = 'asterisk'`, as Twilio's were.

| Route | Sent when | Body | Answer |
|---|---|---|---|
| `POST /incoming` | A call arrives from the trunk | `{ call_id, from, to, caller_name?, fallback? }` | `CallPlan` |
| `POST /menu` | The caller pressed a key, or the wait ran out | `{ ms_call_id, digits?, attempt }` | `CallPlan` |
| `POST /ring-result` | A `ring` or `dial` step ended | `{ ms_call_id, result: "answered" \| "no_answer" \| "failed", answered_by_user_id?, answered_at? }` | `CallPlan` |
| `POST /outbound` | A staff browser placed a call (`to` and `number_id` from its `X-MS-To` and `X-MS-Number-Id` headers) | `{ call_id, user_id, to, number_id }` | `CallPlan` |
| `POST /recording/upload-url` | A recording file is ready to upload | `{ ms_call_id, recording_id, kind: "call" \| "voicemail", duration_s, channels, content_type }` | `{ upload_url, storage_key }` |
| `POST /recording/stored` | The upload finished | `{ recording_id }` | `204` |
| `POST /ended` | The call is over | `{ call_id, duration_s, cause? }` | `204` |

`call_id` is Asterisk's `linkedid` (→ `inbox_call.provider_call_id`). `ms_call_id` is our `inbox_call.id`. `recording_id` is the `provider_recording_id`.

The handlers keep the existing behaviour of the Twilio handlers they replace. Each row names the old handler to port from (see git history of `voice.ts` at `785183b`):

- **`/incoming`** ← old `/incoming`. Find the number by `inbound_match` then E.164 (`findBusinessNumber`); it must be an active phone line with `voice_provider = 'asterisk'` → else plan `play(not_in_service)`, `hangup`. No usable caller number → `play(withheld)`, `hangup`. In one transaction: find or create the customer, find or open the conversation, insert `inbox_call` (`on conflict do nothing` on `provider_call_id`, then re-select: a retry reuses the row), touch the conversation ("Incoming call"), publish events. Closed → `outcome = after_hours`, bump unread, plan `voicemail` with the number's after-hours recording (prompt `after_hours`). Open → `play(recording_notice)`, then the menu (`gather`) if the number has one with options, else `ring`. `maxConcurrent` = the number's `max_concurrent_calls`.
  - `fallback: true` (a voicemail Asterisk took on its own while the bridge was down): create the call the same way, set `outcome = voicemail`, return `{ msCallId, steps: [] }`.
- **`/menu`** ← old `/menu`. Same rules: a valid key runs its option; no key or a wrong key re-prompts once (`play(not_an_option)` before the second `gather` only for a wrong key); after the second failure the lowest-digit option runs. Options: `ring_team` → `ring`; `voicemail` → `voicemail(leave_message)`; `play` → `outcome = information`, `play` the option's recording (prompt `menu_default` if none), `hangup`.
- **`ring`** (shared helper, ← old `ringTeam`). `onlineStaffFor` picks who rings; nobody → `markMissed`, plan `voicemail(voicemail)`. Else publish `call.ringing` to those users and return `ring` with `timeoutS: 25`, `record: true`, at most 10 users.
- **`/ring-result`** ← old `/dial-result`. `answered`: set `outcome = answered`, `answered_at`, `answered_by_user_id` (for outbound: the user who started it), publish, plan `[]` (the bridge keeps the call bridged until someone hangs up). Not answered, outbound: `outcome = failed` or `missed`, plan `hangup`. Not answered, inbound: `markMissed`, plan `voicemail(voicemail)`.
- **`/outbound`** ← old `/outbound`. `user_id` comes from the SIP login the browser authenticated with (endpoint `u-<user id>`), so it is trustworthy. Checks, in order, each refusing with `play(call_not_allowed)`, `hangup`: user active; holds `calls.outbound`; `number_id` is an active phone line with `voice_provider = 'asterisk'`; the user may use that number; `to` (a customer id or a phone number) resolves through `toE164`; **the result starts `+234`**; it does not start `+234700` or `+234900` (premium ranges). Then insert the call as today and return `dial` with `callerE164` = the number's E.164, `timeoutS: 30`, `record: true`, `notice: recording_notice`.
- **`/recording/upload-url`**: insert `inbox_recording` (`status = 'pending'`, `provider_recording_id`, kind, duration, channels; `on conflict do nothing`, then re-select). The storage key comes from the existing `recordingStorageKey(recordingId, createdAt)` helper, moved from the worker to `@ms/domain` (extension `.wav`). Return a signed R2 PUT link valid 15 minutes (`apps/api/src/lib/r2.ts`; add `presignInboxPut` beside `presignInboxGet`).
- **`/recording/stored`** ← old `/recording`. Set `status = 'stored'`, `storage_key`, `processed_at`. For a voicemail: `outcome = voicemail` (unless `after_hours`), touch the conversation ("Voicemail", unread), publish. The worker's Fireflies stage already picks up `stored` rows.
- **`/ended`** ← old `/status`. Set `ended_at`, `duration_s`. A call still `in_progress` and never answered: inbound → `markMissed`; outbound → `missed`. Publish.

All routes are idempotent: the bridge retries.

### 5.3 API → bridge: `apps/api/src/voice/bridge-client.ts`

HTTPS to `VOICE_BRIDGE_URL`, signed as in 5.1, 5 second timeout. Throws `BusinessError("service_unavailable", …, 503)` when the bridge cannot be reached.

| Call | Used by | Purpose |
|---|---|---|
| `POST /credentials` `{ user_id, can_answer }` → `{ username, password, expires_at }` | `GET /v1/inbox/voice/token` | Mint a one-hour SIP login |
| `POST /calls/:callId/redirect` `{ plan }` | `POST /v1/inbox/voice/calls/:ref/transfer` | Take the staff leg off and run a new plan for the caller |
| `GET /health` → `{ ok, asterisk, trunk, calls }` | monitoring | Is Asterisk up, is the trunk reachable, calls in progress |

`:callId` is the `provider_call_id`.

### 5.4 Staff routes (`voiceAppRoutes(db)`, mounted at `/v1/inbox/voice`)

- `GET /status` → `{ data: { configured, provider: "asterisk" } }`. `configured` is true when `VOICE_BRIDGE_URL`, `VOICE_BRIDGE_SECRET`, `PBX_WSS_URL` and `PBX_SIP_DOMAIN` are all set.
- `GET /token` (needs `calls.answer` or `calls.outbound`; rate limit 10 a minute per user) →

```json
{ "data": { "provider": "asterisk", "wss_url": "wss://pbx.mrssamuel.com/ws",
            "sip_uri": "sip:u-<user id>@pbx.mrssamuel.com", "username": "u-<user id>",
            "password": "<one-off>", "ttl": 3600,
            "ice_servers": [{ "urls": ["turn:turn.mrssamuel.com:3478", "turns:turn.mrssamuel.com:5349"],
                              "username": "<unix expiry>:<user id>", "credential": "<hmac>" }] } }
```

  - 503 "Phone calls are not configured on this server" when not configured, as today.
  - The SIP password comes from the bridge (`/credentials`). Nothing is stored in Postgres; a leaked password dies within the hour.
  - TURN credentials use coturn's shared-secret scheme: username `<unix expiry>:<user id>`, credential = base64 of HMAC-SHA1(username) keyed with `TURN_SHARED_SECRET`. `ice_servers` is `[]` when `TURN_URLS` is not set.
  - The `?platform=ios|android` branch and push credentials are removed.
- `GET /presence`, `POST /presence`: unchanged.
- `POST /calls/:ref/accepted`: unchanged for the browser (`:ref` = `ms_call_id`; 409 = someone else answered first). The bridge's `/ring-result` is the authority on who answered; this route confirms it for the UI.
- `POST /calls/:ref/transfer` `{ team_id }`: same checks and answers as today. Builds the plan `play(hold_transfer)` + `ring` for that team (voicemail if nobody is online) and sends it with `bridge-client.redirect`.
- `onlineStaffFor`: remove the "phone with the app installed" branch. Only people available **and** seen in the last 90 seconds count.

### 5.5 Spoken prompts

Asterisk has no voice of its own, and the owner chose staff recordings.

- **Built-in prompts**: one audio file per `VoicePromptId` in `infra/pbx/sounds/` (`ms-<prompt id with dashes>.wav`, 8 kHz, 16-bit, mono). This build ships them recorded with a plain computer voice so the system works on day one. The owner can replace any file with a staff recording later.
- **The suite's own greetings** (menu greeting, after-hours message, an option's "play" message): the suite already has an upload for each (`greeting_audio_key`, `after_hours_audio_key`, `audio_key`). When one is uploaded the plan carries its signed link and the bridge plays it. When none is, the built-in prompt plays. The typed text fields stay in Settings as notes for staff, with a line under each: "Callers hear the recording. Add one, or the standard message plays."
- The bridge downloads an uploaded greeting once, converts it to 8 kHz WAV with `ffmpeg`, caches it by `cacheKey`, and plays the local file.

### 5.6 Configuration (names only; values never go in the repo, a doc or a chat)

Suite server `.env` (the owner adds these; add each to `apps/api/src/env.ts` as optional and to `packages/shared/src/env-keys.ts` if that file lists server keys):

| Name | What it is |
|---|---|
| `VOICE_BRIDGE_URL` | `https://pbx.mrssamuel.com/bridge` |
| `VOICE_BRIDGE_SECRET` | Shared signing secret, same value on both servers |
| `PBX_WSS_URL`, `PBX_SIP_DOMAIN` | Where the browser phone connects |
| `TURN_URLS`, `TURN_SHARED_SECRET` | coturn addresses (comma-separated) and its shared secret |

Remove from `env.ts` and the code: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, `TWILIO_TWIML_APP_SID`, `TWILIO_PUSH_CREDENTIAL_SID_IOS`, `TWILIO_PUSH_CREDENTIAL_SID_ANDROID`. (The owner deletes them from the server's `.env` afterwards.)

Voice server `/opt/pbx/.env`:

| Name | What it is |
|---|---|
| `SUITE_API_URL` | `https://api.mrssamuel.com` |
| `VOICE_BRIDGE_SECRET`, `TURN_SHARED_SECRET` | As above |
| `ARI_USERNAME`, `ARI_PASSWORD` | Bridge to Asterisk, localhost only |
| `PRESSONE_TRUNK_FQDN` | The trunk's own signalling name |
| `PRESSONE_SIGNALLING_CIDRS`, `PRESSONE_MEDIA_CIDRS` | From `GET /platform/endpoints` |
| `SUITE_SERVER_IP` | The only address allowed to call `/bridge/*` |
| `PUBLIC_IP`, `PBX_DOMAIN`, `TURN_DOMAIN` | The Reserved IP and the two host names |

With none of the suite variables set, `/status` says not configured and the call bar hides itself, as it does today without Twilio.

## 6. The bridge service (`apps/voice-bridge`)

TypeScript on Node 22, package `@ms/voice-bridge`, same toolchain as `apps/worker` (tsc, vitest, pino). Depends on `@ms/shared` only. No database. Dependencies: `ws` for the ARI event socket; Node's built-in `fetch` for HTTP; no ARI client library.

- **ARI.** Connects to `http://127.0.0.1:8088/ari` (WebSocket for events, HTTP for commands), app name `msvoice`. Reconnects with backoff. All ARI access goes through one `Ari` interface so tests can swap in a fake.
- **Plan runner.** One state machine per call:
  - `play`: resolve the audio (cached download, else the built-in file), `channels.play`, wait for `PlaybackFinished`.
  - `gather`: play, wait for one `ChannelDtmfReceived` up to `timeoutS` (a key pressed during the prompt stops it), then `POST /menu`.
  - `ring`: originate one channel to each `PJSIP/u-<user id>` that has a registered contact, with SIP header `X-MS-Call-Id: <ms_call_id>` and the customer's number as caller ID. The caller hears ringing. First to answer wins: caller and that leg go into a mixing bridge, the other legs are hung up, recording starts, `POST /ring-result answered`. Nobody within `timeoutS`, or nobody registered: `POST /ring-result no_answer`.
  - `dial`: refuse unless `toE164` matches `^\+234\d{10}$` (run the emergency outbound plan instead). Originate to `PJSIP/<toE164>@signals` with `callerE164` as caller ID; the staff browser hears real ringing (early media). On answer: play `notice` to the customer if present, bridge the two, start recording, `POST /ring-result answered`. On failure: `POST /ring-result failed`.
  - `voicemail`: play, beep, record the caller up to `maxS`, end on `#` or hang-up, upload with `kind = voicemail`. Under 2 seconds: discard.
  - `hangup`.
  - An empty plan after `answered` means "stay bridged". When either side hangs up, end the other leg, finish recordings, `POST /ended`.
- **Recording, both sides separately.** Record each leg on its own (`POST /channels/{id}/record` captures audio coming *from* that channel). At the end `ffmpeg` joins them into one 2-channel WAV: customer left, staff right; report `channels: 2`. If the join fails, upload the customer leg alone with `channels: 1`.
- **Uploads.** `POST /recording/upload-url`, `PUT` the file, `POST /recording/stored`, delete the local file. Failures stay in `/var/spool/ms-bridge/pending/` and retry every minute for 7 days.
- **Event queue.** `/ended` and `/recording/*` go through an on-disk queue (one JSON line per event, replayed until a 2xx). Plan requests (`/incoming`, `/menu`, `/ring-result`, `/outbound`) are tried twice, 3 seconds each; if both fail the bridge runs the emergency plan: `play(trouble)` then `voicemail` (inbound) or `play(trouble)`, `hangup` (outbound).
- **Concurrency.** Counts live calls per called number; above the plan's `maxConcurrent` the caller gets `play(voicemail)` + voicemail.
- **Credentials.** `POST /credentials`: generate a 32-character random password, write endpoint, auth and AOR `u-<user id>` through ARI dynamic config (`PUT /ari/asterisk/config/dynamic/res_pjsip/{endpoint|auth|aor}/u-<user id>`) with `webrtc = yes`, context `from-staff`, `allow = alaw,ulaw`, `max_contacts = 3`, `remove_existing = yes`. Keep expiry times in memory; a sweep every minute deletes logins past their hour that have no live call. On start, delete any `u-*` objects left over.
- **Fallback sweep.** On start and every 5 minutes, pick up files in `/var/spool/asterisk/ms-fallback/`, create the call with `/incoming` (`fallback: true`), upload as a voicemail.
- **HTTP server** on `127.0.0.1:8090`, published by Caddy under `/bridge`: `/credentials`, `/calls/:id/redirect`, `/health`. Signature checked on everything except `/health`, which returns only `{ ok }` to unsigned callers.
- **Logs** to stdout as JSON (pino). Phone numbers: last 4 digits only. Never log a SIP password or a signed URL.
- **Stopping.** On SIGTERM stop taking new calls, let live calls finish (up to 10 minutes), then exit.
- Config from the environment (section 5.6), parsed once in `src/config.ts`; missing required values fail at start with the variable's name.

## 7. Screens (browser phone)

No visible change to the call bar. `apps/admin/src/lib/inbox-voice.ts` keeps its exports (`useVoice`, `initVoice`, `setAvailable`, `acceptIncoming`, `declineIncoming`, `startCall`, `hangUp`, `toggleMute`, `toggleHold`, `transferActive`, `sendDigits`, and the types) so `CallBar.tsx`, `ConversationHeader.tsx` and the suite `CallsPage.tsx` compile unchanged.

- Replace `@twilio/voice-sdk` with `sip.js` (^0.21) in `apps/admin/package.json` and `apps/suite/package.json`. It is loaded dynamically, only for people with `calls.answer` or `calls.outbound`, as the Twilio SDK was.
- Put the SIP.js-specific code in `apps/admin/src/lib/inbox-voice-sip.ts` behind a small interface, so the store logic in `inbox-voice.ts` can be unit-tested with a fake.
- Behaviour:
  - `GET /token` → `UserAgent` with `wss_url`, `sip_uri`, the login and `ice_servers`; register. Re-fetch the token and re-register 5 minutes before `ttl` runs out; a live call survives the refresh.
  - Incoming `Invitation`: `ref` from header `X-MS-Call-Id`; the caller's number from `From`. Set `incoming`, start the ringtone. `acceptIncoming` → accept with audio only, then `POST /calls/:ref/accepted`; on 409 hang up and toast "Answered by someone else", as today.
  - `startCall({ to, numberId })` → `Inviter` to `sip:call@<domain>` with headers `X-MS-To: <to>` and `X-MS-Number-Id: <numberId>`. `to` is a customer id or a phone number, exactly as today. The bridge passes both to `/outbound`, where the API resolves and checks them.
  - `toggleMute`: disable the outgoing audio track. `toggleHold`: mute and silence the incoming audio in this browser only, as today.
  - `sendDigits`: RFC 4733 DTMF through the session.
  - `transferActive`: `POST /calls/:ref/transfer`; the bridge ends our leg.
  - States map to the existing `VoiceStatus`: registered → `ready`; socket lost → `loading` with quiet retries (1, 2, 5, 10, then every 30 seconds); refused → `error` with a plain message; `/status` not configured → `unavailable`.
  - On sign-out or "away": unregister, so there is no contact to ring.
- Ringtone: `sounds/player.ts` loads its standard ring from Twilio's CDN today. Ship that sound as a local asset instead (`apps/admin/public/sounds/ring.mp3`; use any ring already in the repo's sounds, or generate a simple two-tone ring) and update the comments in `player.ts` and `prefs.ts`.
- Two tabs: both register and both ring; answering in one cancels the other.

## 8. Mobile app (`mobile/`)

Not in the pnpm workspace; has its own lockfile. Calling is switched off, nothing else changes.

- `mobile/src/lib/voice.ts`: `initVoice` (or its equivalent) returns "unavailable" without contacting the Twilio SDK; the call screen and any call buttons hide or show "Calls are answered in the suite on a computer." Keep the file's exports so the screens compile.
- Leave `@twilio/voice-react-native-sdk` in `package.json` for now: removing a native module needs a new app build. Note it in `mobile/README.md` as dead code to remove at the next release.
- Push notifications for messages are untouched.

## 9. Rules and edge cases

1. **Closed.** Outside opening hours: `outcome = after_hours`, after-hours message, voicemail.
2. **Withheld number.** No usable caller number: play the refusal and hang up.
3. **Unknown destination.** `to` matches no active Asterisk phone line: "not in service", hang up, log a warning (the trunk is misrouted).
4. **Nobody available.** No registered, available staff: straight to voicemail, `outcome = missed`.
5. **Answer race.** Asterisk gives the call to the first answer; the other legs are cancelled. `answered_by_user_id` comes from the bridge.
6. **Caller hangs up while ringing.** Bridge cancels all legs, `POST /ended`; the call is marked missed.
7. **Staff browser drops mid-call.** The staff leg ends; the bridge ends the call. No automatic re-ring.
8. **Transfer.** Staff leg ends, caller hears "please hold", the chosen team rings; nobody answers → voicemail. The new leg gets its own recording on the same call.
9. **Closed mobile apps do not ring.** Owner decision 2. Someone must have the suite open during opening hours.
10. **Outbound limits.** Nigerian numbers only, checked in three places: the API (`/outbound`), the bridge (it refuses a `dial` step whose `toE164` does not start `+234`), and PressOne's outbound policy with its daily spend cap.
11. **Caller ID outbound** is always the business number. PressOne refuses any caller ID not routed to the trunk.
12. **Bridge down.** Dialplan fallback: answer, "we are having trouble", record to disk. The bridge files it on restart.
13. **API down.** The bridge's emergency plan. Events queue on disk.
14. **Voice server down.** Callers cannot get through until it is back; PressOne trunks cannot forward to a mobile. An alert fires within 2 minutes. Section 12 describes the automatic safety net to add after go-live.
15. **Recording notice.** Inbound callers hear it first. Outbound: the customer hears it when they answer, before being connected (owner decision 4).
16. **Deleting a recording** in the suite keeps working (deletes from R2). In `inbox.ts` the delete no longer sets `twilioRecordingUrl`.
17. **Stale uploads.** An `inbox_recording` row still `pending` after 24 hours is marked `failed` by the worker.
18. **Clocks.** The signature check needs both servers within 5 minutes of real time.

## 10. Worker (`apps/worker/src/jobs/inbox-voice.ts`)

- Remove the Twilio stage of `processPendingRecordings` (download from Twilio, delete at Twilio) and the Twilio imports. The stages from `stored` onwards (Fireflies, summary) are unchanged.
- Add rule 17 (stale `pending` → `failed`).
- `sendMissedCallFollowups`: unchanged.
- Move `recordingStorageKey` to `@ms/domain` and import it from there.
- Every 5 minutes call `GET <VOICE_BRIDGE_URL>/health` when configured; after 2 failures in a row send the owner a Telegram alert through the existing notifier (`apps/worker/src/notifiers/telegram.ts`), and another when it recovers. No alert spam: one message per state change.

## 11. Tests

- `packages/shared`: `voice.test.ts` (schemas accept the documented bodies and reject bad ones).
- `packages/domain`: `voice-signing.test.ts` (sign and verify, stale timestamp, tampered body, the shared vector). Delete `twilio.test.ts`.
- `apps/api` integration: rewrite `apps/api/test/integration/inbox-voice.test.ts` for the new routes, covering every case the old file covered plus: closed → after-hours voicemail plan; menu key, wrong key, no key twice → default option; nobody online → voicemail and `missed`; ring-result answered sets `answered_by_user_id`; outbound allowed; outbound without the capability; outbound to a non-Nigerian number and to `+234900…` refused; upload-url then stored creates a `stored` row; voicemail sets the outcome; duplicate `/incoming` reuses the row; `fallback: true`; bad signature → 403; stale timestamp → 403; `/token` returns TURN credentials that verify against the formula (bridge mocked); transfer calls the bridge (mocked).
- `apps/voice-bridge`: plan runner against a fake ARI: each step type; first-answer-wins; caller hangs up while ringing; API timeout → emergency plan; queue redelivery; signature check on the HTTP server; credential sweep; fallback sweep; concurrency limit.
- `apps/admin`: `inbox-voice.test.ts` with the SIP layer faked: token refresh timing, 409 on accept, state mapping, header parsing, hold and mute.
- `apps/worker`: update `inbox-fireflies-db.test.ts` and any test that inserts recordings with Twilio ids; add the stale-pending rule.
- Note: `master` CI has 4 failing tests that predate this work (3 in the worker's broadcasts test, 1 online-order quote test). They are not part of this build.

## 12. After go-live: the safety net (not in this build)

PressOne trunks cannot forward to a mobile, so a dead voice server means unreachable callers. Signals gives us what we need to fix that ourselves:

- Create a Signals **voice application** whose URL is a small new suite route (`/v1/voice/emergency`) answering in OneML: the recording notice, then `<Dial><Number>` to the owner's backup mobile, falling back to `<Record>`.
- When the worker's health check fails twice, it calls the Signals API to **re-route the number** from the trunk to that application (changes apply within a minute), and routes it back when the bridge is healthy again.
- Needs a Signals API key on the suite server. Build it once the trunk is live and the API's real responses can be seen.

Also worth adding then: a daily pull of `GET /trunks/{id}/metrics` (call quality) and of per-call cost from `GET /calls`, shown on the Calls page.

## 13. Manual check (the owner's sign-off list, once the server exists)

**Server and trunk**
- Call the number from an MTN and an Airtel mobile: Asterisk answers; audio is clear both ways.
- Call a Nigerian mobile from the suite: it rings and shows +234 712 709 9781; the recording notice plays on answer.
- A SIP scan from an outside address gets no answer.

**Browser phone**
- Two staff in different browsers both ring; one answers; the other stops.
- Transfer to another team works.
- Repeat on office Wi-Fi and on MTN, Airtel and Glo mobile data.

**Call flow and records**
- After-hours call → voicemail appears in the customer's thread.
- Unanswered call → voicemail; the missed-call WhatsApp follow-up goes out (once WhatsApp sending is live).
- Menu: each key does what Settings says.
- Every test call is on the Calls page, on the right customer, with the right outcome and length.
- Stop the bridge container and call in: the fallback voicemail is taken and appears after the bridge restarts.

**Recording and AI**
- 10 real calls each have a recording that plays in the suite, in stereo.
- With Fireflies connected: transcript and summary within 5 minutes of hang-up.

## 14. Work order

The code is built in one go, as four parallel pieces that meet at the contract in 5.1. Nothing goes live until the owner merges, and the phone line stays where it is until the owner routes the number.

| Piece | Contents |
|---|---|
| **A. API, data, worker** | Migration, schema, `packages/shared/src/voice.ts`, signing, `voice.ts` rewrite, `bridge-client.ts`, worker changes, Twilio removal, `SettingsNumbers.tsx`, tests |
| **B. Bridge** | `apps/voice-bridge` with tests |
| **C. Browser phone and mobile** | `inbox-voice.ts` on SIP.js, ringtone asset, tests, `mobile/` switch-off |
| **D. Voice server** | `infra/pbx/` (compose, Asterisk, Caddy, coturn, cloud-init, prompts, README), `apps/voice-bridge/Dockerfile` |

Then, in order, each needing the owner:

1. Merge the build PR (deploys the suite side; calls stay "not configured" until the env values are set).
2. PressOne: NIN is approved (3 Dec 2026) → switch to Business annual → enable Developer Mode → create the API key → top up the wallet.
3. On the suite server, out of hours: the owner runs `infra/pbx/ROOT-STEPS.md` and fills in the settings file; then `scripts/preflight.sh`, build and start the `pbx` project, `scripts/check.sh`. Add the tunnel hostname in Cloudflare. Add the six suite-side values to the suite's settings and restart the api and worker.
4. PressOne side (section 3.4, with the server's public address): policy (₦5,000 daily cap), trunk, read the addresses, run the firewall script again. **Do not route the number yet.**
5. Test with the number routed to the trunk in a quiet hour; run section 13.
6. Leave the number routed. Remove the Twilio values from the suite server's `.env`; release the two US Twilio test numbers.

Who does what:

- **Dev agent:** all code and config, on branches, as PRs. Read-only checks on the servers.
- **Owner:** merges and deploys; pays for the plan and the Droplet; puts secrets on the servers with commands the dev agent supplies (values never pass through the dev agent, a doc or a chat); routes the number.
- **Browser agent:** PressOne's dashboard and support, the Signals console, DigitalOcean's console under the owner's eye, DNS.

## 15. Open questions

**PressOne (browser agent to ask support or check in the console once Developer Mode is on).**

- **P1.** When the account moves to Business annual and Developer Mode is on, does +234 712 709 9781 appear under Numbers in the Signals console, routable to a trunk? (The docs say the plan "includes one Nigerian number" but not whether it is the one the account already has.)
- **P2.** While the number is routed to a trunk, do the PressOne app's own greeting, menu and business hours stop applying to it? (They must, or callers hear two greetings.)
- **P3.** Is switching from monthly to annual pro-rated against the month already paid?
- **P4.** Are inbound minutes charged at the same ₦14 to ₦19.50, or free?
- **P5.** In what exact format do the called and calling numbers arrive on the trunk? (We will also see this on the first test call.)

**Owner.**

- **O1.** Decided 3 Dec 2026: the owner will change the plan to Business annual (₦500,000) themselves; the Droplet is approved.
- **O2.** Decided 3 Dec 2026: the daily spend cap for outbound calls starts at **₦5,000** (`daily_spend_limit_minor: 500000`), about four hours of calls a day at the top rate. Raise it in the PressOne policy if staff hit it.
- **O3.** Opening hours, the ring order, and whether to start with a phone menu. Set in the suite; they do not block the build.
- **O4.** Who records the greetings.

**Dev agent, to settle on the live server.**

- **D1.** Confirm ARI dynamic config can create PJSIP endpoints, auths and AORs on Asterisk 22 (`sorcery.conf` memory wizard for `res_pjsip`). If not: PJSIP realtime in a small SQLite file written by the bridge.
- **D2.** Confirm early media from PressOne reaches the browser on outbound calls.
- **D3.** Measure call quality from Lagos on mobile data; decide whether to add Opus on the browser leg.
