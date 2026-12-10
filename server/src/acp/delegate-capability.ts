import { agyDelegatePlatform } from "./delegate-agy.ts";

// Enterprise-managed plugins/hooks can survive safe mode. Never silently enable
// this transport just because Claude is installed. This is an operator decision,
// not a value writable by an agent, session, role, or web client.
export const cliDelegateEnabled = () => process.env.PIPAYA_CLI_DELEGATE === "unmanaged-claude";

/**
 * Agent CLIs a subagent can run on, for inference only: Antigravity wherever its tool guard works (a POSIX shell; its own
 * tools, settings, MCP servers, skills, hooks and plugins are all left out and the rest denied, see delegate-agy.ts; the
 * CLI version is checked per call), Claude Code only when the operator opted in.
 */
export const cliDelegateProvider = (provider: string) => (provider === "acp-agy" && agyDelegatePlatform()) || (provider === "acp-claude" && cliDelegateEnabled());
