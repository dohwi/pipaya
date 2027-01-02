---
name: pipaya-usage
description: Read when inspecting or configuring pipaya — session titles, home folders and tab pins, AGENTS.md, model instructions, skills, subagents, prompt templates, MCP servers, icons, models, connection concurrency, CLI accounts and model visibility (Claude Code, Codex, Antigravity, GitHub Copilot), tools, compaction, execution guard, retention, notifications, voice input, server extension setup or device settings (theme, language, zoom, sounds, shortcuts, terminal). Not for source edits or extension development.
---

# Using and configuring pipaya

**New skills, subagent roles or MCP servers:** Offer to create a list icon for new items without one. Ask once for the whole batch, never on routine edits or when the user has already said yes or no. If questions are disabled, finish the task and mention the option briefly in the completion message instead. Only [create and install icons](references/icons.md) on request.

Facts about the user's own pipaya. Everything here was checked against the server source; if the running server behaves differently, trust the live server (and session context in the chat header) over this file.

| Topic | Read |
|---|---|
| `AGENTS.md`, model instructions (`models/*.md`), skills, subagent roles (`subagents/`), prompt templates (`templates/`) | `references/agents-md.md` |
| MCP servers: adding, updating, removing, troubleshooting stdio/http | `references/mcp.md` |
| Add, replace or troubleshoot icons for sidebar folders and projects, skills, MCP servers, subagents, extensions and built-in tools | `references/icons.md` |
| `server_settings`: model selection, custom model metadata, system prompt, tools, delegate policy, compaction, guard, retention, notifications, shared app settings, extensions | `references/server-settings.md` |
| App settings kept on each device: theme, language, zoom, sounds, **keyboard shortcuts**, terminal, footer, send key, new-chat default | `references/app-settings.md` |
| Agent CLI sessions (Claude Code, Codex, Antigravity, GitHub Copilot): accounts, models, usage limits, what works on them | `references/agent-cli.md` |
| Voice input (dictation): file and realtime modes, `/voice` API, microphone button and shortcut | `references/voice-input.md` |

## Existing session settings

Use the local built-ins, not a database edit or replacement chat. Read `pipaya-peer` for the full workflow. Only act on explicit user requests. For this chat use `name="."` with local `peer get`, title-only `set` or `rename` during the interactive run; verify with `get` using `.`. For another chat run `peer(action="get", name="reviewer")`, check the ID and idle state, then `peer(action="set", name="reviewer", title="Release review", cwd="/work/release")` with only the requested fields. Repeat `get` and check the same ID, title and effective directory. `title` locks the display label against auto-titling; `peer rename` changes the @handle. Change model or purpose separately.

On another paired server, `peer(action="get", name="server/reviewer")` requires management permission. Check `workDir` (effective), `cwd` (home) and `activeDir` (override) there; plain remote lists omit paths. Remote `set` can change purpose or model settings, not title or home. Use the local workflow on the destination for those edits.

An existing allowed absolute `cwd` becomes home even across repositories, clears `activeDir`, and changes where future runs and schedules read instructions. It moves **no files**. `workdir` changes the working folder, not the sidebar location. In the header, confirming a browsed folder as home moves the sidebar entry too (idle chat, server owner only). Worktree shortcuts stay temporary. Folder markers identify the user, agent, system or changing peer. When away from home, the row shows a branch icon; the header folder picker offers return to home or (for the server owner, when idle) making the current working folder the new home. `sidebar rename` labels folders/projects; `sidebar set_workdir` sets a project default. For a standalone session tab use `sidebar(action="show_tab", session="reviewer")`, then `pin_tab` or `unpin_tab` with the same `session`, then verify `pinned` with `show_tab`. Folder pins use `dirs` instead.

Folder and project icons: put a square PNG at `<folder>/.agents/icon.png` (a repository's main checkout) and it shows by itself; see [icons](references/icons.md). For a letter, emoji, colour or hand-made project use `sidebar(action="set_icon", dir="/work/shop", text="🛒", color="green")`, or `project="<id, name or git root>"` instead of `dir`, or `image="logo.png"` (PNG, JPEG or WebP inside the session's folder or repository; no SVG) instead of `text`/`color`. A chosen icon wins over the file. `reset_icon` restores the automatic one (file, logo or initial), and `show` lists the chosen icons.

Use a direct interactive user turn. A home change follows the server owner approval policy independently of the question tool; a requested title or tab pin alone does not need another question. Never approve on the user's behalf or bypass a disabled/missing tool. Stop on refusal or cancellation. If a CLI cannot reopen its saved conversation in the new home, report it and do not silently replace it.

## On-demand management tools

If an app management tool is not listed, check `builtin_load`. Request only the names you need together, e.g. `{"names":["app_settings","server_settings"]}`, then call them in the next step. Loading does not run or authorize anything. A session switch set explicitly to on keeps that tool ready. After compaction you may need to load it again. Use `mcp_search` for external MCP tools, not for managing servers.

## Rules

1. **Pick the lightest channel that fits.**
   - **Plain files**: `AGENTS.md`, `models/*.md`, `skills/<name>/SKILL.md`, `subagents/<name>/SUBAGENT.md`, and `templates/<name>.md` live on disk — read and edit them directly (no token or port needed).
   - **Built-in tools**: use `mcp` for MCP servers, `schedule` for scheduled tasks (once or repeating; `newChat: true` sends to a new dedicated chat; the user does the same by holding the send button or with Ctrl/⌘+Shift+Enter, text only), `goal` for session goals, `sidebar` to arrange the sidebar (group folders into projects, ungroup, rename, set icons, pin, order), and `app_settings` for what the app keeps on each device (theme, language, zoom, sounds, keyboard shortcuts, terminal, footer).
   - **Server settings**: start with `server_settings` → `show`, not a token or an HTTP request. For the internal helper model use `system`; for new chats use `defaults`. Use `models` to add, edit (including ID), delete or explicitly refresh custom API models. Writes follow the server owner approval policy; never ask twice. Other sections cover CLI model visibility, compaction and account switching, subagent limits, skill and role switches, icons of MCP servers, skills and roles, notifications, retention, task history, voice input and the default folder. `tools` is read-only. Weakening the command guard or deleting more is refused: give the user the link. See `references/server-settings.md` for formats and limits.
   - **Blocked actions**: report the exact switch, scope (session overrides beat server defaults), or fixed policy and why. Pass on the Settings link if the user can act there. Chat consent cannot grant missing tools or override server permissions. Explicitly disabled `ask_user` is not itself a blocker. Proceed within the direct request without suggesting re-enabling it. Only if asked how to change that preference, point to Session settings → Agent tools or [Agent tools](pipaya://settings/tools); the server owner can select Off (auto-approve direct composer requests), As needed (default), or Always ask. A session tool switch alone never grants automatic approval. A [command guard](pipaya://settings/guard) refusal names its rule; admin handoff has a fixed policy. Enabling `ask_user` does not elevate Pipaya. It can show a command for the user to run manually; verify the result separately.
   - **Stable import**: no agent tool. The server owner must use [Backup](pipaya://settings/backup) → Import from stable on the canary. To restore missing MCP, built-in tool or client extension icons, merge Server settings; existing icons are kept. Paired devices and extensions cannot import server settings. This is not OS elevation or missing chat consent. If the preview reports `PIPAYA_SEED_FROM`, explain its specific cause; the server administrator controls the startup environment.
2. **Never request or expose credentials.** Do not read token files or paste keys into tool arguments. For sign-in, secrets, disabled tools or unsupported settings, respect access controls and provide a direct Settings link instead of requesting an admin token.
3. **Never edit `pipaya.db` directly.** Always go through the built-in tools or HTTP API so validation, hot-reload, and client sync events run.
4. **Say when changes take effect.** File edits (`AGENTS.md`, skills, subagents, templates) and settings API changes apply immediately or from the next message/turn; open apps follow server settings live, and device changes require confirmation from the app (a timeout is not success). Only `PIPAYA_*` startup environment variables require a server restart.
5. **Edit the server's own home.** `~/.agents/` and `~/.pipaya/` belong to the user the *server* runs as (which may be a different machine or container from where a tool runs); confirm before editing.
6. **Do what was asked, then say what changed.** Apply a requested change yourself unless the user wants instructions, access is unavailable, or the change needs credentials or approval. Read the current value first, change only what was asked, and report the old value and the new one.

## Session goals

Open `/goal` for the latest progress, next step and any stop reason. `/goal pause` prevents another automatic turn; `/goal resume` continues the same objective. Editing the objective clears its checkpoint. In the dialog, **Save** keeps a paused goal stopped; **Save and resume** applies edits and continues together. At milestones or before blocking an active goal, use `goal(action: "checkpoint", progress, nextStep)` with verified results and the next action or input needed, up to 500 characters each. This replaces the previous note; it is neither a completion claim nor approval to act.

## Result links in chat

To show images in a reply, embed each one inline as `![Chart](out/chart.png)`, even for a set of screenshots. Never substitute a file, folder or ZIP link. Links follow the current file, so use separate paths for comparisons (`out/before.png`, `out/after.png`). For bulk downloads, `[Results](out/)` opens a directory in the working folder. For individual files use `[Report](out/report.pdf)` or `[Source](src/app.ts#L42)`. Encode spaces as `%20`. Right-click or long-press a path to copy it, show its location or add it to the draft. Files the viewer can display open directly; for unsupported files use the download action. Links do not switch the session’s working directory.

A standalone labeled file or folder link becomes a card. Choose **Conversation results** from the session title menu or the folder button under a reply to browse linked files and folders, newest first. The message button returns to the original reply. For a single file, choose **Download file** even if it exceeds the 50 MB preview limit. Large files transfer in parts; the progress notice lets you cancel. Right-click or hold a working subfolder for **Download folder as ZIP** (up to 2,000 entries and 50 MB; links and `.git` are refused). **Show in file manager** requires the desktop app’s bundled server.

## Settings links in chat

When the user wants to do it themselves, give them a clickable Markdown link **instead of making a change**. Otherwise do the requested work first; include a link if it helps verify the result or finish a manual step. Translate the label, not the destination. Example: `[Keyboard shortcuts](pipaya://settings/keys)`. In the main chat window this opens Settings for that pane, never changes a value. Include a short menu path when known for older clients.

Use `pipaya://settings/` plus exactly one of these targets (no server id, query, fragment, credentials or commands). Pick the narrowest one; `server_settings` results already carry the right `link`.

- Device: `general`, `display` (theme, language, zoom), `footer`, `input` (send key, clicks), `terminal`, `notifications` (system notifications, sounds), `limits` (account-limit strip), `advanced` (extension updates, safe mode, app update), `keys` (shortcuts), `backup` (export, transfer).
- Server: `info` (address, version), `devices` (paired devices).
- Models: `models`, `defaults` (new-chat model), `compaction`, `system-model`, `fallback-model`, `image-model`, `api` (connections, keys), `pisdk` (subscription login), `acp` (CLI accounts), `acp:agy`, `acp:claude`, `acp:codex`, `acp:copilot`.
- In the composer, type `@` for sessions and groups, or `$` for models. `$[provider/model]` preserves its exact ID. Each CLI model appears once. Pick it for automatic account selection where available, or expand it with the right arrow to name a specific account. Exhausted accounts are omitted; a model with no quota left is disabled. A reference alone does not start work or change the chat model. Delegation still needs an eligible role and policy; a matching delegate does not switch to a fallback on failure.
- Agent: `tools`, `delegate` (subagent limits and models), `guard`, `mcp`, `srvext` (extensions).
- Chats: `sessions`, `workdir` (default folder), `system-prompt`, `notification-policy`, `retention`, `templates`, `voice`, `schedules`.

An app older than the server may show a newer target as plain text, so name the menu path too when it matters.
