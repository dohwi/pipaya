# Voice input (dictation)

The client can record from the microphone and put the transcript into the message box at the caret. It is built into
the app (no extension needed) and **off until it is set up**.

## Where the settings are

Settings > **Chats** > **Voice input** (a server section: the settings belong to that server and every device sees them). The key
is stored on the server and never sent back; the screen only says whether one is saved.

An agent can change everything but the addresses and keys with `server_settings` → `voice` (`server-settings.md`). For those and for **Check connection** link to `[Voice input](pipaya://settings/voice)`.

| Field | What it is |
|---|---|
| Use voice input | the on/off switch |
| Mode | `file` (default: upload finished clip) or `realtime` (stream PCM16 24 kHz over `WS /voice/realtime` for live transcription) |
| Server address | the transcription server's origin, e.g. `https://api.openai.com` (no path) |
| Path | the request path (`file` mode); empty means `/v1/audio/transcriptions`. Gateways often mount it elsewhere (`/v0/management/audio/transcriptions`) |
| Model | free text, the name the transcription server takes (`file` mode); empty sends no model and the server picks its default |
| Language | optional hint (`ko`); empty lets the server decide. `gpt-transcribe` is sent `languages[]` instead |
| API key | written once, never shown again; saving it empty removes it |
| Realtime settings (`realtime` mode) | `realtime.url` (WebSocket/HTTP origin), `realtime.model` (default `gpt-realtime-2.1`), `realtime.transcribeModel` (default `gpt-live-transcribe`), `realtime.keywords` (up to 20 terms), `realtime.prompt`, and optional separate `realtimeApiKey` (write-only) |

In `file` mode, any OpenAI-compatible transcription endpoint works: the server posts `multipart/form-data` with `file`, `model` and `language` (or `languages[]`) and reads `{ "text": "..." }`. In `realtime` mode, the client streams audio through the server's `WS /voice/realtime` proxy (up to 10 minutes per recording).

When the transcription server refuses a request it usually says why (an unknown model, a missing account); that
sentence is shown after the error, so a wrong model name reads as such. A rate or quota limit (HTTP 429) is reported
as a passing problem and does not turn the microphone off.

## When the microphone shows

On desktop and mobile, the microphone stays visible in the message box. Only **Ready** enables recording:

- **Off** — the switch is off: the microphone is disabled.
- **Needs setup / error** — on, but no address or key, the last connection test failed, or the browser cannot record
  (an insecure page, no `MediaRecorder`). Settings > Voice input says what is missing. Realtime servers can be keyless.
- **Ready** — on, configured and the last **Check connection** did not fail. A null result means untested, not failed. `server_settings` → `voice` reports active-mode credential presence (`missing`, `configured`, `legacy` awaiting first-use pinning, `unusable`) without testing the key.

So after changing the address, path, model or key, press **Check connection**. A test sends half a second of silence;
an empty transcript counts as a pass (silence has nothing to say), while a rejected key, a wrong path or an unknown
model is reported as that specific problem. The result is kept on each server, so a restart does not hide a
working button.

A recording that fails while in use shows the reason in a chip beside the microphone (and as a toast). A settings
problem (rejected key, wrong path, server error) also turns the microphone off until it is checked again; a passing
network problem leaves it on.

## Recording

- **Tap** the microphone to start, tap again to stop. **Hold** it to record while held. The same two gestures work from
  the shortcut (action `voiceInput`, unbound by default; set it, `voiceKeyInInputs` and media ducking per device with
  the `app_settings` tool, see `app-settings.md`).
- While recording, a pill shows the elapsed time, a small waveform and a cancel button; it never covers the draft.
- The recording goes through the pipaya server to the transcription server; the server does not store it. The text is
  inserted at the caret and is **not** sent: review it and send it yourself.
- A recording is at most five minutes; shorter than 0.4 s counts as a tap.
- **Lower media volume while recording** (device-only, off by default): in Settings > **This device** > **Input** > **Voice input**,
  enabling this ducks media volume while the microphone is recording and restores it on stop, cancel, or app exit.
  Windows desktop uses WASAPI per-session volume (excluding pipaya/WebView2 and preserving manual edits across output
  device switches) with a configurable target level (`0%`–`80%`, default `25%`); Android uses OS-managed transient
  ducking audio focus (`AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK`); macOS/Linux desktop and non-iOS web browsers duck actively
  playing in-page `<audio>`/`<video>` elements only (system master volume is intentionally untouched); on iOS the option
  is hidden because media volume is read-only.

## Shortcut

Settings > **Shortcuts** > **Voice input**: not bound by default (Alt+M and similar are often taken). Tap toggles,
holding records while held. The app's own shortcuts win, and a shortcut the app already uses cannot be given to it.

## Limits and platform notes

- The microphone needs a secure context: an https page, `localhost`, or the desktop app. A phone on a plain `http://`
  address cannot record (the settings screen says so).
- **Android**: the app declares `RECORD_AUDIO`; the first recording asks for the permission. Only the app's own page
  may use the microphone, and only for audio.
- **macOS**: the app declares the microphone in its Info.plist, so the system asks on the first recording.
- The extension `voice-input` (the earlier microphone button) is superseded by this. If it is still installed, disable
  or remove it: two microphone buttons with two different settings would be confusing.

## HTTP API

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/voice` | Read `settings`, `hasKey`, `hasRealtimeKey`, resolved endpoints, and last test status |
| `PUT` | `/voice` | `{ settings: { enabled, baseUrl, path, model, language, mode?, realtime? }, apiKey?, realtimeApiKey? }` (omit keys to keep stored values; prefer Settings UI for real keys) |
| `POST` | `/voice/credential` | Admin only, if `GET /voice` advertises `canFillCredential`: fill one empty slot (`mode`, exact resolved `endpoint`, `key`) without changing settings; 409 if occupied or endpoint changed. Never request a key in chat. |
| `POST` | `/voice/test` | Run connection probe for the active mode (`file` or `realtime`) |

Source: `server/src/voice-input.ts`, `server/src/voice-realtime.ts`, `server/src/routes/voice-routes.ts`.
