import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { PipayaEvent } from "../src/events.ts";
import { AcpAgent } from "../src/acp/agent.ts";
import { agentLayout, MANIFEST, provisionProfile, unprovisionProfile } from "../src/acp/provision.ts";
import { agyReport } from "../src/acp/tty-hook.ts";
import { cliCommand } from "../src/acp/tty-sessions.ts";
import type { AcpProfiles } from "../src/acp/profiles.ts";
import { AcpTty, ttyDimension, TTY_COLS, TTY_ROWS } from "../src/acp/tty.ts";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream, type EchoUpstream } from "./support/openai-upstream.ts";

/**
 * Agent CLI sessions as terminals: the CLI's own TUI in a PTY (a fake CLI that echoes what it gets), attached over the
 * session's tty socket; messages for it wait in an inbox, separate from keyboard input; its hooks report the turn status;
 * pipaya's skills and instructions are linked into each profile's folder; and headless `delegate` refuses CLI models without enforceable restrictions.
 */
let app: App;
let dir: string;
let ws: string;
let home: string;
let base: string;
let upstream: EchoUpstream;
let cfg: Config;
let bin: string;
const log = () => (existsSync(join(dir, "tui.log")) ? readFileSync(join(dir, "tui.log"), "utf8") : "");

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

/** The argv a fake CLI logged on its start line (`start <pid> <json> lease=… claudecode=…`). */
const startArgs = (line: string) => JSON.parse(line.slice(line.indexOf("["), line.lastIndexOf(" lease="))) as string[];

/** A viewer on the session's tty socket: collects output (text) and control messages. */
async function attach(id: string) {
	const ticket = (await api("POST", "/stream-tickets")).json.ticket as string;
	const sock = new WebSocket(`${base.replace("http", "ws")}/sessions/${id}/tty/ws?ticket=${encodeURIComponent(ticket)}&cols=100&rows=30`);
	sock.binaryType = "arraybuffer";
	const v = { sock, out: "", control: [] as any[], closed: false };
	sock.onmessage = (m) => {
		if (typeof m.data === "string") v.control.push(JSON.parse(m.data));
		else v.out += new TextDecoder().decode(new Uint8Array(m.data as ArrayBuffer));
	};
	sock.onclose = () => { v.closed = true; };
	await until(() => v.control.some((c) => c.type === "hello") || v.closed, "hello");
	return v;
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
	const fake = join(import.meta.dir, "fixtures", "fake-acp-agent.ts");
	for (const name of ["claude-agent-acp", "codex-acp", "agy"]) {
		writeFileSync(join(bin, name), `#!/bin/sh\n${name === "agy" ? "export FAKE_AGY_TUI=1\n" : ""}exec bun ${JSON.stringify(fake)} "$@"\n`);
		chmodSync(join(bin, name), 0o755);
	}
	process.env.FAKE_TUI_LOG = join(dir, "tui.log");
	process.env.CLAUDECODE = "1"; // a parent Claude Code session's marker must not reach the CLI
	upstream = startEchoUpstream();
	cfg = { host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "test-token", workspaceRoot: ws, logLevel: "silent" };
	await startApp();
	expect((await api("PUT", "/acp/settings", { sessionMode: "terminal" })).status).toBe(200);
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
	delete process.env.FAKE_TUI_LOG;
	delete process.env.CLAUDECODE;
	rmSync(dir, { recursive: true, force: true });
});

describe("cliCommand", () => {
	const profiles = { tools: { codexBinary: () => undefined } } as unknown as AcpProfiles;
	const runner = { command: "/opt/pipaya/pipaya-server.exe", args: ["--no-env-file", "--preload", "p.cjs", "adapter.js"], env: { BUN_BE_BUN: "1", PATH: "/bin" } };

	test("keeps a compiled server's BUN_BE_BUN for the claude cli, or it boots another server", () => {
		expect(cliCommand("claude", runner, profiles)).toEqual({ command: runner.command, args: [...runner.args, "--cli"], env: { BUN_BE_BUN: "1" } });
		expect(cliCommand("codex", runner, profiles).env).toEqual({ BUN_BE_BUN: "1" });
	});

	test("adds nothing for a cli on PATH or a native binary", () => {
		const onPath = { command: "/usr/bin/claude-agent-acp", args: [], env: { PATH: "/bin" } };
		expect(cliCommand("claude", onPath, profiles).env).toEqual({});
		expect(cliCommand("claude", { ...onPath, env: { BUN_BE_BUN: "" } }, profiles).env).toEqual({});
		expect(cliCommand("codex", { ...runner, env: { ...runner.env, CODEX_PATH: "/x/codex" } }, profiles)).toEqual({ command: "/x/codex", args: [], env: {} });
		expect(cliCommand("agy", { command: "/x/agy", args: ["acp"], env: { BUN_BE_BUN: "1" } }, profiles)).toEqual({ command: "/x/agy", args: [], env: {} });
	});
});

describe("pty and screen mirror", () => {
	test("a viewer that attaches late gets the screen as drawn, then new output; kill ends the process group", async () => {
		const tty = new AcpTty("t1", "t", { command: "sh", args: ["-c", "printf 'hello\\033[?1049h\\033[Halt'; sleep 30 & cat"], env: { PATH: process.env.PATH ?? "", TERM: "xterm-256color" }, cwd: dir });
		let first = "";
		const f = await tty.attach({ output: (d) => { first += new TextDecoder().decode(d); }, exit() {} });
		first = new TextDecoder().decode(f.snapshot) + first;
		await until(() => first.includes("alt"), "output");
		let late = "";
		const a = await tty.attach({ output: (d) => { late += new TextDecoder().decode(d); }, exit() {} });
		const snap = new TextDecoder().decode(a.snapshot);
		expect(snap).toContain("\x1b[?1049h"); // still on the alternate screen
		expect(snap).toContain("alt");
		tty.write("ping\r");
		await until(() => late.includes("ping"), "echo");
		a.detach();
		const pid = tty.info.pid;
		await tty.kill();
		expect(tty.alive).toBe(false);
		// the background sleep of the same group is gone too
		const left = Bun.spawnSync(["pgrep", "-g", String(pid)]).stdout.toString().trim();
		expect(left).toBe("");
	});

	test("initial screen dimensions fall back for out-of-range or noninteger input", () => {
		for (const n of [NaN, Infinity, -1, 0, 2.5, 100_000]) {
			expect(ttyDimension(n, TTY_COLS, 120)).toBe(120);
			expect(ttyDimension(n, TTY_ROWS, 32)).toBe(32);
		}
		expect(ttyDimension(80, TTY_COLS, 120)).toBe(80);
	});
});

describe("agent CLI sessions run the CLI's own TUI", () => {
	test("attaching starts the TUI with the session's model, its own conversation id and pipaya's MCP server and hooks", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		const v = await attach(id);
		expect(v.control[0]).toMatchObject({ type: "hello", terminal: { id, pty: true } });
		await until(() => v.out.includes("FAKE TUI"), "the TUI's first screen");
		const start = await until(() => log().split("\n").find((l) => l.startsWith("start ")), "start line");
		const args = JSON.parse(start.split(" ")[2]!) as string[];
		expect(args[args.indexOf("--session-id") + 1]).toMatch(/^[0-9a-f-]{36}$/);
		const mcp = JSON.parse(readFileSync(args[args.indexOf("--mcp-config") + 1]!, "utf8"));
		expect(Object.keys(mcp.mcpServers)).toContain("pipaya");
		expect(args).not.toContain("--strict-mcp-config");
		expect(start).toContain("lease=yes");
		expect(start).toContain("claudecode="); // stripped: empty
		expect(start.endsWith("claudecode=")).toBe(true);
		const settings = JSON.parse(log().split("\n").find((l) => l.startsWith("settings "))!.slice(9));
		expect(Object.keys(settings.hooks).sort()).toEqual(["Notification", "PostToolUse", "PostToolUseFailure", "SessionEnd", "SessionStart", "Stop", "StopFailure", "UserPromptSubmit"]);
		// typing reaches the CLI
		v.sock.send(JSON.stringify({ type: "input", data: "hi there\r" }));
		await until(() => log().includes("hi there"), "typed input");
		// a second viewer gets the screen and sees the same CLI (one process per session)
		const w = await attach(id);
		expect(w.out).toContain("FAKE TUI");
		expect(log().split("\n").filter((l) => l.startsWith("start ")).length).toBe(1);
		w.sock.close();
		v.sock.close();
		// the session counts as used: closing it as an "empty new chat" keeps it
		expect((await api("PATCH", `/sessions/${id}?deleteIfEmpty=1`, { closed: true })).status).toBe(200);
		expect((await api("GET", `/sessions/${id}`)).status).toBe(200);
		await until(async () => !(await api("GET", `/sessions/${id}/tty/inbox`)).json.running, "the CLI to end on close");
	});

	test("after a restart of the CLI the same conversation is resumed by its id", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		const v = await attach(id);
		await until(() => v.out.includes("FAKE TUI"), "first screen");
		const first = log().trim().split("\n").filter((l) => l.startsWith("start ")).at(-1)!;
		const conv = JSON.parse(first.split(" ")[2]!)[JSON.parse(first.split(" ")[2]!).indexOf("--session-id") + 1];
		const liveBridge = (app.sessions as any).ttys.live.get(id).bridge;
		const postHook = (conversation: string) => fetch(`${liveBridge.url}/hook`, {
			method: "POST", headers: { authorization: `Bearer ${liveBridge.bearer}`, "content-type": "application/json" },
			body: JSON.stringify({ event: "Stop", conversation }),
		});
		expect((await postHook(conv)).status).toBe(204);
		expect((await postHook("other-conversation")).status).toBe(204); // cannot rebind the server-assigned id
		v.sock.send(JSON.stringify({ type: "input", data: "exit\r" }));
		await until(() => v.control.some((c) => c.type === "exit"), "exit message");
		expect(v.control.find((c) => c.type === "exit").code).toBe(7);
		const again = await attach(id);
		await until(() => again.out.includes("FAKE TUI"), "restarted screen");
		const second = log().trim().split("\n").filter((l) => l.startsWith("start ")).at(-1)!;
		const args = JSON.parse(second.split(" ")[2]!) as string[];
		expect(args[args.indexOf("--resume") + 1]).toBe(conv);
		expect(args).not.toContain("--continue");
		again.sock.close();
		await api("DELETE", `/sessions/${id}`);
	});

	test("reattaching right after a strength change waits for the old CLI and starts it again instead of refusing", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		try {
			const v = await attach(id);
			await until(() => v.out.includes("FAKE TUI"), "first screen");
			const firstPid = v.control[0].terminal.pid as number;
			expect((await api("PATCH", `/sessions/${id}`, { thinkingLevel: "high" })).status).toBe(200);
			const again = await attach(id); // the old CLI is still closing at this point
			await until(() => again.out.includes("FAKE TUI") || again.closed, "restarted screen");
			expect(again.control.find((c) => c.type === "exit")).toBeUndefined();
			expect(again.control[0].type).toBe("hello");
			expect(again.control[0].terminal.pid).not.toBe(firstPid);
			again.sock.close();
		} finally { await api("DELETE", `/sessions/${id}`); }
	});

	test("a reattach waiting for the old terminal does not reopen a newly closed session", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		const path = `/sessions/${id}`;
		try {
			const v = await attach(id);
			await until(() => v.out.includes("FAKE TUI"), "first TUI");
			const live = ttyLive(id);
			const ttys = (app.sessions as any).ttys;
			const waiting = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
			const kill = live.tty.kill.bind(live.tty), ensure = ttys.ensure.bind(ttys);
			const hold = spyOn(live.tty, "kill").mockImplementation(() => {
				live.tty.stopping = true;
				return resume.promise.then(() => { live.tty.stopping = false; return kill(); });
			});
			const enter = spyOn(ttys, "ensure").mockImplementation((get: unknown, size: unknown) => {
				const task = ensure(get, size);
				waiting.resolve();
				return task;
			});
			const start = spyOn(ttys, "start");
			try {
				expect((await api("PATCH", path, { thinkingLevel: "high" })).status).toBe(200);
				const attaching = attach(id);
				await waiting.promise;
				expect((await api("PATCH", path, { closed: true })).status).toBe(200);
				resume.resolve();
				const again = await attaching;
				await until(() => again.closed, "refused closed session");
				expect(again.control.find(c => c.type === "exit")?.error).toContain("closed");
				expect(start).not.toHaveBeenCalled();
			} finally { resume.resolve(); hold.mockRestore(); enter.mockRestore(); start.mockRestore(); }
		} finally { await api("DELETE", path); }
	});

	test("an invalid client frame cannot write to the PTY", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		try {
			const v = await attach(id);
			await until(() => v.out.includes("FAKE TUI"), "screen");
			v.sock.send("null");
			v.sock.send(JSON.stringify({ type: "input", data: "still-connected" }));
			await until(() => log().includes("still-connected"), "valid input");
			v.sock.send(new TextEncoder().encode("binary-input"));
			await until(() => v.closed, "socket close");
			expect(log()).not.toContain("binary-input");
		} finally { await api("DELETE", `/sessions/${id}`); }
	});

	test("deleting the session ends the CLI", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		const v = await attach(id);
		const pid = v.control[0].terminal.pid as number;
		expect(() => process.kill(pid, 0)).not.toThrow();
		expect((await api("DELETE", `/sessions/${id}`)).status).toBeLessThan(300);
		await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, "the CLI to end");
	});

	test("codex gets its model, effort, paste-burst switch and the pipaya server as -c overrides", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-codex", model: "codex1" })).json.id as string;
		const v = await attach(id);
		await until(() => v.out.includes("FAKE TUI"), "codex screen");
		const start = log().trim().split("\n").filter((l) => l.startsWith("start ")).at(-1)!;
		const args = startArgs(start);
		expect(args).toContain("disable_paste_burst=true");
		expect(args.some((a) => a.startsWith("mcp_servers.pipaya.command="))).toBe(true);
		expect(args.some((a) => a.startsWith("notify=["))).toBe(true);
		expect(args).not.toContain("resume"); // no conversation known yet: a fresh one, never --last
		v.sock.close();
		await api("DELETE", `/sessions/${id}`);
	});
});

describe("messages for a CLI session wait in its inbox", () => {
	test("send and peer delivery never type into the screen; only dismissal is accepted", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		const v = await attach(id);
		await until(() => v.out.includes("FAKE TUI"), "screen");
		const sent = await api("POST", `/sessions/${id}/messages`, { text: "do the thing\nline two" });
		expect(sent.status).toBe(202);
		expect(sent.json).toMatchObject({ accepted: "follow_up", deferred: true });
		await Bun.sleep(150);
		expect(log()).not.toContain("do the thing");
		const inbox = (await api("GET", `/sessions/${id}/tty/inbox`)).json;
		expect(inbox.items).toHaveLength(1);
		expect(inbox.items[0]).toMatchObject({ text: "do the thing\nline two", from: "user" });
		expect((await api("POST", `/sessions/${id}/tty/inbox/${inbox.items[0].id}`, { action: "paste" })).status).toBe(400);
		expect(log()).not.toContain("do the thing");
		expect((await api("GET", `/sessions/${id}/tty/inbox`)).json.items).toHaveLength(1);
		expect((await api("POST", `/sessions/${id}/tty/inbox/${inbox.items[0].id}`, { action: "dismiss" })).json.ok).toBe(true);
		// scheduled and goal runs are refused, compaction too
		expect((await api("POST", `/sessions/${id}/compact`, {})).status).toBe(400);
		// a peer message from a chat session lands in the inbox, marked as from a peer
		const chat = (await api("POST", "/sessions", { cwd: ws, provider: "echo", model: ECHO_MODEL.id })).json.id as string;
		const name = (await api("GET", `/sessions/${id}`)).json.name as string;
		await api("POST", `/sessions/${chat}/messages`, { text: `!peer ${JSON.stringify({ action: "send", to: name, message: "from a peer" })}` });
		await until(async () => (await api("GET", `/sessions/${id}/tty/inbox`)).json.items.length === 1, "peer message in the inbox");
		const item = (await api("GET", `/sessions/${id}/tty/inbox`)).json.items[0];
		expect(item.from).toBe("peer");
		expect(item.text).toContain("from a peer");
		expect(log()).not.toContain("from a peer");
		expect((await api("POST", `/sessions/${id}/tty/inbox/${item.id}`, { action: "dismiss" })).json.ok).toBe(true);
		v.sock.close();
		await api("DELETE", `/sessions/${id}`);
		await api("DELETE", `/sessions/${chat}`);
	});

	test("a paste before the terminal opens leaves the message in the inbox", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		try {
			await api("POST", `/sessions/${id}/messages`, { text: "keep this for later" });
			const { items } = (await api("GET", `/sessions/${id}/tty/inbox`)).json;
			expect(items).toHaveLength(1);
			expect((await api("POST", `/sessions/${id}/tty/inbox/${items[0].id}`, { action: "paste" })).status).toBe(400);
			expect((await api("GET", `/sessions/${id}/tty/inbox`)).json.items).toEqual(items);
		} finally { await api("DELETE", `/sessions/${id}`); }
	});

	test("a handoff to a CLI puts the note in the new session's inbox", async () => {
		const src = (await api("POST", "/sessions", { cwd: ws, provider: "echo", model: ECHO_MODEL.id })).json.id as string;
		await api("POST", `/sessions/${src}/messages`, { text: "remember kiwi" });
		await until(async () => !(await api("GET", `/sessions/${src}/status`)).json.running, "echo reply");
		const made = await api("POST", `/sessions/${src}/handoff`, { provider: "acp-claude", model: "claude1" });
		expect(made.status).toBe(201);
		const items = (await api("GET", `/sessions/${made.json.id}/tty/inbox`)).json.items;
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ from: "handoff" });
		expect(items[0].text).toContain("remember kiwi");
	});

	test("the inbox and terminal socket refuse chat sessions", async () => {
		const chat = (await api("POST", "/sessions", { cwd: ws, provider: "echo", model: ECHO_MODEL.id })).json.id as string;
		expect((await api("GET", `/sessions/${chat}/tty/inbox`)).status).toBe(400);
		expect((await api("GET", `/sessions/${chat}/tty/ws`)).status).toBe(400);
	});
});

test("tty preparation waits for ACP disposal and rejects a session closed meanwhile", async () => {
	await api("PUT", "/acp/settings", { sessionMode: "chat" });
	const { id } = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json;
	const path = `/sessions/${id}`;
	const original = AcpAgent.prototype.dispose;
	const gate = Promise.withResolvers<void>();
	const dispose = spyOn(AcpAgent.prototype, "dispose").mockImplementation(async function (this: AcpAgent) {
		await gate.promise;
		await original.call(this);
	});
	try {
		await api("POST", path + "/messages", { text: "say hello" });
		await until(async () => !(await api("GET", path + "/status")).json.running, "chat turn to finish");
		await api("PUT", "/acp/settings", { sessionMode: "terminal" });
		expect(dispose).toHaveBeenCalledTimes(1);
		let settled = false;
		const prepared = app.sessions.prepareTty(id);
		const settledPromise = prepared.finally(() => { settled = true; }).catch(e => e);
		await Bun.sleep(20);
		expect(settled).toBe(false);
		await api("PATCH", path, { closed: true });
		gate.resolve();
		expect(await settledPromise).toMatchObject({ status: 409 });
	} finally {
		gate.resolve();
		dispose.mockRestore();
		await api("DELETE", path);
		await api("PUT", "/acp/settings", { sessionMode: "terminal" });
	}
});

test("request IDs deduplicate before runtime selection, in both modes", async () => {
	await api("PUT", "/acp/settings", { sessionMode: "chat" });
	const { id } = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json;
	const path = `/sessions/${id}`;
	try {
		const chat = { text: "say hello", clientRequestId: "chat-req" };
		expect((await api("POST", path + "/messages", chat)).json).toEqual({ accepted: "prompt" });
		await until(async () => !(await api("GET", path + "/status")).json.running, "chat turn to finish");
		await api("PUT", "/acp/settings", { sessionMode: "terminal" });
		expect((await api("POST", path + "/messages", chat)).json).toEqual({ accepted: "prompt" });
		expect((await api("GET", path + "/tty/inbox")).json.items).toEqual([]);
		const tty = { text: "not duplicated", clientRequestId: "tty-req" };
		for (let n = 0; n < 2; n++) expect((await api("POST", path + "/messages", tty)).json).toEqual({ accepted: "follow_up", deferred: true });
		expect((await api("GET", path + "/tty/inbox")).json.items).toHaveLength(1);
	} finally { await api("DELETE", path); await api("PUT", "/acp/settings", { sessionMode: "terminal" }); }
});

test("closing a running chat publishes a deferred terminal preference after disposal", async () => {
	await api("PUT", "/acp/settings", { sessionMode: "chat" });
	const { id } = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json;
	const path = `/sessions/${id}`;
	const views: string[] = [];
	const off = app.bus.subscribe(e => { if (e.type === "session_updated") views.push((e.data as { runtime: string }).runtime); }, id);
	try {
		await api("POST", path + "/messages", { text: "hang" });
		await until(async () => (await api("GET", path + "/status")).json.acp, "chat CLI to open");
		views.length = 0;
		await api("PUT", "/acp/settings", { sessionMode: "terminal" });
		expect(views).toEqual([]);
		await api("PATCH", path, { closed: true });
		await until(() => views.includes("acp-tty"), "terminal runtime notification");
		expect(views.filter(runtime => runtime === "acp-tty")).toHaveLength(1);
		const view = (await api("GET", path)).json;
		expect(view).toMatchObject({ runtime: "acp-tty", closed: true });
	} finally { off(); await api("DELETE", path); await api("PUT", "/acp/settings", { sessionMode: "terminal" }); }
});

test("settings update publishes runtime changes only for the affected CLI sessions", async () => {
	const make = async (provider: string, model: string) => {
		const res = await api("POST", "/sessions", { cwd: ws, provider, model });
		expect(res.status).toBe(201);
		return res.json.id as string;
	};
	const ids = [await make("acp-claude", "claude1"), await make("acp-codex", "codex1")];
	const seen: { id: string; runtime?: string }[] = [];
	const off = app.bus.subscribe(e => {
		if (e.type === "session_updated") {
			const { id, runtime } = e.data as { id: string; runtime?: string };
			seen.push({ id, runtime });
		}
	});
	try {
		for (const [mode, runtime] of [["chat", "acp"], ["terminal", "acp-tty"]] as const) {
			seen.length = 0;
			expect((await api("PUT", "/acp/settings", { sessionMode: mode })).status).toBe(200);
			expect(seen).toEqual(expect.arrayContaining(ids.map(id => ({ id, runtime }))));
			expect(seen.every(row => row.runtime === runtime)).toBe(true);
			seen.length = 0;
			await api("PUT", "/acp/settings", { sessionMode: mode });
			expect(seen).toEqual([]);
		}
	} finally {
		off();
		for (const id of ids) await api("DELETE", `/sessions/${id}`);
		await api("PUT", "/acp/settings", { sessionMode: "terminal" });
	}
});

test("mode setting is live; open terminals stay terminals until exit, and chat provisions the profile", async () => {
	const created = await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" });
	const id = created.json.id as string, path = `/sessions/${id}`;
	const v = await attach(id);
	const skillDir = join(home, ".agents", "skills", "chat-demo");
	const views: string[] = [];
	const off = app.bus.subscribe(e => { if (e.type === "session_updated") views.push((e.data as { runtime: string }).runtime); }, id);
	try {
		await until(() => v.out.includes("FAKE TUI"), "TUI ready", 2000);
		expect(created.json.runtime).toBe("acp-tty");
		expect((await api("POST", path + "/acp/mode", { modeId: "normal" })).status).toBe(400);
		expect((await api("PUT", "/acp/settings", { sessionMode: "chat" })).json.sessionMode).toBe("chat");
		expect((await api("GET", path)).json.runtime).toBe("acp-tty");
		expect(views).toEqual([]);
		expect((await api("POST", path + "/messages", { text: "inbox only" })).json.deferred).toBe(true);
		v.sock.send(JSON.stringify({ type: "input", data: "exit\r" }));
		await until(() => v.closed, "TUI exit", 2000);
		expect(views).toContain("acp");
		expect((await api("GET", path)).json.runtime).toBe("acp");
		expect((await api("GET", path + "/tty/inbox")).status).toBe(409);
		expect((await api("GET", path + "/tty/ws")).status).toBe(409);
		expect((await api("GET", "/sessions?limit=200")).json.sessions.find((s: { id: string }) => s.id === id)?.runtime).toBe("acp");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(join(skillDir, "SKILL.md"), "---\nname: chat-demo\ndescription: A chat skill\n---\nChat skill body");
		expect((await api("POST", path + "/messages", { text: "say hello" })).json).toEqual({ accepted: "prompt" });
		await until(async () => (await api("GET", path + "/status")).json.acp, "headless ACP session", 2000);
		await until(async () => !(await api("GET", path + "/status")).json.running, "headless prompt to end");
		expect(readlinkSync(join(dir, "acp-profiles", "claude1", "skills", "chat-demo"))).toBe(skillDir);
		expect((await api("GET", path + "/messages")).json.messages.at(-1).message.content).toEqual([{ type: "text", text: "hello" }]);
		const peer = await app.sessions.send(id, { text: "from a peer", origin: "peer" });
		expect(peer.accepted).toBe("prompt");
		await until(async () => !(await api("GET", path + "/status")).json.running, "peer prompt to end");
	} finally {
		off();
		v.sock.close();
		await api("DELETE", path);
		await api("PUT", "/acp/settings", { sessionMode: "terminal" });
		rmSync(skillDir, { recursive: true, force: true });
	}
});

describe("switching one session between chat and terminal", () => {
	const lastStart = () => startArgs(log().trim().split("\n").filter((l) => l.startsWith("start ")).at(-1)!);
	const conversationRows = (id: string) => (app.sessions as any).ttys.deps.db.query("SELECT conversation FROM acp_tty_sessions WHERE session_id = ?").all(id) as { conversation: string }[];

	test("the switch beats the server default, carries the CLI conversation both ways and outlives a restart", async () => {
		await api("PUT", "/acp/settings", { sessionMode: "chat" });
		const { id } = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json;
		const path = `/sessions/${id}`;
		const views: string[] = [];
		const off = app.bus.subscribe((e) => { if (e.type === "session_updated") views.push((e.data as { runtime: string }).runtime); }, id);
		try {
			expect((await api("GET", path)).json.runtime).toBe("acp");
			// a chat turn: the ACP adapter's session id (the fake CLI's "fake-1") is the conversation
			await api("POST", path + "/messages", { text: "say hello" });
			await until(async () => !(await api("GET", path + "/status")).json.running, "chat turn");
			const toTerminal = await api("PUT", path + "/runtime", { mode: "terminal" });
			expect(toTerminal.status).toBe(200);
			expect(toTerminal.json.runtime).toBe("acp-tty");
			expect(views.at(-1)).toBe("acp-tty");
			// the TUI resumes the chat's conversation, never starting it again under the same id
			const v = await attach(id);
			await until(() => v.out.includes("FAKE TUI"), "TUI");
			const args = lastStart();
			expect(args[args.indexOf("--resume") + 1]).toBe("fake-1");
			expect(args).not.toContain("--session-id");
			// the server default flipping back to chat leaves this session alone
			await api("PUT", "/acp/settings", { sessionMode: "terminal" });
			await api("PUT", "/acp/settings", { sessionMode: "chat" });
			expect((await api("GET", path)).json.runtime).toBe("acp-tty");
			// back to chat: the TUI ends and the chat loads the same conversation
			const toChat = await api("PUT", path + "/runtime", { mode: "chat" });
			expect(toChat.json.runtime).toBe("acp");
			await until(() => v.closed, "TUI end");
			expect((await api("GET", path + "/tty/inbox")).status).toBe(409);
			// a restart keeps the pick
			await app.close();
			await startApp();
			await api("PUT", "/acp/settings", { sessionMode: "terminal" });
			expect((await api("GET", path)).json.runtime).toBe("acp");
			expect((await api("POST", path + "/messages", { text: "say hello" })).json).toEqual({ accepted: "prompt" });
			await until(async () => !(await api("GET", path + "/status")).json.running, "chat after the switch");
		} finally {
			off();
			await api("DELETE", path);
			await api("PUT", "/acp/settings", { sessionMode: "terminal" });
		}
		expect(conversationRows(id)).toEqual([]);
	}, 20_000);

	test("a terminal conversation goes on in the chat once a turn ended in it", async () => {
		const { id } = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json;
		const path = `/sessions/${id}`;
		try {
			const v = await attach(id);
			await until(() => v.out.includes("FAKE TUI"), "TUI");
			const args = lastStart();
			const conv = args[args.indexOf("--session-id") + 1]!;
			const bridge = (app.sessions as any).ttys.live.get(id).bridge;
			await fetch(`${bridge.url}/hook`, { method: "POST", headers: { authorization: `Bearer ${bridge.bearer}`, "content-type": "application/json" }, body: JSON.stringify({ event: "Stop", conversation: conv }) });
			expect((await api("PUT", path + "/runtime", { mode: "chat" })).json.runtime).toBe("acp");
			await until(() => v.closed, "TUI end");
			const ids = (app.sessions as any).acp.ids;
			expect(ids.get(id, "claude1")).toBe(conv);
		} finally { await api("DELETE", path); }
	});

	describe("what was said in the terminal shows in the chat", () => {
		const hook = async (id: string, report: object) => {
			const bridge = (app.sessions as any).ttys.live.get(id).bridge;
			await fetch(`${bridge.url}/hook`, { method: "POST", headers: { authorization: `Bearer ${bridge.bearer}`, "content-type": "application/json" }, body: JSON.stringify(report) });
		};
		/** What the CLI saved of a conversation, as `session/load` replays it (the fake reads this file). */
		const saveHistory = (conversation: string, updates: object[]) => {
			const dir = join((app.sessions as any).acp.profiles.configDir({ id: "claude1" }), ".fake-history");
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, `${conversation}.json`), JSON.stringify(updates));
		};
		const user = (text: string) => ({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
		const agent = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
		const texts = async (path: string) => ((await api("GET", path + "/messages")).json.messages as any[]).map((m) => {
			const c = m.message.content;
			return `${m.message.role}:${typeof c === "string" ? c : c.filter((b: any) => b.type === "text").map((b: any) => b.text).join("")}`;
		});

		test("a chat, then turns in the terminal, then the chat again: the terminal turns join the transcript once", async () => {
			await api("PUT", "/acp/settings", { sessionMode: "chat" });
			const { id } = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json;
			const path = `/sessions/${id}`;
			try {
				await api("POST", path + "/messages", { text: "say hello" });
				await until(async () => !(await api("GET", path + "/status")).json.running, "chat turn");
				await api("PUT", path + "/runtime", { mode: "terminal" });
				const v = await attach(id);
				await until(() => v.out.includes("FAKE TUI"), "TUI");
				// two turns in the TUI; the CLI's record of the conversation now holds the chat's turn and those
				saveHistory("fake-1", [user("say hello"), agent("hello"), user("fix the bug"),
					{ sessionUpdate: "tool_call", toolCallId: "t1", kind: "read", title: "Read a", rawInput: { path: "a" } },
					{ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "abc" } }] },
					agent("fixed"), user("thanks"), agent("welcome")]);
				await hook(id, { event: "Stop", conversation: "fake-1" });
				await api("PUT", path + "/runtime", { mode: "chat" });
				await until(() => v.closed, "TUI end");
				await until(async () => (await texts(path)).includes("assistant:welcome"), "terminal turns in the transcript");
				expect(await texts(path)).toEqual(["user:say hello", "assistant:hello", "user:fix the bug", "assistant:", "toolResult:abc", "assistant:fixed", "user:thanks", "assistant:welcome"]);
				// the next chat turn follows them, and switching again adds nothing twice
				await api("POST", path + "/messages", { text: "say hello" });
				await until(async () => !(await api("GET", path + "/status")).json.running, "chat turn after");
				expect((await texts(path)).slice(8)).toEqual(["user:say hello", "assistant:hello"]);
				// the CLI's record holds that chat turn too
				saveHistory("fake-1", [user("say hello"), agent("hello"), user("fix the bug"), agent("fixed"), user("thanks"), agent("welcome"), user("say hello"), agent("hello")]);
				await api("PUT", path + "/runtime", { mode: "terminal" });
				await api("PUT", path + "/runtime", { mode: "chat" });
				await Bun.sleep(300);
				expect((await texts(path)).length).toBe(10);
			} finally {
				await api("DELETE", path);
				await api("PUT", "/acp/settings", { sessionMode: "terminal" });
			}
		}, 20_000);

		test("a conversation begun in the terminal comes over whole", async () => {
			const { id } = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json;
			const path = `/sessions/${id}`;
			try {
				const v = await attach(id);
				await until(() => v.out.includes("FAKE TUI"), "TUI");
				const args = lastStart();
				const first = args[args.indexOf("--session-id") + 1]!;
				saveHistory(first, [user("in the terminal"), agent("answered there")]);
				await hook(id, { event: "Stop", conversation: first });
				await api("PUT", path + "/runtime", { mode: "chat" });
				await until(() => v.closed, "TUI end");
				expect((app.sessions as any).acp.ids.get(id, "claude1")).toBe(first);
				await until(async () => (await texts(path)).includes("assistant:answered there"), "terminal conversation in the chat");
				expect(await texts(path)).toEqual(["user:in the terminal", "assistant:answered there"]);
				// a press for the mode already shown hands nothing over again
				(app.sessions as any).ttys.deps.db.query("UPDATE acp_tty_sessions SET conversation = 'stale' WHERE session_id = ?").run(id);
				expect((await api("PUT", path + "/runtime", { mode: "chat" })).status).toBe(200);
				expect((app.sessions as any).acp.ids.get(id, "claude1")).toBe(first);
			} finally { await api("DELETE", path); }
		}, 20_000);

		test("switching to the chat waits while the CLI works in its terminal", async () => {
			const { id } = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json;
			const path = `/sessions/${id}`;
			try {
				const v = await attach(id);
				await until(() => v.out.includes("FAKE TUI"), "TUI");
				const conv = lastStart()[lastStart().indexOf("--session-id") + 1]!;
				await hook(id, { event: "UserPromptSubmit", conversation: conv });
				expect((await api("PUT", path + "/runtime", { mode: "chat" })).status).toBe(409);
				expect((await api("GET", path)).json.runtime).toBe("acp-tty");
				await hook(id, { event: "Stop", conversation: conv });
				expect((await api("PUT", path + "/runtime", { mode: "chat" })).status).toBe(200);
				await until(() => v.closed, "TUI end");
			} finally { await api("DELETE", path); }
		}, 20_000);
	});

	test("a TUI that never finished a turn leaves the chat to start its own conversation", async () => {
		const { id } = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json;
		const path = `/sessions/${id}`;
		try {
			const v = await attach(id);
			await until(() => v.out.includes("FAKE TUI"), "TUI");
			expect((await api("PUT", path + "/runtime", { mode: "chat" })).status).toBe(200);
			await until(() => v.closed, "TUI end");
			expect((app.sessions as any).acp.ids.get(id, "claude1")).toBeUndefined();
		} finally { await api("DELETE", path); }
	});

	test("refused while the chat answers, for a chat model, and for an unknown mode", async () => {
		await api("PUT", "/acp/settings", { sessionMode: "chat" });
		const { id } = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json;
		const chat = (await api("POST", "/sessions", { cwd: ws, provider: "echo", model: ECHO_MODEL.id })).json.id as string;
		try {
			await api("POST", `/sessions/${id}/messages`, { text: "hang" });
			await until(async () => (await api("GET", `/sessions/${id}/status`)).json.running, "chat turn");
			expect((await api("PUT", `/sessions/${id}/runtime`, { mode: "terminal" })).status).toBe(409);
			expect((await api("GET", `/sessions/${id}`)).json.runtime).toBe("acp");
			await api("POST", `/sessions/${id}/abort`);
			await until(async () => !(await api("GET", `/sessions/${id}/status`)).json.running, "abort");
			expect((await api("PUT", `/sessions/${chat}/runtime`, { mode: "terminal" })).status).toBe(400);
			expect((await api("PUT", `/sessions/${id}/runtime`, { mode: "tui" })).status).toBe(400);
			expect((await api("PUT", `/sessions/missing/runtime`, { mode: "chat" })).status).toBe(404);
		} finally {
			await api("DELETE", `/sessions/${id}`);
			await api("DELETE", `/sessions/${chat}`);
			await api("PUT", "/acp/settings", { sessionMode: "terminal" });
		}
	});
});

describe("status from the CLI's hooks", () => {
	test("hooks posted with the session's lease turn into run and question events; a wrong token is refused", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		const v = await attach(id);
		await until(() => v.out.includes("FAKE TUI"), "screen");
		const start = log().trim().split("\n").filter((l) => l.startsWith("start ")).at(-1)!;
		const args = startArgs(start);
		const settings = JSON.parse(readFileSync(args[args.indexOf("--settings") + 1]!, "utf8"));
		const command = settings.hooks.Stop[0].hooks[0].command as string;
		const leasePath = command.split(" ").at(-1)!;
		const events: string[] = [];
		const off = app.bus.subscribe((e) => { if (["run_started", "run_finished", "question_requested", "question_resolved"].includes(e.type)) events.push(e.type); }, id);
		// run the very hook command Claude would run, with its JSON on stdin
		const hook = async (input: object) => {
			const p = Bun.spawn(["sh", "-c", command], { stdin: new Blob([JSON.stringify(input)]), env: { ...process.env } });
			expect(await p.exited).toBe(0);
		};
		try {
			await hook({ hook_event_name: "UserPromptSubmit", session_id: args[args.indexOf("--session-id") + 1], prompt: "fix the login bug" });
			await until(async () => (await api("GET", `/sessions/${id}/status`)).json.running, "running");
			expect((await api("GET", `/sessions/${id}`)).json.title).toBe("fix the login bug");
			await hook({ hook_event_name: "Notification", notification_type: "idle_prompt" });
			expect(events).toEqual(["run_started"]);
			await hook({ hook_event_name: "Notification", notification_type: "permission_prompt" });
			await until(() => events.includes("question_requested"), "waiting for input");
			expect((await api("GET", "/activity")).json.sessions.find((s: any) => s.sessionId === id)).toMatchObject({ pendingQuestions: 1, running: true });
			await hook({ hook_event_name: "PostToolUse", session_id: args[args.indexOf("--session-id") + 1] });
			expect((await api("GET", `/sessions/${id}/status`)).json).toMatchObject({ running: true, pendingQuestions: 0 });
			await hook({ hook_event_name: "Stop", session_id: args[args.indexOf("--session-id") + 1] });
			await until(() => events.includes("run_finished"), "finished");
			expect(events).toEqual(["run_started", "question_requested", "question_resolved", "run_finished"]);
			await hook({ hook_event_name: "Notification", notification_type: "idle_prompt" });
			expect(events).toHaveLength(4);
		} finally { off(); }
		const { url } = JSON.parse(readFileSync(leasePath, "utf8"));
		expect((await fetch(`${url}/hook`, { method: "POST", headers: { authorization: "Bearer nope", "content-type": "application/json" }, body: "{}" })).status).toBe(401);
		v.sock.close();
		await api("DELETE", `/sessions/${id}`);
		await until(() => !existsSync(leasePath), "the lease to go with the CLI");
	});
});

const statusEvents = (id: string) => {
	const events: PipayaEvent[] = [];
	const off = app.bus.subscribe((e) => { if (/^(run_|question_)/.test(e.type)) events.push(e); }, id);
	return { events, off };
};
const ttyLive = (id: string) => (app.sessions as any).ttys.live.get(id);
const ttyHook = (bridge: { url: string; bearer: string }, report: object) => fetch(`${bridge.url}/hook`, { method: "POST", headers: { authorization: `Bearer ${bridge.bearer}`, "content-type": "application/json" }, body: JSON.stringify(report) });
const ttyInput = (v: Awaited<ReturnType<typeof attach>>, data: string) => v.sock.send(JSON.stringify({ type: "input", data }));
const startTty = async (cli: "claude" | "codex" = "claude") => {
	const id = (await api("POST", "/sessions", { cwd: ws, provider: `acp-${cli}`, model: `${cli}1` })).json.id as string;
	const v = await attach(id);
	await until(() => v.out.includes("FAKE TUI"), "TUI");
	return { id, v, path: `/sessions/${id}`, ...statusEvents(id), live: ttyLive(id) };
};

describe("terminal cancellation follows the CLI, not keys or stale hooks", () => {
	for (const kind of ["claude", "codex", "agy"] as const) test(`${kind}: OSC works with no viewers and wins over hooks, without replaying events`, async () => {
		const { id } = (await api("POST", "/sessions", { cwd: ws, provider: `acp-${kind}`, model: `${kind}1` })).json;
		const path = `/sessions/${id}`;
		const { events, off } = statusEvents(id);
		try {
			const v = await attach(id);
			await until(() => v.out.includes("FAKE TUI"), "TUI");
			const live = ttyLive(id);
			v.sock.close();
			await until(() => v.closed, "no terminal viewer");
			const probeCount = () => log().split('in "\\u001b]7501;?').length;
			const before = probeCount();
			live.tty.write("probe?");
			await until(() => probeCount() > before, "server probe response");
			live.tty.write("native work\r");
			await until(() => events.some((e) => e.type === "run_started"), "working OSC without viewers");
			await ttyHook(live.bridge, { event: kind === "agy" ? "agy:Stop" : "Stop", conversation: live.conversation });
			expect((await api("GET", path + "/status")).json.running).toBe(true);
			live.tty.write("native blocked\r");
			await until(() => events.some((e) => e.type === "question_requested"), "blocked OSC");
			const again = await attach(id);
			await until(() => again.out.includes("probe replies: 1"), "replayed terminal screen");
			expect(again.out).not.toContain("]7501;");
			expect(events.map((e) => e.type)).toEqual(["run_started", "question_requested"]);
			const second = await attach(id);
			ttyInput(second, "probe?");
			await until(() => again.out.includes("probe replies: 2") && second.out.includes("probe replies: 2"), "one more reply from server for two viewers");
			expect(again.out).not.toContain("probe replies: 3");
			expect((await api("PUT", path + "/runtime", { mode: "chat" })).status).toBe(409);
			expect((await api("POST", path + "/abort")).json).toEqual({ aborted: true });
			expect((await api("POST", path + "/abort")).json).toEqual({ aborted: false });
			expect((await api("GET", path + "/status")).json).toMatchObject({ running: true, pendingQuestions: 1 });
			await until(() => events.some((e) => e.type === "run_finished"), "CLI acknowledges the interrupt");
			expect(events.map((e) => e.type)).toEqual(["run_started", "question_requested", "question_resolved", "run_finished"]);
			expect(events[2]?.data).toMatchObject({ answered: false, source: "abort" });
			expect(events[3]?.data).toMatchObject({ status: "aborted" });
			expect((await api("POST", path + "/abort")).json).toEqual({ aborted: false });
			expect((await api("PUT", path + "/runtime", { mode: "chat" })).json.runtime).toBe("acp");
		} finally { off(); await api("DELETE", path); }
	}, 12_000);

	test("a consumed interrupt can be retried only with Escape, never a second Ctrl-C", async () => {
		const { v, path, events, off } = await startTty("codex");
		try {
			ttyInput(v, "native work\r");
			await until(() => events.some(e => e.type === "run_started"), "work");
			ttyInput(v, "native modal\r");
			await until(() => events.some(e => e.type === "question_requested"), "modal");
			const from = log().length;
			expect((await api("POST", path + "/abort")).json.aborted).toBe(true);
			await until(() => v.out.includes("interrupt consumed by modal"), "first key consumed");
			expect((await api("POST", path + "/abort")).json.aborted).toBe(false);
			await Bun.sleep(1800);
			expect((await api("POST", path + "/abort")).json.aborted).toBe(true);
			await until(() => events.some(e => e.type === "run_finished"), "Escape cancelled turn");
			expect(log().slice(from).match(/^in .+$/gm)).toEqual(['in "\\u0003"', 'in "\\u001b"']);
			expect(events.at(-1)?.data).toMatchObject({ status: "aborted" });
		} finally { off(); await api("DELETE", path); }
	});

	test("Stop drains an already-received OSC done and does not send a key to idle", async () => {
		const { v, path, live, events, off } = await startTty("codex");
		const flush = live.tty.flushOutput.bind(live.tty);
		const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
		live.tty.flushOutput = async () => { entered.resolve(); await resume.promise; await flush(); };
		try {
			ttyInput(v, "native work\r");
			await until(() => events.some(e => e.type === "run_started"), "work");
			ttyInput(v, "native blocked\r");
			await until(() => events.some(e => e.type === "question_requested"), "permission modal");
			const stop = api("POST", path + "/abort");
			await entered.promise;
			ttyInput(v, "native done\r");
			await until(() => events.some(e => e.type === "run_finished"), "native done");
			const afterDone = log();
			resume.resolve();
			expect((await stop).json.aborted).toBe(false);
			expect(log()).toBe(afterDone);
			expect(events.at(-1)?.data).toMatchObject({ status: "ok" });
		} finally { resume.resolve(); off(); await api("DELETE", path); }
	});

	test("startup blocking resolves as dismissed and early OSC idle preserves submit grace", async () => {
		const { v, path, events, off } = await startTty();
		try {
			ttyInput(v, "native blocked\r");
			await until(() => events.some(e => e.type === "question_requested"), "startup question");
			ttyInput(v, "native idle\r");
			await until(() => events.some(e => e.type === "question_resolved"), "dismissed question");
			expect(events.map(e => e.type)).toEqual(["question_requested", "question_resolved"]);
			expect(events.at(-1)?.data).toMatchObject({ source: "dismissed" });
			expect((await api("PUT", path + "/runtime", { mode: "chat" })).status).toBe(409);
		} finally { off(); await api("DELETE", path); }
	});

	test("a missing Claude Stop recovers from the transcript, but a running tool is never timed out", async () => {
		const { path, live, events, off } = await startTty();
		const sessionId = live.conversation;
		const transcript = live.transcript.path as string;
		mkdirSync(join(transcript, ".."), { recursive: true });
		const append = (row: object) => appendFileSync(transcript, JSON.stringify({ ...row, sessionId }) + "\n");
		try {
			await ttyHook(live.bridge, { event: "UserPromptSubmit", conversation: sessionId });
			append({ type: "assistant", message: { stop_reason: "tool_use", content: [{ type: "tool_use" }] } });
			expect((await api("POST", path + "/abort")).json.aborted).toBe(true);
			await Bun.sleep(1800);
			expect((await api("POST", path + "/abort")).json.aborted).toBe(true);
			expect((await api("GET", path + "/status")).json.running).toBe(true);
			append({ type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "text", text: "complete" }] } });
			await until(() => events.some(e => e.type === "run_finished"), "transcript finished");
			expect(events.at(-1)?.data).toMatchObject({ status: "ok" });
			await ttyHook(live.bridge, { event: "UserPromptSubmit", conversation: sessionId });
			append({ type: "user", message: { content: "[Request interrupted by user]" } });
			appendFileSync(transcript, (JSON.stringify({ type: "progress", details: " ".repeat(1000) }) + "\n").repeat(2200));
			await until(() => events.filter(e => e.type === "run_finished").length === 2, "interrupt before large burst");
			expect(events.at(-1)?.data).toMatchObject({ status: "aborted" });
		} finally { off(); await api("DELETE", path); }
	});

	test("Codex emits one compatibility warning when OSC works but lifecycle hooks are missing", async () => {
		const { v, path, events, off } = await startTty("codex");
		const ttys = (app.sessions as any).ttys;
		const warn = spyOn(ttys.deps, "log").mockImplementation(() => {});
		try {
			for (let turn = 1; turn <= 2; turn++) {
				ttyInput(v, "native work\r");
				await until(() => events.filter(e => e.type === "run_started").length === turn, "native start");
				ttyInput(v, "native done\r");
				await until(() => events.filter(e => e.type === "run_finished").length === turn, "native completion");
			}
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("no lifecycle hook"));
		} finally { warn.mockRestore(); off(); await api("DELETE", path); }
	});

	test("a missing Codex notify recovers only from a matching rollout turn", async () => {
		const { id } = (await api("POST", "/sessions", { cwd: ws, provider: "acp-codex", model: "codex1" })).json;
		const path = `/sessions/${id}`;
		const { events, off } = statusEvents(id);
		try {
			const v = await attach(id);
			await until(() => v.out.includes("FAKE TUI"), "TUI");
			const live = ttyLive(id);
			const conversation = randomUUID(), turn = randomUUID();
			const folder = join(live.transcript.config, "sessions", "2026", "12", "05");
			const transcript = join(folder, `rollout-2026-12-05T13-15-00-${conversation}.jsonl`);
			const append = (payload: object) => appendFileSync(transcript, JSON.stringify({ type: "event_msg", payload }) + "\n");
			await ttyHook(live.bridge, { event: "UserPromptSubmit", conversation, turn, transcript });
			mkdirSync(folder, { recursive: true });
			append({ type: "task_complete", turn_id: "old" });
			await Bun.sleep(235);
			expect(events.map(e => e.type)).toEqual(["run_started"]);
			append({ type: "turn_aborted", turn_id: turn, reason: "interrupted" });
			await until(() => events.some(e => e.type === "run_finished"), "Codex rollout abort");
			expect(events.at(-1)?.data).toMatchObject({ status: "aborted" });
		} finally { off(); await api("DELETE", path); }
	});

	test("first interrupted Claude turn is resumed and imported, without resurrecting an old marker", async () => {
		const { id, v, path, events, off, live } = await startTty();
		const conversation = live.conversation as string;
		const status = () => api("GET", path + "/status");
		try {
			await ttyHook(live.bridge, { event: "UserPromptSubmit", conversation });
			ttyInput(v, "save first prompt\r");
			await until(() => v.out.includes("first prompt saved"), "saved transcript");
			const history = join(dir, "acp-profiles", "claude1", ".fake-history");
			mkdirSync(history, { recursive: true });
			writeFileSync(join(history, `${conversation}.json`), JSON.stringify(["first typed prompt", "[Request interrupted by user]"].map((text) => ({ sessionUpdate: "user_message_chunk", content: { type: "text", text } }))));
			ttyInput(v, "\x1b");
			await until(() => events.some((e) => e.type === "run_finished"), "transcript interrupt without Stop");
			expect(events.at(-1)?.data).toMatchObject({ status: "aborted" });
			expect((await status()).json.running).toBe(false);
			await ttyHook(live.bridge, { event: "UserPromptSubmit", conversation });
			await Bun.sleep(225);
			expect((await status()).json.running).toBe(true);
			await ttyHook(live.bridge, { event: "Stop", conversation });
			expect((await api("PUT", path + "/runtime", { mode: "chat" })).status).toBe(200);
			await until(() => app.bus.history({ sessionId: id, after: 0, limit: 100 }).some((e) => e.type === "message_end"), "import");
			const messages = (await api("GET", path + "/messages")).json.messages.map((m: any) => m.message);
			expect(messages).toMatchObject([{ role: "user", content: [{ text: "first typed prompt" }] }, { role: "assistant", stopReason: "aborted" }]);
			expect((await api("PUT", path + "/runtime", { mode: "terminal" })).status).toBe(200);
			const next = await attach(id);
			await until(() => next.out.includes(`"--resume","${conversation}"`), "bound conversation resumes");
		} finally { off(); await api("DELETE", path); }
	});

	test("a queued Claude prompt does not end the active run; CLI exit resolves its question as an error", async () => {
		const { v, path, events, off, live } = await startTty();
		const hook = (event: string, notification?: string) => ttyHook(live.bridge, { event, conversation: live.conversation, notification });
		try {
			await hook("UserPromptSubmit"); await hook("UserPromptSubmit");
			await hook("Notification", "permission_prompt");
			ttyInput(v, "exit\r");
			await until(() => v.closed && events.length === 4, "exit and question resolution");
			expect(events.map((e) => e.type)).toEqual(["run_started", "question_requested", "question_resolved", "run_finished"]);
			expect(events[2]?.data).toMatchObject({ answered: false, source: "abort" });
			expect(events[3]?.data).toMatchObject({ status: "error" });
			expect((await hook("Stop")).status).toBe(401);
			expect((await api("GET", path + "/status")).json).toMatchObject({ running: false, pendingQuestions: 0 });
		} finally { off(); await api("DELETE", path); }
	});

	test("history import is not a running prompt and blocks terminal startup until its load is done", async () => {
		const { path, id, events, off, live } = await startTty();
		const conversation = live.conversation as string;
		const history = join(dir, "acp-profiles", "claude1", ".fake-history");
		mkdirSync(history, { recursive: true });
		writeFileSync(join(history, `${conversation}.json`), JSON.stringify([{ sessionUpdate: "user_message_chunk", content: { type: "text", text: "import in flight" } }]));
		process.env.FAKE_ACP_LOAD_DELAY = "500";
		try {
			await ttyHook(live.bridge, { event: "UserPromptSubmit", conversation });
			await ttyHook(live.bridge, { event: "Stop", conversation });
			expect((await api("PUT", path + "/runtime", { mode: "chat" })).json.runtime).toBe("acp");
			expect((await api("POST", path + "/abort")).json).toEqual({ aborted: false });
			const switchBack = await api("PUT", path + "/runtime", { mode: "terminal" });
			expect(switchBack.status).toBe(409);
			expect(switchBack.json.error.message).toContain("loading the terminal conversation");
			await until(() => app.bus.history({ sessionId: id, after: 0, limit: 100 }).some((e) => e.type === "message_end"), "import after abort");
			expect(events.map((e) => e.type)).toEqual(["run_started", "run_finished"]);
			expect((await api("PUT", path + "/runtime", { mode: "terminal" })).json.runtime).toBe("acp-tty");
		} finally { delete process.env.FAKE_ACP_LOAD_DELAY; off(); await api("DELETE", path); }
	});

	test("Codex and Antigravity hook fallbacks bind, start, and cancel their root runs", async () => {
		for (const kind of ["codex", "agy"] as const) {
			const { id } = (await api("POST", "/sessions", { cwd: ws, provider: `acp-${kind}`, model: `${kind}1` })).json;
			const path = `/sessions/${id}`;
			const { events, off } = statusEvents(id);
			try {
				const v = await attach(id);
				await until(() => v.out.includes("FAKE TUI"), "TUI");
				const live = ttyLive(id);
				const conversation = randomUUID();
				const root = { conversation, rootConversation: conversation };
				const hook = (event: string, extra?: object) => ttyHook(live.bridge, { ...root, event, ...extra });
				await hook(kind === "agy" ? "agy:SessionStart" : "SessionStart");
				await hook(kind === "agy" ? "agy:PreInvocation" : "UserPromptSubmit", { turn: "t1" });
				expect((await api("GET", path + "/status")).json.running).toBe(true);
				if (kind === "codex") await hook("agent-turn-complete", { turn: "previous" });
				else await hook("agy:Stop", { fullyIdle: false });
				expect(events.map((e) => e.type)).toEqual(["run_started"]);
				await hook(kind === "agy" ? "agy:Stop" : "Interrupt", { turn: "t1", termination: "USER_CANCELED" });
				expect(events.map((e) => e.type)).toEqual(["run_started", "run_finished"]);
				expect(events[1]?.data).toMatchObject({ status: "aborted" });
				expect((await api("GET", path + "/status")).json.running).toBe(false);
			} finally { off(); await api("DELETE", path); }
		}
	});

	test("WS abort uses the same native terminal interrupt", async () => {
		const { id, v, path, events, off } = await startTty();
		let socket: WebSocket | undefined;
		try {
			ttyInput(v, "native work\r");
			await until(() => events.some(e => e.type === "run_started"), "run started");
			const ws = socket = new WebSocket(`${base.replace("http", "ws")}/ws`, { headers: { authorization: "Bearer test-token" } });
			let ack: unknown;
			ws.onopen = () => ws.send(JSON.stringify({ id: "interrupt", op: "abort", sessionId: id }));
			ws.onmessage = ({ data }) => { const message = JSON.parse(String(data)); if (message.id === "interrupt") ack = message; };
			expect(await until(() => ack, "WS abort acknowledgement")).toMatchObject({ ok: true, result: { aborted: true } });
			await until(() => events.some(e => e.type === "run_finished"), "native stop");
			expect(events.at(-1)?.data).toMatchObject({ status: "aborted" });
		} finally { socket?.close(); off(); await api("DELETE", path); }
	});

	test("a prompt arriving just before the terminal handover is not killed", async () => {
		const { path, events, off, live } = await startTty();
		const original = live.tty.flushOutput.bind(live.tty);
		const entered = Promise.withResolvers<void>(), go = Promise.withResolvers<void>();
		live.tty.flushOutput = async () => { entered.resolve(); await go.promise; await original(); };
		try {
			const switching = api("PUT", path + "/runtime", { mode: "chat" });
			await entered.promise;
			await ttyHook(live.bridge, { event: "UserPromptSubmit", conversation: live.conversation });
			go.resolve();
			expect((await switching).status).toBe(409);
			expect(events.map((e) => e.type)).toEqual(["run_started"]);
			expect((await api("GET", path)).json.runtime).toBe("acp-tty");
		} finally { go.resolve(); off(); await api("DELETE", path); }
	});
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
			const again = provisionProfile({ agent: "claude", configDir: cfg, home: h, skills: [a, b] });
			expect(again.linked).toEqual([]);
			// alpha switched off: its link goes; a link the person repointed is theirs now
			rmSync(join(cfg, "CLAUDE.md"));
			writeFileSync(join(cfg, "CLAUDE.md"), "my own memory");
			const off = provisionProfile({ agent: "claude", configDir: cfg, home: h, skills: [] });
			expect(off.removed).toEqual([join(cfg, "skills", "alpha")]);
			expect(readFileSync(join(cfg, "CLAUDE.md"), "utf8")).toBe("my own memory");
			const manifest = JSON.parse(readFileSync(join(cfg, MANIFEST), "utf8"));
			expect(manifest.links).toEqual([]);
			// a symlink the person made where pipaya would link is theirs too
			symlinkSync(b.baseDir, join(cfg, "skills", "gamma"));
			const g = skill(join(root, "skills"), "gamma");
			expect(provisionProfile({ agent: "claude", configDir: cfg, home: h, skills: [g] }).kept).toContain(join(cfg, "skills", "gamma"));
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
			const mcp = JSON.parse(readFileSync(layout.mcpConfig!, "utf8"));
			expect(mcp.mcpServers).toEqual({ mine: { command: "x" }, pipaya: { command: "/bin/pipaya", args: ["--acp-bridge-proxy"] } });
			// a `pipaya` server the person made is not replaced
			const agy2 = join(root, "agy2");
			mkdirSync(join(agy2, ".gemini", "config"), { recursive: true });
			writeFileSync(agentLayout("agy", agy2).mcpConfig!, JSON.stringify({ mcpServers: { pipaya: { command: "theirs" } } }));
			provisionProfile({ agent: "agy", configDir: agy2, home: h, skills: [], mcp: { command: "/bin/pipaya", args: [] } });
			expect(JSON.parse(readFileSync(agentLayout("agy", agy2).mcpConfig!, "utf8")).mcpServers.pipaya.command).toBe("theirs");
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

	test("starting a CLI session links the person's skills into its profile", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		const v = await attach(id);
		await until(() => v.out.includes("FAKE TUI"), "screen");
		const cfg = join(dir, "acp-profiles", "claude1");
		expect(readlinkSync(join(cfg, "skills", "demo"))).toBe(join(home, ".agents", "skills", "demo"));
		expect(readlinkSync(join(cfg, "CLAUDE.md"))).toBe(join(home, ".agents", "AGENTS.md"));
		v.sock.close();
		await api("DELETE", `/sessions/${id}`);
	});
});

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
		writeFileSync(join(home, ".agents", "subagents", "restricted.md"), "---\nmodel: acp-agy/agy1\n---\nBe brief");
		const r = await delegate("say hello", "restricted");
		expect(r.isError).toBe(true);
		expect(r.content[0].text).toContain("not available for headless delegation");
	});
});


describe("Antigravity conversation resume", () => {
	const first = "417cd277-5dda-4a54-8aa1-b61d36278130";
	const second = "1fb7b4c3-eebc-4aa8-9bac-6fc671f66489";
	const child = "b1b0eff9-e815-475a-a2a0-01d67b547c2d";

	test("only relays identity fields for supported hooks with root metadata", () => {
		expect(agyReport({ hookEventName: "Stop", conversationId: first })).toBeUndefined();
		expect(agyReport({ hookEventName: "Stop", conversationId: child, rootConversationId: first })).toBeUndefined();
		expect(agyReport({ hookEventName: "Stop", conversationId: child, rootConversationId: child, parentConversationId: first })).toBeUndefined();
		expect(agyReport({ hookEventName: "PreToolUse", conversationId: first, rootConversationId: first })).toBeUndefined();
		const payload = { hook_event_name: "PreInvocation", conversation_id: first, root_conversation_id: first, lastUserInput: "do not relay", transcriptPath: "do not read" };
		expect(JSON.parse(JSON.stringify(agyReport(payload)))).toEqual({ event: "agy:PreInvocation", conversation: first, rootConversation: first });
	});

	test("keeps user agy hooks, upgrades its own entry, and leaves user edits alone on cleanup", () => {
		const cfgDir = join(dir, "agy-hooks-config");
		const file = join(cfgDir, ".gemini", "config", "hooks.json");
		const user = { myHook: { enabled: false } };
		mkdirSync(join(cfgDir, ".gemini", "config"), { recursive: true });
		writeFileSync(file, JSON.stringify(user));
		const inputs = { agent: "agy" as const, configDir: cfgDir, home, skills: [] };
		const get = () => JSON.parse(readFileSync(file, "utf8"));
		provisionProfile({ ...inputs, agyHook: "one" });
		const bundle = "pipaya-conversation-resume";
		expect(get()[bundle].SessionStart[0].command).toBe("one SessionStart");
		provisionProfile({ ...inputs, agyHook: "two" });
		expect(get()[bundle].Stop[0].command).toBe("two Stop");
		expect(get().myHook).toEqual(user.myHook);
		unprovisionProfile("agy", cfgDir);
		expect(get()).toEqual(user);
		const edited = { ...user, [bundle]: { enabled: false } };
		writeFileSync(file, JSON.stringify(edited));
		expect(provisionProfile({ ...inputs, agyHook: "one" }).kept).toContain(`${file}#${bundle}`);
		unprovisionProfile("agy", cfgDir);
		expect(get()).toEqual(edited);
	});

	test("resumes the exact root after CLI exit and server restart, without mixing two sessions in one profile and cwd", async () => {
		const create = async () => (await api("POST", "/sessions", { cwd: ws, provider: "acp-agy", model: "agy1" })).json.id as string;
		const [a, b] = await Promise.all([create(), create()]);
		const open = async (id: string, args: string[]) => {
			const v = await attach(id);
			await until(() => v.out.includes(`FAKE TUI ${JSON.stringify(args)}`), "agy argv");
			return v;
		};
		const emit = async (v: Awaited<ReturnType<typeof attach>>, conversationId: string, rootConversationId?: string, parentConversationId?: string) => {
			const report = JSON.stringify({ hookEventName: "PreInvocation", conversationId, rootConversationId, parentConversationId });
			const sequence = (v.out.match(/hook done/g) ?? []).length;
			v.sock.send(JSON.stringify({ type: "input", data: `hook ${Buffer.from(report).toString("base64")}\r` }));
			await until(() => (v.out.match(/hook done/g) ?? []).length > sequence, "native hook command finished");
		};
		const exit = async (v: Awaited<ReturnType<typeof attach>>) => {
			v.sock.send(JSON.stringify({ type: "input", data: "exit\r" }));
			await until(() => v.control.some((c) => c.type === "exit"), "agy process exit");
			v.sock.close();
		};
		const av = await open(a, []);
		const bv = await open(b, []);
		await emit(av, child, first);
		await emit(av, child); // unknown root
		await emit(av, child, child, second); // explicit parent, even if self-declared root
		await emit(av, first, first);
		await emit(bv, first, first); // a owns it already
		await emit(bv, second, second);
		await emit(av, child, child); // a cannot rebind
		await exit(av);
		const av2 = await open(a, ["--conversation", first]);
		av2.sock.close();
		bv.sock.close();
		await app.close();
		await startApp();
		const av3 = await open(a, ["--conversation", first]);
		const bv2 = await open(b, ["--conversation", second]);
		av3.sock.close();
		bv2.sock.close();
		expect((await api("DELETE", `/sessions/${a}`)).status).toBe(204);
		expect((await api("DELETE", `/sessions/${b}`)).status).toBe(204);
	}, 25_000);
});
