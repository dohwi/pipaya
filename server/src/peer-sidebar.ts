/** Shared by native tools and the shorter tool descriptions sent to CLI agents over MCP. */
export const PEER_PROJECT_HINT = "Before creating peers in separate worktrees, read the pipaya-peer skill if available. Use sidebar projects when available to keep task worktrees together across repos, not group_create (split panes).";

export const SIDEBAR_POLICY = "Only rearrange on user request, except when coordinating peers you create: use show first, then group only new worktrees dedicated to this task if not already together. Skip shared, pinned, manually separated or assigned folders. Recheck before cleanup; undo only your own additions (rejoin) or unchanged temporary project (dissolve). Respect user changes.";
