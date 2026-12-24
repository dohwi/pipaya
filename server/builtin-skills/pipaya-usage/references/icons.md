# Icons for lists, tool calls and sidebar folders

Icons are optional: without one, lists show a default that fits the name. The user can also choose one in the app by opening an MCP server, skill or subagent role and clicking its icon; that writes (or, for "Auto", removes) the same file as below. To do it yourself for an MCP server, skill or role, register the item and use `server_settings` (next section). Otherwise put a PNG on the **pipaya server**, not on the viewing device or a remote MCP host. No frontmatter field, URL or database edit is needed.

## Set one with a tool

`server_settings(action="show", section="icons")` lists the items seen from this session's folder, whether each has its own icon (`custom`), and the built-in shapes and colours. Then set one item per call, with `kind` and `id` exactly as listed:

- Built-in shape: `{"kind":"mcp","id":"search","shape":"globe","color":"blue"}`. Without `color` it gets the automatic one.
- Picture: `{"kind":"skill","id":"review","image":"tmp/review.png"}`, a PNG, JPEG or WebP in this session's folder or repository, shrunk to 128 px. For a letter or emoji, make such a picture.
- Automatic: `{"kind":"role","id":"global/review","auto":true}`. This deletes the item's icon file, so do it only when asked.

Setting an icon replaces the current one: check `custom` first and keep an existing icon unless the user asked to change it. Built-in skills cannot be changed. For sidebar folders and projects use `sidebar set_icon`, which takes the same shapes.

## Choose the file

| Item | File | Example |
|---|---|---|
| Sidebar project or folder | `.agents/icon.png` in the folder; for a git repository, in its **main checkout** (worktrees share it) | `/work/shop/.agents/icon.png` |
| Skill | `icon.png` beside the active `SKILL.md` | `~/.agents/skills/review/icon.png` |
| Subagent role | `icon.png` beside `SUBAGENT.md` | `<cwd>/.agents/subagents/review/icon.png` |
| Legacy role | Replace the `.md` suffix with `.png` | `~/.agents/subagents/review.png` |
| MCP server | `<dataDir>/icons/mcp/<server-name>.png` | `icons/mcp/search.png` for `search`, not `mcp_search_web_search.png` |
| Built-in tool | `<dataDir>/icons/tools/<tool-name>.png` | `icons/tools/bash.png` |
| Server extension | `icon.png` in the package root, or replace a standalone file's suffix with `.png` | `notes/icon.png` or `notes.png` for `notes.ts` |
| Client extension | `<dataDir>/icons/client/<id>.png` | `icons/client/notes.png` overrides the server companion's icon |

- **Skills and roles:** follow the definition in use, whether global or project-local. A project role takes precedence over a global role of the same name. See [skills and roles](agents-md.md).
- **`<dataDir>`:** use the target pipaya instance's `PIPAYA_DATA_DIR` (default `~/.pipaya` under the server user). Confirm the instance for canary or container installs. Examples starting with `icons/` are relative to this directory. For [MCP](mcp.md), match the registered server name exactly, including case.

## Sidebar projects and folders

When asked for a folder or project icon, save it as `.agents/icon.png` in that folder. It applies on its own: no `sidebar` call. Shown first: an icon chosen in the app or with `sidebar set_icon`, then this file, then a logo found in the repository (`favicon`, `icon`, `logo`), then the first letter of the name.

- **Older choice in the way:** `sidebar(action="show")` lists chosen icons, and `reset_icon` lets the file show. Reset only an icon the user asked to replace.
- **Use `sidebar set_icon` instead** for a built-in shape, letter, emoji or colour, for a hand-made project (it has no folder of its own), or when no file should be added.
- **Git:** the file can be committed to share it. If `.agents/` is ignored, leave it untracked; never force-add it.
- **Limits:** a real PNG (JPEG or WebP content also works, SVG does not), square, up to 10 MB; the server shrinks it to 128 px. It must stay legible at 16 px. Folders listed inside a git project keep their branch icon.

When designing an icon, follow the user’s brief. Otherwise, match the style of nearby icons (background, palette, stroke weight and padding) and choose a distinct symbol for the item’s purpose.

## Install and check

1. For everything except sidebar folders (limits above): use a square PNG, preferably **128 × 128 px**. Each dimension must be at most **512 px**, and the file at most **64 KiB**. Use a regular file, not a symlink or a renamed SVG. Keep the design legible at 16 px in chat and 40 px in lists.
2. Create missing parent directories and copy the image to the chosen path. Preserve an existing icon unless replacing it was requested. When moving or renaming an item, move or rename its icon too.
3. Refresh the list or reopen the app in the target workspace. Check the item or expand a tool group to see individual calls. Mixed groups keep their summary glyph. Existing conversations use the current image.

If the default icon remains, check the active definition, exact filename, server read access and PNG limits. The workspace catalog also has a **2 MiB** total image budget. On servers supporting icons, inspect just the `keys` of `GET /tool-icons?cwd=<URL-encoded absolute working directory>` (see [API access](server-settings.md)); look for `skill:review`, `role:review` or `mcp:search`. Index `0` is valid. Do not print the base64 `images` array.
