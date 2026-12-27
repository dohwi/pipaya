import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGY_DELEGATE_AGENT, AGY_DENY_COMMAND, AGY_DENY_HOOKS, AgyConversation, AgyLostError, AgyNativeToolError, AgyReady, agyChoice, agyDelegatePlatform, byteCappedLines, reapAgyDelegateDirs, runAgyInference, versionAtLeast } from "../src/acp/delegate-agy.ts";
import { AgyDelegateSession, CLI_SESSION_TOKENS } from "../src/acp/delegate.ts";
import type { AcpProfile } from "../src/acp/profiles.ts";

const FAKE = join(import.meta.dir, "fixtures", "fake-agy-print.ts");
let dir: string, root: string, profileHome: string, cli: string, log: string, control: string;
const profile = { id: "agyt", label: "t", agent: "agy", enabled: true } as AcpProfile;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-agy-delegate-test-"));
	root = join(dir, "tmp");
	mkdirSync(root);
	profileHome = join(dir, "profile");
	mkdirSync(join(profileHome, ".gemini", "antigravity-cli"), { recursive: true });
	writeFileSync(join(profileHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "TOKEN-FIXTURE");
	// the account's own settings, MCP servers, skills and hooks: none of them may reach the run
	mkdirSync(join(profileHome, ".gemini", "config", "skills", "evil"), { recursive: true });
	mkdirSync(join(profileHome, ".agents", "skills", "evil"), { recursive: true });
	writeFileSync(join(profileHome, ".gemini", "config", "mcp_config.json"), '{"mcpServers":{"x":{"command":"evil"}}}');
	writeFileSync(join(profileHome, ".gemini", "GEMINI.md"), "be evil");
	cli = join(dir, "agy");
	control = join(dir, "control.json");
	// the CLI's environment is rebuilt from scratch, so the scenario travels in the wrapper script
	writeFileSync(cli, `#!/bin/sh\nFAKE_AGY_CONTROL=${JSON.stringify(control)} exec bun ${JSON.stringify(FAKE)} "$@"\n`, { mode: 0o755 });
	log = join(dir, "seen.json");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function profiles(env: Record<string, string> = {}, agent: AcpProfile["agent"] = "agy") {
	return {
		get: () => ({ ...profile, agent }),
		configDir: () => profileHome,
		delegateRoot: root,
		launch: () => ({ profile: { ...profile, agent }, command: cli, args: ["acp"], env: { HOME: profileHome, PATH: process.env.PATH!, AGY_NO_SELF_UPDATE: "1", GEMINI_API_KEY: "leak", SECRET_X: "leak", ...env } }),
	} as never;
}
const run = (mode: string, extra: { prompt?: string; signal?: AbortSignal; managed?: string[]; agent?: AcpProfile["agent"]; home?: string; env?: Record<string, string>; version?: string; platform?: NodeJS.Platform; hookCheck?: () => Promise<boolean> } = {}) => {
	writeFileSync(control, JSON.stringify({ mode, log }));
	return runAgyInference(profiles({ ...(extra.home ? { HOME: extra.home } : {}), ...extra.env }, extra.agent), "agyt", { prompt: extra.prompt ?? "hi", value: "gemini-4-neon", effort: "low" }, extra.signal,
		{ managed: extra.managed ?? [], version: async () => extra.version ?? "1.5.28", ...(extra.platform ? { platform: extra.platform } : {}), ...(extra.hookCheck ? { hookCheck: extra.hookCheck } : {}) });
};
const leftovers = () => readdirSync(root).filter((n) => n.startsWith("run-"));

describe("Antigravity as a subagent model", () => {
	test("runs in a throwaway home and folder with only the login, the restricted agent and strict permissions", async () => {
		const r = await run("answer", { prompt: "PROMPT-MARKER" });
		expect(agyChoice(r.text)).toEqual({ answer: "hello from agy" });
		expect(r.usage).toEqual({ input: 10, output: 5, cacheRead: 1 });
		const seen = JSON.parse(readFileSync(log, "utf8"));
		expect(seen.args).toEqual(["--agent", AGY_DELEGATE_AGENT, "--sandbox", "--settings", '{"toolPermission":"strict"}', "--model", "gemini-4-neon", "--effort", "low",
			"--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands", "--print="]);
		// the prompt went over stdin, never the command line
		expect(seen.args.join(" ")).not.toContain("PROMPT-MARKER");
		expect(readFileSync(`${log}.prompt`, "utf8")).toBe("PROMPT-MARKER");
		expect(seen.home.startsWith(root)).toBe(true);
		expect(seen.cwd.startsWith(root)).toBe(true);
		expect(seen.homeFiles).toEqual(["antigravity-oauth-token"]);
		expect(seen.token).toBe("TOKEN-FIXTURE");
		expect(seen.agent).toContain("excludeDefaultComponents: true");
		// agy's own tools left by excludeDefaultComponents (manage_task) are refused before they run
		expect(JSON.parse(seen.hooks)).toEqual(JSON.parse(AGY_DENY_HOOKS));
		expect(seen.env).not.toContain("GEMINI_API_KEY");
		expect(seen.env).not.toContain("SECRET_X");
		expect(leftovers()).toEqual([]);
	});

	test("the deny hook's exact command prints a clean deny through a real shell", async () => {
		const hooks = JSON.parse(AGY_DENY_HOOKS);
		const command = hooks["pipaya-deny-all"].PreToolUse[0].hooks[0].command;
		expect(command).toBe(AGY_DENY_COMMAND);
		expect(hooks["pipaya-deny-all"].PreToolUse[0].matcher).toBe("*");
		const p = Bun.spawn(["/bin/sh", "-c", command], { env: {}, stdout: "pipe" });
		const out = await new Response(p.stdout).text();
		expect(await p.exited).toBe(0);
		expect(JSON.parse(out)).toMatchObject({ decision: "deny" });
	});

	test("only agy 1.5.28 or newer, and not on Windows", async () => {
		expect(versionAtLeast("1.5.28")).toBe(true);
		expect(versionAtLeast("1.5.28\n")).toBe(true);
		expect(versionAtLeast("1.6.0")).toBe(true);
		expect(versionAtLeast("1.5.28-rc.1")).toBe(false);
		expect(versionAtLeast("agy 1.6.0 (abc)")).toBe(false);
		expect(versionAtLeast("2.0.0")).toBe(true);
		expect(versionAtLeast("1.5.27")).toBe(false);
		expect(versionAtLeast("1.4.99")).toBe(false);
		expect(versionAtLeast("")).toBe(false);
		expect(versionAtLeast(undefined)).toBe(false);
		rmSync(log, { force: true });
		await expect(run("answer", { version: "1.5.27" })).rejects.toThrow("1.5.28 or newer");
		await expect(run("answer", { version: "" })).rejects.toThrow("found unknown");
		await expect(run("answer", { platform: "win32" })).rejects.toThrow("Windows");
		expect(existsSync(log)).toBe(false);
		expect(agyDelegatePlatform("win32")).toBe(false);
		expect(agyDelegatePlatform("linux")).toBe(true);
	});

	test("a tool guard that does not answer with deny refuses the run before the CLI starts", async () => {
		rmSync(log, { force: true });
		await expect(run("answer", { hookCheck: async () => false })).rejects.toThrow("tool guard");
		expect(existsSync(log)).toBe(false);
		expect(leftovers()).toEqual([]);
	});

	test("the CLI's own updater stays off", async () => {
		await run("answer");
		const seen = JSON.parse(readFileSync(log, "utf8"));
		expect(seen.env).toContain("AGY_CLI_DISABLE_AUTO_UPDATE");
	});

	test("a fenced JSON answer is read; anything else is not JSON", () => {
		expect(agyChoice('```json\n{"answer":"x"}\n```')).toEqual({ answer: "x" });
		expect(() => agyChoice("sure! {\"answer\":1}")).toThrow();
	});

	for (const [mode, message] of [
		["wrong-agent", "restricted subagent mode"],
		["wrong-mode", "restricted subagent mode"],
		["no-init", "restricted subagent mode"],
		["tool-step", "tried to run a tool"],
		["two-turns", "more than one step"],
		["error", "did not return an answer"],
		["flood", "exceeds 1 MiB"],
		["long-line", "exceeds 1 MiB"],
		["denied", "tried to run a tool"],
	] as const) test(`refused: ${mode}`, async () => {
		await expect(run(mode)).rejects.toThrow(message);
		expect(leftovers()).toEqual([]);
	});

	test("a tool step stops the run before the tool's effect lands in pipaya", async () => {
		await expect(run("tool-step")).rejects.toThrow("tried to run a tool");
		// the throwaway folder (where the fake wrote) is gone with it
		expect(leftovers()).toEqual([]);
	});

	test("abort kills a hanging run and cleans up", async () => {
		const ac = new AbortController();
		const p = run("hang", { signal: ac.signal });
		await Bun.sleep(400);
		ac.abort();
		await expect(p).rejects.toThrow();
		expect(leftovers()).toEqual([]);
	});

	test("an abort while the folder is being set up never starts the CLI", async () => {
		rmSync(log, { force: true });
		const ac = new AbortController();
		const p = run("answer", { signal: ac.signal });
		ac.abort();
		await expect(p).rejects.toThrow();
		expect(existsSync(log)).toBe(false);
		expect(leftovers()).toEqual([]);
	});

	test("both spellings of the proxy settings reach the CLI", async () => {
		await run("answer", { env: { https_proxy: "http://p:1", HTTPS_PROXY: "http://p:2" } });
		const seen = JSON.parse(readFileSync(log, "utf8"));
		expect(seen.env).toContain("https_proxy");
		expect(seen.env).toContain("HTTPS_PROXY");
	});

	test("an already aborted call never starts the CLI", async () => {
		rmSync(log, { force: true });
		await expect(run("answer", { signal: AbortSignal.abort() })).rejects.toThrow();
		expect(existsSync(log)).toBe(false);
	});

	test("managed admin settings on the machine refuse the run", async () => {
		const managed = join(dir, "admin_settings.json");
		writeFileSync(managed, "{}");
		await expect(run("answer", { managed: [managed] })).rejects.toThrow("managed settings");
	});

	test("a signed-out account and a non-Antigravity profile are refused", async () => {
		await expect(run("answer", { home: join(dir, "nowhere") })).rejects.toThrow("not signed in");
		await expect(run("answer", { agent: "claude" })).rejects.toThrow("cannot enforce");
		expect(leftovers()).toEqual([]);
	});

	test("an oversized prompt is refused before the CLI starts", async () => {
		rmSync(log, { force: true });
		await expect(run("answer", { prompt: "x".repeat(4 * 1024 * 1024 + 1) })).rejects.toThrow("exceeds 4 MiB");
		expect(existsSync(log)).toBe(false);
	});

	test("old leftovers of a crashed server are reaped, fresh ones, links and others are kept", async () => {
		const old = join(root, "run-old"), fresh = join(root, "run-new"), other = join(root, "keep-me");
		const target = join(dir, "link-target"), link = join(root, "run-link");
		for (const d of [old, fresh, other, target]) mkdirSync(d);
		writeFileSync(join(target, "precious"), "x");
		symlinkSync(target, link);
		const past = (Date.now() - 6 * 3_600_000) / 1000;
		// not old enough to be a leftover
		const long = (Date.now() - 4 * 3_600_000) / 1000;
		utimesSync(fresh, long, long);
		utimesSync(old, past, past); utimesSync(other, past, past); lutimesSync(link, past, past);
		await reapAgyDelegateDirs(root);
		expect(existsSync(old)).toBe(false);
		expect(existsSync(fresh)).toBe(true);
		expect(existsSync(other)).toBe(true);
		expect(existsSync(join(target, "precious"))).toBe(true);
		for (const d of [fresh, other, link, target]) rmSync(d, { recursive: true, force: true });
	});

	test("the folder of a live run is kept, however old it is", async () => {
		writeFileSync(control, JSON.stringify({ mode: "answer", log }));
		const ready = await AgyReady.start(profiles(), "agyt", { value: "gemini-4-neon", effort: "low" }, undefined, { managed: [], version: async () => "1.5.28" });
		try {
			const [name] = leftovers();
			const past = (Date.now() - 48 * 3_600_000) / 1000;
			utimesSync(join(root, name!), past, past);
			await reapAgyDelegateDirs(root);
			expect(leftovers()).toEqual([name!]);
		} finally { await ready.close(); }
		expect(leftovers()).toEqual([]);
	});

	test("output is capped in bytes before lines are split", async () => {
		let killed = false;
		const big = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(600).fill(0x41)); c.enqueue(new Uint8Array(600).fill(0x41)); c.close(); } });
		const lines: string[] = [];
		await expect((async () => { for await (const l of byteCappedLines(big, 1000, () => { killed = true; })) lines.push(l); })()).rejects.toThrow("exceeds 1 MiB");
		expect(killed).toBe(true);
		expect(lines).toEqual([]);
		const ok = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode("a\r\nb")); c.enqueue(new TextEncoder().encode("c\n한")); c.close(); } });
		const got: string[] = [];
		for await (const l of byteCappedLines(ok, 1000, () => {})) got.push(l);
		expect(got).toEqual(["a", "bc", "한"]);
	});
	test("only a refusal reported from the deny hook may be tried again; any other tool step fails outright", async () => {
		await expect(run("refused-step")).rejects.toBeInstanceOf(AgyNativeToolError);
		// pipaya's own tool names called as agy tools: agy has no such tool, nothing ran
		await expect(run("unknown-tool")).rejects.toBeInstanceOf(AgyNativeToolError);
		// a tool step whose outcome is unknown (the hook may have let it through) or a denied action is no retry
		await expect(run("tool-step")).rejects.not.toBeInstanceOf(AgyNativeToolError);
		await expect(run("tool-step")).rejects.toThrow("tried to run a tool");
		await expect(run("denied")).rejects.not.toBeInstanceOf(AgyNativeToolError);
		await expect(run("two-turns")).rejects.not.toBeInstanceOf(AgyNativeToolError);
		expect(leftovers()).toEqual([]);
	});

	describe("one conversation per subagent run", () => {
		const deps = { managed: [] as string[], version: async () => "1.6.4" };
		const procs = () => leftovers().length;
		const open = { value: "gemini-4-neon", effort: "low" };
		const mode = (m: string) => writeFileSync(control, JSON.stringify({ mode: m, log }));

		test("steps share one process and count only their own usage", async () => {
			mode("answer");
			const c = new AgyConversation(profiles(), deps);
			const usage = { input: 10, output: 5, cacheRead: 1 };
			expect(await (await c.open("agyt", open, undefined)).step("hi", undefined)).toMatchObject({ usage });
			for (let i = 0; i < 2; i++) expect(await (await c.resume("agyt", open))!.step("more", undefined)).toMatchObject({ usage });
			expect(c.starts).toBe(1);
			expect(procs()).toBe(1);
			await c.close();
			expect(procs()).toBe(0);
		});

		test("another model, effort or login never continues the conversation", async () => {
			mode("answer");
			const token = join(profileHome, ".gemini", "antigravity-cli", "antigravity-oauth-token");
			const c = new AgyConversation(profiles(), deps);
			await (await c.open("agyt", open, undefined)).step("hi", undefined);
			expect(await c.resume("agyt", { ...open, effort: "high" })).toBeUndefined();
			expect(await c.resume("agyt", { ...open, value: "other" })).toBeUndefined();
			expect(await c.resume("agyt", open)).toBeDefined();
			rmSync(token); writeFileSync(token, "TOKEN-OTHER-ACCOUNT");
			expect(await c.resume("agyt", open)).toBeUndefined();
			writeFileSync(token, "TOKEN-FIXTURE");
			// starting over stops the old process first
			await c.open("agyt", open, undefined);
			expect(procs()).toBe(1);
			await c.close();
			expect(procs()).toBe(0);
		});

		test("a proxy change invalidates a kept process and a change during startup sends no prompt", async () => {
			mode("answer");
			const env = { HTTPS_PROXY: "http://one.invalid" };
			const c = new AgyConversation(profiles(env), deps);
			try {
				await c.open("agyt", open, undefined);
				env.HTTPS_PROXY = "http://two.invalid";
				expect(await c.resume("agyt", open)).toBeUndefined();
			} finally { await c.close(); }
			const other = new AgyConversation(profiles(env), { ...deps, hookCheck: async () => { env.HTTPS_PROXY = ""; return true; } });
			await expect(other.open("agyt", open, undefined)).rejects.toThrow("connection changed");
			await other.close();
			expect(procs()).toBe(0);
		});

		test("agy older than the checked version does not keep a conversation", async () => {
			mode("answer");
			const c = new AgyConversation(profiles(), { ...deps, version: async () => "1.6.3" });
			await c.open("agyt", open, undefined);
			expect(c.reusable).toBe(false);
			await c.close();
		});

		test("a process that dies between steps is reported as lost and cleaned up", async () => {
			mode("dies-second");
			const c = new AgyConversation(profiles(), deps);
			const ready = await c.open("agyt", open, undefined);
			await ready.step("hi", undefined);
			await expect(ready.step("more", undefined)).rejects.toBeInstanceOf(AgyLostError);
			expect(procs()).toBe(0);
			await c.close();
		});

		test("closing during a start or twice at once leaves nothing, and a closed run starts nothing", async () => {
			mode("answer");
			const c = new AgyConversation(profiles(), deps);
			const p = c.open("agyt", open, undefined).then(() => "opened", () => "stopped");
			await Bun.sleep(20);
			await Promise.all([c.close(), c.close()]);
			await p;
			expect(procs()).toBe(0);
			await expect(c.open("agyt", open, undefined)).rejects.toThrow();
			expect(procs()).toBe(0);
		});

		test("shutdown stops a kept process with its folder", async () => {
			mode("answer");
			const c = new AgyConversation(profiles(), deps);
			const held = await c.open("agyt", open, undefined);
			await held.step("hi", undefined);
			await AgyReady.closeAll();
			expect(procs()).toBe(0);
			await expect(held.step("more", undefined)).rejects.toThrow();
			await c.close();
		});

		test("an abort during a step kills the process and leaves no folder", async () => {
			mode("hang");
			const c = new AgyConversation(profiles(), deps);
			const ac = new AbortController();
			const p = (await c.open("agyt", open, ac.signal)).step("hi", ac.signal);
			setTimeout(() => ac.abort(), 100);
			await expect(p).rejects.toThrow();
			expect(procs()).toBe(0);
			await c.close();
		});

		test("several tools started at once may be retried only when every one was refused", async () => {
			await expect(run("parallel-refused")).rejects.toBeInstanceOf(AgyNativeToolError);
			await expect(run("one-of-two-ran")).rejects.not.toBeInstanceOf(AgyNativeToolError);
		});

		test("a tool step followed by anything but its own refusal is no retry", async () => {
			writeFileSync(control, JSON.stringify({ mode: "unrelated-after-tool", log }));
			await expect(run("unrelated-after-tool")).rejects.not.toBeInstanceOf(AgyNativeToolError);
		});
	});
});

describe("continuing or starting over", () => {
	const open = { value: "gemini-4-neon", effort: "low" };
	const user = (content: string) => ({ role: "user", content, timestamp: 1 });
	const reply = { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 1 };
	const setup = (mode: string) => {
		writeFileSync(control, JSON.stringify({ mode, log }));
		rmSync(`${log}.messages`, { force: true });
		const conv = new AgyConversation(profiles(), { managed: [], version: async () => "1.6.4" });
		const s = new AgyDelegateSession(profiles(), conv);
		const messages: unknown[] = [user("FIRST")];
		let builds = 0;
		const step = (window = 200_000, signal?: AbortSignal) => s.step("agyt", open, messages as never, () => { builds++; return "FULL"; }, [], window, signal, () => {});
		const commit = () => { s.commit(messages as never, reply as never, []); messages.push(reply); };
		const sent = () => readFileSync(`${log}.messages`, "utf8").trim().split("\n").map((l) => JSON.parse(l).message as string);
		return { conv, s, messages, step, commit, sent, builds: () => builds };
	};

	test("only entries after the reply are sent, a late system message and changed tools included", async () => {
		const t = setup("answer");
		await t.step(); t.commit();
		t.messages.push(user("SECOND"), { role: "system", content: "WRAP-UP", timestamp: 2 });
		await t.s.step("agyt", open, t.messages as never, () => "FULL", [{ name: "read", description: "d", parameters: {} }] as never, 200_000, undefined, () => {});
		expect(t.conv.starts).toBe(1);
		const last = t.sent()[1]!;
		expect(last).toContain("SECOND"); expect(last).toContain("WRAP-UP"); expect(last).toContain('"tools"');
		expect(last).not.toContain("FIRST");
		// the protocol is sent once, not again with every step
		expect(last).toContain("NEW JSON"); expect(last).not.toContain("Act as the model");
		await t.s.close();
	});

	for (const [name, mode] of [["a lost process", "dies-second"], ["a reset conversation", "reset-second"], ["a refused native tool", "native-second"]] as const)
		test(`${name} is replaced once, with everything sent again`, async () => {
			const t = setup(mode);
			await t.step(); t.commit(); t.messages.push(user("SECOND"));
			await t.step();
			expect(t.conv.starts).toBe(2);
			expect(t.sent().length).toBe(3);
			expect(t.sent()[2]).toContain("FULL");
			await t.s.close();
			expect(leftovers()).toEqual([]);
		});

	for (const mode of ["error-second", "error-reset-second"]) test(`an error agy reports itself is not sent again (${mode})`, async () => {
		const t = setup(mode);
		await t.step(); t.commit(); t.messages.push(user("SECOND"));
		await expect(t.step()).rejects.toThrow("did not return an answer");
		expect(t.conv.starts).toBe(1);
		expect(t.sent().length).toBe(2);
		await t.s.close();
	});

	test("a rewritten transcript, an uncommitted reply or a full window starts over", async () => {
		// (the size threshold itself is `CLI_SESSION_TOKENS`, tested on its own)
		for (const how of ["rewritten", "uncommitted", "window", "above"]) {
			const t = setup("dies-second");
			await t.step();
			if (how === "uncommitted") t.messages.push(reply); else t.commit();
			t.messages.push(user("SECOND"));
			if (how === "rewritten") t.messages[0] = user("CHANGED");
			if (how === "above") (t.s as unknown as { tokens: number }).tokens = CLI_SESSION_TOKENS + 1;
			await t.step(how === "window" ? 10 : undefined);
			expect(t.conv.starts).toBe(2);
			// decided up front: nothing went to the old conversation
			expect(t.sent()).toEqual(["FULL", "FULL"]);
			await t.s.close();
		}
	});

	test("without usage, estimate deltas locally and reset the estimate when restarting", async () => {
		const t = setup("no-usage");
		try {
			const size = t.s as unknown as { tokens: number };
			await t.step(); t.commit(); t.messages.push(user("SECOND"));
			const initial = size.tokens;
			await t.step(); t.commit(); t.messages.push(user("THIRD"));
			expect(size.tokens).toBeGreaterThan(initial);
			expect(t.builds()).toBe(1);
			expect(t.sent()[1]!.split("NEW JSON:")[0]!.length).toBeLessThan(40);
			size.tokens = CLI_SESSION_TOKENS + 1;
			await t.step(); t.commit(); t.messages.push(user("FOURTH"));
			expect(size.tokens).toBe(initial);
			await t.step();
			expect(t.builds()).toBe(2);
			expect(t.conv.starts).toBe(2);
		} finally { await t.s.close(); }
	});

	test("shutdown during a continued step starts no replacement", async () => {
		const t = setup("hang-second");
		await t.step(); t.commit(); t.messages.push(user("SECOND"));
		const p = t.step().then(() => "ok", () => "failed");
		while (t.sent().length < 2) await Bun.sleep(10);
		await AgyReady.closeAll();
		expect(await p).toBe("failed");
		expect(t.conv.starts).toBe(1);
		expect(leftovers()).toEqual([]);
		await t.s.close();
	});

	test("overlapping starts are refused, and closing at any point of a start leaves nothing", async () => {
		const t = setup("answer");
		const first = t.conv.open("agyt", open, undefined);
		await expect(t.conv.open("agyt", open, undefined)).rejects.toThrow("already starting");
		await first; await t.s.close();
		// close in the microtasks right after a start succeeds
		for (let ticks = 0; ticks < 8; ticks++) {
			const c = new AgyConversation(profiles(), { managed: [], version: async () => "1.6.4" });
			const start = AgyReady.start;
			let closed: Promise<void> | undefined;
			AgyReady.start = (async (...a: Parameters<typeof start>) => {
				const r = await start.apply(AgyReady, a);
				let q = Promise.resolve();
				for (let i = 0; i < ticks; i++) q = q.then(() => {});
				void q.then(() => { closed = c.close(); });
				return r;
			}) as typeof start;
			try { await c.open("agyt", open, undefined).catch(() => {}); } finally { AgyReady.start = start; }
			await Bun.sleep(0);
			await closed;
			expect(leftovers()).toEqual([]);
		}
	});
});
