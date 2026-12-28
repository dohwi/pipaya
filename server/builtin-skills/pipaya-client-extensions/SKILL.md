---
name: pipaya-client-extensions
description: Read before building a pipaya client extension or changing its Svelte 5 + Tauri extension system — SDK, permissions, manifest/package fields, declarative UI (panels, forms, navbar, composer widgets), extension screens or system notifications. For server extensions use pipaya-server-extensions.
---

# Pipaya client extensions

**New extensions:** Offer to create a list icon for new items without one. Ask once for the whole batch, never on routine edits or when the user has already said yes or no. If questions are disabled, finish the task and mention the option briefly in the completion message instead. Only [create and install icons](../pipaya-usage/references/icons.md) on request.

Client extensions (SDK v1) run in a sandboxed Worker and can only send **validated data**; the host renders everything. The one exception is the opt-in **trusted UI** (`ui-style`, `ui-components`, see `references/trusted-ui.md`): CSS and Svelte components that run in the app itself, behind their own permissions and a danger notice. The policy is **capability by consent**: an extension may get any power the app has (any URL with `network`, your own networks with `network-local`, the server's whole API with `server-api`, links, clipboard), each behind its own permission and consent sentence, while the host keeps the token out of its hands and cancels pending work when the extension unloads. Server extensions are separate (`pipaya-server-extensions`); the `server` permission bridges the two.

The docs are in `references/` next to this file. Source paths in them (`src/lib/extensions/...`, `src/components/...`, `tests/...`, `examples/extensions/...`) are relative to the client root, the directory containing `src/lib/extensions/` (normally `<repo>/client`). If you cannot find it, ask the user instead of guessing.

| Task | Read |
|---|---|
| Any change to the app (always first) | `references/architecture.md` (code map, lifecycle, change checklists, invariants) |
| SDK method, permission, manifest or package field, settings, themes, language packs, HTTP | `references/sdk.md` |
| UI node, panel, form, event, or anything the user sees | `references/ui.md` |
| OS / mobile push, presence, durable notification rules | `references/notifications.md` |
| Styles, mounting components in the app, replacing built-in parts | `references/trusted-ui.md` |
| Writing a package only (no app change) | `references/sdk.md`, `references/ui.md`, and `examples/extensions/` |

## Rules that are easy to break

1. **Data only**, except the trusted UI. Without `ui-style` / `ui-components`, never accept HTML, CSS, URLs, class names, functions or event attributes from an extension. A new look is a new node or enum value.
2. **Validate on the host.** Strict parsers (`schema.ts`, `ui.ts`, `navbar.ts`): reject unknown keys, cap lengths and counts, return fresh copies. Check permissions first in `host.svelte.ts` `request()`, never in the Worker.
3. **Never widen a permission.** A new capability needs a new permission, a consent label in `labels.ts` `permissionLabels`, tests and docs.
4. **Clean up by owner** in `ExtensionHost.cleanup()`. Durable notification rules survive app teardown; revoke them on disable, replace, failure, safe mode and delete.
5. **Never touch other extensions** when one is imported, replaced or fails.
6. **Keep recovery paths**: safe mode, `?extensions=off`, boot-interruption detection, unreadable-entry cards.
7. **Show the source**: the app labels which extension a screen comes from.
8. **Design tokens only** (`src/app.css`). UI copy is Korean source strings through `t()`/`msg()` with English in `src/lib/locales/en.ts`.
9. **Small core, open extensions (microkernel).** The app provides mechanism, the extension sets policy. Do not add a feature, setting, event or component for one extension, even under a neutral name. Use the existing SDK first; if it falls short, add a small API that at least two different extensions could use. The core offers generic nodes, `ui-style` hooks and `ui-components` slots. Ring gauges, usage popovers and branded cards belong in the extension that wants them. The `extensions-generic` test catches names and known looks; review covers the rest. Full rule: `CONTRIBUTING.md` in the app repository.
10. **An extension's own page is for its owner only.** `extension.settings`, `extension.page.top` and a settings field's `component` (`OWNED_PAGE_NAMES`) render only for the extension whose page it is (for a server extension, its `pipaya.companion`). A server extension's live status is its declarative `pi.ui.setPanel` page (`pipaya-server-extensions`), with optional consent-based Svelte enhancements. See `references/trusted-ui.md`.
11. **Use the app’s `Modal`** in trusted UI. Keep controls and popovers inside the active panel for its focus trap. Worker code uses `sdk.dialog` instead.

## Finish every change with

1. Tests next to the change: `tests/extensions-*.test.ts` (client), `test/extension-settings.test.ts` (server).
2. The matching table in `references/` updated in the same change; numbers come from code.
3. From the client root: `bun run check && bun run test && bun run build`.
4. Visible changes: `bun run dev` (`0.0.0.0:1420`), screenshots at 1280 and 390 px, dark and light. Say which surfaces you could not check.
