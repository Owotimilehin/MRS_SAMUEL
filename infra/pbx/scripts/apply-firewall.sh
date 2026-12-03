#!/bin/sh
# Host firewall openings for the voice stack, safe on a SHARED server.
# Spec 16, section 3.3. Run by the owner as root (ROOT-STEPS.md, step 3).
#
#   sudo sh scripts/apply-firewall.sh            # add/update our rules
#   sudo sh scripts/apply-firewall.sh --dry-run  # show what it would do
#   sudo sh scripts/apply-firewall.sh --remove   # delete every rule of ours
#
# What it will and will not do:
#   - Only ADDS rules, and deletes only rules carrying one of OUR comments
#     ("pbx-..."). Every other rule (ssh, the other business, the suite) is
#     never read for deletion, changed or removed.
#   - Never resets ufw, never changes its defaults, never enables or
#     disables it.
#   - If ufw is not installed or not active, it changes nothing and prints
#     the openings a cloud firewall would need instead.
#   - Re-run it after PRESSONE_SIGNALLING_CIDRS changes in /opt/pbx/.env.
#
# Openings (all inbound):
#   5061/tcp          from each PRESSONE_SIGNALLING_CIDRS entry only   pbx-pressone-sip
#   10000-20000/udp   anyone (call audio: PressOne and browsers)        pbx-rtp
#   3478/udp+tcp      anyone (TURN)                                     pbx-turn
#   24000-28999/udp   anyone (TURN relay ports)                         pbx-turn-relay
#   8090/tcp          Docker networks -> docker0 only (the suite API    pbx-bridge-docker
#                     container calling the bridge); never public
# Not ours, never touched: 22, 80, 443 and everything else. 5060 stays closed.
set -eu
. "$(dirname "$0")/lib.sh"

MODE=apply
case "${1:-}" in
  --dry-run) MODE=dry ;;
  --remove) MODE=remove ;;
  "") ;;
  *) echo "usage: $0 [--dry-run|--remove]" >&2; exit 64 ;;
esac

cidr_ok() {
  printf '%s' "$1" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}(/[0-9]{1,2})?$'
}

sig_cidrs=$(list_items "$(envval PRESSONE_SIGNALLING_CIDRS)")
[ "$MODE" = remove ] || [ -n "$sig_cidrs" ] || {
  echo "PRESSONE_SIGNALLING_CIDRS is empty in $PBX_ENV_FILE; nothing applied." >&2; exit 1; }
for c in $sig_cidrs; do
  cidr_ok "$c" || { echo "Not an IPv4 address or CIDR: '$c'" >&2; exit 1; }
done

# docker0's address (what host.docker.internal resolves to) and the Docker
# networks allowed to reach the bridge on it.
docker0_ip=$(ip -4 -o addr show docker0 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -n1)
docker0_ip=${docker0_ip:-172.17.0.1}
docker_nets="172.16.0.0/12"

print_cloud_rules() {
  echo "Inbound openings a cloud firewall (e.g. DigitalOcean) needs for the voice stack:"
  for c in $sig_cidrs; do echo "  TCP 5061         from $c"; done
  echo "  UDP 10000-20000  from anywhere"
  echo "  UDP 3478         from anywhere"
  echo "  TCP 3478         from anywhere"
  echo "  UDP 24000-28999  from anywhere"
  echo "(8090 is internal: no cloud firewall rule.)"
}

if ! command -v ufw >/dev/null 2>&1; then
  echo "ufw is not installed on this server: nothing changed."
  print_cloud_rules
  exit 0
fi
need_root   # "ufw status" itself needs root
if ! ufw status 2>/dev/null | grep -q '^Status: active'; then
  echo "ufw is installed but not active: nothing changed (this script never enables it)."
  print_cloud_rules
  exit 0
fi

run() {
  if [ "$MODE" = dry ]; then echo "would run: ufw $*"; else ufw "$@" >/dev/null; fi
}

# ── Remove our stale rules (or all of ours with --remove) ──────────────────
# Only lines whose comment is one of ours are considered. Deleted from the
# highest number down so the numbers stay valid.
stale=$(ufw status numbered | awk -v mode="$MODE" -v sig="$(echo $sig_cidrs)" -v nets="$docker_nets" -v d0="$docker0_ip" '
  function inlist(list, src,   n, a, i) {
    n = split(list, a, " ")
    for (i = 1; i <= n; i++) {
      if (a[i] == src) return 1
      if (a[i] !~ /\// && a[i] "/32" == src) return 1
      if (src !~ /\// && src "/32" == a[i]) return 1
    }
    return 0
  }
  /# pbx-(pressone-sip|rtp|turn|turn-relay|bridge-docker) *$/ {
    num = $0; sub(/^\[ */, "", num); sub(/\].*/, "", num)
    line = $0; sub(/^\[[ 0-9]*\] */, "", line); sub(/ *#.*/, "", line)
    n = split(line, f, / +/); src = f[n]
    if (mode == "remove") { print num; next }
    if ($0 ~ /# pbx-pressone-sip/ && !inlist(sig, src)) print num
    if ($0 ~ /# pbx-bridge-docker/ && (src != nets || line !~ ("^" d0 " "))) print num
  }' | sort -rn)
for n in $stale; do
  if [ "$MODE" = dry ]; then
    echo "would delete: $(ufw status numbered | grep "^\[ *$n\]")"
  else
    ufw --force delete "$n" >/dev/null
  fi
done
if [ "$MODE" = remove ]; then
  echo "Removed every pbx-* rule."
  exit 0
fi

# ── Add (ufw skips a rule that already exists) ─────────────────────────────
for c in $sig_cidrs; do
  run allow proto tcp from "$c" to any port "$PBX_SIP_TLS_PORT" comment 'pbx-pressone-sip'
done
run allow proto udp to any port "$PBX_RTP_RANGE" comment 'pbx-rtp'
run allow proto udp to any port "$PBX_TURN_PORT" comment 'pbx-turn'
run allow proto tcp to any port "$PBX_TURN_PORT" comment 'pbx-turn'
run allow proto udp to any port "$PBX_TURN_RELAY_RANGE" comment 'pbx-turn-relay'
run allow proto tcp from "$docker_nets" to "$docker0_ip" port "$PBX_BRIDGE_PORT" comment 'pbx-bridge-docker'

if [ "$MODE" = dry ]; then
  echo "(dry run: nothing changed)"
else
  echo "Voice stack rules now in ufw:"
  ufw status | grep -E '# pbx-' || true
  echo
  echo "If the server also has a cloud firewall, it needs the same openings:"
  print_cloud_rules
fi
