import Type, { type Static } from "typebox";
import { forceKillProcess, isProcessGroupAlive } from "../bg-bash.ts";
import { Nullable } from "../schemas.ts";
import type { AcpAgentKind } from "./profiles.ts";
import { copilotAccountHint } from "./copilot-login.ts";
import { redactSecrets } from "./rpc.ts";

/**
 * How much of its plan's usage limit each agent profile has left, asked from the official CLI itself in the profile's
 * folder. pipaya never reads or sends the account's tokens: the CLI signs the request (and refreshes an expired login)
 * the same way it does when it runs a session.
 *
 *  - Claude Code: the adapter's bundled CLI in SDK stream mode answers the `get_usage` control request (the data behind
 *    `/usage`): `rate_limits.{five_hour, seven_day, seven_day_opus, seven_day_sonnet, model_scoped[]}`, utilization 0-100.
 *  - Codex: `codex app-server` answers `account/rateLimits/read`: `rateLimits.{primary, secondary}` (usedPercent 0-100,
 *    windowDurationMins, resetsAt epoch seconds) and `rateLimitsByLimitId` for other metered limits.
 *  - Antigravity: `agy usage --json`: `command.data.groups[].buckets[]` (remaining_fraction 0-1, reset_time ISO).
 *
 * Every reading is a percentage *used* per window; the apps draw the remaining share.
 */

export const AcpQuotaWindow = Type.Object({
	id: Type.String({ description: "Stable key within the profile (five_hour, seven_day, gemini-5h …)" }),
	label: Type.String({ description: "Short window name as the CLI reports it (English), shown when no translation exists" }),
	/** Group the window belongs to when a CLI keeps separate pools (Antigravity: "Gemini Models", "Claude and GPT models"). */
	group: Type.Optional(Type.String()),
	usedPercent: Type.Number({ minimum: 0, maximum: 100 }),
	windowMinutes: Nullable(Type.Number()),
	resetsAt: Nullable(Type.Number({ description: "Epoch milliseconds" })),
});
export type AcpQuotaWindow = Static<typeof AcpQuotaWindow>;

export const AcpQuotaView = Type.Object({
	profileId: Type.String(),
	agent: Type.String({ description: "claude, codex, agy, copilot, opencode or pi" }),
	label: Type.String({ description: "The profile's display name (its public name for extensions and paired devices)" }),
	status: Type.Union([Type.Literal("ok"), Type.Literal("unavailable"), Type.Literal("auth"), Type.Literal("error")], {
		description: "ok: windows read; unavailable: this login has no plan limits (API key) or the CLI has no answer; auth: not signed in; error: the CLI failed",
	}),
	windows: Type.Array(AcpQuotaWindow),
	plan: Type.Optional(Type.String()),
	error: Type.Optional(Type.String()),
	checkedAt: Type.Number(),
});
export type AcpQuotaView = Static<typeof AcpQuotaView>;
/** What the cache keeps per profile; the route adds the profile's CLI and name. */
export type AcpQuotaReading = Omit<AcpQuotaView, "agent" | "label"> & { ownerHandle?: string };
type ReadOut = Omit<AcpQuotaReading, "profileId" | "checkedAt">;

export interface AcpQuotaCommand { command: string; args: string[]; env: Record<string, string> }

const QUOTA_TIMEOUT_MS = 30_000;
/** A reading stays fresh this long: each read starts a CLI process, and the windows move by minutes, not seconds. */
export const QUOTA_TTL_MS = 5 * 60_000;
/** A failed read is retried no sooner than this (a broken CLI is not restarted on every list refresh). */
const QUOTA_ERROR_TTL_MS = 30_000;
/** Even a forced refresh reuses a reading this young (a button pressed twice starts one CLI, not two). */
const QUOTA_FORCE_FLOOR_MS = 10_000;
const MAX_OUTPUT = 4 * 1024 * 1024;
/** CLIs started at once for readings (a list of many accounts does not start them all together). */
const MAX_PARALLEL = 3;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const rec = (v: unknown): Record<string, unknown> | undefined => (isRecord(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => {
	const n = typeof v === "string" && v.trim() ? Number(v) : v;
	return typeof n === "number" && Number.isFinite(n) ? n : undefined;
};
const clampPct = (n: number) => Math.min(100, Math.max(0, n));
/** ISO text or epoch seconds/milliseconds; the Unix epoch itself (a CLI's "no reset scheduled") is no time. */
export function epochMs(v: unknown): number | null {
	const n = num(v);
	if (n !== undefined && typeof v !== "string") return n <= 0 ? null : n < 1e12 ? Math.round(n * 1000) : Math.round(n);
	const s = str(v);
	if (!s) return null;
	const t = Date.parse(s);
	return Number.isFinite(t) && t > 0 ? t : null;
}

export const CLAUDE_WINDOWS: [key: string, label: string, minutes: number][] = [
	["five_hour", "5-hour", 300],
	["seven_day", "Weekly", 10_080],
	["seven_day_opus", "Weekly · Opus", 10_080],
	["seven_day_sonnet", "Weekly · Sonnet", 10_080],
];

/** The `get_usage` control response of Claude Code (`response` of a successful control_response). */
export function parseClaudeUsage(response: unknown): Pick<AcpQuotaView, "status" | "windows" | "plan"> {
	const r = rec(response);
	const plan = str(r?.subscription_type)?.toLowerCase();
	const limits = rec(r?.rate_limits);
	if (!r || r.rate_limits_available !== true || !limits) return { status: "unavailable", windows: [], ...(plan ? { plan } : {}) };
	const windows: AcpQuotaWindow[] = [];
	for (const [key, label, minutes] of CLAUDE_WINDOWS) {
		const w = rec(limits[key]);
		const used = num(w?.utilization);
		if (used === undefined) continue;
		windows.push({ id: key, label, usedPercent: clampPct(used), windowMinutes: minutes, resetsAt: epochMs(w?.resets_at) });
	}
	const scoped = Array.isArray(limits.model_scoped) ? limits.model_scoped : [];
	for (const [i, item] of scoped.slice(0, 10).entries()) {
		const w = rec(item);
		const used = num(w?.utilization);
		const name = str(w?.display_name)?.slice(0, 40);
		if (used === undefined || !name) continue;
		windows.push({ id: `model_${i}`, label: `Weekly · ${name}`, usedPercent: clampPct(used), windowMinutes: 10_080, resetsAt: epochMs(w?.resets_at) });
	}
	return { status: windows.length ? "ok" : "unavailable", windows, ...(plan ? { plan } : {}) };
}

/** A window length in minutes as a label ("5-hour", "Weekly", "30-day"). */
export function windowLabel(minutes: number | undefined): string {
	if (!minutes) return "Limit";
	if (minutes === 10_080) return "Weekly";
	if (minutes % 1440 === 0) return `${minutes / 1440}-day`;
	if (minutes % 60 === 0) return `${minutes / 60}-hour`;
	return `${minutes}-minute`;
}

function codexWindows(snapshot: Record<string, unknown>, prefix: string, group?: string): AcpQuotaWindow[] {
	const out: AcpQuotaWindow[] = [];
	for (const slot of ["primary", "secondary"] as const) {
		const w = rec(snapshot[slot]);
		const used = num(w?.usedPercent);
		if (!w || used === undefined) continue;
		const minutes = num(w.windowDurationMins);
		out.push({
			id: `${prefix}${slot}`,
			label: windowLabel(minutes),
			...(group ? { group } : {}),
			usedPercent: clampPct(used),
			windowMinutes: minutes ?? null,
			resetsAt: epochMs(w.resetsAt),
		});
	}
	return out;
}

/** The `account/rateLimits/read` result of `codex app-server`. */
export function parseCodexRateLimits(result: unknown): Pick<AcpQuotaView, "status" | "windows" | "plan"> {
	const r = rec(result);
	const main = rec(r?.rateLimits);
	const plan = str(main?.planType)?.toLowerCase();
	const windows = main ? codexWindows(main, "") : [];
	const mainId = str(main?.limitId);
	const byId = rec(r?.rateLimitsByLimitId) ?? {};
	for (const [id, value] of Object.entries(byId).slice(0, 10)) {
		const s = rec(value);
		if (!s || id === mainId || id === "codex") continue;
		const name = (str(s.limitName) ?? id).slice(0, 40);
		windows.push(...codexWindows(s, `${id}:`, name));
	}
	return { status: windows.length ? "ok" : "unavailable", windows, ...(plan ? { plan } : {}) };
}

/** `agy usage --json`: `{ status, command: { data: { groups: [{ name, buckets: [...] }] } } }`. */
export function parseAgyUsage(output: unknown): Pick<AcpQuotaView, "status" | "windows"> {
	const data = rec(rec(rec(output)?.command)?.data);
	const groups = Array.isArray(data?.groups) ? data.groups : [];
	const windows: AcpQuotaWindow[] = [];
	for (const g of groups.slice(0, 10)) {
		const group = rec(g);
		const name = str(group?.name)?.slice(0, 40);
		const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
		for (const b of buckets.slice(0, 10)) {
			const bucket = rec(b);
			const fraction = num(bucket?.remaining_fraction ?? bucket?.remainingFraction);
			const id = str(bucket?.id);
			if (!bucket || fraction === undefined || fraction < 0 || fraction > 1 || !id) continue;
			const win = str(bucket.window)?.toLowerCase();
			const minutes = win === "weekly" ? 10_080 : win === "5h" ? 300 : null;
			windows.push({
				id,
				label: minutes ? windowLabel(minutes) : (str(bucket.name) ?? id).slice(0, 40),
				...(name ? { group: name } : {}),
				usedPercent: clampPct(Math.round((1 - fraction) * 1000) / 10),
				windowMinutes: minutes,
				resetsAt: epochMs(bucket.reset_time ?? bucket.resetTime),
			});
		}
	}
	return { status: windows.length ? "ok" : "unavailable", windows };
}

/** The CLI said the profile is not signed in (any of the three, in its own words). */
const AUTH_TEXT = /sign in|signed in|log ?in|logged in|authenticat|unauthori[sz]ed|\b401\b|not logged|re-?login/i;

type Talk = (write: (line: string) => void, line: Record<string, unknown>) => "done" | undefined;

type RunResult = { stdout: string; stderr: string; code: number | null; timedOut: boolean; done: boolean; aborted: boolean };

/**
 * Runs a CLI, feeds it lines and reads JSON lines until `onLine` says it is done (or the process ends / times out / is
 * aborted). Returns the whole stdout text too, for CLIs that print one JSON document.
 */
async function runCli(cmd: AcpQuotaCommand, cwd: string, input: string[], onLine: Talk | undefined, timeoutMs: number, signal?: AbortSignal): Promise<RunResult> {
	// already abandoned (forgotten before the run): no process at all
	if (signal?.aborted) return { stdout: "", stderr: "", code: null, timedOut: false, done: false, aborted: true };
	const grouped = process.platform !== "win32";
	const proc = Bun.spawn([cmd.command, ...cmd.args], { windowsHide: true, cwd, env: cmd.env, detached: grouped, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
	let timedOut = false;
	let done = false;
	let aborted = false;
	let stopped = false;
	const kill = () => {
		if (stopped) return;
		stopped = true;
		if (grouped) {
			try { process.kill(-proc.pid, "SIGTERM"); } catch { /* gone */ }
			setTimeout(() => { if (isProcessGroupAlive(proc.pid)) forceKillProcess(proc, true); }, 1000);
		} else forceKillProcess(proc, false);
	};
	const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
	// forgotten mid-run (deleted, or its folder changed): the CLI is stopped now, its answer is not used
	const onAbort = () => { aborted = true; kill(); };
	signal?.addEventListener("abort", onAbort, { once: true });
	const write = (line: string) => {
		try {
			proc.stdin.write(`${line}\n`);
			void proc.stdin.flush();
		} catch { /* closed */ }
	};
	for (const l of input) write(l);
	const readAll = async (stream: ReadableStream<Uint8Array>, lines?: (l: string) => void) => {
		const dec = new TextDecoder();
		let text = "";
		let buf = "";
		for await (const chunk of stream) {
			const s = dec.decode(chunk, { stream: true });
			if (text.length < MAX_OUTPUT) text += s;
			if (!lines) continue;
			buf += s;
			let nl: number;
			while ((nl = buf.indexOf("\n")) >= 0) {
				lines(buf.slice(0, nl));
				buf = buf.slice(nl + 1);
			}
			if (buf.length > MAX_OUTPUT) buf = "";
		}
		return text;
	};
	const onText = onLine
		? (l: string) => {
			if (done) return;
			let msg: unknown;
			try { msg = JSON.parse(l); } catch { return; }
			if (isRecord(msg) && onLine(write, msg) === "done") {
				done = true;
				try { void proc.stdin.end(); } catch { /* closed */ }
				kill();
			}
		}
		: undefined;
	if (!onLine) try { void proc.stdin.end(); } catch { /* closed */ }
	try {
		const [stdout, stderr] = await Promise.all([readAll(proc.stdout, onText), readAll(proc.stderr)]);
		const code = await proc.exited;
		return { stdout, stderr, code, timedOut, done, aborted };
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
		if (proc.exitCode === null && !proc.signalCode) kill();
	}
}

const failure = (text: string): Pick<AcpQuotaView, "status" | "error"> => {
	const clean = redactSecrets(text.trim()).slice(-300);
	return AUTH_TEXT.test(clean) ? { status: "auth", error: clean || "not signed in" } : { status: "error", error: clean || "the CLI gave no answer" };
};

export async function readClaudeQuota(cmd: AcpQuotaCommand, cwd: string, timeoutMs = QUOTA_TIMEOUT_MS, signal?: AbortSignal): Promise<ReadOut> {
	let result: Pick<AcpQuotaView, "status" | "windows" | "plan" | "error"> | undefined;
	const run = await runCli(cmd, cwd, [
		JSON.stringify({ type: "control_request", request_id: "pipaya-init", request: { subtype: "initialize" } }),
		JSON.stringify({ type: "control_request", request_id: "pipaya-usage", request: { subtype: "get_usage", skip_behaviors: true } }),
	], (_write, msg) => {
		const res = rec(msg.response);
		if (msg.type !== "control_response" || res?.request_id !== "pipaya-usage") return undefined;
		result = res.subtype === "success" ? parseClaudeUsage(res.response) : { ...failure(str(res.error) ?? "usage request failed"), windows: [] };
		return "done";
	}, timeoutMs, signal);
	if (run.aborted) return { ...failure("the read was cancelled"), windows: [] };
	if (result) return result;
	return { ...failure(run.timedOut ? "the CLI did not answer in time" : run.stderr || run.stdout), windows: [] };
}

export async function readCodexQuota(cmd: AcpQuotaCommand, cwd: string, timeoutMs = QUOTA_TIMEOUT_MS, signal?: AbortSignal): Promise<ReadOut> {
	let result: Pick<AcpQuotaView, "status" | "windows" | "plan" | "error"> | undefined;
	const run = await runCli(cmd, cwd, [
		JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "pipaya", version: "1" } } }),
		JSON.stringify({ jsonrpc: "2.0", method: "initialized" }),
		JSON.stringify({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read", params: { excludeResetCreditDetails: true } }),
	], (_write, msg) => {
		if (msg.id !== 2) return undefined;
		const err = rec(msg.error);
		result = err ? { ...failure(str(err.message) ?? "rate limit request failed"), windows: [] } : parseCodexRateLimits(msg.result);
		return "done";
	}, timeoutMs, signal);
	if (run.aborted) return { ...failure("the read was cancelled"), windows: [] };
	if (result) return result;
	return { ...failure(run.timedOut ? "the CLI did not answer in time" : run.stderr || run.stdout), windows: [] };
}

export async function readAgyQuota(cmd: AcpQuotaCommand, cwd: string, timeoutMs = QUOTA_TIMEOUT_MS, signal?: AbortSignal): Promise<ReadOut> {
	const run = await runCli(cmd, cwd, [], undefined, timeoutMs, signal);
	if (run.aborted) return { ...failure("the read was cancelled"), windows: [] };
	if (run.timedOut) return { ...failure("the CLI did not answer in time"), windows: [] };
	let doc: unknown;
	try { doc = JSON.parse(run.stdout); } catch { /* not JSON: an error text */ }
	if (run.code !== 0 || !isRecord(doc)) return { ...failure(run.stderr || run.stdout), windows: [] };
	return parseAgyUsage(doc);
}

export interface AcpQuotaSource {
	/** The CLI command that reads this profile's usage, or null when the CLI is not installed. */
	command(profileId: string): { agent: AcpAgentKind; cwd: string; cmd: AcpQuotaCommand } | { error: AcpQuotaView["status"]; message: string };
}

type Reader = (cmd: AcpQuotaCommand, cwd: string, signal?: AbortSignal) => Promise<ReadOut>;
const unavailable: Reader = async () => ({ status: "unavailable", windows: [] });
/** Copilot has no quota windows. Only ask for a display handle on marked, auto-named profiles. */
const readCopilot: Reader = async (cmd, cwd, signal) => {
	const empty: ReadOut = { status: "unavailable", windows: [] };
	if (cmd.args[0] !== "--headless" || signal?.aborted) return empty;
	const grouped = process.platform !== "win32";
	try {
		const proc = Bun.spawn([cmd.command, ...cmd.args], { windowsHide: true, cwd, env: cmd.env, detached: grouped, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
		const stop = () => { if (proc.exitCode === null && !proc.signalCode) forceKillProcess(proc, grouped); };
		const deadline = AbortSignal.timeout(5000);
		const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
		abort.addEventListener("abort", stop, { once: true });
		try {
			const ownerHandle = await copilotAccountHint(proc.stdin, proc.stdout, () => !abort.aborted);
			await proc.stdin.end();
			if (await proc.exited === 0 && !abort.aborted && ownerHandle) return { ...empty, ownerHandle };
		} finally {
			abort.removeEventListener("abort", stop);
			stop();
			await proc.exited;
		}
	} catch { /* An unsupported or broken CLI must not expose diagnostics or hide the profile. */ }
	return empty;
};
const READERS: Record<AcpAgentKind, Reader> = {
	claude: (cmd, cwd, signal) => readClaudeQuota(cmd, cwd, QUOTA_TIMEOUT_MS, signal),
	codex: (cmd, cwd, signal) => readCodexQuota(cmd, cwd, QUOTA_TIMEOUT_MS, signal),
	copilot: readCopilot,
	opencode: unavailable,
	pi: unavailable,
	agy: (cmd, cwd, signal) => readAgyQuota(cmd, cwd, QUOTA_TIMEOUT_MS, signal),
};

const shape = (q: AcpQuotaReading) => JSON.stringify([q.status, q.plan, q.ownerHandle, q.windows.map((w) => [w.id, w.usedPercent, w.resetsAt])]);
const sameReading = (a: AcpQuotaReading | undefined, b: AcpQuotaReading) => !!a && shape(a) === shape(b);

/** Readings per profile, cached; concurrent asks for one profile share one CLI run. */
export class AcpQuotas {
	private cache = new Map<string, AcpQuotaReading>();
	private running = new Map<string, { controller: AbortController; promise: Promise<AcpQuotaReading> }>();
	private active = 0;
	private closed = false;
	private queue: (() => void)[] = [];

	private async slot<T>(fn: () => Promise<T>): Promise<T> {
		if (this.active >= MAX_PARALLEL) await new Promise<void>((r) => this.queue.push(r));
		else this.active++;
		try {
			return await fn();
		} finally {
			const next = this.queue.shift();
			if (next) next(); // hand over this slot without freeing it in between
			else this.active--;
		}
	}

	constructor(private source: AcpQuotaSource, private readers: Record<AcpAgentKind, Reader> = READERS, private now = () => Date.now()) {}

	cached(profileId: string): AcpQuotaReading | undefined { return this.cache.get(profileId); }

	/** Only after a clean first sign-in and invalidation of the previous binding. Same TTL and privacy as an SDK read. */
	rememberCopilot(profileId: string, ownerHandle: string): void {
		if (this.closed || this.running.has(profileId) || this.cache.has(profileId)) return;
		this.cache.set(profileId, { profileId, ownerHandle, status: "unavailable", windows: [], checkedAt: this.now() });
		this.notify(profileId);
	}

	private listeners = new Set<(profileId: string) => void>();
	/** Hears when a profile's reading changed (status, windows or their reset times), not when it was only read again. */
	listen(fn: (profileId: string) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	private notify(profileId: string): void {
		for (const fn of this.listeners) { try { fn(profileId); } catch { /* a listener never breaks a read */ } }
	}

	close(): void {
		this.closed = true;
		this.cache.clear();
		for (const id of this.running.keys()) this.forget(id);
	}

	/**
	 * Drops a profile's reading (signed out, deleted, or its folder changed). A CLI already reading for it is stopped, one
	 * still waiting for a free slot never starts (even when the same id is added again meanwhile), and neither answer is
	 * cached or handed to a caller that asked again.
	 */
	forget(profileId: string): void {
		const removed = this.cache.delete(profileId);
		const inflight = this.running.get(profileId);
		this.running.delete(profileId);
		inflight?.controller.abort();
		// Clients retain the last label and plan until told the reading went away.
		if (removed) this.notify(profileId);
	}

	/**
	 * The last reading at once, however old, starting a fresh one in the background when it is due (a poller never
	 * waits on a CLI); waits only when there is no reading yet.
	 */
	readStale(profileId: string): Promise<AcpQuotaReading> {
		const hit = this.cache.get(profileId);
		if (!hit) return this.read(profileId);
		void this.read(profileId).catch(() => {});
		return Promise.resolve(hit);
	}

	read(profileId: string, force = false): Promise<AcpQuotaReading> {
		const cancelled = (): AcpQuotaReading => ({ profileId, status: "error", windows: [], error: "the read was cancelled", checkedAt: this.now() });
		if (this.closed) return Promise.resolve(cancelled());
		const running = this.running.get(profileId);
		if (running) return running.promise;
		const hit = this.cache.get(profileId);
		const ttl = hit?.status === "ok" || hit?.status === "unavailable" ? QUOTA_TTL_MS : QUOTA_ERROR_TTL_MS;
		if (hit && this.now() - hit.checkedAt < (force ? QUOTA_FORCE_FLOOR_MS : ttl)) return Promise.resolve(hit);
		const controller = new AbortController();
		const { signal } = controller;
		const job = (async (): Promise<AcpQuotaReading> => {
			const src = this.source.command(profileId);
			if ("error" in src) return { profileId, status: src.error, windows: [], error: src.message, checkedAt: this.now() };
			let out: ReadOut;
			try {
				out = await this.slot(() => {
					// forgotten (or replaced by a newer read of a re-added id) while waiting for a slot: no CLI starts
					if (signal.aborted) return Promise.resolve(cancelled());
					return this.readers[src.agent](src.cmd, src.cwd, signal);
				});
			} catch (e) {
				out = { status: "error", windows: [], error: redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 300) };
			}
			return { profileId, ...out, checkedAt: this.now() };
		})().then((v) => {
			// a forgotten profile's late answer is dropped, never cached, announced, or handed to a caller that asked again
			if (signal.aborted) return cancelled();
			const before = this.cache.get(profileId);
			this.cache.set(profileId, v);
			if (!sameReading(before, v)) this.notify(profileId);
			return v;
		}).finally(() => {
			if (this.running.get(profileId)?.controller === controller) this.running.delete(profileId);
		});
		this.running.set(profileId, { controller, promise: job });
		return job;
	}
}
