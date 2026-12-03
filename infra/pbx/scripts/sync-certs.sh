#!/bin/sh
# Copies Caddy's Let's Encrypt certificates out to /opt/pbx/certs for Asterisk
# (PBX_DOMAIN -> pbx.crt/pbx.key) and coturn (TURN_DOMAIN -> turn.crt/turn.key),
# and makes them pick up a renewed certificate. Does nothing when nothing
# changed, so it is safe to run often.
#
# Run by the pbx-certs.timer systemd timer (installed by cloud-init) shortly
# after boot and then every 30 minutes, or by hand:  sudo scripts/sync-certs.sh
#
# Permissions: Caddy keeps keys readable by root only. Copies are
# root:2000 mode 0640 in a root:2000 mode 0750 folder: readable by Asterisk
# (uid 2000) and coturn (group 2000 added), not by anyone else.
set -eu
. "$(dirname "$0")/lib.sh"
need_root

CADDY_CERTS=/opt/pbx/caddy-data/caddy/certificates
DEST=/opt/pbx/certs
PBX_GID=2000

# Messages go to stderr (the journal shows both); stdout of copy_pair carries
# only the "changed" marker.
log() { echo "sync-certs: $*" >&2; }

pbx_domain=$(envval PBX_DOMAIN)
turn_domain=$(envval TURN_DOMAIN)
[ -n "$pbx_domain" ] || { log "PBX_DOMAIN is not set in $PBX_ENV_FILE"; exit 1; }
[ -n "$turn_domain" ] || { log "TURN_DOMAIN is not set in $PBX_ENV_FILE"; exit 1; }

install -d -o root -g "$PBX_GID" -m 0750 "$DEST"

# copy_pair DOMAIN NAME: prints "changed" if the copy was updated.
copy_pair() {
  domain=$1; name=$2
  [ -d "$CADDY_CERTS" ] || { log "no certificates from Caddy yet ($CADDY_CERTS missing)"; return 0; }
  # Newest matching certificate from any ACME directory.
  crt=$(find "$CADDY_CERTS" -type f -name "$domain.crt" -exec ls -t {} + 2>/dev/null | head -n1)
  if [ -z "$crt" ]; then
    log "Caddy has no certificate for $domain yet (is DNS pointing here and are 80/443 open?)"
    return 0
  fi
  key="${crt%.crt}.key"
  [ -f "$key" ] || { log "certificate for $domain has no key file next to it"; return 0; }
  # Refuse a certificate that has already expired.
  if ! openssl x509 -in "$crt" -noout -checkend 0 >/dev/null 2>&1; then
    log "Caddy's certificate for $domain has expired; not copying"
    return 0
  fi
  if cmp -s "$crt" "$DEST/$name.crt" && cmp -s "$key" "$DEST/$name.key"; then
    return 0
  fi
  install -o root -g "$PBX_GID" -m 0640 "$key" "$DEST/$name.key.new"
  install -o root -g "$PBX_GID" -m 0640 "$crt" "$DEST/$name.crt.new"
  mv -f "$DEST/$name.key.new" "$DEST/$name.key"
  mv -f "$DEST/$name.crt.new" "$DEST/$name.crt"
  log "updated $name ($domain), valid until $(openssl x509 -in "$DEST/$name.crt" -noout -enddate | cut -d= -f2)"
  echo changed
}

pbx_changed=$(copy_pair "$pbx_domain" pbx | grep -c '^changed$' || true)
turn_changed=$(copy_pair "$turn_domain" turn | grep -c '^changed$' || true)

running() { [ -n "$(compose ps -q --status running "$1" 2>/dev/null)" ]; }

if [ "$pbx_changed" -gt 0 ] && running asterisk; then
  # If Asterisk is still waiting for its first certificate, its entrypoint
  # notices the file on its own and this reload simply fails harmlessly.
  if compose exec -T asterisk asterisk -rx "module reload res_pjsip.so" >/dev/null 2>&1; then
    sleep 3
    want=$(openssl x509 -in "$DEST/pbx.crt" -noout -fingerprint -sha256)
    got=$(openssl s_client -connect 127.0.0.1:5061 -servername "$pbx_domain" </dev/null 2>/dev/null \
          | openssl x509 -noout -fingerprint -sha256 2>/dev/null || true)
    if [ "$want" = "$got" ]; then
      log "Asterisk is serving the new certificate"
    else
      # The TLS transport did not reload in place. Restart Asterisk, but only
      # once no call is in progress.
      log "Asterisk still serves the old certificate; asking for a restart when no calls are up"
      compose exec -T asterisk asterisk -rx "core restart when convenient" >/dev/null 2>&1 || true
    fi
  fi
fi

if [ "$turn_changed" -gt 0 ] && running coturn; then
  # coturn reloads its TLS certificate on SIGUSR2. If this coturn build does
  # not handle the signal, it exits instead and Docker restarts it with the
  # new certificate (TURN drops for a few seconds; calls already connected
  # directly are not affected).
  compose kill -s SIGUSR2 coturn >/dev/null 2>&1 || true
  log "asked coturn to reload its certificate"
fi
