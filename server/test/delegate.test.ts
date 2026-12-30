import { cliContextTokens } from "../src/acp/delegate.ts";
import { Database } from "bun:sqlite";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/app.ts";
import { openDb } from "../src/db.ts";
import { DEFAULT_DELEGATE_POLICY } from "../src/configuration.ts";
import { buildTools, DELEGATE_BATCH, modelList } from "../src/tools.ts";
import { readFileSync } from "node:fs";
import { chooseModel, DelegateLimits, StallWatch, freeRole, subagentUsage, listSubagents, loadSubagents, MAX_SUBAGENT_MINUTES, MAX_SUBAGENT_TURNS, removeSubagent, runDelegateWithinDeadline, saveSubagent } from "../src/subagents.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream } from "./support/openai-upstream.ts";

const def = (dir: string, name: string, front: string, body = "Be brief.") => {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${name}.md`), `---\n${front}\n---\n${body}\n`);
};

describe("loadSubagents", () => {
	test("reads global and project definitions, the project one wins, and respects the frontmatter", () => {
		const root = mkdtempSync(join(tmpdir(), "pipaya-sub-"));
		try {
			const home = join(root, "home"), cwd = join(root, "proj");
			def(join(home, ".agents", "subagents"), "explore", "description: finds things\nmodel: p/m\nthinking: medium\ntools: [read, grep, delegate, peer_send, ask_user, server_settings]\nmaxTurns: 7");
			def(join(home, ".agents", "subagents"), "runner", "description: runs");
			def(join(cwd, ".agents", "subagents"), "explore", "description: project explore\nmaxTurns: 999");
			const defs = loadSubagents(cwd, home);
			expect([...defs.keys()].sort()).toEqual(["explore", "runner"]);
			const e = defs.get("explore")!;
			expect(e).toMatchObject({ scope: "project", description: "project explore", prompt: "Be brief.", maxTurns: MAX_SUBAGENT_TURNS });
			expect(e.model).toBeUndefined();
			const g = loadSubagents(join(root, "none"), home).get("explore")!;
			expect(g).toMatchObject({ scope: "global", model: "p/m", thinking: "medium", maxTurns: 7, tools: ["read", "grep"] }); // delegate, peer_* and ask_user are never handed down
			expect(defs.get("runner")!.tools).toEqual(["read", "grep", "glob", "ls"]);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});

	test("missing directories give an empty set", () => {
		expect(loadSubagents("/nonexistent-x", "/nonexistent-y").size).toBe(0);
	});
});

describe("subagent editing", () => {
	const input = { description: "finds: things # now", model: "p/m", thinking: "medium" as const, tools: ["read", "delegate", "grep"], maxTurns: 999, prompt: "Be brief." };
	test.skipIf(process.platform === "win32")("legacy role links within a scope stay readable but are not edited or removed", () => {
		const root = mkdtempSync(join(tmpdir(), "pipaya-role-links-"));
		try {
			const home = join(root, "home"), cwd = join(root, "work"), dir = join(home, ".agents/subagents");
			const source = join(dir, "shared/role.md"), link = join(dir, "review.md");
			mkdirSync(join(dir, "shared"), { recursive: true });
			writeFileSync(source, "Review changes.");
			symlinkSync("shared/role.md", link);
			expect(loadSubagents(cwd, home).get("review")).toMatchObject({ file: link, prompt: "Review changes." });
			writeFileSync(source, "Updated instructions.");
			expect(listSubagents(cwd, home)[0]?.prompt).toBe("Updated instructions.");
			expect(() => saveSubagent("global", cwd, home, "review", input, false)).toThrow();
			expect(() => removeSubagent("global", cwd, home, "review")).toThrow();
			expect(readFileSync(link, "utf8")).toBe("Updated instructions.");
			rmSync(link);
			writeFileSync(join(root, "outside.md"), "Not a role");
			symlinkSync(join(root, "outside.md"), link);
			expect(loadSubagents(cwd, home).has("review")).toBe(false);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});

	test("folder definitions win over flat files; editing and deleting preserve other resources", () => {
		const root = mkdtempSync(join(tmpdir(), "pipaya-role-folder-"));
		try {
			const cwd = join(root, "project"), dir = join(cwd, ".agents", "subagents");
			const folder = join(dir, "review"), legacy = join(dir, "review.md");
			def(dir, "review", "description: legacy");
			expect(saveSubagent("project", cwd, root, "review", input, false).file).toBe(legacy);
			expect(() => saveSubagent("project", cwd, root, "review", input, true)).toThrow(/already exists/);
			def(folder, "SUBAGENT", "description: package");
			def(join(folder, "references"), "SUBAGENT", "description: nested");
			def(join(dir, "not-a-role"), "AGENTS", "description: unrelated");
			writeFileSync(join(folder, "icon.png"), "art");
			expect(listSubagents(cwd, root).map((r) => [r.name, r.description])).toEqual([["review", "package"]]);
			expect(saveSubagent("project", cwd, root, "review", { ...input, prompt: "edited" }, false).file).toBe(join(folder, "SUBAGENT.md"));
			expect(readFileSync(legacy, "utf8")).not.toContain("edited");
			expect(() => removeSubagent("project", cwd, root, "review")).toThrow(/both/);
			rmSync(legacy);
			removeSubagent("project", cwd, root, "review");
			expect(listSubagents(cwd, root)).toHaveLength(0);
			expect(readFileSync(join(folder, "icon.png"), "utf8")).toBe("art");
			expect(existsSync(join(folder, "references", "SUBAGENT.md"))).toBe(true);
			saveSubagent("project", cwd, root, "review", input, true);
			expect(loadSubagents(cwd, root).get("review")?.prompt).toBe(input.prompt);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});

	test("editing a hand-written bare id preserves its parent-relative setting, but new selections must be qualified", () => {
		const root = mkdtempSync(join(tmpdir(), "pipaya-sub-"));
		try {
			const cwd = join(root, "project");
			def(join(root, ".agents", "subagents"), "test", "model: flash");
			const save = (model: string) => saveSubagent("global", cwd, root, "test", { ...input, model }, false);
			expect(save("flash").model).toBe("flash");
			expect(() => save("other")).toThrow(/provider\/model/);
			expect(save("router/vendor/flash").model).toBe("router/vendor/flash");
		} finally { rmSync(root, { recursive: true, force: true }); }
	});

	test("create, update (unknown keys kept), list both scopes and remove", () => {
		const root = mkdtempSync(join(tmpdir(), "pipaya-sub-"));
		try {
			const home = join(root, "home"), cwd = join(root, "proj");
			const made = saveSubagent("global", cwd, home, "explore", input, true);
			// forbidden tools and absurd turn counts are cleaned, the YAML survives a colon and a hash
			expect(made).toMatchObject({ description: "finds: things # now", model: "p/m", thinking: "medium", tools: ["read", "grep"], maxTurns: MAX_SUBAGENT_TURNS, prompt: "Be brief." });
			expect(() => saveSubagent("global", cwd, home, "explore", input, true)).toThrow(/already exists/);
			expect(() => saveSubagent("global", cwd, home, "nope", input, false)).toThrow(/not found/);
			expect(() => saveSubagent("global", cwd, home, "../evil", input, true)).toThrow(/role names/);
			const file = join(home, ".agents", "subagents", "explore", "SUBAGENT.md");
			expect(made.file).toBe(file);
			writeFileSync(file, readFileSync(file, "utf8").replace("---\n", "---\ncolor: blue\n"));
			saveSubagent("global", cwd, home, "explore", { ...input, model: undefined, prompt: "New." }, false);
			const text = readFileSync(file, "utf8");
			expect(text).toContain("color: blue");
			expect(text).not.toContain("model:");
			expect(text).not.toContain("thinking:"); // a strength without a model means nothing
			saveSubagent("project", cwd, home, "explore", { ...input, prompt: "Proj." }, true);
			const all = listSubagents(cwd, home);
			expect(all.map((d) => [d.scope, d.name, d.overridden])).toEqual([["global", "explore", true], ["project", "explore", false]]);
			removeSubagent("project", cwd, home, "explore");
			expect(existsSync(join(cwd, ".agents", "subagents", "explore"))).toBe(false);
			expect(listSubagents(cwd, home).map((d) => d.overridden)).toEqual([false]);
			expect(() => removeSubagent("project", cwd, home, "explore")).toThrow(/not found/);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});
});

describe("subagent switches", () => {
	test("a switched-off project role lets the global one of its name show again; a deleted role keeps no switch", () => {
		const root = mkdtempSync(join(tmpdir(), "pipaya-sub-"));
		try {
			const home = join(root, "home"), cwd = join(root, "proj");
			def(join(home, ".agents", "subagents"), "explore", "description: global");
			def(join(cwd, ".agents", "subagents"), "explore", "description: project");
			expect(loadSubagents(cwd, home).get("explore")?.scope).toBe("project");
			expect(loadSubagents(cwd, home, ["project/explore"]).get("explore")?.scope).toBe("global");
			expect(loadSubagents(cwd, home, ["project/explore", "global/explore"]).has("explore")).toBe(false);
			const rows = listSubagents(cwd, home, ["project/explore"]);
			expect(rows.map((r) => [r.scope, r.enabled, r.overridden])).toEqual([["global", true, false], ["project", false, false]]);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});
});

describe("DelegateLimits", () => {
	test("the default session fits a full batch; free roles stay read-only", () => {
		expect(DEFAULT_DELEGATE_POLICY.maxConcurrent).toBe(DELEGATE_BATCH);
		const limits = new DelegateLimits();
		const release = Array.from({ length: DELEGATE_BATCH }, () => limits.acquire("s"));
		expect(() => limits.acquire("s")).toThrow(/at most 6 subagents/);
		for (const done of release) done();
		expect(freeRole("coder").tools).toEqual(["read", "grep", "glob", "ls"]);
	});

	test("caps concurrent subagents and calls per run with conflict errors, and a new run starts over", () => {
		const l = new DelegateLimits({ calls: 4, running: 2 });
		const a = l.acquire("s"), b = l.acquire("s");
		expect(() => l.acquire("s")).toThrow(/at most 2 subagents/);
		a();
		a(); // releasing twice frees one slot only
		const c = l.acquire("s");
		expect(() => l.acquire("s")).toThrow(/at most 2 subagents/);
		b(); c();
		l.acquire("s")(); // fourth and last call
		expect(() => l.acquire("s")).toThrow(/at most 4 delegate calls per run/);
		expect(() => l.acquire("s")).toThrow(expect.objectContaining({ status: 409 }));
		l.resetRun("s");
		l.acquire("s")();
		l.acquire("other")(); // other sessions are independent
	});
});

describe("delegate deadline", () => {
	test("skips already cancelled work and does not abort finished or failed work later", async () => {
		const parent = new AbortController();
		let aborted = 0;
		const abort = () => { aborted++; };
		expect(await runDelegateWithinDeadline(async () => {}, abort, parent.signal, 15)).toBe("finished");
		await expect(runDelegateWithinDeadline(async () => { throw new Error("original failure"); }, abort, parent.signal, 15)).rejects.toThrow("original failure");
		parent.abort();
		expect(await runDelegateWithinDeadline(async () => { throw new Error("should not start"); }, abort, parent.signal, 15)).toBe("cancelled");
		await Bun.sleep(30);
		expect(aborted).toBe(0);
	});

	test("a stopped parent waits less than a deadline does", async () => {
		const parent = new AbortController();
		const run = runDelegateWithinDeadline(() => new Promise<void>(() => {}), () => {}, parent.signal, Infinity);
		const at = performance.now();
		parent.abort();
		expect(await run).toBe("cancelled");
		expect(performance.now() - at).toBeLessThan(2000);
	});

	test("returns after the grace period if work ignores abort, without releasing its slot or leaking a late rejection", async () => {
		const limits = new DelegateLimits({ calls: 4, running: 1 });
		const release = limits.acquire("session");
		let rejectWork!: (error: Error) => void;
		const pending = new Promise<void>((_, reject) => { rejectWork = reject; }).finally(release);
		let aborted = 0;
		expect(await runDelegateWithinDeadline(() => pending, () => { aborted++; }, undefined, 15, 15)).toBe("deadline");
		expect(aborted).toBe(1);
		expect(() => limits.acquire("session")).toThrow(/wait for one to finish/);
		rejectWork(new Error("late failure"));
		await Bun.sleep(0);
		limits.acquire("session")();
	});
});

test("a CLI step is measured by the cut results it carries, not by their full size", () => {
	const big = "x".repeat(50_000);
	const messages = [{ role: "user", content: "go", timestamp: 0 }, ...Array.from({ length: 8 }, (_, i) => ({ role: "toolResult", toolCallId: `t${i}`, toolName: "read", content: [{ type: "text", text: big }], isError: false, timestamp: 0 }))] as never;
	const used = cliContextTokens(messages, 0);
	expect(used).toBeGreaterThan(8 * 12_000 / 4);
	expect(used).toBeLessThan(8 * 13_000 / 4);
});

describe("stall watch", () => {
	const never = () => new Promise<void>(() => {});
	test("silence stops the work without any time limit; activity keeps it going", async () => {
		expect(await runDelegateWithinDeadline(never, () => {}, undefined, Infinity, 5, undefined, new StallWatch(40))).toBe("stalled");
		const watch = new StallWatch(80);
		const beat = setInterval(() => watch.touch(), 10);
		try { expect(await runDelegateWithinDeadline(() => Bun.sleep(300), () => {}, undefined, Infinity, 5, undefined, watch)).toBe("finished"); } finally { clearInterval(beat); }
	});
	test("quiet work gets the longer allowance until its last hold ends", async () => {
		const watch = new StallWatch(40, 5_000);
		const run = async () => {
			const a = watch.hold(), b = watch.hold();
			a(); a(); // releasing twice must not end the other hold
			await Bun.sleep(150);
			b();
			await never();
		};
		const started = performance.now();
		expect(await runDelegateWithinDeadline(run, () => {}, undefined, Infinity, 5, undefined, watch)).toBe("stalled");
		expect(performance.now() - started).toBeGreaterThan(170);
		// the longer allowance is still a bound
		const stuck = new StallWatch(20, 60);
		expect(await runDelegateWithinDeadline(() => { stuck.hold(); return never(); }, () => {}, undefined, Infinity, 5, undefined, stuck)).toBe("stalled");
		expect(stuck.stalledAfterMs).toBe(60);
	});
	test("a waiter gives up only when every slot is held by work that ignored its stop", async () => {
		const limits = new DelegateLimits();
		const one = limits.acquire("s", { calls: Infinity, running: 2 }), two = limits.acquire("s", { calls: Infinity, running: 2 });
		const waiting = limits.slot("s", 2);
		const back = limits.abandon("s");
		expect(await Promise.race([waiting.then(() => "slot"), Bun.sleep(20).then(() => "waiting")])).toBe("waiting");
		limits.abandon("s");
		await expect(waiting).rejects.toThrow("every subagent slot is held");
		back(); one();
		(await limits.slot("s", 2))();
		two();
	});
});

describe("chooseModel", () => {
	test("defined: the role's model only; allowlist: listed models only; any: whatever is asked", () => {
		const d = { policy: "defined" as const, models: [] };
		expect(chooseModel(d, undefined, "a/b")).toBe("a/b");
		expect(() => chooseModel(d, "x/y", "a/b")).toThrow(/switched off/);
		const l = { policy: "allowlist" as const, models: ["x/y", "x/z"] };
		expect(chooseModel(l, "x/z", "a/b")).toBe("x/z");
		expect(() => chooseModel(l, "q/r", "a/b")).toThrow(/not allowed.*x\/y, x\/z/);
		expect(() => chooseModel(l, "q/r", "a/b")).toThrow(expect.objectContaining({ status: 409 }));
		expect(chooseModel({ policy: "any", models: [] }, "q/r", undefined)).toBe("q/r");
	});
});

describe("freeRole", () => {
	test("a role with no file gets read-only tools only, the default turn budget and no instructions of its own", () => {
		const r = freeRole("summarize");
		expect(r).toMatchObject({ name: "summarize", tools: ["read", "grep", "glob", "ls"], maxTurns: 0, prompt: "", file: "" });
		expect(r.tools.some((t) => ["write", "edit", "bash", "delegate", "ask_user"].includes(t) || t.startsWith("peer"))).toBe(false);
	});
});

describe("subagentUsage", () => {
	test("sums assistant usage only", () => {
		const u = (n: number) => ({ input: n, output: n, cacheRead: 1, cacheWrite: 2, totalTokens: 2 * n + 3, cost: { total: 0.5 } });
		expect(subagentUsage([{ role: "user" }, { role: "assistant", usage: u(4) }, { role: "toolResult" }, { role: "assistant", usage: u(6) }]))
			.toEqual({ input: 10, output: 10, cacheRead: 2, cacheWrite: 4, totalTokens: 26, cost: 1 });
	});
});

describe("delegate tool", () => {
	let app: Awaited<ReturnType<typeof buildApp>>, base = "", dir = "", upstream: ReturnType<typeof startEchoUpstream>;
	const api = async (method: string, path: string, body?: unknown) => {
		const res = await fetch(base + path, { method, headers: { authorization: "Bearer t", ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
		const text = await res.text();
		return { status: res.status, json: text ? JSON.parse(text) : undefined };
	};
	const idle = async (id: string) => {
		for (let i = 0; i < 400; i++) { if (!(await api("GET", `/sessions/${id}/status`)).json.running) return; await Bun.sleep(25); }
		throw new Error(`session ${id} did not become idle`);
	};
	const call = async (id: string, args: unknown) => { await api("POST", `/sessions/${id}/messages`, { text: `!delegate ${JSON.stringify(args)}` }); await idle(id); return JSON.stringify((await api("GET", `/sessions/${id}/messages`)).json); };

	const delegateResult = async (role: string, task: string, session?: string) => {
		const id = session ?? (await api("POST", "/sessions", { cwd: join(dir, "ws") })).json.id as string;
		await call(id, { role, task });
		const msgs = (await api("GET", `/sessions/${id}/messages`)).json.messages as any[];
		return msgs.map((m) => m.message).findLast((m) => m.role === "toolResult" && m.toolName === "delegate");
	};
	const budgetTask = (variant: string) => `budget fixture: ${variant}`;
	const textOf = (content: any) => typeof content === "string" ? content : Array.isArray(content) ? content.map((c) => c.text ?? "").join("") : "";
	const taskOf = (body: any) => textOf(body?.messages?.find((m: any) => m.role === "user")?.content);
	const budgetRequests = (variant: string) => upstream.requests.map((r) => r.body).filter((b) => taskOf(b) === budgetTask(variant));
	let startReport: (() => void) | undefined, unblockReport: (() => void) | undefined;
	const timeoutMs = 2500;
	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "pipaya-delegate-"));
		mkdirSync(join(dir, "ws"), { recursive: true });
		def(join(dir, "home", ".agents", "subagents"), "explore", `description: finds\nmodel: echo/${ECHO_MODEL.id}\ntools: [read]\nmaxTurns: 3`);
		writeFileSync(join(dir, "ws", "budget.txt"), "verified fixture evidence");
		def(join(dir, "home", ".agents", "subagents"), "two", "tools: [read]\nmaxTurns: 2");
		def(join(dir, "home", ".agents", "subagents"), "loop", "tools: [read]\nmaxTurns: 12");
		upstream = startEchoUpstream(async (body) => {
			const task = taskOf(body);
			if (!task.startsWith("budget fixture: ")) return;
			const variant = task.slice("budget fixture: ".length);
			const results = body.messages.filter((m: any) => m.role === "tool");
			const tool = { name: "read", args: JSON.stringify({ path: variant === "failed reads" ? "missing.txt" : variant === "changing reads" ? "changing.txt" : "budget.txt" }) };
			if (variant === "changing reads") writeFileSync(join(dir, "ws", "changing.txt"), `version ${results.length}`);
			if (variant === "near deadline" && !results.length) await Bun.sleep(timeoutMs * 0.84);
			if (variant === "stalled first call" || (variant === "stalled report" && results.length)) return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
			if (variant === "early failure" || (variant === "final failure" && results.length)) return Response.json({ error: { message: "mock provider rejected the request" } }, { status: 400 });
			if (body.tools?.length) return { text: variant === "empty report" || variant === "final failure" || variant === "stalled report" ? "The read is queued." : "", tool };
			if (variant === "empty report" || variant === "no text at all") return { text: "" };
			if (variant === "ignore removed tools") return { text: "", tool };
			if (variant === "cancel report") await new Promise<void>((resolve) => { unblockReport = resolve; startReport?.(); });
			if (variant === "one call") return { text: "No tools were available, so I could not verify the file." };
			return { text: `Report based on evidence: ${textOf(results.at(-1)?.content)}` };
		});
		app = await buildApp({ host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "t.db"), token: "t", workspaceRoot: join(dir, "ws"), logLevel: "silent" }, { strictResponses: true, extensionDirs: [], home: join(dir, "home"), delegateTimeoutMs: timeoutMs });
		await app.server.listen({ host: "0.0.0.0", port: 0 });
		base = `http://127.0.0.1:${(app.server.server.address() as { port: number }).port}`;
		await api("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl));
		await api("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id });
	});
	afterAll(async () => {
		await app?.close();
		upstream?.stop();
		rmSync(dir, { recursive: true, force: true });
	});

	test("is built in, switchable, and runs a subagent without creating a session", async () => {
		expect((await api("GET", "/configuration")).json.tools.toggleable).toContain("delegate");
		const id = (await api("POST", "/sessions", { tools: ["read"] })).json.id as string;
		const before = (await api("GET", "/sessions")).json;
		const out = await call(id, { role: "explore", task: "where is foo?" });
		expect(out).toContain("Echo: where is foo?");
		expect((await api("GET", "/sessions")).json.length).toBe(before.length);
	});

	test("progress carries the resolved model and effort before completion, even without a model argument", async () => {
		const id = (await api("POST", "/sessions", { cwd: join(dir, "ws") })).json.id as string;
		const seen: { progress: unknown; status: ReturnType<typeof app.sessions.status> }[] = [];
		const off = app.bus.subscribe(e => {
			if (e.type === "tool_execution_update") seen.push({ progress: e.data, status: app.sessions.status(id) });
		}, id);
		try {
			for (const role of ["explore", "two"]) {
				seen.length = 0;
				await call(id, { role, task: "hello" });
				const choice = { model: `echo/${ECHO_MODEL.id}`, thinking: "medium" } as const;
				const { progress, status } = seen[0]!;
				expect(status.pendingToolCalls).toHaveLength(1);
				const toolCallId = status.pendingToolCalls[0]!;
				expect(progress).toMatchObject({ toolCallId, toolName: "delegate", partialResult: { details: { running: true, ...choice } } });
				expect(status.pendingDelegates).toEqual({ [toolCallId]: choice });
				expect(app.sessions.status(id).pendingDelegates).toBeUndefined();
			}
		} finally { off(); }
	});

	test("show('subagents') gives each global role's own model instead of leaving it to guesswork", async () => {
		const settings = await app.sessions.serverSettings!("subagents") as { roles: { name: string; enabled: boolean; model: string | null }[] };
		expect(settings.roles.find(r => r.name === "explore")).toEqual({ name: "explore", enabled: true, model: `echo/${ECHO_MODEL.id}` });
		expect(settings.roles.find(r => r.name === "two")).toEqual({ name: "two", enabled: true, model: null });
	});

	test("`more` runs several subagents from one call at the same time; one failure does not sink the others", async () => {
		await api("PUT", "/configuration/delegate", { policy: "any", models: [], maxConcurrent: 2, maxCalls: 12, maxTurns: 30 });
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const tasks = new Set(["first", "second", "fourth"]);
		const sub = () => upstream.requests.filter((r) => tasks.has(taskOf(r.body))).length;
		const before = sub();
		const out = await call(id, { role: "explore", task: "first", more: [{ task: "second" }, { task: "third", model: "echo/nope" }, { task: "fourth" }] });
		// one answer block per task, in order; the bad model is reported in its own block
		for (const [i, t] of [[1, "first"], [2, "second"], [4, "fourth"]] as const) expect(out).toContain(`[${i}/4] explore`), expect(out).toContain(`Echo: ${t}`);
		expect(out).toContain("[3/4] explore (echo/nope)");
		expect(out).toContain("echo/nope is not available");
		// three subagents reached the model; never more than the session's limit of 2 at once (the batch waited, nothing was refused)
		expect(sub() - before).toBe(3);
		expect(out).not.toContain("at the same time; wait for one to finish");
		await api("PUT", "/configuration/delegate", { policy: "defined", models: [], maxConcurrent: 4, maxCalls: 12, maxTurns: 30 });
		expect((await api("GET", "/configuration")).json.tools.delegate.maxConcurrent).toBe(4);
	});

	test("GET /delegates lists each subagent of a `more` call on its own, with its own model", async () => {
		await api("PUT", "/configuration/delegate", { policy: "any", models: [], maxConcurrent: 4, maxCalls: 12, maxTurns: 30 });
		const id = (await api("POST", "/sessions", {})).json.id as string;
		await call(id, { role: "explore", task: "one", more: [{ task: "two" }, { task: "three", model: "echo/nope" }] });
		const runs = ((await api("GET", "/delegates")).json.runs as any[]).filter((r) => r.sessionId === id);
		expect(runs).toHaveLength(3);
		expect(runs.map((r) => r.error)).toEqual([false, false, true]);
		expect(runs[0].model).toBe(`echo/${ECHO_MODEL.id}`);
		expect(runs[1].model).toBe(`echo/${ECHO_MODEL.id}`);
		expect(runs[2].asked).toBe("echo/nope");
		expect(new Set(runs.map((r) => r.callId)).size).toBe(3);
		await api("PUT", "/configuration/delegate", { policy: "defined", models: [], maxConcurrent: 4, maxCalls: 12, maxTurns: 30 });
	});

	test("the model policy is saved, validated, and decides whether `model` is honoured", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const m = `echo/${ECHO_MODEL.id}`;
		const put = (b: object) => api("PUT", "/configuration/delegate", { policy: "defined", models: [], maxConcurrent: 4, maxCalls: 12, maxTurns: 30, ...b });
		expect((await api("GET", "/configuration")).json.tools.delegate).toMatchObject({ policy: "defined", maxTurns: 30 });
		expect(await call(id, { role: "explore", task: "a", model: m })).toContain("switched off in the settings");
		expect((await put({ policy: "allowlist", models: [] })).status).toBe(400);
		expect((await put({ policy: "allowlist", models: ["echo/nope"] })).status).toBe(400);
		expect((await put({ maxTurns: -1 })).status).toBe(400);
		expect((await put({ stallMinutes: 0 })).status).toBe(400); // the stuck check cannot be switched off
		expect((await put({ maxCalls: 0, maxTurns: 0, maxMinutes: 0, stallMinutes: 20 })).json.delegate).toMatchObject({ maxCalls: 0, maxTurns: 0, maxMinutes: 0, stallMinutes: 20 });
		expect((await put({})).json.delegate.stallMinutes).toBe(20);
		expect((await put({ stallMinutes: DEFAULT_DELEGATE_POLICY.stallMinutes })).status).toBe(200);
		expect((await put({ maxMinutes: MAX_SUBAGENT_MINUTES + 1 })).status).toBe(400);
		expect((await put({ maxMinutes: 90 })).json.delegate.maxMinutes).toBe(90);
		expect((await put({})).json.delegate.maxMinutes).toBe(90); // an older client does not know the field: it stays
		expect((await put({ maxMinutes: DEFAULT_DELEGATE_POLICY.maxMinutes })).status).toBe(200);
		expect((await put({ policy: "allowlist", models: [m] })).json.delegate.models).toEqual([m]);
		expect(await call(id, { role: "explore", task: "b", model: m })).toContain("Echo: b");
		expect(await call(id, { role: "explore", task: "c", model: "echo/other" })).toContain("not allowed for subagents");
		expect((await put({ policy: "any", maxCalls: 1 })).json.delegate.policy).toBe("any");
		expect(await call(id, { role: "explore", task: "d", model: m })).toContain("Echo: d");
		expect(await call(id, { role: "explore", task: "e" })).toContain("Echo: e"); // a new message is a new run: the allowance is full again
		await put({});
	});

	test("an explicit model overrides the role's model; a bad one is an error", async () => {
		await api("PUT", "/configuration/delegate", { policy: "any", models: [], maxConcurrent: 4, maxCalls: 12, maxTurns: 30 });
		const id = (await api("POST", "/sessions", {})).json.id as string;
		expect(await call(id, { role: "explore", task: "hi", model: `echo/${ECHO_MODEL.id}` })).toContain("Echo: hi");
		expect(await call(id, { role: "explore", task: "hi", model: "echo/nope" })).toContain("echo/nope is not available");
		const wrong = await call(id, { role: "explore", task: "wrong provider", model: `wrong/${ECHO_MODEL.id}` });
		expect(wrong).toContain(`wrong/${ECHO_MODEL.id} is not available for subagents; same model id: echo/${ECHO_MODEL.id}`);
		expect(wrong).toContain("omit `model` to use explore's own model");
		expect(wrong).not.toContain("Echo: wrong provider");
		expect(await call(id, { role: "explore", task: "retry" })).toContain("Echo: retry");
	});

	test("a missing role model is not suggested as a way to recover from an invalid override", async () => {
		const cwd = join(dir, "ws", "stale");
		def(join(cwd, ".agents", "subagents"), "explore", "model: stale/flash");
		const id = (await api("POST", "/sessions", { cwd })).json.id as string;
		await api("PUT", "/configuration/delegate", { policy: "any", models: [], maxConcurrent: 4, maxCalls: 12, maxTurns: 30 });
		const out = await call(id, { role: "explore", task: "bad override", model: "wrong/flash" });
		expect(out).toContain("wrong/flash is not available");
		expect(out).not.toContain("omit `model`");
		expect(out).not.toContain("stale/flash");
	});

	test("role errors only suggest allowed overrides and never suggest an override in defined mode", async () => {
		const cwd = join(dir, "ws", "bad-role");
		def(join(cwd, ".agents", "subagents"), "stale", `model: missing/${ECHO_MODEL.id}`);
		const id = (await api("POST", "/sessions", { cwd })).json.id as string;
		const policy = (mode: string, models: string[] = []) => api("PUT", "/configuration/delegate", { policy: mode, models, maxConcurrent: 4, maxCalls: 12, maxTurns: 30 });
		const path = "/configuration/providers/not-allowed";
		expect((await api("PUT", path, echoProviderBody(upstream.baseUrl))).status).toBe(200);
		try {
			expect((await policy("allowlist", [`echo/${ECHO_MODEL.id}`])).status).toBe(200);
			const allowed = await call(id, { role: "stale", task: "choose" });
			expect(allowed).toContain(`same model id: echo/${ECHO_MODEL.id}`);
			expect(allowed).not.toContain(`not-allowed/${ECHO_MODEL.id}`);
			expect((await policy("defined")).status).toBe(200);
			const result = await delegateResult("stale", "defined", id);
			expect(textOf(result.content)).toContain("check the role's model setting");
			expect(textOf(result.content)).not.toContain("same model id");
		} finally {
			await policy("any");
			await api("DELETE", path);
		}
	});

	test("a registered but unconfigured connection cannot capture the current router id", async () => {
		const ref = `offline/${ECHO_MODEL.id}`;
		const upstreamBody = echoProviderBody(upstream.baseUrl);
		const cfg = "/configuration/providers/";
		expect((await api("PUT", cfg + "offline", { ...upstreamBody, authRequired: true })).status).toBe(200);
		try {
			expect((await api("PUT", cfg + "router", { ...upstreamBody, models: [{ ...ECHO_MODEL, id: ref }] })).status).toBe(200);
			await api("PUT", "/configuration/delegate", { policy: "any", models: [], maxConcurrent: 4, maxCalls: 12, maxTurns: 30 });
			const id = (await api("POST", "/sessions", { provider: "router", model: ref })).json.id as string;
			const result = await call(id, { role: "two", task: "same id", model: ref });
			expect(result).toContain("Echo: same id");
			const runs = (await api("GET", "/delegates")).json.runs as { sessionId: string; model: string; error: boolean }[];
			expect(runs.find(r => r.sessionId === id)).toMatchObject({ model: `router/${ref}`, error: false });
		} finally {
			await api("DELETE", cfg + "router");
			await api("DELETE", cfg + "offline");
		}
	});

	test("a parent catalog cannot capture a qualified role or override as its own slash-containing id", async () => {
		const ref = `echo/${ECHO_MODEL.id}`;
		const path = "/configuration/providers/parent";
		const models = ["chat", ref, "gone/vendor/flash"].map(id => ({ ...ECHO_MODEL, id }));
		expect((await api("PUT", path, { ...echoProviderBody(upstream.baseUrl), models })).status).toBe(200);
		const policy = (allowed: string[]) => api("PUT", "/configuration/delegate", { policy: allowed.length ? "allowlist" : "any", models: allowed, maxConcurrent: 4, maxCalls: 12, maxTurns: 30 });
		try {
			const id = (await api("POST", "/sessions", { provider: "parent", model: "chat" })).json.id as string;
			expect((await policy([ref])).status).toBe(200);
			await call(id, { role: "explore", task: "role" });
			await call(id, { role: "two", task: "override", model: ref });
			const runs = (await api("GET", "/delegates")).json.runs as { sessionId: string; model: string; error: boolean }[];
			expect(runs.filter(r => r.sessionId === id).map(r => [r.model, r.error])).toEqual([[ref, false], [ref, false]]);
			await policy([]);
			// Even when the parent's *current* id collides, the real qualified pair wins.
			const same = (await api("POST", "/sessions", { provider: "parent", model: ref })).json.id as string;
			await call(same, { role: "two", task: "collision", model: ref });
			const history = (await api("GET", "/delegates")).json.runs as typeof runs;
			expect(history.find(r => r.sessionId === same)).toMatchObject({ model: ref, error: false });
			const missing = await call(id, { role: "two", task: "no guessing", model: "gone/vendor/flash" });
			expect(missing).toContain("gone/vendor/flash is not available");
			expect(missing).not.toContain("Echo: no guessing");
			expect(await call(id, { role: "two", task: "fully qualified", model: "parent/gone/vendor/flash" })).toContain("Echo: fully qualified");
		} finally {
			await policy([]);
			await api("DELETE", path);
		}
	});

	test("a subagent thinks at its role's level, else the session's on the same model, else the chosen model's default", async () => {
		const think = { ...ECHO_MODEL, id: "think-model", reasoning: true };
		await api("PUT", "/configuration/providers/think", { ...echoProviderBody(upstream.baseUrl, "Think"), models: [{ ...think, defaultThinkingLevel: "high" }, { ...think, id: "plain-think" }, { ...think, id: "managed-think", thinkingLevels: ["low", "medium", "high"] }] });
		await api("PUT", "/configuration/delegate", { roles: "any", policy: "any", models: [], maxConcurrent: 4, maxCalls: 12, maxTurns: 30 });
		def(join(dir, "home", ".agents", "subagents"), "pinned", "thinking: minimal\ntools: [read]\nmaxTurns: 2");
		const level = async (id: string, args: object) => {
			await call(id, args);
			const msgs = ((await api("GET", `/sessions/${id}/messages`)).json.messages as any[]).map((m) => m.message);
			return msgs.filter((m) => m.role === "toolResult" && m.toolName === "delegate").at(-1)?.details.thinking;
		};
		const id = (await api("POST", "/sessions", { provider: "think", model: "think-model", thinkingLevel: "low" })).json.id as string;
		expect(await level(id, { role: "anysubagent", task: "a" })).toBe("low"); // same model: the session's own level
		expect(await level(id, { role: "anysubagent", task: "b", model: "think/plain-think" })).toBe("medium"); // "auto": a new chat's rule
		const other = (await api("POST", "/sessions", {})).json.id as string;
		expect(await level(other, { role: "anysubagent", task: "c", model: "think/think-model" })).toBe("high"); // the model's own default
		expect(await level(other, { role: "pinned", task: "d", model: "think/think-model" })).toBe("minimal"); // the role wins
		expect(await level(other, { role: "pinned", task: "e", model: "think/think-model", thinking: "high" })).toBe("high"); // explicit thinking beats the role
		expect(await level(other, { role: "pinned", task: "f", model: "think/think-model", thinking: "off" })).toBe("off"); // explicit "off" beats the role
		expect(await level(id, { role: "anysubagent", task: "g", model: "think/plain-think", thinking: "xhigh" })).toBe("xhigh"); // explicit model + thinking
		expect(await level(other, { role: "pinned", task: "role-minimal", model: "think/managed-think" })).toBe("low");
		expect(await level(other, { role: "pinned", task: "explicit-off", model: "think/managed-think", thinking: "off" })).toBe("low");
		expect(await call(other, { role: "pinned", task: "bad1", thinking: "invalid" })).toMatch(/thinking|Validation failed/i);
		expect(await call(other, { role: "pinned", task: "bad2", thinking: "" })).toMatch(/thinking|Validation failed/i);
		await api("PUT", "/configuration/delegate", { roles: "defined", policy: "defined", models: [], maxConcurrent: 4, maxCalls: 12, maxTurns: 30 });
		expect(await level(other, { role: "pinned", task: "h", thinking: "medium" })).toBe("medium"); // works even when model policy is "defined"
		await api("DELETE", "/configuration/providers/think");
	});

	test("a subagent can use its tools; one outside its tool list cannot", async () => {
		writeFileSync(join(dir, "ws", "note.txt"), "secret-marker-42");
		const id = (await api("POST", "/sessions", { cwd: join(dir, "ws") })).json.id as string;
		expect(await call(id, { role: "explore", task: `!read ${JSON.stringify({ path: "note.txt" })}` })).toContain("secret-marker-42");
		const denied = await call(id, { role: "explore", task: `!bash ${JSON.stringify({ command: "echo hi" })}` });
		expect(denied).not.toContain("\\nhi");
	});

	test("delegate uses its own stable provider session until the task finishes", async () => {
		const id = (await api("POST", "/sessions", { cwd: join(dir, "ws") })).json.id as string;
		const release: (string | undefined)[] = [];
		const off = registerSessionResourceCleanup(key => release.push(key));
		const models = app.sessions["registry"].models;
		const stream = models.streamSimple;
		const calls: { task: string; key?: string }[] = [];
		models.streamSimple = (model, ctx, options) => {
			calls.push({ task: taskOf(ctx), key: options?.sessionId });
			return stream(model, ctx, options);
		};
		try {
			for (let n = 0; n < 2; n++) {
				const task = budgetTask(`cache key ${n}`);
				await call(id, { role: "two", task });
				const keys = calls.filter(c => c.task === task).map(c => c.key);
				expect(keys).toHaveLength(2);
				expect(keys[0]).toBeTruthy();
				expect(keys[0]).not.toBe(id);
				expect(keys[1]).toBe(keys[0]);
				expect(release).toContain(keys[0]);
			}
			expect(new Set(release).size).toBe(2);
		} finally { models.streamSimple = stream; off(); }
	});

	test("the policy cap includes a final tool-free request with the earlier tool result", async () => {
		const put = (maxTurns: number) => api("PUT", "/configuration/delegate", { policy: "defined", models: [], maxConcurrent: 4, maxCalls: 12, maxTurns });
		await put(2);
		try {
			const result = await delegateResult("explore", budgetTask("normal report"));
			const reqs = budgetRequests("normal report");
			expect(reqs).toHaveLength(2);
			expect(reqs[0].tools.map((t: any) => t.function.name)).toEqual(["read"]);
			expect(reqs[1].tools ?? []).toEqual([]);
			expect(reqs[1].messages.some((m: any) => m.role === "system" && textOf(m.content).includes("final model call"))).toBe(true);
			expect(result.content[0].text).toMatch(/Report based on evidence:\s+1│verified fixture evidence/);
			expect(result.content[0].text).toContain("may be incomplete");
			expect(result.details).toMatchObject({ turns: 2, limited: true, limit: "maxTurns", usage: { input: 8 } });
		} finally { await put(30); }
	});

	test("a one-call role gets a useful answer without spending an extra call or executing tools", async () => {
		def(join(dir, "home", ".agents", "subagents"), "one", "tools: [read]\nmaxTurns: 1");
		const result = await delegateResult("one", budgetTask("one call"));
		const reqs = budgetRequests("one call");
		expect(reqs).toHaveLength(1);
		expect(reqs[0].tools ?? []).toEqual([]);
		expect(result.content[0].text).toContain("so I could not verify the file");
		expect(result.details).toMatchObject({ turns: 1, limited: false });
	});

	test("ordinary early answers are returned without a limit warning or extra call", async () => {
		const result = await delegateResult("explore", "finished early");
		expect(result.content[0].text).toBe("Echo: finished early");
		expect(result.details).toMatchObject({ turns: 1, limited: false });
	});

	test("empty or rejected wrap-up preserves earlier text, but an ordinary upstream failure is still an error", async () => {
		for (const [variant, reason] of [["empty report", "returned no text"], ["final failure", "failed"]] as const) {
			const result = await delegateResult("two", budgetTask(variant));
			expect(result.content[0].text).toContain(`The final model call ${reason}.`);
			expect(result.content[0].text).toContain("Partial assistant text (not a final answer):\nThe read is queued.");
			expect(result.content[0].text).not.toContain("verified fixture evidence");
			expect(result.details).toMatchObject({ turns: 2, limited: true, limit: "maxTurns" });
		}
		const empty = await delegateResult("two", budgetTask("no text at all"));
		expect(empty.content[0].text).toContain("The final model call returned no text.");
		expect(empty.content[0].text).not.toContain("Partial assistant text");
		const error = await delegateResult("two", budgetTask("early failure"));
		expect(error.isError).toBe(true);
		expect(error.content[0].text).toContain("mock provider rejected the request");
	});

	test("a tool call hallucinated during wrap-up cannot run or trigger another model call", async () => {
		const result = await delegateResult("two", budgetTask("ignore removed tools"));
		expect(budgetRequests("ignore removed tools")).toHaveLength(2);
		expect(result.content[0].text).toContain("requested unavailable tools");
		expect(result.details).toMatchObject({ turns: 2, limited: true, limit: "maxTurns" });
	});

	test("repeated identical built-in reads with unchanged output switch to reporting early", async () => {
		const result = await delegateResult("loop", budgetTask("loop"));
		const reqs = budgetRequests("loop");
		expect(reqs).toHaveLength(7);
		expect(reqs.slice(0, -1).every((r) => r.tools?.length === 1)).toBe(true);
		expect(reqs.at(-1).tools ?? []).toEqual([]);
		expect(result.content[0].text).toContain("unchanged results 6 times in a row");
		expect(result.details).toMatchObject({ turns: 7, limited: true, limit: "repeatedTools" });
	});

	test("changing or failed reads do not count as unchanged successful results", async () => {
		for (const variant of ["changing reads", "failed reads"]) {
			const result = await delegateResult("loop", budgetTask(variant));
			expect(budgetRequests(variant)).toHaveLength(12);
			expect(result.details).toMatchObject({ turns: 12, limited: true, limit: "maxTurns" });
		}
	});

	for (const [variant, role, turns] of [["stalled first call", "loop", 1], ["stalled report", "two", 2]] as const) {
		test(`a ${variant} is bounded by the deadline`, async () => {
			const result = await delegateResult(role, budgetTask(variant));
			expect(result.content[0].text).toContain("did not finish before the deadline");
			if (turns === 2) expect(result.content[0].text).toContain("Partial assistant text (not a final answer):\nThe read is queued.");
			expect(result.details).toMatchObject({ turns, limited: true, limit: "deadline" });
			expect(result.details.durationMs).toBeGreaterThanOrEqual(timeoutMs - 25);
			expect(budgetRequests(variant)).toHaveLength(turns);
		}, 8_000);
	}

	test("near the deadline, the next call reports even with plenty of turns left", async () => {
		const variant = "near deadline";
		const result = await delegateResult("loop", budgetTask(variant));
		const requests = budgetRequests(variant);
		expect(requests).toHaveLength(2);
		expect(requests[1].tools ?? []).toEqual([]);
		expect(result.content[0].text).toMatch(/Report based on evidence:\s+1│verified fixture evidence/);
		expect(result.content[0].text).toContain("time limit was nearly reached");
		expect(result.details).toMatchObject({ turns: 2, limited: true, limit: "deadline" });
	}, 8_000);

	test("expiry also stops a running shell command and preserves earlier text", async () => {
		def(join(dir, "home", ".agents", "subagents"), "shell-deadline", "tools: [bash]\nmaxTurns: 3");
		// Record the PID of this test's own child, and check it is gone when the delegate returns.
		const result = await delegateResult("shell-deadline", `!bash ${JSON.stringify({ command: "echo $$ > deadline.pid; exec sleep 345" })}`);
		const pid = Number(readFileSync(join(dir, "ws", "deadline.pid"), "utf8"));
		expect(pid).toBeGreaterThan(0);
		expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
		expect(result.content[0].text).toContain("Running bash…");
		expect(result.details).toMatchObject({ turns: 1, limited: true, limit: "deadline" });
	}, 8_000);

	test("parent cancellation also interrupts the report", async () => {
		const id = (await api("POST", "/sessions", { cwd: join(dir, "ws") })).json.id as string;
		const task = budgetTask("cancel report");
		const reporting = new Promise<void>((resolve) => { startReport = resolve; });
		try {
			await api("POST", `/sessions/${id}/messages`, { text: `!delegate ${JSON.stringify({ role: "two", task })}` });
			await Promise.race([reporting, Bun.sleep(3000).then(() => { throw new Error("report did not start"); })]);
			await api("POST", `/sessions/${id}/abort`);
			await idle(id);
			const out = JSON.stringify((await api("GET", `/sessions/${id}/messages`)).json);
			expect(out).not.toContain("Report based on evidence");
			expect(budgetRequests("cancel report")).toHaveLength(2);
		} finally { unblockReport?.(); startReport = unblockReport = undefined; }
	});

	test("aborting the parent stops the subagent and what it started", async () => {
		def(join(dir, "home", ".agents", "subagents"), "shell", `model: echo/${ECHO_MODEL.id}\ntools: [bash]\nmaxTurns: 3`);
		const id = (await api("POST", "/sessions", { cwd: join(dir, "ws") })).json.id as string;
		const started = Date.now();
		await api("POST", `/sessions/${id}/messages`, { text: `!delegate ${JSON.stringify({ role: "shell", task: `!bash ${JSON.stringify({ command: "sleep 987" })}` })}` });
		const alive = () => Bun.spawnSync(["pgrep", "-x", "-f", "sleep 987"]).stdout.toString().trim() !== "";
		for (let i = 0; i < 100 && !alive(); i++) await Bun.sleep(50);
		expect(alive()).toBe(true);
		await api("POST", `/sessions/${id}/abort`);
		await idle(id);
		expect(Date.now() - started).toBeLessThan(20_000);
		for (let i = 0; i < 60 && alive(); i++) await Bun.sleep(100);
		expect(alive()).toBe(false);
	}, 30_000);

	test("the editor can preserve a two-letter hand-written model but cannot replace it with a bare id", async () => {
		const cwd = join(dir, "ws", "bare-id");
		def(join(cwd, ".agents", "subagents"), "legacy", "model: o3");
		const edit = (model: string) => api("PUT", `/configuration/subagents/legacy?cwd=${encodeURIComponent(cwd)}`, { scope: "project", description: "changed", tools: ["read"], model, maxTurns: 3, prompt: "p" });
		expect((await edit("o3")).status).toBe(200);
		expect((await edit("o4")).status).toBe(400);
	});

	test("roles are listed, created, edited and removed over the API, and a new one is used at once", async () => {
		expect((await fetch(`${base}/configuration/subagents`)).status).toBe(401);
		const list = await api("GET", "/configuration/subagents");
		expect(list.json.subagents.map((r: any) => r.name)).toContain("explore");
		expect(list.json.tools).not.toContain("delegate");
		const body = { scope: "global", description: "d", tools: ["read"], maxTurns: 3, prompt: "p" };
		expect((await api("POST", "/configuration/subagents", { name: "fresh", ...body })).status).toBe(200);
		expect((await api("POST", "/configuration/subagents", { name: "fresh", ...body })).status).toBe(409);
		expect((await api("POST", "/configuration/subagents", { name: "bad name", ...body })).status).toBe(400);
		const put = await api("PUT", "/configuration/subagents/fresh", { ...body, description: "changed" });
		expect(put.json.subagents.find((r: any) => r.name === "fresh").description).toBe("changed");
		expect((await api("PUT", "/configuration/subagents/ghost", body)).status).toBe(404);
		expect((await api("DELETE", "/configuration/subagents/fresh?scope=global")).json.subagents.map((r: any) => r.name)).not.toContain("fresh");
		expect((await api("DELETE", "/configuration/subagents/fresh?scope=global")).status).toBe(404);
		// the project scope follows the `cwd` of the asking conversation, not only the default folder
		const proj = join(dir, "ws");
		const made = await api("POST", `/configuration/subagents?cwd=${encodeURIComponent(proj)}`, { name: "local", ...body, scope: "project" });
		expect(made.json.projectDir).toBe(join(proj, ".agents", "subagents"));
		expect(made.json.subagents.find((r: any) => r.name === "local").scope).toBe("project");
		expect((await api("GET", "/configuration/subagents")).json.subagents.map((r: any) => r.name)).toContain("local"); // ws is also the default folder here
		expect((await api("GET", `/configuration/subagents?cwd=${encodeURIComponent(join(dir, "elsewhere"))}`)).json.subagents.map((r: any) => r.name)).not.toContain("local");
		expect((await api("DELETE", `/configuration/subagents/local?scope=project&cwd=${encodeURIComponent(proj)}`)).status).toBe(200);
	});
	test("a role switched off is refused by delegate and comes back when switched on", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const off = await api("PUT", "/configuration/subagents/explore/enabled", { scope: "global", enabled: false });
		expect(off.json.subagents.find((r: any) => r.name === "explore")).toMatchObject({ enabled: false });
		expect(await call(id, { role: "explore", task: "x" })).toContain("subagent role");
		expect((await api("PUT", "/configuration/subagents/ghost/enabled", { scope: "global", enabled: false })).status).toBe(404);
		const on = await api("PUT", "/configuration/subagents/explore/enabled", { scope: "global", enabled: true });
		expect(on.json.subagents.find((r: any) => r.name === "explore").enabled).toBe(true);
		expect(await call(id, { role: "explore", task: "x" })).toContain("Echo: x"); // the history keeps the earlier refusal; the new answer is the subagent's
	});
	test("an unknown role lists the available ones", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const out = await call(id, { role: "ghost", task: "x" });
		expect(out).toContain('subagent role');
		expect(out).toContain("available: explore");
	});

	test("the role policy: defined refuses a role with no file; any runs a read-only general subagent that takes the task as its instructions", async () => {
		const id = (await api("POST", "/sessions", { cwd: join(dir, "ws") })).json.id as string;
		const put = (b: object) => api("PUT", "/configuration/delegate", { policy: "defined", models: [], maxConcurrent: 4, maxCalls: 12, maxTurns: 30, ...b });
		expect((await api("GET", "/configuration")).json.tools.delegate).toMatchObject({ roles: "defined" });
		expect(await call(id, { role: "summarize", task: "x" })).toContain("subagent role");
		expect((await put({ roles: "any" })).json.delegate.roles).toBe("any");
		expect(await call(id, { role: "summarize", task: `!read ${JSON.stringify({ path: "note.txt" })}` })).toContain("secret-marker-42");
		// No write or shell for a free role: the denial comes back as a tool error, not a result.
		expect(await call(id, { role: "summarize", task: `!bash ${JSON.stringify({ command: "echo hi" })}` })).not.toContain("\\nhi");
		expect(await call(id, { role: "bad name!", task: "x" })).toContain("role names are letters");
		// A role file that exists but is switched off stays refused even under the free policy.
		await api("PUT", "/configuration/subagents/explore/enabled", { scope: "global", enabled: false });
		expect(await call(id, { role: "explore", task: "x" })).toContain("switched off in the settings");
		await api("PUT", "/configuration/subagents/explore/enabled", { scope: "global", enabled: true });
		// An update without `roles` (an older client) keeps the saved policy.
		expect((await api("PUT", "/configuration/delegate", { policy: "any", models: [], maxConcurrent: 4, maxCalls: 12, maxTurns: 30 })).json.delegate.roles).toBe("any");
		expect((await put({ roles: "defined" })).json.delegate.roles).toBe("defined");
		expect(await call(id, { role: "summarize", task: "x" })).toContain("subagent role");
	});

	test("GET /delegates lists the calls of active sessions with the model each ran on, a free role, and leaves closed sessions out", async () => {
		await api("PUT", "/configuration/delegate", { roles: "any", policy: "defined", models: [], maxConcurrent: 4, maxCalls: 12, maxTurns: 30 });
		const id = (await api("POST", "/sessions", {})).json.id as string;
		await call(id, { role: "explore.md", task: "first" });
		await call(id, { role: "adhoc", task: "second", model: "echo/ignored" }); // policy "defined": the asked model is not used
		await call(id, { task: "no role" }); // refused before it ran: not listed
		const runs = ((await api("GET", "/delegates")).json.runs as any[]).filter((r) => r.sessionId === id);
		expect(runs.map((r) => r.role)).toEqual(["explore", "adhoc"]);
		expect(runs[0]).toMatchObject({ free: false, model: `echo/${ECHO_MODEL.id}`, running: false, error: false, asked: null });
		expect(runs[0].doneAt).toBeGreaterThanOrEqual(runs[0].at);
		expect(runs[0].tokens).toBeGreaterThan(0);
		expect(runs[1]).toMatchObject({ free: true, asked: "echo/ignored", model: `echo/${ECHO_MODEL.id}` });
		await api("PATCH", `/sessions/${id}`, { closed: true });
		expect(((await api("GET", "/delegates")).json.runs as any[]).some((r) => r.sessionId === id)).toBe(false);
		await api("PUT", "/configuration/delegate", { roles: "defined", policy: "defined", models: [], maxConcurrent: 4, maxCalls: 12, maxTurns: 30 });
	});

	test("the delegate tool text follows the role policy", () => {
		const make = (roles: "defined" | "any") => buildTools(["delegate"], dir, [], { delegateRoles: () => roles })[0]!;
		expect(make("any").description).toContain("any other short name");
		expect((make("any").parameters as any).properties.role.description).toContain("any short name");
		expect(make("defined").description).not.toContain("any other short name");
		expect((make("defined").parameters as any).properties.role.description).not.toContain("any short name");
	});

	test("the delegate tool text lists the models a call may name, and offers no `model` when the role decides", () => {
		const make = (policy: "defined" | "allowlist" | "any", models: string[] = []) => buildTools(["delegate"], dir, [], { delegateModels: () => ({ policy, models }) })[0]!;
		const props = (t: ReturnType<typeof make>) => (t.parameters as any).properties;
		const listed = make("allowlist", ["a/fast", "b/strong"]);
		expect(props(listed).model.description).toContain("one of: a/fast, b/strong");
		expect(listed.description).not.toContain("a/fast"); // the ids once, in the parameter
		expect(listed.description).toContain("fast, cheap model");
		expect(props(make("any")).model.description).toContain("any configured model");
		expect(props(make("defined")).model).toBeUndefined();
		expect(make("defined").description).not.toContain("`model`");
		expect(props(make("defined")).thinking).toBeDefined();
		expect(props(make("any")).thinking.enum).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
	});

	test("peer and delegate schemas are decoupled from live chatModels; peer(action=list_models) returns grouped models", async () => {
		const peer = buildTools(["peer"], dir, [], { chatModels: () => ["a/fast", "a/strong", "b/other"] })[0]!;
		expect((peer.parameters as any).properties.model.description).toContain('peer(action="list_models")');
		expect((peer.parameters as any).properties.model.description).not.toContain("a: fast");
		const listed = await peer.execute("call-1", { action: "list_models" });
		const listedText = listed.content.map((c: any) => c.text ?? "").join("");
		expect(listedText).toContain("a: fast, strong; b: other");
		const emptyPeer = buildTools(["peer"], dir, [], {})[0]!;
		const emptyRes = await emptyPeer.execute("call-2", { action: "list_models" });
		expect(emptyRes.content.map((c: any) => c.text ?? "").join("")).toContain("No chat models");
		const free = buildTools(["delegate"], dir, [], { delegateModels: () => ({ policy: "any", models: [] }), chatModels: () => ["a/fast"] })[0]!;
		expect((free.parameters as any).properties.model.description).toContain('peer(action="list_models")');
		expect((free.parameters as any).properties.model.description).not.toContain("a: fast");
		expect(modelList(Array.from({ length: 45 }, (_, i) => `p/m${i}`))).toEndWith("(and 5 more)");
	});

	test("peer(action=list_models) marks agent CLI providers that delegate cannot use, only when listed", async () => {
		const text = async (ctx: object) => (await buildTools(["peer"], dir, [], ctx)[0]!.execute("c", { action: "list_models" })).content.map((c: any) => c.text ?? "").join("");
		const ids = () => ["api/a", "acp-agy/agy-1/neon", "acp-claude/claude1"];
		const marked = await text({ chatModels: ids, noDelegateProviders: () => ["acp-agy", "acp-codex"] });
		expect(marked).toContain("acp-agy: agy-1/neon");
		expect(marked).toEndWith("(acp-agy: sessions only, not for delegate)");
		expect(await text({ chatModels: ids, noDelegateProviders: () => [] })).not.toContain("not for delegate");
		expect(await text({ chatModels: ids })).not.toContain("not for delegate");
		expect(await text({ chatModels: () => [], noDelegateProviders: () => ["acp-agy"] })).toContain("No chat models");
	});

	test("a regular prompt skips provider enumeration and only builds its tools once", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const refresh = spyOn(app.sessions, "refreshChatModels");
		const tools = spyOn(app.sessions as unknown as { sessionTools(): unknown }, "sessionTools");
		try {
			for (let round = 1; round <= 2; round++) {
				expect((await api("POST", `/sessions/${id}/messages`, { text: "hello" })).status).toBe(202);
				await idle(id);
				expect(refresh).not.toHaveBeenCalled();
				expect(tools).toHaveBeenCalledTimes(round);
			}
		} finally { tools.mockRestore(); refresh.mockRestore(); }
	});

	test("a running session's peer tool supports list_models and keeps its schema cache-stable", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const n = upstream.requests.length;
		await api("POST", `/sessions/${id}/messages`, { text: '!peer {"action":"list_models"}' });
		await idle(id);
		const req = upstream.requests.slice(n).find((r: any) => r.body?.tools);
		const peer = (req!.body as any).tools.find((t: any) => t.function?.name === "peer");
		expect(peer.function.parameters.properties.model.description).toContain('peer(action="list_models")');
		expect(peer.function.parameters.properties.action.enum).toContain("list_models");
		const msgs = (await api("GET", `/sessions/${id}/messages`)).json.messages as any[];
		const toolRes = msgs.find((m) => m.message?.role === "toolResult" && m.message?.toolName === "peer");
		expect(toolRes?.message?.content?.[0]?.text).toContain(`echo: ${ECHO_MODEL.id}`);
	});

	test("a session's model may be given as provider/model in `model` alone", async () => {
		const made = (await api("POST", "/sessions", { model: `echo/${ECHO_MODEL.id}` })).json;
		expect([made.provider, made.model]).toEqual(["echo", ECHO_MODEL.id]);
		const set = (await api("PATCH", `/sessions/${made.id}`, { model: `echo/${ECHO_MODEL.id}` })).json;
		expect([set.provider, set.model]).toEqual(["echo", ECHO_MODEL.id]);
		expect((await api("POST", "/sessions", { model: "echo/nope" })).status).toBe(400);
	});

	test("switched off, the subagent tool is withheld from sessions", async () => {
		expect((await api("PUT", "/configuration/tools", { disabled: ["delegate"] })).json.disabled).toEqual(["delegate"]);
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const specs = (await api("GET", `/sessions/${id}/context`)).json.toolSpecs as { name: string; enabled: boolean }[];
		expect(specs.find((t) => t.name === "delegate")!.enabled).toBe(false);
		await api("PUT", "/configuration/tools", { disabled: [] });
		const again = (await api("GET", `/sessions/${id}/context`)).json.toolSpecs as { name: string; enabled: boolean }[];
		expect(again.find((t) => t.name === "delegate")!.enabled).toBe(true);
	});
});

test("zero-output recovery respects hidden fallbacks and the visible fallback effort", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pipaya-hidden-fallback-"));
	def(join(dir, "home", ".agents", "subagents"), "explore", "tools: [read]");
	const task = "delegate zero output";
	const prompt = "chat zero output";
	const ref = `echo/${ECHO_MODEL.id}`;
	const pinned = `Use $[${ref}] for this task`;
	let steer: (() => Promise<void>) | undefined;
	const firstUserText = (body: any) => {
		const content = body.messages.find((m: any) => m.role === "user")?.content;
		return typeof content === "string" ? content : content?.find((part: any) => part.type === "text")?.text;
	};
	const primary = startEchoUpstream(async (body) => {
		const last = body.messages.at(-1);
		if (last?.role === "user" && JSON.stringify(last).includes("also add tests")) {
			return { text: "Delegating", tool: { name: "delegate", args: JSON.stringify({ role: "explore", task, model: ECHO_MODEL.id }) } };
		}
		if (last?.role === "user" && JSON.stringify(last).includes(pinned)) {
			if (steer) {
				await steer();
				steer = undefined;
				return { text: "Planning" };
			}
			return { text: "Delegating", tool: { name: "delegate", args: JSON.stringify({ role: "explore", task, model: ref }) } };
		}
		if ([task, prompt].includes(firstUserText(body))) {
			return Response.json({ error: { message: "upstream stream closed with zero output" } }, { status: 502 });
		}
	});
	const fallback = startEchoUpstream();
	const app = await buildApp({ host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "t.db"), token: "t", workspaceRoot: join(dir, "ws"), logLevel: "silent" }, { strictResponses: true, extensionDirs: [], home: join(dir, "home") });
	const api = async (method: "GET" | "POST" | "PUT", url: string, payload?: Record<string, unknown>) =>
		app.server.inject({ method, url, headers: { authorization: "Bearer t" }, payload });
	try {
		expect((await api("PUT", "/configuration/providers/echo", echoProviderBody(primary.baseUrl))).statusCode).toBe(200);
		expect((await api("PUT", "/configuration/providers/fallback", echoProviderBody(fallback.baseUrl))).statusCode).toBe(200);
		expect((await api("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id })).statusCode).toBe(200);
		expect((await api("PUT", "/fallback-model", { model: { provider: "fallback", model: ECHO_MODEL.id } })).statusCode).toBe(200);
		// Production currently only hides ACP profiles. Simulate a registered API model hidden after selection.
		const registry = app.sessions["registry"];
		const isModelHidden = registry.isModelHidden;
		registry.isModelHidden = (provider, model) => provider === "fallback" || !!isModelHidden?.(provider, model);

		const run = async (text: string, join = false) => {
			const id = (await api("POST", "/sessions", {})).json().id as string;
			if (join) steer = async () => {
				await app.sessions.send(id, { mode: "steer", text: "also add tests" });
			};
			expect((await api("POST", `/sessions/${id}/messages`, { text })).statusCode).toBe(202);
			for (let i = 0; i < 500; i++) {
				if (!(await api("GET", `/sessions/${id}/status`)).json().running) {
					return ((await api("GET", `/sessions/${id}/messages`)).json().messages as any[]).map((m) => m.message);
				}
				await Bun.sleep(25);
			}
			throw new Error("session did not become idle");
		};
		const [chat, parent] = await Promise.all([run(prompt), run(`!delegate ${JSON.stringify({ role: "explore", task })}`)]);
		expect(fallback.requests).toHaveLength(0);
		for (const text of [task, prompt]) expect(primary.requests.filter((r) => firstUserText(r.body) === text)).toHaveLength(3);
		expect(chat.at(-1)).toMatchObject({ stopReason: "error", errorMessage: expect.stringContaining("zero output") });
		const result = parent.find((m) => m.role === "toolResult" && m.toolName === "delegate");
		expect(result?.isError).toBe(true);
		expect(JSON.stringify(result?.content)).toContain("zero output");

		// Once visible, a fallback uses its own allowed effort rather than the primary model's off.
		registry.isModelHidden = isModelHidden;
		expect((await api("PUT", "/configuration/providers/fallback", {
			...echoProviderBody(fallback.baseUrl), models: [{ ...ECHO_MODEL, reasoning: true, thinkingLevels: ["low", "high"] }],
		})).statusCode).toBe(200);
		expect((await api("PUT", "/fallback-model", { model: { provider: "fallback", model: ECHO_MODEL.id, thinkingLevel: "off" } })).statusCode).toBe(200);
		const stream = registry.models.streamSimple;
		const levels: unknown[] = [];
		registry.models.streamSimple = (model, ctx, options) => {
			if (model.provider === "fallback") levels.push(options?.reasoning);
			return stream(model, ctx, options);
		};
		try {
			await run(`!delegate ${JSON.stringify({ role: "explore", task })}`);
			expect(levels).toEqual(["low"]);
			const denied = await run(pinned);
			expect(JSON.stringify(denied)).toContain("choosing a subagent model is switched off");
			expect((await api("PUT", "/configuration/delegate", { policy: "any", models: [], maxConcurrent: 4, maxCalls: 12, maxTurns: 30 })).statusCode).toBe(200);
			const failed = await run(pinned);
			expect(JSON.stringify(failed.find(m => m.role === "toolResult"))).toContain("zero output");
			const joined = await run(pinned, true);
			expect(JSON.stringify(joined.find(m => m.role === "toolResult"))).toContain("zero output");
			expect(levels).toEqual(["low"]);
		} finally { registry.models.streamSimple = stream; }
	} finally {
		await app.close();
		primary.stop();
		fallback.stop();
		rmSync(dir, { recursive: true, force: true });
	}
}, { timeout: 55_000 });

describe("delegate usage in the session totals", () => {
	test("the subagent's tokens are added to the calling session", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pipaya-delegate-usage-"));
		def(join(dir, "home", ".agents", "subagents"), "explore", `model: echo/${ECHO_MODEL.id}\ntools: [read]`);
		const upstream = startEchoUpstream();
		const app = await buildApp({ host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "t.db"), token: "t", workspaceRoot: join(dir, "ws"), logLevel: "silent" }, { strictResponses: true, extensionDirs: [], home: join(dir, "home") });
		try {
			await app.server.listen({ host: "0.0.0.0", port: 0 });
			const base = `http://127.0.0.1:${(app.server.server.address() as { port: number }).port}`;
			const api = async (method: string, path: string, body?: unknown) => {
				const res = await fetch(base + path, { method, headers: { authorization: "Bearer t", "content-type": "application/json" }, body: body !== undefined ? JSON.stringify(body) : undefined });
				return { json: (await res.json()) as any };
			};
			await api("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl));
			await api("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id });
			const id = (await api("POST", "/sessions", {})).json.id as string;
			await api("POST", `/sessions/${id}/messages`, { text: `!delegate ${JSON.stringify({ role: "explore", task: "count me" })}` });
			for (let i = 0; i < 200 && (await api("GET", `/sessions/${id}/status`)).json.running; i++) await Bun.sleep(25);
			const msgs = ((await api("GET", `/sessions/${id}/messages`)).json.messages as any[]).map((m) => m.message);
			const result = msgs.find((m) => m.role === "toolResult" && m.toolName === "delegate");
			expect(result.details.usage.totalTokens).toBeGreaterThan(0);
			const mainOnly = msgs.filter((m) => m.role === "assistant").reduce((a, m) => a + (m.usage?.totalTokens ?? 0), 0);
			expect((await api("GET", `/sessions/${id}`)).json.usage.totalTokens).toBe(mainOnly + result.details.usage.totalTokens);
		} finally {
			await app.close();
			upstream.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("messages_delegate partial index backs delegateCalls queries", () => {
		const db = openDb(":memory:");
		try {
			const plan1 = db
				.query(
					`EXPLAIN QUERY PLAN
					 SELECT m.session_id FROM messages m JOIN sessions s ON s.id = m.session_id AND s.closed = 0, json_each(m.data, '$.content') c
					 WHERE m.role = 'assistant' AND instr(m.data, '"delegate"') > 0
					   AND json_extract(c.value, '$.type') = 'toolCall' AND json_extract(c.value, '$.name') = 'delegate'
					 ORDER BY m.created_at, m.seq`,
				)
				.all() as { detail: string }[];
			const plan2 = db
				.query(
					`EXPLAIN QUERY PLAN
					 SELECT m.session_id FROM messages m JOIN sessions s ON s.id = m.session_id AND s.closed = 0
					 WHERE m.role = 'toolResult' AND instr(m.data, '"delegate"') > 0 AND json_extract(m.data, '$.toolName') = 'delegate'`,
				)
				.all() as { detail: string }[];
			expect(plan1.some((r) => r.detail.includes("USING INDEX messages_delegate"))).toBe(true);
			expect(plan2.some((r) => r.detail.includes("USING INDEX messages_delegate"))).toBe(true);
		} finally {
			db.close();
		}
	});
});

describe("delegate without total limits", () => {
	let app: Awaited<ReturnType<typeof buildApp>>, base = "", dir = "", upstream: ReturnType<typeof startEchoUpstream>;
	const stallMs = 700;
	const api = async (method: string, path: string, body?: unknown) => {
		const res = await fetch(base + path, { method, headers: { authorization: "Bearer t", ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
		return (await res.json().catch(() => undefined)) as any;
	};
	const run = async (role: string, task: string) => {
		const { id } = await api("POST", "/sessions", { cwd: join(dir, "ws") });
		await api("POST", `/sessions/${id}/messages`, { text: `!delegate ${JSON.stringify({ role, task })}` });
		for (let i = 0; i < 600 && (await api("GET", `/sessions/${id}/status`)).running; i++) await Bun.sleep(25);
		return (await api("GET", `/sessions/${id}/messages`)).messages.map((m: any) => m.message).findLast((m: any) => m.role === "toolResult" && m.toolName === "delegate");
	};
	const textOf = (c: any) => (typeof c === "string" ? c : (c ?? []).map((x: any) => x.text ?? "").join(""));
	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "pipaya-delegate-free-"));
		mkdirSync(join(dir, "ws"), { recursive: true });
		def(join(dir, "home", ".agents", "subagents"), "open", "tools: [read, bash]");
		upstream = startEchoUpstream(async (body: any) => {
			const task = textOf(body?.messages?.find((m: any) => m.role === "user")?.content);
			const done = body.messages.filter((m: any) => m.role === "tool").length;
			if (task === "silent") return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
			if (task === "quiet tool" && !done) return { text: "", tool: { name: "bash", args: JSON.stringify({ command: `sleep ${(stallMs * 2) / 1000}; echo built` }) } };
			if (task === "many turns" && done < 40) return { text: "", tool: { name: "bash", args: JSON.stringify({ command: `echo ${done}` }) } };
			if (task === "big reads" && body.tools?.length) {
				writeFileSync(join(dir, "ws", "big.txt"), `${"word ".repeat(16)}\n`.repeat(500)); // about 10k tokens, the window is 8k
				return { text: "", tool: { name: "read", args: JSON.stringify({ path: "big.txt" }) } };
			}
			if (["quiet tool", "many turns", "big reads"].includes(task)) return { text: `done after ${done}` };
		});
		app = await buildApp({ host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "t.db"), token: "t", workspaceRoot: join(dir, "ws"), logLevel: "silent" }, { strictResponses: true, extensionDirs: [], home: join(dir, "home"), delegateStallMs: stallMs });
		await app.server.listen({ host: "0.0.0.0", port: 0 });
		base = `http://127.0.0.1:${(app.server.server.address() as { port: number }).port}`;
		const provider = echoProviderBody(upstream.baseUrl) as any;
		await api("PUT", "/configuration/providers/echo", provider);
		await api("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id });
	});
	afterAll(async () => { await app?.close(); upstream?.stop(); rmSync(dir, { recursive: true, force: true }); });

	test("a model that never answers is stopped as stalled", async () => {
		const r = await run("open", "silent");
		expect(r.details).toMatchObject({ limited: true, limit: "stalled" });
		expect(textOf(r.content)).toContain("stopped responding");
	}, 15_000);
	test("a tool that is silent for longer than the stall time finishes", async () => {
		const r = await run("open", "quiet tool");
		expect(textOf(r.content)).toBe("done after 1");
		expect(r.details.limited).toBe(false);
	}, 15_000);
	test("a role without maxTurns goes past the old default of 30", async () => {
		const r = await run("open", "many turns");
		expect(textOf(r.content)).toBe("done after 40");
		expect(r.details).toMatchObject({ turns: 41, limited: false });
	}, 30_000);
	test("a nearly full context window switches to reporting", async () => {
		const r = await run("open", "big reads");
		expect(r.details).toMatchObject({ limited: true, limit: "context" });
		expect(textOf(r.content)).toContain("context window was nearly full");
	}, 15_000);
	test("a policy saved before `no limit` drops the former defaults and keeps values that were picked", async () => {
		const db = new Database(join(dir, "t.db"));
		const put = (v: object) => db.query("INSERT INTO settings (key, data) VALUES ('delegate_policy', $d) ON CONFLICT(key) DO UPDATE SET data = $d").run({ $d: JSON.stringify({ policy: "any", models: [], maxConcurrent: 6, ...v }) });
		const read = async () => (await api("GET", "/configuration")).tools.delegate;
		put({ maxCalls: 50, maxTurns: 50 });
		expect(await read()).toMatchObject({ policy: "any", roles: "defined", maxCalls: 0, maxTurns: 0, maxMinutes: 0, stallMinutes: 10 });
		put({ maxCalls: 20, maxTurns: 100, maxMinutes: 60 });
		expect(await read()).toMatchObject({ maxCalls: 20, maxTurns: 0, maxMinutes: 60 });
		put({ maxCalls: 50, maxTurns: 30, maxMinutes: 30, stallMinutes: 10 }); // chosen after the change
		expect(await read()).toMatchObject({ maxCalls: 50, maxTurns: 30, maxMinutes: 30 });
		db.close();
	});
});
