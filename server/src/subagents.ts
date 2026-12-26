/**
 * Sub-agents for the `delegate` tool: role definitions (`.agents/subagents/<name>/SUBAGENT.md` or legacy `<name>.md`,
 * the project one wins) and the limits that keep delegation from running away. Loading is pure over the file system, so it is
 * testable without a session.
 */
import { catalogIdRule, isCatalogId } from "./shared/catalog-id.ts";
import type { AgentMessage, AgentTurnContext } from "@earendil-works/pi-agent-core";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { badRequest, conflict, notFound } from "./errors.ts";
import { parseFrontmatter } from "./skills.ts";
import { THINKING_LEVELS, type ThinkingLevel } from "./store.ts";

/** Subagents running at the same time for one session. */
export const MAX_CONCURRENT_SUBAGENTS = 6;
/**
 * How much one subagent may do in total (model calls, minutes) and how often a run may delegate: no limit unless the user or
 * a role file sets one. In the settings, the API and role files 0 means "no limit"; `limitOf` turns it into Infinity.
 */
export const NO_LIMIT = 0;
export const limitOf = (n: number): number => (n > 0 ? n : Infinity);
/** The most a role file or the settings may ask for when they do set a limit. */
export const MAX_SUBAGENT_TURNS = 200;
export const MAX_SUBAGENT_MINUTES = 240;
/** Minutes without any model output or tool progress before a subagent counts as stuck and is stopped. */
export const DEFAULT_STALL_MINUTES = 10;
/**
 * The silence allowed while a tool runs or a request waits in line for a model slot. Both are quiet by nature (a build, a
 * test suite), so this only ends what will never answer: a minute past the longest timeout the bash tool accepts (1800 s).
 */
export const SUBAGENT_QUIET_WORK_MS = 31 * 60_000;
export const SUBAGENT_ABORT_GRACE_MS = 3_000;
/** The same when the parent run was stopped: there is no report to wait for. */
export const SUBAGENT_CANCEL_GRACE_MS = 1_000;

/** Notices when a subagent has gone silent. `touch` on every sign of life, `hold` around work that may be quiet for long. */
export class StallWatch {
	private last = performance.now();
	private holds = 0;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private onStall: (() => void) | undefined;
	/** The silence that ended the work; kept because aborting it releases the holds. */
	stalledAfterMs: number | undefined;
	constructor(readonly stallMs: number, private readonly quietMs = SUBAGENT_QUIET_WORK_MS) {}

	/** The silence allowed right now. */
	get allowedMs(): number { return this.holds ? Math.max(this.stallMs, this.quietMs) : this.stallMs; }

	start(onStall: () => void): void {
		this.onStall = onStall;
		this.touch();
		this.arm();
	}
	stop(): void {
		this.onStall = undefined;
		clearTimeout(this.timer);
	}
	touch(): void { this.last = performance.now(); }
	/** Quiet work begins; call the returned function when it ends (more than once is harmless). */
	hold(): () => void {
		this.holds++;
		this.touch();
		this.arm();
		let done = false;
		return () => {
			if (done) return;
			done = true;
			this.holds--;
			this.touch();
			this.arm();
		};
	}
	/** Activity only moves `last`: the timer looks at it when it fires, instead of being reset on every streamed token. */
	private arm(): void {
		clearTimeout(this.timer);
		if (!this.onStall) return;
		const left = this.allowedMs - (performance.now() - this.last);
		if (left <= 0) {
			const stalled = this.onStall;
			this.stalledAfterMs = this.allowedMs;
			this.stop();
			stalled();
			return;
		}
		this.timer = setTimeout(() => this.arm(), Math.ceil(left));
		this.timer.unref?.();
	}
}

/** Maximum characters returned from a single subagent final report. */
export const MAX_SUBAGENT_OUTPUT_CHARS = 32_000;

export function capSubagentOutput(text: string, maxChars = MAX_SUBAGENT_OUTPUT_CHARS): string {
	if (text.length <= maxChars) return text;
	const omitted = text.length - maxChars;
	return `${text.slice(0, maxChars)}\n\n[subagent output truncated: ${omitted} characters omitted]`;
}

/** Time left for reporting when a tool-using turn finishes. Do not interrupt a running tool merely to report. */
export const subagentReportReserveMs = (timeoutMs: number) => Math.min(30_000, timeoutMs / 5);

/**
 * Stop the work on expiry (`timeoutMs`, Infinity = none), when `watch` finds it stuck, or on parent cancellation; do not
 * block the parent if the work ignores abort.
 */
export async function runDelegateWithinDeadline(
	run: () => Promise<void>, abort: () => void, parentSignal: AbortSignal | undefined, timeoutMs: number, graceMs = SUBAGENT_ABORT_GRACE_MS, onDetach?: () => void, watch?: StallWatch,
): Promise<"finished" | "deadline" | "stalled" | "cancelled"> {
	type Stop = "deadline" | "stalled" | "cancelled";
	let stopped: Stop | undefined;
	let grace: ReturnType<typeof setTimeout> | undefined;
	let detach!: (reason: Stop) => void;
	const abandoned = new Promise<Stop>((resolve) => { detach = resolve; });
	const stop = (reason: Stop) => {
		if (stopped) return;
		stopped = reason;
		abort();
		grace = setTimeout(() => {
			try { onDetach?.(); } catch { /* never block detach */ }
			detach(reason);
		}, reason === "cancelled" ? Math.min(graceMs, SUBAGENT_CANCEL_GRACE_MS) : graceMs);
		grace.unref?.();
	};
	const cancel = () => stop("cancelled");
	if (parentSignal?.aborted) return "cancelled";
	parentSignal?.addEventListener("abort", cancel, { once: true });
	// setTimeout would fire at once for Infinity
	const timer = Number.isFinite(timeoutMs) ? setTimeout(() => stop("deadline"), timeoutMs) : undefined;
	timer?.unref?.();
	watch?.start(() => stop("stalled"));
	try {
		// Keep handlers on the actual run even after detaching so late completion or rejection cannot leak.
		return await Promise.race([abandoned, run().then(() => stopped ?? "finished", (error) => {
			if (!stopped) throw error;
			return stopped;
		})]);
	} finally {
		clearTimeout(timer);
		clearTimeout(grace);
		watch?.stop();
		parentSignal?.removeEventListener("abort", cancel);
	}
}
/** Tools a subagent never gets, whatever its definition lists: it must not delegate again (depth 1), ask the user, reach other sessions, schedule prompts, mutate session goals/workdir, reconfigure MCP servers or server settings, or generate images. */
const FORBIDDEN = (n: string) =>
	n === "delegate" || n === "ask_user" || n === "peer" || n.startsWith("peer_") || n === "schedule"
	|| n === "goal" || n === "server_settings" || n === "mcp" || n === "workdir" || n === "generate_image";
export const DEFAULT_SUBAGENT_TOOLS = ["read", "grep", "glob", "ls"];

export interface SubagentDef {
	name: string;
	description: string;
	/** `provider/model`; missing = the parent's model. */
	model?: string;
	thinking?: ThinkingLevel;
	tools: string[];
	/** Model calls it may use; 0 = no limit (the file does not say). */
	maxTurns: number;
	/** The role's instructions (the file's body). */
	prompt: string;
	file: string;
	scope: "global" | "project";
}

const clampTurns = (n: number) => Math.min(Math.max(Math.floor(n), NO_LIMIT), MAX_SUBAGENT_TURNS);

function parseDef(file: string, name: string, scope: SubagentDef["scope"], source = file): SubagentDef | null {
	let raw: string;
	try { raw = readFileSync(source, "utf8"); } catch { return null; }
	const meta = parseFrontmatter(raw) ?? {};
	const body = raw.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "").trim();
	if (!/^[A-Za-z0-9][\w.-]*$/.test(name)) return null;
	const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
	const thinking = str(meta.thinking);
	const tools = Array.isArray(meta.tools) ? meta.tools.filter((t): t is string => typeof t === "string") : typeof meta.tools === "string" ? meta.tools.split(/[,\s]+/).filter(Boolean) : DEFAULT_SUBAGENT_TOOLS;
	const turns = typeof meta.maxTurns === "number" && Number.isFinite(meta.maxTurns) ? Math.floor(meta.maxTurns) : NO_LIMIT;
	return {
		name,
		description: str(meta.description) ?? "",
		...(str(meta.model) ? { model: str(meta.model) } : {}),
		...(thinking && (THINKING_LEVELS as readonly string[]).includes(thinking) ? { thinking: thinking as ThinkingLevel } : {}),
		tools: [...new Set(tools.filter((t) => !FORBIDDEN(t)))],
		maxTurns: clampTurns(turns),
		prompt: body,
		file,
		scope,
	};
}

const dirOf = (scope: SubagentDef["scope"], cwd: string, home: string) => join(scope === "global" ? home : cwd, ".agents", "subagents");

const ENTRY = "SUBAGENT.md";
const packageFile = (dir: string, name: string) => join(dir, name, ENTRY);

export function subagentIconPath({ file, name, scope }: SubagentDef, cwd: string, home: string): string {
	// The role can itself be named SUBAGENT, so the basename alone is ambiguous.
	const dir = dirOf(scope, cwd, home);
	return file === packageFile(dir, name) ? join(dir, name, "icon.png") : join(dir, `${name}.png`);
}

/** A legacy link can share a definition in the same scope. Keep its own name and icon, never edit through it. */
function linkedSource(dir: string, file: string): string | null {
	const source = realpathSync(file);
	const rel = relative(realpathSync(dir), source);
	return isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`) || !source.endsWith(".md") ? null : source;
}

const MAX_SCOPE_CACHE = 64;
const scopeCache = new Map<string, { fingerprint: string; defs: SubagentDef[] }>();

/** Clears the cached subagent definitions (primarily for tests; saveSubagent/removeSubagent invalidate their own scope via scopeCache.delete). */
export function clearSubagentCache(): void {
	scopeCache.clear();
}

/** Every readable definition of one scope, by file name, cached by directory & file mtime/size/inode fingerprint. */
function readScope(dir: string, scope: SubagentDef["scope"]): SubagentDef[] {
	const cacheKey = `${scope}\0${dir}`;
	const roles = new Map<string, { file: string; source: string; fingerprint: string }>();
	let entries;
	try { entries = readdirSync(dir, { withFileTypes: true }); } catch {
		scopeCache.delete(cacheKey);
		return [];
	}
	for (const entry of entries) {
		const folder = entry.isDirectory();
		if (!folder && !entry.name.endsWith(".md")) continue;
		const name = folder ? entry.name : entry.name.slice(0, -3);
		if (!folder && roles.has(name)) continue;
		const file = folder ? packageFile(dir, name) : join(dir, entry.name);
		try {
			const source = entry.isSymbolicLink() ? linkedSource(dir, file) : file;
			if (!source) continue;
			const st = lstatSync(source, { throwIfNoEntry: false });
			if (st?.isFile()) roles.set(name, { file, source, fingerprint: `${file}:${source}:${st.mtimeMs}:${st.size}:${st.ino}` });
		} catch { /* skip unreadable file */ }
	}
	const names = [...roles.keys()].sort();
	const fingerprint = names.map((name) => roles.get(name)!.fingerprint).join("\n");
	const cached = scopeCache.get(cacheKey);
	if (cached && cached.fingerprint === fingerprint) {
		// Refresh insertion order for LRU eviction.
		scopeCache.delete(cacheKey);
		scopeCache.set(cacheKey, cached);
		return cached.defs;
	}

	const out: SubagentDef[] = [];
	for (const name of names) {
		const { file, source } = roles.get(name)!;
		const def = parseDef(file, name, scope, source);
		if (def) out.push(def);
	}
	scopeCache.delete(cacheKey);
	scopeCache.set(cacheKey, { fingerprint, defs: out });
	while (scopeCache.size > MAX_SCOPE_CACHE) {
		const oldest = scopeCache.keys().next().value;
		if (oldest === undefined) break;
		scopeCache.delete(oldest);
	}
	return out;
}

/** Definitions by role name: global first, project ones replace global ones of the same name. Unreadable files are skipped. */
export function loadSubagents(cwd: string, home: string, disabled: readonly string[] = []): Map<string, SubagentDef> {
	const out = new Map<string, SubagentDef>();
	// A switched-off role is skipped before the project-over-global merge, so switching a project role off lets the global one of that name show again.
	for (const scope of ["global", "project"] as const) for (const def of readScope(dirOf(scope, cwd, home), scope)) if (!disabled.includes(subagentKey(def))) out.set(def.name, def);
	return out;
}

/** The key a role is switched on/off by: global and project roles of one name are separate switches. */
export const subagentKey = (d: { scope: string; name: string }) => `${d.scope}/${d.name}`;

/** Both scopes side by side for the settings list; a global role hidden by a project role of the same name is marked `overridden`. */
export function listSubagents(cwd: string, home: string, disabled: readonly string[] = []): (SubagentDef & { overridden: boolean; enabled: boolean })[] {
	const project = readScope(dirOf("project", cwd, home), "project");
	// A project role hides the global one of its name only while it is on.
	const names = new Set(project.filter((d) => !disabled.includes(subagentKey(d))).map((d) => d.name));
	const row = (d: SubagentDef, overridden: boolean) => ({ ...d, overridden, enabled: !disabled.includes(subagentKey(d)) });
	return [...readScope(dirOf("global", cwd, home), "global").map((d) => row(d, names.has(d.name))), ...project.map((d) => row(d, false))];
}

export const SUBAGENT_NAME = /^[A-Za-z0-9][\w.-]{0,39}$/;
export interface SubagentInput { description: string; model?: string; thinking?: ThinkingLevel; tools: string[]; maxTurns: number; prompt: string }

/** Tool names a role file may list: everything a subagent may get (never the ones in FORBIDDEN). */
export const subagentTools = (all: readonly string[]) => all.filter((n) => !FORBIDDEN(n));

/** Prefer the package, but keep editing existing flat roles in place. */
function roleFiles(dir: string, name: string) {
	const folder = join(dir, name);
	const legacy = join(dir, `${name}.md`);
	const entry = packageFile(dir, name);
	const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
	const parent = stat(folder);
	if (parent?.isSymbolicLink()) throw badRequest("a subagent folder cannot be a symbolic link");
	const current = parent?.isDirectory() ? stat(entry) : undefined;
	const flat = stat(legacy);
	if ((current && !current.isFile()) || flat?.isSymbolicLink()) throw badRequest("invalid subagent definition file");
	const file = current ? entry : flat?.isFile() ? legacy : undefined;
	if (!file && parent && !parent.isDirectory()) throw badRequest("the subagent folder name is already in use");
	return { file, duplicate: !!current && !!flat?.isFile(), entry };
}

/**
 * Writes `<dir>/<name>/SUBAGENT.md`. Frontmatter keys this editor does not know are kept as they are. `create` refuses to overwrite an
 * existing role, an update refuses to invent one, so two clients cannot silently replace each other's role.
 */
export function saveSubagent(scope: SubagentDef["scope"], cwd: string, home: string, name: string, input: SubagentInput, create: boolean): SubagentDef {
	if (create && !isCatalogId("subagent", name)) throw badRequest(`for new role names, ${catalogIdRule("subagent")}`);
	if (!create && !SUBAGENT_NAME.test(name)) throw badRequest("role names are letters, digits, '.', '_' and '-' (at most 40, starting with a letter or digit)");
	const dir = dirOf(scope, cwd, home);
	const { file: existing, entry } = roleFiles(dir, name);
	const file = existing ?? entry;
	if (create && existing) throw conflict(`subagent role "${name}" already exists in the ${scope} folder`);
	if (!create && !existing) throw notFound(`subagent role "${name}"`);
	let meta: Record<string, unknown> = {};
	if (existing) { try { meta = parseFrontmatter(readFileSync(file, "utf8")) ?? {}; } catch { /* unreadable: rewritten from the form */ } }
	// A manually written bare id inherits the caller's connection. Keep it when editing
	// other fields, but do not accept new unqualified selections from a picker.
	const keepBare = input.model === meta.model && typeof input.model === "string" && /^[^/\s]+$/.test(input.model);
	if (input.model !== undefined && !keepBare && !/^[^/\s]+\/\S+$/.test(input.model)) throw badRequest("model must be provider/model");
	const set = (k: string, v: unknown) => { if (v === undefined || v === "") delete meta[k]; else meta[k] = v; };
	set("description", input.description.trim());
	set("model", input.model);
	set("thinking", input.model ? input.thinking : undefined);
	set("tools", [...new Set(input.tools.filter((t) => !FORBIDDEN(t)))]);
	// no limit is written as no key at all: a server from before 0 meant that would read it as a single call
	set("maxTurns", clampTurns(input.maxTurns) || undefined);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `---\n${Bun.YAML.stringify(meta, null, 2)}\n---\n${input.prompt.trim()}\n`, { flag: create ? "wx" : "w" });
	scopeCache.delete(`${scope}\0${dir}`);
	const def = parseDef(file, name, scope);
	if (!def) throw badRequest("the role could not be read back");
	return def;
}

export function removeSubagent(scope: SubagentDef["scope"], cwd: string, home: string, name: string): void {
	if (!SUBAGENT_NAME.test(name)) throw badRequest("invalid role name");
	const dir = dirOf(scope, cwd, home);
	const { file, duplicate, entry } = roleFiles(dir, name);
	// Never silently reactivate a second definition or erase user-provided resources.
	if (duplicate) throw conflict(`both ${name}.md and ${name}/${ENTRY} exist; move the legacy file before deleting this role`);
	if (!file) throw notFound(`subagent role "${name}"`);
	rmSync(file);
	if (file === entry) {
		try { rmdirSync(dirname(file)); } catch { /* Keep icon.png, references and other files. */ }
	}
	scopeCache.delete(`${scope}\0${dir}`);
}

/** What a subagent is told besides its role text. */
export const subagentSystem = (def: SubagentDef, cwd: string) =>
	`${def.prompt || `You are the "${def.name}" subagent.`}\n\nYou work for another agent and cannot ask questions: you get one task and answer with your final message only. Defer actions needing user approval and report them to the calling agent. Working directory: ${cwd}`;

export const SUBAGENT_WRAP_UP = "This is your final model call. No tools are available. Return a concise answer based only on the evidence already available. Say what you verified, what remains unverified, and what the calling agent should do next if the work is incomplete. Do not imply that you performed work that you could not do.";

export type SubagentLimit = "maxTurns" | "repeatedTools" | "context" | "deadline" | "stalled";

/**
 * Detects repeated identical successful read-only or `bash` tool turns (single call or multi-tool batch) with unchanged
 * text output. Failed calls and stateful write/edit tools keep the normal budget.
 */
export function repeatedReadSignature({ message, toolResults }: AgentTurnContext, readOnly: ReadonlySet<string>): string | undefined {
	if (message.stopReason !== "toolUse" || !toolResults.length) return;
	const calls = message.content.filter((block) => block.type === "toolCall");
	if (!calls.length || calls.length !== toolResults.length) return;
	const entries: string[] = [];
	for (let i = 0; i < calls.length; i++) {
		const call = calls[i];
		const result = toolResults[i];
		if (!call || !result || result.isError) return;
		if (!readOnly.has(call.name) && call.name !== "bash") return;
		if (result.content.some((block) => block.type !== "text")) return;
		entries.push(JSON.stringify([call.name, call.arguments, result.content]));
	}
	return entries.length === 1 ? entries[0] : JSON.stringify(entries.sort());
}

export const repeatedToolSignature = repeatedReadSignature;

/** The text of the last assistant message of a subagent run. */
export function finalText(messages: readonly AgentMessage[]): { text: string; error?: string } {
	const last = messages.findLast((m) => m.role === "assistant");
	if (!last) return { text: "" };
	const text = last.content.map((c) => (c.type === "text" ? c.text : "")).join("").trim();
	return { text, ...(last.stopReason === "error" || last.stopReason === "aborted" ? { error: last.errorMessage ?? `model call ${last.stopReason}` } : {}) };
}

/** Fallback for an empty or failed wrap-up: preserve earlier text without exposing raw tool results. */
export function subagentReport(messages: readonly AgentMessage[], limit: SubagentLimit, { turns, maxRepeated, timeoutMs, silentMs = 0, timedOut }: { turns: number; maxRepeated: number; timeoutMs: number; silentMs?: number; timedOut: boolean }): string {
	const last = messages.findLast((m) => m.role === "assistant");
	const { text, error } = finalText(messages);
	const askedForTools = last?.content.some((c) => c.type === "toolCall");
	const reason = limit === "maxTurns" ? "the model call budget was reached (maxTurns)"
		: limit === "repeatedTools" ? `the same tool call returned unchanged results ${maxRepeated} times in a row`
		: limit === "context" ? "its context window was nearly full"
		: limit === "stalled" ? `no model output or tool progress for ${Math.round(silentMs / 1000)}s`
		: `the ${timeoutMs / 1000}s time limit was ${timedOut ? "reached" : "nearly reached"}`;
	const note = `[Subagent ended after ${turns} model call${turns === 1 ? "" : "s"}: ${reason}. The answer may be incomplete.]`;
	if (!timedOut && text && !error && !askedForTools) return `${text}\n\n${note}`;
	const assistants = messages.filter((m) => m.role === "assistant");
	const earlier = (!error && text) || assistants.slice(0, -1).map((m) => finalText([m])).findLast((m) => m.text && !m.error)?.text;
	const problem = limit === "stalled" ? "The subagent stopped responding and was ended." : timedOut ? "The subagent did not finish before the deadline." : error ? "The final model call failed." : askedForTools ? "The final model call requested unavailable tools." : "The final model call returned no text.";
	return `${note}\n${problem}${earlier ? `\n\nPartial assistant text (not a final answer):\n${earlier}` : ""}`;
}

/** Per-session bookkeeping of the limits: calls in the current run and subagents running now. Throws a conflict when one is hit. */
export class DelegateLimits {
	/** `stuck`: slots of `running` held by work that ignored its stop signal. */
	private use = new Map<string, { calls: number; running: number; stuck: number }>();
	constructor(private defaults = { calls: Infinity, running: MAX_CONCURRENT_SUBAGENTS }) {}
	/** Takes a slot; the returned function gives it back. `limits` (the user's settings) replace the defaults. */
	acquire(id: string, limits?: { calls: number; running: number }, ownSlot?: () => void): () => void {
		const max = limits ?? this.defaults;
		const u = this.use.get(id) ?? { calls: 0, running: 0, stuck: 0 };
		this.use.set(id, u);
		// the slot `slot` took for this very subagent: count the call and take the slot over, so it stays taken until the
		// subagent itself settles (a batch that gave up waiting on it does not free it early)
		const held = !!ownSlot && this.slots.has(ownSlot) && !this.claimed.has(ownSlot);
		if (u.calls >= max.calls) throw conflict(`at most ${max.calls} delegate calls per run; do the rest yourself or report to the user`);
		if (!held && u.running >= max.running) throw conflict(`at most ${max.running} subagents can run at the same time; wait for one to finish`);
		u.calls++;
		if (held) { this.claimed.add(ownSlot!); return this.freeBy.get(ownSlot!)!; }
		u.running++;
		let done = false;
		return () => { if (!done) { done = true; this.give(id); } };
	}
	/** Subagents this session may still start right now (at least 1: a batch lane then waits for a slot, see `slot`). */
	free(id: string, running = this.defaults.running): number {
		return Math.max(1, running - (this.use.get(id)?.running ?? 0));
	}
	/** Work that ignored its stop signal keeps its slot. Call the returned function when it settles after all. */
	abandon(id: string): () => void {
		const u = this.use.get(id);
		if (!u) return () => {};
		u.stuck++;
		this.wake(id);
		let done = false;
		return () => { if (!done) { done = true; u.stuck--; } };
	}
	private waiters = new Map<string, Set<() => void>>();
	/**
	 * Wait (at most `timeoutMs`, and only while some slot can still come free) until the session has a free running slot, and take it in the same step, so lanes
	 * woken together cannot both take the last one. Returns the slot's release; `acquire` later counts the call
	 * against the run without taking a second slot (see `held`). The per-run call limit stays a hard error.
	 */
	async slot(id: string, running: number, signal?: AbortSignal, timeoutMs = Infinity): Promise<() => void> {
		const until = Date.now() + timeoutMs;
		for (;;) {
			signal?.throwIfAborted();
			const u = this.use.get(id) ?? { calls: 0, running: 0, stuck: 0 };
			this.use.set(id, u);
			if (u.running < running) {
				u.running++;
				let done = false;
				// the waiter's release frees the slot only while no subagent has claimed it (see acquire)
				const release = () => { if (!done && !this.claimed.has(release)) { done = true; this.slots.delete(release); this.give(id); } };
				this.slots.add(release);
				this.freeBy.set(release, () => { if (!done) { done = true; this.slots.delete(release); this.give(id); } });
				return release;
			}
			if (u.stuck >= u.running) throw conflict("every subagent slot is held by stopped work that has not ended; do the rest yourself or report to the user");
			const left = until - Date.now();
			if (left <= 0) throw conflict(`no subagent slot came free within ${Math.round(timeoutMs / 1000)} s; the others are still running`);
			await new Promise<void>((resolve, reject) => {
				const set = this.waiters.get(id) ?? new Set();
				this.waiters.set(id, set);
				const drop = () => { set.delete(wake); if (!set.size && this.waiters.get(id) === set) this.waiters.delete(id); };
				const timer = Number.isFinite(left) ? setTimeout(() => wake(), left) : undefined;
				const wake = () => { clearTimeout(timer); drop(); signal?.removeEventListener("abort", stop); resolve(); };
				const stop = () => { clearTimeout(timer); drop(); reject(signal!.reason ?? new Error("aborted")); };
				set.add(wake);
				signal?.addEventListener("abort", stop, { once: true });
			});
		}
	}
	/** Slots taken by `slot` and still held (their release functions): only these can be handed to `acquire`. */
	private slots = new WeakSet<() => void>();
	/** Slots a running subagent took over in `acquire`: from then on only that subagent's own release frees them. */
	private claimed = new WeakSet<() => void>();
	private freeBy = new WeakMap<() => void, () => void>();
	private give(id: string) {
		const u = this.use.get(id);
		if (u) u.running = Math.max(0, u.running - 1);
		this.wake(id);
	}
	private wake(id: string) {
		const set = this.waiters.get(id);
		if (!set) return;
		this.waiters.delete(id);
		for (const w of [...set]) w();
	}
	/** A new run of the session starts: its call allowance is full again. */
	resetRun(id: string): void {
		const u = this.use.get(id);
		if (u) u.calls = 0;
	}
	forget(id: string): void { this.use.delete(id); }
}

/**
 * A subagent for a role name that has no file, under the free role policy: a general subagent with the default read-only tools
 * (never write, edit or bash), the calling session's model unless the model policy says otherwise, and the task as its instructions.
 */
export function freeRole(name: string): SubagentDef {
	return { name, description: "", tools: [...DEFAULT_SUBAGENT_TOOLS], maxTurns: NO_LIMIT, prompt: "", file: "", scope: "global" };
}

export type ModelPolicy = { policy: "defined" | "allowlist" | "any"; models: string[] };

/** Which model a subagent runs on, or a conflict explaining why the request is refused. `requested` is the call's `model` argument. */
export function chooseModel(policy: ModelPolicy, requested: string | undefined, defined: string | undefined): string | undefined {
	if (!requested) return defined;
	if (policy.policy === "any") return requested;
	if (policy.policy === "allowlist") {
		if (policy.models.includes(requested)) return requested;
		throw conflict(`model ${requested} is not allowed for subagents; allowed: ${policy.models.join(", ")}. Omit \`model\` to use the role's own`);
	}
	throw conflict("choosing a subagent model is switched off in the settings; omit `model` to use the role's own");
}

/** What a subagent's model calls used, summed over its assistant messages (stored on the `delegate` result so the session's totals include it). */
export function subagentUsage(messages: readonly { role: string; usage?: any }[]) {
	const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
	for (const m of messages) {
		if (m.role !== "assistant" || !m.usage) continue;
		for (const k of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) sum[k] += Number(m.usage[k]) || 0;
		sum.cost += Number(m.usage.cost?.total) || 0;
	}
	return sum;
}
