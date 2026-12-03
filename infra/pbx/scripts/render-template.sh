#!/bin/sh
# Renders a config template: replaces ${NAME} with the value of the
# environment variable NAME, but only for the names given on the command line.
# Every other ${...} is left alone, which matters because Asterisk's dialplan
# uses the same ${VAR} syntax for its own channel variables.
#
#   render-template.sh SRC DEST NAME [NAME ...]
#
# Fails (and writes nothing) if a listed name is used in the template but not
# set. Values are taken from the environment by awk, never evaluated by the
# shell, so a value containing $ or ` is copied literally.
set -eu

[ "$#" -ge 2 ] || { echo "usage: $0 SRC DEST NAME..." >&2; exit 64; }
src=$1
dest=$2
shift 2

RENDER_ALLOWED=" $* " awk '
{
  line = $0
  out = ""
  while (match(line, /\$\{[A-Za-z_][A-Za-z0-9_]*\}/)) {
    name = substr(line, RSTART + 2, RLENGTH - 3)
    if (index(ENVIRON["RENDER_ALLOWED"], " " name " ") > 0) {
      if (!(name in ENVIRON)) {
        printf "render: %s is used in %s but not set\n", name, FILENAME > "/dev/stderr"
        exit 2
      }
      rep = ENVIRON[name]
    } else {
      rep = substr(line, RSTART, RLENGTH)
    }
    out = out substr(line, 1, RSTART - 1) rep
    line = substr(line, RSTART + RLENGTH)
  }
  print out line
}' "$src" > "$dest.tmp"
mv "$dest.tmp" "$dest"
