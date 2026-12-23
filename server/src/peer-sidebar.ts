/** Shared by native tools and the shorter tool descriptions sent to CLI agents over MCP. */
export const PEER_PROJECT_HINT = "Before creating peers in separate worktrees, read the pipaya-peer skill if available. Use sidebar projects when available to keep task worktrees together across repos, not group_create (split panes).";

export const PEER_SETTINGS_HINT = "get (name): inspect another open local session. On explicit user request only, set (name, title?, cwd?) changes its display title or permanent home (existing absolute folder; clears worktree override, moves no files). Idle only; a home change requires enabled questions and owner confirmation. Do not mix with model/purpose edits. Verify with get. rename changes the @handle instead.";
export const TAB_PIN_HINT = "show_tab / pin_tab / unpin_tab (session): inspect or change a standalone local session tab by @handle, not a folder. Change only on explicit user request.";

export const SIDEBAR_POLICY = "Only rearrange on user request, except when coordinating peers you create: use show first, then group only new worktrees dedicated to this task if not already together. Skip shared, pinned, manually separated or assigned folders. Recheck before cleanup; undo only your own additions (rejoin) or unchanged temporary project (dissolve). Respect user changes.";
