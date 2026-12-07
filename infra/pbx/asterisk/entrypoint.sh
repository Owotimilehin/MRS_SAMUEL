#!/bin/sh
# Asterisk container start: check the settings, make the TLS certificate if
# there is none yet, render /etc/asterisk from the templates, then run
# Asterisk in the foreground. Runs as the asterisk user (uid 2000).
# Never prints a secret's value.
set -eu

TEMPLATES=/opt/asterisk/templates
CONF=/etc/asterisk
TLS_DIR=/var/lib/asterisk/tls        # a named volume: survives rebuilds
CERT=$TLS_DIR/pbx.crt
KEY=$TLS_DIR/pbx.key

die() { echo "asterisk-entrypoint: $*" >&2; exit 1; }
log() { echo "asterisk-entrypoint: $*"; }

# Group-writable files, so the bridge (group 2000) can move and delete
# recordings, fallback voicemails and cached greetings in the shared folders.
umask 0002

# ── Settings ────────────────────────────────────────────────────────────────
for name in PUBLIC_IP PBX_SIP_HOST PRESSONE_TRUNK_FQDN PRESSONE_SIGNALLING_CIDRS \
            ARI_USERNAME ARI_PASSWORD; do
  eval "val=\${$name:-}"
  [ -n "$val" ] || die "$name is not set in /opt/pbx/.env"
done

ipv4_re='^([0-9]{1,3}\.){3}[0-9]{1,3}$'
cidr_re='^([0-9]{1,3}\.){3}[0-9]{1,3}(/[0-9]{1,2})?$'
host_re='^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$'

printf '%s' "$PUBLIC_IP" | grep -Eq "$ipv4_re" || die "PUBLIC_IP must be an IPv4 address"
printf '%s' "$PBX_SIP_HOST" | grep -Eq "$host_re" || die "PBX_SIP_HOST must be a host name"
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

# ICE: offer browsers exactly one host candidate, the public address. The
# server's other addresses (Docker bridges, a private VPC address) are
# excluded. "ip route get" reads the routing table; it sends nothing.
LOCAL_EGRESS_IP=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n1)
[ -n "$LOCAL_EGRESS_IP" ] || die "could not work out the local egress address (no default route?)"
RTP_ICE_LINES="; Rendered at start. Local egress address: ${LOCAL_EGRESS_IP}${nl}"
RTP_ICE_LINES="${RTP_ICE_LINES}ice_deny = 0.0.0.0/0${nl}ice_permit = ${LOCAL_EGRESS_IP}/32${nl}"
if [ "$LOCAL_EGRESS_IP" != "$PUBLIC_IP" ]; then
  # Only when the server sits behind 1:1 NAT (not the case on the suite server).
  RTP_ICE_LINES="${RTP_ICE_LINES}ice_host_candidate = ${LOCAL_EGRESS_IP} => ${PUBLIC_IP}${nl}"
  log "ICE: advertising ${PUBLIC_IP} for local ${LOCAL_EGRESS_IP}"
fi
export PRESSONE_IDENTIFY_MATCHES PRESSONE_ACL_PERMITS RTP_ICE_LINES

# ── TLS certificate for SIP on 5061 ─────────────────────────────────────────
# Self-signed, made once and kept in the asterisk-tls volume, so PressOne
# sees the same certificate across restarts and rebuilds. To use a real
# certificate later, put pbx.crt (full chain) and pbx.key in that volume;
# this step then leaves them alone. Delete both files to make a new one.
if [ ! -s "$CERT" ] || [ ! -s "$KEY" ]; then
  log "no TLS certificate yet: making a self-signed one for ${PBX_SIP_HOST} / ${PUBLIC_IP} (10 years)"
  ( umask 0077
    openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
      -subj "/CN=${PBX_SIP_HOST}" \
      -addext "subjectAltName=DNS:${PBX_SIP_HOST},IP:${PUBLIC_IP}" \
      -addext "keyUsage=critical,digitalSignature,keyEncipherment" \
      -addext "extendedKeyUsage=serverAuth,clientAuth" \
      -keyout "$KEY.new" -out "$CERT.new" 2>/dev/null
    mv "$KEY.new" "$KEY"
    mv "$CERT.new" "$CERT" )
fi
chmod 0600 "$KEY"
chmod 0644 "$CERT"
openssl x509 -in "$CERT" -noout -checkend 0 >/dev/null 2>&1 \
  || die "the TLS certificate in $TLS_DIR has expired: delete pbx.crt and pbx.key in the asterisk-tls volume to make a new one"
if ! openssl x509 -in "$CERT" -noout -ext subjectAltName 2>/dev/null | grep -Fq "IP Address:${PUBLIC_IP}"; then
  log "WARNING: the TLS certificate does not name ${PUBLIC_IP}; if PUBLIC_IP changed, delete pbx.crt and pbx.key in the asterisk-tls volume and restart"
fi
log "TLS certificate valid until $(openssl x509 -in "$CERT" -noout -enddate | cut -d= -f2)"

# ── Render ──────────────────────────────────────────────────────────────────
RENDER_VARS="PUBLIC_IP PRESSONE_TRUNK_FQDN PRESSONE_IDENTIFY_MATCHES PRESSONE_ACL_PERMITS ARI_USERNAME ARI_PASSWORD RTP_ICE_LINES"
for tmpl in "$TEMPLATES"/*.conf; do
  name=$(basename "$tmpl")
  # Owner-only for every file: ari.conf holds the ARI password.
  ( umask 0077; render-template "$tmpl" "$CONF/$name" $RENDER_VARS )
done
log "rendered $(ls "$CONF"/*.conf | wc -l) config files"

# ── Run ─────────────────────────────────────────────────────────────────────
# Secrets were only needed for rendering; do not leave them in Asterisk's
# environment (the dialplan's ENV() function could read them).
unset ARI_PASSWORD VOICE_BRIDGE_SECRET TURN_SHARED_SECRET

# -f: foreground (the container's main process). -n: no colour codes.
# Already the asterisk user, so no -U/-G.
exec /usr/sbin/asterisk -f -n
