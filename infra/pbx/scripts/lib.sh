# Shared helpers for the host scripts. Sourced, not run.
# shellcheck shell=sh

PBX_ENV_FILE="${PBX_ENV_FILE:-/opt/pbx/.env}"
PBX_DIR="$(cd "$(dirname "$0")/.." && pwd)"   # infra/pbx in the repo checkout
PBX_PROJECT=pbx

# envval NAME: the value of NAME in the settings file, without running the
# file as shell code. Takes the last assignment; strips one pair of
# surrounding quotes. Prints nothing if absent. Never echo a secret's value.
envval() {
  [ -r "$PBX_ENV_FILE" ] || { echo "cannot read $PBX_ENV_FILE" >&2; return 1; }
  sed -n "s/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}$1=//p" "$PBX_ENV_FILE" | tail -n1 \
    | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/" -e 's/[[:space:]]*$//'
}

# list_items "a, b c": one item per line (comma- or space-separated input).
list_items() {
  printf '%s\n' "$1" | tr ',' ' ' | tr -s ' ' '\n' | sed '/^$/d'
}

# Always this project, never the suite's ("mrs-samuel").
compose() {
  docker compose -p "$PBX_PROJECT" -f "$PBX_DIR/docker-compose.yml" "$@"
}

need_root() {
  [ "$(id -u)" -eq 0 ] || { echo "This step needs root: the owner runs it (see ROOT-STEPS.md)." >&2; exit 1; }
}

# Ports this stack uses on the host (kept in one place for the scripts).
PBX_SIP_TLS_PORT=5061
PBX_RTP_RANGE=10000:20000
PBX_TURN_PORT=3478
PBX_TURN_RELAY_RANGE=24000:28999
PBX_BRIDGE_PORT=8090
