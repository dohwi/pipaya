# Client extensions: packages and SDK v1

Themes, prompt commands, composer actions, status items and declarative UI ([ui.md](ui.md)) without rebuilding the app. Same on web and Tauri. Separate from server extensions (agent tools, hooks, providers; see the `pipaya-server-extensions` skill); the `server` permission connects the two.

## Using

1. Settings > **Extensions**: import a `.json` package (or install from the marketplace).
2. Review its info and permissions. Imported packages start **disabled**.
3. Enable it. Commands run like built-ins (`/review`).
4. Disabling removes its commands, actions, statuses, navbar items, subscriptions and theme, and cancels its `http` requests.

Other extensions are never disabled automatically. Re-importing the same ID stops the running copy and does not auto-run the new code (see same-ID replace below). A name clash with another extension or a built-in command makes enable fail.

Packages live in this client's `localStorage` (per install / browser origin). Settings are owned by the server (see [Settings storage](#settings-storage-and-sync)). Exported packages contain neither settings nor storage data.

## Package format

Examples: `examples/extensions/focus.json` (declarative), `session-tools.json` (code).

```json
{
  "manifest": {
    "id": "my-review",
    "name": "Review helper",
    "version": "1.0.0",
    "sdkVersion": 1,
    "description": "Adds a review draft to the composer",
    "permissions": ["commands", "composer"]
  },
  "commands": [
    { "name": "review", "description": "Code review draft", "template": "Please review this change.\n{{args}}" }
  ]
}
```

- `id`: for new packages, start with a lowercase ASCII letter and use lowercase letters and digits with single hyphens between groups (`sync`, `my-review`, max 80 characters). Marketplace IDs can start with a digit, but client manifests require a letter. Imported packages can keep dotted IDs such as `my.review`. Use `name` for the display label.
- `version`: semver (`1.0.0`, `1.0.0-beta.1`). No remote auto-update.
- `sdkVersion`: exactly `1`.
- `permissions`: only those listed below. Declarative commands also need `commands` and `composer`.
- Command names: lowercase letter first, then `[a-z0-9-]`, ≤40 chars.
- Package ≤1 MiB, code ≤512 KiB (UTF-8), ≤50 extensions.
- Unknown fields, duplicate permissions/commands and wrong types are rejected. Types: `src/lib/extensions/schema.ts`, public SDK: `src/lib/extensions/sdk.ts`.
- `code` is the body of an async function with `sdk` injected. No imports, no npm.
- `settingsScope`: `"server"` (default) or `"local"` (this device only). Secrets are stored on the server like every other
  value (`secret: true` only masks the input and keeps the value out of configuration exports), so every device of the
  server gets them. A single field can be device-only (`"device": true`): a local path, this machine's own setting.

### Korean and English (`manifest.descriptions`, `manifest.translations`)

Every text a person reads must exist in Korean and English (the rule book is `docs/i18n.md` in the app repository).
Write `name`, `description` and the settings form in one language and add the other:

- `descriptions`: `{ "en": "...", "ko": "..." }`, the whole description per language; `description` is the fallback.
- `translations`: `{ "ko": { "<text as written>": "<translation>" } }` for `name` and every settings `label`,
  `description`, `placeholder` and option `label`. Keys, option values and saved values are never translated.
- Lookup: the reader's language, its base (`pt-br` -> `pt`), English for languages other than ko/en, then the text as
  written. Limits: 10 languages, 300 entries, 2000 characters.
- A `readonly` field's value may be `{ "ko": "...", "en": "..." }`; the form shows the reader's one.
- Text the extension draws itself: read `sdk.context.language` (and the `language_changed` event) and pick from its own table.

### Settings schema (`manifest.settings`)

Up to 20 fields; the settings page renders a form and validates. Without it, the page shows a raw JSON editor. The app supplies the extension name and Back button; do not repeat them in the form.

```json
"settings": [
  { "key": "httpOrigin", "type": "string", "label": "Server", "format": "origin", "required": true, "placeholder": "http://localhost:8317" },
  { "key": "interval", "type": "number", "label": "Refresh (s)", "min": 10, "max": 600, "default": 60 },
  { "key": "compact", "type": "boolean", "label": "Compact", "default": false },
  { "key": "mode", "type": "select", "label": "Display", "default": "ring",
    "options": [{ "value": "ring", "label": "Ring" }, { "value": "text", "label": "Text" }] }
]
```

| Field | Rule |
|---|---|
| `key` | `^[a-zA-Z][a-zA-Z0-9_]{0,39}$`, unique |
| `type` | `string`, `number`, `boolean`, `select` |
| `label` | required, ≤60 |
| `description` / `placeholder` | ≤200 / ≤80 |
| `default` | must match `type` (an option for `select`, within `min`/`max` for `number`) |
| `required` | missing or empty is an error |
| `secret` | strings only; password input, excluded from configuration export, no default |
| `format` | strings only, `"origin"`: http(s) origin without path, query or credentials |
| `min` / `max` | numbers only |
| `options` | `select` only, 2–20 of `{value ≤60, label ≤60}` |
| `readonly` | shown as plain text (not an input), never edited: the extension writes it (a status line, text or `{ko,en}`); a value it wrote appears live; never validated, never saved by the form |
| `component` | PascalCase name of a component of this package (needs `ui-components`) that draws this field instead of the default control; the default control is used wherever it cannot run. See `trusted-ui.md` |
| `tab` | Optional group label, e.g. `"Connection"` or `"Display"` (1–40 characters after trimming, up to 8 distinct labels). Translate like `label`. Leave `httpOrigin` and `httpToken` ungrouped. |
| `when` | `{ "key": "mode", "equals": "advanced" }` (or a list of values): shown only while that **earlier, editable** field holds one of them. A hidden field keeps its value but is never required or an error |

Use tabs for related settings without requesting `ui-components`. Ungrouped fields stay above the tabs. A single visible group needs no tab bar. Saving includes inactive tabs; if `when` hides an edit in a grouped form, restore the field or discard that edit first. Tabs do not change storage or permissions. Older clients reject unknown manifest fields: omit `tab` if targeting those versions.

`resolveSettings(fields, raw)` → `{values, errors, ok}` is strict: fills defaults, drops undeclared keys, never coerces (`"5"` is not a number).

Behaviour:

- **Same-ID replace** keeps settings. If the old copy was running, the new one asks for no new permissions and safe mode is off, the button becomes "replace and run" and it restarts. Otherwise it is replaced disabled.
- **`configured` gate**: a fresh install with a schema cannot be enabled until the user saves settings once (defaults are prefilled, saving unchanged is enough). Already `true` when the server or a kept copy has settings for the ID, for older entries without the field, and on same-ID replace.
- **Enable is refused** while required settings are missing or invalid; same at startup.
- `sdk.settings.get()` returns validated values (declared keys only) with a schema, the stored object without one. `httpOrigin` is read from the same result.

## Settings storage and sync

Server-scope settings are stored on the connected server (`<dataDir>/extensions/<id>/settings.json`, with the time of the
write in `settings.at`); `localStorage` is a cache. The server is the source of truth: a device never wins by being offline.

| Request | Use |
|---|---|
| `GET /extensions/settings` → `{settings:{[id]:{value,updatedAt}}}` | read all at start |
| `GET /extensions/:id/settings` → `{value,updatedAt}` | read one (what an event triggers) |
| `PUT /extensions/:id/settings` `{settings, at?, origin?, keys?}` → `{value,updatedAt,applied}` | save; `at` is when the user made the change. With `keys` (≤100 names) only those keys of the stored object are replaced (a listed key missing from `settings` is removed) and every other key stays; the settings forms send the keys of the declared, non-`readonly` fields. Without it the whole object is replaced |
| `DELETE /extensions/:id` | delete (local delete proceeds on failure) |

- **Start**: before enabling anything, `GET` with a 3 s timeout; server values win and refresh the cache. On failure, start from the cache and show a non-blocking notice.
- **Save**: update locally, then `PUT` with `at`. On failure say it was saved on this browser only and retry on the next save.
- **Last write wins**: a write older than the stored `updatedAt` is refused (`applied: false`) and the newer value comes back;
  the client adopts it. An offline edit keeps its own time, so it still wins over anything older once it is uploaded.
- **Form saves keep what the form does not own**: an undeclared key, and a `readonly` value the extension wrote, survive a save. The form never sends a `readonly` field's value. A `keys` write is compared with the time of the last edit by a person, not with the extension's own `pi.settings.set`, so a status the extension wrote moments ago does not make a form save stale (`settings.at` holds `<updatedAt> <userAt>`; a file with one number reads as before).
- **Live**: `extension_settings_updated` (`{id, action, updatedAt, origin}`) arrives on every device. The writing device skips
  its own echo by `origin`, and a change older than what the device holds is ignored.
- **Device fields stay here**: only `device: true` fields are split out before the `PUT` and merged back on top of what the
  server returns. Secrets go to the server.
- **Execution is a separate choice**: `client-settings` `extensionStates` is shared, but a device may pause a package on one server. Resuming still requires approval on that device and valid settings. Pausing does not change the shared switch, stop a server package or make shared settings private.
- **Migration**: no server value but a non-empty local one → `PUT` once. A secret only this device held (versions before
  secrets went to the server) is kept and uploaded once; the old per-device switch (`pipaya.extensions.local-ids`) is dropped.
- **Delete** asks: keep settings / delete settings / cancel. Both remove the package and `pipaya.extension.storage.<id>`. "Delete settings" sends `DELETE`; "keep" stores a copy in `pipaya.extensions.kept` (≤50) restored on reinstall (server value first).
- Importing a configuration uploads the imported values to the server (it no longer pins every extension to this device).

### Unreadable entries

A stored package that no longer validates (e.g. a removed permission) is kept raw in `unreadable` and written back unchanged. It shows as an "unreadable" card with export-raw and delete. Importing the same ID replaces it and inherits its settings. Counts toward the 50 limit. A fully corrupt list is backed up once to `pipaya.extensions.v1.corrupt`.

## Themes

```json
{
  "manifest": { "id": "my-blue", "name": "Blue", "version": "1.0.0", "sdkVersion": 1, "permissions": [] },
  "theme": {
    "dark": { "--accent": "#60a5fa", "--accent-fg": "#101820", "--radius": "8px" },
    "light": { "--accent": "#2563eb", "--accent-fg": "#ffffff" }
  }
}
```

The device accent owns primary actions, links, upload and extension progress, and file, mention and split drop targets, even with a theme installed. `--primary` and its variants are not package theme tokens. `--accent` still styles focus and other neutral emphasis, and `--info` is the information/working colour (keep it blue). Check custom surfaces with all device presets in both themes, not just with the theme's `--accent`.

Reapplied on light/dark switch; later extensions in the list win on the same token. No selectors, `url()` or `var()`; for anything else use `ui-style` (see `trusted-ui.md`). Allowed tokens (`THEME_TOKENS` in `schema.ts`):

- Colors (hex `#rgb #rgba #rrggbb #rrggbbaa` or numeric `rgb()/rgba()`):
  `--bg --bg-side --bg-group --bg-elev --bg-hover --bg-active --bg-code --border --border-strong --text --text-dim --text-faint --user-bg --accent --accent-hover --accent-fg --accent-soft --info --ok --ok-fg --warn --danger --info-soft --ok-soft --warn-soft --danger-soft --scrim --lv-minimal --lv-low --lv-medium --lv-high --lv-xhigh --lv-max --mark-img --mark-file --mark-header --mark-mention --mark-mention-self --mark-mention-closed`
- Sizes (integer px, bounds in `SIZE_TOKENS`): `--radius --radius-panel --radius-sm --radius-control --radius-xs` (0–32), `--radius-pill` (0–999), `--control-h` (24–64), `--control-h-sm` (20–56), `--content-w` (480–1200), `--sidebar-w` (200–480; the default width until the user drags the sidebar's edge, a double click on the edge goes back to it; drawn within the grip's 220–560), `--fs-2xs … --fs-2xl` (8–40/48)
- Every corner of the app follows the radius tokens (the composer box is `--radius-panel` × 1.375, the server card's header `--radius` − 1, the header's tab buttons at most `--radius-pill`), so a theme with `--radius*: 0px` squares them all.
- Fonts: `--font --mono`, a family list (`"Brand Sans", Inter, sans-serif`). They change every text of the app except the pipaya logo, which is drawn from fixed outlines in its own colours (see `trusted-ui.md`). Ship the faces as `assets` with `@font-face` in `styles`.

## Language packs

`locales` adds languages to Settings > General > Language. Needs the `locales` permission; no code required. Example: `examples/extensions/lang-ja.json`.

```json
"locales": [{ "tag": "ja", "name": "日本語", "messages": { "설정": "設定", "모델 {n}개": "{n}個のモデル" } }]
```

- `tag`: lowercase BCP 47 (`ja`, `pt-br`). `ko` and `en` are built in.
- `messages`: **Korean source string → translation**. Keys match `src/lib/locales/en.ts`; keep placeholders (`{n}`) and plurals (`{n#one|other}`) as in the source. A key with a context suffix (`"선택\u0004optional"`) wins. Missing strings fall back to English, then Korean.
- Limits: 5 languages per extension, 3000 strings each, key ≤1000, translation ≤2000, name ≤60.
- Enabling uploads it with `PUT /locales/:tag` (`owner` = extension ID) so other devices on the server see it; offline it still works locally. Disabling removes it from this device only; deleting also removes the server copy it uploaded.
- Active extension packs beat server copies; among extensions, later in the list wins.

Server: `GET /locales`, `GET/PUT /locales/:tag`, `DELETE /locales/:tag?owner=`, event `locales_updated`. The client caches packs in `localStorage` (`pipaya.locales`).

## Permissions and SDK

Every SDK method returns a Promise. `await` registrations in startup code; a failed start cleans everything up.

| Permission | Methods | Scope |
|---|---|---|
| `commands` | `sdk.commands.register(spec, handler)` | ≤20 per extension; the app's built-in names (`new`, `compact`, …) and names another extension took are refused |
| `composer` | `sdk.composer.setText(text)`, `registerAction(spec, handler)` | replace the draft; ≤10 buttons |
| `ui` | `sdk.ui.registerPanel(spec, handler)`, `update(id, view, {tone}?)`, `open`, `close`, `place(id, {placement?, size?, position?})`, `remove` | own panels: modal, composer/sidebar section, side dock, floating window ([ui.md](ui.md)) |
| `status` | `sdk.status.set(id, text)`, `remove(id)` | ≤10 status items |
| `navbar` | `sdk.navbar.set(id, {label, view})`, `remove(id)` | ≤3 read-only header items |
| `http` | `sdk.http.getJson(path)` | GET JSON from the user's `httpOrigin`, no credentials |
| `network` | `sdk.net.fetch({url, method?, headers?, body?, bodyEncoding?, responseType?, timeout?})` → `{status, statusText, ok, url, headers, body}` | any public http(s) URL (addresses on this machine, the LAN or Tailscale also need `network-local`), any method (`GET HEAD POST PUT PATCH DELETE OPTIONS`) and headers; body: string as is, other values as JSON, or `bodyEncoding: "base64"` for bytes (≤4 MiB); answer `auto`/`json`/`text`/`base64` (≤8 MiB); `timeout` ≤60 s (default 30 s); 6 in flight per extension; never sends app cookies or credentials; redirects are followed by hand (≤5, each hop checked; a cross-origin redirect the browser hides is refused); CORS is the target's (otherwise use a server extension's route or method); non-2xx is returned |
| `network-local` | (with `network`) | lets `net.fetch` reach loopback, private (RFC 1918, CGNAT/Tailscale, link-local, IPv6 ULA) and local-name hosts (`localhost`, bare names, `.local`, `.lan`, `.ts.net`, …): a local model server, a NAS. Only the URL is checked, not where a public name resolves |
| `server-api` | `sdk.serverApi.request(method, path, body?)` → `{status, body}` | calls pipaya REST endpoints with the user's rights (`GET /sessions`, `PATCH /sessions/:id`, …); high-risk (can create/message sessions to run agent tools, so treat as full access); as defense in depth, client + `X-Pipaya-Extension` refuse direct calls to tokens/pairing, credentials, file/workspace/fs routes, terminals, command-guard/question answers, clearing sessions, changing chat handles or tool overrides, stream tickets, MCP, and other extensions' settings/state; token is never handed over; 30 s; ≤4 MiB; non-2xx is returned |
| `open-url` | `sdk.system.openUrl(url)` | http(s) / mailto in the system browser or a new tab; shares 5 per 10 s with `clipboard` |
| `clipboard` | `sdk.system.copy(text)` | write text (≤100,000 chars) to the clipboard |
| `http-write` | `sdk.http.requestJson(request)` | JSON read/write to `httpOrigin`, optional Bearer from own `httpToken` |
| `configuration` | `sdk.configuration.export()`, `apply(doc)`, `restore()`, `status()` | user-approved config export/import |
| `configuration-background` | `sdk.configuration.authorize/revoke/access/read/applyBackground` | ongoing access after one approval |
| `context` | `sdk.context.get()` | session ID, model, provider, running/online |
| `events` | `sdk.events.on(handler)` | event metadata only |
| `storage` | `sdk.storage.get(key)`, `set(key, value)` | per-extension JSON, ≤128,000 chars serialized |
| `notifications` | `sdk.notifications.show(text)` | in-app toast, ≤300 chars |
| `locales` | none | ship language packs |
| `system-notifications` | `sdk.notifications.send(spec)`, `status()`, `register(id, rule)`, `remove(id)` | OS / push ([notifications.md](notifications.md)) |
| `server` | `sdk.server.call(extension, method, params?, sessionId?)`, `entries({sessionId?, extension?, type?})`, `list()`, `on(handler)` | server extension methods, entries, events; 15 s per call |
| `shortcuts` | `sdk.shortcuts.register({id, label, combo?, hold?}, handler)`, `remove(id)`, `current(id)`; also `shortcuts.register` of a `ui-components` component (below) | ≤10 per extension (Worker and components together); `combo` optional (without it the shortcut starts unbound and the user gives it one in Settings); `Mod` (Ctrl/⌘) or `Alt` + one key (`Mod+Shift+K`, canonicalised, so `Shift+Mod+k` is the same combo); app shortcuts win, no combo worked by two shortcuts; never fires during IME composition or while the user records a shortcut; the user can change or clear the combo in Settings > Shortcuts (see below) |
| `dialogs` | `sdk.dialog.confirm/select/input(spec)` | modal question showing the extension name; cancel → `false` for confirm, `null` for select/input; queued one at a time |
| `session` | `sdk.session.send(text, mode?)`, `abort()` | message or stop the open chat; 5 per 10 s |
| `tools` | `sdk.tools.registerRenderer(toolName, render)`, `removeRenderer(toolName)` | render finished tool calls (read-only nodes, 80 nodes, depth 5, 24 KiB); `null`/error → default; last registration wins; ≤20 |
| `messages` | `sdk.messages.registerRenderer(entryType, render)`, `removeRenderer`, `setHeader(pattern)`, `clearHeader()` | show server-extension entries (`ctx.appendEntry`) as cards in time order (navbar nodes, 80 nodes, depth 5, 24 KiB, ≤20); no renderer → hidden. `setHeader`: if a user message's first line matches the supported pattern (≤200 characters, no lookarounds or backreferences, explicit repeat counts ≤20), group 1 becomes a header above the bubble (1 per extension) |
| `session-labels` | `sdk.sessionLabels.set({[sessionId]: {text, title?}})` | short label (≤40) before chat titles; replaces all of this extension's labels; ≤1000 |
| `account-limits` | `sdk.accountLimits.set([{id, provider, name?, plan?, status?, checkedAt?, inUse?, windows?: [{label, group?, usedPercent, windowMinutes?, resetsAt?, amount?: {used, limit, currency?}}]}])`, `sdk.accountLimits.clear()` | accounts in the app's limit strip and its sheet, one tile per `provider` beside the agent CLIs; `plan` is the reported subscription name (up to 40 characters), omitted when unknown; `usedPercent` 0-100, `resetsAt` epoch ms; `amount` for a money budget (spent and allowance, `currency` ISO 4217) shows as "$18 / $150" under the bar, a bad one is dropped (the bar stays); replaces all of this extension's accounts; ≤50 accounts, ≤12 windows each; a bad account is skipped, not the call. Keep the last set on a failed read (or send `status: "error"`), never 100% used. `inUse: true` marks the account the source works on now: first among its tile's usable accounts, with a blue frame and a "In use" badge. Cleared when the extension turns off |
| `composer-mentions` | `sdk.mentions.set([{insert, desc?, group?, keywords?, except?}])` | `@` completion; replaces the list; ≤500 |
| `slots` | `sdk.slots.set('header'\|'footer', id, {label, view})`, `remove(slot, id)` | read-only area under the header / above the composer; navbar rules, 2 per extension |
| `ui-style` | package `styles` | app-wide CSS on `[data-part]` hooks; see [trusted-ui.md](trusted-ui.md) |
| `ui-components` | package `components`, `mounts`, `replaces`; `sdk.components.setData(json)` | Svelte components run **in the app**, unsandboxed (danger notice); see [trusted-ui.md](trusted-ui.md) |
| `composer-filter` | `sdk.composerFilter.set(fn)`, `clear()` | rewrite or block text before send (`string`, `{text}`, `{cancel: reason}`, `null` = unchanged); 2 s; on error/timeout the original is sent; slash commands skip it |
| `panes` | `sdk.panes.list()`, `group()`, `read(id,{limit?})`, `focus`, `send(id,text,mode?)`, `abort`, `split(id,edge,{kind?,focus?})`, `move(id,target,edge)`, `swap(a,b)`, `resize(id,ratio)`, `leave`, `close`, `zoom(id?)`, `models()`, `configure(id,{title?,provider?,model?,thinkingLevel?})`, `compact(id,instructions?)` | read (text only) and drive the open group's chats and terminals by ID; `split` keeps focus unless `focus: true`; 30 changes per 10 s; `configure` changes only that chat (model needs `provider`, thinking level must be supported). Server-wide: `list({all: true})` every open chat/terminal, `groups()`, `openGroup(id)`, `createGroup(layout, name?)`, `setLayout(groupId, layout)`, `renameGroup`, `deleteGroup`, `full(groupId, on)`; a layout is `{type:'pane', id}` \| `{type:'split', dir:'row'\|'col', ratio?, a, b}` with 2–8 panes |
| `workspace` | `sdk.workspace.state()`, `sidebar({open?, collapsed?, width?})`, `openTab(id)`, `moveTab(id, target, 'before'\|'after')`, `openSettings(tab?)`, `closeSettings()`, `open('skills'\|'commands'\|'queue'\|'folder')`, `runCommand(name, arg?)`, `commands()` | the screen around the panes on this device; shares the 30 per 10 s limit. Built-in commands can be run, never replaced |
| none | `sdk.settings.get()`, `sdk.log(text)` | own settings, extension log |

### Shortcuts: `down`, `hold`, `up` and the user's own combos

The user can change or clear a shortcut's combo in Settings > Shortcuts, and a shortcut can ship without one: register with no `combo` and the user gives it one there ("None" until they do). The combo the extension passed is only the **default**; the user's choice survives re-registration, disable/enable and reinstall, and goes away when the extension is deleted without kept settings. `sdk.shortcuts.current(id)` (and `currentShortcut(id)` of the kit) returns the combo that works right now — read it for tooltips, not the one you passed. `""` means it has none (the user cleared it, or it shipped without one and nobody set it yet), so the extension can show "no shortcut"; `null` means there is no such shortcut. The kit's `currentShortcut(id)` is reactive: read it in markup, `$derived` or an `$effect` and it updates as soon as the user changes the combo, with no event to subscribe to. A change applies at once; a hold running on the old combo is ended (`recording`).

### The handler: `down`, `hold` and `up`

`handler(event)` gets `{ phase: "down" }` when the keys go down (auto-repeat is ignored). Registered with `hold: true`, it also gets `{ phase: "up", reason }` **exactly once per `down`**:

| `reason` | When |
|---|---|
| `release` | the key, or a modifier of the combo, came up (on macOS only the modifier arrives while ⌘ is down) |
| `blur` / `hidden` | the window lost the keyboard / the tab was hidden: the keyup will never come |
| `recording` | the user started recording a shortcut in Settings |
| `removed` | `sdk.shortcuts.remove`, or the component that registered it went away (a sandboxed extension that is disabled is stopped and hears nothing) |

One hold is active at a time; pressing another ends the first with `release`. `up` may arrive while an async `down` is still running: keep your own state. Without `hold` the handler only ever gets `down`, and a call written before `hold` existed (a handler that ignores its argument) behaves as it did.

```js
await sdk.shortcuts.register({ id: "push-to-talk", label: "Push to talk", combo: "Alt+M", hold: true }, e => {
  if (e.phase === "down") startRecording(); else stopRecording(e.reason);
});
```

A worker handler runs asynchronously, so something that needs a user gesture (the microphone, clipboard) belongs in a `ui-components` component, which is called synchronously inside the key event:

```svelte
<script>
  import { shortcuts } from "pipaya";
  // `up` makes it a hold. Returns a function that removes it; removed on its own when the component is destroyed.
  shortcuts.register({ id: "push-to-talk", label: "Push to talk", combo: "Alt+M" }, {
    down: () => start(),
    up: e => stop(e.reason),
  });
</script>
```

Needs both `ui-components` and `shortcuts` (the consent text of `shortcuts` is what tells the user keys are taken). Rules are the same as the Worker's and live in one place (`lib/extensions/shortcuts.ts`). A component mounted several times (one per pane) registers the same ID each time: they share one shortcut, every instance hears each event and decides for itself whether it is the one meant; the shortcut goes away with the last. Called during init or in an `$effect` the registration is released with the component; called later (in an event handler) keep the returned function.

Messages sent with `session`/`panes` are run by the agent, and `panes.close` ends terminal jobs; the consent text must say so.

```js
const settings = await sdk.settings.get();
await sdk.commands.register({ name: 'review', description: 'Add a review draft', args: '[target]' },
  async (arg) => { await sdk.composer.setText(`${settings.prefix || 'Please review.'}\n${arg}`); });
await sdk.composer.registerAction({ id: 'review-button', label: 'Review draft' },
  async () => { await sdk.composer.setText('Please review the current changes.'); });
await sdk.status.set('mode', 'Review helper');
await sdk.events.on(async (e) => { if (e.type === 'run_finished') await sdk.status.set('mode', e.status || 'done'); });
```

- Command spec `{name, description, args?}`, handler gets the argument string. Action spec `{id, label}`, handler gets nothing. Running a command never sends; `setText` replaces the draft and never touches attachments.
- `context.get()` → `{sessionId: string|null, model, provider, running, online, language}`.
- Events: `{type, sessionId?, at, status?, toolName?, isError?, groupId?}`. Types: `run_started`, `run_finished`, `session_created`, `session_updated`, `session_deleted`, `compaction_finished`, `question_requested`, `question_resolved`, `group_created`, `group_updated`, `group_deleted`, `extensions_updated`, `language_changed`, `turn_end`, `tool_execution_end`. `status` only on `run_finished`, `toolName`/`isError` only on `tool_execution_end`; never tool args or results. Events may repeat after reconnects; do not rely on exactly-once.
- Storage: missing key → `null`; `__proto__`, `constructor`, `prototype` are refused; deleted with the extension. `console` goes to the extension log (last 100 lines).

### Navbar

```js
await sdk.navbar.set('usage', { label: 'Usage', view: {
  type: 'stack', id: 'root', direction: 'horizontal', children: [
    { type: 'progress', id: 'main', label: 'Usage', value: 42 }] } });
```

ID: like panel IDs (`[a-z][a-z0-9-]`, ≤40); `label` ≤40 is the accessible name; ≤3 per extension, same ID replaces. Only read-only nodes: `stack`, `grid`, `text`, `badge`, `divider`, `progress`, `stat`, `icon`; 60 nodes, depth 4, 32 KiB. The slot is capped at `min(40%, 160px)` (narrow: `min(36%, 132px)`) so the title wins, and scrolls sideways.

### `icon`

```js
const icon = { viewBox: '0 0 24 24', paths: [{ d: 'M12 2 L22 22 H2 Z', fill: 'currentColor', fillRule: 'evenodd' }] };
{ type: 'icon', id: 'logo', icon, size: 'medium', label: 'Logo' }
```

- **IconSpec** `{viewBox, paths}`: `viewBox` is four finite numbers, w and h 1–512. 1–8 paths `{d ≤8192 chars of SVG path syntax, fill?: '#rrggbb'|'currentColor', fillRule?: 'nonzero'|'evenodd'}`. The host builds the `<svg>`; no raw SVG, URLs, gradients or CSS.
- **icon**: `{icon, size?: small|medium|large, label?}`; without `label` it is `aria-hidden`.

### HTTP

```js
// settings: {"httpOrigin":"http://localhost:8317"}
const data = await sdk.http.getJson('/some/path?x=1');
const res = await sdk.http.requestJson({ path: '/resource', method: 'PUT', body: { data: 1 }, headers: { 'If-Match': '"3"' } });
// { status, body: JSON | null }; non-2xx is returned, not thrown
```

- No default origin: `httpOrigin` is required and must be a bare http(s) origin. `path` starts with a single `/`; `//`, backslashes, control chars, spaces, `.`/`..` segments, fragments and schemes are refused; query is allowed.
- `getJson`: GET only, `credentials: 'omit'`, `redirect: 'error'`, no-store, no referrer. 3.5 s timeout, 2 MiB body, depth 32. Errors never include the URL. In-flight requests to the same path merge; the same path again within 2 s is refused as too frequent; ≤4 concurrent.
- `requestJson` (`http-write`): `GET|PUT|POST|DELETE`, only extra header `If-Match`, optional Bearer from the extension's own `httpToken`, 4 MiB, depth 32, 3.5 s, one request at a time per extension.
- CORS is the target server's job; there is no proxy. Requests are cancelled on disable, reload and safe mode.

### Configuration export/import

`configuration` handles `{schemaVersion:1, servers:[{name,baseUrl}], extensions:[{package,enabled,settings}], preferences:{theme?,sound?,volume?}}`. Server tokens, chats, extension storage, the calling extension itself, `secret` fields and credential-like keys are excluded (secrets hard-coded in package code cannot be removed).

`export()`, `apply(doc)`, `restore()` return `{id}` at once and open an approval dialog naming the extension; poll `status()` → `{id, state: pending|done|cancelled|error, document?, error?}`. Import: 4 MiB, validated, local backup first, servers merged (tokens kept), extensions restored disabled and unconfigured. Disabling invalidates pending approvals.

`configuration-background`: `authorize()` binds a grant to the SHA-256 of the full package and its settings; any change to code, manifest, settings, servers or tokens needs a new grant. `access()` → `{authorized}`, `read()` → `{document, fingerprint}`, `applyBackground(doc, expectedFingerprint)` refuses on fingerprint mismatch and applies only settings of existing extensions with the same package and enabled state, app preferences and the server list (replaced, keeping IDs and tokens of known URLs; secrets kept). New extensions, code or enabled-state changes need a manual `apply()`. Sync protocol, timers and conflict policy are the extension's; it only runs while the app is open.

## Isolation and limits

- Code runs in a Worker inside an opaque-origin `<iframe sandbox="allow-scripts">` (no `allow-same-origin`), talking over a dedicated `MessagePort`. Forged messages gain nothing: the host checks every call. Direct `fetch` stays blocked; network goes through `net.fetch` (`network`) so it is permission-checked, bounded and cancelled with the extension.
- Sandbox CSP blocks everything but scripts and Workers: no direct network, external scripts, images, frames or forms. A canary checks this before start; WebViews that ignore the CSP do not run code.
- Never exposed: server token, API keys, app localStorage, DOM, Tauri invoke, files, shell. Transcripts and the server's data only through `server-api`, which calls the API for the extension without giving out the token.
- Limits: start 5 s, command 10 s, SDK reply 5 s (`net.fetch` 65 s, `serverApi.request` 35 s, dialogs 10 min); heartbeat every 4 s, stopped after 5 s without a reply; 200 messages/s, 100 pending SDK requests, 20 concurrent commands; requests ≤70,000 bytes (4 MiB for configuration apply, `requestJson`, `serverApi.request`, `components.setData`, `storage.set`; 6 MiB for `net.fetch`).
- Start, Worker or timeout errors disable the extension; JS and permission errors are logged.
- A browser sandbox is not OS process isolation and guarantees no memory/CPU quota. Only run reviewed extensions. There is no fallback that runs code in the app realm.

## Recovery

- Settings > Extensions > **Safe mode** stops all extensions.
- IDs being started are recorded in `pipaya.extensions.booting`; if the page reloads mid-start (HMR included), only those are disabled next time ("start did not finish"), the rest start normally.
- If the app cannot boot: add `?extensions=off` to the web URL, or set `localStorage.setItem('pipaya.extensions.safe', '1')` in the desktop WebView devtools.

## Verification

In `client/`:

```sh
bun run check && bun run test && bun run build
```

From the repository root, run `python3 scripts/e2e-smoke.py` (requires `client/dist`) and `python3 scripts/ui-lint.py`. Browser smoke tests do not replace QA in a native Tauri WebView.

## Not supported

Signing and publisher verification, npm packages, file and shell APIs (use a server extension). HTML/CSS/components are the trusted UI (`ui-style`, `ui-components`); network is `network`; transcripts and the server's data are `server-api`. Add anything else only behind a new explicit permission.
