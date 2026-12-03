# Built-in prompts

What callers hear when the suite has no uploaded recording for that moment.
One file per prompt in `packages/shared/src/voice.ts` (`VOICE_PROMPT_TEXT`),
named `ms-<prompt id with dashes>.wav`. Today they are a plain computer voice
(macOS "Daniel", en-GB) so the line works on day one.

| File | Prompt id | Words |
|---|---|---|
| `ms-recording-notice.wav` | `recording_notice` | This call may be recorded for quality and training. |
| `ms-after-hours.wav` | `after_hours` | Thank you for calling. We are closed right now. Please leave a message after the tone and we will get back to you. |
| `ms-voicemail.wav` | `voicemail` | Sorry, no one is available to take your call. Please leave a message after the tone. |
| `ms-leave-message.wav` | `leave_message` | Please leave a message after the tone. |
| `ms-not-an-option.wav` | `not_an_option` | Sorry, that is not an option. |
| `ms-hold-transfer.wav` | `hold_transfer` | Please hold while we transfer your call. |
| `ms-trouble.wav` | `trouble` | Sorry, we are having trouble right now. Please try again later. |
| `ms-not-in-service.wav` | `not_in_service` | Sorry, this number is not in service. Goodbye. |
| `ms-withheld.wav` | `withheld` | Sorry, we cannot take calls from withheld numbers. Please call again with your number shown. Goodbye. |
| `ms-call-not-allowed.wav` | `call_not_allowed` | Sorry, this call is not allowed. (heard by staff) |
| `ms-menu-default.wav` | `menu_default` | Please hold while we connect you. |
| `ms-beep.wav` | (not a prompt) | The tone before a voicemail recording starts. |

## Replacing a file with a staff recording

1. Record the exact words in the table (or close to them: the words are not
   checked, only the file name). A quiet room, phone held normally, no music.
   Leave about a quarter of a second of silence at each end.
2. Convert it to the format Asterisk plays without any conversion:
   **WAV, 8000 Hz, 16-bit signed PCM, mono.** Anything else (MP3, 44.1 kHz,
   stereo, 24-bit) will not play or will play as noise.
   - On a Mac: `afconvert -f WAVE -d LEI16@8000 -c 1 my-recording.m4a ms-trouble.wav`
   - With ffmpeg: `ffmpeg -i my-recording.m4a -ar 8000 -ac 1 -c:a pcm_s16le ms-trouble.wav`
3. Check it: `afinfo ms-trouble.wav` (Mac) should say `1 ch, 8000 Hz, Int16`.
4. Replace the file here with the **same name** and open a pull request. Once
   it is merged, the normal suite deploy updates the server's checkout, and
   this folder is mounted straight into Asterisk from there, so the next
   call uses the new file. No restart needed.

Keep each file under about 30 seconds; callers hang up on long messages.

The suite's own greetings (menu greeting, after-hours message, a menu
option's message) are **not** these files: staff upload those in Settings,
and the bridge converts and caches them itself.

## Regenerating the computer voice

On a Mac: `sh infra/pbx/sounds/generate.sh` (all) or
`sh infra/pbx/sounds/generate.sh trouble` (one). It overwrites the file, so
it would replace a staff recording too. The script stops if its texts no
longer match `voice.ts`, so update both together when a prompt's words change.
