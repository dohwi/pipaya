import { createHash } from "node:crypto";

/** Codex 0.172's hook trust is per declaration. Trust only these exact, server-owned commands in the
 * session-flags layer. Never bypass trust for a project's or person's hooks or change their config files. */
export function codexHookFlags(command: string): string[] {
	const events = [
		["SessionStart", "session_start"], ["UserPromptSubmit", "user_prompt_submit"], ["Interrupt", "interrupt"],
		["PermissionRequest", "permission_request"], ["PostToolUse", "post_tool_use"],
	];
	const source = process.platform === "win32" ? "C:\\<session-flags>\\config.toml" : "/<session-flags>/config.toml";
	const timeout = 2;
	const out: string[] = [], states: string[] = [];
	for (const [event, key] of events) {
		// Fingerprint from codex-rs/hooks/src/engine/discovery.rs and config/src/fingerprint.rs (key-sorted JSON).
		const digest = createHash("sha256").update(JSON.stringify({ event_name: key, hooks: [{ async: false, command, timeout, type: "command" }] })).digest("hex");
		out.push("-c", `hooks.${event}=[{hooks=[{type="command",command=${JSON.stringify(command)},timeout=${timeout}}]}]`);
		states.push(`${JSON.stringify(`${source}:${key}:0:0`)}={trusted_hash="sha256:${digest}"}`);
	}
	return [...out, "-c", `hooks.state={${states.join(",")}}`];
}
