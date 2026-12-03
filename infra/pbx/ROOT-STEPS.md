# Voice stack: one-time root steps (for the owner)

The voice stack runs on the suite server as the deploy user `ops`, who has no
sudo. These are the only things that need root. Run them once, in order, in
your own terminal on the server. Each is short and says what it touches.
Nothing here restarts the shop, the suite or the other business's containers.

The repo checkout is `/opt/mrs-samuel` (root-owned, updated by the normal
deploy). The commands below run scripts from it; read any script first if you
like, they are short.

## 1. A private folder for the settings

```sh
sudo install -d -o ops -g ops -m 700 /opt/pbx
sudo install -o ops -g ops -m 600 /dev/null /opt/pbx/.env
```

Then fill `/opt/pbx/.env` (as `ops`: `nano /opt/pbx/.env`) with every name in
`infra/pbx/env.example`. Make the secrets on the server with
`openssl rand -hex 32`. `VOICE_BRIDGE_SECRET` and `TURN_SHARED_SECRET` must
also go, with the same values, into the suite's own settings file. Never paste
a value into a chat or a doc.

## 2. Look at the firewalls

```sh
sudo ufw status verbose
```

Also look in the DigitalOcean console (Networking → Firewalls) for a cloud
firewall attached to this server. Either, both or neither may be in use.

## 3. Open the voice ports

Dry run first, then for real. The script only adds rules tagged `pbx-…` and
only ever removes its own; it never enables, disables or resets ufw and never
touches SSH, 80, 443 or anyone else's rules. If ufw is not active it changes
nothing and prints the list below.

```sh
sudo sh /opt/mrs-samuel/infra/pbx/scripts/apply-firewall.sh --dry-run
sudo sh /opt/mrs-samuel/infra/pbx/scripts/apply-firewall.sh
```

If a **DigitalOcean cloud firewall** is attached, add these inbound rules to it
by hand (the script prints the same list with the real PressOne addresses):

| Type | Protocol | Ports | Sources |
|---|---|---|---|
| Custom | TCP | 5061 | each PressOne signalling address/range only |
| Custom | UDP | 10000-20000 | All IPv4 |
| Custom | UDP | 3478 | All IPv4 |
| Custom | TCP | 3478 | All IPv4 |
| Custom | UDP | 24000-28999 | All IPv4 |

Port 5060 stays closed. 8088, 8089 and 8090 are never opened to the internet.

Re-run the script whenever `PRESSONE_SIGNALLING_CIDRS` changes, and update the
cloud firewall too.

## 4. Fence the TURN relay (recommended)

Stops anyone with a TURN login from using the relay to reach other services on
this server's public address (the relay is allowed there only on Asterisk's
audio ports). Adds one iptables chain, `PBX-TURN-OUT`, that matches only
coturn's user (uid 2002). Set up to reapply at every boot:

```sh
sudo tee /etc/systemd/system/pbx-relay-guard.service >/dev/null <<'EOF'
[Unit]
Description=Voice stack: limit the TURN relay on this server's own address
Wants=network-online.target
After=network-online.target docker.service
ConditionPathExists=/opt/mrs-samuel/infra/pbx/scripts/relay-guard.sh

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh /opt/mrs-samuel/infra/pbx/scripts/relay-guard.sh
ExecStop=/bin/sh /opt/mrs-samuel/infra/pbx/scripts/relay-guard.sh --remove

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now pbx-relay-guard.service
sudo iptables -S PBX-TURN-OUT
```

The last line should show two rules: RETURN for udp 10000:20000 to the public
address, then REJECT for that address.

## 5. Optional: fail2ban for Asterisk

Bans addresses that fail SIP logins repeatedly. Asterisk writes its security
log into a Docker volume, read here from the host. PressOne's addresses are
never banned (a ban would cut the phone line), nor is 127.0.0.1 (every
browser arrives through the tunnel from there).

```sh
sudo apt-get install -y fail2ban
sudo tee /etc/fail2ban/filter.d/asterisk-security.conf >/dev/null <<'EOF'
[Definition]
_events = InvalidAccountID|ChallengeResponseFailed|InvalidPassword|FailedACL|RequestNotAllowed|AuthMethodNotAllowed|RequestBadFormat|UnexpectedAddress
failregex = SECURITY\[[0-9]+\] res_security_log\.c: SecurityEvent="(?:%(_events)s)".*RemoteAddress="IPV[46]/[A-Z]+/<HOST>/[0-9]+"
ignoreregex =
datepattern = ^\[%%Y-%%m-%%d %%H:%%M:%%S\]
EOF
sudo tee /etc/fail2ban/jail.d/pbx-asterisk.local >/dev/null <<'EOF'
[asterisk-security]
enabled = true
filter = asterisk-security
logpath = /var/lib/docker/volumes/pbx_asterisk-logs/_data/security.log
backend = polling
port = 5061
protocol = tcp
maxretry = 6
findtime = 10m
bantime = 1h
# Replace the example ranges with PRESSONE_SIGNALLING_CIDRS (space-separated).
ignoreip = 127.0.0.1/8 ::1 198.51.100.0/28 203.0.113.0/28
# With ufw active use "ufw"; otherwise leave the default (iptables).
# banaction = ufw
EOF
sudo systemctl restart fail2ban
sudo fail2ban-client status asterisk-security
```

The log file appears after the stack's first start; start fail2ban's jail after
that.

## 6. Check the clock is synchronised

```sh
timedatectl show -p NTPSynchronized --value
```

Must say `yes` (the signed requests between the suite and the bridge allow
5 minutes of drift). If not: `sudo timedatectl set-ntp true`.

## Undo (if the voice stack is ever removed or moved)

```sh
sudo sh /opt/mrs-samuel/infra/pbx/scripts/apply-firewall.sh --remove
sudo systemctl disable --now pbx-relay-guard.service
sudo rm /etc/systemd/system/pbx-relay-guard.service
sudo rm -f /etc/fail2ban/jail.d/pbx-asterisk.local /etc/fail2ban/filter.d/asterisk-security.conf
```

Then remove the cloud firewall rules from the table above. `/opt/pbx` can be
deleted once the stack is stopped (`docker compose -p pbx … down`).
