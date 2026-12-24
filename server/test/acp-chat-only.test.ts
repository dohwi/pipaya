import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";

/**
 * Agent CLI sessions run only as pipaya chats. The retired terminal (TUI) mode is refused through every old door, plain
 * shell terminals still work, and a synthetic database from before the change carries its terminal sessions over: the
 * chat reopens the CLI's same conversation strictly (a failed `session/load` fails the send, it never quietly starts a
 * new conversation) and the terminal's turns join the transcript before the chat's own.
 */
let app: App | undefined;
let dir: string;
let ws: string;
let home: string;
let base: string;
let cfg: Config;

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
const idle = (id: string) => until(async () => !(await api("GET", `/sessions/${id}/status`)).json.running, "idle");
const texts = async (id: string) => ((await api("GET", `/sessions/${id}/messages`)).json.messages as any[]).map((m) => {
	const c = m.message.content;
	return `${m.message.role}:${typeof c === "string" ? c : c.filter((b: any) => b.type === "text").map((b: any) => b.text).join("")}`;
});

async function startApp() {
	app = await buildApp(cfg, { strictResponses: true, home, acpBinDirs: [join(dir, "bin")], extensionDirs: [], builtinSkills: false });
	await app.server.listen({ host: "127.0.0.1", port: 0 });
	base = `http://127.0.0.1:${(app.server.server.address() as { port: number }).port}`;
}
async function stopApp() {
	await app?.close();
	app = undefined;
}

const PROFILES = [
	{ id: "claude1", label: "Claude 1", agent: "claude", enabled: true },
	{ id: "codex1", label: "Codex 1", agent: "codex", enabled: true },
];

/** What the CLI saved of a conversation, as the fake's `session/load` replays it. */
const saveHistory = (profile: string, conversation: string, updates: object[]) => {
	const d = join(dir, "acp-profiles", profile, ".fake-history");
	mkdirSync(d, { recursive: true });
	writeFileSync(join(d, `${conversation}.json`), JSON.stringify(updates));
};
const user = (text: string) => ({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
const agent = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

const compact = (db: Database, id: string) => db.query(`INSERT INTO session_compactions (session_id, upto_seq, summary, tokens_before, created_at)
	SELECT ?, MAX(seq), 'old chat summary', 42, 1 FROM messages WHERE session_id = ?`).run(id, id);

/** The rows the retired terminal mode left behind, written straight into the database as an older server would have. */
function seedLegacy(db: Database) {
	db.exec(`CREATE TABLE IF NOT EXISTS acp_tty_sessions (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, profile_id TEXT NOT NULL, conversation TEXT NOT NULL, updated_at INTEGER NOT NULL)`);
	db.exec(`CREATE TABLE IF NOT EXISTS acp_tty_inbox (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, sender TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL)`);
	db.exec(`CREATE TABLE IF NOT EXISTS acp_session_runtime (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, mode TEXT NOT NULL)`);
	db.query("INSERT INTO settings (key, data) VALUES ('acp_session_mode', '\"terminal\"') ON CONFLICT(key) DO UPDATE SET data = excluded.data").run();
	// an older server never ran the carry-over
	db.query("DELETE FROM settings WHERE key = 'acp_tty_migrated'").run();
}

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-chat-only-"));
	ws = join(dir, "ws");
	home = join(dir, "home");
	mkdirSync(ws, { recursive: true });
	mkdirSync(join(dir, "bin"), { recursive: true });
	const fake = join(import.meta.dir, "fixtures", "fake-acp-agent.ts");
	for (const name of ["claude-agent-acp", "codex-acp"]) {
		writeFileSync(join(dir, "bin", name), `#!/bin/sh\nexec bun ${JSON.stringify(fake)} "$@"\n`);
		chmodSync(join(dir, "bin", name), 0o755);
	}
	cfg = { host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "test-token", workspaceRoot: ws, logLevel: "silent" };
	await startApp();
	expect((await api("PUT", "/acp/profiles", { profiles: PROFILES })).status).toBe(200);
});

afterAll(async () => {
	await stopApp();
	delete process.env.FAKE_ACP_LOAD_FAIL;
	rmSync(dir, { recursive: true, force: true });
});

describe("the terminal mode is gone", () => {
	test("settings report chat only; saving terminal is refused, chat is accepted", async () => {
		expect((await api("GET", "/acp/profiles")).json.sessionMode).toBe("chat");
		const terminal = await api("PUT", "/acp/settings", { sessionMode: "terminal" });
		expect(terminal.status).toBe(400);
		expect(terminal.json.error.code).toBe("terminal_mode_removed");
		const chat = await api("PUT", "/acp/settings", { sessionMode: "chat" });
		expect(chat.status).toBe(200);
		expect(chat.json.sessionMode).toBe("chat");
		expect((await api("PUT", "/acp/settings", { sessionMode: "bad" })).status).toBe(400);
	});

	test("an agent CLI session is a chat; the old switch accepts chat, refuses terminal; the terminal socket is gone", async () => {
		const { id, runtime } = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json;
		const chatSession = (await api("POST", "/sessions", { cwd: ws, provider: "acp-codex", model: "codex1" })).json.id as string;
		try {
			expect(runtime).toBe("acp");
			const toChat = await api("PUT", `/sessions/${id}/runtime`, { mode: "chat" });
			expect(toChat.status).toBe(200);
			expect(toChat.json.runtime).toBe("acp");
			const toTerminal = await api("PUT", `/sessions/${id}/runtime`, { mode: "terminal" });
			expect(toTerminal.status).toBe(400);
			expect(toTerminal.json.error.code).toBe("terminal_mode_removed");
			expect((await api("PUT", `/sessions/${id}/runtime`, { mode: "tui" })).status).toBe(400);
			expect((await api("PUT", `/sessions/missing/runtime`, { mode: "chat" })).status).toBe(404);
			expect((await api("GET", `/sessions/${id}/tty/inbox`)).status).toBe(409);
			expect((await api("POST", `/sessions/${id}/tty/inbox/x`, { action: "dismiss" })).status).toBe(404);
			const ticket = (await api("POST", "/stream-tickets")).json.ticket as string;
			const ws404 = await fetch(`${base}/sessions/${id}/tty/ws?ticket=${encodeURIComponent(ticket)}`, { headers: { authorization: "Bearer test-token" } });
			expect(ws404.status).toBe(404);
			// sends go to the chat
			expect((await api("POST", `/sessions/${id}/messages`, { text: "say hello" })).json).toEqual({ accepted: "prompt" });
			await idle(id);
			expect(await texts(id)).toEqual(["user:say hello", "assistant:hello"]);
			expect((await api("GET", `/sessions/${chatSession}`)).json.runtime).toBe("acp");
		} finally {
			await api("DELETE", `/sessions/${id}`);
			await api("DELETE", `/sessions/${chatSession}`);
		}
	});

	test("the leftover hook command of an old Antigravity profile exits without starting a server", async () => {
		const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "index.ts"), "--acp-tty-hook", "agy", "Stop"], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, PIPAYA_PORT: "1" } });
		const code = await Promise.race([proc.exited, Bun.sleep(8000).then(() => { proc.kill(); return -1; })]);
		expect(code).toBe(0);
	});
});

describe("plain shell terminals are kept", () => {
	test("create, list, write, read, close", async () => {
		// This probe sends POSIX arithmetic, regardless of the host login shell.
		const shell = process.platform === "win32" ? undefined : Bun.which("sh");
		const created = await api("POST", "/terminals", { cwd: ws, ...(shell ? { shell } : {}) });
		expect(created.status).toBe(201);
		const tid = created.json.id as string;
		try {
			expect(((await api("GET", "/terminals")).json.terminals as any[]).some((t) => t.id === tid)).toBe(true);
			const ticket = (await api("POST", "/stream-tickets")).json.ticket as string;
			const sock = new WebSocket(`${base.replace("http", "ws")}/terminals/${tid}/ws?ticket=${encodeURIComponent(ticket)}`);
			sock.binaryType = "arraybuffer";
			let out = "";
			let hello = false;
			sock.onmessage = (m) => {
				if (typeof m.data === "string") { if (JSON.parse(m.data).type === "hello") hello = true; }
				else out += new TextDecoder().decode(new Uint8Array(m.data as ArrayBuffer));
			};
			await until(() => hello, "terminal hello");
			const command = process.platform !== "win32" ? "echo plain-$((40+2))" : /powershell|pwsh/i.test(created.json.shell) ? '"plain-$(40+2)"' : "echo plain-42";
			sock.send(JSON.stringify({ type: "input", data: `${command}\r` }));
			await until(() => out.includes("plain-42"), "shell output");
			sock.close();
		} finally {
			expect((await api("DELETE", `/terminals/${tid}`)).status).toBeLessThan(300);
		}
	});
});

describe("sessions of the retired terminal mode go on as chats", () => {
	const ids: Record<string, string> = {};

	beforeAll(async () => {
		// sessions made on the current server, then marked as an older server would have left them
		const create = async (model: string, provider = "acp-claude") => (await api("POST", "/sessions", { cwd: ws, provider, model })).json.id as string;
		ids.claudeTerm = await create("claude1");
		ids.claudeUnsaved = await create("claude1");
		ids.codexTerm = await create("codex1", "acp-codex");
		ids.chatPicked = await create("claude1");
		ids.loadFails = await create("codex1", "acp-codex");
		ids.moved = await create("codex1", "acp-codex");
		ids.chatSame = await create("claude1");
		await api("POST", `/sessions/${ids.chatSame}/messages`, { text: "old compacted turn" });
		await idle(ids.chatSame);
		// a chat turn on the session later switched to the terminal: its chat conversation is fake-1
		await api("POST", `/sessions/${ids.chatPicked}/messages`, { text: "say hello" });
		await idle(ids.chatPicked);
		await stopApp();

		const db = new Database(cfg.dbPath);
		seedLegacy(db);
		const tty = db.query("INSERT INTO acp_tty_sessions (session_id, profile_id, conversation, updated_at) VALUES (?, ?, ?, 1)");
		// Claude, terminal by default, its first turn saved by the CLI (the started marker)
		tty.run(ids.claudeTerm!, "claude1", "11111111-1111-4111-8111-111111111111");
		db.query("INSERT INTO settings (key, data) VALUES (?, '1')").run(`acp_tty_started:${ids.claudeTerm}:claude1`);
		// Claude, the id pipaya picked but the CLI never saved: nothing to resume, the chat starts its own
		tty.run(ids.claudeUnsaved!, "claude1", "22222222-2222-4222-8222-222222222222");
		// Codex reported its thread id through its hook
		tty.run(ids.codexTerm!, "codex1", "33333333-3333-4333-8333-333333333333");
		// picked chat on its tab, with its own chat conversation: the switch back already handed the terminal over
		tty.run(ids.chatPicked!, "claude1", "44444444-4444-4444-8444-444444444444");
		db.query("INSERT INTO settings (key, data) VALUES (?, '1')").run(`acp_tty_started:${ids.chatPicked}:claude1`);
		db.query("INSERT INTO acp_session_runtime (session_id, mode) VALUES (?, 'chat')").run(ids.chatPicked!);
		// a conversation the CLI cannot reopen any more
		tty.run(ids.loadFails!, "codex1", "55555555-5555-4555-8555-555555555555");
		// a row of another profile than the session's model now: not this session's conversation
		tty.run(ids.moved!, "claude1", "66666666-6666-4666-8666-666666666666");
		// switched back to the chat earlier, which took the terminal's conversation over: still reopened strictly
		tty.run(ids.chatSame!, "claude1", "88888888-8888-4888-8888-888888888888");
		db.query("UPDATE acp_sessions SET acp_session_id = '88888888-8888-4888-8888-888888888888' WHERE session_id = ?").run(ids.chatSame!);
		compact(db, ids.chatSame!);
		db.query("INSERT INTO acp_session_runtime (session_id, mode) VALUES (?, 'chat')").run(ids.chatSame!);
		db.query("INSERT INTO acp_tty_inbox (id, session_id, sender, text, created_at) VALUES ('i1', ?, 'peer', 'kept', 1)").run(ids.codexTerm!);
		db.close();

		saveHistory("claude1", "11111111-1111-4111-8111-111111111111", [user("typed in the terminal"), agent("answered in the terminal")]);
		saveHistory("codex1", "33333333-3333-4333-8333-333333333333", [user("codex terminal turn"), agent("codex answer")]);
		saveHistory("claude1", "88888888-8888-4888-8888-888888888888", [user("said before the switch back"), agent("ok")]);
		process.env.FAKE_ACP_LOAD_FAIL = "55555555-5555-4555-8555-555555555555";
		await startApp();
	});

	const chatId = (id: string) => new Database(cfg.dbPath, { readonly: true }).query("SELECT profile_id, acp_session_id FROM acp_sessions WHERE session_id = ?").get(id) as { profile_id: string; acp_session_id: string } | null;

	test("every session shows as a chat after the upgrade, and the saved default reads chat", async () => {
		for (const id of Object.values(ids)) expect((await api("GET", `/sessions/${id}`)).json.runtime).toBe("acp");
		expect((await api("GET", "/acp/profiles")).json.sessionMode).toBe("chat");
	});

	test("the migration bound each saved terminal conversation to its chat, and nothing else", () => {
		expect(chatId(ids.claudeTerm!)).toEqual({ profile_id: "claude1", acp_session_id: "11111111-1111-4111-8111-111111111111" });
		expect(chatId(ids.codexTerm!)).toEqual({ profile_id: "codex1", acp_session_id: "33333333-3333-4333-8333-333333333333" });
		expect(chatId(ids.claudeUnsaved!)).toBeNull();
		expect(chatId(ids.chatPicked!)?.acp_session_id).toBe("fake-1");
		expect(chatId(ids.moved!)).toBeNull();
		// the old rows stay where they were (nothing is deleted)
		const db = new Database(cfg.dbPath, { readonly: true });
		expect((db.query("SELECT COUNT(*) AS n FROM acp_tty_sessions").get() as { n: number }).n).toBe(7);
		expect((db.query("SELECT session_id FROM acp_legacy_resume ORDER BY session_id").all() as { session_id: string }[]).map((r) => r.session_id).sort())
			.toEqual([ids.claudeTerm!, ids.codexTerm!, ids.loadFails!, ids.chatSame!].sort());
		expect((db.query("SELECT COUNT(*) AS n FROM acp_tty_inbox").get() as { n: number }).n).toBe(1);
		db.close();
	});

	test("a used terminal session is not an empty session to drop", async () => {
		const r = await api("PATCH", `/sessions/${ids.codexTerm}?deleteIfEmpty=true`, { closed: true });
		expect(r.status).toBe(200);
		expect((await api("GET", `/sessions/${ids.codexTerm}`)).status).toBe(200);
		expect((await api("PATCH", `/sessions/${ids.codexTerm}`, { closed: false })).status).toBe(200);
	});

	test("the first send reopens the conversation and adds the terminal's turns before its own", async () => {
		expect((await api("POST", `/sessions/${ids.claudeTerm}/messages`, { text: "say hello" })).json).toEqual({ accepted: "prompt" });
		await idle(ids.claudeTerm!);
		expect(await texts(ids.claudeTerm!)).toEqual(["user:typed in the terminal", "assistant:answered in the terminal", "user:say hello", "assistant:hello"]);
		expect(chatId(ids.claudeTerm!)?.acp_session_id).toBe("11111111-1111-4111-8111-111111111111");
		// a restart imports nothing twice
		await stopApp();
		await startApp();
		await api("POST", `/sessions/${ids.claudeTerm}/messages`, { text: "say hello" });
		await idle(ids.claudeTerm!);
		expect((await texts(ids.claudeTerm!)).length).toBe(6);

		await api("POST", `/sessions/${ids.chatSame}/messages`, { text: "say hello" });
		await idle(ids.chatSame!);
		// Its summary represents the compacted turn, not another stored prompt to skip on import.
		expect((await texts(ids.chatSame!)).slice(-4)).toEqual(["user:said before the switch back", "assistant:ok", "user:say hello", "assistant:hello"]);

		await api("POST", `/sessions/${ids.codexTerm}/messages`, { text: "say hello" });
		await idle(ids.codexTerm!);
		expect(await texts(ids.codexTerm!)).toEqual(["user:codex terminal turn", "assistant:codex answer", "user:say hello", "assistant:hello"]);
	}, 20_000);

	test("a Claude id the CLI never saved, a chat already handed over, a moved session: plain chats", async () => {
		for (const id of [ids.claudeUnsaved!, ids.moved!]) {
			await api("POST", `/sessions/${id}/messages`, { text: "say hello" });
			await idle(id);
			expect(await texts(id)).toEqual(["user:say hello", "assistant:hello"]);
		}
		await api("POST", `/sessions/${ids.chatPicked}/messages`, { text: "say hello" });
		await idle(ids.chatPicked!);
		expect((await texts(ids.chatPicked!)).length).toBe(4);
	});

	test("a conversation the CLI cannot reopen fails the send, never quietly starting a new one", async () => {
		// Changing accounts can replace the per-session active binding before the first migrated prompt.
		// The migration marker still owns this profile's original conversation; never silently allocate a new one.
		const db = new Database(cfg.dbPath);
		db.query("UPDATE acp_sessions SET profile_id = 'claude1', acp_session_id = 'unrelated' WHERE session_id = ?").run(ids.loadFails!);
		db.close();
		const sent = await api("POST", `/sessions/${ids.loadFails}/messages`, { text: "say hello" });
		expect(sent.status).toBe(409);
		expect(sent.json.error.message).toContain("could not reopen");
		expect(await texts(ids.loadFails!)).toEqual([]);
		expect(chatId(ids.loadFails!)?.acp_session_id).toBe("unrelated");
		// the profile is not marked broken for it
		const profile = ((await api("GET", "/acp/profiles")).json.profiles as any[]).find((p) => p.id === "codex1");
		expect(profile.setup.fault ?? null).toBeNull();
		// once the CLI can open it again, the next send goes on in it
		delete process.env.FAKE_ACP_LOAD_FAIL;
		saveHistory("codex1", "55555555-5555-4555-8555-555555555555", [user("before"), agent("earlier")]);
		expect((await api("POST", `/sessions/${ids.loadFails}/messages`, { text: "say hello" })).json).toEqual({ accepted: "prompt" });
		await idle(ids.loadFails!);
		expect(await texts(ids.loadFails!)).toEqual(["user:before", "assistant:earlier", "user:say hello", "assistant:hello"]);
	}, 20_000);

	for (const duringLoad of [false, true]) test(`a Codex handback ${duringLoad ? "during" : "after"} load revises the original stored spawn without a new card`, async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-codex", model: "codex1" })).json.id;
		const conversation = "fake-1";
		try {
			await api("POST", `/sessions/${id}/messages`, { text: "spawn and wait" }); await idle(id);
			await stopApp();
			const rawInput = { senderThreadId: "root", receiverThreadIds: ["child"], prompt: "inspect" };
			saveHistory("codex1", conversation, [user("spawn and wait"),
				{ sessionUpdate: "tool_call", toolCallId: "spawn", title: "spawnAgent", rawInput, status: "completed" },
				{ sessionUpdate: "tool_call", toolCallId: "wait", title: "wait", rawInput },
				...(duringLoad ? [{ sessionUpdate: "tool_call_update", toolCallId: "wait", status: "completed", rawInput: { ...rawInput, agentsStates: { child: { status: "completed", message: "idle report" } } } }] : [])]);
			if (!duringLoad) process.env.FAKE_ACP_LOAD_HANDBACK = "1";
			await startApp();
			expect((await api("POST", `/sessions/${id}/acp/warm`)).json.warm).toBe(true);
			const results = async () => ((await api("GET", `/sessions/${id}/messages`)).json.messages as any[]).filter(r => r.message.role === "toolResult");
			await until(async () => (await results())[0]?.message.content[0]?.text === "idle report", "idle handback");
			await api("POST", `/sessions/${id}/messages`, { text: "revise wait" }); await idle(id);
			const rows = await results();
			expect(rows).toMatchObject([{ message: { toolCallId: "spawn", content: [{ text: "next report" }] } }, { message: { toolCallId: "wait", isError: false } }]);
			const events = app!.bus.history({ sessionId: id, after: 0, limit: 100 });
			expect(events.filter(e => e.type === "tool_execution_start")).toHaveLength(2);
			expect(events.find(e => e.type === "message_end" && (e.data as { seq: number }).seq === rows[0].seq)?.data).toMatchObject({ message: { content: [{ text: "next report" }] } });
		} finally {
			delete process.env.FAKE_ACP_LOAD_HANDBACK;
			rmSync(join(dir, "acp-profiles", "codex1", ".fake-history", `${conversation}.json`), { force: true });
			if (app) await api("DELETE", `/sessions/${id}`);
		}
	}, 20_000);

	test("a pre-compaction report survives a restart and status-only update until a new report arrives", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-codex", model: "codex1" })).json.id;
		const rows = async () => ((await api("GET", `/sessions/${id}/messages`)).json.messages as any[]).filter(r => r.message.role === "toolResult");
		try {
			await api("POST", `/sessions/${id}/messages`, { text: "late Codex wait" }); await idle(id);
			await until(async () => (await rows())[0]?.message.content[0]?.text === "late report", "saved handback");
			const seq = (await rows())[0].seq;
			await stopApp();
			const db = new Database(cfg.dbPath); compact(db, id); db.close();
			const rawInput = { senderThreadId: "root", receiverThreadIds: ["child"], prompt: "inspect" };
			saveHistory("codex1", "fake-1", [user("late Codex wait"),
				{ sessionUpdate: "tool_call", toolCallId: "spawn", title: "spawnAgent", rawInput, status: "completed" },
				{ sessionUpdate: "tool_call", toolCallId: "wait", title: "wait", rawInput, status: "completed" }]);
			await startApp();
			await api("POST", `/sessions/${id}/messages`, { text: "spawn status only" }); await idle(id);
			expect((await rows())[0]).toMatchObject({ seq, message: { content: [{ text: "late report" }] } });
			const mention = spyOn(app!.sessions.uploads, "mention");
			await api("POST", `/sessions/${id}/messages`, { text: "correct wait" }); await idle(id);
			// a clean-up that has already read this row still hears what it says now
			expect(mention).toHaveBeenCalledWith(id, [{ type: "text", text: "corrected child" }]);
			expect(await rows()).toMatchObject([
				{ seq, message: { toolCallId: "spawn", content: [{ text: "corrected child" }] } },
				{ message: { toolCallId: "wait", content: [{ text: "wait corrected" }], isError: true } },
			]);
		} finally {
			rmSync(join(dir, "acp-profiles", "codex1", ".fake-history/fake-1.json"), { force: true });
			if (app) await api("DELETE", `/sessions/${id}`);
		}
	}, 20_000);

	test("the migration runs once: rows written after it are not picked up", async () => {
		const db = new Database(cfg.dbPath);
		db.query("UPDATE acp_tty_sessions SET conversation = '77777777-7777-4777-8777-777777777777' WHERE session_id = ?").run(ids.claudeUnsaved!);
		db.query("INSERT INTO settings (key, data) VALUES (?, '1') ON CONFLICT(key) DO NOTHING").run(`acp_tty_started:${ids.claudeUnsaved}:claude1`);
		db.close();
		await stopApp();
		await startApp();
		expect(chatId(ids.claudeUnsaved!)?.acp_session_id).toBe("fake-1");
		expect(readFileSync(cfg.dbPath).length).toBeGreaterThan(0);
	});
});
