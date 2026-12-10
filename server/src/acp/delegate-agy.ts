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
You are the model behind a pipaya subagent. You have no tools of your own and never act on anything yourself.
`;
/**
 * The hook's command, a constant: agy runs it through a POSIX shell and treats anything but a clean `deny` (a quoting
 * slip, a missing program) as "allow". So it holds no single quote and needs no program beyond the shell's own printf.
 */
export const AGY_DENY_COMMAND = `printf '%s' '{"decision":"deny","reason":"pipaya subagent: no native tools"}'`;
/** A workspace hook that refuses every tool of agy's own before it runs (`*` matches every tool name). */
export const AGY_DENY_HOOKS = JSON.stringify({
	"pipaya-deny-all": { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: AGY_DENY_COMMAND, timeout: 5 }] }] },
});
/** The first agy that offers `excludeDefaultComponents` and honours a workspace hook's `deny` (both checked on it). */
export const AGY_DELEGATE_MIN_VERSION = [1, 5, 28] as const;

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
/** A run older than this is a crash's leftover: no subagent call lives that long (the delegate cap is minutes). */
const STALE_MS = 3_600_000;
/** Proxy settings the CLI needs to reach its service, in both spellings. */
const PROXY_ENV = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "no_proxy", "all_proxy"];

export class AgyDelegateError extends Error {}
const fail = (m: string): never => { throw new AgyDelegateError(m); };

/**
 * The leftovers of runs a crashed server never cleaned up: our own folders under our own root, older than an hour.
 * Links are never followed, and nothing else in the root is touched.
 */
export async function reapAgyDelegateDirs(root: string, now = Date.now()): Promise<void> {
	let names: string[] = [];
	try { names = await readdir(root); } catch { return; }
	await Promise.all(names.filter((n) => n.startsWith(DIR_PREFIX)).map(async (n) => {
		const dir = join(root, n);
		try {
			const s = await lstat(dir);
			if (s.isDirectory() && now - s.mtimeMs > STALE_MS) await rm(dir, { recursive: true, force: true });
		} catch {}
	}));
}

export interface AgyRunInput { prompt: string; value: string; effort?: string }
export interface AgyRunResult { text: string; usage: { input: number; output: number; cacheRead: number } }

/**
 * One inference: start agy, check its `init`, send the prompt, return the final answer text. Spawning is injectable for
 * tests. `signal` aborts at any point and kills agy's whole process group.
 */
export async function runAgyInference(
	profiles: Pick<AcpProfiles, "launch" | "configDir" | "get" | "delegateRoot">,
	profileId: string,
	input: AgyRunInput,
	signal: AbortSignal | undefined,
	deps: {
		spawn?: typeof Bun.spawn; managed?: string[]; platform?: NodeJS.Platform;
		version?: (command: string) => Promise<string | undefined>;
		hookCheck?: (env: Record<string, string>, cwd: string) => Promise<boolean>;
	} = {},
): Promise<AgyRunResult> {
	const launch = profiles.launch(profileId);
	if (launch.profile.agent !== "agy") fail("This CLI cannot enforce the delegate tool boundary");
	if (!agyDelegatePlatform(deps.platform)) fail("Antigravity subagents need a POSIX shell for their tool guard; not available on Windows");
	const version = await (deps.version ?? ((c: string) => agyVersion(c, { PATH: launch.env.PATH ?? "", HOME: launch.env.HOME ?? "", ...AGY_NO_SELF_UPDATE })))(launch.command);
	if (!versionAtLeast(version)) fail(`Antigravity subagents need agy ${AGY_DELEGATE_MIN_VERSION.join(".")} or newer (found ${version?.slice(0, 40) || "unknown"})`);
	for (const f of deps.managed ?? MANAGED_SETTINGS) {
		try { await stat(f); fail("Antigravity has managed settings on this machine, which subagents cannot run under"); } catch (e) { if (e instanceof AgyDelegateError) throw e; }
	}
	const body = Buffer.from(`${JSON.stringify({ event: "user", message: { content: input.prompt } })}\n`);
	if (body.length > INPUT_CAP) fail("CLI delegate input exceeds 4 MiB");
	signal?.throwIfAborted();
	const root = profiles.delegateRoot;
	await mkdir(root, { recursive: true, mode: 0o700 });
	await chmod(root, 0o700);
	void reapAgyDelegateDirs(root);
	const dir = await mkdtemp(join(root, DIR_PREFIX));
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
		const args = ["--agent", AGY_DELEGATE_AGENT, "--sandbox", "--settings", JSON.stringify({ toolPermission: "strict" }), "--model", input.value,
			...(input.effort ? ["--effort", input.effort] : []), "--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands", "--print="];
		// an abort during the setup above must not start the CLI: a listener added later never hears an earlier abort
		signal?.throwIfAborted();
		const grouped = process.platform !== "win32";
		const child = (deps.spawn ?? Bun.spawn)([launch.command, ...args], { windowsHide: true, cwd, env, detached: grouped, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
		const kill = () => forceKillProcess(child, grouped);
		signal?.addEventListener("abort", kill, { once: true });
		if (signal?.aborted) kill();
		let startTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(kill, START_MS);
		try {
			let sent = false, text = "", turns = -1, ok = false;
			let usage = { input: 0, output: 0, cacheRead: 0 };
			const count = (n: unknown) => (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0);
			for await (const line of byteCappedLines(child.stdout as ReadableStream<Uint8Array>, OUTPUT_CAP, kill)) {
				if (!line.trim()) continue;
				let e: { event?: string; init?: Record<string, unknown>; step_update?: Record<string, unknown>; result?: Record<string, unknown> };
				try { e = JSON.parse(line); } catch { kill(); throw new SyntaxError("bad line"); }
				if (!sent) {
					// nothing reaches agy before it said which agent, mode and model it runs
					const init = e.event === "init" ? e.init : undefined;
					if (!init || init.agent !== AGY_DELEGATE_AGENT || init.permission_mode !== "strict" || init.model !== input.value) {
						kill(); fail("Antigravity did not start in the restricted subagent mode; check the CLI version");
					}
					clearTimeout(startTimer); startTimer = undefined;
					signal?.throwIfAborted();
					child.stdin.write(body);
					await child.stdin.end();
					sent = true;
					continue;
				}
				if (e.event === "step_update") {
					const s = e.step_update ?? {};
					if (s.step_type === "tool" || typeof s.tool_name === "string") { kill(); fail("Antigravity tried to run a tool of its own; the subagent call was stopped"); }
					continue;
				}
				if (e.event === "result") {
					const r = e.result ?? {};
					turns = count(r.num_turns);
					ok = r.status === "SUCCESS" && typeof r.response === "string";
					if (ok) text = r.response as string;
					if (Array.isArray(r.denied_actions) && r.denied_actions.length) { kill(); fail("Antigravity tried to run a tool of its own; the subagent call was stopped"); }
					const u = (r.usage ?? {}) as Record<string, unknown>;
					usage = { input: count(u.input_tokens), output: count(u.output_tokens), cacheRead: count(u.cache_read_tokens) };
					break;
				}
			}
			signal?.throwIfAborted();
			if (!sent) fail("Antigravity failed to start; check the account's login and the CLI version");
			if (!ok) fail("Antigravity did not return an answer");
			if (turns !== 1) fail("Antigravity took more than one step; the subagent call was stopped");
			return { text, usage };
		} finally {
			if (startTimer) clearTimeout(startTimer);
			signal?.removeEventListener("abort", kill);
			if (child.exitCode === null) kill();
			await child.exited;
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/**
 * The CLI's stdout as lines, counted in raw bytes before any decoding or line splitting: past `cap` the CLI is killed
 * and the read fails, so an endless line cannot pile up in memory.
 */
export async function* byteCappedLines(stream: ReadableStream<Uint8Array>, cap: number, kill: () => void): AsyncGenerator<string> {
	const decoder = new TextDecoder();
	let size = 0, rest = "";
	for await (const chunk of stream) {
		size += chunk.byteLength;
		if (size > cap) { kill(); fail("CLI delegate output exceeds 1 MiB"); }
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
