// Enterprise-managed plugins/hooks can survive safe mode. Never silently enable
// this transport just because Claude is installed. This is an operator decision,
// not a value writable by an agent, session, role, or web client.
export const cliDelegateEnabled = () => process.env.PIPAYA_CLI_DELEGATE === "unmanaged-claude";

/**
 * Agent CLIs a subagent can run on, for inference only: Antigravity always (its own tools, settings, MCP servers, skills,
 * hooks and plugins are all left out, see delegate-agy.ts), Claude Code only when the operator opted in.
 */
export const cliDelegateProvider = (provider: string) => provider === "acp-agy" || (provider === "acp-claude" && cliDelegateEnabled());
