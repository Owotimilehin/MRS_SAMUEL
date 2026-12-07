#!/bin/sh
# Read-only health summary of the voice stack on the suite server.
# Changes nothing. Runs as the deploy user (no root needed).
#   sh scripts/check.sh
# Each line starts OK, WARN or FAIL. Exit code 1 if anything FAILed.
# Never prints a secret's value.
set -u
. "$(dirname "$0")/lib.sh"

fails=0
ok()   { echo "OK    $*"; }
warn() { echo "WARN  $*"; }
fail() { echo "FAIL  $*"; fails=$((fails + 1)); }
section() { echo; echo "== $*"; }

public_ip=$(envval PUBLIC_IP)
sip_host=$(envval PBX_SIP_HOST)

section "Settings file"
if [ -f "$PBX_ENV_FILE" ]; then
  mode=$(stat -c '%a' "$PBX_ENV_FILE")
  [ "$mode" = "600" ] && ok "$PBX_ENV_FILE is mode 600" || warn "$PBX_ENV_FILE is mode $mode (want 600)"
  for n in SUITE_API_URL VOICE_BRIDGE_SECRET TURN_SHARED_SECRET ARI_USERNAME ARI_PASSWORD \
           PRESSONE_TRUNK_FQDN PRESSONE_SIGNALLING_CIDRS PRESSONE_MEDIA_CIDRS PUBLIC_IP PBX_SIP_HOST; do
    [ -n "$(envval "$n")" ] && ok "$n is set" || fail "$n is not set"
  done
else
  fail "$PBX_ENV_FILE is missing"
fi

section "Containers (project $PBX_PROJECT)"
for s in asterisk bridge coturn wsproxy; do
  state=$(compose ps --format '{{.State}} {{.Health}}' "$s" 2>/dev/null | head -n1)
  case "$state" in
    "running healthy"*) ok "$s: running, healthy" ;;
    running*) warn "$s: $state" ;;
    "") fail "$s: not running" ;;
    *) fail "$s: $state" ;;
  esac
done
docker stats --no-stream --format '      {{.Name}}: mem {{.MemUsage}}, cpu {{.CPUPerc}}' \
  $(compose ps -q 2>/dev/null) 2>/dev/null || true

section "Listening ports"
listening=$(ss -Hlntu 2>/dev/null)
check_port() { # proto port address-regex label
  if printf '%s\n' "$listening" | awk -v p="$1" -v port="$2" '$1 == p && $5 ~ (":" port "$") {print $5}' | grep -Eq "$3"; then
    ok "$4 ($1/$2)"
  else
    fail "$4 ($1/$2) not listening as expected"
  fi
}
check_port tcp 5061 '.' "Asterisk SIP over TLS"
check_port tcp 8088 '^127\.0\.0\.1:' "Asterisk HTTP/ARI on localhost only"
check_port tcp 8089 '^127\.0\.0\.1:' "wsproxy on localhost only"
check_port tcp 8090 '^127\.0\.0\.1:' "bridge on localhost"
check_port tcp 8090 '^172\.17\.0\.1:' "bridge on docker0 (for the suite API container)"
check_port udp 3478 '.' "coturn"
check_port tcp 3478 '.' "coturn"
if printf '%s\n' "$listening" | awk '{print $5}' | grep -Eq '^(0\.0\.0\.0|\*|\[::\]):(8088|8089|8090)$'; then
  fail "8088, 8089 or 8090 is listening on every address (must not be public)"
else
  ok "8088/8089/8090 not on a public address"
fi
if printf '%s\n' "$listening" | awk '{print $5}' | grep -Eq ':5060$'; then
  warn "something listens on 5060 (Asterisk should not; check what it is)"
else
  ok "nothing on 5060"
fi

section "Asterisk"
ast() { compose exec -T asterisk asterisk -rx "$1" 2>/dev/null; }
if ast "core show uptime" | grep -q "System uptime"; then
  ok "Asterisk CLI answers ($(ast 'core show version' | head -n1 | cut -c1-40))"
  echo "      --- pjsip show endpoint signals (summary)"
  ast "pjsip show endpoint signals" | grep -E 'Endpoint:|Contact:|Identify:|Transport:' | sed 's/^/      /'
  if ast "pjsip show contacts" | grep -E 'signals/' | grep -q 'Avail'; then
    ok "trunk contact is reachable (qualify)"
  else
    warn "trunk contact is not shown as Avail (before PressOne is set up this is expected)"
  fi
  ast "pjsip show transports" | grep -q 'transport-tls' && ok "TLS transport loaded" || fail "TLS transport missing"
  ast "pjsip show transports" | grep -q 'transport-wss' && ok "WebSocket transport loaded" || fail "WebSocket transport missing"
  ast "module show like chan_sip" | grep -q 'chan_sip.so' && fail "chan_sip is loaded" || ok "chan_sip not loaded"
  ast "ari show apps" | grep -q msvoice && ok "ARI app msvoice registered (bridge connected)" || fail "ARI app msvoice not registered (bridge not connected)"
  echo "      active calls: $(ast 'core show channels count' | sed -n 's/^\([0-9]*\) active call.*/\1/p')"
  end=$(compose exec -T asterisk openssl x509 -in /var/lib/asterisk/tls/pbx.crt -noout -enddate 2>/dev/null | cut -d= -f2)
  [ -n "$end" ] && ok "SIP TLS certificate (self-signed unless replaced) valid until $end" || fail "no SIP TLS certificate"
else
  fail "Asterisk CLI does not answer"
fi
served=$(openssl s_client -connect 127.0.0.1:5061 </dev/null 2>/dev/null | openssl x509 -noout -subject 2>/dev/null)
[ -n "$served" ] && ok "5061 serves a certificate: $served" || fail "no certificate served on 5061"

section "ARI (localhost only)"
code=$( { printf 'user = "%s:%s"\n' "$(envval ARI_USERNAME)" "$(envval ARI_PASSWORD)"; } \
  | curl -s -o /dev/null -w '%{http_code}' -K - --max-time 5 http://127.0.0.1:8088/ari/asterisk/info || true)
[ "$code" = "200" ] && ok "ARI answers with the configured login" || fail "ARI returned HTTP $code"
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:8088/ari/asterisk/info || true)
[ "$code" = "401" ] && ok "ARI refuses requests without a login" || warn "ARI without a login returned HTTP $code (want 401)"

section "wsproxy and the tunnel"
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:8089/ari/asterisk/info || true)
[ "$code" = "404" ] && ok "wsproxy hides /ari (404)" || fail "wsproxy /ari returned HTTP $code (must be 404)"
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:8089/ws || true)
case "$code" in 404|000|502) fail "wsproxy /ws returned HTTP $code (Asterisk's WebSocket not reachable)" ;;
  *) ok "wsproxy passes /ws to Asterisk (plain GET answered $code; a real upgrade is needed for 101)" ;; esac
if [ -n "$sip_host" ]; then
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "https://$sip_host/ari/asterisk/info" || true)
  [ "$code" = "404" ] && ok "https://$sip_host/ari is 404 through the tunnel" || fail "https://$sip_host/ari returned HTTP $code (must be 404)"
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 \
    -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
    -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' -H 'Sec-WebSocket-Protocol: sip' \
    "https://$sip_host/ws" || true)
  [ "$code" = "101" ] && ok "wss://$sip_host/ws upgrades through the tunnel (101)" \
    || warn "https://$sip_host/ws upgrade returned HTTP $code (want 101; see README tunnel step)"
fi

section "Bridge (never public)"
body=$(curl -s --max-time 5 http://127.0.0.1:8090/health || true)
printf '%s' "$body" | grep -q '"ok":true' && ok "bridge /health on 127.0.0.1: $body" || fail "bridge /health on 127.0.0.1: ${body:-no answer}"
body=$(curl -s --max-time 5 http://172.17.0.1:8090/bridge/health || true)
printf '%s' "$body" | grep -q '"ok"' && ok "bridge /bridge/health on 172.17.0.1: $body" || fail "bridge on 172.17.0.1:8090: ${body:-no answer}"
api=$(docker ps --filter label=com.docker.compose.project=mrs-samuel --filter label=com.docker.compose.service=api -q | head -n1)
if [ -n "$api" ]; then
  # Read-only: one GET from inside the suite API container.
  if docker exec "$api" wget -q -O - -T 5 http://host.docker.internal:8090/bridge/health 2>/dev/null | grep -q '"ok"'; then
    ok "the suite API container reaches http://host.docker.internal:8090/bridge"
  else
    fail "the suite API container cannot reach host.docker.internal:8090 (extra_hosts set? firewall? see README)"
  fi
else
  warn "suite API container not found; skipped the host.docker.internal test"
fi

section "Suite API (as the bridge sees it)"
url=$(envval SUITE_API_URL)
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "${url:-http://127.0.0.1:3001}/v1/health" || true)
[ "$code" = "200" ] && ok "${url:-?}/v1/health answers" || fail "${url:-?}/v1/health returned HTTP $code"

section "TURN"
if command -v turnutils_stunclient >/dev/null 2>&1; then
  turnutils_stunclient -p 3478 "$public_ip" >/dev/null 2>&1 && ok "STUN answers on $public_ip:3478" || fail "no STUN answer on $public_ip:3478"
else
  compose exec -T coturn turnutils_stunclient -p 3478 127.0.0.1 >/dev/null 2>&1 \
    && ok "coturn answers STUN (from inside its container)" || fail "coturn does not answer STUN"
fi

section "Time"
timedatectl show -p NTPSynchronized --value 2>/dev/null | grep -q yes && ok "clock synchronised (signatures need it)" || fail "clock not synchronised"

echo
echo "(Firewall rules need root to read: the owner can run  sudo ufw status | grep pbx-  and  sudo iptables -S PBX-TURN-OUT)"
if [ "$fails" -eq 0 ]; then echo "All checks passed."; else echo "$fails check(s) failed."; exit 1; fi
