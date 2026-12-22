# List and tool-call icons

Icons are optional. Register the item normally, then put a PNG on the **pipaya server**, not on the viewing device or a remote MCP host. No frontmatter field, URL or database edit is needed.

## Choose the file

| Item | File | Example |
|---|---|---|
| Skill | `icon.png` beside the active `SKILL.md` | `~/.agents/skills/review/icon.png` |
| Subagent role | `icon.png` beside `SUBAGENT.md` | `<cwd>/.agents/subagents/review/icon.png` |
| Legacy role | Replace the `.md` suffix with `.png` | `~/.agents/subagents/review.png` |
| MCP server | `<dataDir>/icons/mcp/<server-name>.png` | `icons/mcp/search.png` for `search`, not `mcp_search_web_search.png` |
| Built-in tool | `<dataDir>/icons/tools/<tool-name>.png` | `icons/tools/bash.png` |
| Server extension | `icon.png` in the package root, or replace a standalone file's suffix with `.png` | `notes/icon.png` or `notes.png` for `notes.ts` |
| Client extension | `<dataDir>/icons/client/<id>.png` | `icons/client/notes.png` overrides the server companion's icon |

- **Skills and roles:** follow the definition in use, whether global or project-local. A project role takes precedence over a global role of the same name. See [skills and roles](agents-md.md).
- **`<dataDir>`:** use the target pipaya instance's `PIPAYA_DATA_DIR` (default `~/.pipaya` under the server user). Confirm the instance for canary or container installs. Examples starting with `icons/` are relative to this directory. For [MCP](mcp.md), match the registered server name exactly, including case.

When designing an icon, follow the user’s brief. Otherwise, match the style of nearby icons (background, palette, stroke weight and padding) and choose a distinct symbol for the item’s purpose.

## Install and check

1. Use a square PNG, preferably **128 × 128 px**. Each dimension must be at most **512 px**, and the file at most **64 KiB**. Use a regular file, not a symlink or a renamed SVG. Keep the design legible at 16 px in chat and 40 px in lists.
2. Create missing parent directories and copy the image to the chosen path. Preserve an existing icon unless replacing it was requested. When moving or renaming an item, move or rename its icon too.
3. Refresh the list or reopen the app in the target workspace. Check the item or expand a tool group to see individual calls. Mixed groups keep their summary glyph. Existing conversations use the current image.

If the default glyph remains, check the active definition, exact filename, server read access and PNG limits. The workspace catalog also has a **2 MiB** total image budget. On servers supporting icons, inspect just the `keys` of `GET /tool-icons?cwd=<URL-encoded absolute working directory>` (see [API access](server-settings.md)); look for `skill:review`, `role:review` or `mcp:search`. Index `0` is valid. Do not print the base64 `images` array.
