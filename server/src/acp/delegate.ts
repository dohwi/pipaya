import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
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
import { AgyDelegateError, agyChoice, runAgyInference } from "./delegate-agy.ts";
import { capsOf, effortFor } from "./catalog.ts";
import type { ThinkingLevel } from "../shared/thinking.ts";
import { forceKillProcess } from "../bg-bash.ts";
import type { AcpProfiles } from "./profiles.ts";

// Use the official CLI solely for inference. The ordinary pipaya agent loop, never the CLI,
// dispatches any tool proposal, including its role validation, hooks and command guard.
// Permission prompts alone don't provide this boundary. Do not add an adapter without a
// native tool-free mode that also disables hooks, skills and inherited MCP servers.
export function cliDelegate(profiles: AcpProfiles, model: Model<Api>, ctx: TranscriptContext, opts?: SimpleStreamOptions) {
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
	const finish = (choice: { answer?: unknown; tool?: unknown; arguments?: unknown; calls?: unknown }, tools: ReturnType<typeof getCurrentTools>, usage: AssistantMessage["usage"]) => {
		type Call = { tool?: unknown; arguments?: unknown };
		const valid = (c: Call) => typeof c.tool === "string" && tools.some((t) => t.name === c.tool) && !!c.arguments && typeof c.arguments === "object" && !Array.isArray(c.arguments);
		// several independent tools in one step ({"calls":[...]}, at most MAX_CALLS) or one ({"tool":...}): pipaya runs them all
		const calls: Call[] | undefined = Array.isArray(choice.calls) ? (choice.calls as Call[]) : typeof choice.tool === "string" ? [choice] : undefined;
		if (typeof choice.answer === "string" && !calls) msg.content.push({ type: "text", text: choice.answer });
		else if (calls && calls.length >= 1 && calls.length <= MAX_CALLS && calls.every(valid)) {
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
	void (async () => {
		const { profile, value } = profiles.resolveModel(model.id);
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
			const prompt = `${DELEGATE_SYSTEM}\n\nReply with the JSON object only, no code fence and no other text.\n\nINPUT JSON:\n${JSON.stringify({ transcript, tools })}`;
			const run = await runAgyInference(profiles, profile.id, { prompt, value: pick, ...(effort ? { effort } : {}) }, opts?.signal);
			finish(agyChoice(run.text) as Record<string, unknown>, tools, { ...msg.usage, input: run.usage.input, output: run.usage.output, cacheRead: run.usage.cacheRead, totalTokens: run.usage.input + run.usage.output + run.usage.cacheRead });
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
		const input = Buffer.from(JSON.stringify({ transcript, tools }));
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
	})().catch((e: unknown) => {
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

/** Tools one model step may ask for at once: independent lookups go out together instead of one call per model turn. */
const MAX_CALLS = 8;
const DELEGATE_SYSTEM =
	'Act as the model for a pipaya subagent. Follow the system messages in the supplied JSON transcript. You have no native tools. Return only JSON: {"answer":"final response"}, or {"calls":[{"tool":"an available pipaya tool name","arguments":{...}}, ...]} to run up to 8 tools. Each step re-reads the whole transcript, so ask for every independent lookup you need now in one step (several greps, reads of several files) instead of one per step; only order calls across steps when one needs the result of another. pipaya executes them and returns all results. Never claim to have executed a tool yourself.';

/** The subagent's conversation as plain JSON for a CLI's text transport: no base64 blobs, no provider-specific fields. */
function delegateTranscript(ctx: TranscriptContext) {
	if (ctx.messages.some((m) => typeof m.content !== "string" && m.content.some((b) => b.type === "image")))
		throw new Error("CLI delegate accepts text only");
	const transcript = ctx.messages.map((m) => ({
		role: m.role,
		...("toolName" in m && { toolName: m.toolName }),
		content:
			typeof m.content === "string"
				? m.content
				: m.content.map((b) => (b.type === "toolCall" ? { tool: b.name, arguments: b.arguments } : b.type === "text" ? b.text : "")),
	}));
	return { transcript };
}
