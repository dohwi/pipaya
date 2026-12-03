import { readLease } from "./bridge-proxy.ts";

/**
 * Run by an agent CLI's own hooks inside a pipaya terminal session, to tell pipaya where the turn stands:
 *
 *   claude <lease>          Claude Code hook (UserPromptSubmit, Stop, StopFailure, SessionEnd, Notification); input on stdin
 *   codex <lease> <json>    Codex `notify` program; the event is the last argument (agent-turn-complete)
 *
 * The lease file (0600, removed with the session's terminal) holds the session's bridge URL and capability. Only the
 * event name, the CLI's conversation id, the notification kind and the start of a prompt (for the session title) are
 * sent. A hook never fails the CLI: every error is swallowed, and it gives up after a few seconds.
 */
export async function runTtyHook(argv: string[]): Promise<void> {
	try {
		const [cli, lease, arg] = argv;
		if (!lease) return;
		let input: Record<string, unknown> = {};
		if (cli === "claude") input = parse(await new Response(Bun.stdin.stream()).text());
		else if (cli === "codex") input = parse(arg ?? "");
		else return;
		const report = cli === "claude"
			? { event: input.hook_event_name, conversation: input.session_id, notification: input.notification_type, ...(typeof input.prompt === "string" ? { prompt: input.prompt.slice(0, 200) } : {}) }
			: { event: input.type, conversation: input["thread-id"] };
		const { url, authorization } = readLease(lease);
		await fetch(`${url}/hook`, {
			method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
			headers: { authorization, "content-type": "application/json" },
			body: JSON.stringify(report),
		}).then((r) => r.body?.cancel());
	} catch { /* never break the CLI */ }
}

function parse(text: string): Record<string, unknown> {
	try {
		const v: unknown = JSON.parse(text);
		return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
	} catch { return {}; }
}

if (import.meta.main) await runTtyHook(process.argv.slice(2));
