# App settings kept on each device

Some settings live in the app on each device, not on the server: theme, language, app zoom, notification sound,
keyboard shortcuts, terminal look, footer items, send key, click behaviour, reduced motion, voice-input ducking, the
account-limit strip, and the device's new-chat default connection. Each open app reports its current values to the
server in memory. It applies agent requests with the same setters as Settings, saves the result locally and shows a
short notice. Confirmed `app_settings` changes also leave a persistent marker in the requesting chat, even if the
device confirms after the tool stops waiting. The marker shows changed settings and simple before/after values;
shortcuts, terminal, footer and connection settings are named without their contents. Older apps confirm names only.

## With the `app_settings` tool (preferred)

| Action | Does |
|---|---|
| `devices` | Lists the devices that have the app open (id, name, OS, client, when each last reported). With multiple devices, select the intended id as below. |
| `show` (`device?`) | Shows a device's current values and every shortcut action as `id: combo [default] — label`. Actions marked `fixed` cannot change. The result ends with the accepted `values` and `keybindings` formats. |
| `set` (`device?`, `values?`, `keybindings?`) | Applies the change and reports what the device applied and skipped. Waits up to 15 s for the device to confirm. |

- Leave out `device` to use the focused device, usually the one the user is typing on. With multiple devices, call `devices` first and pass the intended id. Use the focused device if unambiguous; otherwise do not guess.
- A device must have the app open (desktop, web or phone). If none is open, ask the user to open pipaya.
- Change only what the user asked for. Call `show` before `set` to check current values, shortcut action ids and accepted formats.

## `values`

Display → Chat appearance / Footer and Input → Open chat / Terminal start collapsed. Search for the setting or use a direct link such as [Terminal](pipaya://settings/terminal) to expand it.

| Key | Values |
|---|---|
| `accentColor` | `"blue"` (default), `"teal"`, `"green"`, `"violet"`, `"rose"`, `"mono"` or a custom `"#RRGGBB"`. Display → Accent color. Applies to primary actions (including send and finish recording), links, upload and extension progress, and file, mention and split drop targets. Working sessions stay blue; success, warning and error colours are independent. |
| `theme` | `"system"`, `"dark"`, `"light"` |
| `language` | `"system"` or a tag the device lists under "Languages it can show" (`"ko"`, `"en"`, or a language-pack tag) |
| `sound` · `volume` | boolean · 0–200 (100 = base loudness) |
| `uiScale` | 50–200 in steps of 10 (whole-app zoom, percent) |
| `mcpAutocomplete` | boolean, on by default. Device → Input → MCP server autocomplete. Only affects suggestions, not manually typed `/mcp:name` references. |
| `sendKey` | `"enter"` or `"mod-enter"` (Ctrl/⌘+Enter sends) |
| `cliRunningEnter` | Send during a CLI run: `"steer"` or `"queue"` |
| `runningEnter` | Send during a non-CLI run: `"steer"` or `"queue"` |
| `mentionClick` · `graphClick` · `noticeClick` | `"peek"` (quick modal) or `"open"` (go to the session) |
| `mentionHover` · `seasonal` · `expandWork` · `holdToQueue` | boolean (hover cards on @mentions · winter decorations · tool calls open by default · on wide touch layouts, holding the bolt queues instead of opening the menu; narrow composers always queue on a bolt hold) |
| `reducedMotion` | `"system"` or `"on"` |
| `nativeInputKeys` | boolean. In text fields, the OS editing keys (⌘←/→) win over app shortcuts |
| `voiceKeyInInputs` · `voiceDuckMedia` · `voiceDuckLevel` | boolean · boolean · 0–80 (media volume in percent while dictating) |
| `tray` | boolean (tray / menu bar icon; Windows and macOS apps only) |
| `limitStrip` · `limitAlert` | `"auto"` or `"off"` · `0`, `10`, `20`, `30` (remaining percent that shows a toast; 0 = never) |
| `terminal` | `{ fontFamily, fontSize 8–32, lineHeight 1–2, cursorBlink, scrollback 0–100000, appKeysFirst }`. Name only the fields to change. |
| `footer` | `{ order, hidden, layout "auto"\|"wrap"\|"scroll", align "center"\|"start", speed "latest"\|"average"\|"both" }`. `speed` picks the output-speed figure: the current or last reply, the average of the loaded replies, or both. Items: `context cost cache speed elapsed agents skills mcp roles templates commands`. The counts (`agents skills mcp roles templates commands`) are listed under More. By default, the metrics and More are centered together. With `start`, metrics align left and More sits at the right edge; a failed MCP server also shows by itself. Name only the fields to change. |
| `launchDefault` | The connection this device's new chats start on, for this server: `"server"` (server default), `"recent"`, or `{ provider }` / `{ provider, profile }` (profile = agent CLI account id) |

If a run fails or the server restarts with messages still waiting, open that chat and review the unsent messages above the composer. Restore them one at a time into an empty, unlocked composer, or discard them. Restoring does not send. The default system prompt editor keeps unsaved changes per server in memory when you change settings tabs; save before quitting the app.

## `keybindings`

`cycleThinking` (`Shift+Tab` in the composer) cycles supported reasoning levels, wrapping to the lowest. `cycleSpeed` (`Mod+Shift+Slash`) cycles response speeds in picker order, including Auto. Faster tiers may cost extra.

`toggleSendLock` (Ctrl/⌘+Shift+L, or the padlock beside Attach, inside the Attach menu on narrow panes) locks the composer on this device for the current chat, or the current folder before the first message. Typing, attaching files, picking a model and sending are disabled. Stop remains available during a run. Use the centered Unlock button or the same shortcut to resume editing without sending the draft.

Use `{"action":"show"}` to find the exact action and check for fixed or conflicting bindings. If a change would unbind an unrelated action, do not silently take it; resolve the conflict first. Example after checking the device: `{"action":"set","device":"<id>","keybindings":{"newChat":"Mod+Shift+K"}}`. Check `applied` and `skipped`, then confirm with `show` on the same device. A timeout can still apply later; do not immediately overwrite a pending change. For manual editing use `[Shortcuts](pipaya://settings/keys)` (Settings → Shortcuts).

`{ "<action id>": combo }`. A combo is `Mod`, then `Alt`, then `Shift` (each optional, in that order), then one to three
keys: `"Mod+K"`, `"Mod+Shift+P"`, `"Mod+B+V"` (Ctrl+B, then V). `Mod` is Ctrl on Windows/Linux and ⌘ on macOS. Key names
come from `KeyboardEvent.code` with the `Key`/`Digit` prefix dropped: `K`, `1`, `Comma`, `Period`, `Slash`, `Minus`,
`Equal`, `BracketLeft`, `Backslash`, `Space`, `ArrowUp`, `F6`.

In a split group, `F6` (`cyclePane`) and `Shift+F6` (`cyclePaneBack`) cycle focus in layout order. Add `Mod` to swap the focused pane with the next (`swapPaneNext`) or previous (`swapPanePrev`) pane instead. Both directions wrap.

- `""` unbinds the action. `null` restores its default.
- If a conflicting combo is sent, the device moves it to the new action and leaves the other action unbound. The result
  says `(taken from <id>)`.
- The device skips fixed shortcuts (`stop` Esc, `steer` Enter, `renameTab` F2) and any combo they use.

The command palette (`Mod+Shift+P`) runs app actions, including unassigned ones. `Mod+Slash` opens Shortcuts. Defaults depend on the platform: the Windows desktop app uses Alt+arrows for tabs and rows, while browsers and macOS keep their native navigation. `Mod+B` starts layout chords (V/H split, T terminal, F files, E panel, 1–9 select tabs without sending a follow-up). `Mod+Shift+F` searches open conversations on the active server after Enter. The search only shows up to 200 recent matches, using one page per conversation.

Follow-up suggestions are local to the focused, unlocked chat, not palette commands. In Settings → Shortcuts → Chat, `followUpSend1`–`followUpSend5` send the corresponding suggestion immediately (`Mod+1`–`Mod+5`); `followUpFill1`–`followUpFill5` insert it into the composer (`Mod+Shift+1`–`Mod+Shift+5`). Each can be changed or cleared independently.

Settings → Shortcuts filters changed, unassigned and previously used actions, supports key capture and swapping, and saves named presets on this device. JSON import/export and undo cover app bindings, not extensions. Resetting a group keeps other groups’ assignments. With `mod-enter` send mode the device reserves `Mod+Enter` too. Reversed multi-key combinations also conflict because simultaneously held keys match in either order.

## Over HTTP

For authorized integrations only; see `server-settings.md`.

| Method | Path | Body / notes |
|---|---|---|
| `GET` | `/device-prefs` | `{ devices: [{ deviceId, reportedAt, values, keybindings, languages, app? }] }`, newest first |
| `GET` | `/device-prefs/:deviceId` | One device's report (`404` once it has stopped reporting, about 10 min after the app closes) |
| `POST` | `/device-prefs/:deviceId/changes?wait=<0-30>` | `{ values?, keybindings?, quiet? }` (`quiet`: no notice on the device) → `{ change, result }`. With `wait`, the server holds the reply until the device applies the change (`result.applied`, `result.skipped`); without it, `result` is `null`. `400` names the bad field. `404` means the device has not reported. |

A change the device does not pick up within 5 minutes is dropped. Each device has at most one pending change, so a new
change replaces one still waiting. Quiet requests instead return `409` if another change is pending, and with `wait`
they expire when the wait times out. The `device_prefs_requested` event (live only) tells devices to fetch;
`device_prefs_reported` (`{ deviceId }`, live only) says a device's report changed.

## Not here

- Server-wide settings that every device shares: the `server_settings` tool (`server-settings.md`), the `mcp` tool and the `sidebar` tool.
- Only by hand, on the device: system notification permission and previews `[Notifications](pipaya://settings/notifications)`, which accounts the limit strip shows `[Account limits](pipaya://settings/limits)`, extension auto-updates, safe mode and app updates (on supported devices, turn off **New version alerts** to keep checking on launch without opening the dialog; review and install from the same section) `[Advanced](pipaya://settings/advanced)`.
- A whole settings file or backup (server list, tokens): link to `[Backup](pipaya://settings/backup)`.
