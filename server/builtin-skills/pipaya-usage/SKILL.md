---
name: pipaya-usage
description: Read this when the user asks to configure, inspect, or change pipaya itself (the server and the app they are chatting through) — global/project AGENTS.md, skills, subagent roles, prompt templates, MCP servers, tool and list icons (logos), default/helper/fallback/image/role models, connection concurrency limits, agent CLI accounts (Claude Code, Codex, Antigravity), toggleable tools, compaction, execution guard, retention, notifications, voice input, server extensions, or the app's own settings on a device (theme, language, zoom, sounds, keyboard shortcuts, terminal, footer, send key). Not for changing pipaya source code, and not for writing client/server extensions (use pipaya-client-extensions or pipaya-server-extensions).
---

# Using and configuring pipaya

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

## Rules

1. **Pick the lightest channel that fits.**
   - **Plain files**: `AGENTS.md`, `skills/<name>/SKILL.md`, `subagents/<name>/SUBAGENT.md`, and `templates/<name>.md` live on disk — read and edit them directly (no token or port needed).
   - **Built-in tools**: use `mcp` for MCP servers, `schedule` for scheduled tasks, `goal` for session goals, `sidebar` to arrange the sidebar (group folders into projects, ungroup, rename, pin, order), and `app_settings` for what the app keeps on each device (theme, language, zoom, sounds, keyboard shortcuts, terminal, footer).
   - **Server settings**: use the HTTP API (`references/server-settings.md`; your commands get `PIPAYA_URL` and `PIPAYA_TOKEN_FILE`) when the user asks you to inspect or update settings directly; prefer the Settings UI whenever secrets (API keys, OAuth logins) are involved. In Settings → Models: **기본 모델 (Default models)** holds the new-chat default and the compaction, system, fallback and image models; **PI SDK** the subscription sign-ins; **API** the model connections; agent CLI accounts (Claude Code, Codex, Antigravity) have their own tabs.
2. **Never print, log, or paste secrets.** Load the token into a shell variable inside the same command (`TOKEN="$(< "${PIPAYA_TOKEN_FILE:-$HOME/.pipaya/token}")"`). Never `cat` or `echo` tokens or `.env` files. Do not pass real API keys in tool arguments (they are stored in the chat transcript) — ask the user to enter them in Settings.
3. **Never edit `pipaya.db` directly.** Always go through the built-in tools or HTTP API so validation, hot-reload, and client sync events run.
4. **Say when changes take effect.** File edits (`AGENTS.md`, skills, subagents, templates) and settings API changes apply immediately or from the next message/turn; open apps follow server settings live, and `app_settings` changes apply on the device at once. Only `PIPAYA_*` startup environment variables require a server restart.
5. **Edit the server's own home.** `~/.agents/` and `~/.pipaya/` belong to the user the *server* runs as (which may be a different machine or container from where a tool runs); confirm before editing.
6. **Do what was asked, then say what changed.** When the user asks for a setting, change it yourself instead of telling them where to click. Settings that need a secret (API keys, sign-ins) are the exception. Read the current value first, change only what was asked, and report the old value and the new one.
