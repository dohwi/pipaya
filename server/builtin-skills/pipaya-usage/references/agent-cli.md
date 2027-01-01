# Agent CLI sessions (Claude Code, Codex, Antigravity, GitHub Copilot)

pipaya can run a chat on an agent CLI instead of a model API. The CLI runs on the server under its own login, speaks ACP to pipaya, and its turns appear in the normal chat view. Each CLI is its own provider: `acp-claude`, `acp-codex`, `acp-agy`, `acp-copilot`. Copilot supports interactive ACP chats only. Use in-app GitHub device sign-in; the local marker is not a live token check. The owner’s limits panel can show a single GitHub handle for an auto-named profile. Email and quota readings are unavailable. If device login fails, check GitHub authorization and the server credential store first. Only the owner can approve plaintext fallback for a private managed profile in Settings, either with **Agree and open GitHub** for this sign-in or when the CLI asks. Copying the link does not grant permission. Never enable it automatically or change storage settings.

## Accounts (profiles)

An **agent profile** is one signed-in CLI account. Its `id` (slug `^[a-z0-9][a-z0-9-]{0,30}$`) is part of every model id:

- `acp-claude/<profile>`: the CLI's own default model for that account.
- `acp-claude/<profile>/<value>`: a specific model the CLI reports (each profile's `models.list[].id` is `<profile>/<value>`).

## Hide or restore a CLI model

1. Call `server_settings` with `{"action":"show","section":"cli"}`. Match the exact CLI (`agy` for Antigravity), profile and model by `name`, `alias` and raw `value`. This is the cached catalog, including hidden entries. `available:false` means the value is no longer cached; you can clear a saved hide but cannot make the CLI offer the model. An empty catalog does not prove a model is absent. If needed link to `[Antigravity accounts](pipaya://settings/acp:agy)` (Settings → Models → CLI) for refresh or login. Never ask for a token or login code.
2. If the user made the change conditional on non-use, check active sessions, defaults, role mappings, schedules, subagent definitions and relevant automations first. Include `acp-agy/*/<value>` auto-account references. If the scope or usage is uncertain, say what you cannot verify; do not assume it is safe or silently apply to every account.
3. For “disable Hydrogen in AGY” meaning hide it from selection, use the returned `profile` and raw `value`, not the display name or `<profile>/<value>`: `{"action":"set","section":"cli","values":{"profile":"<profile>","value":"<value>","hidden":true}}`. Use `false` to restore. Skip an already satisfied change. Read `cli` again and verify that exact row.
4. This changes picker visibility and new selections, not the CLI installation, account, external service or existing sessions. It is not a hard execution block. Do not disable the account, remove the model, or replace the profile list. The synthetic `default` entry cannot be hidden.

## Compaction and account switching

Use `server_settings` sections `cliCompaction` and `failover` (`server-settings.md`), for every account of a CLI. Accounts, sign-in, proxies and order: `[CLI accounts](pipaya://settings/acp)`.

`failover` → `{agy: {distribute: true}}` (also `claude`, `codex`, `copilot`) enables parallel distribution independently of refusal switching. Default off. New automatic chats and `*/<model>` workers use eligible accounts in priority order, skipping full accounts when possible. Excluded accounts do not participate. Add `roundRobin: true` to alternate eligible accounts per new automatic task rather than filling the first. Only pool accounts trusted with the same work.

After a usage reset, open **Work status** and choose **Resume all** beside the status filter. Only the matching visible chats with a usage-limit or temporary-error badge are included. A CLI receives a new instruction to check existing work before continuing. This is manual, not an automatic retry at reset.

## HTTP reference (authorized integrations only)

| Method | Path | Body / notes |
|---|---|---|
| `GET` | `/acp/profiles` | Profiles with `provider`, `model` (the default-model id), `setup` (`installed`, `loggedIn`), `account` and `models` (`defaultModel`, `list`). Paired devices and extensions get no account details |
| `PUT` | `/acp/profiles` | **Admin.** `{ profiles: [{ id, label, agent: "claude" \| "codex" \| "agy" \| "copilot", enabled, configDir?, autoLabel?, hiddenModels?, modelOptions?, maxConcurrent? }] }` (max 30). Replaces the whole list: `GET` first and send every profile back. Add `?base=<ids you read, comma-separated>` to get `409` (`profiles_changed`) instead of overwriting when accounts were added or removed since. `configDir` must be absolute and unique per profile (default `<data>/acp-profiles/<id>`); `hiddenModels` are CLI model values left out of the picker; `modelOptions` maps a CLI model value (`default` = the account's own entry) to `{ name?, defaultThinkingLevel?, defaultServiceTier?: "default" \| "priority" }`: an alias shown instead of the CLI's name, and the strength and fast mode new chats on that model start with. A strength or fast mode the CLI does not offer on that model is rejected (`400`); `GET` shows what each model offers in `models.list[].levels` / `.fast` |
| `PUT` | `/acp/compaction` | **Admin.** How each CLI compacts its own context, for every account of it: `{ claude?: { auto: boolean, thresholdPercent: 30..95 \| null }, codex?: { tokenLimit: 20000..2000000 \| null } }` (only the CLIs named change; `null` = the CLI's own default). Claude: `auto: false` sets `DISABLE_AUTO_COMPACT`, a percent sets `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` (it can only compact earlier than Claude Code's own threshold). Codex: `model_auto_compact_token_limit`. Antigravity has none. Applies to CLIs started afterwards; `GET /acp/profiles` returns the current values in `compaction` |
| `POST` | `/acp/profiles/:id/models` | **Admin.** Re-read that account's model list |
| `POST` | `/acp/profiles/:id/check` | **Admin.** Re-check that the CLI starts and is signed in |
| `POST` | `/acp/refresh` | **Admin.** `{ id? }`: re-read models (and limits) of every enabled account, or one |
| `GET` | `/acp/usage` | `?id=&refresh=1`: remaining plan allowance per signed-in account, as the CLI itself reports it. `refresh=1` runs the CLI now instead of returning the cached reading |
| `POST` | `/acp/tools/:agent/install` | **Admin.** Install that CLI on the server |
| `PUT` | `/acp/settings` | `{ sessionMode: "chat" }`. CLIs only run as chats now; `"terminal"` is rejected (`400 terminal_mode_removed`) |

`maxConcurrent` (integer **1–64**, omitted = unlimited) limits simultaneous turns on one profile across all models and sessions on this server. For example, set `maxConcurrent: 3` on **each** of `agy-1` and `agy-2` for two independent queues. Preserve this field on other profiles when replacing the list. Extra turns wait in order; changing the limit wakes eligible waiters without interrupting active turns. Idle chats take no slot. After automatic switching the new account's limit applies.

Pipaya subagent steps count against the account they use. To avoid deadlock, parallel subagents on the same account as their parent CLI chat share its slot and can exceed the configured limit. If two accounts each have a limit of 1 and delegate to each other, both can wait until the delegation timeout. This limits turns, **not** individual upstream requests: Antigravity's internal subagents and `/swarm` workers run inside the CLI and cannot be gated by pipaya.

**Admin** routes return `403` for paired devices. Client extensions can only `GET /acp/profiles` and `GET /acp/usage` (cached readings, no account details).

## Using a CLI session

- **Start one** like any session, with the CLI model: the model picker, `POST /sessions` with `provider: "acp-claude"` and `model: "<profile>"` or `"<profile>/<model>"`, or `peer` `create` with that `provider/model` (from `list_models`).
- **Switching models**: within the same CLI account, another model of that account switches in place. Each CLI account keeps its own conversation memory, so moving a chat that has messages to anything else (an API model, another CLI, or another account of the same CLI) is a **handoff**: picking it in the model picker applies on the next message, and pipaya starts a new session seeded with a summary of this one. `POST /sessions/:id/handoff` `{ model, provider?, thinkingLevel?, snapshot? }` does it directly; `PATCH /sessions/:id` across accounts returns `400 agent_locked`. An empty chat just takes the new model.
- **Permission mode**: the CLI's own modes (e.g. ask before edits / accept edits) are in the chat settings, or `POST /sessions/:id/acp/mode` `{ modeId }` (admin). Modes that skip approval warn first.
- **Allow prompts** follow the same `ask_user` setting as questions. There is no separate CLI approval switch. Turning questions off in a chat declines requests needing confirmation without granting execution (except mandatory Always ask). With Questions and approvals set to Off, the owner’s direct composer messages can receive plain one-time approvals, including on automatic account switches. A legacy restriction still prevents that grant until the owner explicitly turns on questions in the chat. Server approvals are separate.
- **Chat commands**: `/retry` continues interrupted work without deleting CLI history. `/compact` requires an advertised native command. `/budget` pauses on missing per-turn usage; `/budget off` removes the limit. `/btw` requires a configured system model and explicit selection (recent text sent separately; API charges possible). Rewind is unavailable. A fork carries recent text through the selected turn into an independent conversation.
- **Delegation**: a subagent runs pipaya's own tool loop, so a CLI model serves it only as a tool-free inference engine. Antigravity (`acp-agy/<profile>/<model>` or `acp-agy/*/<model>`, agy 1.5.28+, not on Windows) works with no switch: each call runs in a throwaway home with only a copy of the login, and agy's own tools are removed or denied before they run. Claude Code (`acp-claude`) needs the operator to start the server with `PIPAYA_CLI_DELEGATE=unmanaged-claude`. Codex cannot be a subagent; use an API or PI SDK model there. CLI subagents take text only.
- **Speed**: pipaya starts the CLI before the first message (when a chat is created, opened or its model changes) and keeps a few idle ones warm. On desktop, briefly hovering an older CLI tab can prepare one process without reopening its conversation. This hint is optional and excludes Pi.
- **Usage limits** count against the CLI account's own plan, not an API key; `GET /acp/usage` shows what is left.

## Source map

`server/src/acp/profiles.ts`, `server/src/acp/catalog.ts`, `server/src/acp/quota.ts`, `server/src/acp/delegate-capability.ts`, `server/src/routes/acp-routes.ts`, `server/src/routes/sessions-routes.ts`, `server/src/auth-policy.ts`.
