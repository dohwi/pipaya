# MCP servers

MCP (Model Context Protocol) servers are configured on the pipaya server (`settings.mcp_servers` in SQLite) and shared across all sessions. Connected servers expose their tools as `mcp_<server>_<tool>` (capped at 200 per server and 128 total across all servers).

## Preferred way: the built-in `mcp` tool

Use the built-in `mcp` tool whenever it is enabled in the session — it works identically on Linux, macOS, Windows, Docker, and Tauri desktop without needing the server port or bearer token:

- `mcp(action="list")` — see configured servers, connection status (`ready` / `connecting` / `error` / `off`), env/header key names (never values), and exposed `mcp_<server>_<tool>` names.
- `mcp(action="add", name=..., transport="stdio"|"http", ...)` — register one server (defaults to `enabled: true`) and wait briefly for it to connect.
- `mcp(action="update", name=..., ...)` — patch one server without touching others. `env` and `headers` merge keys (`null` removes a key; omitted keys preserve stored secrets). `allowTools` / `denyTools` / `skills` accept `null` to clear.
- `mcp(action="enable"|"disable", name=...)` — switch a server on or off.
- `mcp(action="remove", name=...)` — delete a server.
- `mcp(action="reload", name=?)` — reconnect one server (or all if `name` is omitted).

When `add`, `update`, `enable`, or `reload` succeeds, the server connects immediately and the new `mcp_<server>_<tool>` tools become available on the next turn.

If a connected server's connection closes on its own (a stdio process exits or crashes), its tools stay listed and the next call restarts it once for all waiting calls; a call that was running when it closed fails and is **not** retried (it may or may not have run). After the restart only the tools it lists again (under the current `allowTools`/`denyTools`) are sent, and new or changed server instructions are shown before use. If it cannot start again, it shows `error` and its tools are removed.

### Common recipes

- **Python (`uvx`)**: `transport: "stdio"`, `command: "uvx"`, `args: ["mcp-for-blender"]`.
- **Node (`npx`)**: `transport: "stdio"`, `command: "npx"`, `args: ["-y", "@modelcontextprotocol/server-filesystem", "/path"]`. On Windows, if `npx` fails with `ENOENT` because it is a `.cmd` shim, use `command: "cmd"`, `args: ["/c", "npx", "-y", ...]`, or the full path to `npx.cmd`.
- **Custom binary paths (Windows/macOS/Linux)**: pass absolute paths directly in `command` or `env` (e.g. `env: { OPENSCAD_PATH: "C:\\Program Files\\OpenSCAD\\openscad.exe" }`).
- **Streamable HTTP**: `transport: "http"`, `url: "https://example.com/mcp"`, optional `headers`.
- **PATH caveats**: stdio commands run inside the **server process's** environment (filtered by default; set `inheritEnv: true` to pass host env excluding `PIPAYA_*`). In macOS GUI/Tauri builds or Docker containers, tools like `uvx` or `npx` may not be on the default PATH — check `which uvx` / `where uvx` or pass an absolute path.

### Attached guide skills (`skills`)

- Set `skills: ["mcp-browser-guide"]` (up to 8 skill names) on any MCP server via Settings → MCP servers or `mcp(action="add"|"update", skills=[...])` so agents automatically receive usage instructions and pitfalls before calling that server's tools.
- Editing `skills` never disconnects or reconnects a live MCP server.
- **Deferred mode (> 15 total MCP tools)**: attached skill bodies are injected automatically into the `mcp_search` tool result the first time a session loads tools from that server (and re-displayed whenever `mcp_search(loadServer: "<name>")` is called explicitly).
- **Non-deferred mode (≤ 15 total MCP tools)**: attached skills are listed in `<mcp_guides>` in the system prompt so the agent reads them before first use.
- **Tip**: mark dedicated MCP guide skills with `disable-model-invocation: true` (manual-only) so they don't clutter `<available_skills>` in unrelated chats, while still auto-delivering whenever their attached MCP server is used.

### Server-sent instructions (`InitializeResult.instructions`)

- When an MCP server sends `instructions` in its initialize response, pipaya shows them to the model as **untrusted usage hints** scoped to that server's tools: escaped, wrapped in `<mcp_server_instructions server=".." trust="untrusted">`, capped (4k chars per server, 8k total in the system prompt). They never override the user, system/developer instructions, AGENTS.md, policies or tool permissions. Attached guide skills (above) are separate and unchanged.
- Kept in memory for the current connection only (cleared on reconnect/error, never written to the DB, tool cache or logs).
- **Deferred mode**: shown in the `mcp_search` result the first time a session loads that server's tools; later loads show a one-line pointer; `mcp_search(loadServer: "<name>")` re-shows them.
- **Non-deferred mode**: inlined in the system prompt for servers that have at least one tool offered (respects `allowTools`/`denyTools` and switched-off tools).
- **Before first use**: if a tool is called before its server's instructions were seen in the current context (lazy stdio start, changed after reconnect, after compaction, cut by the size cap), that call is **not executed**; the result shows the instructions and the model calls again. This is checked again on the exact connection the call is sent on, so a reconnect between the check and the call (HTTP session expiry, reload, config change) that brings new or changed instructions also holds the call; the automatic retry after an HTTP session expiry still runs when the instructions are unchanged (or absent on both sides). If the server cannot connect, the call reports the connection error.
- **No dedicated off switch**: to stop a server's instructions, disable the server or hide all of its tools (`allowTools: []`). Fix bad instructions on the server side.

### Skills served by the MCP server (`serverSkills`, MCP Skills extension)

- A server that serves skills (SEP-2640: `capabilities.extensions["io.modelcontextprotocol/skills"]`, or one that only advertises `resources` and answers a one-off `skills/list` probe, as Python SDK servers do on protocol 2025-11-25) has them listed after it connects, off the tool-loading path: a missing method, error or timeout just means "no skills".
- Only metadata is kept (name, description, file URIs, sha256 digests; up to 32 skills per server), in memory for the current connection. It is refreshed on reconnect and on `notifications/resources/list_changed`, and dropped when the server disconnects, fails or is switched off. Invalid entries (bad name, name ≠ folder, empty or > 1024-character description, bad digest) are skipped.
- The agent sees them in the system prompt as `<server>:<skill>` inside `<available_skills source="mcp" trust="untrusted">` (both deferred and non-deferred mode; two servers may serve the same skill name) and fetches a body only when needed with the `mcp_skill` tool (`name`, optional `path` for other files of the skill). Each read goes to that server's connection (`resources/read`) and is refused when its sha256 digest or size differs from the listing.
- **Default on, as untrusted hints** (like server instructions): the content is written by the server, not the user, and is marked so. Set `serverSkills: false` on a server (`mcp(action="update", name=..., serverSkills=false)`; `null` restores the default) to stop offering its skills without reconnecting it, or switch `mcp_skill` off in Settings → Tools to hide every server's skills.
- Separate from attached guide skills (`skills`, above), which are local, trusted skill files you choose.

### Secrets hygiene

- `GET /mcp` and the `mcp` tool never return `env` or `headers` values (`••••••••` masked on read, and matched values are redacted from connection errors).
- `args` and `url` are **not** masked — never put tokens or API keys in CLI flags (`--api-key=...`) or URL query strings (`?token=...`); pass them via `env` or `headers` instead.
- Tool call arguments **are** saved in the chat transcript. If an MCP server needs an API key or bearer token, either ask the user to fill it in **Settings → MCP servers**, or add the server with a placeholder (or `enabled: false`) and have the user paste the secret in Settings.

## HTTP API fallback

Only needed when the `mcp` tool is switched off in Settings → Tools, or when configuring from a script or server extension (`pi.api.request`). All mutating routes require the admin token (paired devices get `403`).

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/mcp` | List servers, status, tools (`env`/`headers` values masked as `••••••••`) |
| `POST` | `/mcp` | Add one server (`McpServerBody`; returns `201`, or `409` if name already exists) |
| `PATCH` | `/mcp/:name` | Update one server in place (`env`/`headers` merge keys; `null` deletes a key; returns `404` if unknown) |
| `DELETE` | `/mcp/:name` | Remove one server (`404` if unknown) |
| `PUT` | `/mcp` | Replace the entire `{ servers: [...] }` list (sending `••••••••` keeps the stored secret) |
| `POST` | `/mcp/reload` | `{ name? }` reconnect one server or all |

## Source map

`server/src/mcp.ts` (manager, validation, connection, secret masking), `server/src/mcp-tool.ts` (built-in `mcp` tool), `server/src/routes/mcp-routes.ts` (HTTP API).
