#!/bin/sh
# coturn container start: check settings, render the config into /tmp (a
# tmpfs: the shared secret never touches disk), run turnserver.
# Never prints a secret's value.
set -eu

CONF=/tmp/turnserver.conf

die() { echo "coturn-entrypoint: $*" >&2; exit 1; }

for name in PUBLIC_IP PBX_SIP_HOST TURN_SHARED_SECRET; do
  eval "val=\${$name:-}"
  [ -n "$val" ] || die "$name is not set in /opt/pbx/.env"
done
printf '%s' "$PUBLIC_IP" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$' || die "PUBLIC_IP must be an IPv4 address"
printf '%s' "$PBX_SIP_HOST" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$' || die "PBX_SIP_HOST must be a host name"
# At least 32 characters, no spaces, quotes or # (starts a comment). Use: openssl rand -hex 32
printf '%s' "$TURN_SHARED_SECRET" | grep -Eq '^[A-Za-z0-9._+/=-]{32,}$' \
  || die "TURN_SHARED_SECRET: at least 32 characters from A-Z a-z 0-9 . _ + / = - (try: openssl rand -hex 32)"

( umask 0077; sh /pbx/render-template.sh /pbx/turnserver.conf.tmpl "$CONF" \
    PUBLIC_IP PBX_SIP_HOST TURN_SHARED_SECRET )

unset TURN_SHARED_SECRET ARI_PASSWORD VOICE_BRIDGE_SECRET
echo "coturn-entrypoint: listening on ${PUBLIC_IP}:3478 (udp, tcp)"
exec turnserver -c "$CONF"
