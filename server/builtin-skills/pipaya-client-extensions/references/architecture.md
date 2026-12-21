# Architecture and change guide

Where the client extension system (SDK v1) lives, how it runs, and what to touch when you change it. Paths are relative to the client root.

## Model

```
package JSON ─parsePackage─▶ ExtensionHost (host.svelte.ts, singleton `extensions`)
                                │ enable()
                                ▼
                     ExtensionRuntime (runtime.ts)
  app realm          ┌─────────────────────────────────────────┐
                     │ <iframe sandbox="allow-scripts"> (opaque)│
                     │   └ blob Worker: `sdk` injected, runs code│
                     └──────────────── MessagePort ─────────────┘
Worker ─rpc(method,args)─▶ runtime.receive ─▶ host.request()   (permission check here)
host ─execute(token,arg)─▶ Worker handler (command, action, panel event)
```

- Extension code never runs in the app realm: no network, DOM, token or Tauri API.
- An extension affects the screen only through validated data (manifest, theme, commands, view trees). Trusted host components render it.
- Every SDK call is permission-checked in `host.request()`, never in the Worker.

## Extension points

| Contribution | Made with | Where it shows | Limit | Source |
|---|---|---|---|---|
| Template command | package `commands[]` | `/` menu | 20 | `host.registerCommand`, `lib/commands.ts` |
| Code command | `sdk.commands.register` | `/` menu | 20 per extension | same |
| Composer action | `sdk.composer.registerAction` | button row under the composer | 10 | `Composer.svelte` |
| Panel | `sdk.ui.registerPanel` | launcher → modal `<dialog>` | 10 per extension (`MAX_PANELS`) | `extensions/ExtensionPanels.svelte` |
| Composer widget | panel with `placement:'composer'` | collapsible box above the composer | counts toward the 10 | `ExtensionPanels placement="composer"` |
| Sidebar section | panel with `placement:'sidebar'` | collapsible box at the sidebar bottom | counts toward the 10 | `ExtensionPanels placement="sidebar"` |
| Side dock | panel with `placement:'side'` | dock right of the panes (`App.svelte` `.work`) | counts toward the 10 | `extensions/ExtensionDock.svelte` |
| Floating window | panel with `placement:'floating'` | non-modal window over the app | counts toward the 10 | `extensions/ExtensionFloating.svelte` |
| Navbar item | `sdk.navbar.set` | header right slot | 3, read-only nodes | `extensions/NavbarItems.svelte`, `Header.svelte` |
| Status chip | `sdk.status.set` | `StatusLine` | 10, 120 chars | `StatusLine.svelte` |
| Theme | package `theme` | `:root` CSS variables | token whitelist | `host.applyThemes` |
| Toast | `sdk.notifications.show` | toast | 5 per 10 s, 300 chars | `HostAdapter.notify` |
| Server bridge | `sdk.server.*` | `Api.callServerExtension`, `store.emitServer` | `server` | `host.svelte.ts` `emitServer` |
| Entry card | `sdk.messages.*` | `EntryCard.svelte` in `MessageList` | `messages`, 20 | `messageRendererFor` |
| Server extension page | `pi.ui.setPanel` (server) | `ServerDetail.svelte` renders `lib/server-panel.ts` (localize + `parseView`) through `ExtensionSurface`; live via `lib/server-extension-feed.svelte.ts` (events of every saved server) | the client's `UI_LIMITS` | `extensions-page`, server `extension-page` |
| Own page in Settings (Svelte) | `replaces["extension.settings"]`, `mounts` slot `extension.page.top`, a field's `component` | `InstalledDetail` / `ServerDetail` / `SettingsForm`, owners only (`OWNED_PAGE_NAMES`) | `ui-components` | `extensions-host` ("own page") |
| Server extension's own Svelte page | `pipaya.components/mounts/replaces` (server package.json) | `lib/extensions/own-ui*.ts`, `ServerDetail` consent notice; sources `GET /server-extensions/:name/ui` | per-device agreement bound to the sources' hash | `extensions-own-ui`, `extensions-page`, server `extension-page` |
| Header/footer slot | `sdk.slots.*` | `ExtensionSlot.svelte` (`Header`, `Pane`) | `slots`, 2 | `slots` |
| Account limits | `sdk.accountLimits.*` | `limits/LimitStrip.svelte` (`Header`, phone `Sidebar`), `LimitSheet.svelte` | `limitSets`, 50 accounts | `account-limits` |
| Pre-send filter | `sdk.composerFilter.*` | `Composer.svelte` submit | `composer-filter`, 2 s | `filterComposer` |
| Shortcut | `sdk.shortcuts.*`, or `shortcuts` of the `pipaya` kit in a component | `lib/actions.ts` `onShortcut` (after app shortcuts); editable list in `Shortcuts.svelte` | `shortcuts`, 10 per extension | `shortcutFor`, `pressShortcut`/`releaseShortcut`, `shortcutList`, `setShortcutCombo`/`resetShortcutCombo(s)`, `registerComponentShortcut`; rules in `lib/extensions/shortcuts.ts` |
| Dialog | `sdk.dialog.*` | `ExtensionDialog.svelte` | `dialogs`, one at a time | `store.askExtension` |
| Session control | `sdk.session.*` | `HostAdapter.session` | `session`, 5 per 10 s | `limitSession` |
| Pane control | `sdk.panes.*` | `HostAdapter.panes` (`extensions/panes.ts`, layouts checked by `layout-spec.ts`) | `panes`, 30 changes per 10 s | `limitPanes` |
| Workspace | `sdk.workspace.*` | `HostAdapter.workspace` (`extensions/workspace.ts`, names in `workspace-spec.ts`) | `workspace`, shares the pane limit | `limitPanes` |
| Tool renderer | `sdk.tools.registerRenderer` | `ToolCard.svelte` | `tools`, 20 | `rendererFor` |
| System notification | `sdk.notifications.send/status/register/remove` | OS, FCM | `system-notifications`, 5 server rules | [notifications.md](notifications.md) |
| Settings form | manifest `settings` | Settings > Extensions > detail page | 20 fields | `extensions/SettingsForm.svelte` |
| Approval | `sdk.configuration.*` | modal | one at a time | `extensions/ExtensionApproval.svelte`, `store.confirmExtension` |

Global limits: 50 extensions, 1 MiB package, 512 KiB code, 16,000-char settings JSON, 128,000-char storage (`MAX_STORAGE`), 100 log lines.

> Trusted UI (`ui-style`, `ui-components`) is the one place extension code runs in the app realm: `lib/extensions/{components,kit,style}.ts`, `extensions/ExtensionMount|ExtensionPart.svelte`, `host.installUi/mountsIn/replacementFor`. Details: [trusted-ui.md](trusted-ui.md). Cleanup by owner covers its styles, mounts, replacements and data.

## Code map

`src/lib/extensions/`

| File | Role |
|---|---|
| `schema.ts` | `parsePackage` (strict), `PERMISSIONS`, `THEME_TOKENS`, `resolveSettings`, `fillSettingDefaults` |
| `ui.ts` | node types, `UI_LIMITS`, `NODE_KEYS`, `parseView`, `parsePanelSpec`, `validateUIEvent` |
| `navbar.ts` | navbar item validation, `NAVBAR_NODE_TYPES` |
| `shortcuts.ts` | the one set of shortcut rules (combo form, limit, clashes, IME, keyup matching) shared by the Worker and component paths; `ComponentHandlerSet` |
| `sdk.ts` | public types for extension authors (`ExtensionSDK`, ...) |
| `runtime.ts` | sandbox iframe + Worker source, heartbeat, message and time limits |
| `host.svelte.ts` | `ExtensionHost`: install, enable, cleanup, settings sync, `request()` dispatcher, panel/navbar/status state |
| `device-choice.ts` / `source.ts` | Device-local pause and the shared controls for the open host and idle server editors (`server-store.ts`) |
| `labels.ts` | `permissionLabels` (consent text per permission; the type forces one for each) |
| `http.ts` / `transport.ts` / `net.ts` | `http` (GET JSON) / `http-write` / `network` (`NetClient`, public URLs; `network-local` for this machine/LAN/tailnet, see `local-address.ts`) |
| `configuration.ts` / `fingerprint.ts` | config export/import/backup/approval; canonical JSON + SHA-256 |
| `marketplace.ts` | catalog parsing and install (`DEFAULT_MARKETPLACE_URL`): all channels read `index.json`; `../extension-updates.svelte.ts` selects newer pinned `previews` per extension from device-local `pipaya.marketplace.previews`. Package and permission checks are unchanged |
| `panes.ts` | `paneAdapter` for `sdk.panes` |
| `layout-spec.ts` | `parseLayout`: an extension's layout tree, validated (no app imports, so the host can use it) |
| `workspace.ts` / `workspace-spec.ts` | `workspaceAdapter` for `sdk.workspace` / the settings tabs and dialogs it accepts |

`src/components/extensions/`: `Extensions.svelte` (Settings > Extensions tab), `ExtensionPanels` (launcher, panel modal, composer widgets), `ExtensionSurface` (draft values, event queue of 20), `ExtensionView` (recursive node renderer), `ExtensionIcon`, `SettingsForm`, `PermissionList`, `ExtensionRow`, `ExtensionPage`, `InstalledDetail`, `ServerDetail`, `Marketplace`, `ImportDialogs`, `RemoveExtensionConfirm`, `UnreadableCard`, `ExtensionApproval`, `ExtensionDialog`, `EntryCard`, `ExtensionSlot`, `NavbarItems`, `ExtensionDock` (side panels), `ExtensionFloating` (floating panels).

Wiring: `App.svelte` (`extensions.init(adapter)`), `Header.svelte`, `Composer.svelte`, `StatusLine.svelte`, `lib/commands.ts`, `lib/store.svelte.ts` (`extensions.emit`, `applyThemes`, `confirmExtension`), `Settings.svelte`, `Backup.svelte`, `lib/api.ts`.

Server: `server/src/extension-settings.ts`, `server/src/routes/extension-settings-routes.ts`. The extension ID rule exists twice: client `schema.ts` `ID` and server `EXTENSION_ID_PATTERN`. Change both; a server test compares them.

Tests: `client/tests/extensions-*.test.ts`, `server/test/extension-settings.test.ts`.

## Lifecycle

1. `install(pkg)`: `parsePackage`, add **disabled** to the open server's list (synced to every device of that server). With a settings schema, defaults are filled and a fresh install has `configured=false` until its first save, unless the server already holds settings for the id.
   `extensionStates` records the shared switch, **not** consent to execute. `followStates` can skip first save on a synced install, but never validation, safe mode, a local pause or device approval.
2. `enable(id)` checks safe mode and settings. When following the server, an explicit enable starts the package and approves it here on success. When paused, it changes only the server switch. `resume` requires existing approval or an eligible update: no new permissions, and for in-app UI a device opt-in to trust updates (`approvals.ts`).
3. `start(id)`: `cleanup` → bump generation → register template commands → `ExtensionRuntime.start` (5 s) → `state:'active'` → apply themes. Async steps check the generation (`current()`) so stale replies cannot reach a new instance.
4. On failure `failure()`: `enabled=false`, `state:'error'`, `cleanup`, toast.
5. `cleanup(id)` removes everything the owner registered: commands, actions, statuses, panels, navbar, subscriptions, HTTP, approvals. **A new contribution kind must be added here.** `disable`, `remove`, `setSafeMode` all go through it and never touch other extensions.
6. Durable notification rules are not removed by `cleanup` (they must outlive the app). They are revoked on shared disable, failure, safe mode, replacement of a non-paused package and delete; `notification-rules.ts` retries offline.
7. **Pause here** in `InstalledDetail` stops this owner locally, not its server-side rules or settings sync. It survives reconnects, same-id updates and reinstalls. **Follow server** removes only the local veto and rechecks the current switch and approval; it never approves code. The background configuration API sees the shared switch, not a pause, and restarts only active packages after changes. A storage write failure leaves the previous choice in place.

### localStorage keys

| Key | Holds |
|---|---|
| `pipaya.extensions.v1.<serverId>` | cached list (package, local `enabled`, optional shared `serverEnabled`, settings, configured) + raw unreadable entries |
| `pipaya.extensions.paused.` + `JSON.stringify([serverId, id])` | present = paused on this device; absent = follow server. Not part of a package, settings sync or configuration export |
| `pipaya.extensions.device.v1` (`.corrupt`) | old device-only list: folded into the open server's list once at start, then removed |
| `pipaya.extensions.safe`, `.booting`, `.kept`, `.v1.corrupt` | safe mode, IDs mid-start, settings kept on delete, corrupt backup |
| `pipaya.extension.storage.<id>` | `sdk.storage` |
| `pipaya.extensions.pending.<serverId>` | `{ <id>: { at, dirty } }`: the time of a local edit that has not reached the server |
| `pipaya.extensions.configuration-backup(-at)`, `.background-grant.<id>` | import backup, background grant |

## User-chosen combos

A shortcut's `combo` is its default; what works is `shortcutCombo(s)`: the user's override (`pipaya.extensions.shortcut-keys`, `{ "<extension id>:<shortcut id>": combo | "" }`, device-local like `pipaya.keys`) else the default. `combo` may be null (shipped unbound, or the user cleared it). `setShortcutCombo` (Settings > Shortcuts) validates the same rules as a registration, refuses app-bound combos and combos another shortcut works with (freeing the previous holder instead, except within one extension), and writes the override; `remove(..., { keepSettings: false })` drops an extension's overrides. `sdk.shortcuts.current(id)` / the kit's `currentShortcut(id)` read the working combo (`""` = none right now, `null` = no such shortcut); the kit's is a getter over `$state`, so a component's `$derived`/markup follows a change at once.

## Hold shortcuts

`onShortcut` (keydown) → `extensions.pressShortcut` (remembers a `hold` as `heldShortcut`, sends `{phase:"down"}`). The hold ends through `extensions.releaseShortcut(reason)`, which sends exactly one `{phase:"up", reason}` and forgets it. Every route that can end a key goes there: `onShortcutUpCapture` (capture-phase keyup of the key or a modifier of the combo, so a terminal or field cannot swallow it), `resetKeyboard` (window blur), `settleOnHide`/`pagehide` (`hidden`), `Shortcuts.svelte` `start` (`recording`), `shortcuts.remove` and `cleanup` (`removed`). Worker shortcuts are delivered through `runtime.execute(token, event)`; component shortcuts through a `ComponentHandlerSet` (synchronous, so a user-gesture API works). `onShortcut` ignores keys while `recordingKey` is set, during IME composition (`isComposing` / keyCode 229), and for app-bound combos, so extensions never see them. A new way a keyup can be lost must call `endExtensionHold`.

## Server API

| Request | Use |
|---|---|
| `GET /extensions/settings` | all settings `{settings:{[id]:{value,updatedAt}}}` |
| `GET /extensions/:id/settings` | one extension's `{value,updatedAt}` |
| `PUT /extensions/:id/settings` | save `{settings, at?, origin?}` (≤16,000 chars, ≤100 extensions) → `{value,updatedAt,applied}` |
| `DELETE /extensions/:id` | delete settings |

Stored at `<dataDir>/extensions/<id>/settings.json`, with the write time in `settings.at` next to it (a file from before that
keeps its mtime). Last write wins by that time, so a stale offline edit cannot overwrite a newer value. Saving emits SSE
`extension_settings_updated` (`{id, action, updatedAt, origin}`), which every device uses to fetch just that one id; the
writing device skips its own echo by `origin`. The client reads with a 3 s timeout at start and falls back to its
localStorage cache. `InstalledDetail` shows the storage scope before saving: `settingsScope: "local"` keeps the entire
object here. Otherwise values (including `secret: true`) are stored on the server except for fields marked `device: true`.
`secret` masks input and excludes it from configuration exports; combining it with `device: true` is unsupported.
Pausing execution does not change storage scope, migrate secrets or erase settings.

## Change checklists

Finish tests and docs in the same change.

**A. New SDK method**: `sdk.ts` type → `sdk` object in the `runtime.ts` Worker source → `case` in `host.request()` (first `this.require(id, permission)`, then validate arg count and types). If it registers something, release it in `cleanup()` and cap it with a constant. Large payloads: check the request size exceptions in `runtime.ts` (default 70,000 bytes). Test in `extensions-host.test.ts` (denied, bad args, cleanup); update the permission table in [sdk.md](sdk.md).

**B. New permission**: `PERMISSIONS` in `schema.ts` → `permissionLabels` in `labels.ts` → tests → [sdk.md](sdk.md). Never widen an existing permission. Old clients keep packages with unknown permissions as `unreadable` (not deleted); keep that.

**C. New UI node**: `ui.ts` (interface, `UINode` union, `NODE_KEYS`, `parseNode` case with length caps, `UI_LIMITS`) → `ExtensionView.svelte` (render + token-only styles; for interactive nodes extend `validateUIEvent`) → decide on `NAVBAR_NODE_TYPES` → `extensions-ui.test.ts` (valid, invalid, limits, duplicate IDs) → [ui.md](ui.md) tables.

**D. New contribution kind**: host state (`$state.raw`) + `cleanup()` + validator and limits + render component + placement in the app + permission + the table above.

**E. New manifest or package field**: allowed keys in `parsePackage` (unknown keys are rejected) → what `configuration.ts` exports → same-ID replace behaviour → [sdk.md](sdk.md).

**F. Settings screen**: safe mode and unreadable-entry cards are recovery paths; keep them reachable.

## Invariants

1. Data only: no HTML, CSS, URLs, functions, class names or event attributes from an extension.
2. Validate on the host: reject unknown keys, cap lengths and counts, return fresh copies.
3. Check permissions on the host; consent text says exactly what becomes possible.
4. Never disable or touch other extensions. A reinstall starts disabled (exception: same-ID replace with no new permissions restarts at once).
5. Never hand credentials to an extension: server token, app localStorage. Server data (transcripts included) is reachable only through `server-api`, which makes the call for the extension.
6. Keep recovery paths: safe mode, `?extensions=off`, boot-interruption detection, unreadable entries.
7. The app always shows the source (extension name) so an extension cannot pose as an app dialog. UI copy is Korean source strings through `t()`/`msg()` (`src/lib/i18n.ts`); add English to `src/lib/locales/en.ts` (`node scripts/extract-i18n.cjs` checks).

## Verify

```sh
cd client && bun run check && bun run test && bun run build
cd ../server && bun test test/extension-settings.test.ts
```

Browser QA: [sdk.md](sdk.md#verification). After a visible change, look at it on the dev server (`bun run dev`, `0.0.0.0:1420`) at 1280 and 390 px, dark and light.
