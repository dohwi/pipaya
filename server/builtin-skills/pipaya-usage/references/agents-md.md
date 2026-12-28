# AGENTS.md, skills, subagents, and templates

Four file-based ways to shape how pipaya works:

|  | `AGENTS.md` | Skill | Subagent role | Prompt template |
|---|---|---|---|---|
| Location | `~/.agents/AGENTS.md`, ancestor & cwd `AGENTS.md` | `~/.agents/skills/<name>/SKILL.md`, `.agents/skills/` | `~/.agents/subagents/<name>/SUBAGENT.md`, `<cwd>/.agents/subagents/` | `~/.agents/templates/<name>.md`, `.agents/templates/` |
| Model sees | **Full text** in system prompt | Name, description, path (opened with `read` on demand) | Used when `delegate(role=...)` runs | Expanded into the user's message via `/prompt:<name>` |
| Changes apply | From the **next message** | From the **next message** | Next `delegate` call (auto-reloaded) | Next `/prompt:<name>` run (uncached) |

## AGENTS.md

Discovery order (later files appear after earlier ones in the system prompt):

1. **Global**: `~/.agents/AGENTS.md` — the home of the user the **server** runs as.
2. **Ancestors**: `AGENTS.md` in each directory from the filesystem root down to (not including) the working directory.
3. **Working directory**: its own `AGENTS.md`.

Rules: the same real file (symlinks resolved) is included once; empty/whitespace-only files are skipped; **startup never searches subdirectories**; non-regular files are skipped with a warning. Limits: **64 KiB per file, 256 KiB total**; a file over the limit is skipped whole (with a warning), not truncated.

Behaviour to tell the user:

- Before a session's first message the client shows a **preview**. At the first run the base prompt, tools and cwd are stored; `AGENTS.md` files are re-read from disk on every run, so an edit applies from the **next message** (the prompt cache is only reset when the files really changed).
- To verify: open the chat header's **session context** (file icon). It lists the applied files, scope, byte sizes, warnings, the full system prompt, active tools and files already read.

Writing the global file:

1. Confirm whose home it is (`echo ~`, and whether the server runs here or in Docker; in a container the home is the container user's, not the host's).
2. `mkdir -p ~/.agents`, then read the existing file first and **edit, do not overwrite**; it may hold the user's environment rules.
3. Keep it short and imperative: environment facts, hard rules, commands. No secrets.
4. Tell the user it applies from the next message.

**Subtree `AGENTS.md` (tool-time):** Successful native `read`, `write`, `edit`, `ls`, `grep`, and `glob` calls targeting a path inside the session's original `cwd` append matching subtree `AGENTS.md` files to the tool output once per run as untrusted guidance, leaving the system prompt prefix unchanged. This requires the built-in `read` tool. When tool-call or tool-result hooks are installed, only paths are suggested: use `read` to apply the usual guards. Parent rules win over nested files, symlink aliases are skipped, and discovery is capped at the first **16** directory levels, **128** probes per run, **8 KiB** per file, and **16 KiB** total rendered.

## Model instructions

For a rule that only applies to certain models, keep common `AGENTS.md` unchanged. Check **Context → Instructions** for exact provider and model IDs. Choose the server's `~/.agents/models/` for global or `<session home cwd>/.agents/models/` for project scope. Inspect an existing file before editing it; for a new one create the directory if needed and use a descriptive filename such as `10-coding.md`:

```markdown
---
models: ["deepseek-*", "deepseek/deepseek-*"]
providers: ["openrouter", "deepseek"]
excludeModels: ["*-preview"]
---
Run a targeted test before reporting success.
```

Only `models` (required), `providers`, `excludeModels`, `excludeProviders` are accepted: nonempty arrays of nonblank strings, at most 64 patterns combined. Match whole case-sensitive IDs; only `*` is special (zero or more characters including `/`). OR within fields, AND between inclusions, exclusions win. Omit `providers` for all. Never add secrets. Edit the header to retarget, or the Markdown body to change guidance; verify the next run's paths, body sizes and warnings in Context.

Global first, then root to the session's home cwd (not temporary workdir); each scope's `AGENTS.md` precedes matching direct `.md` files sorted by filename. Same names accumulate, real paths deduplicate. First 256 candidates only; 64 KiB/file including YAML, 256 KiB total with common files first and only matched bodies charged. Invalid files are skipped. API peers and fallback use their own models. Matching API delegates add common and matched instructions to their role. CLI sessions match `acp-<agent>` and the live raw model ID without the account prefix. Ordinary ACP turns add only model files as a turn-scoped hint, not a system prompt. CLI delegates add matches to the role for the explicit launch model (including a verified Antigravity default). Skip unresolved models, `auto`, `default`, `router`, slash commands and internal helpers.

For sharing, both servers need compatible file synchronization extensions and must allow the item. Only regular global UTF-8 files directly under `~/.agents/models/` sync, not projects, links, hidden files or Windows device names. Use ASCII letters or digits first, then ASCII letters, digits, spaces, `.`, `_` or `-`, at most 100 characters including `.md`. The transport cap (512 KiB) does not raise the 64 KiB prompt file limit. In `syncignore` use `models/deepseek.md` or `models/**` to exclude one or all; after the latter, `!models/deepseek.md` re-includes one. Use `/` on all platforms.

## Skills

Follows the [Agent Skills](https://agentskills.io/specification) layout: `<name>/SKILL.md` with `name` and `description` frontmatter (`name`: lowercase letters, digits, single hyphens, max 64 chars; `description`: max 1024 chars).

| Kind | Location |
|---|---|
| Global | `~/.agents/skills/` of the server's user |
| Project | `.pi/skills/` and `.agents/skills/` from the working directory up to the git root (up to `/` without a repo) |
| Built-in | `server/builtin-skills/` (shipped with the server; on by default; currently `pipaya-peer`, `pipaya-client-extensions`, `pipaya-server-extensions`, `pipaya-usage`) |

- Name clash: nearer folder > project > global > built-in. Shadowing a built-in with the same name gives no warning.
- Unreadable skills are skipped and listed in `GET /skills` `warnings` (also shown on top of the skills window).
- `disable-model-invocation: true` = listed but manual-only; cannot be toggled.
- **On/off is stored on the server**, not in the folder: global default, per-project override (project = git root), and per-session override. Effective = session > project > global (default on). All clients on the server share it.
  - Toggle API: `PUT /skills/:id` with `{ scope: "global" | "project" | "session", enabled: boolean | null, cwd?, sessionId? }` (`enabled: null` clears a project or session override; `global` requires a boolean).
  - Source API: `GET /skills/:name/source?cwd=`, `PUT /skills/:name/source` (`{ description, manualOnly, body, cwd? }`), `DELETE /skills/:name?cwd=` (built-ins return `409`).
- Turning a skill off prevents automatic listing and manual invocation. It does not revoke filesystem access or remove past messages.
- **Manual call**: writing `/skill:name` in a message (shown in the `/` menu with a Skill tag) makes the server attach `SKILL.md` as a hidden hint (up to 40,000 characters). Use the included text; if cut, read the rest from the indicated file. Works for enabled skills, including manual-only ones; unknown or switched-off names stay plain text.
- Without `read`, the automatic skills list is omitted. Manual calls can still include skill text.
- The system message is rewritten only when the enabled set really changed, so the provider's prompt cache survives other edits.

Adding a skill: create `~/.agents/skills/<name>/SKILL.md` (global) or `<repo>/.agents/skills/<name>/SKILL.md` (project); `name` must match the folder. The description is what makes the model open it, so state *when* to read it. A **built-in** skill lives in `server/builtin-skills/<name>/SKILL.md` in the pipaya repo; the Docker image copies that folder.

**Optional icon:** put `icon.png` next to the active `SKILL.md`, not in the parent `skills/` folder. See [icon requirements and verification](icons.md).

## Subagent roles

Subagents invoked through `delegate(role=...)` can be defined as Markdown files:

- **Global**: `~/.agents/subagents/<name>/SUBAGENT.md`
- **Project**: `<cwd>/.agents/subagents/<name>/SUBAGENT.md` (non-recursive; project wins over global on the same `name`)

The folder name is the role. `references/` and `scripts/` are not scanned as roles. Legacy `<name>.md` files still work and are edited in place. Within one scope, the folder takes precedence over a legacy file of the same name. Do not leave both forms in place.

**Optional icon:** put `icon.png` next to `SUBAGENT.md`. For a legacy `review.md`, use `review.png` beside it. See [icon requirements and verification](icons.md).

For new roles, use lowercase ASCII letters and digits with single hyphens between groups (e.g. `code-review`, max 40 characters). Keep existing role IDs (including dots, underscores and uppercase letters) unchanged in file paths and `delegate` calls.

File format:

```markdown
---
description: Fast read-only codebase search
model: provider/model-id
thinking: low
tools: [read, grep, glob, ls]
---
Role instructions go here.
```

- `model` and `thinking` are optional. Omit `model` in a `delegate` call to use the role's model, otherwise the parent's. Use the exact `provider/model-id` pair for a role or an override. Only the first slash separates the provider: for model ID `vendor/flash` on `router`, use `router/vendor/flash`.
- `tools` accepts an array or comma/whitespace-separated string; defaults to `["read", "grep", "glob", "ls"]`. Forbidden tools (`delegate`, `ask_user`, `peer`, `peer_*`, `schedule`, `goal`, `mcp`, `workdir`, `generate_image`) and any server-disabled tools are stripped automatically.
- Batch independent tasks with `delegate` (`task` plus up to five `more`). Each counts separately; the default is six concurrent per session with no per-run limit. Saved policy and model limits still apply. Each extra task inherits omitted role/model/thinking from the first.
- For one-shot edits use a trusted role explicitly configured with `edit`/`write` and no shell. Subagents share the caller’s working directory; file assignments are instructions, not isolation. Give exact non-overlapping paths, inspect partial work and have the caller test and commit. Prefer a peer for a separate worktree, longer work or follow-up.
- `maxTurns` is optional: omitted or `0` means no limit (at most `200`). Server policy (`PUT /configuration/delegate`) can also cap calls per run, turns and minutes, all unlimited by default. A subagent with no model output or tool progress for 10 minutes (`stallMinutes`) is stopped; a running tool gets at least 31 minutes.
- Disk edits are detected automatically (`mtime`/`size`/`ino` fingerprint); disabling a project role via `PUT /configuration/subagents/:name/enabled` (`{ scope, enabled, cwd? }`) lets a global role of the same name show again.
- API: `GET /configuration/subagents?cwd=`, `POST /configuration/subagents?cwd=`, `PUT /configuration/subagents/:name?cwd=`, `PUT /configuration/subagents/:name/enabled`, `DELETE /configuration/subagents/:name?scope=&cwd=`.

## Prompt templates

Reusable user prompts invoked in chat as `/prompt:<name>`, anywhere in a message:

- **Project**: `.agents/templates/<name>.md` walking from `cwd` up to the git root (nearer folder wins).
- **Global**: `~/.agents/templates/<name>.md` (project wins over global).

Format: optional YAML frontmatter (`name` defaults to filename stem, lowercase kebab-case, max 64 chars; `description` defaults to the first non-empty body line, max 1024 chars). Limits: 128 KiB per file, 200 templates max, 60,000 chars expanded.

- **At the start** (`/prompt:<name> [args]`): the message is replaced by the template. If the template body contains `$ARGUMENTS`, it is replaced with the arguments after `/prompt:<name>`; otherwise arguments are appended after a blank line.
- **Elsewhere** (`fix this, then /prompt:<name>`), several allowed: the message stays as typed and each template body is attached as a hidden hint, like `/skill:name`; `$ARGUMENTS` then stands for the rest of the message. Unknown names stay plain text, and calls inside an attached body are not followed.
- Templates are read from disk on every run (no restart or cache flush needed).
- API: `GET /templates?cwd=`, `POST /templates`, `PUT /templates/:name`, `DELETE /templates/:name`.

## Source map

`server/src/context.ts` (`AGENTS.md` discovery, limits, snapshot), `server/src/skills.ts`, `server/src/routes/skills-routes.ts`, `server/src/subagents.ts`, `server/src/templates.ts`, `server/src/routes/templates-routes.ts`, `server/src/agents-watch.ts`.
