#!/bin/sh
# Regenerates the built-in prompt files in this folder with a plain computer
# voice. Runs on a Mac only (uses the built-in `say` and `afconvert`).
#
#   sh infra/pbx/sounds/generate.sh            # all prompts + the beep
#   sh infra/pbx/sounds/generate.sh trouble    # one prompt, by its id
#
# The words come from VOICE_PROMPT_TEXT in packages/shared/src/voice.ts. They
# are copied below; the script refuses to run if a text no longer matches that
# file word for word, so the audio can never drift from the contract.
#
# Output format (what Asterisk plays without converting): WAV, 8000 Hz,
# 16-bit signed little-endian PCM, mono. File name: ms-<id with dashes>.wav
# (voicePromptFile() in the contract).
#
# A file replaced with a staff recording is overwritten if you run this for
# that prompt, so name the prompt you want when regenerating.
set -eu

VOICE="${VOICE:-Daniel}"   # en_GB. List others with: say -v '?'
RATE="${RATE:-170}"        # words a minute; a little slower than the default

here=$(cd "$(dirname "$0")" && pwd)
contract="$here/../../../packages/shared/src/voice.ts"

[ -x /usr/bin/say ] && [ -x /usr/bin/afconvert ] || {
  echo "This script needs macOS (say and afconvert)." >&2; exit 1; }
[ -f "$contract" ] || { echo "Cannot find $contract" >&2; exit 1; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# id|text — keep in step with VOICE_PROMPT_TEXT.
PROMPTS='recording_notice|This call may be recorded for quality and training.
after_hours|Thank you for calling. We are closed right now. Please leave a message after the tone and we will get back to you.
voicemail|Sorry, no one is available to take your call. Please leave a message after the tone.
leave_message|Please leave a message after the tone.
not_an_option|Sorry, that is not an option.
hold_transfer|Please hold while we transfer your call.
trouble|Sorry, we are having trouble right now. Please try again later.
not_in_service|Sorry, this number is not in service. Goodbye.
withheld|Sorry, we cannot take calls from withheld numbers. Please call again with your number shown. Goodbye.
call_not_allowed|Sorry, this call is not allowed.
menu_default|Please hold while we connect you.'

only="${1:-}"

# Every id in the contract must be listed here, and every text must match.
contract_ids=$(sed -n '/^export const VOICE_PROMPT_TEXT = {/,/^} as const;/p' "$contract" \
  | sed -n 's/^  \([a-z_]*\):.*/\1/p')
for id in $contract_ids; do
  printf '%s\n' "$PROMPTS" | grep -q "^$id|" || {
    echo "Prompt '$id' is in voice.ts but not in this script. Add it." >&2; exit 1; }
done

printf '%s\n' "$PROMPTS" | while IFS='|' read -r id text; do
  grep -qF "\"$text\"" "$contract" || {
    echo "The text for '$id' no longer matches voice.ts. Update this script." >&2; exit 1; }
  [ -z "$only" ] || [ "$only" = "$id" ] || continue
  name="ms-$(printf '%s' "$id" | tr '_' '-')"
  say -v "$VOICE" -r "$RATE" -o "$tmp/$name.aiff" "$text"
  afconvert -f WAVE -d LEI16@8000 -c 1 "$tmp/$name.aiff" "$tmp/$name.wav"
  # Keep only the fmt and data chunks (afconvert adds an FLLR padding chunk).
  /usr/bin/python3 - "$tmp/$name.wav" "$here/$name.wav" <<'PY'
import struct, sys
b = open(sys.argv[1], "rb").read(); i = 12; keep = b""
while i + 8 <= len(b):
    cid, size = b[i:i + 4], struct.unpack("<I", b[i + 4:i + 8])[0]
    if cid in (b"fmt ", b"data"):
        keep += b[i:i + 8 + size] + (b"\0" if size & 1 else b"")
    i += 8 + size + (size & 1)
open(sys.argv[2], "wb").write(b"RIFF" + struct.pack("<I", 4 + len(keep)) + b"WAVE" + keep)
PY
  echo "wrote $name.wav"
done

# The tone played before a voicemail recording starts (not a prompt id):
# 0.5 s of 1000 Hz at 8 kHz, 16-bit mono, with 10 ms fade in and out.
if [ -z "$only" ] || [ "$only" = "beep" ]; then
  /usr/bin/python3 - "$here/ms-beep.wav" <<'PY'
import math, struct, sys, wave
rate, secs, freq, amp = 8000, 0.5, 1000.0, 0.45
n = int(rate * secs); fade = int(rate * 0.01)
with wave.open(sys.argv[1], "wb") as w:
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate)
    frames = bytearray()
    for i in range(n):
        g = min(1.0, i / fade, (n - 1 - i) / fade)
        frames += struct.pack("<h", int(32767 * amp * g * math.sin(2 * math.pi * freq * i / rate)))
    w.writeframes(bytes(frames))
PY
  echo "wrote ms-beep.wav"
fi
