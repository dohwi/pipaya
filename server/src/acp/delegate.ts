import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
	createAssistantMessageEventStream,
	getCurrentTools,
	type AssistantMessage,
	type TranscriptContext,
	type Model,
	type Api,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { cliDelegateEnabled } from "./delegate-capability.ts";
import { AgyConversation, AgyDelegateError, AgyLostError, AgyNativeToolError, type AgyRunResult, agyChoice } from "./delegate-agy.ts";
import { capsOf, effortFor } from "./catalog.ts";
import type { ThinkingLevel } from "../shared/thinking.ts";
import { forceKillProcess } from "../bg-bash.ts";
import { tokensOf } from "../compaction.ts";
import type { AcpProfiles } from "./profiles.ts";
import type { StallWatch } from "../subagents.ts";

// Use the official CLI solely for inference. The ordinary pipaya agent loop, never the CLI,
// dispatches any tool proposal, including its role validation, hooks and command guard.
// Permission prompts alone don't provide this boundary. Do not add an adapter without a
// native tool-free mode that also disables hooks, skills and inherited MCP servers.
/**
 * Run one subagent step on an agent CLI. `session` (Antigravity) keeps one CLI conversation for the whole run, so a step
 * sends only what is new. `watch` hears about progress and waits.
 */
export function cliDelegate(profiles: AcpProfiles, model: Model<Api>, ctx: TranscriptContext, opts?: SimpleStreamOptions, session?: AgyDelegateSession, parentProfile?: string, watch?: StallWatch) {
	const out = createAssistantMessageEventStream();
	const msg: AssistantMessage = {
		role: "assistant",
		model: model.id,
		provider: model.provider,
		api: model.api,
		content: [],
		stopReason: "stop",
		timestamp: Date.now(),
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	const finish = (choice: { answer?: unknown; tool?: unknown; arguments?: unknown; calls?: unknown; note?: unknown }, tools: ReturnType<typeof getCurrentTools>, usage: AssistantMessage["usage"]) => {
		type Call = { tool?: unknown; arguments?: unknown };
		const valid = (c: Call) => typeof c.tool === "string" && tools.some((t) => t.name === c.tool) && !!c.arguments && typeof c.arguments === "object" && !Array.isArray(c.arguments);
		// several independent tools in one step ({"calls":[...]}, at most MAX_CALLS) or one ({"tool":...}): pipaya runs them all
		const calls: Call[] | undefined = Array.isArray(choice.calls) ? (choice.calls as Call[]) : typeof choice.tool === "string" ? [choice] : undefined;
		if (typeof choice.answer === "string" && !calls) msg.content.push({ type: "text", text: choice.answer });
		else if (calls && calls.length >= 1 && calls.length <= MAX_CALLS && calls.every(valid)) {
			// the model's notes ride along as its own text: they stay whole in the transcript when older results shrink
			if (typeof choice.note === "string" && choice.note.trim()) msg.content.push({ type: "text", text: choice.note.slice(0, 4000) });
			for (const c of calls) msg.content.push({ type: "toolCall", name: c.tool as string, arguments: c.arguments as Extract<AssistantMessage["content"][number], { type: "toolCall" }>["arguments"], id: randomUUID() });
			msg.stopReason = "toolUse";
		} else throw new Error("CLI returned an invalid answer or requested an unavailable role tool");
		msg.usage = usage;
		out.push({ type: "start", partial: msg });
		msg.content.forEach((block, i) => {
			if (block.type === "text") {
				out.push({ type: "text_start", contentIndex: i, partial: msg });
				out.push({ type: "text_delta", contentIndex: i, delta: block.text, partial: msg });
				out.push({ type: "text_end", contentIndex: i, content: block.text, partial: msg });
			} else if (block.type === "toolCall") {
				out.push({ type: "toolcall_start", contentIndex: i, partial: msg });
				out.push({ type: "toolcall_end", contentIndex: i, toolCall: block, partial: msg });
			}
		});
		out.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
		out.end(msg);
	};
	let release: (() => void) | undefined;
	void (async () => {
		const { profile, value } = profiles.resolveModel(model.id);
		// Parallel children on the caller's account share its slot to avoid self-deadlock, so they can exceed the limit.
		// Across accounts, mutual delegation with a limit of one on each can still wait on each other until `watch` ends the wait.
		if (parentProfile !== profile.id) {
			const waited = watch?.hold();
			try { release = await profiles.acquireTurn(profile.id, opts?.signal); } finally { waited?.(); }
		}
		opts?.signal?.throwIfAborted();
		const tools = getCurrentTools(ctx.messages);
		const { transcript } = delegateTranscript(ctx);
		if (model.provider === "acp-agy" && profile.agent === "agy") {
			// the account itself ("<profile>", no model) runs the default model the CLI reported, never the model some chat
			// switched to last (`currentModel`): that one may be hidden from this account's picker
			const catalog = profiles.catalogs.get(profile.id);
			const pick = value ?? catalog?.defaultModel;
			if (!pick) throw new Error("CLI delegate needs an Antigravity model: open the account's model list once, or pick a model");
			if (!value && profile.hiddenModels?.includes(pick)) throw new Error("CLI delegate: this account's default model is hidden; pick a model");
			// only an effort this model offers (agy refuses others); none known leaves agy's own default
			const effort = effortFor(opts?.reasoning as ThinkingLevel | undefined, capsOf(catalog, pick).efforts);
			const open = { value: pick, ...(effort ? { effort } : {}) };
			const own = session ?? new AgyDelegateSession(profiles);
			// agy ends its own silent steps (STEP_IDLE_MS); a short stall setting must not cut in before that
			const quiet = watch?.hold();
			try {
				const run = await own.step(profile.id, open, ctx.messages, cliWhole(transcript, tools), tools, model.contextWindow, opts?.signal, () => watch?.touch());
				finish(agyChoice(run.text) as Record<string, unknown>, tools, { ...msg.usage, input: run.usage.input, output: run.usage.output, cacheRead: run.usage.cacheRead, totalTokens: run.usage.input + run.usage.output + run.usage.cacheRead });
				own.commit(ctx.messages, msg, tools);
			} finally {
				quiet?.();
				if (!session) await own.close();
			}
			return;
		}
		if (!cliDelegateEnabled()) throw new Error("CLI delegation requires an operator-approved unmanaged CLI installation");
		if (model.provider !== "acp-claude" || profile.agent !== "claude")
			throw new Error("This CLI cannot enforce the delegate tool boundary");
		const launch = profiles.launch(profile.id);
		const env: Record<string, string> = {};
		for (const k of [
			"HOME",
			"USERPROFILE",
			"PATH",
			"Path",
			"SystemRoot",
			"TMPDIR",
			"TMP",
			"TEMP",
			"LANG",
			"CLAUDE_CONFIG_DIR",
			"BUN_BE_BUN",
		])
			if (launch.env[k]) env[k] = launch.env[k]!;
		const baseArgs = [...launch.args, "--cli", "--setting-sources", "", "--settings", JSON.stringify({ disableAllHooks: true })];
		const args = [
			...baseArgs,
			"--print",
			"--safe-mode",
			"--restricted",
			"--tools",
			"",
			"--strict-mcp-config",
			"--disable-slash-commands",
			"--no-session-persistence",
			"--permission-mode",
			"dontAsk",
			"--max-turns",
			"1",
			"--output-format",
			"json",
			"--system-prompt",
			DELEGATE_SYSTEM,
		];
		if (value) args.push("--model", value);
		if (opts?.reasoning && ["low", "medium", "high", "xhigh", "max"].includes(opts.reasoning)) args.push("--effort", opts.reasoning);
		const input = Buffer.from(JSON.stringify({ transcript, tools: compactTools(tools) }));
		if (input.length > 4 * 1024 * 1024) throw new Error("CLI delegate input exceeds 4 MiB");
		opts?.signal?.throwIfAborted();
		const grouped = process.platform !== "win32";
		const cwd = await mkdtemp(join(tmpdir(), "pipaya-cli-delegate-"));
		try {
			opts?.signal?.throwIfAborted();
			const status = Bun.spawn(
				[launch.command, ...baseArgs, "--restricted", "--safe-mode", "--strict-mcp-config", "auth", "status", "--json"],
				{ windowsHide: true, cwd, env, detached: grouped, stdin: "ignore", stdout: "ignore", stderr: "ignore" },
			);
			const stopStatus = () => forceKillProcess(status, grouped);
			opts?.signal?.addEventListener("abort", stopStatus, { once: true });
			const statusTimer = setTimeout(stopStatus, 15000);
			try {
				if ((await status.exited) !== 0) throw new Error("Claude Code profile is not signed in or does not support restricted mode");
			} finally {
				clearTimeout(statusTimer);
				opts?.signal?.removeEventListener("abort", stopStatus);
			}
			opts?.signal?.throwIfAborted();
			const child = Bun.spawn([launch.command, ...args], { windowsHide: true, cwd, env, detached: grouped, stdin: input, stdout: "pipe", stderr: "ignore" });
			const reader = child.stdout.getReader();
			const kill = () => {
				forceKillProcess(child, grouped);
				void reader.cancel().catch(() => {});
			};
			opts?.signal?.addEventListener("abort", kill, { once: true });
			// print mode says nothing until the whole answer is there
			const quiet = watch?.hold();
			try {
				const chunks: Buffer[] = [];
				let size = 0;
				for (;;) {
					const { done, value: chunk } = await reader.read();
					if (done) break;
					size += chunk.length;
					if (size > 1024 * 1024) {
						kill();
						throw new Error("CLI delegate output exceeds 1 MiB");
					}
					chunks.push(Buffer.from(chunk));
				}
				if ((await child.exited) !== 0)
					throw new Error("Claude Code failed to run in restricted print mode; check the profile login and CLI version");
				opts?.signal?.throwIfAborted();
				const reply = JSON.parse(Buffer.concat(chunks).toString());
				if (reply.is_error || typeof reply.result !== "string") throw new Error("Claude Code did not return a result");
				const count = (n: unknown) => (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0);
				const usage = { ...msg.usage, input: count(reply.usage?.input_tokens), output: count(reply.usage?.output_tokens), cacheRead: count(reply.usage?.cache_read_input_tokens), cacheWrite: count(reply.usage?.cache_creation_input_tokens) };
				usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
				finish(JSON.parse(reply.result), tools, usage);
			} finally {
				quiet?.();
				opts?.signal?.removeEventListener("abort", kill);
				if (child.exitCode === null) {
					kill();
					await child.exited;
				}
				reader.releaseLock();
			}
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	})().finally(() => release?.()).catch((e: unknown) => {
		msg.stopReason = opts?.signal?.aborted ? "aborted" : "error";
		// Never surface raw stdout, parser excerpts, command lines, or profile paths.
		msg.errorMessage =
			e instanceof SyntaxError
				? "Invalid response from CLI delegate"
				: e instanceof AgyDelegateError || (e instanceof Error && /^(CLI |Claude Code |This CLI )/.test(e.message))
					? e.message
					: "CLI delegate did not complete";
		out.push({ type: "error", reason: msg.stopReason, error: msg });
		out.end(msg);
	});
	return out;
}

const NATIVE_TOOL_RETRY = 'Your previous attempt called a tool yourself (for example manage_task or grep). You cannot call tools: that was refused. Write the calls you want into your JSON reply instead, as {"calls":[{"tool":"grep","arguments":{...}}]}, and pipaya runs them.';
/** Tools one model step may ask for at once: independent lookups go out together instead of one call per model turn. */
const MAX_CALLS = 8;
const DELEGATE_SYSTEM =
	'Act as the model for a pipaya subagent. Follow the system messages in the supplied JSON transcript. You have no native tools. Return only JSON: {"answer":"final response"}, or {"calls":[{"tool":"an available pipaya tool name","arguments":{...}}, ...]} to run up to 8 tools in one step. Ask for every independent lookup you need in that one step (several greps, reads of several files) instead of one per step, and order calls across steps only when one needs the result of another; keep results small (specific grep patterns, a path or glob to search in, read only the line range you need). pipaya runs the calls and returns all results. Before the next calls, state in "note" the facts you will keep needing (paths, line numbers, names), e.g. {"note":"...","calls":[...]}: earlier results may be shortened later. Never claim to have executed a tool yourself.';

/** How the JSON after it is laid out: `whole` sends the transcript so far, `next` only what came after the last reply. */
const PROMPT_LAYOUT = {
	whole: "Below, `transcript` is the conversation so far and `tools` the tools you may call.",
	next: "Below, `transcript` holds only what came after your last reply; everything you read before is still in this conversation, and `tools` appears only if it changed.",
} as const;

/**
 * One tool result as the CLI model sees it: at most this many characters, the rest cut with a note. A CLI model re-reads
 * the whole transcript on every step (no prompt cache across processes), so one long grep would be paid on every later
 * step; the model can narrow the search or read a range instead.
 */
export const CLI_RESULT_CHARS = 12_000;

/**
 * Older tool results, once the model has answered after them, shrink to this many characters: the model already read
 * them and wrote down what mattered (its own later calls and notes stay whole), and a CLI pays for the whole transcript
 * again on every step. The latest step's results always go in full (up to CLI_RESULT_CHARS).
 */
export const CLI_SEEN_RESULT_CHARS = 1_500;

const cut = (text: string, max: number, hint: string) => (text.length > max ? `${text.slice(0, max)}\n[cut: ${text.length - max} more characters; ${hint}]` : text);

/** The subagent's conversation as plain JSON for a CLI's text transport: no base64 blobs, no provider-specific fields. */
function delegateTranscript(ctx: Pick<TranscriptContext, "messages">, from = 0) {
	if (ctx.messages.some((m) => typeof m.content !== "string" && m.content.some((b) => b.type === "image")))
		throw new Error("CLI delegate accepts text only");
	// results before the last assistant message were already read by the model
	let lastAssistant = -1;
	ctx.messages.forEach((m, i) => { if (m.role === "assistant") lastAssistant = i; });
	const transcript = ctx.messages.map((m, i) => {
		const parts: unknown[] = typeof m.content === "string" ? [m.content]
			: (m.content as readonly { type: string; text?: string; name?: string; arguments?: unknown }[]).flatMap((b): unknown[] => (b.type === "toolCall" ? [{ tool: b.name, arguments: b.arguments }] : b.type === "text" && b.text ? [b.text] : []));
		// one text part stays a plain string: the JSON stays short and reads the same
		let content: unknown = parts.length === 1 && typeof parts[0] === "string" ? parts[0] : parts;
		// one budget for the whole result, however many text blocks it has (an MCP tool may return several)
		if (m.role === "toolResult") {
			const text = typeof content === "string" ? content : (parts as unknown[]).map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n");
			content = i < lastAssistant
				? cut(text, CLI_SEEN_RESULT_CHARS, "already read in an earlier step; run the call again if you need the rest")
				: cut(text, CLI_RESULT_CHARS, "narrow the search or read a smaller range");
		}
		return { role: m.role, ...("toolName" in m && { toolName: m.toolName }), content };
	});
	return { transcript: transcript.slice(from) };
}

/** Roughly what the next CLI step will carry: its results are cut, so their full size would say far too much. */
export function cliContextTokens(messages: TranscriptContext["messages"], systemChars: number): number {
	return Math.ceil(systemChars / 4 + tokensOf(JSON.stringify(delegateTranscript({ messages }).transcript)));
}

/** Tool declarations without what a model does not need to call them: JSON-schema bookkeeping and empty fields. */
export function compactTools(tools: ReturnType<typeof getCurrentTools>) {
	const BOOKKEEPING = new Set(["$schema", "$id", "additionalProperties"]);
	// a schema node: drop its bookkeeping keys; `properties` maps names (any name, even "title") to schema nodes
	const node = (v: unknown): unknown => {
		if (Array.isArray(v)) return v.map(node);
		if (!v || typeof v !== "object") return v;
		const out: Record<string, unknown> = {};
		for (const [k, x] of Object.entries(v)) {
			if (BOOKKEEPING.has(k)) continue;
			out[k] = k === "properties" && x && typeof x === "object" && !Array.isArray(x)
				? Object.fromEntries(Object.entries(x).map(([name, sub]) => [name, node(sub)]))
				: node(x);
		}
		return out;
	};
	return tools.map((t) => ({ name: t.name, description: t.description, parameters: node(t.parameters) }));
}

/**
 * One step's message: how to read the JSON after it, then that JSON. A new process also gets the protocol; a kept one
 * already has it, so its steps stay to the new entries.
 */
function cliPrompt(part: string, json: unknown, layout: keyof typeof PROMPT_LAYOUT = "whole") {
	const protocol = layout === "whole" ? `${DELEGATE_SYSTEM}\n\n` : "";
	return `${protocol}${PROMPT_LAYOUT[layout]}\n\nReply with the JSON object only, no code fence and no other text.\n\n${part} JSON:\n${JSON.stringify(json)}`;
}

/** The whole prompt for a first step: the conversation so far and the tools as compact JSON. */
function cliWhole(transcript: unknown[], tools: ReturnType<typeof getCurrentTools>) {
	return cliPrompt("INPUT", { transcript, tools: compactTools(tools) });
}

/**
 * A kept conversation holds every result in full and is read again (from the cache) on each step. Past this many tokens
 * it may start over from the shortened transcript instead, when that is at most half as long. Do not lower this to save
 * tokens: measured, a run that restarts every few steps costs more (a new conversation has no cache) than one that keeps
 * growing its own.
 */
export const CLI_SESSION_TOKENS = 60_000;
/** Whatever the shortened transcript saves, a kept conversation never grows past this share of the model's window. */
const SESSION_WINDOW_SHARE = 0.7;

type Messages = TranscriptContext["messages"];
type DelegateTools = ReturnType<typeof getCurrentTools>;
const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

/** One subagent run on Antigravity: decides per step between continuing agy's conversation and starting it over. */
export class AgyDelegateSession {
	/** What agy's conversation holds: the messages sent, its own reply to them, the tools declared and its size. */
	private held: { count: number; sent: string; reply: string; tools: string } | undefined;
	private tokens = 0;
	readonly agy: AgyConversation;

	constructor(profiles: AcpProfiles, agy?: AgyConversation) { this.agy = agy ?? new AgyConversation(profiles); }

	/** The message for the running conversation, or undefined when this step must send everything again. */
	private next(messages: Messages, full: string, tools: DelegateTools, window: number): string | undefined {
		const h = this.held;
		// the transcript must be what agy saw plus its own reply; anything rewritten or dropped since starts over
		if (!h || messages.length <= h.count + 1 || digest(messages.slice(0, h.count)) !== h.sent || digest(messages[h.count]!.content) !== h.reply) return undefined;
		const now = JSON.stringify(compactTools(tools));
		const { transcript } = delegateTranscript({ messages }, h.count + 1);
		const text = cliPrompt("NEW", { transcript, ...(now !== h.tools && { tools: compactTools(tools) }) }, "next");
		const size = this.tokens + tokensOf(text);
		if (size > window * SESSION_WINDOW_SHARE || (size > CLI_SESSION_TOKENS && tokensOf(full) * 2 <= size)) return undefined;
		return text;
	}

	async step(profileId: string, open: { value: string; effort?: string }, messages: Messages, full: string, tools: DelegateTools, window: number, signal: AbortSignal | undefined, onProgress: () => void): Promise<AgyRunResult> {
		const text = this.next(messages, full, tools, window);
		// until `commit`, a failed or unusable reply means the next step starts over
		this.held = undefined;
		const fresh = async (prompt: string) => (await this.agy.open(profileId, open, signal)).step(prompt, signal, onProgress);
		const once = async () => {
			const ready = text === undefined ? undefined : await this.agy.resume(profileId, open);
			if (!ready) return fresh(full);
			// the kept process ended or lost its conversation: this step goes to a new one with everything
			return ready.step(text!, signal, onProgress).catch((e: unknown) => {
				if (!(e instanceof AgyLostError) || signal?.aborted) throw e;
				return fresh(full);
			});
		};
		// a tool of agy's own was refused before it ran: one more try with the rule spelled out, then the call fails
		const run = await once().catch((e: unknown) => {
			if (!(e instanceof AgyNativeToolError) || signal?.aborted) throw e;
			return fresh(`${NATIVE_TOOL_RETRY}\n\n${full}`);
		});
		// a reply without usage must not make a long conversation look empty
		this.tokens = run.usage.input + run.usage.cacheRead + run.usage.output || Math.max(this.tokens, tokensOf(full)) + tokensOf(text ?? "");
		return run;
	}

	/** The reply was usable and is now part of the transcript: the next step may continue from it. */
	commit(messages: Messages, reply: AssistantMessage, tools: DelegateTools) {
		if (!this.agy.reusable) return;
		// the reply is already delivered: something that cannot be serialized only means the next step starts over
		try { this.held = { count: messages.length, sent: digest(messages), reply: digest(reply.content), tools: JSON.stringify(compactTools(tools)) }; } catch {}
	}

	close(): Promise<void> { return this.agy.close(); }
}
