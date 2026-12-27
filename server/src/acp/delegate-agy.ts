import { createHash } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { forceKillProcess } from "../bg-bash.ts";
import { AGY_TOKEN_FILE } from "./account.ts";
import { AGY_NO_SELF_UPDATE } from "./tools.ts";
import type { AcpProfiles } from "./profiles.ts";

/**
 * Antigravity as a subagent model, for inference only (see delegate.ts for the shared contract): pipaya's own loop
 * runs every tool the model proposes, under the role's allowlist, hooks and command guard. Each call starts agy in a
 * throwaway HOME that holds nothing but a copy of the account's login (no settings, MCP servers, skills, hooks,
 * plugins or GEMINI.md of the account), in an empty working folder whose only content is a custom agent that drops
 * agy's built-in tools (`excludeDefaultComponents`), with the strict permission mode and agy's terminal sandbox.
 *
 * `excludeDefaultComponents` still leaves agy's own `manage_task` (list and kill its background tasks) callable, and
 * a tool step reaches us only as a notice, after agy decided to run it. So the folder also holds a workspace
 * `PreToolUse` hook that denies every tool before it runs: agy treats an explicit `deny` as final. Seeing a tool step
 * still ends the run as a failure, as does a second turn or a missing result.
 * The run is checked before the prompt is sent: it must report exactly that agent, the strict mode and the model.
 */
export const AGY_DELEGATE_AGENT = "pipaya-infer";
const AGENT_FILE = `---
name: ${AGY_DELEGATE_AGENT}
description: Model for a pipaya subagent. No tools.
excludeDefaultComponents: true
---
You are the model behind a pipaya subagent. You have no tools of your own and never act on anything yourself: never call
manage_task or any other tool. Every action you want goes into your JSON reply, and pipaya runs it.
`;
/**
 * The hook's command, a constant: agy runs it through a POSIX shell and treats anything but a clean `deny` (a quoting
 * slip, a missing program) as "allow". So it holds no single quote and needs no program beyond the shell's own printf.
 */
const DENY_REASON = "pipaya subagent: no native tools";
/**
 * Whether agy reported a tool step as refused before anything ran: the deny hook's answer, or a tool agy does not have at
 * all (a model that writes pipaya's tool names as its own calls, e.g. `grep`, gets agy's "unknown tool").
 */
function neverRan(step: Record<string, unknown>): boolean {
	const msg = ((step.tool_info ?? {}) as { error?: { message?: unknown } }).error?.message;
	return typeof msg === "string" && (msg === `tool call denied by pre-tool hook: ${DENY_REASON}` || /^unknown tool: "[\w.-]{1,64}" — check spelling$/.test(msg));
}
/** How long a starting tool step's verdict (agy's report of the deny hook's answer, already on its way) is waited for. */
const VERDICT_MS = 2_000;
export const AGY_DENY_COMMAND = `printf '%s' '{"decision":"deny","reason":"${DENY_REASON}"}'`;
/** A workspace hook that refuses every tool of agy's own before it runs (`*` matches every tool name). */
export const AGY_DENY_HOOKS = JSON.stringify({
	"pipaya-deny-all": { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: AGY_DENY_COMMAND, timeout: 5 }] }] },
});
/** The first agy that offers `excludeDefaultComponents` and honours a workspace hook's `deny` (both checked on it). */
export const AGY_DELEGATE_MIN_VERSION = [1, 5, 28] as const;
/** The first agy checked to keep one conversation over several stream-json messages; older ones get a process per step. */
export const AGY_SESSION_MIN_VERSION = [1, 6, 4] as const;

/** Whether this machine can run Antigravity subagents at all: the deny hook needs a POSIX shell. */
export const agyDelegatePlatform = (platform = process.platform) => platform !== "win32";

const PROBE_MS = 15_000;
/** A short command's stdout, or undefined when it fails, exits non-zero or outlives `PROBE_MS` (then its group is killed). */
async function probe(argv: string[], env: Record<string, string>, cwd?: string): Promise<string | undefined> {
	let p: ReturnType<typeof Bun.spawn> | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const grouped = process.platform !== "win32";
	try {
		p = Bun.spawn(argv, { env, ...(cwd ? { cwd } : {}), stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true, detached: grouped });
		const child = p;
		const deadline = new Promise<undefined>((resolve) => { timer = setTimeout(() => { forceKillProcess(child, grouped); resolve(undefined); }, PROBE_MS); });
		const done = (async () => {
			// a few lines at most: more is not a version or a hook answer, and is not read into memory
			let out = "";
			for await (const line of byteCappedLines(child.stdout as ReadableStream<Uint8Array>, 4096, () => forceKillProcess(child, grouped))) out += `${line}\n`;
			return (await child.exited) === 0 ? out : undefined;
		})().catch(() => undefined);
		return await Promise.race([done, deadline]);
	} catch { return undefined; }
	finally { if (timer) clearTimeout(timer); if (p && p.exitCode === null) forceKillProcess(p, grouped); }
}

const versions = new Map<string, Promise<string | undefined>>();
/** `agy --version` of a binary, read once per path and file (an update replaces the file); a failed read is retried. */
async function agyVersion(command: string, env: Record<string, string>): Promise<string | undefined> {
	let key = command;
	try { const s = await stat(command); key = `${command}\n${s.ino}:${s.mtimeMs}:${s.size}`; } catch {}
	let v = versions.get(key);
	if (!v) {
		v = probe([command, "--version"], env).then((out) => out?.trim() || undefined);
		versions.set(key, v);
		void v.then((r) => { if (r === undefined) versions.delete(key); });
	}
	return v;
}

/**
 * The deny hook works only if agy's hook shell (`/bin/sh -c`) runs its command and prints a clean deny; agy lets the
 * tool through otherwise. Checked in the run's own folder and environment before any prompt is sent.
 */
async function hookDenies(env: Record<string, string>, cwd: string): Promise<boolean> {
	const out = await probe(["/bin/sh", "-c", AGY_DENY_COMMAND], env, cwd);
	try { return JSON.parse(out ?? "").decision === "deny"; } catch { return false; }
}

/**
 * Whether agy's `--version` output (a bare `x.y.z`, as 1.5.28 prints it) is at least `min`. Anything else, a prerelease
 * or build suffix included, is not: only released versions were checked against the tool guard.
 */
export function versionAtLeast(text: string | undefined, min: readonly number[] = AGY_DELEGATE_MIN_VERSION): boolean {
	const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec((text ?? "").trim());
	if (!m) return false;
	const v = [Number(m[1]), Number(m[2]), Number(m[3])];
	for (let i = 0; i < 3; i++) if (v[i] !== min[i]) return v[i]! > min[i]!;
	return true;
}
/** Managed (admin) settings apply to every run on the machine and could add hooks or tools: such a machine is refused. */
const MANAGED_SETTINGS = ["/etc/antigravity/admin_settings.json", "/Library/Application Support/Antigravity/admin_settings.json"];
const DIR_PREFIX = "run-";
const INPUT_CAP = 4 * 1024 * 1024;
const OUTPUT_CAP = 1024 * 1024;
const START_MS = 30_000;
/** A step that sends nothing for this long is stopped (agy streams progress while it thinks). */
const STEP_IDLE_MS = 90_000;
/** A folder older than this that no process of this server uses is a crash's leftover. */
const STALE_MS = 5 * 3_600_000;
/** Proxy settings the CLI needs to reach its service, in both spellings. */
const PROXY_ENV = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "no_proxy", "all_proxy"];

export class AgyDelegateError extends Error {}
/** agy reached for a tool of its own (stopped before it ran): the step may be tried again with a clear reminder. */
export class AgyNativeToolError extends AgyDelegateError {}
const fail = (m: string): never => { throw new AgyDelegateError(m); };

/**
 * The leftovers of runs a crashed server never cleaned up: our own folders under our own root, older than `STALE_MS`.
 * Links are never followed, and nothing else in the root is touched.
 */
export async function reapAgyDelegateDirs(root: string, now = Date.now()): Promise<void> {
	let names: string[] = [];
	try { names = await readdir(root); } catch { return; }
	await Promise.all(names.filter((n) => n.startsWith(DIR_PREFIX)).map(async (n) => {
		const dir = join(root, n);
		// a subagent has no time limit of its own: what is still in use stays, however old
		if (AgyReady.uses(dir)) return;
		try {
			const s = await lstat(dir);
			if (s.isDirectory() && now - s.mtimeMs > STALE_MS) await rm(dir, { recursive: true, force: true });
		} catch {}
	}));
}

export interface AgyRunInput { prompt: string; value: string; effort?: string }
export interface AgyRunResult { text: string; usage: { input: number; output: number; cacheRead: number } }
type AgyProfiles = Pick<AcpProfiles, "launch" | "configDir" | "get" | "delegateRoot">;
export interface AgyDeps {
	spawn?: typeof Bun.spawn; managed?: string[]; platform?: NodeJS.Platform;
	version?: (command: string) => Promise<string | undefined>;
	hookCheck?: (env: Record<string, string>, cwd: string) => Promise<boolean>;
}

/** The process or its conversation is gone without an answer (no tool step seen): the step may go to a new process. */
export class AgyLostError extends AgyDelegateError {}

/** An agy process that is started and checked (agent, strict mode, model). It answers one prompt (`run`) or several (`step`). */
const LIVE = new Set<AgyReady>();
/** Starts in flight, by the controller that aborts them, until they have cleaned up or handed over a ready process. */
const STARTING = new Map<AbortController, Promise<unknown>>();

export class AgyReady {
	private used = false;
	private busy = false;
	/** agy reports turns and usage as totals of the conversation: what was counted before the current step. */
	private seen = { turns: 0, input: 0, output: 0, cacheRead: 0 };
	private conversation: string | undefined;
	private constructor(
		private child: ReturnType<typeof Bun.spawn>,
		private kill: () => void,
		private dir: string,
		private lines: AsyncGenerator<string>,
		private budget: { size: number },
		/** Whether this agy keeps the conversation for another `step`. */
		readonly reusable: boolean,
	) {}

	/** Whether a live process of this server runs in this folder. */
	static uses(dir: string): boolean {
		for (const r of LIVE) if (r.dir === dir) return true;
		return false;
	}

	/** Prepare the throwaway folder, start agy and check its `init`; nothing is sent yet. Cleans up after itself on failure. */
	static start(profiles: AgyProfiles, profileId: string, opts: { value: string; effort?: string }, signal: AbortSignal | undefined, deps: AgyDeps = {}): Promise<AgyReady> {
		const ac = new AbortController();
		const stop = () => ac.abort();
		signal?.addEventListener("abort", stop, { once: true });
		if (signal?.aborted) stop();
		const p = AgyReady.startInner(profiles, profileId, opts, ac.signal, deps);
		const done = p.then(() => {}, () => {}).finally(() => { STARTING.delete(ac); signal?.removeEventListener("abort", stop); });
		STARTING.set(ac, done);
		// the caller's abort error (its reason), not the internal controller's
		return p.catch((e: unknown) => { if (signal?.aborted) signal.throwIfAborted(); throw e; });
	}

	private static async startInner(profiles: AgyProfiles, profileId: string, opts: { value: string; effort?: string }, signal: AbortSignal, deps: AgyDeps): Promise<AgyReady> {
		const launch = profiles.launch(profileId);
		if (launch.profile.agent !== "agy") fail("This CLI cannot enforce the delegate tool boundary");
		if (!agyDelegatePlatform(deps.platform)) fail("Antigravity subagents need a POSIX shell for their tool guard; not available on Windows");
		const version = await (deps.version ?? ((c: string) => agyVersion(c, { PATH: launch.env.PATH ?? "", HOME: launch.env.HOME ?? "", ...AGY_NO_SELF_UPDATE })))(launch.command);
		if (!versionAtLeast(version)) fail(`Antigravity subagents need agy ${AGY_DELEGATE_MIN_VERSION.join(".")} or newer (found ${version?.slice(0, 40) || "unknown"})`);
		for (const f of deps.managed ?? MANAGED_SETTINGS) {
			try { await stat(f); fail("Antigravity has managed settings on this machine, which subagents cannot run under"); } catch (e) { if (e instanceof AgyDelegateError) throw e; }
		}
		signal?.throwIfAborted();
		const root = profiles.delegateRoot;
		await mkdir(root, { recursive: true, mode: 0o700 });
		await chmod(root, 0o700);
		void reapAgyDelegateDirs(root);
		const dir = await mkdtemp(join(root, DIR_PREFIX));
		let ready = false;
		try {
			await chmod(dir, 0o700);
			const home = join(dir, "home"), cwd = join(dir, "work");
			const gemini = join(home, ".gemini");
			await mkdir(join(gemini, "antigravity-cli"), { recursive: true, mode: 0o700 });
			await mkdir(join(cwd, ".agents", "agents"), { recursive: true, mode: 0o700 });
			// a copy: a token refresh inside the run must not rewrite (or replace) the account's own login
			try { await copyFile(join(launch.env.HOME ?? profiles.configDir(launch.profile), ".gemini", AGY_TOKEN_FILE), join(gemini, AGY_TOKEN_FILE)); }
			catch { fail("This Antigravity account is not signed in"); }
			await chmod(join(gemini, AGY_TOKEN_FILE), 0o600);
			await writeFile(join(cwd, ".agents", "agents", `${AGY_DELEGATE_AGENT}.md`), AGENT_FILE, { mode: 0o600 });
			await writeFile(join(cwd, ".agents", "hooks.json"), AGY_DENY_HOOKS, { mode: 0o600 });
			// the server updates its own agy copy: the CLI's updater stays off here too
			const env: Record<string, string> = { HOME: home, USERPROFILE: home, TMPDIR: dir, TMP: dir, TEMP: dir, ...AGY_NO_SELF_UPDATE };
			for (const k of ["PATH", "Path", "SystemRoot", "LANG", "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "AGY_ACP_FORCE_FILE_STORAGE", "SSH_CONNECTION", ...PROXY_ENV])
				if (launch.env[k]) env[k] = launch.env[k]!;
			if (!await (deps.hookCheck ?? hookDenies)(env, cwd)) fail("Antigravity subagents need /bin/sh to run their tool guard; the guard did not answer");
			const args = ["--agent", AGY_DELEGATE_AGENT, "--sandbox", "--settings", JSON.stringify({ toolPermission: "strict" }), "--model", opts.value,
				...(opts.effort ? ["--effort", opts.effort] : []), "--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands", "--print="];
			// an abort during the setup above must not start the CLI: a listener added later never hears an earlier abort
			signal?.throwIfAborted();
			const grouped = process.platform !== "win32";
			const child = (deps.spawn ?? Bun.spawn)([launch.command, ...args], { windowsHide: true, cwd, env, detached: grouped, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
			const kill = () => forceKillProcess(child, grouped);
			const budget = { size: 0 };
			const lines = byteCappedLines(child.stdout as ReadableStream<Uint8Array>, OUTPUT_CAP, kill, budget);
			signal?.addEventListener("abort", kill, { once: true });
			if (signal?.aborted) kill();
			const startTimer = setTimeout(kill, START_MS);
			try {
				// nothing reaches agy before it said which agent, mode and model it runs
				let init: Record<string, unknown> | undefined;
				for (;;) {
					const next = await lines.next();
					signal?.throwIfAborted();
					if (next.done) fail("Antigravity failed to start; check the account's login and the CLI version");
					if (!next.value.trim()) continue;
					let e: { event?: string; init?: Record<string, unknown> };
					try { e = JSON.parse(next.value); } catch { throw new SyntaxError("bad line"); }
					init = e.event === "init" ? e.init : undefined;
					break;
				}
				if (!init || init.agent !== AGY_DELEGATE_AGENT || init.permission_mode !== "strict" || init.model !== opts.value)
					fail("Antigravity did not start in the restricted subagent mode; check the CLI version");
				ready = true;
				const r = new AgyReady(child, kill, dir, lines, budget, versionAtLeast(version, AGY_SESSION_MIN_VERSION));
				LIVE.add(r);
				return r;
			} catch (e) {
				kill();
				await child.exited.catch(() => {});
				throw e;
			} finally {
				clearTimeout(startTimer);
				signal?.removeEventListener("abort", kill);
			}
		} finally {
			if (!ready) await rm(dir, { recursive: true, force: true });
		}
	}

	/** Send the one prompt and read the answer; the process and its folder are gone afterwards, whatever happens. */
	async run(prompt: string, signal: AbortSignal | undefined, onProgress?: () => void): Promise<AgyRunResult> {
		if (this.used) fail("Antigravity subagent process was already used");
		try { return await this.step(prompt, signal, onProgress, true); } finally { await this.close(); }
	}

	/**
	 * Send the next message of this process's conversation and read its answer. The process stays for another step; any
	 * failure or abort closes it. `last` ends its input.
	 */
	async step(prompt: string, signal: AbortSignal | undefined, onProgress?: () => void, last = false): Promise<AgyRunResult> {
		if (this.busy || this.closing) fail("Antigravity subagent process is not available");
		this.used = this.busy = true;
		let done = false, silent = false;
		const kill = this.kill;
		// only a process that went away by itself may be replaced: not one stopped here (shutdown, silence)
		const lost = (message: string) => (this.closing || silent ? new AgyDelegateError(message) : new AgyLostError(message));
		signal?.addEventListener("abort", kill, { once: true });
		try {
			const body = checkInput(prompt);
			signal?.throwIfAborted();
			if (this.child.exitCode !== null) throw lost("Antigravity failed to start; check the account's login and the CLI version");
			this.budget.size = 0; // the output cap is per step
			const stdin = this.child.stdin as import("bun").FileSink;
			try {
				stdin.write(body);
				await (last ? stdin.end() : stdin.flush());
			} catch { signal?.throwIfAborted(); throw lost("Antigravity stopped before it took the message"); }
			// agy streams while it works: a step silent this long is stuck, not thinking
			const stuck = () => { silent = true; kill(); };
			let idle = setTimeout(stuck, STEP_IDLE_MS);
			const alive = () => { clearTimeout(idle); idle = setTimeout(stuck, STEP_IDLE_MS); };
			try {
			let text = "", turns = -1, ok = false, answered = false;
			let usage = { input: 0, output: 0, cacheRead: 0 };
			const count = (n: unknown) => (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0);
			// not `for await`: leaving that loop would end the stream the next step reads from
			for (;;) {
				const next = await this.lines.next();
				if (next.done) break;
				const line = next.value;
				alive();
				onProgress?.();
				if (!line.trim()) continue;
				let e: { event?: string; step_update?: Record<string, unknown>; result?: Record<string, unknown> };
				try { e = JSON.parse(line); } catch { throw new SyntaxError("bad line"); }
				if (e.event === "step_update") {
					const s = e.step_update ?? {};
					if (s.step_type === "tool" || typeof s.tool_name === "string") {
						const name = typeof s.tool_name === "string" ? ` (${s.tool_name.slice(0, 40)})` : "";
						// Only agy's own report that each tool it started was refused before running may be tried again. agy
						// may start several at once; their refusals follow within milliseconds (the deny hook answers before
						// the tool runs). So for at most VERDICT_MS, every following event must be another such tool step
						// starting or a refusal of one; anything else, or a started step left without its refusal, fails.
						const open = new Map<unknown, unknown>();
						const note = (x: Record<string, unknown>) => {
							if (typeof x.step_index !== "number" || typeof x.tool_name !== "string") return false;
							if (x.state === "ACTIVE" && !open.has(x.step_index)) { open.set(x.step_index, x.tool_name); return true; }
							if (x.state === "ERROR" && open.get(x.step_index) === x.tool_name && neverRan(x)) { open.delete(x.step_index); return true; }
							return false;
						};
						let refused = note(s) || (s.state === "ERROR" && neverRan(s));
						const until = performance.now() + VERDICT_MS;
						while (refused && open.size) {
							const left = until - performance.now();
							const next = left > 0 ? await Promise.race([this.lines.next(), Bun.sleep(left).then(() => undefined)]) : undefined;
							let v: { event?: string; step_update?: Record<string, unknown> } | undefined;
							try { v = next && !next.done ? JSON.parse(next.value) : undefined; } catch {}
							refused = v?.event === "step_update" && !!v.step_update && note(v.step_update);
						}
						kill();
						if (refused) throw new AgyNativeToolError(`Antigravity tried to run a tool of its own${name}; refused before it ran`);
						fail(`Antigravity tried to run a tool of its own${name}; the subagent call was stopped`);
					}
					continue;
				}
				if (e.event === "result") {
					const r = e.result ?? {};
					answered = true;
					turns = count(r.num_turns);
					ok = r.status === "SUCCESS" && typeof r.response === "string";
					if (ok) text = r.response as string;
					if (Array.isArray(r.denied_actions) && r.denied_actions.length) fail("Antigravity tried to run a tool of its own; the subagent call was stopped");
					// another conversation than before no longer knows the earlier steps
					if (typeof r.conversation_id === "string") {
						if (ok && this.conversation !== undefined && this.conversation !== r.conversation_id) throw lost("Antigravity lost the conversation");
						this.conversation = r.conversation_id;
					}
					const u = r.usage as Record<string, unknown> | undefined;
					const total = u ? { turns, input: count(u.input_tokens), output: count(u.output_tokens), cacheRead: count(u.cache_read_tokens) } : { ...this.seen, turns };
					const since = (k: keyof typeof total) => Math.max(0, total[k] - this.seen[k]);
					usage = { input: since("input"), output: since("output"), cacheRead: since("cacheRead") };
					turns = total.turns - this.seen.turns;
					this.seen = total;
					break;
				}
			}
			signal?.throwIfAborted();
			// an error agy reported itself (usage limit, filter) would only repeat: never resent
			if (!answered) throw lost("Antigravity did not return an answer");
			if (!ok) fail("Antigravity did not return an answer");
			if (turns !== 1) fail("Antigravity took more than one step; the subagent call was stopped");
			done = true;
			return { text, usage };
			} finally { clearTimeout(idle); }
		} finally {
			signal?.removeEventListener("abort", kill);
			this.busy = false;
			if (!done) await this.close();
		}
	}

	private closing: Promise<void> | undefined;
	/** Stop the process and remove its folder (with the login copy). Every caller waits for the same cleanup. */
	close(): Promise<void> {
		this.closing ??= (async () => {
			try {
				if (this.child.exitCode === null) this.kill();
				await this.child.exited.catch(() => {});
				// a removal that fails is tried once more; what is still left is swept at the next start (reapAgyDelegateDirs)
				await rm(this.dir, { recursive: true, force: true }).catch(() => rm(this.dir, { recursive: true, force: true }).catch(() => {}));
			} finally { LIVE.delete(this); }
		})();
		return this.closing;
	}

	/**
	 * Every agy subagent process of this server, started or still starting: shutdown stops them all and waits for their
	 * folders to go. A start still running is aborted and cleans up after itself.
	 */
	static async closeAll(): Promise<void> {
		while (STARTING.size || LIVE.size) {
			for (const ac of STARTING.keys()) ac.abort();
			await Promise.allSettled([...STARTING.values(), ...[...LIVE].map((r) => r.close())]);
		}
	}
}

/** The prompt as agy's stream-json line, refused past 4 MiB before anything starts. */
function checkInput(prompt: string): Buffer {
	const body = Buffer.from(`${JSON.stringify({ event: "user", message: { content: prompt } })}\n`);
	if (body.length > INPUT_CAP) fail("CLI delegate input exceeds 4 MiB");
	return body;
}

const agyKey = (profileId: string, opts: { value: string; effort?: string }, login = "") => `${profileId}\n${opts.value}\n${opts.effort ?? ""}\n${login}`;

/** The login a process was started with: a sign-in to another account (or a refresh) between steps means a new process. */
async function loginStamp(profiles: AgyProfiles, profileId: string): Promise<string> {
	try {
		const launch = profiles.launch(profileId);
		const s = await stat(join(launch.env.HOME ?? profiles.configDir(launch.profile), ".gemini", AGY_TOKEN_FILE));
		const binding = [launch.command, launch.env.HOME ?? profiles.configDir(launch.profile), ...PROXY_ENV.map((k) => launch.env[k])];
		return `${s.dev}:${s.ino}:${s.mtimeMs}:${s.ctimeMs}:${s.size}:${createHash("sha256").update(JSON.stringify(binding)).digest("hex")}`;
	} catch { return ""; }
}

/**
 * The agy conversation of one subagent run: one process, kept from step to step, so each step sends only what is new and
 * agy reads the rest from its prompt cache. The caller decides whether a step continues it (`resume`) or starts over with
 * the whole transcript (`open`). `close` (the run's end, abort or deadline) waits until every process is gone.
 */
export class AgyConversation {
	private current: { key: string; ready: AgyReady } | undefined;
	private pending = new Set<Promise<unknown>>();
	private opening = false;
	private stop = new AbortController();
	private closing: Promise<void> | undefined;
	/** Processes started for this run (for tests). */
	starts = 0;

	constructor(private profiles: AgyProfiles, private deps: AgyDeps = {}) {}

	/** Whether the running agy takes further messages. */
	get reusable() { return this.current?.ready.reusable ?? false; }

	/** The running process, if it still fits: same account login, model and effort. */
	async resume(profileId: string, opts: { value: string; effort?: string }): Promise<AgyReady | undefined> {
		const stamp = await loginStamp(this.profiles, profileId);
		if (!stamp) return undefined;
		return this.current?.key === agyKey(profileId, opts, stamp) && !this.stop.signal.aborted ? this.current.ready : undefined;
	}

	/** A new process for the whole transcript; the previous one is stopped first. */
	open(profileId: string, opts: { value: string; effort?: string }, signal: AbortSignal | undefined): Promise<AgyReady> {
		if (this.opening) return Promise.reject(new AgyDelegateError("Antigravity subagent process is already starting"));
		this.opening = true;
		const op = this.replace(profileId, opts, signal);
		// `close` waits for all of it, the cleanup of a start that came too late included
		const forget = () => { this.opening = false; this.pending.delete(settled); };
		const settled: Promise<void> = op.then(forget, forget);
		this.pending.add(settled);
		return op;
	}

	private async replace(profileId: string, opts: { value: string; effort?: string }, signal: AbortSignal | undefined): Promise<AgyReady> {
		await this.drop();
		if (this.stop.signal.aborted) fail("Antigravity subagent run has ended");
		const stamp = await loginStamp(this.profiles, profileId);
		if (!stamp) fail("This Antigravity account is not available or not signed in");
		const key = agyKey(profileId, opts, stamp);
		const stop = signal ? AbortSignal.any([signal, this.stop.signal]) : this.stop.signal;
		const ready = await AgyReady.start(this.profiles, profileId, opts, stop, this.deps);
		this.starts++;
		const current = stop.aborted ? undefined : await loginStamp(this.profiles, profileId);
		if (stop.aborted || current !== stamp) {
			await ready.close();
			stop.throwIfAborted();
			fail("Antigravity login or connection changed while starting the subagent");
		}
		this.current = { key, ready };
		return ready;
	}

	/** Stop the process: the next step starts over. */
	async drop(): Promise<void> {
		const old = this.current;
		this.current = undefined;
		if (!old) return;
		const gone = old.ready.close();
		this.pending.add(gone);
		try { await gone; } finally { this.pending.delete(gone); }
	}

	close(): Promise<void> {
		this.closing ??= (async () => {
			this.stop.abort();
			do { await Promise.allSettled([this.drop(), ...this.pending]); } while (this.current || this.pending.size);
		})();
		return this.closing;
	}
}

/** One inference in its own agy process: start, check, prompt once, answer, clean up. */
export async function runAgyInference(profiles: AgyProfiles, profileId: string, input: AgyRunInput, signal: AbortSignal | undefined, deps: AgyDeps = {}, onProgress?: () => void): Promise<AgyRunResult> {
	checkInput(input.prompt);
	const ready = await AgyReady.start(profiles, profileId, { value: input.value, ...(input.effort ? { effort: input.effort } : {}) }, signal, deps);
	return ready.run(input.prompt, signal, onProgress);
}

/**
 * The CLI's stdout as lines, counted in raw bytes before any decoding or line splitting: past `cap` the CLI is killed
 * and the read fails, so an endless line cannot pile up in memory.
 */
export async function* byteCappedLines(stream: ReadableStream<Uint8Array>, cap: number, kill: () => void, budget = { size: 0 }): AsyncGenerator<string> {
	const decoder = new TextDecoder();
	let rest = "";
	for await (const chunk of stream) {
		budget.size += chunk.byteLength;
		if (budget.size > cap) { kill(); fail("CLI delegate output exceeds 1 MiB"); }
		rest += decoder.decode(chunk, { stream: true });
		let i: number;
		while ((i = rest.indexOf("\n")) >= 0) {
			yield rest.slice(0, i).replace(/\r$/, "");
			rest = rest.slice(i + 1);
		}
	}
	rest += decoder.decode();
	if (rest) yield rest;
}

/** The answer text of a run, as the JSON object the delegate protocol asks for (agy has no plain JSON output switch). */
export function agyChoice(text: string): unknown {
	const t = text.trim().replace(/^```(?:json)?\s*\n?/, "").replace(/\n?```$/, "").trim();
	return JSON.parse(t);
}
