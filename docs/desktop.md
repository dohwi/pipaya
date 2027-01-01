# Desktop app and its bundled server

The desktop app is a Tauri shell (`client/src-tauri/`) around the web client. It carries its own copy of the server, the **sidecar**, so it works without a separate install. Mobile builds have no sidecar.

Windows builds keep the executable and installer names stable. Native Bun builds embed the channel icon and `Pipaya Server` or `Pipaya Canary Server` in the sidecar, including when it runs as a helper. Tauri windows use the channel’s 32px PNG independently of the executable’s multi-size ICO. Task Manager controls grouping; the server and WebView2 may appear separately.

The chat file menu can reveal a verified item in the system file manager only in a desktop window using its own bundled server. A remote connection never supplies paths to the OS opener.

Session file downloads use `src-tauri/src/download.rs`. The native dialog selects the destination; the webview only gets a handle for that download. Chunks go to a temporary file. On desktop a completed download replaces the chosen path atomically; mobile document providers receive one copy after the transfer. Cancelling or failing the transfer drops the temporary file.

## Files

| File | Role |
|---|---|
| `src-tauri/src/lib.rs` | App setup, windows, and `local_server`: starting and stopping the sidecar |
| `src-tauri/src/tray.rs`, `tray_core.rs` | Tray icon and its state colour, start at login, hide on close (Windows, macOS). `tray_core.rs` has no OS crates: `rustc --test` runs its tests on Linux |
| `scripts/prepare-desktop.ts` | Runs before `tauri dev` / `tauri build`; skips mobile |
| `scripts/build-sidecar.ts` | Compiles the server to `src-tauri/binaries/pipaya-server-<target triple>` |
| `scripts/windowless-sidecar.ts` | Marks the Windows binary as a GUI program so no console opens |
| `scripts/release-config.ts` | Generates the release and canary Tauri config in CI |
| `src-tauri/installer-hooks.nsh` | Windows installer hooks |
| `src/lib/updater.svelte.ts` | Update flow |

Paths are relative to `client/`.

## Update prompts

Checking on launch and showing a new-version dialog are separate device preferences. If the desktop check finishes in the background, the dialog waits until the main window is both visible and focused. This keeps the dialog from taking focus in a hidden or minimized webview. Silent or dismissed offers stay in Advanced settings. Only a completed check can report that the app is up to date. Installation requires confirmation even when the offer was opened from settings. If installation fails, checking again fetches a fresh offer without installing it. If only relaunch fails, the app asks for a manual restart instead of offering another installation.

After an upgrade, the Windows, macOS and Android main window shows the installed build’s notes once, independently of checking for newer versions. It waits for focus and for other dialogs to close. Each channel remembers the highest version shown on this device. A fresh install silently records its first version; a saved server identifies an existing installation upgrading from before this feature. The notes are bundled, so they need neither a connection nor the wiki. **All changes** opens the exact GitHub comparison in a browser.

## Starting the server

The page calls the `local_server` command. When the app starts hidden at login, the native side calls it.

1. If the sidecar is already running, its address is returned.
2. The bind address comes from `server-bind.json`, then `PIPAYA_APP_HOST`, then `127.0.0.1`.
3. The port comes from the same file, then `PIPAYA_APP_PORT`, then the default (stable 8788, canary 8789). If none is free, any free port is used.
4. The sidecar starts with `PIPAYA_HOST`, `PIPAYA_PORT`, `PIPAYA_DATA_DIR` (`<app local data>/server`) and `PIPAYA_WORKSPACE` (the home folder). Its output is discarded.
5. The app waits up to **20 seconds** for the port, then reads the token from the data folder.

Slow work at server startup can therefore make the app report "server did not start in time". Run it after the server listens.

Changing the address in the settings restarts the sidecar. If the new address fails, the old setting is restored.

## Stopping it

- The `lifecycle` lock keeps start, restart and stop from overlapping. After exit begins, a late request cannot start the server again.
- A normal exit stops the sidecar in `RunEvent::Exit`.
- The Windows updater skips that event. `StopOnExit`, a Tauri resource, stops the sidecar instead, before the installer replaces the file. Without it the running `.exe` stays locked and the update fails.
- CLI adapters and bridge helpers run from the same `.exe` and can outlive the app. The installer hooks end the ones started from this install folder.
- A server started outside the app, such as by a boot task, may not let the installer stop it. The installer then renames the running file to `pipaya-server.exe.<n>.old` and installs next to it. That server keeps running the old version until it is restarted, and a later install deletes the `.old` file. The uninstaller stops with an error instead.
- Running a newer setup by hand offers "uninstall before installing" first, which runs the **installed** version's uninstaller and so stops at such a server. Choose not to uninstall, or stop the server first. In-app updates skip that page.
- If the app crashes or is killed, its server stops by itself. The app holds the other end of the server's stdin and sets `PIPAYA_EXIT_ON_STDIN_END=1`, so the server sees the pipe close.
- The in-app desktop updater checks the sidecar started by this process, even when a remote server is selected. `GET /server/update` computes a fresh `restartBlocker` after the release lookup: live work (including background shells and questions), active goals or open terminals prevent installation. Schedules stay in the database. An in-flight dispatch or an enabled slot due within 30 seconds also blocks the update without moving the slot.
- Download and installation are separate. Before installing, the main window asks detached chats to prepare, rechecks the sidecar (including rewinds, imports and forks), verifies message drafts and attachments, and checks for active sends and unsaved workspace files. Save or discard file edits before installation. Settings forms held only in memory are not saved by this check. A failed check stops the update; retry after resolving it. These checks are snapshots, not a lock against new requests. Manual installers and forced exits bypass them.
- The app **terminates** the sidecar, so the server gets no chance to shut down cleanly. Anything that must survive has to be stored already; interrupted runs are finalized at the next start.

## Tray (Windows, macOS)

- Closing the main window (its button, or ⌘W in the Mac app) hides it. The app and server keep running.
- On macOS a full screen window leaves full screen first and is hidden when AppKit reports the animation over (`FullscreenHide` in `tray_core.rs`): hidden earlier, it would leave a black Space.
- A click on the icon opens the window; a right click opens the menu.
- The icon is the Android notification silhouette, painted natively. The page sends the most urgent `Activity` over all connected servers (`src/lib/tray.ts`): asking orange, failed red, done green, working blue. Idle follows the menu bar or taskbar (black or white). Counts are in the tooltip. Windows refuses changes while there is no taskbar, so a refused one is repeated natively.
- **Tray icon** in Settings (device setting `tray`) removes it. The page owns the setting; a `tray-hidden` file in the app data folder tells the next start. Without the icon, closing the window still hides it on macOS, where the Dock opens it again. On Windows nothing else could, so closing follows the normal exit path. "Start in Background at Login" is in the icon's menu: show the icon to change it.
- `backgroundThrottling` is `throttle` for the main window: by default macOS suspends a page hidden for some minutes, and the icon would stop changing. WebKit has this switch from macOS 14; on older versions the icon can lag until the window is opened.
- **Quit ... and Stop Server** shows the window first, because the page asks for confirmation when work is running.
- **Start in Background at Login** starts the app with `--background`: no window, server on. If the server fails, or there is no tray icon on Windows, the window is shown, so a hidden app is never unreachable.
- Only one instance runs; starting the app again shows the existing window. On Windows `--background` only hides a cold start, so a pinned taskbar shortcut that repeats the login arguments can still reopen the window.

Linux has no tray: closing the window follows the normal exit path. Only one instance runs there too, as long as there is a D-Bus session bus. Without one, the second server still refuses the data folder ([database.md](database.md#one-server-per-database)).

## Android notifications

On resume, the WebView first polls the native push plugin for a notification tap. Until that poll and any resulting navigation finish, the previous chat cannot be acknowledged. The plugin remembers recently captured notification IDs across activity recreation in the same process. FCM can deliver a silent withdrawal out of order: when the server supplies a cutoff, compare it with the event time of the current notification under that session tag before clearing it. Older servers send no cutoff.

## Microphone access

Voice input and audio attachments open the microphone only on a recording action. Settings → Input reads
`navigator.permissions` without opening a stream and refreshes when focus returns. It never grants permission.
The installed Windows app handles a WebView2 microphone request from the focused bundled main or conversation
window with a native pipaya dialog. Only explicit approval can allow access. WebView2 stores a remembered
decision in the current profile, not in synced settings. When the dialog takes focus from a held microphone
button or shortcut, explicit approval starts a toggle recording instead; unrelated focus loss still cancels the hold.
Ask again clears only this origin's microphone decision
for future recordings; it does not stop an active stream. OS privacy controls still apply. Development servers,
other platforms and runtimes without the required request metadata keep their platform prompt.

## Canary

Canary has its own identifier, data folder, port, link scheme and update feed, and on Windows its own sidecar name (`pipaya-canary-server.exe`). When you change a sidecar name or path, check `lib.rs`, `build-sidecar.ts`, `release-config.ts` and the installer hooks together. See [canary.md](canary.md).

## Developing

```sh
cd client
bun run tauri dev                          # builds the sidecar first
SKIP_EXISTING_SIDECAR=1 bun run tauri dev  # reuses the existing sidecar
```

With `SKIP_EXISTING_SIDECAR`, server changes are **not** included. For most work, run the server and the web client separately; use the desktop app for native behavior.

- Test start, close to tray, quit and restart on the real OS. For Windows changes, also install an update over a running app.
- `scripts/check-windows-sidecar.py` and `scripts/check-windows-installer.py` check the packaged Windows build.
- New native processes on Windows need `creation_flags(0x0800_0000)`; server processes need `windowsHide: true`.
