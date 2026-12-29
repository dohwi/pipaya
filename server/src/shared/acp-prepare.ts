/** Overlap process initialization with menu dwell for measured CLIs. No conversation or prompt. */
export const needsEarlyPrepare = (provider?: string) =>
	provider === "acp-agy" || provider === "acp-claude" || provider === "acp-codex" || provider === "acp-copilot" || provider === "acp-opencode";
