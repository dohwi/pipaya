import { describe, expect, spyOn, test } from "bun:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { loadedBuiltins } from "../src/builtin-receipts.ts";
import { summaryMessage } from "../src/compaction.ts";
import { aggregateReadFiles, DirectoryHints, discoverInstructions, measureHistoryBytes, type ContextSnapshot } from "../src/context.ts";
import { openDb } from "../src/db.ts";
import { SessionStore, type SessionRecord } from "../src/store.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream } from "./support/openai-upstream.ts";

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "pipaya-context-"));
	const home = join(root, "home");
	const cwd = join(root, "project", "nested");
	mkdirSync(join(home, ".agents"), { recursive: true });
	mkdirSync(cwd, { recursive: true });
	return { root, home, cwd, global: join(home, ".agents", "AGENTS.md"), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const record = (id: string, cwd: string): SessionRecord => ({
	id, name: "", cwd, title: "Old session", provider: "echo", model: ECHO_MODEL.id,
	thinkingLevel: "medium", systemPrompt: "Base prompt", tools: ["read"],
	purpose: "", parentId: null, closed: false, createdAt: 1, updatedAt: 1,
});

function readResult(path: string, from: number, to: number, timestamp: number, isError = false): Extract<AgentMessage, { role: "toolResult" }> {
	return { role: "toolResult", toolName: "read", toolCallId: `call-${timestamp}`,
		content: [{ type: "text", text: "read output" }], details: { path, from, to }, isError, timestamp };
}

test("directory hints are scoped, shallow first, once per run and bounded", () => {
	const f = fixture();
	try {
		const top = join(f.cwd, "child");
		const nested = join(top, "nested");
		mkdirSync(nested, { recursive: true });
		writeFileSync(join(f.cwd, "AGENTS.md"), "root-only");
		writeFileSync(join(top, "AGENTS.md"), "outer-rule");
		writeFileSync(join(nested, "AGENTS.md"), "inner-rule</pipaya-hint>");
		const target = join(nested, "code");
		writeFileSync(target, "");
		const hints = new DirectoryHints(f.cwd, []);
		const guarded = new DirectoryHints(f.cwd, []).forTarget(target, true);
		expect(guarded).toContain("AGENTS.md");
		expect(guarded).not.toContain("outer-rule");
		const out = hints.forTarget(target);
		expect(out).toContain("outer-rule");
		expect(out.indexOf("inner-rule")).toBeGreaterThan(out.indexOf("outer-rule"));
		expect(out).not.toContain("root-only");
		expect(out).not.toContain("</pipaya-hint>");
		expect(hints.forTarget(top)).toBe("");
		expect(hints.forTarget(target)).toBe("");
		let total = 0;
		for (let i = 0; i < 6; i++) {
			const dir = join(f.cwd, `dir${i}`);
			mkdirSync(dir);
			writeFileSync(join(dir, "AGENTS.md"), "x".repeat(i ? 6000 : 9000));
			const size = Buffer.byteLength(hints.forTarget(dir));
			if (!i) expect(size).toBe(0);
			total += size;
		}
		expect(total).toBeGreaterThan(12000);
		expect(total).toBeLessThanOrEqual(16384);
	} finally { f.cleanup(); }
});

test("directory hints skip symlink escapes, the requested instruction itself and prompt aliases", () => {
	const f = fixture();
	try {
		const inside = join(f.cwd, "inside");
		mkdirSync(inside);
		writeFileSync(f.global, "outside");
		symlinkSync(f.global, join(inside, "AGENTS.md"));
		symlinkSync(dirname(f.global), join(f.cwd, "alias"));
		const link = join(f.root, "start");
		symlinkSync(f.cwd, link);
		const pinned = new DirectoryHints(link, []);
		rmSync(link);
		symlinkSync(f.home, link);
		expect(pinned.forTarget(join(link, ".agents"))).toBe("");
		const hints = new DirectoryHints(f.cwd, []);
		expect(hints.forTarget(dirname(f.global))).toBe("");
		expect(hints.forTarget(join(f.cwd, "alias"))).toBe("");
		expect(hints.forTarget(inside)).toBe("");
		const child = join(f.cwd, "child");
		mkdirSync(child);
		const path = join(child, "AGENTS.md");
		writeFileSync(path, "already present");
		symlinkSync(path, join(f.cwd, "AGENTS.md"));
		expect(hints.forTarget(path)).toBe("");
		expect(new DirectoryHints(f.cwd, discoverInstructions(f.cwd).instructions).forTarget(child)).toBe("");
	} finally { f.cleanup(); }
});

describe("instruction discovery", () => {
	test("global first, root-to-cwd ancestors next; contents/bytes exact and no child discovery", () => {
		const f = fixture();
		try {
			writeFileSync(f.global, "Global\n");
			writeFileSync(join(f.root, "AGENTS.md"), "Outer\n");
			writeFileSync(join(f.root, "project", "AGENTS.md"), "Project\n");
			writeFileSync(join(f.cwd, "AGENTS.md"), "로컬\n");
			mkdirSync(join(f.cwd, "child"));
			writeFileSync(join(f.cwd, "child", "AGENTS.md"), "must not load");
			const result = discoverInstructions(f.cwd, { home: f.home });
			const local = result.instructions.filter((i) => i.path.startsWith(realpathSync(f.root)));
			expect(local.map((i) => [i.scope, i.content])).toEqual([
				["global", "Global\n"], ["ancestor", "Outer\n"], ["ancestor", "Project\n"], ["cwd", "로컬\n"],
			]);
			expect(local.at(-1)?.bytes).toBe(Buffer.byteLength("로컬\n"));
			expect(result.warnings).toEqual([]);
		} finally { f.cleanup(); }
	});

	test("deduplicates canonical paths, preserves first scope and skips empty/whitespace files", () => {
		const f = fixture();
		try {
			writeFileSync(f.global, "Shared");
			symlinkSync(f.global, join(f.cwd, "AGENTS.md"));
			writeFileSync(join(f.root, "AGENTS.md"), "");
			writeFileSync(join(f.root, "project", "AGENTS.md"), " \n\t ");
			const result = discoverInstructions(f.cwd, { home: f.home });
			expect(result.instructions.filter((i) => i.path.startsWith(f.root))).toEqual([
				{ path: realpathSync(f.global), scope: "global", content: "Shared", bytes: 6 },
			]);
			expect(result.warnings).toEqual([]);
		} finally { f.cleanup(); }
	});

	test("warns for non-regular files and filesystem errors, ignores missing files", () => {
		const f = fixture();
		try {
			mkdirSync(f.global);
			const broken = join(f.root, "AGENTS.md");
			symlinkSync(broken, broken); // ELOOP: reliable error even when tests run as root.
			const fifo = join(f.cwd, "AGENTS.md");
			execFileSync("mkfifo", [fifo], { timeout: 1000 });
			const result = discoverInstructions(f.cwd, { home: f.home });
			expect(result.instructions.filter((i) => i.path.startsWith(f.root))).toEqual([]);
			expect(result.warnings.map((w) => w.path)).toEqual([f.global, broken, fifo]);
			expect(result.warnings[0]?.message).toContain("not a regular file");
			expect(result.warnings[1]?.message).toContain("Unable to load");
			expect(result.warnings[2]?.message).toContain("not a regular file");
		} finally { f.cleanup(); }
	});

	test("skips oversized files with explicit per-file/total warnings, accepts exact limits", () => {
		const f = fixture();
		try {
			writeFileSync(f.global, "123456");
			writeFileSync(join(f.root, "AGENTS.md"), "1234567");
			writeFileSync(join(f.root, "project", "AGENTS.md"), "12345");
			writeFileSync(join(f.cwd, "AGENTS.md"), "1234");
			const result = discoverInstructions(f.cwd, { home: f.home, maxFileBytes: 6, maxTotalBytes: 10 });
			expect(result.instructions.filter((i) => i.path.startsWith(f.root)).map((i) => i.content)).toEqual(["123456", "1234"]);
			expect(result.warnings.find((w) => w.path === join(f.root, "AGENTS.md"))?.message).toContain("per-file limit (6 bytes)");
			expect(result.warnings.find((w) => w.path === join(f.root, "project", "AGENTS.md"))?.message).toContain("total limit (10 bytes)");
		} finally { f.cleanup(); }
	});
});

describe("stored context and read traces", () => {
	test("first snapshot wins, survives database reopen, forks independently, cascades on delete", () => {
		const f = fixture();
		const path = join(f.root, "test.db");
		let db = openDb(path);
		try {
			let store = new SessionStore(db);
			store.create(record("parent", f.cwd));
			expect(store.context("parent")).toBeUndefined();
			const snapshot: ContextSnapshot = { cwd: f.cwd, capturedAt: 100, systemPrompt: "base", effectiveSystemPrompt: "base plus original", instructions: [], warnings: [], tools: ["read"] };
			expect(store.captureContext("parent", snapshot)).toEqual(snapshot);
			expect(store.captureContext("parent", { ...snapshot, effectiveSystemPrompt: "changed" })).toEqual(snapshot);
			store.appendMessage("parent", 0, readResult("a.txt", 1, 3, 50));
			db.close();
			db = openDb(path);
			store = new SessionStore(db);
			expect(store.context("parent")).toEqual(snapshot);
			store.create({ ...record("fork", f.cwd), parentId: "parent" });
			expect(store.copyMessages("parent", "fork", 0)).toBe(1);
			expect(store.context("fork")).toEqual(snapshot);
			store.delete("parent");
			expect(store.context("parent")).toBeUndefined();
			expect(store.context("fork")).toEqual(snapshot);
			expect(store.messages("fork")).toHaveLength(1);
			store.delete("fork");
			expect(db.query("SELECT COUNT(*) AS n FROM session_contexts").get()).toEqual({ n: 0 });
		} finally { db.close(); f.cleanup(); }
	});

	test("context metadata matches full history across append, same-seq edits, compaction, rollback and external writes", () => {
		const f = fixture(), file = join(f.root, "history.db");
		const db = openDb(file), second = openDb(file);
		try {
			const store = new SessionStore(db), id = "history";
			store.create(record(id, f.cwd));
			const check = (breakdown = true) => {
				const { summary, messages } = store.projection(id);
				const expected = [...(summary ? [summaryMessage(summary)] : []), ...messages.map(r => r.message)];
				const got = store.contextHistory(id, f.cwd, breakdown);
				expect(got.readFiles).toEqual(aggregateReadFiles(f.cwd, store.messages(id)));
				expect(got.builtins).toEqual(loadedBuiltins(expected));
				expect(got.historyBytes).toBe(breakdown ? measureHistoryBytes(expected) : undefined);
				return got;
			};
			const receipt = (name: string, isError = false) => ({ ...readResult("", 0, 0, 1, isError), toolName: "builtin_load", details: { loaded: [name] } });
			check(false);
			store.appendMessage(id, 0, receipt("sidebar"));
			check(false).builtins.clear();
			check(false);
			store.appendMessage(id, 1, receipt("mcp", true));
			store.appendMessage(id, 2, receipt("schedule"));
			check(false); check();
			store.addCompaction(id, { uptoSeq: 0, summary: "summary", tokensBefore: 100, usage: null });
			check(false); check();
			new SessionStore(second).replaceMessage(id, 2, receipt("mcp")); check();
			expect(() => db.transaction(() => {
				store.appendMessage(id, 3, receipt("server_settings")); check();
				throw Error("rollback");
			})()).toThrow("rollback");
			check();
			store.truncateFrom(id, 0); check();
			store.appendMessage(id, 0, readResult("a", 1, 2, 1));
			store.appendMessage(id, 2, { role: "user", content: "한글", timestamp: 2 });
			check(false); check().readFiles[0]!.ranges.length = 0; check();
			store.appendMessage(id, 3, readResult("a", 3, 4, 3));
			check(false); check();
			store.appendMessage(id, 1, readResult("b", 5, 6, 4)); check();
			store.addCompaction(id, { uptoSeq: 1, summary: "압축된 요약", tokensBefore: 12, usage: null }); check();
			store.replaceMessage(id, 3, readResult("c", 1, 5, 6)); check();
			expect(() => db.transaction(() => {
				store.appendMessage(id, 4, readResult("rolled-back", 1, 1, 7)); check();
				throw Error("rollback");
			})()).toThrow("rollback");
			store.appendMessage(id, 4, readResult("d", 2, 3, 8)); check();
			new SessionStore(second).replaceMessage(id, 4, readResult("external", 1, 1, 9)); check();
			store.truncateFrom(id, 1); check();
			store.delete(id); store.create(record(id, f.cwd)); check();
		} finally { second.close(); db.close(); f.cleanup(); }
	});

	test("aggregates persisted successful read results only, normalizes paths and merges ranges", () => {
		const f = fixture();
		const db = openDb(join(f.root, "test.db"));
		try {
			const store = new SessionStore(db);
			store.create(record("trace", f.cwd));
			const messages: AgentMessage[] = [
				readResult("./a.txt", 5, 10, 20), readResult(join(f.cwd, "a.txt"), 1, 5, 10),
				readResult("nested/../a.txt", 20, 25, 30), readResult("a.txt", 11, 19, 25, true),
				{ ...readResult("bash-only.txt", 1, 100, 100), toolName: "bash" },
				{ role: "user", content: "read a.txt lines 11-19", timestamp: 90 },
				{ ...readResult("ignored.txt", 1, 2, 80), details: {} },
				readResult("b.txt", 5, 2, 40), // successful empty/out-of-bounds read: no valid range
			];
			messages.forEach((m, seq) => store.appendMessage("trace", seq, m));
			expect(aggregateReadFiles(f.cwd, store.messages("trace"))).toEqual([
				{ path: join(f.cwd, "a.txt"), reads: 3, lastReadAt: 30, ranges: [{ from: 1, to: 10 }, { from: 20, to: 25 }] },
				{ path: join(f.cwd, "b.txt"), reads: 1, lastReadAt: 40, ranges: [] },
			]);
		} finally { db.close(); f.cleanup(); }
	});

	test("MCP receipts: loaded tools follow the last reset; detail strings are field-major and start after the cut", () => {
		const f = fixture();
		const db = openDb(join(f.root, "mcp-receipts.db"));
		try {
			const store = new SessionStore(db), id = "mcp";
			store.create(record(id, f.cwd));
			const receipt = (seq: number, toolName: string, details: Extract<AgentMessage, { role: "toolResult" }>["details"]) =>
				store.appendMessage(id, seq, { role: "toolResult", toolName, toolCallId: `call-${seq}`, isError: false, content: [{ type: "text", text: "body" }], details, timestamp: seq });
			receipt(0, "mcp_search", { loaded: ["alpha"] });
			receipt(1, "mcp_search", { loaded: ["beta"] });
			expect(store.loadedToolNames(id, "mcp_search")).toEqual(["alpha", "beta"]);
			receipt(2, "mcp_search", { reset: true, loaded: ["gamma", "", "delta"] });
			receipt(3, "mcp_search", { reset: true, loaded: ["epsilon", ""] });
			receipt(4, "mcp_search", { loaded: ["zeta", 2, "epsilon"] });
			expect(store.loadedToolNames(id, "mcp_search")).toEqual(["epsilon", "zeta", "epsilon"]);
			expect(store.loadedToolNames(id, "mcp_other")).toEqual([]);
			receipt(5, "mcp_skill", { guided: ["s1", "s1"], instructed: ["g1", ""] });
			receipt(6, "mcp_search", { guided: ["s2"], instructed: "not a list" });
			receipt(7, "read", { guided: ["ignored"] });
			const tools = ["mcp_search", "mcp_skill"], fields = ["guided", "instructed"];
			expect(store.toolResultDetailStrings(id, tools, fields, 0)).toEqual(["s1", "s1", "s2", "g1"]);
			expect(store.toolResultDetailStrings(id, tools, ["bad-field"], 0)).toEqual([]);
			expect(store.toolResultDetailStrings(id, tools, fields, 6)).toEqual([]); // nothing after the compaction cut
			expect(store.toolResultDetailStrings(id, ["read"], fields, 0)).toEqual(["ignored"]);
			expect(store.toolResultDetailStrings(id, tools, ["guided", "guided"], 5)).toEqual(["s2", "s2"]);
			receipt(8, "mcp_search", { reset: true });
			expect(store.loadedToolNames(id, "mcp_search")).toEqual([]);
			receipt(9, "mcp_search", { loaded: ["a", "b", "a", "c"] });
			expect(store.loadedToolNames(id, "mcp_search")).toEqual(["a", "b", "a", "c"]);
		} finally { db.close(); f.cleanup(); }
	});

	test("contextHistory keeps read traces across large previews and a legacy row without one", () => {
		const f = fixture();
		const db = openDb(join(f.root, "previews.db"));
		try {
			const store = new SessionStore(db), id = "reads";
			store.create(record(id, f.cwd));
			const text = (n: number) => [{ type: "text" as const, text: "x".repeat(n) }];
			store.appendMessage(id, 0, { role: "user", content: "go", timestamp: 0 });
			store.appendMessage(id, 1, { ...readResult("", 0, 0, 1), toolName: "bash", details: { exitCode: 0 }, content: text(5000) });
			// Written by an older build: a heavy read result with no projected preview at all.
			db.query("INSERT INTO messages (session_id, seq, role, data, created_at) VALUES (?, 2, 'toolResult', ?, 2)")
				.run(id, JSON.stringify({ role: "toolResult", toolName: "read", toolCallId: "legacy", content: text(5000), details: { path: "legacy.txt", from: 1, to: 4 }, isError: false, timestamp: 2 }));
			store.appendMessage(id, 3, readResult("a.txt", 1, 1, 3));
			store.appendMessage(id, 4, { ...readResult("", 0, 0, 4), toolName: "mcp_files_read", details: { path: "ignored.txt" }, content: text(9000) });
			store.appendMessage(id, 5, { ...readResult("", 0, 0, 5), toolName: "bash", details: { usage: { totalTokens: 22 } }, content: [{ type: "text", text: "한".repeat(2000) }] });
			store.replaceMessage(id, 3, { ...readResult("a.txt", 2, 3, 3), content: text(5000) });
			expect((db.query("SELECT seq FROM tool_previews WHERE session_id = ? ORDER BY seq").all(id) as { seq: number }[]).map((r) => r.seq)).toEqual([1, 3, 5]);
			// The preview join serves seq 1/3/5 from tool_previews; the legacy row at 2 has none and falls back in JS.
			const deferred = store.messages(id, { tail: 6, deferToolText: true });
			expect(deferred.map((m) => m.deferredTextBytes)).toEqual([undefined, 5000, 5000, 5000, undefined, 6000]);
			expect(JSON.stringify(deferred[4]!.message)).toContain("x".repeat(9000)); // a large MCP result stays whole
			const history = store.contextHistory(id, f.cwd, false);
			expect(history.readFiles).toEqual(aggregateReadFiles(f.cwd, store.messages(id)));
			expect(history.readFiles.map((r) => [r.path, r.reads, r.ranges])).toEqual([
				[join(f.cwd, "a.txt"), 1, [{ from: 2, to: 3 }]],
				[join(f.cwd, "legacy.txt"), 1, [{ from: 1, to: 4 }]],
			]);
			expect(history.historyBytes).toBeUndefined();
			const all = store.messages(id);
			expect(store.contextHistory(id, f.cwd, true).historyBytes).toBe(measureHistoryBytes(all.map(r => r.message)));
			expect(store.usage(id).totalTokens).toBe(0);
			expect(store.toolResults(id, "read")).toEqual([all[2]!, all[3]!]);
			store.addCompaction(id, { uptoSeq: 3, summary: "summary", tokensBefore: 100, usage: null });
			expect(store.archivedCalls(id, ["call-3", "legacy", "call-5"])).toEqual([all[2]!, all[3]!]);
			expect(store.contextHistory(id, f.cwd, true).historyBytes).toBe(measureHistoryBytes([summaryMessage("summary"), ...all.slice(4).map(r => r.message)]));
		} finally { db.close(); f.cleanup(); }
	});
});

describe("context API and application", () => {
	test("authenticated exact contract; preview has no effects; actual injection is stable across reload/restart/fork", async () => {
		const f = fixture();
		const upstream = startEchoUpstream();
		const cfg: Config = { host: "0.0.0.0", port: 0, dataDir: f.root, dbPath: join(f.root, "app.db"),
			token: "context-test", workspaceRoot: f.cwd, logLevel: "silent" };
		// No extension folders: the developer's own `~/.agents/extensions` would add to the system prompt compared below.
		const opts = { strictResponses: true, extensionDirs: [] };
		let app: App = await buildApp(cfg, opts);
		const api = async (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: object, authorized = true) => {
			const res = await app.server.inject({ method, url, payload, headers: authorized ? { authorization: `Bearer ${cfg.token}` } : {} });
			return { status: res.statusCode, json: res.body ? res.json() : undefined };
		};
		const run = async (id: string, text: string) => {
			expect((await api("POST", `/sessions/${id}/messages`, { text })).status).toBe(202);
			await app.sessions.idle();
		};
		try {
			expect((await api("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl))).status).toBe(200);
			expect((await api("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id })).status).toBe(200);
			writeFileSync(join(f.cwd, "AGENTS.md"), "Preview version");
			const id = (await api("POST", "/sessions", { cwd: f.cwd, tools: ["read"], systemPrompt: "Base" })).json.id as string;
			expect((await api("GET", `/sessions/${id}/context`, undefined, false)).status).toBe(401);
			expect((await api("GET", `/sessions/${id}/context?token=${cfg.token}`, undefined, false)).status).toBe(401);
			expect((await api("GET", "/sessions/missing/context")).status).toBe(404);
			const history = spyOn(app.sessions["store"], "contextHistory");
			const refresh = spyOn(app.sessions, "refreshChatModels");
			const pathsUrl = `/sessions/${id}/context?breakdown=0&view=paths`;
			const paths = await api("GET", pathsUrl);
			try {
				expect(paths.status).toBe(200);
				expect((await api("GET", pathsUrl, undefined, false)).status).toBe(401);
				expect((await api("GET", "/sessions/missing/context?view=paths")).status).toBe(404);
				expect((await api("GET", `/context?view=paths&cwd=${encodeURIComponent(f.cwd)}`)).json).toEqual(paths.json);
				expect(history).not.toHaveBeenCalled();
				expect(refresh).not.toHaveBeenCalled();
			} finally { history.mockRestore(); refresh.mockRestore(); }
			const preview = (await api("GET", `/sessions/${id}/context`)).json;
			expect(paths.json).toEqual({ instructions: preview.instructions.map(({ path }: { path: string }) => ({ path })) });
			expect(Object.keys(preview).sort()).toEqual(["instructionTarget", "cwd", "state", "capturedAt", "systemPrompt", "effectiveSystemPrompt", "instructions", "warnings", "tools", "toolSpecs", "systemPrompts", "skills", "skillsPrompt", "readFiles", "breakdown"].sort());
			expect(preview).toMatchObject({ cwd: f.cwd, state: "preview", capturedAt: null, systemPrompt: "Base", tools: ["read"], readFiles: [] });
			expect(preview.instructions.at(-1)).toEqual({ path: join(f.cwd, "AGENTS.md"), scope: "cwd", content: "Preview version", bytes: 15 });
			// Every tool the agent gets is listed as the model sees it, with why it is there.
			const specs = preview.toolSpecs as { name: string; description: string; parameters: any; source: string; enabled: boolean; bytes: number }[];
			const bySource = (src: string) => specs.filter((t) => t.source === src).map((t) => t.name);
			expect(bySource("session")).toEqual(["read"]);
			expect(bySource("always")).toEqual(["peer", "delegate", "workdir", "goal", "builtin_load"]);
			expect(specs.every((t) => t.enabled && t.description && t.bytes > t.description.length)).toBe(true);
			expect(specs.find((t) => t.name === "read")!.parameters).toMatchObject({ type: "object" });
			// The system's own wording is listed too, each entry with when it applies and its text.
			const prompts = preview.systemPrompts as { id: string; kind: string; when: string; text: string; active: boolean; bytes: number }[];
			expect(prompts.map((p) => p.id)).toEqual(expect.arrayContaining(["sdk-claude-code", "runtime-peer-message", "runtime-compaction-summary", "helper-compaction", "helper-describe", "helper-group-name", "helper-follow-up-suggestions"]));
			expect(prompts.every((p) => p.when && p.text && p.bytes === Buffer.byteLength(p.text))).toBe(true);
			expect(prompts.find((p) => p.id === "helper-compaction")!.text).toContain("You compress the earlier part");
			expect(prompts.find((p) => p.id === "runtime-peer-message")!.text).toContain("peer");
			// The echo model speaks openai-completions, so the Anthropic / Codex wording is listed but not active.
			expect(prompts.find((p) => p.id === "sdk-claude-code")!.active).toBe(false);
			expect(prompts.find((p) => p.id === "sdk-codex-default")!.active).toBe(false);
			// Before any session exists: the same preview for a new chat in that folder.
			expect((await api("GET", `/context?cwd=${encodeURIComponent(f.cwd)}`, undefined, false)).status).toBe(401);
			const fresh = (await api("GET", `/context?cwd=${encodeURIComponent(f.cwd)}`)).json;
			expect(fresh).toMatchObject({ cwd: f.cwd, state: "preview", capturedAt: null, readFiles: [] });
			expect(fresh.instructions.at(-1)).toEqual(preview.instructions.at(-1));
			expect(fresh.effectiveSystemPrompt).toContain("Preview version");
			for (const mode of ["steer", "follow_up"]) {
				expect((await api("POST", `/sessions/${id}/messages`, { text: "invalid", mode })).status).toBe(409);
			}
			expect((await api("POST", `/sessions/${id}/retry`, {})).status).toBe(409);
			const db = openDb(cfg.dbPath);
			try { expect(new SessionStore(db).context(id)).toBeUndefined(); } finally { db.close(); }
			expect(upstream.requests).toHaveLength(0);
			expect((await api("PATCH", `/sessions/${id}`, { systemPrompt: "Updated base" })).status).toBe(200);

			writeFileSync(join(f.cwd, "AGENTS.md"), "Applied version");
			writeFileSync(join(f.cwd, "sample.txt"), "one\ntwo\nthree\nfour\n");
			await run(id, '!read {"path":"sample.txt","offset":2,"limit":2}');
			const applied = (await api("GET", `/sessions/${id}/context`)).json;
			expect(applied.breakdown).toBeDefined();
			const light = (await api("GET", `/sessions/${id}/context?breakdown=0`)).json;
			expect(light.breakdown).toBeUndefined();
			expect(light.instructions).toEqual(applied.instructions);
			expect(applied.state).toBe("applied");
			expect(applied.systemPrompt).toBe("Updated base");
			expect(applied.capturedAt).toBeGreaterThan(0);
			expect(applied.effectiveSystemPrompt).toContain("Applied version");
			expect(applied.effectiveSystemPrompt).not.toContain("Preview version");
			expect(upstream.requests[0]?.body.messages.find((m: any) => m.role === "system" || m.role === "developer")?.content).toBe(applied.effectiveSystemPrompt);
			expect(applied.readFiles).toMatchObject([{ path: join(f.cwd, "sample.txt"), reads: 1, ranges: [{ from: 2, to: 3 }] }]);
			await run(id, '!read {"path":"missing.txt"}');
			expect((await api("GET", `/sessions/${id}/context`)).json.readFiles).toEqual(applied.readFiles);
			// AGENTS.md follows the disk like skills: an edit shows at once and reaches the model on the next run.
			const withoutCache = ({ cache: _c, breakdown, ...rest }: Record<string, unknown>): Record<string, unknown> => ({
				...rest,
				...(breakdown && typeof breakdown === "object" ? { breakdown: { ...(breakdown as Record<string, unknown>), historyBytes: undefined } } : {}),
			});
			const appliedStable = withoutCache(applied);
			expect(applied.cache).toMatchObject({ turns: 2 });
			writeFileSync(join(f.cwd, "AGENTS.md"), "Edited version");
			const edited = (await api("GET", `/sessions/${id}/context`)).json;
			expect(edited).toMatchObject({ state: "applied", capturedAt: applied.capturedAt, systemPrompt: "Updated base" });
			expect(edited.instructions.at(-1)).toMatchObject({ path: join(f.cwd, "AGENTS.md"), content: "Edited version" });
			expect(edited.effectiveSystemPrompt).toContain("Edited version");
			await run(id, "after edit");
			expect(upstream.requests.at(-1)?.body.messages[0].content).toBe(edited.effectiveSystemPrompt);
			writeFileSync(join(f.cwd, "AGENTS.md"), "Applied version");
			await run(id, "after revert");
			expect(upstream.requests.at(-1)?.body.messages[0].content).toBe(applied.effectiveSystemPrompt);
			expect(withoutCache((await api("GET", `/sessions/${id}/context`)).json)).toEqual(appliedStable);

			// Idle-agent eviction/reload without changing persistence.
			const manager = app.sessions as unknown as { live: Map<string, { lastActive: number }>; evictIdle(): void };
			manager.live.get(id)!.lastActive = 0;
			manager.evictIdle();
			expect(manager.live.has(id)).toBe(false);
			await run(id, "after eviction");
			expect(withoutCache((await api("GET", `/sessions/${id}/context`)).json)).toEqual(appliedStable);
			expect(upstream.requests.at(-1)?.body.messages[0].content).toBe(applied.effectiveSystemPrompt);
			await app.close();
			app = await buildApp(cfg, opts);
			expect(withoutCache((await api("GET", `/sessions/${id}/context`)).json)).toEqual(appliedStable);
			const models = join(f.cwd, ".agents", "models");
			mkdirSync(models, { recursive: true });
			const file = join(models, "restored.md");
			writeFileSync(file, `---\nmodels: ["${ECHO_MODEL.id}"]\n---\nAFTER-RESTART`);
			const query = `cwd=${encodeURIComponent(f.cwd)}&provider=echo&model=${ECHO_MODEL.id}`;
			const freshModel = (await api("GET", `/context?${query}`)).json;
			expect(freshModel.instructionTarget).toEqual({ provider: "echo", id: ECHO_MODEL.id });
			expect(freshModel.instructions.at(-1)).toMatchObject({ modelSpecific: true, content: "AFTER-RESTART" });
			expect((await api("GET", `/context?${query}&view=paths`)).json.instructions.at(-1)).toEqual({ path: file });
			await run(id, "after restart");
			expect(upstream.requests.at(-1)?.body.messages[0].content).toContain("AFTER-RESTART");
			rmSync(file);
			await run(id, "after removal");
			expect(upstream.requests.at(-1)?.body.messages[0].content).toBe(applied.effectiveSystemPrompt);

			const fork = (await api("POST", `/sessions/${id}/fork`, { atSeq: 0 })).json.id as string;
			expect(withoutCache((await api("GET", `/sessions/${fork}/context`)).json)).toEqual({ ...appliedStable, readFiles: [] });
			expect((await api("PATCH", `/sessions/${fork}`, { systemPrompt: "different" })).status).toBe(409);
			await run(fork, "fork run");
			expect(upstream.requests.at(-1)?.body.messages[0].content).toBe(applied.effectiveSystemPrompt);
			expect((await api("DELETE", `/sessions/${id}`)).status).toBe(204);
			expect((await api("GET", `/sessions/${id}/context`)).status).toBe(404);
			expect((await api("GET", `/sessions/${fork}/context`)).json.effectiveSystemPrompt).toBe(applied.effectiveSystemPrompt);

			mkdirSync(join(f.cwd, "pkg"));
			writeFileSync(join(f.cwd, "pkg", "AGENTS.md"), "pkg-rule");
			writeFileSync(join(f.cwd, "pkg", "code"), "sample");
			await run(fork, '!read {"path":"pkg/code"}');
			const request = upstream.requests.at(-1)!.body.messages;
			expect(request[0].content).toBe(applied.effectiveSystemPrompt);
			expect(request.at(-1).role).toBe("tool");
			expect(request.at(-1).content).toContain("pkg-rule");
			const listOnly = (await api("POST", "/sessions", { cwd: f.cwd, tools: ["ls"] })).json.id;
			await run(listOnly, '!ls {"path":"pkg"}');
			expect(JSON.stringify(upstream.requests.at(-1)!.body.messages)).not.toContain("pkg-rule");

			// An existing transcript without v6 snapshot remains preview until a real run.
			const legacyDb = openDb(cfg.dbPath);
			try {
				const store = new SessionStore(legacyDb);
				store.create(record("legacy", f.cwd));
				store.appendMessage("legacy", 0, { role: "user", content: "old request", timestamp: 1 });
			} finally { legacyDb.close(); }
			expect((await api("GET", "/sessions/legacy/context")).json.state).toBe("preview");
			writeFileSync(join(f.cwd, "AGENTS.md"), "Legacy next run");
			await run("legacy", "capture now");
			const legacy = (await api("GET", "/sessions/legacy/context")).json;
			expect(legacy.state).toBe("applied");
			expect(legacy.effectiveSystemPrompt).toContain("Legacy next run");
		} finally { await app.close(); upstream.stop(); f.cleanup(); }
	});
});

describe("tail paging of messages", () => {
	test("newest N come oldest-first and `before` pages back without gaps", () => {
		const f = fixture();
		const db = openDb(join(f.root, "tail.db"));
		try {
			const store = new SessionStore(db);
			store.create(record("s", f.cwd));
			for (let i = 0; i < 10; i++) store.appendMessage("s", i, { role: "user", content: `m${i}`, timestamp: i } as AgentMessage);
			const last = store.messages("s", { tail: 3 });
			expect(last.map((m) => m.seq)).toEqual([7, 8, 9]);
			const earlier = store.messages("s", { tail: 3, before: 7 });
			expect(earlier.map((m) => m.seq)).toEqual([4, 5, 6]);
			expect(store.messages("s", { tail: 50, before: 4 }).map((m) => m.seq)).toEqual([0, 1, 2, 3]);
			expect(store.messages("s")).toHaveLength(10);
		} finally { db.close(); f.cleanup(); }
	});
	test("`wholeTurn` reaches back to the prompt of a reply the page starts inside", () => {
		const f = fixture();
		const db = openDb(join(f.root, "turn.db"));
		try {
			const store = new SessionStore(db);
			store.create(record("s", f.cwd));
			// 0 user, 1..7 one reply (assistant / toolResult), 8 user, 9..11 its reply
			const roles = ["user", "assistant", "toolResult", "assistant", "toolResult", "assistant", "toolResult", "assistant", "user", "assistant", "toolResult", "assistant"];
			roles.forEach((role, i) => store.appendMessage("s", i, { role, content: `m${i}`, timestamp: i } as unknown as AgentMessage));
			const seqs = (o: Parameters<SessionStore["messages"]>[1]) => store.messages("s", o).map((m) => m.seq);
			expect(seqs({ tail: 6, wholeTurn: true })).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
			expect(seqs({ tail: 6 })).toEqual([6, 7, 8, 9, 10, 11]);
			expect(seqs({ tail: 4, wholeTurn: true })).toEqual([8, 9, 10, 11]); // already starts at a prompt
			expect(seqs({ tail: 2, before: 6, wholeTurn: true })).toEqual([0, 1, 2, 3, 4, 5]);
			expect(seqs({ tail: 2, before: 6, after: 2, wholeTurn: true })).toEqual([3, 4, 5]); // never at or below `after`
		} finally { db.close(); f.cleanup(); }
	});
});
