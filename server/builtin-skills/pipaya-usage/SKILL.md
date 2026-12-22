---
name: pipaya-usage
description: Read when inspecting or configuring pipaya — session titles, home folders and tab pins, AGENTS.md, skills, subagents, prompt templates, MCP servers, icons, models, connection concurrency, CLI accounts (Claude Code, Codex, Antigravity), tools, compaction, execution guard, retention, notifications, voice input, server extension setup or device settings (theme, language, zoom, sounds, shortcuts, terminal). Not for source edits or extension development.
---

# Using and configuring pipaya

**New skills, subagent roles or MCP servers:** Offer to create a list icon for new items without one. Ask once for the whole batch, never on routine edits or when the user has already said yes or no. If questions are disabled, finish the task and mention the option briefly in the completion message instead. Only [create and install icons](references/icons.md) on request.

Facts about the user's own pipaya. Everything here was checked against the server source; if the running server behaves differently, trust the live server (and session context in the chat header) over this file.

| Topic | Read |
|---|---|
| `AGENTS.md`, skills, subagent roles (`subagents/`), prompt templates (`templates/`) | `references/agents-md.md` |
| MCP servers: adding, updating, removing, troubleshooting stdio/http | `references/mcp.md` |
| Add, replace or troubleshoot icons for skills, MCP servers, subagents, extensions and built-in tools | `references/icons.md` |
| Server settings & HTTP API: models, system prompt, tools, delegate policy, compaction, guard, retention, notifications, shared app settings, extensions | `references/server-settings.md` |
| App settings kept on each device: theme, language, zoom, sounds, **keyboard shortcuts**, terminal, footer, send key, new-chat default | `references/app-settings.md` |
| Agent CLI sessions (Claude Code, Codex, Antigravity): accounts, models, usage limits, what works on them | `references/agent-cli.md` |
| Voice input (dictation): file and realtime modes, `/voice` API, microphone button and shortcut | `references/voice-input.md` |

## Existing session settings

Use the local built-ins, not a database edit or replacement chat. Read `pipaya-peer` for the full workflow. On an explicit user request, run `peer(action="get", name="reviewer")` from another session, check the ID and idle state, then `peer(action="set", name="reviewer", title="Release review", cwd="/work/release")` with only the requested fields. Repeat `get` and check the same ID, title and effective directory. `title` locks the display label against auto-titling; `peer rename` changes the @handle. Change model or purpose separately.

An existing allowed absolute `cwd` becomes home even across repositories, clears `activeDir`, and changes where future runs and schedules read instructions. It moves **no files**. `workdir` temporarily switches the current session within one repository. `sidebar rename` labels folders/projects; `sidebar set_workdir` sets a project default. For a standalone session tab use `sidebar(action="show_tab", session="reviewer")`, then `pin_tab` or `unpin_tab` with the same `session`, then verify `pinned` with `show_tab`. Folder pins use `dirs` instead.

Use a direct interactive user turn. A home change requires enabled questions and explicit server owner approval; a requested title or tab pin alone does not need another question. Never approve on the user's behalf or bypass a disabled/missing tool. Stop on refusal or cancellation. If a CLI cannot reopen its saved conversation in the new home, report it and do not silently replace it.

## Rules

1. **Pick the lightest channel that fits.**
   - **Plain files**: `AGENTS.md`, `skills/<name>/SKILL.md`, `subagents/<name>/SUBAGENT.md`, and `templates/<name>.md` live on disk — read and edit them directly (no token or port needed).
   - **Built-in tools**: use `mcp` for MCP servers, `schedule` for scheduled tasks, `goal` for session goals, `sidebar` to arrange the sidebar (group folders into projects, ungroup, rename, pin, order), and `app_settings` for what the app keeps on each device (theme, language, zoom, sounds, keyboard shortcuts, terminal, footer).
   - **Server settings**: use the HTTP API (`references/server-settings.md`; your commands get `PIPAYA_URL` and `PIPAYA_TOKEN_FILE`) when the user asks you to inspect or update settings directly; prefer the Settings UI whenever secrets (API keys, OAuth logins) are involved. In Settings → Models: **Default models** holds the new-chat default and the compaction, system, fallback and image models; **PI SDK** manages subscription sign-ins; **API** manages model connections; agent CLI accounts (Claude Code, Codex, Antigravity) have their own tabs.
2. **Never print, log, or paste secrets.** Load the token into a shell variable inside the same command (`TOKEN="$(< "${PIPAYA_TOKEN_FILE:-$HOME/.pipaya/token}")"`). Never `cat` or `echo` tokens or `.env` files. Do not pass real API keys in tool arguments (they are stored in the chat transcript) — ask the user to enter them in Settings.
3. **Never edit `pipaya.db` directly.** Always go through the built-in tools or HTTP API so validation, hot-reload, and client sync events run.
4. **Say when changes take effect.** File edits (`AGENTS.md`, skills, subagents, templates) and settings API changes apply immediately or from the next message/turn; open apps follow server settings live, and `app_settings` changes apply on the device at once. Only `PIPAYA_*` startup environment variables require a server restart.
5. **Edit the server's own home.** `~/.agents/` and `~/.pipaya/` belong to the user the *server* runs as (which may be a different machine or container from where a tool runs); confirm before editing.
6. **Do what was asked, then say what changed.** When the user asks for a setting, change it yourself instead of telling them where to click. Settings that need a secret (API keys, sign-ins) are the exception. Read the current value first, change only what was asked, and report the old value and the new one.
