/** Stable account kinds used by the server and by chat links into Settings. */
export const ACP_AGENT_KINDS = ["claude", "codex", "agy", "copilot"] as const;

/** Reserved for stored conversations, never available as CLI accounts or custom API providers. */
export const isRetiredCli = (provider?: string | null) => provider === "acp-opencode" || provider === "acp-pi";
