#!/bin/sh
# Read-only health summary of the voice server. Changes nothing.
#   sudo scripts/check.sh
# Each line starts OK, WARN or FAIL. Exit code 1 if anything FAILed.
# Never prints a secret's value.
set -u
. "$(dirname "$0")/lib.sh"
need_root

fails=0
ok()   { echo "OK    $*"; }
warn() { echo "WARN  $*"; }
fail() { echo "FAIL  $*"; fails=$((fails + 1)); }
section() { echo; echo "== $*"; }

pbx_domain=$(envval PBX_DOMAIN)
turn_domain=$(envval TURN_DOMAIN)
public_ip=$(envval PUBLIC_IP)

section "Settings file"
if [ -f "$PBX_ENV_FILE" ]; then
  mode=$(stat -c '%a' "$PBX_ENV_FILE")
  [ "$mode" = "600" ] && ok "$PBX_ENV_FILE is mode 600" || warn "$PBX_ENV_FILE is mode $mode (want 600)"
  for n in SUITE_API_URL VOICE_BRIDGE_SECRET TURN_SHARED_SECRET ARI_USERNAME ARI_PASSWORD \
           PRESSONE_TRUNK_FQDN PRESSONE_SIGNALLING_CIDRS PRESSONE_MEDIA_CIDRS SUITE_SERVER_IP \
           PUBLIC_IP PBX_DOMAIN TURN_DOMAIN ACME_EMAIL; do
    [ -n "$(envval "$n")" ] && ok "$n is set" || fail "$n is not set"
  done
else
  fail "$PBX_ENV_FILE is missing"
fi

section "Containers"
for s in asterisk bridge coturn caddy; do
  state=$(compose ps --format '{{.State}} {{.Health}}' "$s" 2>/dev/null | head -n1)
  case "$state" in
    "running healthy"*) ok "$s: running, healthy" ;;
    running*) warn "$s: $state" ;;
    "") fail "$s: not running" ;;
    *) fail "$s: $state" ;;
  esac
done

section "Network"
route=$(ip -4 route show default | head -n1)
egress=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p')
echo "      default route: $route"
case "$egress" in
  10.*) ok "outgoing traffic leaves from $egress (Reserved IP anchor), seen outside as $public_ip" ;;
  "$public_ip") ok "outgoing traffic leaves from $public_ip" ;;
  *) fail "outgoing traffic leaves from $egress, not via the Reserved IP: PressOne will refuse our calls (see README, Reserved IP)" ;;
esac
if [ -f /opt/pbx/host.env ]; then ok "/opt/pbx/host.env: $(cat /opt/pbx/host.env | tr '\n' ' ')"; else warn "/opt/pbx/host.env missing (pbx-reserved-ip-egress has not run)"; fi

section "Listening ports"
listening=$(ss -Hlntu 2>/dev/null)
check_port() { # proto port expected-address-pattern label
  if printf '%s\n' "$listening" | awk -v p="$1" -v port="$2" '$1 == p && $5 ~ (":" port "$") {print $5}' | grep -Eq "$3"; then
    ok "$4 ($1/$2)"
  else
    fail "$4 ($1/$2) not listening as expected"
  fi
}
check_port tcp 5061 '.' "Asterisk SIP over TLS"
check_port tcp 8088 '^127\.0\.0\.1:' "Asterisk HTTP/ARI on localhost only"
check_port tcp 8090 '^127\.0\.0\.1:' "bridge HTTP on localhost only"
check_port tcp 443 '.' "Caddy HTTPS"
check_port tcp 80 '.' "Caddy HTTP"
check_port udp 3478 '.' "coturn"
check_port tcp 5349 '.' "coturn TLS"
if printf '%s\n' "$listening" | awk '{print $5}' | grep -Eq '(^|[^0-9])(0\.0\.0\.0|\*|\[::\]):(8088|8090)$'; then
  fail "8088 or 8090 is listening on a public address"
fi
if printf '%s\n' "$listening" | awk '{print $5}' | grep -Eq ':5060$'; then
  fail "something listens on 5060 (should be closed)"
else
  ok "nothing on 5060"
fi

section "Asterisk"
ast() { compose exec -T asterisk asterisk -rx "$1" 2>/dev/null; }
if ast "core show uptime" | grep -q "System uptime"; then
  ok "Asterisk CLI answers ($(ast 'core show version' | head -n1))"
  echo "      --- pjsip show endpoint signals (summary)"
  ast "pjsip show endpoint signals" | grep -E 'Endpoint:|Contact:|Identify:|Transport:|InUse|Unavail|Avail' | sed 's/^/      /'
  if ast "pjsip show contacts" | grep -E 'signals/' | grep -q 'Avail'; then
    ok "trunk contact is reachable (qualify)"
  else
    warn "trunk contact is not shown as Avail (PressOne may not answer OPTIONS; see README verify list)"
  fi
  ast "pjsip show transports" | grep -Eq 'transport-tls' && ok "TLS transport loaded" || fail "TLS transport missing"
  ast "pjsip show transports" | grep -Eq 'transport-wss' && ok "WebSocket transport loaded" || fail "WebSocket transport missing"
  n=$(ast "module show like chan_sip" | grep -c 'chan_sip.so' || true)
  [ "$n" -eq 0 ] && ok "chan_sip not loaded" || fail "chan_sip is loaded"
  ast "module show like manager" | grep -qi 'res_manager' && fail "manager module loaded" || ok "no AMI"
  ast "ari show apps" | grep -q msvoice && ok "ARI app msvoice is registered (bridge connected)" || fail "ARI app msvoice not registered (bridge not connected)"
  calls=$(ast "core show channels count" | sed -n 's/^\([0-9]*\) active call.*/\1/p')
  echo "      active calls: ${calls:-?}"
else
  fail "Asterisk CLI does not answer"
fi

section "ARI on localhost"
ari_user=$(envval ARI_USERNAME)
code=$( { printf 'user = "%s:%s"\n' "$ari_user" "$(envval ARI_PASSWORD)"; } \
  | curl -s -o /dev/null -w '%{http_code}' -K - --max-time 5 http://127.0.0.1:8088/ari/asterisk/info || true)
[ "$code" = "200" ] && ok "ARI answers with the configured login" || fail "ARI returned HTTP $code"
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:8088/ari/asterisk/info || true)
[ "$code" = "401" ] && ok "ARI refuses requests without a login" || warn "ARI without a login returned HTTP $code (want 401)"

section "Bridge"
body=$(curl -s --max-time 5 http://127.0.0.1:8090/health || true)
printf '%s' "$body" | grep -q '"ok":true' && ok "bridge /health (local): $body" || fail "bridge /health (local): ${body:-no answer}"
if [ -n "$pbx_domain" ]; then
  body=$(curl -s --max-time 10 "https://$pbx_domain/bridge/health" || true)
  printf '%s' "$body" | grep -q '"ok"' && ok "bridge /health through Caddy: $body" || fail "https://$pbx_domain/bridge/health: ${body:-no answer}"
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 -X POST "https://$pbx_domain/bridge/credentials" || true)
  [ "$code" = "404" ] && ok "/bridge/credentials is closed to this server's own address (404)" \
    || warn "/bridge/credentials from this server returned HTTP $code (404 expected unless SUITE_SERVER_IP is this server)"
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "https://$pbx_domain/ari/asterisk/info" || true)
  [ "$code" = "404" ] && ok "ARI is not published (404)" || fail "https://$pbx_domain/ari returned HTTP $code"
fi

section "Certificates"
for name in pbx turn; do
  f=/opt/pbx/certs/$name.crt
  if [ -f "$f" ]; then
    end=$(openssl x509 -in "$f" -noout -enddate | cut -d= -f2)
    if openssl x509 -in "$f" -noout -checkend 1209600 >/dev/null; then ok "$name.crt valid until $end"
    elif openssl x509 -in "$f" -noout -checkend 0 >/dev/null; then warn "$name.crt expires within 14 days ($end): is Caddy renewing?"
    else fail "$name.crt has expired ($end)"; fi
    perms=$(stat -c '%U:%g %a' /opt/pbx/certs/$name.key)
    [ "$perms" = "root:2000 640" ] && ok "$name.key is root:2000 640" || warn "$name.key is $perms (want root:2000 640)"
  else
    fail "/opt/pbx/certs/$name.crt missing (run scripts/sync-certs.sh)"
  fi
done
if [ -n "$pbx_domain" ]; then
  served=$(openssl s_client -connect 127.0.0.1:5061 -servername "$pbx_domain" </dev/null 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)
  [ -n "$served" ] && ok "Asterisk serves a certificate on 5061 valid until $served" || fail "no certificate served on 5061"
fi
systemctl is-active --quiet pbx-certs.timer && ok "certificate sync timer active" || warn "pbx-certs.timer is not active"

section "Firewall"
if ufw status | grep -q 'Status: active'; then
  ok "ufw active"
  ufw status | grep -E '5061|pbx-' | sed 's/^/      /'
  ufw status | grep -E '^5061/tcp +ALLOW +Anywhere' && fail "5061 is open to anyone"
else
  fail "ufw is not active (run scripts/apply-firewall.sh)"
fi
fail2ban-client status asterisk-security >/dev/null 2>&1 && ok "fail2ban jail asterisk-security running" || fail "fail2ban jail asterisk-security not running"

section "Time"
timedatectl show -p NTPSynchronized --value 2>/dev/null | grep -q yes && ok "clock synchronised (signatures need it)" || fail "clock not synchronised"

echo
if [ "$fails" -eq 0 ]; then echo "All checks passed."; else echo "$fails check(s) failed."; exit 1; fi
