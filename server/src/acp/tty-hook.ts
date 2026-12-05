import { LEASE_ENV, readLease } from "./bridge-proxy.ts";

/**
 * Run by an agent CLI's own hooks inside a pipaya terminal session, to tell pipaya where the turn stands:
 *
 *   claude <lease>          Claude Code hook (UserPromptSubmit, Stop, StopFailure, SessionEnd, Notification); input on stdin
 *   agy <event>             Antigravity hooks; stdin JSON, lease from the CLI environment
 *   codex <lease>          Codex lifecycle hooks (stdin), or `notify` (with JSON as an extra argument)
 *
 * The lease file (0600, removed with the session's terminal) holds the session's bridge URL and capability. Only the
 * event name, the CLI's conversation id, the notification kind and the start of a prompt (for the session title) are
 * sent. A hook never fails the CLI: every error is swallowed, and it gives up after a few seconds.
 */
export async function runTtyHook(argv: string[]): Promise<void> {
	const [cli, leaseArg, arg] = argv;
	try {
		const lease = cli === "agy" ? process.env[LEASE_ENV] : leaseArg;
		if (!lease) return;
		let input: Record<string, unknown> = {};
		if (cli === "claude" || cli === "agy" || (cli === "codex" && arg === undefined)) input = await readInput();
		else if (cli === "codex") input = parse(arg ?? "");
		else return;
		const report = cli === "agy" ? agyReport(input) : cli === "codex" && arg !== undefined
			? { event: input.type, conversation: input["thread-id"], turn: input["turn-id"] }
			: { event: input.hook_event_name, conversation: input.session_id, notification: input.notification_type,
				transcript: input.transcript_path,
				...(cli === "codex" ? { turn: input.turn_id, child: Boolean(input.agent_id) } : {}),
				...(typeof input.prompt === "string" ? { prompt: input.prompt.slice(0, 200) } : {}) };
		if (!report) return;
		const { url, authorization } = readLease(lease);
		await fetch(`${url}/hook`, {
			method: "POST", redirect: "error", signal: AbortSignal.timeout(cli === "claude" ? 2500 : 1000),
			headers: { authorization, "content-type": "application/json" },
			body: JSON.stringify(report),
		}).then((r) => r.body?.cancel());
	} catch { /* never break the CLI */ }
	finally {
		// agy uses the result as hook policy: return the documented no-op, even when the lease is gone.
		if (cli === "agy") process.stdout.write(leaseArg === "Stop" ? '{"decision":""}\n' : "{}\n");
	}
}

/** Antigravity's documented hook input; never forward transcripts, prompts or tool data. */
export function agyReport(input: Record<string, unknown>) {
	const event = input.hookEventName ?? input.hook_event_name;
	if (event !== "SessionStart" && event !== "PreInvocation" && event !== "Stop") return;
	const conversation = input.conversationId ?? input.conversation_id;
	const rootConversation = input.rootConversationId ?? input.root_conversation_id;
	const parentConversation = input.parentConversationId ?? input.parent_conversation_id;
	if (typeof conversation !== "string" || conversation !== rootConversation || (parentConversation !== undefined && parentConversation !== "")) return;
	return { event: `agy:${event}`, conversation, rootConversation, ...(event === "Stop" ? { termination: input.terminationReason ?? input.termination_reason, fullyIdle: input.fullyIdle ?? input.fully_idle } : {}) };
}

async function readInput(): Promise<Record<string, unknown>> {
	const decoder = new TextDecoder();
	let text = "";
	let size = 0;
	for await (const chunk of Bun.stdin.stream()) {
		size += chunk.byteLength;
		if (size > 1024 * 1024) return {};
		text += decoder.decode(chunk, { stream: true });
	}
	return parse(text + decoder.decode());
}

function parse(text: string): Record<string, unknown> {
	try {
		const v: unknown = JSON.parse(text);
		return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
	} catch { return {}; }
}

if (import.meta.main) await runTtyHook(process.argv.slice(2));
