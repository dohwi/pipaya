import { chmod, copyFile, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { forceKillProcess } from "../bg-bash.ts";
import { AGY_TOKEN_FILE } from "./account.ts";
import type { AcpProfiles } from "./profiles.ts";

/**
 * Antigravity as a subagent model, for inference only (see delegate.ts for the shared contract): pipaya's own loop
 * runs every tool the model proposes, under the role's allowlist, hooks and command guard. Each call starts agy in a
 * throwaway HOME that holds nothing but a copy of the account's login (no settings, MCP servers, skills, hooks,
 * plugins or GEMINI.md of the account), in an empty working folder whose only content is a custom agent that drops
 * agy's built-in tools (`excludeDefaultComponents`), with the strict permission mode and agy's terminal sandbox.
 * The run is checked before the prompt is sent: it must report exactly that agent, the strict mode and the model.
 * Any tool step of agy's own, a second turn or a missing result ends it as a failure.
 */
export const AGY_DELEGATE_AGENT = "pipaya-infer";
const AGENT_FILE = `---
name: ${AGY_DELEGATE_AGENT}
description: Model for a pipaya subagent. No tools.
excludeDefaultComponents: true
---
You are the model behind a pipaya subagent. You have no tools of your own and never act on anything yourself.
`;
/** Managed (admin) settings apply to every run on the machine and could add hooks or tools: such a machine is refused. */
const MANAGED_SETTINGS = ["/etc/antigravity/admin_settings.json", "/Library/Application Support/Antigravity/admin_settings.json"];
const DIR_PREFIX = "pipaya-agy-delegate-";
const INPUT_CAP = 4 * 1024 * 1024;
const OUTPUT_CAP = 1024 * 1024;
const START_MS = 30_000;

export class AgyDelegateError extends Error {}
const fail = (m: string): never => { throw new AgyDelegateError(m); };

/** The leftovers of a run the server never cleaned up (a crash): folders of ours older than an hour. */
export async function reapAgyDelegateDirs(root = tmpdir(), now = Date.now()): Promise<void> {
	let names: string[] = [];
	try { names = await readdir(root); } catch { return; }
	await Promise.all(names.filter((n) => n.startsWith(DIR_PREFIX)).map(async (n) => {
		const dir = join(root, n);
		try { if (now - (await stat(dir)).mtimeMs > 3_600_000) await rm(dir, { recursive: true, force: true }); } catch {}
	}));
}

export interface AgyRunInput { prompt: string; value: string; effort?: string }
export interface AgyRunResult { text: string; usage: { input: number; output: number; cacheRead: number } }

/**
 * One inference: start agy, check its `init`, send the prompt, return the final answer text. Spawning is injectable for
 * tests. `signal` aborts at any point and kills agy's whole process group.
 */
export async function runAgyInference(
	profiles: Pick<AcpProfiles, "launch" | "configDir" | "get">,
	profileId: string,
	input: AgyRunInput,
	signal: AbortSignal | undefined,
	deps: { spawn?: typeof Bun.spawn; managed?: string[]; root?: string } = {},
): Promise<AgyRunResult> {
	const launch = profiles.launch(profileId);
	if (launch.profile.agent !== "agy") fail("This CLI cannot enforce the delegate tool boundary");
	for (const f of deps.managed ?? MANAGED_SETTINGS) {
		try { await stat(f); fail("Antigravity has managed settings on this machine, which subagents cannot run under"); } catch (e) { if (e instanceof AgyDelegateError) throw e; }
	}
	const body = Buffer.from(`${JSON.stringify({ event: "user", message: { content: input.prompt } })}\n`);
	if (body.length > INPUT_CAP) fail("CLI delegate input exceeds 4 MiB");
	signal?.throwIfAborted();
	const root = deps.root ?? tmpdir();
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
		const env: Record<string, string> = { HOME: home, USERPROFILE: home, TMPDIR: dir, TMP: dir, TEMP: dir };
		for (const k of ["PATH", "Path", "SystemRoot", "LANG", "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "AGY_ACP_FORCE_FILE_STORAGE", "AGY_NO_SELF_UPDATE", "SSH_CONNECTION", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "ALL_PROXY"])
			if (launch.env[k]) env[k] = launch.env[k]!;
		const args = ["--agent", AGY_DELEGATE_AGENT, "--sandbox", "--settings", JSON.stringify({ toolPermission: "strict" }), "--model", input.value,
			...(input.effort ? ["--effort", input.effort] : []), "--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands", "--print="];
		const grouped = process.platform !== "win32";
		const child = (deps.spawn ?? Bun.spawn)([launch.command, ...args], { windowsHide: true, cwd, env, detached: grouped, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
		const kill = () => forceKillProcess(child, grouped);
		signal?.addEventListener("abort", kill, { once: true });
		let startTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(kill, START_MS);
		try {
			let size = 0, sent = false, text = "", turns = -1, ok = false;
			let usage = { input: 0, output: 0, cacheRead: 0 };
			const count = (n: unknown) => (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0);
			const lines = createInterface({ input: Readable.fromWeb(child.stdout as import("node:stream/web").ReadableStream<Uint8Array>), crlfDelay: Infinity });
			for await (const line of lines) {
				size += line.length + 1;
				if (size > OUTPUT_CAP) { kill(); fail("CLI delegate output exceeds 1 MiB"); }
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

/** The answer text of a run, as the JSON object the delegate protocol asks for (agy has no plain JSON output switch). */
export function agyChoice(text: string): unknown {
	const t = text.trim().replace(/^```(?:json)?\s*\n?/, "").replace(/\n?```$/, "").trim();
	return JSON.parse(t);
}

