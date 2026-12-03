# The voice server (`pbx`)

The phone line's own server. PressOne carries calls to and from the phone
network; this server turns them into browser calls for the suite.
Spec: [`docs/specs/suite/16-voice-asterisk.md`](../../docs/specs/suite/16-voice-asterisk.md).

**Status: written, never built or run.** Docker is not available where this
was written, so no image here has been built and nothing has been started.
Expect to fix small things on first boot: the checklist at the end lists
everything that can only be confirmed on a real server.

## What runs here

One DigitalOcean Droplet (Ubuntu 24.04, LON1, 2 vCPU / 4 GB), separate from
the shop server, with a Reserved IP. Four containers, all on the host's
network:

| Container | What it does | Listens on |
|---|---|---|
| `asterisk` | Asterisk 22 LTS. Answers PressOne's SIP trunk, and staff browsers over WebSocket. Hands every call to the bridge. | 5061/tcp (TLS, PressOne only), 10000-20000/udp (audio), 127.0.0.1:8088 (HTTP: ARI and `/ws`) |
| `bridge` | `apps/voice-bridge`: asks the suite API what to do with each call and drives Asterisk through ARI. | 127.0.0.1:8090 |
| `coturn` | TURN relay for browsers on networks that block direct audio. | 3478/udp+tcp, 5349/tcp (TLS), relay 40000-44999/udp |
| `caddy` | HTTPS. Publishes `/ws` and `/bridge/*`, and obtains the Let's Encrypt certificates the others use. | 80, 443/tcp |

```
 Customer's phone
      |  phone network
 PressOne Signals SIP trunk
      |  SIP over TLS :5061 (PressOne addresses only) + SRTP audio :10000-20000
+-----v---------------------------- Voice Droplet (Reserved IP) -------------------+
|  asterisk  <-- ARI 127.0.0.1:8088 -->  bridge (127.0.0.1:8090)                   |
|     ^  ^                                   |  shared: spool, sounds, cache       |
|     |  '-- 127.0.0.1:8088/ws --.           |                                     |
|     |                    caddy :443  ------+-- /bridge/* (suite server IP only)   |
|     |  audio (DTLS-SRTP)       |  /ws                                             |
|  coturn :3478/:5349            |                                                  |
+-----^--------------------------^-------------------------------------------------+
      |  TURN (only if needed)   |  wss://PBX_DOMAIN/ws
 Staff browser (suite call bar, SIP.js)          Suite API ---- HTTPS, signed ----> /bridge/*
                                                 (bridge ---- HTTPS, signed ----> SUITE_API_URL)
```

## Files

| Path | What |
|---|---|
| `docker-compose.yml` | The four services plus a one-shot `volume-init` that sets folder owners. |
| `asterisk/Dockerfile` | Builds Asterisk from the official tarball (version and SHA-256 pinned). |
| `asterisk/conf/*.conf` | Asterisk config **templates**, rendered at every container start. |
| `asterisk/entrypoint.sh` | Checks settings, renders the templates, waits for the certificate, starts Asterisk. |
| `asterisk/required-modules.txt` | Modules the build must produce (the build fails otherwise). |
| `coturn/turnserver.conf.tmpl`, `coturn/coturn-entrypoint.sh` | coturn config template and its start script. |
| `Caddyfile` | HTTPS routes. |
| `cloud-init.yml` | First-boot setup of the Droplet. |
| `env.example` | Every setting's name, with fake values. The real file is `/opt/pbx/.env`. |
| `scripts/apply-firewall.sh` | ufw rules from `/opt/pbx/.env`. Idempotent. |
| `scripts/check.sh` | Read-only health summary. |
| `scripts/sync-certs.sh` | Copies Caddy's certificates to Asterisk and coturn; reloads them. Run by a timer. |
| `scripts/render-template.sh` | The template renderer used by both entrypoints. |
| `sounds/` | Built-in prompts (`ms-*.wav`) and how to replace them. |

`apps/voice-bridge/Dockerfile` (the bridge's image) lives with the bridge.

### Layout the bridge relies on

| What | Path (same inside the `asterisk` and `bridge` containers) | Owner / mode |
|---|---|---|
| Built-in prompts (read-only, from `sounds/`) | `/var/lib/asterisk/sounds/ms/<voicePromptFile(id)>.wav`, played as `sound:ms/<voicePromptFile(id)>` | repo files |
| Beep before voicemail | `/var/lib/asterisk/sounds/ms/ms-beep.wav` → `sound:ms/ms-beep` | repo file |
| Converted greetings cache (bridge writes) | `/var/lib/asterisk/sounds/ms-cache/<name>.wav` → `sound:ms-cache/<name>` | 2001:2000, 2755 |
| ARI recordings (Asterisk writes) | `/var/spool/asterisk/recording/<name>.wav` | 2000:2000, 2775 |
| Fallback voicemails (Asterisk writes, bridge files and deletes) | `/var/spool/asterisk/ms-fallback/<uniqueid>-<caller>-<called>.wav` | 2000:2000, 2775 |
| Bridge's own spool | `/var/spool/ms-bridge/pending/`, `/var/spool/ms-bridge/queue/` | 2001:2000, 2770 |

Asterisk runs as uid/gid 2000 with umask 002, so its files are group-writable;
the bridge runs as uid 2001 with group 2000 added. The fixed, non-secret paths
are also passed to the bridge as environment variables in
`docker-compose.yml` (`ARI_URL`, `ARI_APP`, `BRIDGE_HTTP_HOST`,
`BRIDGE_HTTP_PORT`, `VOICE_SOUNDS_DIR`, `VOICE_SOUND_CACHE_DIR`,
`ASTERISK_SOUNDS_ROOT`, `ASTERISK_RECORDING_DIR`, `ASTERISK_FALLBACK_DIR`,
`BRIDGE_SPOOL_DIR`).

The dialplan's Stasis arguments: inbound `Stasis(msvoice,inbound,<called number>)`
(the called number is also in the channel variable `MS_CALLED`); outbound
`Stasis(msvoice,outbound)` from extension `call` in context `from-staff`.

**Caddy does not strip `/bridge`.** The bridge receives `/bridge/credentials`,
`/bridge/calls/<id>/redirect` and `/bridge/health` (and accepts the bare forms
too). `/bridge/health` is open to anyone; every other `/bridge/*` path answers
only the address in `SUITE_SERVER_IP` (everyone else gets 404).

Staff logins the bridge creates through ARI (`u-<user id>`), for reference:
endpoint `webrtc=yes`, `context=from-staff`, `disallow=all`, `allow=alaw,ulaw`,
`auth=u-<id>`, `aors=u-<id>`, `direct_media=no`; aor `max_contacts=3`,
`remove_existing=yes`; auth `auth_type=userpass`, `username=u-<id>`,
`password=<32 random characters>`. No `transport` needs to be set.

## Rebuild from nothing

Budget about 45 minutes the first time; most of it is Asterisk compiling
(roughly 10 to 20 minutes on 2 vCPUs). Steps that cost money or touch DNS
need the owner.

0. **Once, in the repo: pin Asterisk.** In `asterisk/Dockerfile` set
   `ASTERISK_VERSION` to the newest 22.x release and `ASTERISK_SHA256` to its
   tarball's SHA-256, taken from
   `downloads.asterisk.org/pub/telephony/asterisk/releases/asterisk-<version>.tar.gz.sha256`
   and checked against the GitHub release page. The build refuses to run
   while the hash is empty. Commit it through a PR.
1. **Create the Droplet** (owner approves the cost): Ubuntu 24.04 LTS, LON1,
   2 vCPU / 4 GB, weekly backups on, monitoring on. Paste `cloud-init.yml` as
   User data after replacing `REPLACE_WITH_DEPLOY_SSH_PUBLIC_KEY` with the
   deploy user's public key. Wait for the "base setup finished" line in the
   console (about 5 minutes).
2. **Reserved IP.** Create one in LON1 and assign it to the Droplet. Then on
   the server: `sudo systemctl restart pbx-reserved-ip-egress` and check
   `ip route show default` now goes `via 10.x.x.1 ... src 10.x.x.x` (the
   anchor). This is what makes PressOne see our calls coming from the
   Reserved IP.
3. **DNS.** `A` records for `PBX_DOMAIN` and `TURN_DOMAIN` to the Reserved IP.
   No `AAAA`. If the zone is on Cloudflare, both must be **DNS only (grey
   cloud)**: Cloudflare's proxy cannot carry SIP, TURN or the audio.
4. **DigitalOcean Cloud Firewall** (first layer; ufw is the second): attach
   one to the Droplet with the same rules as `scripts/apply-firewall.sh`
   (table at the top of that file). Add the 5061 rule once the PressOne
   addresses are known (step 4 of the PressOne list below).
5. **Get the code** (as `deploy`):
   `git clone <repo URL> /opt/pbx/repo` using a read-only deploy key for this
   server. Later updates: `cd /opt/pbx/repo && git pull`.
6. **Place `/opt/pbx/.env`** (the owner, on the server; never through a chat or
   a doc): `install -m 600 -o deploy -g deploy /dev/null /opt/pbx/.env`, then
   fill every name in `env.example` with `nano /opt/pbx/.env`. Generate the
   secrets on the server with `openssl rand -hex 32`. `VOICE_BRIDGE_SECRET`
   and `TURN_SHARED_SECRET` must be the same values as on the suite server.
   Until PressOne's addresses are known, the trunk values can be left as the
   example's placeholders: Asterisk starts, the trunk simply never connects.
7. **Start:** `cd /opt/pbx/repo/infra/pbx && docker compose up -d --build`.
   Caddy gets the certificates within a minute or two; the `pbx-certs` timer
   copies them over within 30 minutes, or run `sudo scripts/sync-certs.sh`
   to do it now. Asterisk and coturn wait for them (their logs say so).
8. **Firewall:** `sudo scripts/apply-firewall.sh` (run `--dry-run` first).
   Re-run it whenever `PRESSONE_SIGNALLING_CIDRS` or `SSH_ALLOW_CIDRS` change.
9. **Check:** `sudo scripts/check.sh`. Everything should be `OK`, except the
   trunk until PressOne is set up.
10. **Suite server:** set `VOICE_BRIDGE_URL=https://<PBX_DOMAIN>/bridge`,
    `VOICE_BRIDGE_SECRET`, `PBX_WSS_URL=wss://<PBX_DOMAIN>/ws`,
    `PBX_SIP_DOMAIN=<PBX_DOMAIN>`,
    `TURN_URLS=turn:<TURN_DOMAIN>:3478,turns:<TURN_DOMAIN>:5349`,
    `TURN_SHARED_SECRET` (spec 5.6), then restart the API.

When settings in `/opt/pbx/.env` change: `docker compose up -d --force-recreate <service>`
(a plain restart does not re-read the file). Recreating `asterisk` drops live
calls: do it in a quiet hour.

## PressOne Signals console (spec 3.4; once, by the owner or the browser agent)

Needs the Business annual plan, Developer Mode, and an API key (spec 0.1).

1. **Outbound policy:** Nigeria only, `daily_spend_limit_minor` = the owner's
   cap (spec 15, O2), `concurrency` 5, `max_call_duration_seconds` 3600,
   recording off (we record ourselves).
2. **Trunk:** `direction: both`, `auth_mode: ip_allow_list`,
   `sources: ["<Reserved IP>/32"]`, `require_tls: true`,
   `source_validation: strict`, one target `sip:<Reserved IP>:5061` transport
   `tls`, `codecs: ["PCMA","PCMU"]`, `media_security: sdes_srtp_required`,
   `limits.concurrency: 5`, the policy above. Put the trunk's signalling name
   into `PRESSONE_TRUNK_FQDN`.
3. **Route the number** to the trunk: only for the test in a quiet hour (spec
   14, step 5).
4. **Read `GET /platform/endpoints`:** signalling addresses into
   `PRESSONE_SIGNALLING_CIDRS`, media addresses into `PRESSONE_MEDIA_CIDRS`.
   Then `docker compose up -d --force-recreate asterisk`,
   `sudo scripts/apply-firewall.sh`, and the same 5061 rule in the
   DigitalOcean Cloud Firewall. These addresses can change: re-check them
   when calls stop connecting.

## Rotating secrets

Do each in a quiet hour. Generate new values on the server (`openssl rand -hex 32`).

| Secret | Where | Steps | Effect |
|---|---|---|---|
| `VOICE_BRIDGE_SECRET` | both servers | Change it on both, then `docker compose up -d --force-recreate bridge` here and restart the API there. | Calls in progress continue (the bridge waits for them before stopping); new calls fail during the gap between the two changes. |
| `TURN_SHARED_SECRET` | both servers | Change on both, `docker compose up -d --force-recreate coturn` here, restart the API there. | Browsers using TURN lose audio on calls in progress; new tokens work at once. |
| `ARI_PASSWORD` (and `ARI_USERNAME`) | here only | Change it, then `docker compose up -d --force-recreate asterisk bridge`. | Drops live calls (Asterisk restarts). |
| Deploy SSH key | here | Edit `~deploy/.ssh/authorized_keys`. | None. |

Staff SIP passwords are minted per session by the bridge and expire within
the hour: nothing to rotate. If a secret value ever appears in a chat, a doc
or a log, rotate it.

## Replacing a prompt with a staff recording

See [`sounds/README.md`](sounds/README.md): WAV, 8000 Hz, 16-bit, mono, same
file name; merge, then `git pull` on the server. No restart needed.

## Logs

| What | How |
|---|---|
| Bridge (JSON) | `docker compose logs -f bridge` |
| Caddy, coturn | `docker compose logs -f caddy` / `coturn` |
| Asterisk | `/opt/pbx/logs/asterisk/messages.log` (rotated daily, 14 days) |
| Asterisk security events | `/opt/pbx/logs/asterisk/security.log` (fail2ban reads it) |
| Asterisk live console | `docker compose exec asterisk asterisk -rvvv` (`exit` to leave; never `core stop`) |
| SIP messages, for debugging | in the console: `pjsip set logger on` … `pjsip set logger off`. This shows phone numbers: switch it off afterwards. |
| Bans | `sudo fail2ban-client status asterisk-security`; unban with `sudo fail2ban-client set asterisk-security unbanip <address>` |
| Firewall | `sudo ufw status numbered` |
| Container logs | capped at 5 × 10 MB per container |

## After an Asterisk upgrade

1. Change `ASTERISK_VERSION` and `ASTERISK_SHA256` together (see the top of
   `asterisk/Dockerfile`). Read the release's `UPGRADE.txt` / ChangeLog for
   anything about PJSIP, ARI, `res_pjsip` options, `rtp.conf` or sorcery.
2. `docker compose build asterisk` and look for "Modules missing from the build".
3. In a quiet hour: `docker compose up -d asterisk`, then the bridge reconnects.
4. `docker compose exec asterisk asterisk -rx "core show version"`; then look
   in `messages.log` for `WARNING`/`ERROR` lines about unknown options
   (an unknown option makes PJSIP skip that whole object).
5. `sudo scripts/check.sh`, then one inbound and one outbound test call, and
   one browser registration (staff login created through ARI).

---

## First boot: test checklist

Work through these on the first real server and tick them off in the PR or
handoff note. Items marked **(fallback)** say what to change if the check
fails.

**Open items from the spec (section 15)**

- [ ] **D1. ARI creates staff logins.** With `sorcery.conf` as shipped, the
  bridge's `PUT /ari/asterisk/config/dynamic/res_pjsip/{auth,aor,endpoint}/u-<id>`
  succeeds; `pjsip show endpoint u-<id>` shows it; a browser registers with
  it; `DELETE` removes it. **(fallback)** PJSIP realtime in a small SQLite file
  written by the bridge (needs `res_config_sqlite3` built and loaded).
- [ ] **D2. Early media on outbound calls.** A staff member calling a mobile
  hears the real ringing from PressOne before the answer.
- [ ] **D3. Call quality from Lagos on mobile data** (MTN, Airtel, Glo).
  Decide whether to add Opus on the browser leg (`allow=opus,alaw,ulaw` on
  staff endpoints and `codec_opus`, which is a separate binary download).

**Build and start**

- [ ] The Asterisk version in the Dockerfile exists and its hash is pinned.
- [ ] The menuselect category names used in the Dockerfile are accepted and
  every module in `required-modules.txt` builds.
- [ ] `docker compose config` accepts `env_file` entries with `required:`
  (needs Docker Compose 2.24 or newer).
- [ ] Image tags exist: `coturn/coturn:4.6.3`, `caddy:2.10-alpine`,
  `alpine:3.20`, `node:22-alpine`. Then pin each by digest.
- [ ] `pnpm-lock.yaml` includes `apps/voice-bridge` (the bridge image uses
  `--frozen-lockfile`).
- [ ] `volume-init` sets the owners in the table above (`ls -ln` inside the
  containers); the bridge can delete a file Asterisk wrote in `ms-fallback/`.
- [ ] Asterisk starts with no `WARNING` about an unknown option in
  `pjsip.conf`, `rtp.conf`, `http.conf`, `ari.conf` or `logger.conf`. Options
  to look at in particular: `unidentified_request_*` and
  `endpoint_identifier_order` in `[global]`, `allow_reload` on the transports,
  `ice_deny`/`ice_permit`/`ice_host_candidate` in `rtp.conf`, empty
  `servername` in `http.conf`, `verbose(3)` in `logger.conf`.
- [ ] `module show` lists only what `modules.conf` loads; no `chan_sip`, no
  AMI.

**Network and certificates**

- [ ] `pbx-reserved-ip-egress` sets the default route through the anchor and
  writes `/opt/pbx/host.env`; outgoing traffic is seen outside as the
  Reserved IP (PressOne accepts our INVITEs under `source_validation: strict`).
- [ ] Caddy obtains both certificates (RSA); `sync-certs.sh` finds them under
  `/opt/pbx/caddy-data/caddy/certificates/acme-v02.api.letsencrypt.org-directory/`.
- [ ] Certificate renewal: after a renewal (or by copying an older
  certificate in and running `sync-certs.sh`), Asterisk serves the new
  certificate after `module reload res_pjsip.so` thanks to `allow_reload`.
  **(fallback, automatic)** the script asks for `core restart when convenient`.
- [ ] coturn picks up a new certificate on SIGUSR2 (or exits and is restarted
  by Docker, which also works).
- [ ] `verify_server = yes`: outbound TLS to PressOne verifies their
  certificate. **(fallback)** `verify_server = no` in `pjsip.conf` and tell
  the owner (weaker: an attacker on the path could pose as PressOne).
- [ ] PressOne answers our `OPTIONS` (qualify): `pjsip show contacts` shows
  the trunk `Avail`. **(fallback)** `qualify_frequency = 0` on the `signals`
  AOR, otherwise Asterisk may treat the trunk as unreachable and refuse
  outbound calls; the bridge's `/health` trunk flag then needs another source.
- [ ] The `acl-sip-sources` ACL does not block PressOne (requests from every
  signalling address are accepted) nor browsers (via 127.0.0.1).
- [ ] Browsers register through `wss://PBX_DOMAIN/ws` with the transport
  declared as `protocol = wss` while Asterisk itself speaks plain WS behind
  Caddy. **(fallback)** add a second transport `transport-ws` with
  `protocol = ws`.
- [ ] ICE: the SDP Asterisk sends a browser has one host candidate, the
  Reserved IP. Audio flows both ways on office Wi-Fi.
- [ ] TURN: with the browser forced to relay (`iceTransportPolicy: "relay"`),
  audio flows. This needs coturn's relay to reach Asterisk at the Reserved
  IP from inside the same Droplet. **(fallback)** if DigitalOcean does not
  loop that traffic back, add the Reserved IP to the loopback interface
  (`ip addr add <Reserved IP>/32 dev lo`, made persistent in the egress
  service), so it is delivered locally.
- [ ] SIP over TLS from an address outside PressOne's list gets no answer
  (firewall), and nothing listens on 5060.
- [ ] `fail2ban-regex /opt/pbx/logs/asterisk/security.log /etc/fail2ban/filter.d/asterisk-security.conf`
  matches real failed-login lines (provoke one from a test browser with a
  wrong password; 127.0.0.1 is never banned, see below).

**Calls**

- [ ] P5: the called number format PressOne sends matches the dialplan
  pattern `_[+0-9].` (with or without `+`). Otherwise the call is refused
  with 404 before reaching the bridge: add a pattern for the actual format.
- [ ] Inbound call reaches the bridge (`StasisStart` with args
  `inbound,<number>`), outbound from a browser reaches it with `outbound`.
- [ ] Built-in prompts play from the subfolder: `Playback(ms/ms-trouble)` and
  ARI `sound:ms/ms-trouble`; cached greetings as `sound:ms-cache/<name>`.
- [ ] Bridge stopped: an inbound call hears the trouble message and the beep,
  a recording appears in `ms-fallback/` with the documented name, and the
  bridge files it when restarted (spec 13).
- [ ] `transmit_silence = yes` does not upset the browsers or PressOne.
- [ ] A SIP scan from outside gets no answer (spec 13).

## Known limits and notes

- **Every container receives every value in `/opt/pbx/.env`** (Compose
  `env_file`). The Asterisk and coturn entrypoints unset the secrets before
  starting their programs (they only need them to render their config);
  Caddy and the bridge keep the whole set in their environment. A stricter
  split (one file per service) is a possible later hardening.
- **fail2ban cannot ban browsers' attackers by address**: browser logins all
  arrive through Caddy as 127.0.0.1, which is never banned (it would cut off
  every staff phone). Staff passwords are 32 random characters and last an
  hour, which makes guessing hopeless anyway.
- **Asterisk restarts lose staff logins** (they live in memory by design).
  The bridge re-creates a login when the browser next fetches a token; a
  browser whose registration fails should fetch a new token.
- **Caddy runs as root inside its container** with every capability dropped
  except binding ports 80/443.
- Docker's host networking means ufw sees all traffic directly: no Docker
  rule bypasses it.
