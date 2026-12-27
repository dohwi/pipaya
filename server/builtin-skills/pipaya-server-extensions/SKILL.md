---
name: pipaya-server-extensions
description: Read when writing, installing, debugging or changing pipaya server extensions — agent tools, hooks (tool_call, tool_result, context, before_agent_start, input, compaction), /commands, model providers, client methods/events or per-session data. For browser/Tauri extensions use pipaya-client-extensions.
---

# Pipaya server extensions

**New extensions:** Offer to create a list icon for new items without one. Ask once for the whole batch, never on routine edits or when the user has already said yes or no. If questions are disabled, finish the task and mention the option briefly in the completion message instead. Only [create and install icons](../pipaya-usage/references/icons.md) on request.

A server extension is a `.ts`/`.js` file (or a folder with `index.ts`, or a `package.json` with `"pipaya": { "extensions": ["./a.ts"] }`) that default-exports `(pi) => { ... }`. It runs **inside the server process with the server's full privileges**: it can read any file the server can, run commands and see every credential. Only install code you trust. That is why `POST /server-extensions/reload` needs the admin token, and why a paired phone can call extension methods but never reload or install anything.

For new marketplace IDs, use lowercase ASCII letters and digits with single hyphens between groups (e.g. `team-tools`, max 80 characters). Use `pipaya.title` for the display label. Keep existing file, folder and package IDs unchanged.

A folder extension can describe itself in `package.json` so Settings shows a page like a client extension's: `version`, `description`, and under `"pipaya"`: `title`, `descriptions` (`{ "en": "...", "ko": "..." }`) and `settings`, a list of fields (`key`, `type` string/number/boolean/select, `label`, `description`, `placeholder`, `default`, `required`, `secret`, `device`, `format`, `min`, `max`, `options`, `readonly`, `component` (a `ui-components` component of the companion client extension that draws this one field), `when` (show a field only for some values of an earlier one, e.g. `{ "key": "mode", "equals": "advanced" }`), max 20; same shape as a client manifest's `settings`). The form edits the object behind `pi.settings`.

Group related settings with an optional `tab` label on each field (`"tab": "Connection"`, `"tab": "Sharing"`, etc.). Use 2–8 distinct labels of at most 40 characters, translated like field labels. Fields without a tab stay above the tabs. `when` still controls visibility. Empty tabs disappear, and a single visible group needs no tab bar. Navigation does not change stored settings. Save applies edits across tabs, including those not currently selected. If a `when` condition hides an edited field in a grouped form, make it visible again or discard the hidden changes before saving. Older clients ignore the label, so never depend on it for validation or access control.

Korean and English are both required for anything a person reads (rule book: `docs/i18n.md` in the app repository):
write `title`, `description` and the form in one language, then add `pipaya.descriptions` (`{ "en": "...", "ko": "..." }`)
and `pipaya.translations` (`{ "ko": { "<text as written>": "<translation>" } }`) for the title, every `label`,
`description`, `placeholder` and option `label`. A `readonly` status the extension writes is `{ "ko": "...", "en": "..." }`.
Text for the agent (tool descriptions and results, command templates) stays English.

A server extension that needs a client half names it with `pipaya.companion` (its client id) and can carry the built package itself with `pipaya.client` (a path to the package JSON inside the folder, e.g. `"dist/my-ui.json"`). Settings then installs the client half from the server (`GET /server-extensions/:extension/client`), the same version as the server half and without the marketplace; it falls back to the catalog otherwise.

Where they are read from (each entry is a file or a folder; names starting with `.` and `node_modules` are skipped):

- `<dataDir>/extensions/` (default `~/.pipaya/extensions/`)
- `~/.agents/extensions/`

The server ships no extensions of its own: install them from the marketplace (`pipaya-marketplace`; the default ones are folders of `pipaya-extensions`). `ask_user` and `peer` are built in: an older extension that only added one of them is not loaded. `examples/extensions/todo.ts` is a small one to copy from.

Reload without a restart as admin: Settings → Server extensions → **Reload server extensions**, or `POST /server-extensions/reload`. Loaded extensions, their tools, commands, methods and load errors: `GET /server-extensions`, `GET /server-extensions/errors[?extension=name]`. A load error disables only the failing extension.

`GET /server-extensions` reports `removal` per entry. Only an admin can remove a `managed` package from the server's installation folder. For `external` entries (such as `~/.agents/extensions`) manage files at their source. `missing` means the host still has an entry whose file is gone. Reload after manual changes; refreshing the list alone does not unload code.

The server owner can stop or restart a package without deleting files or settings (`PUT /server-extensions/:extension/execution` with `{enabled: false}` or `{enabled: true}`). This reloads the host. Stop affects every entry in the same package. Old tool calls are rejected; use the supplied abort signal and close timers and listeners on unload. Server extensions are trusted code, not sandboxed processes. Stopping an extension cannot undo side effects.

A tool or ordinary slash command shared by multiple active extensions is unavailable until the owner chooses its provider. Read the `conflicts` on the extension, then send `{kind: "tool" | "command", name, provider}` to the same endpoint. `provider` is the exact extension name, or `null` to restore the default. One provider can also bridge peer requests with `pi.registerPeerNetwork?.(handler)`; release the returned registration when disabled. Authenticate and authorize each incoming request before calling the supplied local dispatcher. A remote tool request never falls back to local delivery.

For remote management check `pi.peerManage === true`. Older hosts support plain actions only. Carry `senderId` and `hops` unchanged on plain `send` and `create` when present. Use `action: "manage"` with `op` and validated `options` for new operations; never downgrade it to a plain action. Rebuild allowlisted fields at every hop. Require separate opt-in for management, plus read permission for detailed reads and queue access or create permission for creation options. Managed `create` resolves `cwd` at the destination (existing absolute, `~/` or relative to its default workdir, without `..`). Only managed `create` and `get` report directory information; never copy it into a plain list or create reply. Even plain `read` with `count:1` may return nearly 32,000 characters of the latest visible user or assistant message.

Call `pi.localPeer(request, { id })` with a stable identity derived from authentication, never from a request field or display alias. Bind it to the pairing so that re-pairing cannot restore delete rights. The ID must match `[A-Za-z0-9_:-]{1,200}`. It is required for management; pass it for plain actions too so the destination can limit writes per source and record who created a session. See `PeerNetworkRequest` in `server/src/extensions/types.ts`.

Only a **pre-delivery** rejection carries `peerRejection`: `invalid`, `workdir` (remote create only, no path or filesystem details), `missing`, `limited`, `busy`, `conflict`, `forbidden` or `unsupported`. Relay only these codes, never exception text, paths or session names. Any other failure leaves delivery uncertain. Do not automatically retry.

## Implementation guides

- For live status, actions, forms or Svelte components, read `references/pages.md` before building the extension page. Use `pi.ui.setPanel` for live state, not settings. Keep a declarative fallback: trusted Svelte code requires user consent.
- For a complete TypeScript extension, read `references/example.md`.

## What a settings form saves

The form edits the declared fields that are not `readonly` and sends only those keys (`PUT /extensions/:id/settings` with `keys`): **the server replaces those keys and keeps everything else in the stored object**. A key you keep in your own settings that is not a form field, and a `readonly` value you wrote, survive any save; the form never writes a `readonly` field's value back. A write without `keys` (a client extension's own, `pi.settings.set`) still replaces the whole object. Your own `pi.settings.set` does not count as a person's edit, so it never makes a form save stale.

## `pi` (ExtensionAPI)

| Member | What it does |
|---|---|
| `pi.name` | this extension's loaded name |
| `pi.Type` | typebox, for tool parameter schemas |
| `pi.on(event, handler)` | hooks, see below. Handlers run in load order. A throwing handler is logged and skipped; it never breaks the run |
| `pi.registerTool(tool)` | `{name, description, parameters, defaultActive?, alwaysActive?, switchable?, label?, executionMode?, execute(toolCallId, params, ctx, signal, onUpdate)}`. A built-in keeps its name until an owner explicitly selects the extension in Settings; `pi.builtinTool(name, cwd)` returns the original so you can wrap it |
| `pi.registerCommand(name, {description?, args?, handler(args, ctx)})` | user types `/name args`; return a string or `{prompt, note?, title?}` to send it to the model, nothing to just handle it. Runs before the model sees the message. The app's built-in names (`new`, `resume`, `rename`, `close`, `cd`, `compact`, `retry`, `stop`, `cancel`, `fork`, `tree`, `copy`, `delete`) are refused: built-in commands cannot be overridden |
| `pi.registerCommands(prefix, {label?, list(cwd), run(name, args, ctx)})` | a family `/prefix:name args` found at run time (e.g. files in a folder). `list(cwd)` returns `[{name, description?, args?}]` for the menu (`GET /server-extensions/commands?cwd=`); `run` returns like a command. A `note` (`{text, collapse?, data?}`) is shown on the user's message and never sent to the model |
| `pi.registerMethod(name, (params, ctx\|null) => result)` | called by clients: `POST /server-extensions/:extension/methods/:name[?sessionId=]`. Name: letters, digits, `_`, `-` (max 80). A call that has not answered in 20 s fails |
| `pi.registerRoute({method?, path, public?, handler(req, ctx)})` | an HTTP endpoint on the pipaya server at `/x/<extension><path>` (webhook, small web page, REST API for another program). `method`: `GET` (default), `POST`, `PUT`, `PATCH`, `DELETE`, a list, or `"*"`. `path` segments: literal, `:name`, or a final `*` (rest of the path). `handler` gets a web `Request` (raw body, any content type, ≤16 MiB) and `ctx = {params, query, device, authenticated}`; return a `Response` (any status, headers, stream) or a value to send as JSON. A token (admin or paired device) is required unless `public: true`; a public route is open to anyone who can reach the server, so check your own secret (a webhook signature). Max 50 per extension, removed on reload, listed in `GET /server-extensions` (`routes`). A throw is a 500 and an entry in the extension's errors |
| `pi.registerProvider(provider)` / `unregisterProvider(id)` | a pi-ai `Provider` (custom endpoint, proxy, OAuth). Removed when the extension unloads |
| `pi.registerFlag(name, {type?, default?, description?})`, `pi.getFlag(name)` | value from environment `PIPAYA_FLAG_<NAME>` |
| `pi.emit(sessionId\|null, type, data?, {ephemeral?})` | publishes `extension_event` to clients (client extensions with the `server` permission receive it) |
| `pi.events.on/emit(channel, ...)` | in-process bus between extensions |
| `pi.sessions` | every session: `list({closed?, limit?, before?})`, `get(id)`, `messages(id, count?, {after?})`, `send(id, text, mode?)`, `create({title?, cwd?, provider?, model?, thinkingLevel?, systemPrompt?, tools?, parentId?})`, `update(id, {title?, purpose?, provider?, model?, thinkingLevel?, systemPrompt?, tools?, closed?})`, `fork(id, {atSeq?, title?})`, `abort(id)`, `compact(id, instructions?)`, `questions(id)`, `answer(id, toolCallId, answer)`, `delete(id)` (false for an unknown or busy one). Each `SessionInfo` has model, tools, `running` and `busy` |
| `pi.sessions.data` | this extension's own values on sessions (a name, a label, a marker): `get(sessionId, key)`, `set(sessionId, key, value)` (JSON, 4000 characters at most, unknown session throws), `delete(sessionId, key)`, `list(key)` → `{ [sessionId]: value }`. Kept with the session, removed with it, invisible to other extensions |
| `pi.groups` | split-window groups: `list()`, `get(id)`, `create({name?, layout})`, `update(id, {name?, layout?})`, `delete(id)`. `{id, name, sessionIds, terminalIds, layout, ...}`. A layout pane may hold a session or a terminal id |
| `pi.terminals` | the server's shells: `list()`, `get(id)`, `create({cwd?, shell?, title?, cols?, rows?})`, `rename(id, title)`, `write(id, data)` (types into it, `"ls\r"` runs `ls`; ≤64 KB), `resize(id, cols, rows)`, `close(id)` (false when unknown). Ids start with `term_`; put one in a group layout to show it as a pane |
| `pi.models` | `list({provider?})` the usable models; `complete({role? \| provider+model, system?, input, maxTokens?, signal?})` one-shot text completion (no session, no tools) |
| `pi.subscribe(handler, {sessionId?, types?})` | every server event (the `/events` stream) as it happens; returns the unsubscribe. Removed on reload |
| `pi.notify({title, body?, sessionId?, key?, kind?})` | OS / push notification to the user's devices, under this extension's name (5 per 10 s) |
| `pi.ui` | the extension's page in Settings: `setPanel(node \| null)`, `onEvent(handler)`; call `pi.ui?.invalidateIcons?.()` after changing icons. Do not rely on the client to interpret private event payloads. See `references/pages.md`. Absent on an older server |
| `pi.settings` | `id`, `get()`, `set(obj)`, `onChange(fn)`: the object behind `/extensions/:id/settings` for this extension's id, shared with a client extension that has the same id and `settingsScope: "server"` |
| `pi.api.request(method, path, body?, {query?, signal?})` | the server's own REST API, in-process with the admin's rights (no network, no token): `request("GET", "/sessions")`, `request("PUT", "/mcp", body)`. `path` is a server route starting with `/` (absolute URLs are refused; stream routes such as `/events` too, use `pi.subscribe`). Resolves `{status, body}` for every status, errors included (`body` parsed when JSON); rejects only when the call cannot be made. Same validation, events and side effects as a client's request, and the server's usual body limit; 20 s per request; canceled when the extension unloads. **Use this instead of reading the token file, guessing the server's address or touching `pipaya.db` and the data folder directly**: those skip the validation, the reload and the events clients rely on. Each call is logged with the extension's name |
| `pi.server.info()` | `{port, host, urls}`: the port and address the server is bound to, and `http://<ip>:<port>` for each IPv4 address of this machine another device could use (LAN, VPN). `urls` is empty when it listens on loopback only |
| `pi.home`, `pi.defaultCwd()` | the user's home and the server's default working directory |
| `pi.dataDir` | a folder for this extension's own files |
| `pi.log(...)` | server log |

`ctx` (ExtensionContext): `sessionId`, `cwd`, `appendEntry(type, data)`, `entries(type?)`, `sendUserMessage(text, mode?)`, `abort()`, `isRunning()`, `ask(toolCallId, {question, options?, recommended?, scale?, multiple?, descriptions?, allowFreeText?, items?}, signal?)` (asks the user, resolves to the answer text; `multiple` picks come one per line, and a question the user left to the agent resolves to a sentence saying so). `appendEntry` data is stored in `extension_entries`, published as `extension_entry`, listed by `GET /sessions/:id/extension-entries[?extension=&type=&after=<id>&limit=<≤1000>]` (oldest first), and never reaches the model.

## Hooks

| Event | Payload | Return |
|---|---|---|
| `input` | `{sessionId, text, mode}` | `{text}` to rewrite, `{handled: true}` to swallow, `{parts}` to store extra text blocks for the model after it (blocks starting `<pipaya-` are hidden from the transcript), `{note}` to show a line on the message that the model never sees, `{title}` to cut the session title from something else |
| `before_agent_start` | `{sessionId, text}` | `{systemPrompt?, appendSystemPrompt?, message?}` for this run only |
| `context` | `{sessionId, messages}` | `{messages}`: what the model sees for this call (storage is untouched) |
| `tool_call` | `{sessionId, toolCallId, toolName, args}` | `{block: true, reason}`; `args` may be edited in place. |
| `tool_result` | `{..., content, details, isError}` | `{content?, details?, isError?}`; each extension sees the previous one's result |
| `session_before_compact` | `{sessionId, reason, messages, previousSummary, instructions?}` | `{cancel: true}` or `{summary}` (your own summary replaces the model call) |
| `extension_unload` | `{name}` | none. Runs (2 s limit) before reload or shutdown drops the extension: close timers and files here |
| `agent_end` | `{sessionId, messageCount, stopCause?}`; `stopCause` is the server-requested stop (e.g. `user`, `limit`, `close` or `shutdown`), absent on a normal end or upstream error. This is a live loop event; subscribe to `run_finished` for terminal outcomes including a forced stop or restart with no live loop. | none |
| observation only | `agent_start`, `turn_start`, `turn_end`, `message_end`, `session_start`, `session_fork`, `session_compact`, `session_shutdown`, `extensions_loaded` | none |

`alwaysActive: true` gives a tool to every session, including those created before the extension was installed (otherwise only new sessions get it, through the default tool set). All added tools can be switched off in Settings or overridden per session; `switchable` is ignored. A built-in keeps its original lock. The `mcp_` namespace and `generate_image` are reserved. `executionMode: "sequential"` runs a turn's tool batch one call at a time whenever this tool is called; `"parallel"` (or omitted) allows concurrent execution in the same turn.

Tools normally run without asking. A `tool_call` handler that **throws or rejects is logged and skipped**; it does not deny execution. For a policy, catch lookup errors and explicitly return `{ block: true, reason }` when the decision is unsafe or unknown. Each asynchronous `tool_call` handler has 60 seconds (including `ctx.ask`): if it does not settle, this call is blocked, outstanding questions from the handler are cancelled, and a late answer cannot release it. A timeout cannot preempt synchronous JavaScript or undo side effects; make policy handlers side-effect-free. Other hook deadlines are unchanged.

## Another server next to pipaya

Need more than routes (a WebSocket server, another port, a Python service)? The extension runs with the server's rights, so it can open one itself: `const srv = Bun.serve({ hostname, port, fetch })` or `Bun.spawn([...])`, and close it in `pi.on("extension_unload", () => srv.stop())` (otherwise a reload leaves the port taken). Prefer `registerRoute` when HTTP is enough: it shares the server's address, TLS and token check.

## Rules that are easy to break

1. **Never block the event loop.** Hooks run on the agent's path. Do slow work async and keep `context` fast; it runs before every model call.
2. **Return `undefined` when you have nothing to say** so the next extension still runs. In `tool_call`, return `{block: true}` only when you mean it: it stops the whole chain.
3. **Do not store secrets in `appendEntry` or `emit`**: both reach every connected client and `emit` with `ephemeral: false` is persisted in the event log.
4. **Replacing a built-in tool replaces its safety checks.** If you override `read`/`write`/`edit`/`bash`, call the original from `pi.builtinTool(name, ctx.cwd)` (which keeps its path checks) unless you deliberately reimplement them.
5. **Unload cleanly.** Providers and bus listeners you register are removed on reload; timers and file handles you open are yours to close in an `extension_unload` handler.
6. **Test with a real server.** `server/test/server-extensions.test.ts` shows how: write the extension to a temp dir, `buildApp(cfg, { extensionDirs: [dir] })`, drive it through the HTTP API with the echo upstream in `test/support/openai-upstream.ts`.
7. **Small core, open extensions (microkernel).** The server provides mechanism, the extension sets policy. Do not add a route, setting, event or id check for one extension. Use the hooks, `pi.api`, routes, methods and panels above first; if they fall short, add a small `pi` API that at least two different extensions could use, and test it with a made-up extension. Full rule: `CONTRIBUTING.md` in the app repository.

## Client side

A client extension reaches yours with the `server` permission: `sdk.server.call("todo", "count")`, `sdk.server.entries({type: "todo"})`, `sdk.server.on(e => ...)`. See `pipaya-client-extensions`.
