# Shared helpers for the host scripts. Sourced, not run.
# shellcheck shell=sh

PBX_ENV_FILE="${PBX_ENV_FILE:-/opt/pbx/.env}"
PBX_DIR="$(cd "$(dirname "$0")/.." && pwd)"   # infra/pbx in the repo clone

# envval NAME: the value of NAME in the env file, without running the file
# as shell code. Takes the last assignment; strips one pair of surrounding
# quotes. Prints nothing if absent. Never echo the result of a secret.
envval() {
  [ -r "$PBX_ENV_FILE" ] || { echo "cannot read $PBX_ENV_FILE (run with sudo?)" >&2; return 1; }
  sed -n "s/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}$1=//p" "$PBX_ENV_FILE" | tail -n1 \
    | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/" -e 's/[[:space:]]*$//'
}

# list_items "a, b c": one item per line (comma- or space-separated input).
list_items() {
  printf '%s\n' "$1" | tr ',' ' ' | tr -s ' ' '\n' | sed '/^$/d'
}

compose() {
  docker compose --project-directory "$PBX_DIR" -f "$PBX_DIR/docker-compose.yml" "$@"
}

need_root() {
  [ "$(id -u)" -eq 0 ] || { echo "Run this with sudo." >&2; exit 1; }
}
