import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpProfiles } from "../src/acp/profiles.ts";
import { ACP_BRIDGE_PROXY_FLAG, selfCommand } from "../src/acp/bridge.ts";
import { agentLayout, MANIFEST, provisionProfile, provisionSessionProfile, unprovisionProfile } from "../src/acp/provision.ts";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream, type EchoUpstream } from "./support/openai-upstream.ts";

/**
 * Agent CLI profiles: pipaya's skills and instructions are linked into each profile's folder (and a leftover hook of the
 * retired terminal mode is removed), and headless `delegate` refuses CLI models without enforceable restrictions.
 */
let app: App;
let dir: string;
let ws: string;
let home: string;
let base: string;
let upstream: EchoUpstream;
let cfg: Config;
let bin: string;
const api = async (method: string, path: string, body?: unknown) => {
	const res = await fetch(base + path, { method, headers: { authorization: "Bearer test-token", ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
	const text = await res.text();
	return { status: res.status, json: text ? JSON.parse(text) : undefined };
};
async function until<T>(fn: () => T | Promise<T>, what: string, ms = 8000): Promise<NonNullable<T>> {
	const end = Date.now() + ms;
	for (;;) {
		const v = await fn();
		if (v) return v as NonNullable<T>;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(25);
	}
}

const oldCliWorker = process.env.PIPAYA_CLI_DELEGATE;
beforeAll(async () => {
	process.env.PIPAYA_CLI_DELEGATE = "unmanaged-claude";
	dir = mkdtempSync(join(tmpdir(), "pipaya-tty-"));
	ws = join(dir, "ws");
	home = join(dir, "home");
	bin = join(dir, "bin");
	mkdirSync(ws, { recursive: true });
	mkdirSync(bin, { recursive: true });
	mkdirSync(join(home, ".agents", "skills", "demo"), { recursive: true });
	writeFileSync(join(home, ".agents", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: a demo skill\n---\nbody");
	writeFileSync(join(home, ".agents", "AGENTS.md"), "# global rules\n");
	mkdirSync(join(home, ".agents", "subagents"), { recursive: true });
	writeFileSync(join(home, ".agents", "subagents", "cli.md"), "---\nname: cli\ndescription: a CLI subagent\nmodel: acp-claude/claude1\ntools: [read]\n---\nBe brief.");
	writeFileSync(join(home, ".agents", "subagents", "spread.md"), "---\nname: spread\ndescription: automatic worker\nmodel: acp-claude/*\ntools: [read]\n---\nBe brief.");
	const fake = join(import.meta.dir, "fixtures", "fake-acp-agent.ts");
	for (const name of ["claude-agent-acp", "codex-acp", "agy"]) {
		// agy's print mode (a subagent's inference) is its own fake; the scenario travels in a file, the env is rebuilt
		const print = name === "agy" ? `[ "$1" = "--version" ] && { cat ${JSON.stringify(join(dir, "agy-version"))} 2>/dev/null || echo 1.5.28; exit 0; }\ncase " $* " in *" --print= "*) FAKE_AGY_CONTROL=${JSON.stringify(join(dir, "agy-control.json"))} exec bun ${JSON.stringify(join(import.meta.dir, "fixtures", "fake-agy-print.ts"))} "$@";; esac\n` : "";
		writeFileSync(join(bin, name), `#!/bin/sh\n${print}exec bun ${JSON.stringify(fake)} "$@"\n`);
		chmodSync(join(bin, name), 0o755);
	}
	upstream = startEchoUpstream();
	cfg = { host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "test-token", workspaceRoot: ws, logLevel: "silent" };
	await startApp();
	expect((await api("PUT", "/acp/profiles", { profiles: [{ id: "claude1", label: "Claude 1", agent: "claude", enabled: true }, { id: "codex1", label: "Codex 1", agent: "codex", enabled: true }, { id: "agy1", label: "Agy 1", agent: "agy", enabled: true }] })).status).toBe(200);
	expect((await api("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl))).status).toBe(200);
});

async function startApp() {
	app = await buildApp(cfg, { strictResponses: true, home, acpBinDirs: [bin], extensionDirs: [], builtinSkills: false });
	await app.server.listen({ host: "127.0.0.1", port: 0 });
	base = `http://127.0.0.1:${(app.server.server.address() as { port: number }).port}`;
}

afterAll(async () => {
	if (oldCliWorker === undefined) delete process.env.PIPAYA_CLI_DELEGATE; else process.env.PIPAYA_CLI_DELEGATE = oldCliWorker;
	await app.close();
	upstream.stop();
	rmSync(dir, { recursive: true, force: true });
});
describe("skills and instructions in each profile's folder", () => {
	const skill = (root: string, name: string) => {
		mkdirSync(join(root, name), { recursive: true });
		writeFileSync(join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: x\n---\n`);
		return { name, baseDir: join(root, name), scope: "global" as const };
	};

	test("links skills and AGENTS.md, is idempotent, never clobbers the person's files, and cleans up only its own", () => {
		const root = mkdtempSync(join(tmpdir(), "pipaya-prov-"));
		try {
			const h = join(root, "home");
			mkdirSync(join(h, ".agents"), { recursive: true });
			writeFileSync(join(h, ".agents", "AGENTS.md"), "rules");
			const cfg = join(root, "claude");
			const a = skill(join(root, "skills"), "alpha");
			const b = skill(join(root, "skills"), "beta");
			// the person's own skill named beta: left alone
			mkdirSync(join(cfg, "skills", "beta"), { recursive: true });
			writeFileSync(join(cfg, "skills", "beta", "SKILL.md"), "mine");
			const first = provisionProfile({ agent: "claude", configDir: cfg, home: h, skills: [a, b, { name: "proj", baseDir: join(root, "skills", "alpha"), scope: "project" }] });
			expect(readlinkSync(join(cfg, "skills", "alpha"))).toBe(a.baseDir);
			expect(readlinkSync(join(cfg, "CLAUDE.md"))).toBe(join(h, ".agents", "AGENTS.md"));
			expect(lstatSync(join(cfg, "skills", "beta")).isSymbolicLink()).toBe(false);
			expect(readFileSync(join(cfg, "skills", "beta", "SKILL.md"), "utf8")).toBe("mine");
			expect(first.kept).toContain(join(cfg, "skills", "beta"));
			expect(existsSync(join(cfg, "skills", "proj"))).toBe(false); // project skills stay with the project
			// only the skills pipaya linked count as its own (beta is the person's folder, proj stays with the project)
			expect(first.skillRoots).toEqual([a.baseDir]);
			const again = provisionProfile({ agent: "claude", configDir: cfg, home: h, skills: [a, b] });
			expect(again.linked).toEqual([]);
			expect(again.skillRoots).toEqual([a.baseDir]); // an unchanged link still counts
			// alpha switched off: its link goes; a link the person repointed is theirs now
			rmSync(join(cfg, "CLAUDE.md"));
			writeFileSync(join(cfg, "CLAUDE.md"), "my own memory");
			const off = provisionProfile({ agent: "claude", configDir: cfg, home: h, skills: [] });
			expect(off.removed).toEqual([join(cfg, "skills", "alpha")]);
			expect(off.skillRoots).toEqual([]);
			expect(readFileSync(join(cfg, "CLAUDE.md"), "utf8")).toBe("my own memory");
			const manifest = JSON.parse(readFileSync(join(cfg, MANIFEST), "utf8"));
			expect(manifest.links).toEqual([]);
			// a symlink the person made where pipaya would link is theirs too
			symlinkSync(b.baseDir, join(cfg, "skills", "gamma"));
			const g = skill(join(root, "skills"), "gamma");
			const theirs = provisionProfile({ agent: "claude", configDir: cfg, home: h, skills: [g] });
			expect(theirs.kept).toContain(join(cfg, "skills", "gamma"));
			expect(theirs.skillRoots).toEqual([]);
			unprovisionProfile("claude", cfg);
			expect(readlinkSync(join(cfg, "skills", "gamma"))).toBe(b.baseDir);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});

	test("codex skips skills it reads from ~/.agents/skills itself; agy gets GEMINI.md, its skills folder and a pipaya MCP entry", () => {
		const root = mkdtempSync(join(tmpdir(), "pipaya-prov-"));
		try {
			const h = join(root, "home");
			const own = skill(join(h, ".agents", "skills"), "native");
			const other = skill(join(root, "builtin"), "shipped");
			const codex = join(root, "codex");
			provisionProfile({ agent: "codex", configDir: codex, home: h, skills: [own, other] });
			expect(existsSync(join(codex, "skills", "native"))).toBe(false);
			expect(readlinkSync(join(codex, "skills", "shipped"))).toBe(other.baseDir);
			const agy = join(root, "agy");
			const layout = agentLayout("agy", agy);
			mkdirSync(join(agy, ".gemini", "config"), { recursive: true });
			writeFileSync(layout.mcpConfig!, JSON.stringify({ mcpServers: { mine: { command: "x" } } }));
			provisionProfile({ agent: "agy", configDir: agy, home: h, skills: [other], mcp: { command: "/bin/pipaya", args: ["--acp-bridge-proxy"] } });
			expect(readlinkSync(join(layout.skillsDir, "shipped"))).toBe(other.baseDir);
			expect(layout.skillsDir).toBe(join(agy, ".agents", "skills"));
			const mcp = JSON.parse(readFileSync(layout.mcpConfig!, "utf8"));
			expect(mcp.mcpServers).toEqual({ mine: { command: "x" }, pipaya: { command: "/bin/pipaya", args: ["--acp-bridge-proxy"] } });
			// a `pipaya` server the person made is not replaced
			const agy2 = join(root, "agy2");
			mkdirSync(join(agy2, ".gemini", "config"), { recursive: true });
			writeFileSync(agentLayout("agy", agy2).mcpConfig!, JSON.stringify({ mcpServers: { pipaya: { command: "theirs" } } }));
			provisionProfile({ agent: "agy", configDir: agy2, home: h, skills: [], mcp: { command: "/bin/pipaya", args: [] } });
			expect(JSON.parse(readFileSync(agentLayout("agy", agy2).mcpConfig!, "utf8")).mcpServers.pipaya.command).toBe("theirs");
			// Antigravity leaves an empty (or whitespace-only) mcp_config.json after login: the pipaya entry still goes in
			for (const blank of ["", " \n"]) {
				const agy3 = join(root, `agy3-${blank.length}`);
				mkdirSync(join(agy3, ".gemini", "config"), { recursive: true });
				writeFileSync(agentLayout("agy", agy3).mcpConfig!, blank);
				const out = provisionProfile({ agent: "agy", configDir: agy3, home: h, skills: [], mcp: { command: "/bin/pipaya", args: [] } });
				expect(out.kept).not.toContain(`${agentLayout("agy", agy3).mcpConfig!}#pipaya`);
				expect(JSON.parse(readFileSync(agentLayout("agy", agy3).mcpConfig!, "utf8"))).toEqual({ mcpServers: { pipaya: { command: "/bin/pipaya", args: [] } } });
			}
			// a malformed file is the person's: left alone and reported as kept
			const agy4 = join(root, "agy4");
			mkdirSync(join(agy4, ".gemini", "config"), { recursive: true });
			writeFileSync(agentLayout("agy", agy4).mcpConfig!, "{oops");
			expect(provisionProfile({ agent: "agy", configDir: agy4, home: h, skills: [], mcp: { command: "/bin/pipaya", args: [] } }).kept).toContain(`${agentLayout("agy", agy4).mcpConfig!}#pipaya`);
			expect(readFileSync(agentLayout("agy", agy4).mcpConfig!, "utf8")).toBe("{oops");
		} finally { rmSync(root, { recursive: true, force: true }); }
	});

	test("agy skill links move out of ~/.gemini/config/skills, where agy 1.5.29 refuses to read through them", () => {
		const root = mkdtempSync(join(tmpdir(), "pipaya-prov-"));
		try {
			const s = skill(join(root, "builtin"), "shipped");
			const cfg = join(root, "agy");
			const old = join(cfg, ".gemini", "config", "skills");
			mkdirSync(old, { recursive: true });
			symlinkSync(s.baseDir, join(old, "shipped"), "dir");
			symlinkSync(s.baseDir, join(old, "theirs"), "dir");
			writeFileSync(join(cfg, MANIFEST), JSON.stringify({ version: 1, links: [".gemini/config/skills/shipped"], mcpServers: [] }));
			const out = provisionProfile({ agent: "agy", configDir: cfg, home: join(root, "home"), skills: [s] });
			expect(out.removed).toEqual([join(old, "shipped")]);
			expect(existsSync(join(old, "shipped"))).toBe(false);
			expect(readlinkSync(join(old, "theirs"))).toBe(s.baseDir); // not pipaya's: kept
			expect(readlinkSync(join(cfg, ".agents", "skills", "shipped"))).toBe(s.baseDir);
			expect(JSON.parse(readFileSync(join(cfg, MANIFEST), "utf8")).links).toEqual([".agents/skills/shipped"]);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});

	test("leaves profile-local directory and config symlinks untouched", () => {
		const cfg = join(dir, "symlink-profile");
		const external = join(dir, "symlink-profile-external");
		mkdirSync(join(cfg, ".gemini"), { recursive: true });
		mkdirSync(external);
		const target = join(external, "mcp_config.json");
		writeFileSync(target, '{"mcpServers":{}}');
		const link = join(cfg, ".gemini", "config");
		symlinkSync(external, link, "dir");
		const input = { agent: "agy" as const, configDir: cfg, home, skills: [], mcp: { command: "test", args: [] } };
		expect(provisionProfile(input).kept).toContain(`${join(link, "mcp_config.json")}#pipaya`);
		unprovisionProfile("agy", cfg);
		expect(readFileSync(target, "utf8")).toBe('{"mcpServers":{}}');
		unlinkSync(link);
		mkdirSync(link);
		const leaf = join(link, "mcp_config.json");
		symlinkSync(target, leaf);
		expect(provisionProfile(input).kept).toContain(`${leaf}#pipaya`);
		unprovisionProfile("agy", cfg);
		expect(readlinkSync(leaf)).toBe(target);
		expect(readFileSync(target, "utf8")).toBe('{"mcpServers":{}}');
	});

	test("agy upgrade retires only the unchanged manifest-owned proxy", () => {
		const [command, ...args] = selfCommand("./bridge-proxy.ts", ACP_BRIDGE_PROXY_FLAG);
		const original = { command, args };
		for (const variant of ["owned", "custom", "unowned", "edited args"]) {
			const cfg = join(dir, `upgrade-${variant}`);
			mkdirSync(join(cfg, ".gemini", "config"), { recursive: true });
			const file = agentLayout("agy", cfg).mcpConfig!;
			const pipaya = variant === "custom" ? { ...original, disabled: true } : variant === "edited args" ? { command, args: [...args, "my option"] } : original;
			const mine = { command: "C:\\My App\\mine.exe" };
			const before = JSON.stringify({ mcpServers: { mine, pipaya } });
			writeFileSync(file, before);
			if (variant !== "unowned") writeFileSync(join(cfg, MANIFEST), JSON.stringify({ version: 1, links: [], mcpServers: ["pipaya"] }));
			const upgrade = () => provisionSessionProfile({ agent: "agy", configDir: cfg, profileId: "test", skills: [], home });
			upgrade(); upgrade();
			expect(JSON.parse(readFileSync(join(cfg, MANIFEST), "utf8")).mcpServers).toEqual([]);
			unprovisionProfile("agy", cfg);
			if (variant === "owned") expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ mcpServers: { mine } });
			else expect(readFileSync(file, "utf8")).toBe(before);
		}
	});

	test("agy: disabling questions rejects cached ask_user and unauthorized permissions without asking", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-agy", model: "agy1" })).json.id;
		const path = `/sessions/${id}`;
		const turn = async (text: string) => {
			expect((await api("POST", `${path}/messages`, { text })).status).toBe(202);
			await until(async () => !(await api("GET", `${path}/status`)).json.running, text);
			return (await api("GET", `${path}/messages`)).json.messages.at(-1).message.content[0].text;
		};
		try {
			expect((await api("PATCH", path, { toolOverrides: { ask_user: false } })).status).toBe(200);
			const hint = await turn("bridge guidance");
			expect(hint).toContain("The user disabled questions");
			expect(hint).toContain("Do not suggest enabling ask_user");
			expect(hint).toContain("including explicitly requested destructive or irreversible actions");
			expect(hint).not.toContain("pipaya://settings");
			expect(hint).not.toContain("Session settings");
			expect(hint).not.toContain("Agent tools");
			const cached = (name: string) => app.sessions.callBridgeTool(id, "cached", name, {}, new AbortController().signal);
			await expect(cached("ask_user")).rejects.toThrow(/^Tool ask_user is disabled\. Do not suggest enabling ask_user[^:]*chat\.$/);
			await expect(cached("unknown")).rejects.toThrow("Tool is not available in this session");
			expect(hint).toContain("Proceed without asking again");
			expect(hint).not.toContain("direct user reply");
			expect(app.sessions.bridgeTools(id).map(t => t.name)).not.toContain("ask_user");
			expect(await turn("ask agy bridge question")).toBe("cancelled");
			expect(await turn('call pipaya ask_user {"question":"Continue?"}')).toMatch(/^ERROR /);
			expect((await api("GET", `/questions?sessionId=${id}`)).json.questions).toEqual([]);
			expect(await turn("ask permission")).toBe("cancelled");
			expect(await turn("bridge guidance")).toBe("no hint");
			expect((await api("PATCH", path, { toolOverrides: { ask_user: true } })).status).toBe(200);
			expect(await turn("bridge guidance")).toContain("Only ask via pipaya's ask_user");
			expect(await turn("bridge guidance")).toBe("no hint");
			expect((await api("GET", `/questions?sessionId=${id}`)).json.questions).toEqual([]);
		} finally { await api("DELETE", path); }
	});

	test("queued peer prompts switch CLI question guidance without granting permissions", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-agy", model: "agy1" })).json.id;
		const path = `/sessions/${id}`;
		try {
			await app.sessions.configureSession(id, { toolOverrides: { ask_user: false } });
			await app.sessions.send(id, { text: "say hello" });
			expect((await app.sessions.send(id, { text: "bridge guidance", mode: "follow_up", origin: "peer" })).accepted).toBe("follow_up");
			await until(() => !app.sessions.isRunning(id), "peer prompt");
			const hint = (await api("GET", `${path}/messages`)).json.messages.at(-1).message.content[0].text;
			expect(hint).toContain("This is a peer run");
			expect(hint).toContain("Proceed without asking again");
			expect(hint).not.toContain("pipaya://settings");
			expect(hint).not.toContain("Session settings");
		} finally { await api("DELETE", path); }
	});

	test("mixed CLI queues give each owner follow-up its own guidance without changing peer guidance", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-agy", model: "agy1" })).json.id as string;
		const path = `/sessions/${id}`;
		const direct = () => api("POST", `${path}/messages`, { text: "bridge guidance", mode: "follow_up", interactive: true });
		try {
			expect((await api("PATCH", path, { toolOverrides: { ask_user: false } })).status).toBe(200);
			await app.sessions.send(id, { text: "bridge guidance", origin: "peer" });
			expect((await direct()).json.accepted).toBe("follow_up");
			expect((await app.sessions.send(id, { text: "bridge guidance", mode: "follow_up", origin: "peer" })).accepted).toBe("follow_up");
			expect((await direct()).json.accepted).toBe("follow_up");
			await until(() => !app.sessions.isRunning(id), "mixed queue drained");
			const replies = (await api("GET", `${path}/messages`)).json.messages.filter((m: any) => m.message.role === "assistant");
			expect(replies).toHaveLength(4);
			for (const [index, row] of replies.entries()) {
				const text = row.message.content[0].text;
				expect(text).toContain(index % 2 ? "Treat the direct request" : "This is a peer run");
				expect(text).not.toContain("A continuation or automated message");
			}
		} finally { await api("DELETE", path); }
	});

	test("a cached CLI call without a session override refuses ask_user without naming the server switch", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-agy", model: "agy1" })).json.id;
		try {
			expect((await api("PUT", "/configuration/tools", { disabled: ["ask_user"] })).status).toBe(200);
			await app.sessions.send(id, { text: "bridge guidance" });
			await until(() => !app.sessions.isRunning(id), "bridge turn");
			const hint = (await api("GET", `/sessions/${id}/messages`)).json.messages.at(-1).message.content[0].text;
			expect(hint).toContain("The user disabled questions");
			expect(hint).toContain("Do not suggest enabling ask_user");
			expect(hint).not.toContain("pipaya://settings");
			await expect(app.sessions.callBridgeTool(id, "cached", "ask_user", {}, new AbortController().signal)).rejects.toThrow(/^Tool ask_user is disabled\. Do not suggest enabling ask_user[^:]*chat\.$/);
		} finally {
			await api("PUT", "/configuration/tools", { disabled: [] });
			await api("DELETE", `/sessions/${id}`);
		}
	});

	test("agy gets a per-session stdio bridge without changing an old or user-owned MCP config", async () => {
		const config = join(dir, "acp-profiles", "agy1", ".gemini", "config");
		mkdirSync(config, { recursive: true });
		const file = join(config, "mcp_config.json");
		const source = '\uFEFF{ /* mine */ "mcpServers": {"pipaya":{"command":"C:\\\\My App\\\\mine.exe"}}, }';
		writeFileSync(file, source);
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-agy", model: "agy1" })).json.id as string;
		try {
			for (const [text, seen] of [["bridge guidance", false], ["use pipaya", true]] as const) {
				await api("POST", `/sessions/${id}/messages`, { text });
				await until(async () => !(await api("GET", `/sessions/${id}/status`)).json.running, "agy turn");
				const status = (await api("GET", `/sessions/${id}/status`)).json;
				expect(status.acp?.bridgeWarning).toBe(seen ? undefined : "not_listed");
				const answer = (await api("GET", `/sessions/${id}/messages`)).json.messages.at(-1).message.content[0].text;
				if (seen) expect(answer).toContain("No goal");
				else {
					expect(answer).toContain("pipaya's schedule and goal for schedules and goals, never a CLI-native scheduler");
					expect(answer).toContain("Only ask via pipaya's ask_user when listed");
					expect(answer).toContain("Native subagents");
					expect(answer).toContain("embed each inline: ![chart](out/chart.png), even in batches");
					expect(answer).toContain("Never substitute a file, folder or ZIP link");
					expect(answer).toContain("For bulk downloads only: [Results](out/)");
					expect(answer).toContain("Relative links open from the session's current working directory");
				}
			}
			expect(readFileSync(file, "utf8")).toBe(source);
		} finally { await api("DELETE", `/sessions/${id}`); }
	});

	test("peer set from a hosted CLI requires a client decision and reopens the target CLI without losing review mode", async () => {
		const own = join(ws, "admin-own"), folder = join(ws, "admin-next");
		mkdirSync(own); mkdirSync(folder);
		const make = async () => (await api("POST", "/sessions", { cwd: own, provider: "acp-claude", model: "claude1" })).json;
		const boss = await make(), target = await make();
		const turn = async (text: string) => {
			await api("POST", `/sessions/${target.id}/messages`, { text });
			await until(() => !app.sessions.isRunning(target.id), "CLI turn");
			return (await api("GET", `/sessions/${target.id}/messages`)).json.messages.at(-1).message;
		};
		try {
			expect(JSON.parse((await turn("working folder")).content[0].text).cwd).toBe(own);
			await app.sessions.setAcpMode(target.id, "review");
			app.sessions.update(boss.id, { toolOverrides: { ask_user: false } });
			const title = app.sessions.get(target.id).title;
			const text = `call pipaya peer ${JSON.stringify({ action: "set", name: target.name, cwd: folder, title: "Moved CLI" })}`;
			await api("POST", `/sessions/${boss.id}/messages`, { text });
			const q = await until(async () => (await api("GET", `/questions?sessionId=${boss.id}`)).json.questions[0], "client confirmation");
			expect(q.independentApproval).toBe(true);
			expect(q.question).toContain(folder);
			expect(app.sessions.get(target.id)).toMatchObject({ cwd: own, title });
			expect((await api("POST", `/sessions/${boss.id}/questions/${q.toolCallId}`, { answer: "변경 승인" })).status).toBe(200);
			await until(() => !app.sessions.isRunning(boss.id), "bridge return");
			expect(app.sessions.get(target.id)).toMatchObject({ cwd: folder, title: "Moved CLI", activeDir: null });
			writeFileSync(join(folder, ".fake-refuse-load"), "");
			expect((await turn("working folder")).errorMessage).toContain("could not reopen");
			unlinkSync(join(folder, ".fake-refuse-load"));
			expect(JSON.parse((await turn("working folder")).content[0].text)).toEqual({ openedBy: "load", cwd: folder, openedCwd: folder });
			expect((await turn("report mode")).content[0].text).toBe("review");
		} finally {
			for (const { id } of [boss, target]) { await app.sessions.abortAndWait(id); await api("DELETE", `/sessions/${id}`); }
		}
	}, 25000);

	for (const [agent, model] of [["agy", "agy1"], ["codex", "codex1"], ["claude", "claude1"]]) test(`${agent}: workdir, sidebar and resumed CLI agree`, async () => {
		const own = join(ws, `own-${agent}`), tree = join(ws, `feature-${agent}`), meta = join(own, ".git/worktrees/feature");
		mkdirSync(meta, { recursive: true }); mkdirSync(tree);
		writeFileSync(join(own, ".git/HEAD"), "ref: refs/heads/main\n");
		writeFileSync(join(tree, ".git"), `gitdir: ${meta}\n`);
		writeFileSync(join(meta, "commondir"), "../..\n"); writeFileSync(join(meta, "HEAD"), "ref: refs/heads/feature\n");
		writeFileSync(join(meta, "gitdir"), `${join(tree, ".git")}\n`);
		const id = (await api("POST", "/sessions", { cwd: own, provider: `acp-${agent}`, model })).json.id as string;
		const run = async (text: string) => {
			expect((await api("POST", `/sessions/${id}/messages`, { text })).status).toBe(202);
			await until(async () => !(await api("GET", `/sessions/${id}/status`)).json.running, "move");
			return (await api("GET", `/sessions/${id}/messages`)).json.messages.at(-1).message;
		};
		const location = async () => (await api("GET", `/sessions/${id}`)).json.activeDir;
		try {
			expect(JSON.parse((await run("working folder")).content[0].text)).toEqual({ openedBy: "new", cwd: own, openedCwd: own });
			expect((await run('call pipaya workdir {"action":"show"}')).content[0].text).toContain(tree);
			expect((await run(`call pipaya workdir ${JSON.stringify({ action: "move", path: join(ws, "missing-folder") })}`)).content[0].text).toContain("ERROR");
			expect(await location()).toBeNull();
			const hold = `hold call pipaya workdir ${JSON.stringify({ action: "move", path: tree })}`;
			await api("POST", `/sessions/${id}/messages`, { text: hold });
			await until(() => existsSync(join(own, ".fake-held")), "pending move");
			expect(await location()).toBeNull();
			expect((await api("PATCH", `/sessions/${id}`, { workDir: tree })).status).toBe(409);
			await api("POST", `/sessions/${id}/abort`, {});
			await until(async () => !(await api("GET", `/sessions/${id}/status`)).json.running, "aborted move");
			expect(await location()).toBeNull();
			unlinkSync(join(own, ".fake-held"));
			await api("POST", `/sessions/${id}/messages`, { text: hold });
			await until(() => existsSync(join(own, ".fake-held")), "second move pending");
			expect((await api("POST", `/sessions/${id}/messages`, { text: "working folder", mode: "follow_up" })).json.accepted).toBe("follow_up");
			writeFileSync(join(own, ".fake-release"), "go");
			await until(async () => !(await api("GET", `/sessions/${id}/status`)).json.running, "queued turn settled");
			const last = (await api("GET", `/sessions/${id}/messages`)).json.messages.at(-1).message;
			expect(JSON.parse(last.content[0].text).cwd).toBe(own);
			expect(await location()).toBe(tree);
			writeFileSync(join(tree, ".fake-refuse-load"), "");
			expect((await run("working folder")).errorMessage).toContain("could not reopen");
			unlinkSync(join(tree, ".fake-refuse-load"));
			expect(JSON.parse((await run("working folder")).content[0].text)).toEqual({ openedBy: "load", cwd: tree, openedCwd: tree });
			await run('call pipaya workdir {"action":"back"}'); expect(await location()).toBeNull();
			expect(JSON.parse((await run("working folder")).content[0].text)).toEqual({ openedBy: "load", cwd: own, openedCwd: own });
		} finally { await api("DELETE", `/sessions/${id}`); }
	}, 25000);

	test("Antigravity chat commands do not wait for interactive Git credentials", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-agy", model: "agy1" })).json.id as string;
		try {
			await api("POST", `/sessions/${id}/messages`, { text: "git prompt settings" });
			await until(async () => !(await api("GET", `/sessions/${id}/status`)).json.running, "agy turn");
			expect((await api("GET", `/sessions/${id}/messages`)).json.messages.at(-1).message.content[0].text).toBe("0:1");
		} finally { await api("DELETE", `/sessions/${id}`); }
	});

	test("starting a CLI chat links the person's skills into its profile", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: "say hello" });
		await until(async () => !(await api("GET", `/sessions/${id}/status`)).json.running, "chat turn");
		const cfg = join(dir, "acp-profiles", "claude1");
		expect(readlinkSync(join(cfg, "skills", "demo"))).toBe(join(home, ".agents", "skills", "demo"));
		expect(readlinkSync(join(cfg, "CLAUDE.md"))).toBe(join(home, ".agents", "AGENTS.md"));
		await api("DELETE", `/sessions/${id}`);
	});

	test("the retired terminal mode's Antigravity hook is removed when unchanged, a person's edit of it stays", () => {
		const bundle = "pipaya-conversation-resume";
		const managed = (cmd: string) => Object.fromEntries(["SessionStart", "PreInvocation", "Stop"].map((e) => [e, [{ type: "command", command: `${cmd} ${e}`, timeout: 4 }]]));
		const setup = (name: string, hooks: Record<string, unknown>) => {
			const cfgDir = join(dir, name);
			mkdirSync(join(cfgDir, ".gemini", "config"), { recursive: true });
			writeFileSync(join(cfgDir, ".gemini", "config", "hooks.json"), JSON.stringify(hooks));
			writeFileSync(join(cfgDir, MANIFEST), JSON.stringify({ version: 1, links: [], mcpServers: [], agyHook: "old" }));
			return { cfgDir, file: join(cfgDir, ".gemini", "config", "hooks.json") };
		};
		const user = { myHook: { enabled: false } };
		const a = setup("agy-hook-left", { ...user, [bundle]: managed("old") });
		provisionProfile({ agent: "agy", configDir: a.cfgDir, home, skills: [] });
		expect(JSON.parse(readFileSync(a.file, "utf8"))).toEqual(user);
		expect(JSON.parse(readFileSync(join(a.cfgDir, MANIFEST), "utf8")).agyHook).toBeUndefined();
		const edited = { ...user, [bundle]: { enabled: false } };
		const b = setup("agy-hook-edited", edited);
		provisionProfile({ agent: "agy", configDir: b.cfgDir, home, skills: [] });
		expect(JSON.parse(readFileSync(b.file, "utf8"))).toEqual(edited);
		// nothing is installed any more
		const c = join(dir, "agy-hook-none");
		provisionProfile({ agent: "agy", configDir: c, home, skills: [] });
		expect(existsSync(join(c, ".gemini", "config", "hooks.json"))).toBe(false);
	});
});

test("CLI turns load only matching bodies, refreshing edits and removal without a restart", async () => {
	const cwd = mkdtempSync(join(ws, "cli-rules-"));
	const rules = join(cwd, ".agents", "models");
	mkdirSync(rules, { recursive: true });
	const file = join(rules, "match.md");
	const write = (body: string) => writeFileSync(file, `---\nproviders: [acp-agy]\nmodels: [big]\n---\n${body}`);
	write("RULE-ONE");
	writeFileSync(join(rules, "other.md"), "---\nproviders: [acp-claude]\nmodels: [big]\n---\nWRONG");
	await api("POST", "/acp/profiles/agy1/models", {});
	await until(async () => (await api("GET", "/models")).json.models.some((m: { id: string }) => m.id === "agy1/big"), "agy models", 10000);
	const id = (await api("POST", "/sessions", { cwd, provider: "acp-agy", model: "agy1/big" })).json.id as string;
	const turn = async () => {
		await app.sessions.send(id, { text: "model rules" });
		await until(() => !app.sessions.status(id).running, "CLI rules");
		return (await api("GET", `/sessions/${id}/messages`)).json.messages.at(-1).message.content[0].text;
	};
	try {
		const first = await turn();
		expect(first).toContain("RULE-ONE");
		expect(first).not.toMatch(/global rules|WRONG|providers:/);
		expect(app.sessions.context(id).instructionTarget).toEqual({ provider: "acp-agy", id: "big" });
		expect(app.sessions.instructionPaths({ id }).instructions).toContainEqual({ path: file });
		write("RULE-TWO");
		expect(await turn()).toContain("RULE-TWO");
		unlinkSync(file);
		expect(await turn()).toBe("no rules");
	} finally { await api("DELETE", `/sessions/${id}`); }
}, 15000);

describe("agent CLIs as subagents", () => {
	async function delegate(task: string, role = "cli") {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "echo", model: ECHO_MODEL.id })).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: `!delegate ${JSON.stringify({ role, task })}` });
		await until(async () => !(await api("GET", `/sessions/${id}/status`)).json.running, "delegate to finish", 15000);
		const msgs = (await api("GET", `/sessions/${id}/messages`)).json.messages.map((m: any) => m.message);
		return msgs.findLast((m: any) => m.role === "toolResult" && m.toolName === "delegate");
	}
	test("a CLI worker requires operator opt-in", async () => {
		delete process.env.PIPAYA_CLI_DELEGATE;
		try { expect((await delegate("say hello")).content[0].text).toContain("not available for headless delegation"); }
		finally { process.env.PIPAYA_CLI_DELEGATE = "unmanaged-claude"; }
	});
	test("a restricted CLI worker uses its role's pipaya read tool, not the CLI's native tools", async () => {
		mkdirSync(join(dir,"acp-profiles","claude1"), {recursive:true});
		writeFileSync(join(dir,"acp-profiles","claude1",".fake-login"),"ok");
		writeFileSync(join(ws, "sample.txt"), "worker-test-sentinel");
		const r = await delegate("inspect sample.txt");
		expect(r.isError).toBe(false);
		expect(r.content[0].text).toContain("verified fixture");
		expect(r.details).toMatchObject({ model: "acp-claude/claude1", turns: 2 });
	});
	test("Claude workers match explicit CLI model IDs but not an implicit default", async () => {
		mkdirSync(join(dir, "acp-profiles", "claude1"), { recursive: true });
		writeFileSync(join(dir, "acp-profiles", "claude1", ".fake-login"), "ok");
		await api("POST", "/acp/profiles/claude1/models", {});
		await until(async () => (await api("GET", "/models")).json.models.some((m: { id: string }) => m.id === "claude1/big"), "Claude models", 10000);
		writeFileSync(join(home, ".agents", "subagents", "explicit.md"), "---\nname: explicit\ndescription: explicit worker\nmodel: acp-claude/claude1/big\ntools: [read]\n---\nBe brief.");
		const rules = join(ws, ".agents", "models");
		mkdirSync(rules, { recursive: true });
		const file = join(rules, "claude.md");
		writeFileSync(file, "---\nproviders: [acp-claude]\nmodels: ['*']\n---\nCLAUDE-RULE");
		try {
			expect((await delegate("report-role-rules", "explicit")).content[0].text).toBe("Be brief.|CLAUDE-RULE");
			expect((await delegate("report-role-rules")).content[0].text).toBe("Be brief.");
		} finally { unlinkSync(file); }
	}, 15000);
	test("a staggered automatic delegate counts a sibling sharing the parent turn", async () => {
		const profiles = ["Claude", "Codex", "Agy"].map(name => ({ id: `${name.toLowerCase()}1`, label: `${name} 1`, agent: name.toLowerCase(), enabled: true }));
		const second = { ...profiles[0]!, id: "claude2", label: "Claude 2" };
		for (const id of ["claude1", "claude2"]) {
			mkdirSync(join(dir, "acp-profiles", id), { recursive: true });
			writeFileSync(join(dir, "acp-profiles", id, ".fake-login"), "ok");
		}
		writeFileSync(join(ws, "sample.txt"), "worker-test-sentinel");
		expect((await api("PUT", "/acp/profiles", { profiles: [...profiles, second].map(p => ({ ...p, maxConcurrent: 2 })) })).status).toBe(200);
		await api("PUT", "/acp/failover", { claude: { distribute: true } });
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		const run = () => app.sessions.callBridgeTool(id, "probe", "delegate", { role: "spread", task: "inspect sample.txt" }, new AbortController().signal);
		try {
			await app.sessions.send(id, { text: "ask permission" });
			await until(() => app.sessions.status(id).pendingQuestions, "parent holding slot");
			const launched = spyOn(AcpProfiles.prototype, "launch");
			try {
				const first = run();
				await until(() => launched.mock.calls.some(([p]) => p === "claude1"), "first worker started", 2500);
				const results = await Promise.all([first, run()]);
				expect(launched.mock.calls.some(([p]) => p === "claude2")).toBe(true);
				for (const result of results) expect(JSON.stringify(result)).toContain("verified fixture");
			} finally { launched.mockRestore(); }
		} finally {
			await api("DELETE", `/sessions/${id}`);
			await api("PUT", "/acp/failover", { claude: { distribute: false } });
			await api("PUT", "/acp/profiles", { profiles });
		}
	}, 15000);
	test("a bridge delegate shares its own parent's slot but waits for a different account", async () => {
		const profiles = ["Claude", "Codex", "Agy"].map(name => ({ id: `${name.toLowerCase()}1`, label: `${name} 1`, agent: name.toLowerCase(), enabled: true }));
		expect((await api("PUT", "/acp/profiles", { profiles: profiles.map(p => ({ ...p, maxConcurrent: 1 })) })).status).toBe(200);
		mkdirSync(join(dir, "acp-profiles", "claude1"), { recursive: true });
		writeFileSync(join(dir, "acp-profiles", "claude1", ".fake-login"), "ok");
		writeFileSync(join(ws, "sample.txt"), "worker-test-sentinel");
		const parent = async (agent: string) => {
			const id = (await api("POST", "/sessions", { cwd: ws, provider: `acp-${agent}`, model: `${agent}1` })).json.id as string;
			await app.sessions.send(id, { text: "ask permission" });
			await until(() => app.sessions.status(id).pendingQuestions, "parent holding its account slot");
			return id;
		};
		const claude = await parent("claude"), agy = await parent("agy");
		const run = (id: string) => app.sessions.callBridgeTool(id, "probe", "delegate", { role: "cli", task: "inspect sample.txt" }, new AbortController().signal);
		const original = AcpProfiles.prototype.acquireTurn;
		const queued: boolean[] = [];
		const acquire = spyOn(AcpProfiles.prototype, "acquireTurn").mockImplementation(function (this: AcpProfiles, id, signal) {
			return original.call(this, id, signal, n => queued.push(n.queued));
		});
		try {
			expect(JSON.stringify(await run(claude))).toContain("verified fixture");
			expect(acquire).not.toHaveBeenCalled();
			// Simulate a persisted account change ahead of the live turn. Public PATCH refuses cross-family edits.
			app.sessions["store"].update(claude, { provider: "acp-agy", model: "agy1" });
			expect(app.sessions.get(claude).model).toBe("agy1");
			expect(JSON.stringify(await run(claude))).toContain("verified fixture");
			expect(acquire).not.toHaveBeenCalled();
			const other = run(agy);
			await until(() => queued.length, "delegate waiting for Claude");
			expect(queued).toEqual([true]);
			expect(acquire.mock.calls[0]?.[0]).toBe("claude1");
			await api("POST", `/sessions/${claude}/abort`);
			expect(JSON.stringify(await other)).toContain("verified fixture");
			expect(queued).toEqual([true, false]);
			expect(acquire).toHaveBeenCalledTimes(2);
		} finally {
			acquire.mockRestore();
			for (const id of [claude, agy]) await api("DELETE", `/sessions/${id}`);
			await api("PUT", "/acp/profiles", { profiles });
		}
	}, 15000);
	test("abort releases the delegate even if a child keeps stdout open after its CLI exits", async () => {
		if (process.platform === "win32") return;
		const id = (await api("POST", "/sessions", {cwd:ws, provider:"echo", model:ECHO_MODEL.id})).json.id as string;
		const marker = join(dir,"acp-profiles","claude1","orphan.pid");
		await api("POST",`/sessions/${id}/messages`,{text: `!delegate ${JSON.stringify({role:"cli", task:"orphan-test"})}`});
		await until(() => existsSync(marker), "child was started");
		try {
			await api("POST", `/sessions/${id}/abort`);
			await until(async () => !(await api("GET", `/sessions/${id}/status`)).json.running, "cancelled delegate");
		} finally { try { process.kill(Number(readFileSync(marker,"utf8")), "SIGKILL"); } catch {} }
	});
	test("a signed-out CLI profile cannot run a worker", async () => {
		const path = join(dir,"acp-profiles","claude1",".fake-login"); rmSync(path,{force:true});
		try { expect((await delegate("inspect sample.txt")).content[0].text).toContain("not signed in"); }
		finally { writeFileSync(path,"ok"); }
	});
	test("a forbidden CLI proposal is not dispatched", async () => {
		const r = await delegate("forbidden-proposal");
		expect(r.isError).toBe(true);
		expect(r.content[0].text).toContain("unavailable role tool");
	});
	test("a CLI without enforceable restrictions is refused", async () => {
		writeFileSync(join(home, ".agents", "subagents", "restricted.md"), "---\nmodel: acp-codex/codex1\n---\nBe brief");
		const r = await delegate("say hello", "restricted");
		expect(r.isError).toBe(true);
		expect(r.content[0].text).toContain("not available for headless delegation");
	});
	test("Antigravity works as a subagent model without any opt-in: inference only, its tool runs through pipaya", async () => {
		delete process.env.PIPAYA_CLI_DELEGATE;
		try {
			const login = join(dir, "acp-profiles", "agy1", ".gemini", "antigravity-cli");
			mkdirSync(login, { recursive: true });
			writeFileSync(join(login, "antigravity-oauth-token"), "{}");
			writeFileSync(join(dir, "agy-control.json"), JSON.stringify({ mode: "answer", log: join(dir, "agy-seen.json") }));
			writeFileSync(join(home, ".agents", "subagents", "gem.md"), "---\nname: gem\ndescription: agy subagent\nmodel: acp-agy/agy1/big\ntools: [read]\n---\nBe brief.");
			writeFileSync(join(ws, "sample.txt"), "agy-worker-sentinel");
			// the account's model list is read from the CLI first, like the settings screen does
			await api("POST", "/acp/profiles/agy1/models", {});
			await until(async () => ((await api("GET", "/models")).json.models as { id: string }[]).some((m) => m.id === "agy1/big"), "agy models", 10000);
			const rules = join(ws, ".agents", "models");
			mkdirSync(rules, { recursive: true });
			writeFileSync(join(rules, "agy.md"), "---\nmodels: [big]\nproviders: [acp-agy]\n---\nAGY-ONLY");
			// the model asks for the role's read tool; pipaya runs it, then the model answers
			const r = await delegate("CALL-TOOL inspect sample.txt", "gem");
			expect(r.isError).toBe(false);
			expect(r.content[0].text).toStartWith("verified fixture");
			expect(r.details).toMatchObject({ model: "acp-agy/agy1/big", turns: 2 });
			const firstPrompt = readFileSync(join(dir, "agy-seen.json.prompt"), "utf8");
			expect(firstPrompt).toContain("agy-worker-sentinel");
			expect(firstPrompt).toContain("Be brief.");
			expect(firstPrompt).toContain("AGY-ONLY");
			expect(firstPrompt).not.toMatch(/global rules|providers:/);
			unlinkSync(join(rules, "agy.md"));
			// independent lookups come in one step: pipaya runs both, the model sees both results in one call
			writeFileSync(join(ws, "other.txt"), "agy-second-sentinel");
			const many = await delegate("CALL-MANY inspect two files", "gem");
			expect(many.isError).toBe(false);
			expect(many.content[0].text).toBe("results:2");
			expect(many.details).toMatchObject({ turns: 2 });
			const prompt = readFileSync(join(dir, "agy-seen.json.prompt"), "utf8");
			expect(prompt).toContain("agy-worker-sentinel");
			expect(prompt).toContain("agy-second-sentinel");
			// more than the cap in one step is refused, not run
			const tooMany = await delegate("CALL-TOO-MANY", "gem");
			expect(tooMany.isError).toBe(true);
			// a result the model already answered after goes in shortened; its note stays whole; the latest result is full
			writeFileSync(join(ws, "big.txt"), `BIG-HEAD ${"x".repeat(20_000)}`);
			const two = await delegate("TWO-STEPS", "gem");
			expect(two.isError).toBe(false);
			const [, cutSeen, noteSeen, size] = (two.content[0].text as string).split(":");
			expect(cutSeen).toBe("true");
			expect(noteSeen).toBe("true");
			// one full read (capped at 12k) plus one shortened, not two full reads
			expect(Number(size)).toBeLessThan(20_000);
			// an agy that keeps its conversation gets one process, and only the new entries after the first message
			writeFileSync(join(dir, "agy-version"), "1.6.4\n");
			utimesSync(join(bin, "agy"), new Date(1), new Date(1)); // the version is remembered per file
			const seen = join(dir, "agy-seen.json.messages");
			rmSync(seen, { force: true });
			const kept = await delegate("TWO-STEPS", "gem");
			expect(kept.isError).toBe(false);
			const sent = readFileSync(seen, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { pid: number; message: string });
			expect(sent.length).toBe(3);
			expect(new Set(sent.map((m) => m.pid)).size).toBe(1);
			for (const m of sent.slice(1)) {
				expect(m.message).toContain("NEW JSON");
				expect(m.message).not.toContain("TWO-STEPS");
				expect(m.message).not.toContain('"tools"');
				expect(m.message.match(/"toolResult"/g)?.length).toBe(1);
			}
			// agy reaching for a tool of its own is refused; the step is tried once more and can still succeed
			const native = await delegate("NATIVE-ONCE", "gem");
			expect(native.isError).toBe(false);
			expect(native.content[0].text).toBe("retried");
			// the model list says so: subagent pickers offer it
			const models = (await api("GET", "/models")).json.models as { provider: string; id: string; cliDelegate?: boolean }[];
			expect(models.filter((m) => m.provider === "acp-agy").every((m) => m.cliDelegate === true)).toBe(true);
			expect(models.filter((m) => m.provider === "acp-codex").some((m) => m.cliDelegate)).toBe(false);
			// a tool step of agy's own ends the call as a failure
			writeFileSync(join(dir, "agy-control.json"), JSON.stringify({ mode: "tool-step", log: join(dir, "agy-seen.json") }));
			const bad = await delegate("say hello", "gem");
			expect(bad.isError).toBe(true);
			expect(bad.content[0].text).toContain("tried to run a tool");
		} finally { process.env.PIPAYA_CLI_DELEGATE = "unmanaged-claude"; }
	});
});

