/** Shared by native tools and the shorter tool descriptions sent to CLI agents over MCP. */
export const PEER_PROJECT_HINT = "Before creating peers in separate worktrees, read the pipaya-peer skill if available. Local create: choose separate:true for independent work in its own sidebar folder; otherwise helpers nest under your session across worktrees. Do not group their worktrees into a project or use group_create (split panes) for that.";

export const PEER_SETTINGS_HINT = "get (name): inspect another open local session. On explicit user request only, set (name, title?, cwd?) changes its display title or permanent home (existing absolute folder; clears worktree override, moves no files). Idle only; a home change uses the server owner approval policy, not ask_user. Do not mix with model/purpose edits. Verify with get. rename changes the @handle instead.";
export const TAB_PIN_HINT = "show_tab / pin_tab / unpin_tab (session): inspect or change a standalone local session tab by @handle, not a folder. Change only on explicit user request.";

export const SIDEBAR_POLICY = "Only rearrange on user request. By default peers you create are already listed under your session, so leave their folders alone. Undo a temporary project you made earlier (dissolve) only if it is unchanged. Respect user changes.";
