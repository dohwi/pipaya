# Server settings and HTTP API

## Preferred: `server_settings` (no credentials)

Use `{"action":"show"}` to discover sections. Read the target section, change only what the user requested, then read the same section again and verify the result. HTTP authentication rules below do not apply to this tool.

**Selecting an existing model** is not a `models` edit. For example, to change the internal helper used for titles and suggestions:

1. Call `server_settings` with `{"action":"show","section":"system"}`.
2. Use the requested provider and model IDs (replace the placeholders): `{"action":"set","section":"system","values":{"model":{"provider":"<provider>","model":"<id>"}}}`. Preserve a compatible `thinkingLevel` if set.
3. Repeat step 1 and compare the saved selection. If the tool or section is unavailable, report that limitation and link to [System model](pipaya://settings/system-model) rather than assuming an admin token is missing.

This affects the current server, not just this device. For device preferences and shortcuts use `app_settings` (`app-settings.md`). Each result carries `link`, the place in Settings that shows the section (none for `skills` and `icons`). For other links see the list in `SKILL.md`.

| Section | `values` for `set` |
|---|---|
| `models` | On an existing custom API connection: `{provider, add:{id,contextWindow,maxTokens,reasoning,vision}}`, `{provider, model, patch:{…}}`, `{provider, model, delete:true}` or `{provider, refresh:true}`. Each write requires a direct user turn and follows the server owner approval policy. No extra question. |
| `cli` | `{profile, value, hidden}` for **one** exact account and CLI model. See `agent-cli.md`. |
| `defaults` | `{model: {provider, model, thinkingLevel?, serviceTier?}}` for new chats; `{model:null}` resets. |
| `endpoint` | `{provider, profile?, model, thinkingLevel?, serviceTier?}` for one connection. CLI needs `profile`. `model:null` resets it. |
| `system` | Any of `model`, `tasks` (individual flags), `refreshEvery`. Changing the helper may start background title generation. |
| `fallback`, `image` | `{model: {provider, model}}` or `{model:null}` to turn off. Fallback also accepts `thinkingLevel` inside the model. |
| `roles` | `{role, model: {provider, model}}` or `{role, model:null}` for one named slot, not a subagent file. |
| `compaction` | Any of `model`, `auto`, `thresholdPercent`, `keepRecentTokens`, `summaryMaxTokens`, `prepareAhead`. Not CLI compaction. |
| `workdir` | `{path: absolute existing directory}` for new chats, `null` for startup default. Not `workdir` → `move` for this session. |
| `cliCompaction` | `{claude: {auto?, thresholdPercent?}}` or `{codex: {tokenLimit?}}`; `null` = the CLI's own default. `supports` says what each CLI takes. Applies to CLIs started afterwards. |
| `failover` | `{claude\|codex\|agy: {enabled?, onSignedOut?, distribute?, roundRobin?}}`: switch to the next account of that CLI. |
| `delegate` | Any of `maxConcurrent` (1–8), `maxCalls`, `maxTurns` (0–200), `maxMinutes` (0–240, per subagent), `stallMinutes` (1–240, silence before a stuck subagent is stopped). 0 = no limit. Which roles and models are allowed is shown, not changed here. |
| `subagents` | `{name, enabled}` for one global role. `show` lists global roles and their configured `model` (`provider/id`, or `null` to inherit). An enabled project role of the same name wins. Omit `model` in `delegate` to use the role's choice. Edit the role itself as a file (`agents-md.md`). |
| `skills` | `{name, enabled}`: the default for every folder. Project and session overrides are untouched. |
| `icons` | `{kind: "mcp"\|"skill"\|"role", id, ...}` plus one of `shape` (with an optional `color`), `image` (a file in this session's folder or repository) or `auto: true`. `show` lists the ids, shapes and colours. See `icons.md`. |
| `notifications` | Any of `escalateMinutes` (0, 1, 2, 3, 5, 10, 15, 30, 60), `quietPeers`. |
| `retention` | Any of `enabled`, `days`, `onlyClosed`. Turning it on, fewer days or including open chats is refused. |
| `schedules` | `{historyDays}` (0 = keep forever). Shortening it is refused. Tasks themselves: the `schedule` tool. |
| `guard` | `{<name>: true}` only. Turning a guard off is refused. |
| `voice` | Any of `enabled`, `mode`, `model`, `language`, `realtime: {model?, transcribeModel?, keywords?, prompt?}`. Any change but `enabled` clears the connection check, which then reads `null` (untested, not failed). `credential` reports presence for the active endpoint, not whether the key works. Address and keys: Settings only. |
| `tools` | Read only. Use `[Agent tools](pipaya://settings/tools)` for permissions. |

**Custom API models.** Read `models` first. Use exact IDs, never a display name. Use `{"provider":"example","model":"old-id","patch":{"id":"new-id"}}` to change the actual ID sent upstream. The new ID is manual until an explicit import lists it. To change only the OpenRouter mapping, patch `catalogId` (`null` = manual); this neither renames the model nor imports limits. Other fields: `contextWindow`, `maxTokens` (no larger than context), `reasoning`, `thinkingLevels`, `vision`, `imageGeneration`, `disabled`, and nullable `name`, `maxConcurrent`, `defaultThinkingLevel`, `defaultServiceTier`, `serviceTiers`, `imageApi` (`null` clears). Omit unrelated fields.

`delete:true` removes the row and its tuning, not the API connection or key. Renaming or deleting does not migrate existing chats. Report blocking settings; never change defaults just to make the operation pass. Deletions persist across restarts and reads. Only explicit import or refresh can bring deleted IDs back. `disabled:true` keeps the tuning and hides the model even after refresh. Missing upstream IDs are retained as `unavailable` for existing sessions, not offered for new chats or subagents. Connection addresses, proxies and credentials belong in [Connections](pipaya://settings/api), never in tool arguments.

**Refused changes are the user's to make.** When the tool refuses one, give the `link` and say which switch to use. Do not reach the same result over HTTP, by editing files or in smaller steps.

If a saved helper or compaction model has disappeared, even an unrelated patch can fail validation. Report the stale selection; do not clear or replace it without permission. Model choices replace the whole selection: keep compatible fields when changing only one. `system` and `compaction` take `{provider, model, thinkingLevel?}` or `null` (off / session model). Use `peer` → `list_models` for available chat IDs, not as a list of hidden CLI models. Do not guess account IDs or change other settings to make a request pass.

## HTTP reference for authorized integrations

These routes describe server behavior, not extra privileges. Use only an already authorized, policy-permitted integration. If unavailable, use the relevant Settings link; never search for tokens, retry against another server, bypass a disabled tool or edit the database. For a replacement `PUT`, read first and preserve unrelated fields.

- **Auth scope**: most settings routes accept any valid Bearer token (admin or paired device). **Admin-only** routes (`403` for paired devices) are `/pairing`, `/devices/tokens*`, `POST /server-extensions/install`, `POST /server-extensions/reload`, `DELETE /server-extensions/:extension`, mutating `/mcp*`, provider configuration writes, guard changes, mutating agent CLI routes (`/acp/*`, see `agent-cli.md`), `/server/update`, and `/server/import-stable` (preview and import). See `server/src/auth-policy.ts` for the full policy.
- **Secrets hygiene**: never put real API keys or tokens in tool call arguments or chat messages (they are recorded in the transcript). When adding a provider or voice key, configure non-secret fields or guide the user to enter the key in Settings.

## Core configuration and models

| Method | Path | Body / notes |
|---|---|---|
| `GET` | `/configuration` | Snapshot of `providers`, `defaults`, `effectiveDefaults`, `workdir`, `tools` (including `delegate` policy) |
| `GET` | `/models` | Available models (`?provider=&configured=1`) |
| `GET` | `/tools` | Active tool definitions |
| `PUT` | `/configuration/defaults` | `{ provider, model, thinkingLevel?, serviceTier?: "default" \| "flex" \| "priority" \| "ultrafast" \| null }` or `null` to clear — the new-chat default model for every device (a device can override it with `app_settings` → `launchDefault`) |
| `PUT` | `/configuration/endpoint-default` | `{ provider, profile?, model: string \| null, thinkingLevel?, serviceTier? }` — the model a connection (or agent CLI account: `profile` required for `acp-*` providers, refused for others) starts on when picked; `model: null` resets |
| `PUT` | `/configuration/workdir` | `{ path: string \| null }` — default working directory for new sessions: an existing absolute directory (1–4096 chars), `null` resets to `PIPAYA_WORKSPACE` |
| `GET` / `PUT` | `/configuration/system-prompt` | `{ prompt: string \| null }` (≤ 100000 chars) — base system prompt for new sessions; `null` or `""` restores the built-in one. `GET` returns `{ saved, effective, fallback }` |
| `PUT` | `/configuration/tools` | `{ disabled: string[], approvalMode?: "smart" \| "always" \| "off" }` — only the owner in Settings chooses the approval mode. Off requires `ask_user` disabled and preauthorizes direct owner composer turns; a tool switch alone never opts in. `disabled` is the whole list of tools off by default: `glob`, `ask_user`, `peer`, `delegate`, `schedule`, `goal`, `mcp`, `sidebar`, `app_settings`, `server_settings`, plus switchable tools like `generate_image`. Locked tools (`read`, `write`, `edit`, `ls`, `grep`, `bash`, `workdir`) and unknown names return `400`. Read `GET /configuration` → `tools` first and send the full list |
| `PATCH` | `/sessions/:id` | `{ toolOverrides: { ask_user: false, peer: true, delegate: null } }` — pin switchable tools off/on for just this chat, or use `null` to follow the server again. `{ toolOverrides: {} }` resets all tools. In the app right-click a tab or chat → Session settings. `/clear` keeps these choices, and a title, purpose or `@name` the user set; automatically written ones start over. With `ask_user` explicitly off, proceed within the user’s explicit request without chat confirmations. Local and remote peers follow the receiving session’s preference within existing authority and defer new decisions. CLI Allow prompts follow this same switch. The session switch alone does not grant CLI or server permissions. |
| `PUT` | `/configuration/delegate` | `{ roles?: "defined" \| "any", policy: "defined" \| "allowlist" \| "any", models: string[] (≤ 50, each 3–200 chars), maxConcurrent: 1–8, maxCalls: 0–200, maxTurns: 0–200, maxMinutes?: 0–240, stallMinutes?: 1–240 }` (integers; 0 = no limit) |
| `GET` / `PUT` | `/system-model` | `{ model: { provider, model, thinkingLevel? } \| null, tasks?: { sessionTitle?, sessionPurpose?, sessionName?, groupName?, followUpSuggestions? }, refreshEvery?: 0–100, prompts? }` — helper model for session titles, purpose, `@name`, group names, API-chat follow-up suggestions and non-snapshot handoff summaries; `refreshEvery` re-checks title/purpose every N user messages (`0` = off). Omitted task flags and `prompts` keep their values. Overrides replace editable instructions only, not the data and output rules. |
| `GET` / `PUT` | `/fallback-model` | `{ model: { provider, model, thinkingLevel? } \| null }` — automatic fallback model |
| `GET` / `PUT` | `/image-model` | `{ model: { provider, model } \| null }` — enables/configures the `generate_image` tool |
| `GET` / `PUT` | `/model-roles` | `{ roles: Record<string, { provider, model }> }` — named LLM roles for one-shot completions (≤ 20 roles, names `^[a-z][a-z0-9-]{0,39}$`; the whole map is replaced) |
| `POST` | `/configuration/test` | `{ provider, model }` — smoke-test a chat or image model |

## Custom providers

For new connections use `createOnly: true` to reject duplicate custom IDs (409) rather than replace an existing connection. `keys[].maxConcurrent` (1–64) independently caps chat streams on each API key, including `primary`. Omit it to keep a saved cap (unlimited on a new key), send `null` to remove it. `keyRoundRobin: true` rotates available keys per chat request even without a cap; otherwise fill the first available key. Shared connection and model limits still apply.

| Method | Path | Body / notes |
|---|---|---|
| `GET` | `/providers` | Built-in and custom providers with auth status and login methods |
| `POST` | `/configuration/discover` | `{ baseUrl, api, providerId?, apiKey? }` — preview upstream `/models` without changing the connection; the form saves absent tracked IDs in `missingModels` (omit `apiKey` if stored on `providerId`) |
| `PUT` | `/configuration/providers/:id` | `{ name, baseUrl, api, authRequired, createOnly?, modelRevision?, missingModels?, maxConcurrent?, keyRoundRobin?, keys?: [{ id?, label?, key?, proxy?, maxConcurrent? }], models: [{ id, name?, contextWindow, maxTokens, reasoning, vision, imageGeneration?, imageApi?, icon?, disabled?, fromUpstream?, thinkingLevels?, catalogId?, defaultThinkingLevel?, defaultServiceTier?, serviceTiers?, maxConcurrent? }] }`. `maxConcurrent` (1–64, optional; unset = no limit): most requests at once, counted server-wide across every chat, subagent, `/btw`, helper call and image generation. On the connection it is shared by all its models; on a model it is a tighter limit inside that. Extra requests wait in line (the chat shows that it is waiting) instead of being sent and hitting `429` |
| `POST` | `/configuration/providers/:id/refresh` | Refresh upstream model list for a custom provider. On edits, echo the latest `modelRevision` in PUT; if it conflicts, reload rather than overwrite another editor’s model changes. |
| `DELETE` | `/configuration/providers/:id` | Delete an unreferenced custom provider |
| `DELETE` | `/providers/:id/credential` | Remove a stored provider credential (for adding keys or OAuth logins, direct the user to **Settings → Models** (PI SDK for subscription sign-ins, API for keys)) |

## Compaction, execution guard, and retention

| Method | Path | Body / notes |
|---|---|---|
| `GET` / `PUT` | `/compaction` | `{ auto: boolean, model: { provider, model, thinkingLevel? } \| null, thresholdPercent?: 30–95, keepRecentTokens?: 4000–100000, summaryMaxTokens?: 1024–16384, prepareAhead?: boolean, prompt?: { style?: "default" \| "concise" \| "code", instructions?, override? } }`. `prepareAhead` (default on) writes the summary in the background shortly before automatic compaction is due, so the chat waits less; its tokens count toward the chat's usage and budget even if the summary is never used. |
| `GET` / `PUT` | `/guard` | **Admin.** Partial boolean flags: `{ wipe?, disk?, fork?, permissions?, remoteExec?, systemPower?, forcePush? }` |
| `GET` / `PUT` | `/retention` | `{ enabled: boolean, days: 1–3650, onlyClosed: boolean }` (`GET` also returns `lastRun`, `lastDeleted`, `due`) |
| `POST` | `/retention/run` | Run session retention cleanup now (`{ deleted }`) |
| `PUT` | `/schedules/settings` | `{ historyDays: 0–365 }` — days finished one-time scheduled tasks are kept (`0` = never deleted) |

## Server extensions and shared settings

In Settings → Server extensions, **Reload server extensions** rescans local files and reloads the entire host without restarting the server. Use an admin connection and only trusted code. Paired devices can **Refresh list** to read the current list and settings, not apply file changes. Check individual rows for load errors even if the reload request succeeds.

| Method | Path | Body / notes |
|---|---|---|
| `GET` | `/server-extensions` | Loaded server extensions, tools, commands, routes |
| `GET` | `/server-extensions/errors` | Load and runtime errors (`?extension=name`) |
| `POST` | `/server-extensions/install` | Admin-only; `{ id, repo, ref, commit, host?, dir? }` — install a server extension from Git and reload |
| `POST` | `/server-extensions/reload` | Admin-only; reload all server extensions without restarting the server |
| `DELETE` | `/server-extensions/:extension` | Admin-only; uninstall a `managed` package from `<dataDir>/extensions` and reload. `external` files are owner-managed; for `missing` files reload to unload stale code. |
| `GET` / `PUT` | `/extensions/:id/settings` | Shared settings of one extension (client or server). `PUT` takes `{ settings: {...}, at?, origin?, keys? }`; `GET /extensions/settings` lists all |
| `GET` / `PUT` | `/client-settings/:key` | App settings shared by every device of this server; `PUT` takes `{ value, at?, origin? }` and replaces the whole value (read it first). Keys: `favModels` (`"<provider>\u0000<model>"` strings), `favDirs` (absolute paths), `favSkills` (`/` menu keys), `notificationPolicy` (`{ escalateMinutes: 0\|1\|2\|3\|5\|10\|15\|30\|60, quietPeers: boolean }`: minutes before an unread PC notification is also pushed to the phone; `quietPeers` silences agent-to-agent runs), `sidebar` (prefer the `sidebar` tool), `extensions` / `extensionStates` (client extensions; prefer the Extensions screen). Every open app follows a change at once |
| `GET` / `PUT` | `/sidebar/icons` | Chosen icons of sidebar projects and folders, kept apart from `sidebar`. `PUT` takes `{ key, icon }`: `key` is a folder path, repository root or `manual:<project id>`; `icon` is `{ image: "img:<id>" }`, `{ text?, color? }` or `null` for the automatic one. Prefer the `sidebar` tool |
| `PUT` | `/tool-icons` | Save or remove an item's icon file: `{ kind: "mcp" \| "skill" \| "role", id, cwd?, data }`. A role's `id` is `global/<name>` or `project/<name>`; `data` is a base64 PNG (at most 512 px, 64 KiB) or `null` |
| `GET` | `/sidebar/icon-file?dir=` | The picture in a folder's `.agents/icon.png`, shrunk to 128 px; 204 without a usable one. See [icons](icons.md) |

## Agent CLI accounts, notifications, groups, languages

| Method | Path | Body / notes |
|---|---|---|
| `PUT` | `/acp/failover` | **Admin.** `{ claude?, codex?, agy?: { enabled?, onSignedOut?, distribute?, roundRobin? } }` — switch a chat to the next account of the same CLI when its account runs out of usage (or, with `onSignedOut`, is signed out). See `agent-cli.md` for the other `/acp/*` routes |
| `GET` | `/notifications/devices` | Devices that get notifications (`id`, `name`, `os`, `app`, `enabled`, `live`, `push`). `DELETE /notifications/devices/:id` removes one; `POST .../:id/test` sends a test notification |
| `PUT` / `DELETE` | `/notifications/rules/:owner/:id` | `{ event, title, body? }` — an extra notification on an event (`owner` is an extension id; `pipaya` is reserved) |
| `PATCH` | `/groups/:id` | `{ name?, layout? }` — rename a split-window group (`GET /groups` lists them) |
| `GET` / `PUT` / `DELETE` | `/locales/:tag` | UI language packs: `PUT` `{ name, messages: { "<Korean source>": "<translation>" } }`. A device then picks it with `app_settings` → `language` |
| `GET` / `POST` | `/server/update` | **Admin.** Server self-update status; `POST { queue?: true }` waits for running sessions. Ask first |

## Startup-only environment variables

These are read once when the server process starts (changing them requires restarting the server):

`PIPAYA_HOST` (default `127.0.0.1`), `PIPAYA_PORT` (`8787`), `PIPAYA_DATA_DIR` (`~/.pipaya`), `PIPAYA_DB`, `PIPAYA_TOKEN`, `PIPAYA_WORKSPACE`, `PIPAYA_RESTRICT_WORKSPACE` (`1`), `PIPAYA_PROVIDER`, `PIPAYA_MODEL`, `PIPAYA_LOG_LEVEL`, `PIPAYA_CORS_ORIGINS`, `PIPAYA_PUSH_FCM` (`0` disables), `PIPAYA_TERMINAL` (`0` disables), `PIPAYA_MAX_SESSIONS`, `PIPAYA_DEVICE_TOKEN_IDLE_DAYS`, `PIPAYA_CLI_DELEGATE` (`unmanaged-claude` lets subagents run on a Claude Code CLI account; see `agent-cli.md`).

## Source map

`server/src/config.ts`, `server/src/auth-policy.ts`, `server/src/self-address.ts`, `server/src/routes/device-prefs-routes.ts`, `server/src/routes/configuration-routes.ts`, `server/src/routes/compaction-routes.ts`, `server/src/routes/guard-routes.ts`, `server/src/routes/retention-routes.ts`, `server/src/routes/system-model-routes.ts`, `server/src/routes/fallback-model-routes.ts`, `server/src/routes/image-model-routes.ts`, `server/src/routes/llm-routes.ts`, `server/src/routes/client-settings-routes.ts`, `server/src/extensions/routes.ts`.
