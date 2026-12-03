#!/bin/sh
# coturn container start: check settings, render the config into /tmp (a
# tmpfs: the shared secret never touches disk), wait for the TLS
# certificate, run turnserver. Never prints a secret's value.
set -eu

CERT=/etc/coturn/certs/turn.crt
KEY=/etc/coturn/certs/turn.key
CONF=/tmp/turnserver.conf

die() { echo "coturn-entrypoint: $*" >&2; exit 1; }
log() { echo "coturn-entrypoint: $*"; }

for name in PUBLIC_IP TURN_DOMAIN TURN_SHARED_SECRET; do
  eval "val=\${$name:-}"
  [ -n "$val" ] || die "$name is not set in /opt/pbx/.env"
done
printf '%s' "$PUBLIC_IP" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$' || die "PUBLIC_IP must be an IPv4 address"
printf '%s' "$TURN_DOMAIN" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$' || die "TURN_DOMAIN must be a host name"
# At least 32 characters, no spaces, quotes or # (starts a comment). Use: openssl rand -hex 32
printf '%s' "$TURN_SHARED_SECRET" | grep -Eq '^[A-Za-z0-9._+/=-]{32,}$' \
  || die "TURN_SHARED_SECRET: at least 32 characters from A-Z a-z 0-9 . _ + / = - (try: openssl rand -hex 32)"

# LOCAL_EGRESS_IP comes from /opt/pbx/host.env, written at boot by the
# pbx-reserved-ip-egress service (cloud-init). It is the anchor address whose
# traffic the outside world sees as PUBLIC_IP. Without it, coturn advertises
# PUBLIC_IP as-is (right when the Droplet owns PUBLIC_IP directly).
nl='
'
if [ -n "${LOCAL_EGRESS_IP:-}" ] && [ "$LOCAL_EGRESS_IP" != "$PUBLIC_IP" ]; then
  printf '%s' "$LOCAL_EGRESS_IP" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$' || die "LOCAL_EGRESS_IP must be an IPv4 address"
  # Listens on every address (so the local health check reaches it); relays
  # only from the egress address.
  TURN_ADDRESS_LINES="relay-ip=${LOCAL_EGRESS_IP}${nl}external-ip=${PUBLIC_IP}/${LOCAL_EGRESS_IP}"
  log "relaying from ${LOCAL_EGRESS_IP}, advertised as ${PUBLIC_IP}"
else
  TURN_ADDRESS_LINES="external-ip=${PUBLIC_IP}"
  log "advertising ${PUBLIC_IP}"
fi
export TURN_ADDRESS_LINES

( umask 0077; sh /pbx/render-template.sh /pbx/turnserver.conf.tmpl "$CONF" \
    TURN_DOMAIN TURN_SHARED_SECRET TURN_ADDRESS_LINES )

waited=0
until [ -r "$CERT" ] && [ -r "$KEY" ]; do
  if [ $((waited % 60)) -eq 0 ]; then
    log "waiting for the TLS certificate for ${TURN_DOMAIN} in /opt/pbx/certs (scripts/sync-certs.sh copies it from Caddy)"
  fi
  sleep 5
  waited=$((waited + 5))
done

unset TURN_SHARED_SECRET ARI_PASSWORD VOICE_BRIDGE_SECRET
exec turnserver -c "$CONF"
