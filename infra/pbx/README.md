# The voice stack (`pbx`)

The phone line's own software. PressOne carries calls to and from the phone
network; this stack turns them into browser calls for the suite.
Spec: [`docs/specs/suite/16-voice-asterisk.md`](../../docs/specs/suite/16-voice-asterisk.md).

**Status: written, never built or run.** Docker is not available where this
was written, so no image has been built and nothing has been started. Expect
small fixes on first start: the checklist at the end lists everything that
can only be confirmed on the real server.

## Where it runs

On the **existing suite server** (owner decision), as its own Docker Compose
project `pbx`, beside the suite's project `mrs-samuel` and another
business's containers. It shares nothing with them: its own project name,
images (`pbx-*:local`), volumes (`pbx_*`) and containers. A suite deploy
(hard reset of `/opt/mrs-samuel` + the root compose file) never restarts it.
Changes in this folder take effect only when the `pbx` project is brought up
again.

| Container | What it does | Listens on (host network) |
|---|---|---|
| `asterisk` | Asterisk 22 LTS. Answers PressOne's SIP trunk, and staff browsers over WebSocket. Hands every call to the bridge. | `0.0.0.0:5061/tcp` (SIP TLS, PressOne only by firewall + ACL), `10000-20000/udp` (audio), `127.0.0.1:8088` (HTTP: ARI and `/ws`) |
| `bridge` | `apps/voice-bridge`: asks the suite API what to do with each call, drives Asterisk through ARI. | `127.0.0.1:8090`, `172.17.0.1:8090` (docker0, for the API container). Never public. |
| `coturn` | TURN relay for browsers on networks that block direct audio. Plain TURN, no TLS. | `<PUBLIC_IP>:3478` udp+tcp, `127.0.0.1:3478`; relay `24000-28999/udp` |
| `wsproxy` | Caddy, plain HTTP, publishes **only** `/ws` to the Cloudflare Tunnel (so `/ari` can never leak). | `127.0.0.1:8089` |

Memory and CPU are capped per container (Asterisk 320 MB / 1 CPU, bridge
224 MB / 0.75, coturn 64 MB / 0.5, wsproxy 48 MB / 0.25): about 640 MB in
total, so the stack cannot starve the shop.

```
 Customer's phone
      |  phone network
 PressOne Signals SIP trunk
      |  SIP over TLS :5061 (PressOne addresses only) + SRTP audio :10000-20000/udp
+-----v-------------------------- suite server (PUBLIC_IP on eth0) ---------------------+
|                                                                                        |
|  [pbx project]                                       [mrs-samuel project]              |
|  asterisk <-- ARI 127.0.0.1:8088 --> bridge  <---------- api container                |
|     ^    \                           127.0.0.1:8090      http://host.docker.internal:  |
|     |     '-- 127.0.0.1:8088/ws      172.17.0.1:8090     8090/bridge  (signed)         |
|     |            ^                       |                                              |
|     |        wsproxy 127.0.0.1:8089      '--> http://127.0.0.1:3001 (suite API, signed) |
|     |            ^                                                                     |
|     |        cloudflared (host) <------ Cloudflare Tunnel <---- wss://<PBX_SIP_HOST>/ws |
|  coturn <PUBLIC_IP>:3478                                                               |
+-----^-------------------------------------------------------------^-------------------+
      | TURN (only if a browser needs it)                            | SIP over WSS
      '------------------------ Staff browser (suite call bar, SIP.js)
                                audio: DTLS-SRTP straight to <PUBLIC_IP>:10000-20000
```

## Files

| Path | What |
|---|---|
| `docker-compose.yml` | The four services plus a one-shot `volume-init` that sets folder owners. |
| `asterisk/Dockerfile` | Builds Asterisk 22.12.0 from the official tarball (SHA-256 pinned), single-threaded at low priority. |
| `asterisk/conf/*.conf` | Asterisk config **templates**, rendered at every container start. |
| `asterisk/entrypoint.sh` | Checks settings, makes the self-signed TLS certificate once, renders the templates, starts Asterisk. |
| `asterisk/required-modules.txt` | Modules the build must produce (the build fails otherwise). |
| `coturn/turnserver.conf.tmpl`, `coturn/coturn-entrypoint.sh` | coturn config template and its start script. |
| `Caddyfile` | wsproxy: `/ws` only, everything else 404. |
| `env.example` | Every setting's name, with fake values. The real file is `/opt/pbx/.env`. |
| `ROOT-STEPS.md` | The one-time commands that need root (for the owner). |
| `scripts/preflight.sh` | Read-only: ports free, docker0 address, suite API reachable, memory, clock. Run before the first start. |
| `scripts/check.sh` | Read-only health summary. |
| `scripts/apply-firewall.sh` | Adds/removes only our own tagged ufw rules (root). |
| `scripts/relay-guard.sh` | iptables fence on the TURN relay (root). |
| `scripts/render-template.sh`, `scripts/lib.sh` | Template renderer; helpers for the scripts. |
| `sounds/` | Built-in prompts (`ms-*.wav`) and how to replace them. |

`apps/voice-bridge/Dockerfile` (the bridge's image) lives with the bridge.

### What the bridge relies on

| What | Path (same in the `asterisk` and `bridge` containers) | Access |
|---|---|---|
| Built-in prompts (from `sounds/`) | `/var/lib/asterisk/sounds/ms/<voicePromptFile(id)>.wav` → `sound:ms/<voicePromptFile(id)>` | both read |
| Beep before voicemail | `/var/lib/asterisk/sounds/ms/ms-beep.wav` → `sound:ms/ms-beep` (no stock `beep`: core sounds are not installed) | both read |
| Converted greetings cache | `/var/lib/asterisk/sounds/ms-cache/<name>.wav` → `sound:ms-cache/<name>` | both read and write |
| ARI recordings | `/var/spool/asterisk/recording/` | both read and write |
| Fallback voicemails | `/var/spool/asterisk/ms-fallback/<uniqueid>-<caller>-<called>.wav` | both read and write |
| Bridge's own spool | `/var/spool/ms-bridge/` (the bridge makes its own subfolders) | bridge only |

Asterisk runs as uid/gid 2000 with umask 002; the bridge as uid 2001 with
group 2000. Shared folders are group 2000 with the setgid bit, so either side
can read, replace and delete the other's files.

Fixed values passed to the bridge in `docker-compose.yml`: `ARI_URL`
(`http://127.0.0.1:8088/ari`), `ARI_APP` (`msvoice`), `BRIDGE_HTTP_HOST`
(`127.0.0.1,172.17.0.1`), `BRIDGE_HTTP_PORT` (`8090`), `VOICE_SOUNDS_DIR`,
`VOICE_SOUND_CACHE_DIR`, `ASTERISK_SOUNDS_ROOT`, `ASTERISK_RECORDING_DIR`,
`ASTERISK_FALLBACK_DIR`, `BRIDGE_SPOOL_DIR`, `TRUNK_ENDPOINT` (`signals`),
`RING_TONE_ZONE` (`uk`), `FFMPEG_PATH` (`/usr/bin/ffmpeg`). From
`/opt/pbx/.env`: `SUITE_API_URL` (`http://127.0.0.1:3001`),
`VOICE_BRIDGE_SECRET`, `ARI_USERNAME`, `ARI_PASSWORD`, optional `LOG_LEVEL`.

`172.17.0.1` is Docker's default bridge gateway (docker0), which is what
`host.docker.internal` resolves to inside the suite API container (the root
compose file maps it with `extra_hosts: host.docker.internal:host-gateway`).
Check it with `ip -4 addr show docker0`; if it differs, change
`BRIDGE_HTTP_HOST` in `docker-compose.yml`. Every container on this server
can reach that address, including the other business's: the bridge answers
nothing but `/health` without a valid signature.

Dialplan: inbound `Stasis(msvoice,inbound,<called number>)`, called number
also in channel variable `MS_CALLED`; outbound `Stasis(msvoice,outbound)`
from extension `call` in context `from-staff`. The bridge can send an
inbound caller to Asterisk's own voicemail with ARI `continue` to
`fallback-voicemail`, `s`, `1`; that context plays the trouble message
itself, so the bridge must not play it first. Only inbound channels should
go there (an outbound staff channel should simply be hung up).

Staff logins the bridge creates through ARI (`u-<user id>`): endpoint
`webrtc=yes`, `context=from-staff`, `disallow=all`, `allow=alaw,ulaw`,
`auth=u-<id>`, `aors=u-<id>`, `direct_media=no`; aor `max_contacts=3`,
`remove_existing=yes`; auth `auth_type=userpass`. No `transport` needed.

## Bring it up (from nothing)

The first Asterisk build compiles from source single-threaded at the lowest
CPU priority, so the shop stays responsive: **it takes a long time (expect
45 to 90 minutes). Start it out of hours.** Later starts reuse the image.

1. **Root steps (owner, once).** Follow [`ROOT-STEPS.md`](ROOT-STEPS.md):
   the `/opt/pbx` folder and settings file, firewall openings, the relay
   fence, optional fail2ban, clock check. PressOne's addresses are needed for
   the 5061 opening; until they are known, fill the example values and re-run
   the firewall step later.
2. **Code.** Nothing to do: the normal deploy keeps `/opt/mrs-samuel` up to
   date. The stack needs this folder from `master`.
3. **Pre-flight (as `ops`):**
   `sh /opt/mrs-samuel/infra/pbx/scripts/preflight.sh` — ports free,
   docker0 is `172.17.0.1`, the suite API answers on `127.0.0.1:3001`.
4. **Build and start (as `ops`, out of hours):**
   ```sh
   docker compose -p pbx -f /opt/mrs-samuel/infra/pbx/docker-compose.yml up -d --build
   ```
   Asterisk makes its self-signed TLS certificate on first start (kept in the
   `pbx_asterisk-tls` volume).
5. **Cloudflare Tunnel (browser agent, in Cloudflare Zero Trust, owner
   watching).** Networks → Tunnels → the tunnel this server already runs →
   Public hostnames → Add:
   - Subdomain/domain: the value of `PBX_SIP_HOST` (e.g. `pbx` on the shop's domain)
   - Service: type `HTTP`, URL `127.0.0.1:8089` (use `127.0.0.1`, not
     `localhost`: wsproxy listens on IPv4 only)
   - Additional settings: leave WebSockets on (the default); no access
     policy (browsers must reach it without a Cloudflare login).
   No secrets are involved. Nothing else on this server is published.
6. **Suite settings (owner).** In the suite's own settings file:
   `VOICE_BRIDGE_URL=http://host.docker.internal:8090/bridge`,
   `VOICE_BRIDGE_SECRET` (same as here), `PBX_WSS_URL=wss://<PBX_SIP_HOST>/ws`,
   `PBX_SIP_DOMAIN=<PBX_SIP_HOST>`,
   `TURN_URLS=turn:<PUBLIC_IP>:3478?transport=udp,turn:<PUBLIC_IP>:3478?transport=tcp`,
   `TURN_SHARED_SECRET` (same as here). The root compose file must give the
   api service `extra_hosts: ["host.docker.internal:host-gateway"]`. Then
   redeploy the suite.
7. **Check (as `ops`):** `sh /opt/mrs-samuel/infra/pbx/scripts/check.sh`.
   Everything should be `OK`, except the trunk until PressOne is set up.

When `/opt/pbx/.env` changes:
`docker compose -p pbx -f /opt/mrs-samuel/infra/pbx/docker-compose.yml up -d --force-recreate <service>`
(a plain restart does not re-read the file). Recreating `asterisk` drops live
calls: quiet hours only.

After a deploy that changed this folder (config templates, compose, bridge
code): run the same `up -d --build` command, in a quiet hour if `asterisk`
or `bridge` is rebuilt. Prompt files (`sounds/`) are mounted straight from
the checkout and need no restart.

## PressOne Signals console (spec 3.4; once, by the owner or the browser agent)

Needs the Business annual plan, Developer Mode and an API key (spec 0.1).

1. **Outbound policy:** Nigeria only, `daily_spend_limit_minor` = the owner's
   cap (spec 15, O2), `concurrency` 5, `max_call_duration_seconds` 3600,
   recording off.
2. **Trunk:** `direction: both`, `auth_mode: ip_allow_list`,
   `sources: ["<PUBLIC_IP>/32"]`, `require_tls: true`,
   `source_validation: strict`, one target `sip:<PUBLIC_IP>:5061` transport
   `tls`, `codecs: ["PCMA","PCMU"]`, `media_security: sdes_srtp_required`,
   `limits.concurrency: 5`, the policy above. Put the trunk's signalling name
   into `PRESSONE_TRUNK_FQDN`.
3. **Route the number** to the trunk only for the test in a quiet hour (spec 14).
4. **`GET /platform/endpoints`:** signalling addresses into
   `PRESSONE_SIGNALLING_CIDRS`, media into `PRESSONE_MEDIA_CIDRS`. Then
   recreate `asterisk` and re-run the firewall step (ROOT-STEPS.md step 3,
   and the cloud firewall). These addresses can change: re-check them when
   calls stop connecting.

### Our TLS certificate on 5061 is self-signed

There is no public certificate for SIP on this server (no web server of ours
on 80/443). Asterisk makes a self-signed one, naming `PBX_SIP_HOST` and
`PUBLIC_IP`, valid 10 years. **Whether PressOne accepts it when they connect
to us is unknown: test it on the first inbound call.** If they refuse it, in
this order:

- **(a) A Let's Encrypt certificate by DNS-01** (not built). A small job
  (for example `lego` or `certbot-dns-cloudflare` in a container, run by
  `ops` on a timer) proves ownership of `PBX_SIP_HOST` through a Cloudflare
  API token limited to **Zone → DNS → Edit on that one zone**, stored in
  `/opt/pbx/.env`. It writes `pbx.crt` (full chain) and `pbx.key` into the
  `pbx_asterisk-tls` volume (the entrypoint then leaves them alone) and runs
  `asterisk -rx "module reload res_pjsip.so"` after each renewal (every
  60 days). `PBX_SIP_HOST` would need a DNS-only (grey cloud) A record to
  `PUBLIC_IP`, separate from the tunnel hostname, and PressOne's target
  would use that name instead of the IP.
- **(b) The trunk without TLS**: UDP 5060 restricted to PressOne's signalling
  addresses (firewall and the Asterisk ACL), PressOne `require_tls: false`,
  `media_security` plain RTP, and `media_encryption = no` on the `signals`
  endpoint. Calls between PressOne and us would then cross the internet
  unencrypted. Owner decision.

Our own check of **PressOne's** certificate when we call out
(`verify_server = yes`) is separate and stays on.

## Rotating secrets

Quiet hours. Make new values on the server (`openssl rand -hex 32`).

| Secret | Where | Steps | Effect |
|---|---|---|---|
| `VOICE_BRIDGE_SECRET` | here and the suite's settings | Change both, recreate `bridge` here, redeploy/restart the suite API. | Calls in progress continue; new calls fail between the two changes. |
| `TURN_SHARED_SECRET` | here and the suite's settings | Change both, recreate `coturn`, restart the suite API. | Relayed browsers lose audio on live calls; new tokens work at once. |
| `ARI_PASSWORD` / `ARI_USERNAME` | here only | Change, recreate `asterisk` and `bridge`. | Drops live calls. |
| SIP TLS certificate | the `pbx_asterisk-tls` volume | Delete `pbx.crt` and `pbx.key` in it, recreate `asterisk`. | New self-signed certificate; PressOne may need to re-accept it. |

Staff SIP passwords are minted per session by the bridge and expire within
the hour. If a secret value ever appears in a chat, a doc or a log, rotate it.

## Replacing a prompt with a staff recording

See [`sounds/README.md`](sounds/README.md): WAV, 8000 Hz, 16-bit, mono, same
file name. Once merged and deployed, the next call uses it (no restart).

## Logs

| What | How (as `ops`; `C="docker compose -p pbx -f /opt/mrs-samuel/infra/pbx/docker-compose.yml"`) |
|---|---|
| Bridge (JSON), coturn, wsproxy | `$C logs -f bridge` (or `coturn`, `wsproxy`) |
| Asterisk | `$C exec asterisk tail -f /var/log/asterisk/messages.log` |
| Asterisk security events | `$C exec asterisk tail -f /var/log/asterisk/security.log` |
| Asterisk live console | `$C exec asterisk asterisk -rvvv` (`exit` to leave; never `core stop`) |
| SIP messages, for debugging | in the console: `pjsip set logger on` … `pjsip set logger off` (shows phone numbers; switch it off afterwards) |
| Resource use | `docker stats $($C ps -q)` |

Container logs are capped at 5 × 10 MB each. Asterisk's own files are not
rotated automatically; at a few calls a day they grow slowly. To rotate:
`$C exec asterisk asterisk -rx "logger rotate"` (old copies become `.0`,
`.1`, …; delete old ones with `$C exec asterisk sh -c 'rm /var/log/asterisk/*.log.[1-9]*'`).
Check the volume's size now and then: `$C exec asterisk du -sh /var/log/asterisk`.

## After an Asterisk upgrade

1. Change `ASTERISK_VERSION` and `ASTERISK_SHA256` together (see the top of
   `asterisk/Dockerfile`). Read the release's upgrade notes for PJSIP, ARI,
   `rtp.conf` and sorcery changes.
2. Out of hours: `$C build asterisk` and look for "Modules missing from the build".
3. Quiet hour: `$C up -d asterisk`; the bridge reconnects by itself.
4. `$C exec asterisk asterisk -rx "core show version"`; look in
   `messages.log` for `WARNING`/`ERROR` about unknown options (an unknown
   option makes PJSIP skip the whole object).
5. `sh scripts/check.sh`, then one inbound and one outbound test call and
   one browser registration.

## Moving to its own server later

The stack is portable; what changes:

- **PressOne:** the trunk's `sources` allow list and its target
  `sip:<new IP>:5061`, and `PUBLIC_IP` here.
- **Tunnel:** the public hostname for `PBX_SIP_HOST` must point at the new
  server's wsproxy (that server runs its own `cloudflared`, or gets Caddy with
  automatic HTTPS again, as in this folder's first version in git history).
- **TURN:** the suite's `TURN_URLS` point at the new address.
- **Bridge address:** the suite's `VOICE_BRIDGE_URL` becomes an HTTPS URL on
  the new server (and the bridge must then be published and limited to the
  suite server's address).
- **Here:** run `ROOT-STEPS.md` "Undo".

---

## First start: test checklist

Tick these off on the real server, in the PR or a handoff note. **(fallback)**
says what to change if a check fails.

**Open items from the spec (section 15)**

- [ ] **D1. ARI creates staff logins.** With `sorcery.conf` as shipped,
  `PUT /ari/asterisk/config/dynamic/res_pjsip/{auth,aor,endpoint}/u-<id>`
  succeeds; `pjsip show endpoint u-<id>` shows it; a browser registers;
  `DELETE` removes it. **(fallback)** PJSIP realtime in a small SQLite file
  written by the bridge (needs `res_config_sqlite3` built and loaded).
- [ ] **D2. Early media on outbound calls:** a staff member calling a mobile
  hears PressOne's real ringing before the answer.
- [ ] **D3. Call quality from Lagos on mobile data** (MTN, Airtel, Glo);
  decide whether to add Opus on the browser leg.

**Build and start**

- [ ] The Asterisk build finishes on the shop server without the shop
  slowing noticeably (watch `docker stats` and the shop's response times).
  The pinned hash matches.
- [ ] The menuselect category names in the Dockerfile are accepted and every
  module in `required-modules.txt` builds. The bundled pjproject download
  works during the build.
- [ ] Image tags exist: `coturn/coturn:4.6.3`, `caddy:2.10-alpine`,
  `alpine:3.20`, `node:22-alpine`. Then pin each by digest.
- [ ] `pnpm-lock.yaml` includes `apps/voice-bridge` (`--frozen-lockfile`).
- [ ] `volume-init` sets the owners above (`ls -ln` inside both containers);
  the bridge can delete a file Asterisk wrote in `ms-fallback/` and Asterisk
  can play a file the bridge wrote in `ms-cache/`.
- [ ] The memory caps hold under a real call with recording and the ffmpeg
  join (`docker stats`); raise the bridge's cap if ffmpeg is killed.
- [ ] Asterisk starts with no `WARNING` about an unknown option. Look in
  particular at `unidentified_request_*` and `endpoint_identifier_order` in
  `[global]`, `allow_reload` on the transports,
  `ice_deny`/`ice_permit` in `rtp.conf`, empty `servername` in `http.conf`,
  `verbose(3)` in `logger.conf`.
- [ ] `module show` lists only what `modules.conf` loads; no `chan_sip`, no AMI.
- [ ] coturn starts as uid 2002 (the image's files are readable by that
  user) and binds only `PUBLIC_IP` and `127.0.0.1`.
- [ ] wsproxy (Caddy) starts as uid 2003 with its data in `/tmp`.

**Network**

- [ ] Self-signed certificate: PressOne's servers complete TLS to our 5061
  on the first inbound call. **(fallback)** (a) then (b) in "Our TLS
  certificate" above.
- [ ] `verify_server = yes`: our outbound TLS to PressOne verifies their
  certificate. **(fallback)** `verify_server = no` on `transport-tls` and
  tell the owner (an attacker on the path could then pose as PressOne).
- [ ] PressOne answers our `OPTIONS` (qualify): `pjsip show contacts` shows
  the trunk `Avail`. **(fallback)** `qualify_frequency = 0` on the
  `signals` AOR (otherwise Asterisk may refuse outbound calls to an
  "unreachable" trunk); the bridge's trunk health flag then needs another
  source.
- [ ] The `acl-sip-sources` ACL lets PressOne (each signalling address) and
  browsers (127.0.0.1 via wsproxy) in.
- [ ] **Tunnel WebSocket:** `wss://<PBX_SIP_HOST>/ws` upgrades (check.sh
  sends a test upgrade). A registered browser stays registered for an hour
  with no calls: Cloudflare closes WebSockets that carry no traffic for
  about 100 seconds, so the browser phone must send SIP.js keepalives
  (`keepAliveInterval`, e.g. 30 s) and re-register on a dropped socket.
  Asterisk's side (`session_inactivity` in `http.conf`) must not close it
  first either.
- [ ] The transport declared `protocol = wss` works while Asterisk itself
  speaks plain WS behind wsproxy. **(fallback)** add a `transport-ws` with
  `protocol = ws`.
- [ ] ICE: the SDP Asterisk sends a browser has one host candidate,
  `PUBLIC_IP` (no 172.x Docker address). Audio flows both ways.
- [ ] TURN: a browser forced to relay (`iceTransportPolicy: "relay"`) gets
  audio both ways over UDP and over TCP 3478, with the relay guard
  (ROOT-STEPS step 4) in place. A relay attempt to another port on
  `PUBLIC_IP` is rejected.
- [ ] The relay guard's OUTPUT jump survives `ufw reload` and a reboot.
- [ ] **The suite API container reaches the bridge:**
  `docker exec <api container> wget -qO- http://host.docker.internal:8090/bridge/health`
  answers (check.sh does this). Needs `extra_hosts` in the root compose
  file, the bridge listening on `172.17.0.1`, and, with ufw active, the
  `pbx-bridge-docker` rule. If the API's network is outside
  172.16.0.0/12 (Docker can hand out 192.168.x ranges), widen that rule.
- [ ] Nothing new listens on a public address except 5061 and 3478; 5060
  stays closed; a SIP scan from outside gets no answer.
- [ ] fail2ban (if set up): `fail2ban-regex` on the volume's `security.log`
  matches a deliberately failed login.

**Calls**

- [ ] P5: the called number format PressOne sends matches the dialplan
  pattern `_[+0-9].`; otherwise calls are refused with 404 before reaching
  the bridge: add a pattern for the real format.
- [ ] Inbound reaches the bridge (`StasisStart` args `inbound,<number>`),
  outbound from a browser with `outbound`.
- [ ] Prompts play from the subfolder: `Playback(ms/ms-trouble)` and
  `sound:ms/ms-trouble`; cached greetings as `sound:ms-cache/<name>`.
- [ ] Bridge stopped: an inbound call hears the trouble message and the
  beep, a file with the documented name appears in `ms-fallback/`, and the
  bridge files it when restarted (spec 13). The same via ARI `continue`.
- [ ] `transmit_silence = yes` does not upset the browsers or PressOne.

## Known limits and notes

- **Every container gets every value in `/opt/pbx/.env`** (Compose
  `env_file`). The Asterisk and coturn entrypoints unset the secrets before
  starting their programs; the bridge keeps the set. wsproxy gets none.
- **fail2ban cannot ban browsers' attackers by address**: browser logins
  arrive through the tunnel as 127.0.0.1, which is never banned. Staff
  passwords are 32 random characters and last an hour.
- **Asterisk restarts lose staff logins** (in memory by design). A browser
  whose registration fails should fetch a new token.
- With host networking, nothing is published through Docker, so Docker's own
  firewall rules do not bypass ufw for this stack.
