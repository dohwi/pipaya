# pipaya server

**English** · [한국어](README.ko.md) · [Project README](../README.md)

API-only pipaya: `pi-agent-core` + Bun + Fastify + SQLite. REST for commands and configuration; SSE/WebSocket for progress.
The server does not serve HTML, frontend assets or API documentation pages, and runs independently of `client/`.

```bash
cd server && bun install
bun run dev                     # starts with an empty model catalog
bun run typecheck && bun test
bun run start
```

See the [installation guide](https://pipaya.app/en/w/installation) to run the server as a service or in a container.

## Authentication

Token: `$PIPAYA_TOKEN`, or generated at `~/.pipaya/token`.
Send `Authorization: Bearer <token>` on all API calls except `GET /health`.
Browser EventSource/WebSocket cannot send headers. On `/events`, `/sessions/:id/events`, `/ws` and `/terminals/:id/ws` **only**, they pass `?ticket=`: a one-time ticket from `POST /stream-tickets` (Bearer token in the header) that opens one connection within 30 seconds, so the token itself never appears in a URL. `?token=` still works there for older clients.
CORS preflight is public to allow clients on a separate origin.
The token grants administrator access; use Tailscale or HTTPS and do not share it with untrusted clients.

```bash
TOKEN="$(< "$HOME/.pipaya/token")"
curl -H "Authorization: Bearer $TOKEN" http://<server-ip>:8787/configuration
```

Errors are JSON: `{ "error": { "code": "invalid_request", "message": "..." } }`. API messages and the `GET /tools` descriptions are English; translating the UI is the client's job.
Request schemas in `src/schemas.ts` and `src/configuration.ts` provide TypeBox validation and handler types.
Tests additionally validate response contracts; production avoids per-response validation overhead.

## Runtime configuration

Bun loads `.env` in the server working directory. See `.env.example`.

| Variable | Default | Purpose |
|---|---|---|
| `PIPAYA_HOST` / `PIPAYA_PORT` | `127.0.0.1` / `8787` | Listen address. Loopback by default, so only this machine can connect; set a private address (a Tailscale IP) or `0.0.0.0` to accept other devices. `install.sh` and the Docker image set it for you |
| `PIPAYA_DATA_DIR` | `~/.pipaya` | Database, token, default workspace |
| `PIPAYA_DB` | `<data>/pipaya.db` | SQLite path |
| `PIPAYA_WORKSPACE` | `<data>/workspace` | Startup default working directory. Change it at runtime with `PUT /configuration/workdir` (saved in SQLite, overrides this) |
| `PIPAYA_PROVIDER` / `PIPAYA_MODEL` | First configured model | Startup default; must name a registered custom provider/model; saved default takes priority |
| `PIPAYA_MAX_SESSIONS` | `200` | Most active (not closed) sessions at once; creating or reopening past it returns 409. `0` = no limit |
| `PIPAYA_DEVICE_TOKEN_IDLE_DAYS` | `90` | A paired device that has not connected for this many days loses its access and must pair again. `0` = never |
| `PIPAYA_LOG_LEVEL` | `info` | Fastify log level (`silent` disables logging). Credentials passed as `?ticket=` or `?token=` are redacted from request logs |
| `PIPAYA_PUSH_FCM` | _(on when credentials exist)_ | `0` disables. Otherwise sends Android push through Firebase Cloud Messaging with Google Application Default Credentials; see `server/builtin-skills/pipaya-client-extensions/references/notifications.md` |
| `PIPAYA_CORS_ORIGINS` | _(empty)_ | Extra allowed browser origins, comma separated (exact match; `*` = any). Loopback, Tailscale `100.64.0.0/10`, RFC1918 LAN, `*.ts.net` and Tauri origins are always allowed |
| `PIPAYA_TERMINAL` | `1` | `0` turns off terminals: interactive shells clients open on this server (the user's shell on Linux/macOS, PowerShell on Windows) |
| `PIPAYA_OPENROUTER` | `1` | `0` keeps the model picker on the OpenRouter list bundled with pi-ai: no request leaves the server (offline installs) |
| `PIPAYA_OPENROUTER_URL` | `https://openrouter.ai/api/v1/models` | Where the live list is read from (a mirror). The picture-making models are read from its `/images/models` sibling |

A fresh server has an empty catalog: there are no built-in providers and no environment-based authentication.
Saved custom providers and models are restored from SQLite on restart. API models are added from upstream only on explicit import or refresh, which can restore deleted IDs. Disable a model to keep its settings but hide it even after a refresh.
Register endpoints and models through `/configuration/providers/:id` (or the client's Settings → Models), then set keys with `/providers/:id/credential`.

## REST API

| Method | Path | Input / result |
|---|---|---|
| GET | `/health` | Public liveness. Also `version`, `protocol` and `minClientProtocol`; load figures only with a token |
| GET/POST | `/server/update` | Admin token only. GET: is a newer commit available on the branch this checkout tracks, and can the server restart itself. POST `{force?}`: move to it, reinstall dependencies and exit so the service manager restarts the new code. 409 `sessions_running` unless `force` |
| GET | `/tools` | Tool list and defaults |
| GET | `/models?provider=&configured=true` | Model catalog |
| GET | `/configuration/catalog?refresh=1` | OpenRouter's model list for the model picker: fetched live, cached for 6 hours in `<data>/openrouter-catalog.json`; `refresh=1` fetches it now. Also `updatedAt`, `live`, `stale`, `error` |
| GET | `/providers` | Provider availability, no keys |
| PUT | `/providers/:id/credential` | `{key}` |
| DELETE | `/providers/:id/credential` | Remove stored key |
| GET | `/workspace` | Default working directory (`root`) and the directories sessions use |
| PUT | `/configuration/workdir` | `{path}`: absolute existing directory, or `null` to restore the startup default |
| GET | `/fs/dirs?path=&hidden=` | Sub-directories of an absolute path (folders only) for pickers |
| POST | `/fs/dirs` | `{parent,name}`: create a folder |
| POST | `/sessions` | Optional `{title,cwd,provider,model,thinkingLevel,systemPrompt,tools}`. `cwd` is an absolute existing directory anywhere on the server, or relative to the default working directory (created if missing) |
| POST | `/sessions/:id/compact` | Optional `{customInstructions}`. Summarizes older messages; the model then sees the summary instead of them (the stored transcript is unchanged). 409 while running or too short, 502 if the summary model fails |
| GET/PUT | `/compaction` | `{auto, model, thresholdPercent}`. Auto-compaction runs before a prompt once the context reaches `thresholdPercent` (30–95, default 90) of the model window. `model` is `{provider, model, thinkingLevel?}` or `null` = use the session's own model for the summary |
| GET/PUT | `/system-model` | `{model, tasks?, refreshEvery?}`: the light model that writes session titles, `purpose` (role), optional `@name`, and group names in the background. `model` is `{provider, model, thinkingLevel?}` or `null` = off; `refreshEvery` (`0` = off) re-checks auto-written title/purpose every N user messages |
| GET | `/sessions?limit=&before=&beforeId=&closed=` | Sessions; pass `nextBefore` and `nextBeforeId` together for the next page |
| GET/PATCH/DELETE | `/sessions/:id` | Read/update/delete a session; PATCH also accepts `closed` |
| POST | `/sessions/:id/messages` | `{text,mode?,images?,files?}`; async `202` |
| GET | `/sessions/:id/messages?after=&limit=` | Persisted transcript, ordered by `seq` |
| GET | `/sessions/:id/status` | Includes the streaming partial message for late joiners |
| GET | `/sessions/:id/usage` | Token/cost totals |
| POST | `/sessions/:id/abort` | `{aborted}` |
| POST | `/sessions/:id/queue/cancel` | Body `{mode: steer|follow_up, text, deferred?}`; removes one undelivered queued message → `{cancelled}` |
| GET | `/continuations` | Open chats eligible to resume after a limit or temporary error |
| POST | `/sessions/:id/continue` | Resume the listed history `revision` once; `202`, or `409` if stale |
| POST | `/sessions/:id/retry` | Retry after failure/abort; `202` |
| POST | `/sessions/:id/fork` | Optional `{atSeq,title}` |
| GET | `/skills?cwd=` | Skills visible from `cwd` (default: server default directory) with global/project on-off state |
| PUT | `/skills/:name` | `{scope:"global"\|"project",enabled,cwd?}`; project scope accepts `enabled:null` to drop the override |
| GET | `/locales` | UI language packs: `[{tag,name,owner?,messages,updatedAt}]` (built-in `ko`/`en` are not listed) |
| GET | `/locales/:tag` | One pack: `{tag,name,owner?,messages,updatedAt}` where `messages` maps the Korean source string to its translation |
| PUT | `/locales/:tag` | `{name,messages,owner?}`; `ko` and `en` are reserved. Max 20 packs, 3000 messages each. A pack owned by one extension is `409` for another. Saving identical content is a no-op (no event, same `updatedAt`). Emits `locales_updated` |
| DELETE | `/locales/:tag?owner=` | Remove a pack (idempotent); with `owner`, only if that extension published it |
| GET | `/sessions/:id/context` | Context snapshot (AGENTS.md files, enabled skills, effective system prompt) |
| GET | `/activity` | Per-session running/pending-question state for sidebar indicators |
| GET/POST | `/groups` | Session groups (named split-pane layouts, 2-8 sessions). Without `name` the server uses `Group N`; clients normally send a localized name |
| PATCH/DELETE | `/groups/:id` | Rename or re-layout a group; delete it. A group left with fewer than two sessions (closed or deleted sessions leave their group) is removed by the server and emits `group_deleted` |
| GET | `/terminals/info` | What the server offers for terminals: `{enabled, platform, pty, windowsBuild?, shell, shells[], max}`. Linux/macOS run the user's shell in a PTY and Windows runs PowerShell (`pwsh`, else `powershell`, else `cmd`) in ConPTY (`pty: true`), falling back to pipes (`pty: false`) only if PTY is unavailable |
| GET/POST | `/terminals` | Open shells (in memory only: a restart ends them). `POST {cwd?, shell?, title?, cols?, rows?}`; ids start with `term_` and may stand in a group layout beside sessions |
| PATCH/DELETE | `/terminals/:id` | Rename; end the shell (`terminal_closed`, and it leaves its group) |
| WS | `/terminals/:id/ws` | Attach (`?ticket=`, see above): `hello`, then the kept output (binary), then live output. Send `{type:"input",data}` / `{type:"resize",cols,rows}`; `{type:"exit",code}` when the shell ends |
| GET | `/extensions/settings` | All client-extension settings, keyed by extension id |
| PUT | `/extensions/:id/settings` | `{settings}`: a JSON object owned by the extension (max 16,000 chars) |
| DELETE | `/extensions/:id` | Remove an extension's stored settings |
| GET | `/notifications/status` | `{pushConfigured,providers}` |
| GET | `/notifications/devices` | Devices that have connected with this token (`id`, `platform`, `name`, `os`, `app`, `live`, `push`, `lastSeen`); push tokens are never returned |
| PUT/DELETE | `/notifications/devices/:id` | Device presence heartbeat (`platform`, `focused`, `enabled`, `visibleSessionIds`, optional `name`, optional mobile `push` token) / remove the device (it is told through a `device_revoked` event and stops reporting) |
| POST | `/notifications/:id/received` | A device confirms it showed a notification, so delayed mobile push is skipped |
| POST | `/notifications` | `{source,notification:{title,body?,kind?,sessionId?,key?}}`. Rate limited to 5 per 10 s per source; `source: "pipaya"` is reserved for built-in notices |
| PUT/DELETE | `/notifications/rules/:owner/:id` | Per-extension rule that replaces the default notice for `run_finished` / `question_requested` (max 5 per owner); `DELETE /notifications/rules/:owner` removes all |
| GET | `/questions?sessionId=` | Questions the agent is waiting on (`ctx.ask`) |
| POST | `/sessions/:id/questions/:toolCallId` | `{answer}` (or `{answers}` for several questions) |
| GET | `/mcp` | Configured MCP servers, connection status, and exposed tools (`env`/`headers` values masked) |
| POST | `/mcp` | Add one MCP server (`{name,enabled,transport,...}`, admin-only; `201` or `409` on duplicate) |
| PATCH/DELETE | `/mcp/:name` | Update one MCP server in place (`env`/`headers` merge keys, `null` removes a key) or delete it (admin-only; `404` if missing) |
| PUT | `/mcp` | Replace the entire `{servers:[...]}` MCP list (admin-only; masked values keep stored secrets) |
| POST | `/mcp/reload` | `{name?}` reconnect one MCP server or all (admin-only) |
| GET | `/events/history?sessionId=&after=&limit=` | Persisted events and latest cursor |
| GET | `/events/types` | Machine-readable event payload schemas |

Message modes: `prompt` starts an idle session; `steer` injects into an active run; `follow_up` queues for after it. With `mode: follow_up`, `command: {name: "compact", instructions?}` queues the command instead of a message: the server runs it when the run ends, in order with the other follow-ups (messages queued after it wait behind it, and a stopped run drops them). `text` is what the queue shows. `queue/cancel` takes `deferred: true` for those held items.
Invalid state returns `409`. `systemPrompt` and `tools` are frozen after the first message.
Thinking levels: `minimal`, `low`, `medium` (default), `high`, `xhigh`, `max`.
Disabling reasoning with `off` is not supported; existing `off` sessions migrate to `medium`.
Models without reasoning support ignore the selected strength.

**Audio and video attachments** (native GPT-6.3 Astra chats). Check `audioInput` and `videoInput` on the selected `/models` entry. Send `files: [{name, data, media, mediaTarget}]` with base64 `data` and the selected model’s `mediaTarget` from `/models`. If the destination changed, review it before resending. Omit both media fields for a regular file. Every upload is saved under `.pipaya/uploads` in the session workspace and remains accessible to the agent's normal file tools. Only marked attachments are included as media in the current exchange. If the agent switches working folders, the server continues reading the original upload without copying it.

- `media: "audio"` sends the original audio, not a transcript. Use WAV, MP3, M4A, WebM or Ogg (including Opus). Keep recordings under 20 minutes each and within 32 MiB total per message. The record button adds a file to the draft; it does not start dictation or send the message.
- For WebM, use `media: "audio"` only for audio-only recordings. Use `media: "video"` if there is a video track. The app checks the track list in the first 96 KiB rather than relying on the browser’s MIME type. If the list is missing or incomplete, the app keeps the attachment as a regular file. The server rejects conflicting media markers instead of switching from video excerpts to original audio.
- `media: "video"` accepts MP4, M4V, MOV and WebM. Install FFmpeg and ffprobe with `fd` input support on the server and restart it. The server answers the model's `video_read` requests with metadata, JPEG frames and PCM audio for requested sections, not the whole video. Limits: 50 MiB per file, 100 MiB total uploads per message, 16 video calls and 32 MiB of decoded replies per run. Each continuation is another model request. The model keeps the requested samples across tool calls in the same exchange. After the last allowed read it can still use other tools and answer from those samples.
- Use a Responses connection that supports [audio input](https://developers.openai.com/api/docs/guides/audio-understanding) and [client video reads](https://developers.openai.com/api/docs/guides/tools-video-understanding). For a Chat Completions connection named `cliproxy` or pointed at the OpenAI API, marked Astra requests use `/responses` on the same endpoint. On `cliproxy` connections, Pipaya uses a private function call instead of native `video_read` ([CLIProxyAPI#9161](https://github.com/router-for-me/CLIProxyAPI/issues/9161)). The model receives metadata and can request timestamped images (up to 1024 px on the long edge) and audio excerpts. This requires function calling, image and audio input, not proxy-side video uploads. A proxy or account may not support every capability. Other models keep regular file attachments.

**Session token budget** (native chats only, off by default): `/budget` shows usage, `/budget 50000` sets the cumulative threshold, and `/budget off` clears it (`PATCH /sessions/:id` with `tokenBudget` set to a positive integer or `null`). At 80% the app warns you. Once reached, the session pauses before new tools or another model turn. Raise or clear the threshold and send a message to continue. An active goal pauses separately; use `/goal resume` to resume it.

This counts reported non-cache input and output from retained history, including delegate results and compaction usage once. Rewinding can reduce the count. In-flight batches can overshoot; unreported usage, helper calls and `/btw` are not metered. This is not a billing limit.

## Skills

Skills follow the [Agent Skills](https://agentskills.io/specification) layout (`<name>/SKILL.md` with `name` + `description` frontmatter).

| Source | Location |
|---|---|
| Global | `~/.agents/skills/` of the server user |
| Project | `.pi/skills/` and `.agents/skills/` from the session directory up to the git root (or `/` without a repository) |
| Built-in | `server/builtin-skills/` (scope `builtin`), on in every project, lowest priority, can be switched off like any skill |

Nearer directories win name collisions, project skills beat global ones, and both beat built-in ones (replacing a built-in skill by name is silent). Invalid files are skipped with a warning (`GET /skills` → `warnings`).
Skills with `disable-model-invocation: true` are listed but never offered to the model.

On/off state is stored in SQLite (`settings.skills`), not in the skill folders: a **global** default, plus optional **per-project** overrides
keyed by the git root. Effective state = project override, else global default. Everything is enabled by default.

Enabled skills are added to the system prompt as an `<available_skills>` block (name, description, path); the model loads a skill by reading its `SKILL.md`.
Like `AGENTS.md` files (re-read from disk each run; the first-run **context snapshot** keeps only the base prompt, tools and cwd), skills always follow the *current* settings: toggling applies to running sessions
from their next message (`GET /sessions/:id/context` → `skills` / `effectiveSystemPrompt` show the live set). The leading system message is only rewritten
when the enabled set really changed, so the provider prompt cache stays warm otherwise. Without the `read` tool nothing is advertised. The `read` tool
may open files inside the currently enabled skill folders even though they are outside the working directory; nothing else outside it is readable. Changes emit `skills_updated`.

## Model configuration API

All changes are server-side and shared by clients connected to that server.

| Method | Path | Purpose |
|---|---|---|
| GET | `/configuration` | Custom providers, saved/effective defaults; never returns secrets |
| PUT | `/configuration/providers/:id` | Create/update a custom endpoint |
| DELETE | `/configuration/providers/:id` | Remove endpoint and stored key |
| PUT | `/configuration/defaults` | `{provider,model}`; JSON `null` resets to the startup default (`PIPAYA_PROVIDER`/`PIPAYA_MODEL`) or the first configured model |
| POST | `/configuration/test` | `{provider,model}`; `{ok,durationMs,text?,error?}` |
| GET | `/model-roles` | `{roles: {name: {provider,model}}}`. Named model slots such as `light` or `summary`; names are free-form (`^[a-z][a-z0-9-]{0,39}$`, max 20) |
| PUT | `/model-roles` | `{roles}` replaces the whole table; every model must exist, `{roles:{}}` clears it. Emits `configuration_updated` with `scope: "model-roles"` |
| POST | `/llm/complete` | One-shot completion, no session or tools. `{input, role? \| provider+model, system?, maxTokens?}` → `{text, provider, model, role, stopReason, usage}`. A role without a mapping uses the default model. Only the text you send is used; 502 if the provider fails |

Custom provider body:

```json
{
  "name": "Local Ollama",
  "baseUrl": "http://model-host:11434/v1",
  "api": "openai-completions",
  "authRequired": false,
  "models": [
    {
      "id": "qwen3:8b",
      "name": "Qwen 3 8B",
      "contextWindow": 32768,
      "maxTokens": 4096,
      "reasoning": false,
      "vision": false
    }
  ]
}
```

- API formats: `openai-completions`, `openai-responses`, `anthropic-messages`.
- Provider IDs: lowercase letter followed by lowercase letters/digits/`_`/`-`, max 64 chars.
- Model IDs are manual. Context window: 128–10,000,000; output limit: 1–context window.
- Custom endpoint URLs must be HTTP(S), without embedded credentials, query or fragment.
- Connection tests send real model requests: up to 32 output tokens, 30s timeout; charges may apply.
- Endpoint edits apply on the next request. Default changes affect new sessions only.
- Optional request limits (1–64): `maxConcurrent` on the connection caps how many requests it runs at once across every session, subagent and helper call; `maxConcurrent` on a model adds its own cap inside that. Extra requests wait in line (chats before helper calls) instead of being sent, and the waiting session gets an ephemeral `run_queued` event. Left out = no limit.
- Deleting providers/models referenced by defaults or sessions returns `409`.
- Custom pricing is not configured, so their recorded cost is zero, not necessarily free.

## Events

SSE: `GET /events` or `GET /sessions/:id/events`. Filter with `?types=a,b`.
Replay with `Last-Event-ID` or `?after=<id>`, then continue live; no cursor means live-only subscription.

Envelope: `{id,sessionId,type,ts,data}`. Persisted events use a global cursor; `id: 0` events are ephemeral.
Use `GET /events/types` for payload schemas. Event logs expire after seven days; transcripts are retained separately.

| Types | Persisted |
|---|---|
| `session_created`, `session_updated`, `session_deleted`, `session_forked` | Yes |
| `run_started`, `run_finished` | Yes |
| `agent_start`, `agent_end`, `turn_start`, `turn_end` | Yes |
| `message_start`, `message_end` | Yes |
| `message_update` | No; assistant deltas |
| `tool_execution_start`, `tool_execution_end` | Yes |
| `tool_execution_update` | No; partial tool output |
| `question_requested`, `question_resolved`, `message_queued`, `message_dequeued` | Yes |
| `provider_updated`, `configuration_updated`, `locales_updated`, `extension_settings_updated`, `group_*` | Yes |
| `notification` | No; addressed to one device, not replayed |

`message_end` contains `{seq,message}`. `run_finished` contains `{status,error,durationMs,usage}` and signals idle.
Subscribe before sending a prompt; replay does not recover ephemeral deltas.

WebSocket `/ws`: send `{id?,op,...args}`; receive `{type:"ack",id,ok,result|error}` and `{type:"event",event}`.
Operations: `subscribe {sessionId?,after?,types?}`, `unsubscribe {sessionId?}`, `prompt {sessionId,text,mode?,images?}`,
`abort {sessionId}`, `answer {sessionId,toolCallId,answer}`, `ping`.

## Storage and safety

```text
~/.pipaya/
├── pipaya.db       # sessions, messages, events, model settings, defaults, credentials
├── pipaya.db-wal   # SQLite managed
├── pipaya.db-shm
├── pipaya.db.lock  # held by the running server: a second one does not start on the same database
├── token            # 0600
└── workspace/
```

SQLite provides indexed queries and transactional configuration updates. API keys are **unencrypted**;
the default directory is created with `0700`, and new databases with `0600`.
Use a SQLite-aware backup or stop/checkpoint before copying; do not copy only the database while it is running.
Existing `server/data` is not auto-imported; set `PIPAYA_DATA_DIR=./data` to keep using it.

The auth token and the data directory (`0600` / `0700`) are never printed to logs; `?ticket=` and `?token=` are redacted. `bash` child processes and terminals do not inherit any `PIPAYA_*` variable.

Custom URLs intentionally allow LAN/Tailscale server-side requests; configure only trusted endpoints.
`bash` is **not sandboxed** and runs as the server user. On Linux and macOS its commands run, where possible, at a lower CPU priority (`nice` +10 relative to the server) so they compete less with it for CPU. Tools run without asking, so isolate the server in a container/VM.

### Built-in skills

`pipaya-client-extensions` documents the client's extension system for agents that change the client. Its `references/` hold the extension documentation. Add another built-in skill by creating `builtin-skills/<name>/SKILL.md`.

## Client compatibility and self-update

`protocol` (see `src/version.ts`) is an integer raised only when REST/WebSocket/SSE shapes change in a way an older peer cannot cope with; adding a field or a route does not raise it. Clients send theirs in `X-Pipaya-Protocol` (or `?protocol=` for EventSource/WebSocket). One below `minClientProtocol` is refused with `426 client_too_old` on every route except `/health`, so the app can tell its user to update. The WebSocket `hello` frame carries the same three values.

`GET/POST /server/update` follow the rolling `latest` release (the commit its tag points to, moved only by a version bump), not every commit on main. It works only when something restarts the process afterwards: a systemd/launchd service made by `install.sh` (detected automatically), or any supervisor with `PIPAYA_SELF_UPDATE=1`. `PIPAYA_SELF_UPDATE=0` turns it off. Docker images, compiled binaries and a checkout on a detached HEAD (a pinned tag or commit) report why they cannot. Before any code is replaced, the commit the tag names must lie on the history of the release branch (the remote's default branch; `PIPAYA_RELEASE_BRANCH` for a fork that releases from another): a tag moved to a commit from anywhere else is refused with `409 update_untrusted`, and `502 update_unverified` when the branch cannot be asked. Either way nothing is changed.
