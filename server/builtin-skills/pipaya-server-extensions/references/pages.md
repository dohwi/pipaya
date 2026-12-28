# Showing live state on the extension's page (`pi.ui`)

A `readonly` field in `pipaya.settings` is for a value that really is a setting. A status ("connected 3 min ago", a last error, a button that runs something now) does not belong in the settings object: every write would fire `onChange` and a form save would write it back. Give the page its own tree instead. It is held by the host (not stored), served as `panel` in `GET /server-extensions`, shown in Settings → Extensions above "Extension settings", and pushed to open clients at once.

```ts
export default (pi) => {
  if (typeof pi.ui?.setPanel !== "function") return fallbackToReadonlyField(pi);   // an older app: no pi.ui
  const show = (s) => pi.ui.setPanel({
    type: "card", id: "status", title: { ko: "동기화", en: "Sync" }, children: [
      { type: "badge", id: "state", text: s.ok ? { ko: "연결됨", en: "Connected" } : { ko: "끊김", en: "Offline" }, tone: s.ok ? "success" : "danger" },
      { type: "stat", id: "items", label: { ko: "가져온 항목", en: "Items" }, value: String(s.items) },
      ...(s.error ? [{ type: "alert", id: "err", tone: "danger", text: s.error }] : []),
      { type: "button", id: "sync", label: { ko: "지금 동기화", en: "Sync now" }, disabled: s.busy },
    ],
  });
  pi.ui.onEvent(async (e) => { if (e.type === "action" && e.id === "sync") await runSync(); });
  show(initial);                     // call setPanel again whenever the state changes; `null` removes the page
};
```

| Member | What it does |
|---|---|
| `pi.ui` | absent on a server older than this feature. **Detect it with `typeof pi.ui?.setPanel === "function"`** and fall back to the old way |
| `pi.ui.setPanel(node \| null)` | sets the page (one tree, replacing the last), `null` removes it. Throws on a bad tree. An identical tree is not pushed again. A reload clears it: set it again when the extension starts |
| `pi.ui.features` | additions to the node format this app understands (`list.tone`: a list row takes `tone`; `alert.inlineIcon`: an alert can use `inlineIcon` (`lock`, `check`, `info`, `alert`)). An older app refuses the whole page over one unknown field, so send an addition only when it is listed here (`pi.ui.features?.includes("list.tone")`) |
| `pi.ui.onEvent(handler)` | one handler for what the user does: `{type:"action", id}` (a button), `{type:"change", id, value}` (a field), `{type:"submit", id, values}` (a form). The server checks it against the current page first (the node must exist, be of the right kind and not disabled). If the handler throws, the page displays an error |

The tree is the client's declarative UI (`pipaya-client-extensions`, `references/ui.md`): `stack grid card tabs form text badge divider code alert progress stat table list button input textarea select checkbox`; `icon` too. Limits are the client's: 200 nodes, 8 levels, 60 KB of JSON, ids `[a-z][a-z0-9-]{0,39}` unique in the tree. The server checks the shape and size when you call `setPanel`; the client validates every node again and shows nothing when it refuses one (for example a node type from a newer server). Every text (`text`, `title`, `label`, `description`, table cells, list titles, ...) is a string or `{ "ko": "...", "en": "..." }`; a plain string is also looked up in `pipaya.translations`. Values of fields and options are data and are not translated. No HTML, URLs or styles: it is data only and needs no consent.

Live: `GET /server-extensions` has `panel`; a change is the live-only event `extension_panel_updated` (`{extension, panel}`, `panel` null when removed); the client posts events to `POST /server-extensions/:extension/panel/event` `{event}`. A page that must draw more than the nodes can (a slider, an editor) uses the client half, below.

## A richer page: Svelte without a client half (`pipaya.components`)

A pure server extension can carry Svelte for its own settings page, no client companion needed. In `package.json`:

```json
"pipaya": {
  "settings": [{ "key": "interval", "type": "number", "label": "Interval", "min": 1, "max": 60, "component": "Slider" }],
  "components": { "Slider": "ui/Slider.svelte", "Banner": "ui/Banner.svelte", "Section": "ui/Section.svelte" },
  "mounts": [{ "slot": "extension.page.top", "component": "Banner" }],
  "replaces": { "extension.settings": "Section" }
}
```

`components` maps a PascalCase name to a `.svelte` file inside the folder (≤20, ≤64 KB each; a missing or oversized file is left out). The server lists the names and mounts as `ui` in `GET /server-extensions` and serves the sources at `GET /server-extensions/:extension/ui`. The reach is the extension's own page only: `mounts` accepts just the slot `extension.page.top`, `replaces` just the part `extension.settings`, and a settings field names a component with `"component"`; anything else is dropped by the server and refused by the client. Components are written like those of a client `ui-components` package (the `pipaya` kit, props `{ id, extension, serverId, settings, fields, panel, disabled, save(partial), call(method, params), fallback }`; a field component gets `{ field, value, onchange, disabled, settings, error, fallback }`; see `pipaya-client-extensions`, `references/trusted-ui.md`). `call` and `save` go to the server the page is shown for, even if another server is active. A runnable example is `examples/extensions/page-demo/`.

It runs in the app itself with full access, so **nothing runs until the user allows it on that device**, for exactly this code (the agreement is the SHA-256 of the components, mounts and part; changed code asks again; one agreement per server and extension; safe mode runs none of it). Turn on **Use custom settings page** near the top of the extension’s page to review the warning. Only explicit confirmation grants access. Switching it off revokes consent immediately. Until then, and when a component throws, the declarative page and the generic form are shown, so keep the essentials there. An older app ignores `pipaya.components` (the keys are unknown to it): detect nothing, just keep the declarative fallback.

## A richer page: Svelte from the client half

A server extension with `pipaya.companion` (and the client package, `pipaya.client`) can draw its own page with Svelte, using the client extension's `ui-components` (the user consents to that when installing it). Only the extension that owns the page can: the client extension named in `pipaya.companion`, never another one. The page then gets `extension.settings` (the whole settings section, with the generic form as `fallback`), `extension.page.top` (a block above the sections), and any settings field can name `"component": "Slider"` in `pipaya.settings` to draw just that one field. Props, `save(partial)` and `call(method, params)` are in `pipaya-client-extensions`, `references/trusted-ui.md`. It runs only when the client half is installed and on, and only on the server that is open in the app; elsewhere (and in safe mode, or on an older app, or if a component throws) the declarative page and the generic form are shown, so keep the essentials there.
