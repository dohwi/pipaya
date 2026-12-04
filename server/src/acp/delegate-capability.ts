// Enterprise-managed plugins/hooks can survive safe mode. Never silently enable
// this transport just because Claude is installed. This is an operator decision,
// not a value writable by an agent, session, role, or web client.
export const cliDelegateEnabled = () => process.env.PIPAYA_CLI_DELEGATE === "unmanaged-claude";

