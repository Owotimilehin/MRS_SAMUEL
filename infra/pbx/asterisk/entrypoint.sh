#!/bin/sh
# Asterisk container start: check the settings, render /etc/asterisk from the
# templates, wait for the TLS certificate, then run Asterisk in the foreground.
# Runs as the asterisk user (uid 2000). Never prints a secret's value.
set -eu

TEMPLATES=/opt/asterisk/templates
CONF=/etc/asterisk
CERT=/etc/asterisk/certs/pbx.crt
KEY=/etc/asterisk/certs/pbx.key

die() { echo "asterisk-entrypoint: $*" >&2; exit 1; }
log() { echo "asterisk-entrypoint: $*"; }

# Group-writable files, so the bridge (group 2000) can move and delete
# recordings and fallback voicemails in the shared spool.
umask 0002

# ── Settings ────────────────────────────────────────────────────────────────
for name in PUBLIC_IP PBX_DOMAIN PRESSONE_TRUNK_FQDN PRESSONE_SIGNALLING_CIDRS \
            ARI_USERNAME ARI_PASSWORD; do
  eval "val=\${$name:-}"
  [ -n "$val" ] || die "$name is not set in /opt/pbx/.env"
done

ipv4_re='^([0-9]{1,3}\.){3}[0-9]{1,3}$'
cidr_re='^([0-9]{1,3}\.){3}[0-9]{1,3}(/[0-9]{1,2})?$'
host_re='^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$'

printf '%s' "$PUBLIC_IP" | grep -Eq "$ipv4_re" || die "PUBLIC_IP must be an IPv4 address"
printf '%s' "$PBX_DOMAIN" | grep -Eq "$host_re" || die "PBX_DOMAIN must be a host name"
printf '%s' "$PRESSONE_TRUNK_FQDN" | grep -Eq "$host_re" || die "PRESSONE_TRUNK_FQDN must be a host name"
printf '%s' "$ARI_USERNAME" | grep -Eq '^[A-Za-z0-9_]{3,32}$' || die "ARI_USERNAME: 3 to 32 letters, digits or _"
[ "$ARI_USERNAME" != "general" ] || die "ARI_USERNAME cannot be 'general'"
# No ; (starts a comment in Asterisk config), no spaces, no quotes. Use: openssl rand -hex 32
printf '%s' "$ARI_PASSWORD" | grep -Eq '^[A-Za-z0-9._+/=-]{24,}$' \
  || die "ARI_PASSWORD: at least 24 characters from A-Z a-z 0-9 . _ + / = - (try: openssl rand -hex 32)"

# PRESSONE_SIGNALLING_CIDRS: comma- or space-separated, e.g. "203.0.113.10/32,198.51.100.0/24"
PRESSONE_IDENTIFY_MATCHES=""
PRESSONE_ACL_PERMITS=""
nl='
'
for cidr in $(printf '%s' "$PRESSONE_SIGNALLING_CIDRS" | tr ',' ' '); do
  printf '%s' "$cidr" | grep -Eq "$cidr_re" || die "PRESSONE_SIGNALLING_CIDRS: '$cidr' is not an IPv4 address or CIDR"
  case "$cidr" in */*) ;; *) cidr="$cidr/32" ;; esac
  PRESSONE_IDENTIFY_MATCHES="${PRESSONE_IDENTIFY_MATCHES}match = ${cidr}${nl}"
  PRESSONE_ACL_PERMITS="${PRESSONE_ACL_PERMITS}permit = ${cidr}${nl}"
done
[ -n "$PRESSONE_IDENTIFY_MATCHES" ] || die "PRESSONE_SIGNALLING_CIDRS has no entries"

# The local address our outgoing traffic uses. On a Droplet whose default
# route goes through the Reserved IP's anchor gateway (cloud-init sets this
# up), it is the anchor address, which the outside world sees as PUBLIC_IP.
# The boot service writes it to /opt/pbx/host.env; otherwise read it from the
# routing table ("ip route get" sends nothing).
if [ -z "${LOCAL_EGRESS_IP:-}" ]; then
  LOCAL_EGRESS_IP=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n1)
fi
[ -n "$LOCAL_EGRESS_IP" ] || die "could not work out the local egress address (no default route?)"
printf '%s' "$LOCAL_EGRESS_IP" | grep -Eq "$ipv4_re" || die "LOCAL_EGRESS_IP must be an IPv4 address"
RTP_ICE_LINES="; Rendered at start. Local egress address: ${LOCAL_EGRESS_IP}${nl}"
RTP_ICE_LINES="${RTP_ICE_LINES}ice_deny = 0.0.0.0/0${nl}ice_permit = ${LOCAL_EGRESS_IP}/32${nl}"
if [ "$LOCAL_EGRESS_IP" != "$PUBLIC_IP" ]; then
  RTP_ICE_LINES="${RTP_ICE_LINES}ice_host_candidate = ${LOCAL_EGRESS_IP} => ${PUBLIC_IP}${nl}"
  log "ICE: advertising ${PUBLIC_IP} for local ${LOCAL_EGRESS_IP}"
fi
export PRESSONE_IDENTIFY_MATCHES PRESSONE_ACL_PERMITS RTP_ICE_LINES

# ── Render ──────────────────────────────────────────────────────────────────
RENDER_VARS="PUBLIC_IP PRESSONE_TRUNK_FQDN PRESSONE_IDENTIFY_MATCHES PRESSONE_ACL_PERMITS ARI_USERNAME ARI_PASSWORD RTP_ICE_LINES"
for tmpl in "$TEMPLATES"/*.conf; do
  name=$(basename "$tmpl")
  # Owner-only for every file: ari.conf holds the ARI password.
  ( umask 0077; render-template "$tmpl" "$CONF/$name" $RENDER_VARS )
done
log "rendered $(ls "$CONF"/*.conf | wc -l) config files"

# ── Certificate ─────────────────────────────────────────────────────────────
# On first boot Caddy has not obtained the certificate yet, and
# scripts/sync-certs.sh (a host timer) copies it here once it has. Wait for it
# rather than start without the trunk's TLS transport.
waited=0
until [ -r "$CERT" ] && [ -r "$KEY" ]; do
  if [ $((waited % 60)) -eq 0 ]; then
    if [ -e "$CERT" ] || [ -e "$KEY" ]; then
      log "certificate files exist but are not readable by uid $(id -u): check /opt/pbx/certs is group 2000 and files are 0640"
    else
      log "waiting for the TLS certificate in /opt/pbx/certs (Caddy obtains it; scripts/sync-certs.sh copies it)"
    fi
  fi
  sleep 5
  waited=$((waited + 5))
done
log "certificate present"

# ── Run ─────────────────────────────────────────────────────────────────────
# Secrets were only needed for rendering; do not leave them in Asterisk's
# environment (it would expose them to the dialplan's ${ENV()} function).
unset ARI_PASSWORD VOICE_BRIDGE_SECRET TURN_SHARED_SECRET

# -f: foreground (the container's main process). -n: no colour codes.
# Already the asterisk user, so no -U/-G.
exec /usr/sbin/asterisk -f -n
