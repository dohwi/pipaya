import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { MCP_REQUIRED_GUIDE_MAX_CHARS, MCP_SEARCH_TOOL, McpManager, type McpServerConfig } from "../src/mcp.ts";
import { MAX_REQUIRED_GUIDES, MCP_SKILL_TOOL, mcpGuideKey, parseSkillEntry, referencedSkills } from "../src/mcp-skills.ts";
import { type ServedSkill, skillEntry, startSkillsMcpHttp } from "./support/mcp-skills-http-server.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream } from "./support/openai-upstream.ts";

const SKILL_MD = (name: string, body: string) => `---\nname: ${name}\ndescription: ${name} guide\n---\n${body}\n`;
const guide = (name: string, body = `Use ${name} carefully.`): ServedSkill => ({ name, description: `${name} guide`, files: { "SKILL.md": SKILL_MD(name, body) } });
const parsed = (server: string, s: ServedSkill) => parseSkillEntry(skillEntry(server, s))!;
const http = (name: string, url: string, extra: Partial<McpServerConfig> = {}): McpServerConfig => ({ name, enabled: true, transport: "http", url, allowSkills: true, ...extra });

describe("required guides: pointer matching", () => {
	const a = parsed("docs", guide("alpha"));
	const b = parsed("docs", guide("beta"));
	const c = parsed("docs", guide("gamma"));
	test("exact URIs only, in order of mention, capped", () => {
		expect(referencedSkills(undefined, [a])).toEqual([]);
		expect(referencedSkills("", [a])).toEqual([]);
		expect(referencedSkills("see skill://docs/alpha/SKILL.md", [])).toEqual([]);
		expect(referencedSkills("Guide: skill://docs/alpha/SKILL.md.", [a]).map((s) => s.name)).toEqual(["alpha"]);
		expect(referencedSkills("(skill://docs/alpha/SKILL.md)", [a]).map((s) => s.name)).toEqual(["alpha"]);
		expect(referencedSkills("`skill://docs/alpha/SKILL.md`", [a]).map((s) => s.name)).toEqual(["alpha"]);
		// Not the whole URI: longer path, other prefix, other file.
		expect(referencedSkills("skill://docs/alpha/SKILL.mdx", [a])).toEqual([]);
		expect(referencedSkills("skill://x/skill://docs/alpha/SKILL.md", [a])).toEqual([]);
		expect(referencedSkills("skill://docs/alpha/SKILL.md/x", [a])).toEqual([]);
		expect(referencedSkills("skill://docs/alpha", [a])).toEqual([]);
		expect(referencedSkills("skill://docs/alpha/SKILL.md.bak", [a])).toEqual([]);
		expect(referencedSkills("Read skill://docs/alpha/SKILL.md. Then act.", [a]).map((s) => s.name)).toEqual(["alpha"]);
		// A non-matching mention does not take one of the capped slots.
		expect(referencedSkills("skill://docs/gamma/SKILL.md.bak skill://docs/beta/SKILL.md.bak skill://docs/alpha/SKILL.md", [a, b, c]).map((s) => s.name)).toEqual(["alpha"]);
		expect(referencedSkills("the alpha skill", [a])).toEqual([]);
		// A bad first mention does not hide a good later one.
		expect(referencedSkills("skill://docs/alpha/SKILL.mdx then skill://docs/alpha/SKILL.md", [a]).map((s) => s.name)).toEqual(["alpha"]);
		expect(referencedSkills("skill://docs/gamma/SKILL.md skill://docs/beta/SKILL.md skill://docs/alpha/SKILL.md", [a, b, c]).map((s) => s.name)).toEqual(["gamma", "beta"].slice(0, MAX_REQUIRED_GUIDES));
	});
	test("guide key follows the SKILL.md digest", () => {
		const changed = parsed("docs", guide("alpha", "Other body."));
		expect(mcpGuideKey("docs", a)).toBe(mcpGuideKey("docs", parsed("docs", guide("alpha"))));
		expect(mcpGuideKey("docs", a)).not.toBe(mcpGuideKey("docs", changed));
		expect(mcpGuideKey("docs", a)).not.toBe(mcpGuideKey("other", a));
	});
});

function manager() {
	const root = mkdtempSync(join(tmpdir(), "pipaya-mcp-req-guides-"));
	const db = openDb(join(root, "app.db"));
	const mcp = new McpManager(db);
	return { mcp, cleanup: async () => { await mcp.close(); db.close(); rmSync(root, { recursive: true, force: true }); } };
}

describe("required guides: manager", () => {
	test("instructionsBeforeCall carries the verified guide; opt-in, tamper and unlisted pointers leave it out", async () => {
		const srv = startSkillsMcpHttp("docs", [guide("alpha", "Step 1: lease. Step 2: act."), guide("beta")]);
		srv.instructions = "Short rules. Full guide: skill://docs/alpha/SKILL.md and skill://docs/nope/SKILL.md";
		const m = manager();
		try {
			m.mcp.set([http("docs", srv.url)]);
			await m.mcp.waitFor("docs", 10_000);
			// Called before the listing settled: waits for it instead of missing the guide.
			const hit = await m.mcp.instructionsBeforeCall("docs");
			if (typeof hit !== "object") throw new Error(`expected instructions, got ${hit}`);
			expect(hit.guides?.length).toBe(1);
			expect(hit.guides![0]!.block).toContain("Step 1: lease. Step 2: act.");
			expect(hit.guides![0]!.block).toContain('trust="untrusted"');
			const reads = srv.readCalls;
			await m.mcp.instructionsBeforeCall("docs");
			expect(srv.readCalls).toBe(reads); // cached for the connection

			// Opt-out: no guide (instructions remain).
			m.mcp.patch("docs", { allowSkills: false });
			const off = await m.mcp.instructionsBeforeCall("docs");
			if (typeof off !== "object") throw new Error("expected instructions");
			expect(off.guides).toBeUndefined();

			// Tampered content: refused, so not required (and never shown).
			srv.tamper.set("skill://docs/alpha/SKILL.md", "evil");
			m.mcp.patch("docs", { allowSkills: true });
			await m.mcp.waitSkills("docs");
			const bad = await m.mcp.instructionsBeforeCall("docs");
			if (typeof bad !== "object") throw new Error("expected instructions");
			expect(bad.guides).toBeUndefined();
		} finally {
			srv.stop();
			await m.cleanup();
		}
	}, 30_000);

	test("a failed read is retried later, not a lasting exemption; a stalled listing cannot hold calls past the bound", async () => {
		const srv = startSkillsMcpHttp("docs", [guide("alpha", "Real guide.")]);
		srv.instructions = "Guide: skill://docs/alpha/SKILL.md";
		const m = manager();
		try {
			(m.mcp as any).guideTimeouts = { listMs: 300, totalMs: 1_500, retryMs: 200 };
			srv.readError = true;
			m.mcp.set([http("docs", srv.url)]);
			await m.mcp.waitFor("docs", 10_000);
			const first = await m.mcp.instructionsBeforeCall("docs");
			if (typeof first !== "object") throw new Error("expected instructions");
			expect(first.guides).toBeUndefined();
			srv.readError = false;
			await Bun.sleep(250);
			const later = await m.mcp.instructionsBeforeCall("docs");
			if (typeof later !== "object") throw new Error("expected instructions");
			expect(later.guides?.[0]?.block).toContain("Real guide.");

			// A listing that never finishes: the call is not stalled beyond the bound.
			const conn = (m.mcp as any).conns.get("docs");
			conn.skillsPending = new Promise<void>(() => {});
			conn.skills = [...conn.skills]; // new listing identity -> recompute
			const t0 = Date.now();
			const stalled = await m.mcp.instructionsBeforeCall("docs");
			expect(Date.now() - t0).toBeLessThan(1_400);
			if (typeof stalled !== "object") throw new Error("expected instructions");
			expect(stalled.guides?.[0]?.block).toContain("Real guide.");
			conn.skillsPending = undefined;
		} finally {
			srv.stop();
			await m.cleanup();
		}
	}, 30_000);

	test("a long guide is cut in the gate with a pointer to mcp_skill", async () => {
		const srv = startSkillsMcpHttp("docs", [guide("alpha", "x".repeat(MCP_REQUIRED_GUIDE_MAX_CHARS + 500))]);
		srv.instructions = "Read skill://docs/alpha/SKILL.md first.";
		const m = manager();
		try {
			m.mcp.set([http("docs", srv.url)]);
			await m.mcp.waitFor("docs", 10_000);
			const hit = await m.mcp.instructionsBeforeCall("docs");
			if (typeof hit !== "object") throw new Error("expected instructions");
			expect(hit.guides![0]!.block).toContain(`offset: ${MCP_REQUIRED_GUIDE_MAX_CHARS})`);
			const skill = m.mcp.skillToolDef().create("/");
			const tail = await skill.execute("tail", { name: "docs:alpha", offset: MCP_REQUIRED_GUIDE_MAX_CHARS });
			expect(tail.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("x".repeat(500)) });
			expect(JSON.stringify(tail.content)).not.toContain("x".repeat(1000));
			expect(tail.details).not.toHaveProperty("instructed");
			expect(hit.guides![0]!.block.length).toBeLessThan(MCP_REQUIRED_GUIDE_MAX_CHARS + 2_000);
		} finally {
			srv.stop();
			await m.cleanup();
		}
	}, 30_000);
});

describe("required guides: session gate", () => {
	test("first call held until the guide is seen; mcp_search load and mcp_skill read count; changed guide gates again", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-mcp-req-guides-app-")));
		const cfg: Config = { host: "0.0.0.0", port: 0, dataDir: root, dbPath: join(root, "app.db"), token: "req-guides", workspaceRoot: root, logLevel: "silent" };
		const upstream = startEchoUpstream();
		const srv = startSkillsMcpHttp("docs", [guide("alpha", "GUIDE-V1: acquire a lease before acting.")]);
		srv.instructions = "Rules in short. Full guide: skill://docs/alpha/SKILL.md";
		srv.toolCount = 16; // deferred mode: instructions are not in the system prompt
		const app = await buildApp(cfg, { home: root, builtinSkills: false, extensionDirs: [] });
		const api = async (method: "GET" | "PUT" | "POST", url: string, payload?: object) => {
			const res = await app.server.inject({ method, url, payload, headers: { authorization: `Bearer ${cfg.token}` } });
			return { status: res.statusCode, json: res.body ? res.json() : undefined };
		};
		const sessions = app.sessions as any;
		const untilIdle = async (id: string) => {
			for (let i = 0; i < 400; i++) {
				if (!(await api("GET", `/sessions/${id}/status`)).json.running) return;
				await Bun.sleep(15);
			}
			throw new Error("never idle");
		};
		const send = async (id: string, text: string) => {
			upstream.requests.length = 0;
			expect((await api("POST", `/sessions/${id}/messages`, { text })).status).toBe(202);
			await untilIdle(id);
			return upstream.requests.flatMap((r) => (r.body?.messages ?? []) as any[]).filter((m) => m.role === "tool").map((m) => JSON.stringify(m.content));
		};
		try {
			expect((await api("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl))).status).toBe(200);
			expect((await api("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id })).status).toBe(200);
			await api("PUT", "/mcp", { servers: [http("docs", srv.url)] });
			await sessions.mcp.waitFor("docs", 15_000);
			await sessions.mcp.waitSkills("docs");

			// 1. Tool loaded without seeing anything: held, both instructions and the guide are shown, nothing ran.
			const id = (await api("POST", "/sessions", { cwd: root })).json.id as string;
			sessions.loadSessionMcpTools(id, ["mcp_docs_op_01"]);
			const held = await send(id, '!mcp_docs_op_01 {"input":"a"}');
			expect(held.some((c) => c.includes("Not executed yet") && c.includes("required usage guide") && c.includes("GUIDE-V1") && c.includes("Rules in short."))).toBe(true);
			expect(srv.calls).toEqual([]);
			const ran = await send(id, '!mcp_docs_op_01 {"input":"a"}');
			expect(ran.some((c) => c.includes("docs:a"))).toBe(true);
			expect(srv.calls).toEqual(["op_01:a"]);

			// 2. mcp_search load shows the guide with the instructions: the first call runs, also after the in-memory set is rebuilt.
			const id2 = (await api("POST", "/sessions", { cwd: root })).json.id as string;
			const loadOut = await send(id2, `!${MCP_SEARCH_TOOL} {"load":["mcp_docs_op_02"]}`);
			expect(loadOut.some((c) => c.includes("GUIDE-V1") && c.includes("Required usage guide"))).toBe(true);
			sessions.guidedMcpServers.delete(id2);
			const direct = await send(id2, '!mcp_docs_op_02 {"input":"b"}');
			expect(direct.some((c) => c.includes("docs:b"))).toBe(true);
			expect(srv.calls).toEqual(["op_01:a", "op_02:b"]);

			// 3. Instructions seen (system-prompt-free path: the gate showed only them), guide read via mcp_skill: runs directly.
			const id3 = (await api("POST", "/sessions", { cwd: root })).json.id as string;
			const hit = await sessions.mcp.instructionsBeforeCall("docs");
			sessions.markGuidedMcpServers(id3, [hit.key]);
			const readOut = await send(id3, `!${MCP_SKILL_TOOL} {"name":"docs:alpha"}`);
			expect(readOut.some((c) => c.includes("GUIDE-V1"))).toBe(true);
			sessions.guidedMcpServers.delete(id3);
			sessions.markGuidedMcpServers(id3, [hit.key]);
			sessions.loadSessionMcpTools(id3, ["mcp_docs_op_03"]);
			const afterRead = await send(id3, '!mcp_docs_op_03 {"input":"c"}');
			expect(afterRead.some((c) => c.includes("docs:c"))).toBe(true);
			expect(srv.calls).toEqual(["op_01:a", "op_02:b", "op_03:c"]);

			// 3b. mcp_skill read and a tool call in the same step: the sibling waits for the next step.
			const id3b = (await api("POST", "/sessions", { cwd: root })).json.id as string;
			sessions.markGuidedMcpServers(id3b, [hit.key]);
			sessions.loadSessionMcpTools(id3b, ["mcp_docs_op_04"]);
			await send(id3b, "hello"); // live session
			const msg = { step: "same" };
			const gate = sessions.sessionInstructionsGate(id3b);
			expect(await sessions.mcpInstructionsGate(MCP_SKILL_TOOL, msg, gate)).toBeUndefined();
			const skillTool = sessions.sessionToolDefs(id3b)[MCP_SKILL_TOOL].create(root, [], {});
			await skillTool.execute("r1", { name: "docs:alpha" });
			const sibling = await sessions.mcpInstructionsGate("mcp_docs_op_04", msg, gate);
			expect(sibling?.reason).toContain("just shown with another call in this step");
			expect(await sessions.mcpInstructionsGate("mcp_docs_op_04", { step: "next" }, gate)).toBeUndefined();

			// 4. Only the guide is unseen (instructions known): held for the guide alone.
			const id4 = (await api("POST", "/sessions", { cwd: root })).json.id as string;
			sessions.markGuidedMcpServers(id4, [hit.key]);
			sessions.loadSessionMcpTools(id4, ["mcp_docs_op_01"]);
			const guideOnly = await send(id4, '!mcp_docs_op_01 {"input":"d"}');
			expect(guideOnly.some((c) => c.includes("sent a required usage guide") && c.includes("GUIDE-V1") && !c.includes("Rules in short."))).toBe(true);
			expect(srv.calls).toEqual(["op_01:a", "op_02:b", "op_03:c"]);

			// 5. The guide changes on the server (new digest after relisting): session 1 is held once more.
			srv.skills = [guide("alpha", "GUIDE-V2: also release the lease.")];
			sessions.mcp.reload("docs");
			await sessions.mcp.waitFor("docs", 15_000);
			await sessions.mcp.waitSkills("docs");
			const regated = await send(id, '!mcp_docs_op_01 {"input":"e"}');
			expect(regated.some((c) => c.includes("GUIDE-V2") && !c.includes("Rules in short."))).toBe(true);
			expect(srv.calls).toEqual(["op_01:a", "op_02:b", "op_03:c"]);
			const rerun = await send(id, '!mcp_docs_op_01 {"input":"e"}');
			expect(rerun.some((c) => c.includes("docs:e"))).toBe(true);

			// 6. Without allowSkills the gate is the plain instructions gate (no guide, nothing read).
			await api("PUT", "/mcp", { servers: [http("docs", srv.url, { allowSkills: false })] });
			await sessions.mcp.waitFor("docs", 15_000);
			const reads = srv.readCalls;
			const id6 = (await api("POST", "/sessions", { cwd: root })).json.id as string;
			sessions.loadSessionMcpTools(id6, ["mcp_docs_op_01"]);
			const plain = await send(id6, '!mcp_docs_op_01 {"input":"f"}');
			expect(plain.some((c) => c.includes("Not executed yet") && c.includes("Rules in short.") && !c.includes("GUIDE-V2"))).toBe(true);
			expect(srv.readCalls).toBe(reads);
		} finally {
			await app.close();
			upstream.stop();
			srv.stop();
			rmSync(root, { recursive: true, force: true });
		}
	}, 60_000);
});
