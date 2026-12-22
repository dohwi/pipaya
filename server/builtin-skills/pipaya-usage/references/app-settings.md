# App settings kept on each device

The app keeps these settings on each device: theme, language, app zoom, notification sound,
keyboard shortcuts, terminal look, footer items, send key, click behaviour, reduced motion, voice-input ducking, the
account-limit strip, and the device's new-chat default connection. Every open app
reports its values to the server, and an agent can ask that app to change them. The app applies a change with the same
setters as Settings, saves it on that device, and shows the user a short notice.

## Sharing across devices

In Settings → My settings → Share settings across devices, choose one trusted server on each device. On the source device
first enable the groups to share: shortcuts (including `voiceInput`), voice input behavior and ducking, display and
language, sound and alerts, or input and clicks. An empty group is seeded from that device. On other devices enable
the same groups to adopt the server values. Changes (including `app_settings` edits) then sync both ways even while
viewing another server. Concurrent changes use last edit per group. Restore stops sharing and reapplies the local
snapshot taken when each group was enabled. Turning off a group alone keeps its current values and the server copy.
Zoom, terminal, connection defaults, device identifiers and credentials are never part of these groups. This is
restricted to the chosen server and requires both server and client support.

## With the `app_settings` tool (preferred)

| Action | Does |
|---|---|
| `devices` | Lists the devices that have the app open (id, name, OS, client, when each last reported). With multiple devices, select the intended id as below. |
| `show` (`device?`) | Shows a device's current values and every shortcut action as `id: combo [default] — label`. Actions marked `fixed` cannot change. |
| `set` (`device?`, `values?`, `keybindings?`) | Applies the change and reports what the device applied and skipped. Waits up to 15 s for the device to confirm. |

- Leave out `device` to use the focused device, usually the one the user is typing on. With multiple devices, call `devices` first and pass the intended id. Use the focused device if unambiguous; otherwise do not guess.
- A device must have the app open (desktop, web or phone). If none is open, ask the user to open pipaya.
- Change only what the user asked for. To change a shortcut, call `show` first to get the action id.

## `values`

| Key | Values |
|---|---|
| `theme` | `"system"`, `"dark"`, `"light"` |
| `language` | `"system"` or a tag the device lists under "Languages it can show" (`"ko"`, `"en"`, or a language-pack tag) |
| `sound` · `volume` | boolean · 0–200 (100 = base loudness) |
| `uiScale` | 50–200 in steps of 10 (whole-app zoom, percent) |
| `sendKey` | `"enter"` or `"mod-enter"` (Ctrl/⌘+Enter sends) |
| `cliRunningEnter` | Send during a CLI run: `"steer"` or `"queue"` |
| `runningEnter` | Send during a non-CLI run: `"steer"` or `"queue"` |
| `mentionClick` · `graphClick` · `noticeClick` | `"peek"` (quick modal) or `"open"` (go to the session) |
| `mentionHover` · `seasonal` · `expandWork` · `holdToQueue` | boolean (hover cards on @mentions · winter decorations · tool calls open by default · on touch, holding send queues the message) |
| `reducedMotion` | `"system"` or `"on"` |
| `nativeInputKeys` | boolean. In text fields, the OS editing keys (⌘←/→) win over app shortcuts |
| `voiceKeyInInputs` · `voiceDuckMedia` · `voiceDuckLevel` | boolean · boolean · 0–80 (media volume in percent while dictating) |
| `limitStrip` · `limitAlert` | `"auto"` or `"off"` · `0`, `10`, `20`, `30` (remaining percent that shows a toast; 0 = never) |
| `terminal` | `{ fontFamily, fontSize 8–32, lineHeight 1–2, cursorBlink, scrollback 0–100000, appKeysFirst }`. Name only the fields to change. |
| `footer` | `{ order, hidden, layout "auto"\|"wrap"\|"scroll", align "center"\|"start" }`. Items: `context cost cache speed elapsed agents skills mcp roles templates commands`. Name only the fields to change. |
| `launchDefault` | The connection this device's new chats start on, for this server: `"server"` (server default), `"recent"`, or `{ provider }` / `{ provider, profile }` (profile = agent CLI account id) |

## `keybindings`

Use `{"action":"show"}` to find the exact action and check for fixed or conflicting bindings. If a change would unbind an unrelated action, do not silently take it; resolve the conflict first. Example after checking the device: `{"action":"set","device":"<id>","keybindings":{"newChat":"Mod+Shift+K"}}`. Check `applied` and `skipped`, then confirm with `show` on the same device. A timeout can still apply later; do not immediately overwrite a pending change. For manual editing use `[Shortcuts](pipaya://settings/keys)` (Settings → Shortcuts).

`{ "<action id>": combo }`. A combo is `Mod`, then `Alt`, then `Shift` (each optional, in that order), then one to three
keys: `"Mod+K"`, `"Mod+Shift+P"`, `"Mod+B+V"` (Ctrl+B, then V). `Mod` is Ctrl on Windows/Linux and ⌘ on macOS. Key names
come from `KeyboardEvent.code` with the `Key`/`Digit` prefix dropped: `K`, `1`, `Comma`, `Period`, `Slash`, `Minus`,
`Equal`, `BracketLeft`, `Backslash`, `Space`, `ArrowUp`, `F6`.

- `""` unbinds the action. `null` restores its default.
- If a conflicting combo is sent, the device moves it to the new action and leaves the other action unbound. The result
  says `(taken from <id>)`.
- The device skips fixed shortcuts (`stop` Esc, `steer` Enter, `renameTab` F2) and any combo they use.

## Over HTTP

For authorized integrations only; see `server-settings.md`.

| Method | Path | Body / notes |
|---|---|---|
| `GET` | `/device-prefs` | `{ devices: [{ deviceId, reportedAt, values, keybindings, languages, app? }] }`, newest first |
| `GET` | `/device-prefs/:deviceId` | One device's report (`404` once it has stopped reporting, about 10 min after the app closes) |
| `POST` | `/device-prefs/:deviceId/changes?wait=<0-30>` | `{ values?, keybindings? }` → `{ change, result }`. With `wait`, the server holds the reply until the device applies the change (`result.applied`, `result.skipped`); without it, `result` is `null`. `400` names the bad field. `404` means the device has not reported. |

A change the device does not pick up within 5 minutes is dropped. Each device has at most one pending change, so a new
change replaces one still waiting. The `device_prefs_requested` event (live only) tells devices to fetch.

## Not here

- Server-wide settings that every device shares (models, tools, MCP, skills, compaction, guard, retention, voice keys,
  notification escalation, favourites, sidebar arrangement): `server-settings.md`, the `mcp` tool, and the `sidebar` tool.
- A whole settings file or backup (server list, tokens): link to `[Backup](pipaya://settings/backup)`.
