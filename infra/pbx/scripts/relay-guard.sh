#!/bin/sh
# Stops the TURN relay from being used to reach THIS server's own services.
# Run by the owner as root (ROOT-STEPS.md, step 4), and at every boot by the
# small systemd unit described there.
#
#   sudo sh scripts/relay-guard.sh           # add or refresh
#   sudo sh scripts/relay-guard.sh --remove  # take it out again
#
# Why: coturn refuses to relay to private and loopback addresses, but it must
# be allowed to relay to the server's public address (that is where Asterisk
# receives a relayed browser's audio), and coturn cannot filter by port. On a
# shared server, anything listening on the public address (the other
# business's services, anything only a cloud firewall protects) would then be
# reachable through the relay. This rule lets traffic from coturn's user
# (uid 2002, set in docker-compose.yml) reach the public address only on
# Asterisk's audio ports, and rejects everything else to that address.
#
# Touches only its own chain (PBX-TURN-OUT) and one jump to it in OUTPUT.
set -eu
. "$(dirname "$0")/lib.sh"
need_root

CHAIN=PBX-TURN-OUT
COTURN_UID=2002
public_ip=$(envval PUBLIC_IP)
printf '%s' "$public_ip" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$' || {
  echo "PUBLIC_IP in $PBX_ENV_FILE is not an IPv4 address" >&2; exit 1; }

jump="OUTPUT -m owner --uid-owner $COTURN_UID -j $CHAIN"

if [ "${1:-}" = "--remove" ]; then
  # shellcheck disable=SC2086
  while iptables -C $jump 2>/dev/null; do iptables -D $jump; done
  iptables -F "$CHAIN" 2>/dev/null || true
  iptables -X "$CHAIN" 2>/dev/null || true
  echo "relay guard removed"
  exit 0
fi

iptables -N "$CHAIN" 2>/dev/null || iptables -F "$CHAIN"
iptables -A "$CHAIN" -d "$public_ip" -p udp --dport "$PBX_RTP_RANGE" -j RETURN
iptables -A "$CHAIN" -d "$public_ip" -j REJECT
# shellcheck disable=SC2086
iptables -C $jump 2>/dev/null || iptables -I $jump
echo "relay guard active: coturn (uid $COTURN_UID) may reach $public_ip only on udp $PBX_RTP_RANGE"
iptables -S "$CHAIN"
