# Trusted UI: styles, mounted components, replaced parts

Two opt-in permissions let a package change the app itself. Both run **in the application realm**, not in the sandbox, so the consent dialog shows a danger notice for `ui-components` and the package only starts once the user enabled it on this device. Safe mode and `?extensions=off` turn all of it off.

| Permission | Package field | What it does |
|---|---|---|
| `ui-style` | `styles` (CSS, ≤64KB) | App-wide stylesheet. No `</style>`, no `@import`. |
| `ui-components` | `components` (name → Svelte 5 source, ≤20, ≤64KB each), `mounts`, `replaces` | Compiled by the app (`lib/extensions/components.ts`) and mounted like built-in components. |
| either | `assets` (file name → base64 `data:` URL, ≤40 files, ≤768KB total) | Design files: `image/png jpeg webp gif avif svg+xml`, `font/woff2 woff ttf otf`. |

A whole package is at most 1 MiB. A design pack is one package: `theme` for the tokens, `styles` for the rest, `assets` for its images and fonts, `components` for anything new.

## Styles
Target `[data-part="..."]` (`STYLE_PARTS` in `schema.ts`): `app, sidebar, sidebar.bottom, rail, header, header.title, tabbar, pane, messages, message.user, message.user.bubble, message.assistant, tool, welcome, sessions, composer, composer.box, composer.bar, composer.recording, statusline, toasts, palette, modal, dock, floating`. `message.user` is the whole row (it spans the column); paint the sent bubble through `message.user.bubble`. Internal class names are not a contract. The host raises each rule's specificity (`style.ts`), so a plain `[data-part="header"] { ... }` beats the app's scoped rules without `!important`. Override design tokens with `:root { --accent: ... }` (not raised). Files from `assets` are referenced as `asset("name")`, which becomes `url("data:...")`; naming a file the package does not carry is refused at install:

```css
@font-face { font-family: "Brand"; src: asset("brand.woff2") format("woff2"); }
:root { --font: "Brand", sans-serif; }
[data-part="header.title"] { padding-left: 24px; background: asset("sun.svg") no-repeat left center / 16px; }
```

## The pipaya logo is not yours to change
The mark and the "pipaya" wordmark (sidebar, folded rail, empty and welcome screens, the connect screen) are drawn in a closed shadow root from fixed outlines and brand colours (`lib/pipaya-logo.ts`): no theme token (`--mono`, `--text`, …), no font, no selector reaches them, and they pick their light or dark variant from what is behind them. Around them, `prepareSheet` (`style.ts`) rewrites every extension rule so it matches neither a logo, its frame (`[data-logo-frame]`) nor anything between the two; on an element that holds a logo the hiding properties (`display visibility opacity filter transform clip-path mask content …`) and `::before`/`::after` are dropped; an extension whose sheet still lays something over a logo is stopped (`Turned off: its styles cover the pipaya logo`). `sidebar.brand` is gone from the style hooks; a package that `replaces` it still installs, and the part is never drawn. Everything else stays yours: fonts, colours, the rest of the sidebar. A `ui-components` component runs in the app itself, so it is not a sandbox; reaching for the logo from there is a bug in the extension.

## Components
```json
{ "components": { "Chip": "<script>import { Icon, ext } from 'pipaya';</script><Icon name=\"bolt\" /> {ext.data?.text}",
                  "Send": "<script>let { fallback } = $props();</script>{@render fallback()}" },
  "mounts": [{ "slot": "header.end", "component": "Chip", "order": 0 }],
  "replaces": { "composer.send": "Send" } }
```
- Imports allowed: `svelte`, `svelte/{transition,animate,easing,motion,store,reactivity,events,attachments}`, `./Name.svelte` (sibling component), and `pipaya`.
- `pipaya` exports (`kit.ts`): `ext` (`id`, `data`, `settings`, `language`, `dark`, `assets`; getters, read inside the component), `app`, `extensions`, `shortcuts.register`, `currentShortcut(id)` (reactive), `t`, `tc`, `getPane`; components `Icon Button IconButton Badge Switch Pin StatusDot Modal ModalHeader DialogBody DialogFooter ConfirmDialog PickerModal PickerOption FormField SettingRow ListGroup ListItem ListBack ExtrasIntro EmptyState Select Segmented Accordion Notice Markdown SearchField`; `ExtensionView` (draws declarative nodes); `motion` (`fadeIn fadeOut surfaceIn surfaceOut collapseIn collapseOut reduced`, the app's transitions).
- `shortcuts.register({id, label, combo?}, { down?, up? })` registers a keyboard shortcut and returns a function that removes it (released with the component when called during init or in an `$effect`). `up` makes it a hold. `combo` is optional: without it the shortcut starts unbound and the user gives it one in Settings > Shortcuts. Needs the `shortcuts` permission **in addition to** `ui-components`: a component could already listen to `window` keys, but only a registered shortcut is checked against the app's own (app wins), appears in Settings > Shortcuts with its owner, and stops on disable, safe mode, IME composition and shortcut recording. Handler argument, rules, the user's own combos and `up` reasons: [sdk.md](sdk.md#shortcuts-down-hold-up-and-the-users-own-combos). Do not listen to `window` keydown/keyup instead.
- `sdk.components.setData(json)` (≤256KB) from the extension's Worker code becomes `ext.data`. Keep fetching and secrets in the Worker (`code`); components draw.
- **Slots** (`UI_SLOTS`): `app.overlay header.start header.end header.below sidebar.top sidebar.bottom pane.top pane.bottom composer.top composer.toolbar composer.bottom message.user.after message.assistant.after extension.page.top`. Pane, message and composer slots receive `paneId` (the session ID, `null` before a new chat has a session) (messages also `item`, assistant `turn last live`).
- **Replaceable parts** (`UI_PARTS`): `header.title pane.empty pane.welcome composer.send statusline message.user message.user.bubble message.assistant extension.settings`. `pane.empty` and `pane.welcome` replace the greeting and start actions above the centered composer in an empty chat and a new, sessionless pane respectively; neither replaces the composer. The component gets the part's props plus `fallback`, a snippet drawing the original (`{@render fallback()}`). If active replacements conflict, the app keeps the original until the user chooses a provider in the extension details. This choice is local to the device and server; it never starts a stopped extension.
- `message.user.bubble` replaces only the bubble (`item`, `working`, `level`, `paneId`, `fallback`). The app retains the row, timestamp and actions. Render `fallback()` to preserve the built-in attachments, quote and text. A `message.user` replacement takes over the whole row; the bubble hook runs only if that replacement renders its own fallback.
- A component that throws is logged to the extension's log and dropped (mounts) or replaced by the original (parts); the app keeps running. It is not protection against hostile code.
- **Your own page**: `extension.settings` (part), `extension.page.top` (slot) and a settings field's `component` draw an extension's page in Settings. They are for the owner only; see "An extension's own page" below.

## Shared controls

These are Svelte components, not Worker nodes. Import them from `pipaya` in an approved client component or a server extension’s approved settings UI. They use the current theme and language without extra activation or permissions. For a package supporting older apps, check a named import for `undefined` before rendering a new control.

```svelte
<script>
  import { Button, DialogBody, DialogFooter, FormField, Modal } from "pipaya";
  let open = $state(false);
  let query = $state("");
  const close = () => { open = false; };
</script>
<Button onclick={() => open = true}>Filter</Button>
{#if open}
  <Modal title="Filter" onclose={close} portal safeArea>
    <DialogBody gap>
      <FormField label="Contains"><input class="field" bind:value={query} /></FormField>
    </DialogBody>
    <DialogFooter rule><Button onclick={close}>Done</Button></DialogFooter>
  </Modal>
{/if}
```

- `Modal` supplies the title, close action, Esc/Back, keyboard containment and return focus. Use `safeArea` **or** `DialogFooter safe` on a phone sheet, not both. `DialogBody` scrolls; keep `DialogFooter` outside it. For destructive choices give Cancel `focus: true` in `ConfirmDialog`’s `actions` and pass `oncancel`.
- `FormField` labels one input (`group` for multiple controls); `SettingRow` puts a control beside its `label` and optional `hint`. Use `ExtrasIntro what="…"`, `ListGroup title="…"`, `ListItem` with a `title` snippet and `onopen`, `ListBack` with `title` and `onclick`, and `EmptyState` for loading or no results.
- `PickerModal` takes `title`, `onclose`, `bind:query` and a `list` snippet. Filter your own data with `query`. Give each `PickerOption` a `name` snippet, `onclick` and `selected`; a pick does not close automatically.

## An extension's own page (`extension.settings`, `extension.page.top`, a field's `component`)

Settings → Extensions shows one page per extension: a client extension's (`InstalledDetail`) and a server extension's (`ServerDetail`). An extension with `ui-components` can draw its own page, in three places that work for both kinds:

| Where | What it draws | Declared as |
|---|---|---|
| part `extension.settings` | the whole "Extension settings" section; `fallback` is the generic form | `replaces: { "extension.settings": "Page" }` |
| slot `extension.page.top` | a block above the page's sections (a live status card, a chart) | `mounts: [{ slot: "extension.page.top", component: "Top" }]` |
| a settings field's `component` | just that field instead of its default control | `settings: [{ "key": "level", "type": "number", "label": "Level", "component": "Slider" }]` |

**Only the owner may fill them.** The owner of a client extension's page is that extension; the owner of a server extension's page is the client extension it names in `pipaya.companion`. Another extension's `replaces`/`mounts` for these names are accepted by the package parser but never rendered (`OWNED_PAGE_NAMES` in `schema.ts`; `host.replacementFor(part, owners)`, `host.mountsIn(slot, owners)`, `host.fieldComponent(owners, name)` return nothing without the owner). They need the extension to be on, not in safe mode; otherwise, and when a component throws, the generic form is drawn. A server extension's page can be Svelte only on the server that is open in the app (the client half runs only there); another server's page gets the declarative panel and the generic form.

Props of `extension.settings` and `extension.page.top` (plus `fallback` for the part):

| Prop | |
|---|---|
| `id`, `extension` | the settings id, and the extension's name (a server extension) or id |
| `serverId` | the server the page belongs to (the settings window can show another than the open one); null for a client extension |
| `settings` | the stored settings, live (a value the extension writes appears without a reload) |
| `fields` | the declared fields, localized |
| `panel` | the validated declarative page of a server extension (`pi.ui.setPanel`), or null |
| `disabled` | a save or another task is running |
| `save(partial)` | changes only the named keys, through the form's own rules: declared fields only, never a `readonly` one, the result must validate. Resolves when stored, throws a user-facing error. The other stored keys stay as they are |
| `call(method, params)` | a server extension's registered method on `serverId` (`POST /server-extensions/:ext/methods/:name`); rejects for a method it did not register. For a client extension it rejects: use `sdk.server.call` in its code |

A field's component gets `{ field, value, onchange(next), disabled, settings, error, fallback }`: `onchange` edits the form draft (it is saved with the form's button, with the form's validation); `fallback` draws the default control. A `readonly` field's component gets `value` only. The package parser refuses a `component` that is not in `components`.

```json
{ "manifest": { "permissions": ["ui-components"], "settings": [{ "key": "level", "type": "number", "label": "Level", "min": 0, "max": 10, "component": "Slider" }] },
  "components": {
    "Slider": "<script>import { Icon } from 'pipaya'; let { field, value, onchange, disabled } = $props();</script><input type=\"range\" min={field.min} max={field.max} {value} {disabled} oninput={(e) => onchange(e.currentTarget.valueAsNumber)} /> {value}",
    "Status": "<script>let { settings, call, save } = $props();</script><button onclick={() => call('refresh')}>Refresh</button> {settings.updatedAt}"
  },
  "mounts": [{ "slot": "extension.page.top", "component": "Status" }] }
```

### A server extension's own components (no companion)

A server extension may carry the same kind of components itself (`pipaya.components`, `pipaya.mounts`, `pipaya.replaces` in its package.json; see `pipaya-server-extensions`). They go through the same compiler and kit (`lib/extensions/own-ui.ts`, `own-ui.svelte.ts`) but with two differences: the reach is only `extension.page.top`, `extension.settings` and a field's `component` of that extension, and the consent is not a package install but a per-device agreement bound to the SHA-256 of the sources (`pipaya.extensions.own-ui`, `"<serverId>:<extension>"`). Changed sources ask again; safe mode runs none. They work on any saved server (the sources are read with that server's connection), unlike a companion, which runs only on the open one.

## Adding a slot or part
0. A name that must not be open to every extension (a place that belongs to one extension) also goes in `OWNED_PAGE_NAMES`, and its `ExtensionMount` / `ExtensionPart` gets an `owners` list.
1. Add the name to `UI_SLOTS` / `UI_PARTS` / `STYLE_PARTS` in `schema.ts` (`extensions-design.test.ts` checks that `STYLE_PARTS` and the app's `data-part` attributes match).
2. Place `<ExtensionMount slot="...">` or wrap the markup in `<ExtensionPart part="...">` (and a `data-part` attribute for CSS).
3. Document it here; names are a public contract, so never rename one.

## Tests
`tests/extensions-components.test.ts` (compiler, schema), `extensions-style.test.ts`, `extensions-host.test.ts` ("trusted UI"). Check in a browser: import a package through Settings → Extensions, enable it, confirm mounts, replacement, style and clean removal on disable.

## When to use which
- **Declarative nodes** (`ui.md`): the default. Sandboxed, validated, consistent. Use them for panels, forms and simple read-only items.
- **`ui-style`**: re-skin the existing app.
- **`ui-components`**: a look or behaviour the nodes cannot express (a custom chart, a replaced send button, new toolbar controls). The cost is that it runs unsandboxed and needs the danger consent. A good split: the worker polls with the sandboxed `http-write` and sends plain data through `sdk.components.setData`; the components only draw it.
- Keep secrets, polling and network in the Worker. Components should do no I/O, so one that only draws can be reviewed at a glance.
