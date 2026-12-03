#!/bin/sh
# Read-only check BEFORE the first start on the shared server: is everything
# this stack needs free and in place? Changes nothing. Runs as the deploy
# user (no root needed).
#   sh scripts/preflight.sh
set -u
. "$(dirname "$0")/lib.sh"

fails=0
ok()   { echo "OK    $*"; }
warn() { echo "WARN  $*"; }
fail() { echo "FAIL  $*"; fails=$((fails + 1)); }

# Settings file
if [ -f "$PBX_ENV_FILE" ]; then
  mode=$(stat -c '%a' "$PBX_ENV_FILE" 2>/dev/null)
  [ "$mode" = "600" ] && ok "$PBX_ENV_FILE exists, mode 600" || warn "$PBX_ENV_FILE is mode $mode (want 600)"
  dmode=$(stat -c '%a %U' "$(dirname "$PBX_ENV_FILE")" 2>/dev/null)
  echo "      /opt/pbx is: $dmode (want 700 <deploy user>)"
else
  fail "$PBX_ENV_FILE missing (ROOT-STEPS.md step 1, then fill it from env.example)"
fi

# Docker
docker compose version >/dev/null 2>&1 && ok "docker compose: $(docker compose version --short 2>/dev/null)" || fail "docker compose not usable by $(id -un)"
d0=$(ip -4 -o addr show docker0 2>/dev/null | awk '{print $4}' | cut -d/ -f1)
[ "$d0" = "172.17.0.1" ] && ok "docker0 is 172.17.0.1 (matches BRIDGE_HTTP_HOST)" \
  || warn "docker0 is '${d0:-missing}': set BRIDGE_HTTP_HOST in docker-compose.yml to 127.0.0.1,<that address>"
if [ -n "$(compose ps -q 2>/dev/null)" ]; then
  warn "project '$PBX_PROJECT' already has containers (fine if this is not the first start)"
fi

# Ports: nothing else may hold them. Our own containers are fine if running.
ours=$( [ -n "$(compose ps -q 2>/dev/null)" ] && echo yes || echo no )
listening=$(ss -Hlntu 2>/dev/null)
port_free() { # proto port label
  if printf '%s\n' "$listening" | awk -v p="$1" -v port="$2" '$1 == p && $5 ~ (":" port "$")' | grep -q .; then
    [ "$ours" = yes ] && warn "$3 ($1/$2) in use (by this stack?)" || fail "$3 ($1/$2) is already in use by something else"
  else
    ok "$3 ($1/$2) free"
  fi
}
port_free tcp 5061 "SIP TLS"
port_free tcp 8088 "Asterisk HTTP"
port_free tcp 8089 "wsproxy"
port_free tcp 8090 "bridge"
port_free udp 3478 "TURN"
port_free tcp 3478 "TURN"
port_free udp 5060 "SIP UDP (Asterisk does not open it; checking nobody else expects it)"
busy=$(printf '%s\n' "$listening" | awk '$1 == "udp" { n = split($5, a, ":"); p = a[n] + 0; if ((p >= 10000 && p <= 20000) || (p >= 24000 && p <= 28999)) print $5 }')
[ -z "$busy" ] && ok "UDP 10000-20000 and 24000-28999 free" || fail "UDP ports in our ranges already in use: $(echo $busy)"

# The suite API the bridge talks to
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:3001/v1/health || true)
[ "$code" = "200" ] && ok "suite API answers on 127.0.0.1:3001" || fail "suite API on 127.0.0.1:3001 returned HTTP $code"

# Room to run
avail=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)
[ "${avail:-0}" -ge 900 ] && ok "memory available: ${avail} MB (the stack is capped at about 640 MB)" \
  || warn "only ${avail} MB of memory available; the stack may use up to about 640 MB"
disk=$(df -Pm /var/lib/docker 2>/dev/null | awk 'NR==2 {print $4}')
[ "${disk:-0}" -ge 4000 ] && ok "disk free for Docker: ${disk} MB" || warn "disk free for Docker: ${disk:-?} MB (the Asterisk build needs about 3 GB)"
timedatectl show -p NTPSynchronized --value 2>/dev/null | grep -q yes && ok "clock synchronised" || fail "clock not synchronised (signed requests need it)"

echo
[ "$fails" -eq 0 ] && echo "Pre-flight passed." || { echo "$fails problem(s)."; exit 1; }
