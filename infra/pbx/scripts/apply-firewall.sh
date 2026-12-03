#!/bin/sh
# Host firewall (ufw) for the voice server. Spec 16, section 3.3. Idempotent:
# run it after every change to PRESSONE_SIGNALLING_CIDRS or SSH_ALLOW_CIDRS
# in /opt/pbx/.env. It adds what is missing and removes this script's own
# rules that are no longer wanted. Other ufw rules are left alone.
#
#   sudo scripts/apply-firewall.sh            # apply
#   sudo scripts/apply-firewall.sh --dry-run  # print what it would do
#
# | Port          | Proto   | Open to                              |
# |---------------|---------|--------------------------------------|
# | 5061          | tcp     | each PRESSONE_SIGNALLING_CIDRS entry |
# | 10000-20000   | udp     | anyone (call audio, Asterisk RTP)    |
# | 3478, 5349    | tcp+udp | anyone (TURN)                        |
# | 40000-44999   | udp     | anyone (TURN relay ports)            |
# | 80, 443       | tcp     | anyone (Let's Encrypt, WSS, bridge)  |
# | 22            | tcp     | each SSH_ALLOW_CIDRS entry           |
# 5060 stays closed. Everything else inbound is denied.
#
# With Docker's host networking nothing bypasses ufw (no published ports).
# Mirror these rules in the DigitalOcean Cloud Firewall too (README).
set -eu
. "$(dirname "$0")/lib.sh"
need_root

DRY=0
[ "${1:-}" = "--dry-run" ] && DRY=1

run() {
  if [ "$DRY" -eq 1 ]; then echo "would run: ufw $*"; else ufw "$@" >/dev/null; fi
}

cidr_ok() {
  printf '%s' "$1" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}(/[0-9]{1,2})?$|^[0-9A-Fa-f:]+(/[0-9]{1,3})?$'
}

sig_cidrs=$(list_items "$(envval PRESSONE_SIGNALLING_CIDRS)")
ssh_cidrs=$(list_items "$(envval SSH_ALLOW_CIDRS)")

[ -n "$sig_cidrs" ] || { echo "PRESSONE_SIGNALLING_CIDRS is empty in $PBX_ENV_FILE; refusing (5061 would stay closed or stale)." >&2; exit 1; }
for c in $sig_cidrs $ssh_cidrs; do
  cidr_ok "$c" || { echo "Not an address or CIDR: '$c'" >&2; exit 1; }
done

# Do not lock out the person running this: if SSH is being restricted, the
# address this SSH session comes from must be inside SSH_ALLOW_CIDRS.
if [ -n "$ssh_cidrs" ] && [ -n "${SSH_CONNECTION:-}" ]; then
  me=${SSH_CONNECTION%% *}
  if ! python3 - "$me" $ssh_cidrs <<'PY'
import ipaddress, sys
me = ipaddress.ip_address(sys.argv[1])
sys.exit(0 if any(me in ipaddress.ip_network(c, strict=False) for c in sys.argv[2:]) else 1)
PY
  then
    echo "Your SSH session comes from $me, which is not in SSH_ALLOW_CIDRS. Add it first, or you would lock yourself out." >&2
    exit 1
  fi
fi

# ── Defaults ────────────────────────────────────────────────────────────────
run default deny incoming
run default allow outgoing
# (Routed/forwarded traffic is left to Docker, which needs it for image builds.)

# ── Open to anyone ──────────────────────────────────────────────────────────
run allow proto tcp to any port 80 comment 'pbx-http'
run allow proto tcp to any port 443 comment 'pbx-https'
run allow proto udp to any port 10000:20000 comment 'pbx-rtp'
run allow proto udp to any port 3478 comment 'pbx-turn'
run allow proto tcp to any port 3478 comment 'pbx-turn'
run allow proto udp to any port 5349 comment 'pbx-turns'
run allow proto tcp to any port 5349 comment 'pbx-turns'
run allow proto udp to any port 40000:44999 comment 'pbx-turn-relay'

# ── PressOne signalling only ────────────────────────────────────────────────
for c in $sig_cidrs; do
  run allow proto tcp from "$c" to any port 5061 comment 'pbx-pressone-sip'
done

# ── SSH ─────────────────────────────────────────────────────────────────────
if [ -n "$ssh_cidrs" ]; then
  for c in $ssh_cidrs; do
    run allow proto tcp from "$c" to any port 22 comment 'pbx-ssh'
  done
  # The open rule cloud-init added for first login.
  if ufw status | grep -Eq '^22/tcp +(ALLOW|LIMIT) +Anywhere'; then
    run delete limit 22/tcp || true
    run delete allow 22/tcp || true
  fi
else
  echo "SSH_ALLOW_CIDRS is empty: SSH stays open to anyone (rate-limited, keys only). Set it to the team's addresses." >&2
  run limit 22/tcp comment 'pbx-ssh-open'
fi

# ── Remove this script's rules that are no longer wanted ───────────────────
# Rules are matched by their comment; the source column is compared with the
# wanted list. Deleted from the highest number down so numbers stay valid.
stale=$(ufw status numbered | awk -v sig="$(echo $sig_cidrs)" -v ssh="$(echo $ssh_cidrs)" '
  function wanted(list, src,   n, a, i) {
    n = split(list, a, " ")
    for (i = 1; i <= n; i++) {
      if (a[i] == src) return 1
      if (a[i] !~ /\// && a[i] "/32" == src) return 1
      if (src !~ /\// && src "/32" == a[i]) return 1
    }
    return 0
  }
  /# pbx-pressone-sip|# pbx-ssh *$|# pbx-ssh-open/ {
    num = $0; sub(/^\[ */, "", num); sub(/\].*/, "", num)
    line = $0; sub(/^\[[ 0-9]*\] */, "", line); sub(/ *#.*/, "", line)
    n = split(line, f, / +/); src = f[n]
    if (src == "Anywhere" || src == "Anywhere (v6)") src = "any"
    if ($0 ~ /# pbx-pressone-sip/ && !wanted(sig, src)) print num
    if ($0 ~ /# pbx-ssh *$/ && !wanted(ssh, src)) print num
    if ($0 ~ /# pbx-ssh-open/ && ssh != "") print num
  }' | sort -rn)
for n in $stale; do
  if [ "$DRY" -eq 1 ]; then echo "would delete rule $n: $(ufw status numbered | grep "^\[ *$n\]")"; else ufw --force delete "$n" >/dev/null; fi
done

run --force enable
[ "$DRY" -eq 1 ] || { ufw status verbose; echo "Firewall applied."; }
