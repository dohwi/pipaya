import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import { EXTENSION_CALLER_HEADER } from "../src/auth-policy.ts";
import { QuestionManager, type QuestionRequest } from "../src/questions.ts";
import type { SessionStore } from "../src/store.ts";
import { buildTools } from "../src/tools.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream } from "./support/openai-upstream.ts";

const root = mkdtempSync(join(tmpdir(), "pipaya-admin-"));
const ws = join(root, "ws"), old = join(ws, "harness-watch"), cwd = join(ws, "pipaya", "app");
const cfg = { host: "0.0.0.0", port: 0, dataDir: root, dbPath: join(root, "db.sqlite"), token: "fixture", workspaceRoot: ws, restrictWorkspace: true, logLevel: "silent" };
let app: App, upstream: ReturnType<typeof startEchoUpstream>, boss: string;
const start = () => buildApp(cfg, { home: join(root, "home"), extensionDirs: [], builtinSkills: false, strictResponses: true });
const store = () => (app.sessions as unknown as { store: SessionStore }).store;
const api = (method: "GET" | "POST" | "PUT" | "PATCH", url: string, payload?: object, extension = false) => app.server.inject({ method, url, headers: { authorization: "Bearer fixture", ...(extension ? { [EXTENSION_CALLER_HEADER]: "example" } : {}) }, payload });
const idle = async (id: string) => {
	for (let i = 0; i < 300 && app.sessions.isRunning(id); i++) await Bun.sleep(10);
	expect(app.sessions.isRunning(id)).toBe(false);
};
const send = async (id: string, text: string, ext = false) => {
	const r = await api("POST", `/sessions/${id}/messages`, { text }, ext);
	expect(r.statusCode).toBe(202);
};
const change = async (tool: string, args: object, id = boss): Promise<QuestionRequest> => {
	await send(id, `!${tool} ${JSON.stringify(args)}`);
	for (let i = 0; i < 300 && app.sessions.isRunning(id); i++) {
		const q = (await api("GET", `/questions?sessionId=${id}`)).json().questions[0];
		if (q) return q;
		await Bun.sleep(10);
	}
	throw new Error(`no confirmation: ${result(id)}`);
};
const answer = async (q: QuestionRequest, value: string | null = "변경 승인") => {
	expect((await api("POST", `/sessions/${q.sessionId}/questions/${q.toolCallId}`, { answer: value })).statusCode).toBe(200);
	await idle(q.sessionId);
};
const result = (id: string) => {
	const m = store().lastMessages(id, 5).reverse().find(m => m.role === "toolResult")?.message;
	return m?.role === "toolResult" && m.content[0]?.type === "text" ? m.content[0].text : "";
};
const call = async (tool: string, args: object, ext = false) => {
	await send(boss, `!${tool} ${JSON.stringify(args)}`, ext);
	await idle(boss);
	return result(boss);
};
const create = async (name: string) => {
	const r = await app.sessions.create({ title: "Harness Watch", cwd: old });
	return app.sessions.update(r.id, { name });
};

beforeAll(async () => {
	for (const dir of [old, join(cwd, ".git"), join(cwd, ".agents/skills/local-demo")]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(old, "AGENTS.md"), "OLD_RULE");
	writeFileSync(join(cwd, "AGENTS.md"), "NEW_RULE");
	writeFileSync(join(cwd, ".agents/skills/local-demo/SKILL.md"), "---\nname: local-demo\ndescription: new-project-only\n---\nbody");
	writeFileSync(join(cwd, "marker"), "NEW_FILE");
	upstream = startEchoUpstream();
	app = await start();
	expect((await api("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl))).statusCode).toBe(200);
	expect((await api("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id })).statusCode).toBe(200);
	boss = (await create("manager")).id;
});
afterAll(async () => { await app?.close(); upstream?.stop(); rmSync(root, { recursive: true, force: true }); });
describe("owner-confirmed agent speed", () => {
	test("only an explicit approved local child speed is persisted; refusal or a stale target leaves it alone", async () => {
		const model = { ...ECHO_MODEL, serviceTiers: ["priority"] };
		expect((await api("PUT", "/configuration/providers/echo", { ...echoProviderBody(upstream.baseUrl), models: [model] })).statusCode).toBe(200);
		expect(await call("peer", { action: "list_models" })).toContain("serviceTier: auto/default/priority");
		const input = { action: "create", message: "child task", serviceTier: "priority", notify: false };
		const children = () => store().list({ limit: 100 }).filter(r => r.parentId === boss);
		expect(await call("peer", { ...input, serviceTier: "ultrafast" })).toContain("not available");
		expect(await call("peer", input, true)).toContain("interactive run");
		await answer(await change("peer", input), "거절");
		expect(children()).toHaveLength(0);
		app.sessions.update(boss, { toolOverrides: { ask_user: false } });
		const approval = await change("peer", input);
		expect(approval.question).toContain("priority");
		expect(approval.question).toContain(ECHO_MODEL.id);
		expect(approval.permission).toBe(true);
		expect(children()).toHaveLength(0);
		await answer(approval);
		app.sessions.update(boss, { toolOverrides: {} });
		expect(result(boss)).not.toContain("changed during confirmation");
		expect(children()).toHaveLength(1);
		const { id, name } = children()[0]!;
		await idle(id);
		expect(app.sessions.get(id).serviceTier).toBe("priority");
		const update = { action: "set", name, serviceTier: "auto" };
		expect(await call("peer", { ...update, name: "manager" })).toContain("idle child");
		expect(await call("peer", { ...update, purpose: "other" })).toContain("separately");
		const stale = await change("peer", update);
		app.sessions.update(id, { purpose: "changed" });
		await answer(stale);
		expect(app.sessions.get(id).serviceTier).toBe("priority");
		await answer(await change("peer", update));
		expect(app.sessions.get(id).serviceTier).toBeNull();
		expect(JSON.parse(await call("peer", { action: "get", name })).serviceTier).toBe("auto");
		await api("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl));
	});

	test("an approved delegate tier reaches only the subagent request, never the parent", async () => {
		const policy = (await api("GET", "/configuration")).json().tools.delegate;
		const provider = echoProviderBody(upstream.baseUrl);
		try {
			await api("PUT", "/configuration/providers/echo", { ...provider, models: [{ ...ECHO_MODEL, serviceTiers: ["priority"] }] });
			await api("PUT", "/configuration/delegate", { ...policy, roles: "any" });
			const input = { role: "lookup", task: "check this", serviceTier: "priority" };
			const start = upstream.requests.length;
			const paid = () => upstream.requests.slice(start).filter(r => r.body.service_tier === "priority");
			await answer(await change("delegate", input), "거절");
			expect(paid()).toHaveLength(0);
			await answer(await change("delegate", input));
			expect(paid()).toHaveLength(1);
			expect(app.sessions.get(boss).serviceTier).toBeNull();
			app.sessions.update(boss, { serviceTier: "priority" });
			const offset = upstream.requests.length;
			await answer(await change("delegate", { ...input, serviceTier: "auto" }));
			expect(upstream.requests.slice(offset).map(r => r.body.service_tier)).toEqual(["priority", undefined, "priority"]);
		} finally {
			app.sessions.update(boss, { serviceTier: null });
			await api("PUT", "/configuration/delegate", policy);
			await api("PUT", "/configuration/providers/echo", provider);
		}
	});
});


describe("local session settings", () => {
	test("a direct run can inspect and pin its own title and handle, but not move home", async () => {
		const { id } = await create("my-chat");
		const peer = async (args: object, ext = false) => {
			await send(id, `!peer ${JSON.stringify({ name: ".", ...args })}`, ext);
			await idle(id);
			return result(id);
		};
		expect(JSON.parse(await peer({ action: "get" }))).toMatchObject({ id, busy: true });
		expect(await peer({ action: "set", title: "blocked", cwd })).toContain("home");
		expect(await peer({ action: "set", title: "blocked" }, true)).toContain("interactive run");
		expect(await peer({ action: "rename", newName: "blocked" }, true)).toContain("interactive run");
		expect(await peer({ action: "rename", newName: "manager" })).toContain("already taken");
		expect(app.sessions.get(id)).toMatchObject({ name: "my-chat", cwd: old, title: "Harness Watch" });
		expect(JSON.parse(await peer({ action: "set", title: "My project" }))).toMatchObject({ id, title: "My project", busy: true });
		expect(await peer({ action: "rename", name: "@my-chat", newName: "my-project" })).toContain("@my-project");
		expect(JSON.parse(await peer({ action: "get", name: "my-project" }))).toMatchObject({ id, title: "My project" });
		expect(app.sessions.get(id)).toMatchObject({ titlePinned: true, namePinned: true });
	});

	test("automated working-folder patches do not claim a user moved the session", async () => {
		const { id } = await create("auto-workdir");
		const reply = await app.server.inject({ method: "PATCH", url: `/sessions/${id}`, payload: { workDir: cwd },
			headers: { authorization: "Bearer fixture", "x-pipaya-automated": "1" } });
		expect(reply.statusCode).toBe(200);
		expect(store().workdirChanges(id)).toMatchObject([{ actor: "system", from: old, to: cwd }]);
		app.sessions.delete(id);
	});

	test("browsing a new home is an atomic owner move, not two working folder switches", async () => {
		const { id } = await create("browse-home");
		const url = `/sessions/${id}/home`, payload = { cwd: old, activeDir: null, destination: cwd };
		expect((await api("GET", `/sessions/${id}/workdirs`)).json().canMoveHome).toBe(true);
		expect((await api("POST", url, payload, true)).statusCode).toBe(403);
		expect((await api("POST", url, { ...payload, destination: root })).statusCode).toBe(400);
		expect((await api("POST", url, { ...payload, activeDir: ws })).statusCode).toBe(409);
		expect(store().workdirChanges(id)).toEqual([]);
		const events: unknown[] = [];
		const off = app.bus.subscribe(e => { if (e.sessionId === id && e.type === "workdir_changed") events.push(e.data); });
		try {
			const db = store().database;
			db.exec("CREATE TEMP TRIGGER fail_marker BEFORE INSERT ON session_workdir_changes BEGIN SELECT RAISE(ABORT, 'fixture'); END;");
			try { expect((await api("POST", url, payload)).statusCode).toBe(500); } finally { db.exec("DROP TRIGGER fail_marker"); }
			expect(app.sessions.get(id).cwd).toBe(old);
			expect(events).toEqual([]);
			expect(store().workdirChanges(id)).toEqual([]);
			expect((await api("POST", url, payload)).json()).toMatchObject({ id, cwd, activeDir: null });
			expect((await api("POST", url, payload)).statusCode).toBe(409);
			expect(events).toMatchObject([{ actor: "user", home: true, from: old, to: cwd, back: false }]);
			expect((await api("GET", `/sessions/${id}`)).json().workdirChanges).toEqual(events);
		} finally { off(); app.sessions.delete(id); }
	});

	test("only an owner can adopt the displayed working folder, without changing session identity", async () => {
		const { id } = await create("adopt-workdir");
		const url = `/sessions/${id}/home`, payload = { cwd: old, activeDir: cwd };
		expect((await api("POST", url, payload)).statusCode).toBe(409);
		await send(id, "keep this history"); await idle(id);
		const messages = store().messages(id);
		app.sessions.moveWorkdir(id, cwd, "user");
		const before = app.sessions.get(id);
		expect((await api("POST", url, { ...payload, activeDir: ws })).statusCode).toBe(409);
		expect((await api("POST", url, { ...payload, cwd: ws })).statusCode).toBe(409);
		expect((await api("POST", url, payload, true)).statusCode).toBe(403);
		const code = (await api("POST", "/pairing", {})).json().code;
		const paired = await app.server.inject({ method: "POST", url: "/pairing/redeem", payload: { code, name: "phone" } });
		for (const headers of [{ authorization: `Bearer ${paired.json().token}` }, { authorization: "Bearer fixture", "x-pipaya-automated": "1" }]) {
			expect((await app.server.inject({ method: "POST", url, payload, headers })).statusCode).toBe(403);
		}
		expect(app.sessions.get(id)).toEqual(before);
		const reply = await api("POST", url, payload);
		expect(reply.statusCode).toBe(200);
		expect(reply.json()).toMatchObject({ id, cwd, activeDir: null });
		expect(store().messages(id)).toEqual(messages);
		expect(app.sessions.context(id).effectiveSystemPrompt).toContain("NEW_RULE");
		expect((await api("POST", url, payload)).statusCode).toBe(409);
		app.sessions.delete(id);
	});

	test("a running session cannot adopt a folder", async () => {
		const { id, name } = await create("adopt-busy");
		const question = await change("peer", { action: "set", name: "manager", cwd }, id);
		app.sessions.moveWorkdir(id, cwd, "agent");
		try {
			expect((await api("POST", `/sessions/${id}/home`, { cwd: old, activeDir: cwd })).statusCode).toBe(409);
			expect(app.sessions.get(id)).toMatchObject({ name, cwd: old, activeDir: cwd });
		} finally {
			await answer(question, null);
		}
	});

	test("adopting a missing folder or a symlink cannot silently change the approved path", async () => {
		const { id } = await create("adopt-invalid");
		const alias = join(ws, "adopt-alias"), gone = join(ws, "adopt-gone");
		symlinkSync(cwd, alias, "junction");
		mkdirSync(gone);
		for (const activeDir of [alias, gone]) {
			app.sessions.moveWorkdir(id, activeDir, "user");
			if (activeDir === gone) renameSync(gone, `${gone}-moved`);
			const reply = await api("POST", `/sessions/${id}/home`, { cwd: old, activeDir });
			expect(reply.statusCode).toBe(activeDir === gone ? 400 : 409);
			expect(app.sessions.get(id).cwd).toBe(old);
		}
	});

	test("permanent home and title update together, retain identity, reload tools and persist across restart", async () => {
		const { id, name } = await create("pipaya점검");
		app.sessions.update(id, { toolOverrides: { delegate: false }, purpose: "watch", tokenBudget: 100000 });
		await send(id, "prior history"); await idle(id);
		const before = app.sessions.get(id), messages = store().messages(id);
		store().setDescribeState(id, { titleAuto: true, purposeAuto: false, lastUserCount: 1 });
		expect(app.sessions.context(id).effectiveSystemPrompt).toContain("OLD_RULE");
		expect(() => app.sessions.moveWorkdir(id, root, "user")).toThrow(/outside the workspace/);
		const schedule = await api("POST", "/schedules", { sessionId: id, kind: "interval", everyMs: 86400000, prompt: "check" });
		expect(schedule.statusCode).toBe(201);
		const sidebar = { pinnedTabs: [id], pinnedDirs: [old], tabOrder: [id, boss] };
		await api("PUT", "/client-settings/sidebar", { value: sidebar });
		expect(JSON.parse(await call("peer", { action: "get", name }))).toMatchObject({ id, title: "Harness Watch", cwd: old, busy: false });
		const events: unknown[] = [];
		const off = app.bus.subscribe(e => { if (e.type === "session_updated" && e.sessionId === id) events.push(e.data); });
		const q = await change("peer", { action: "set", name, title: name, cwd });
		expect(q.independentApproval).toBe(true);
		expect(q.question).toContain(cwd);
		expect(q.question).toContain(old);
		expect(() => app.sessions.peers.answer(id, "manager", { answer: "변경 승인" })).toThrow();
		expect((await api("POST", `/sessions/${boss}/questions/${q.toolCallId}`, { answer: "변경 승인" }, true)).statusCode).toBe(403);
		// Internal extension requests also carry the owner's credentials, but are not a human approval.
		const automated = await app.server.inject({
			method: "POST", url: `/sessions/${boss}/questions/${q.toolCallId}`,
			headers: { authorization: "Bearer fixture", "x-pipaya-automated": "1" }, payload: { answer: "변경 승인" },
		});
		expect(automated.statusCode).toBe(400);
		expect(app.sessions.get(id)).toEqual(before);
		await answer(q); off();
		expect(store().workdirChanges(id)).toMatchObject([{ actor: "peer", peerId: boss, peerName: "manager", home: true, from: old, to: cwd }]);
		expect(JSON.parse(result(boss))).toMatchObject({ id, name, title: name, cwd, workDir: cwd, activeDir: null, titlePinned: true });
		expect(events).toEqual([{ ...before, title: name, titlePinned: true, cwd, updatedAt: expect.any(Number) }]);
		expect(store().messages(id)).toEqual(messages);
		expect(store().describeState(id).titleAuto).toBe(false);
		expect((await api("GET", `/schedules?sessionId=${id}`)).json().schedules).toEqual([schedule.json()]);
		expect((await api("GET", "/client-settings/sidebar")).json().value).toEqual(sidebar);
		expect((await api("GET", "/workspace")).json().workdirs).toContainEqual(expect.objectContaining({ cwd, active: 1 }));
		const ctx = app.sessions.context(id);
		expect(ctx.effectiveSystemPrompt).toContain("NEW_RULE");
		expect(ctx.effectiveSystemPrompt).not.toContain("OLD_RULE");
		expect(ctx.skills.map(s => s.name)).toContain("local-demo");
		await send(id, "check new location"); await idle(id);
		expect(JSON.stringify(upstream.requests.at(-1)?.body.messages[0])).toContain("NEW_RULE");
		await send(id, '!read {"path":"marker"}'); await idle(id);
		expect(result(id)).toContain("NEW_FILE");
		expect(existsSync(join(old, "marker"))).toBe(false);
		await app.close(); app = await start();
		expect(app.sessions.get(id)).toMatchObject({ id, name, title: name, titlePinned: true, cwd, toolOverrides: { delegate: false } });
		expect(JSON.parse(await call("peer", { action: "get", name }))).toMatchObject({ id, cwd, title: name });
	}, 15000);

	test("reject invalid, mixed, outside, busy, automated, cancelled and stale operations without partial changes", async () => {
		const target = await create("other"), { name, id } = target;
		const base = { action: "set", name, title: "wanted", cwd };
		for (const patch of [{ title: " " }, { title: "x\ny" }, { cwd: "relative" }, { cwd: root }, { cwd: join(ws, "missing") }, { cwd: join(cwd, "marker") }, { model: "oops" }, { name: "manager" }, { name: "remote/other" }]) {
			await call("peer", { ...base, ...patch });
			expect(app.sessions.get(id)).toEqual(target);
		}
		expect(existsSync(join(ws, "missing"))).toBe(false);
		expect(await call("peer", base, true)).toContain("interactive run");
		await answer(await change("peer", base), null);
		await answer(await change("peer", base), "거절");
		expect(app.sessions.get(id)).toEqual(target);
		const stale = await change("peer", base);
		app.sessions.update(id, { title: "user edit" });
		await answer(stale);
		expect(app.sessions.get(id)).toMatchObject({ cwd: old, title: "user edit" });
		const nowBusy = await change("peer", base);
		await send(id, '!ask_user {"question":"Wait?"}');
		try {
			await answer(nowBusy);
			expect(await call("peer", base)).toContain("busy");
			expect(app.sessions.get(id)).toMatchObject({ cwd: old, title: "user edit" });
		} finally { await app.sessions.abortAndWait(id); }
		app.sessions.update(id, { closed: true });
		expect(await call("peer", base)).toContain("not found");
	}, 15000);

	test.skipIf(process.platform === "win32")("revalidate real path and directory identity after approval", async () => {
		const { name, id } = await create("redirect");
		const link = join(ws, "redirect"), inside = join(ws, "inside");
		mkdirSync(inside); symlinkSync(inside, link);
		const edit = { action: "set", name, cwd: link, title: "no" };
		const q = await change("peer", edit);
		expect(q.question).toContain(inside);
		renameSync(inside, `${inside}-old`); mkdirSync(inside);
		await answer(q);
		expect(result(boss)).toContain("changed");
		renameSync(link, `${link}-old`); symlinkSync(root, link);
		expect(await call("peer", edit)).toContain("workspace");
		expect(app.sessions.get(id)).toMatchObject({ title: "Harness Watch", cwd: old });
	});

	test("rollback on persistence failure, clear active worktree, pin even the placeholder", async () => {
		const { name, id } = await create("rollback");
		store().setActiveDir(id, cwd);
		const args = { action: "set", name, cwd, title: "New session" };
		const db = store().database;
		db.exec("CREATE TEMP TRIGGER fail_title BEFORE UPDATE OF title_pinned ON sessions BEGIN SELECT RAISE(ABORT, 'fixture'); END;");
		try { await answer(await change("peer", args)); } finally { db.exec("DROP TRIGGER fail_title"); }
		expect(app.sessions.get(id)).toMatchObject({ cwd: old, activeDir: cwd, title: "Harness Watch" });
		await answer(await change("peer", args));
		expect(app.sessions.get(id)).toMatchObject({ cwd, activeDir: null, titlePinned: true });
		await send(id, "not the title"); await idle(id);
		expect(app.sessions.get(id).title).toBe("New session");
	});

	test("tab pins use session ids, preserve unrelated settings, reject group panes and respect disabled tools", async () => {
		const { name, id } = await create("pin");
		const tab = { session: `@${name}`, action: "pin_tab" };
		const state = async () => JSON.parse(await call("sidebar", { ...tab, action: "show_tab" }));
		expect(await state()).toEqual({ id, name, pinned: false });
		const other = { pinnedDirs: [old], tabOrder: [id, boss], pinnedTabs: [boss], dirNames: { [old]: "label" } };
		await api("PUT", "/client-settings/sidebar", { value: other });
		const events: unknown[] = [];
		const off = app.bus.subscribe(e => { if (e.type === "client_settings_updated") events.push(e.data); });
		await call("sidebar", tab);
		expect(await state()).toEqual({ id, name, pinned: true });
		expect((await api("GET", "/client-settings/sidebar")).json().value).toEqual({ ...other, pinnedTabs: [boss, id] });
		await call("sidebar", tab);
		expect(events).toHaveLength(1);
		await call("sidebar", { ...tab, action: "unpin_tab" }); off();
		expect(events).toHaveLength(2);
		expect((await api("GET", "/client-settings/sidebar")).json().value).toEqual(other);
		expect(await call("sidebar", tab, true)).toContain("interactive run");
		app.sessions.update(boss, { toolOverrides: { peer: false } });
		expect(await call("sidebar", tab)).toContain("disabled");
		app.sessions.update(boss, { toolOverrides: {} });
		expect((await state()).pinned).toBe(false);
		app.sessions.setGroupSource(() => [{ name: "split", sessionIds: [id, boss] }]);
		try { expect(await call("sidebar", tab)).toContain("split pane"); } finally { app.sessions.setGroupSource(() => []); }
	});

	test("title and tab changes need no question; denying independent home approval prevents combined edits", async () => {
		const { name, id } = await create("manual");
		app.sessions.update(boss, { toolOverrides: { ask_user: false } });
		try {
			const edit = { action: "set", name, title: "explicit" };
			const q = await change("peer", { ...edit, cwd });
			expect(q.independentApproval).toBe(true);
			await answer(q, "거절");
			expect(app.sessions.get(id)).toMatchObject({ cwd: old, title: "Harness Watch" });
			expect(await call("peer", edit, true)).toContain("interactive run");
			expect(JSON.parse(await call("peer", edit))).toMatchObject({ name, title: "explicit", titlePinned: true });
			expect(JSON.parse(await call("sidebar", { action: "pin_tab", session: name }))).toMatchObject({ id, pinned: true });
		} finally { app.sessions.update(boss, { toolOverrides: {} }); }
	});

	test("owner opt-in approves direct home changes only; legacy and automated writes cannot opt in", async () => {
		const { name, id } = await create("auto-home");
		const route = "/configuration/tools";
		const off = { disabled: ["ask_user"], approvalMode: "off" };
		try {
			expect((await api("PUT", route, { disabled: ["ask_user"] })).json().approvalMode).toBe("smart");
			expect((await api("PUT", route, { ...off, disabled: [] })).statusCode).toBe(400);
			expect((await api("PUT", route, off, true)).statusCode).toBe(403);
			expect((await app.server.inject({ method: "PUT", url: route, headers: { authorization: "Bearer fixture", "x-pipaya-automated": "1" }, payload: off })).statusCode).toBe(403);
			expect((await api("PUT", route, off)).json().approvalMode).toBe("off");
			expect((await api("PUT", route, { disabled: ["ask_user", "delegate"] })).json().approvalMode).toBe("off");
			const edit = { action: "set", name, cwd };
			await answer(await change("peer", edit), "거절");
			expect(app.sessions.get(id).cwd).toBe(old);
			expect((await api("POST", `/sessions/${boss}/messages`, { text: `!peer ${JSON.stringify(edit)}`, interactive: true })).statusCode).toBe(202);
			await idle(boss);
			expect(app.sessions.get(id).cwd).toBe(cwd);
			expect((await api("GET", `/questions?sessionId=${boss}`)).json().questions).toEqual([]);
			expect((await api("PUT", route, { disabled: [] })).json().approvalMode).toBe("smart");
		} finally { await api("PUT", route, { disabled: [], approvalMode: "smart" }); }
	});

	test("a tool list overwritten by import cannot reactivate Off through a session override or legacy save", async () => {
		const route = "/configuration/tools";
		const { name, id } = await create("imported-tools");
		try {
			expect((await api("PUT", route, { disabled: ["ask_user"], approvalMode: "off" })).statusCode).toBe(200);
			// Overwrite import replaces disabled_tools, but skips the server-local approval_mode.
			store().database.exec("UPDATE settings SET data = '[]' WHERE key = 'disabled_tools'");
			app.sessions.update(boss, { toolOverrides: { ask_user: false } });
			expect((await api("GET", "/configuration")).json().tools.approvalMode).toBe("smart");
			const text = `!peer ${JSON.stringify({ action: "set", name, cwd })}`;
			expect((await api("POST", `/sessions/${boss}/messages`, { text, interactive: true })).statusCode).toBe(202);
			for (let i = 0; i < 300 && app.sessions.isRunning(boss); i++) {
				const q = (await api("GET", `/questions?sessionId=${boss}`)).json().questions[0];
				if (q) { await answer(q, "거절"); break; }
				await Bun.sleep(10);
			}
			expect(app.sessions.isRunning(boss)).toBe(false);
			expect(result(boss)).toContain("approval declined");
			expect(app.sessions.get(id).cwd).toBe(old);
			expect((await api("PUT", route, { disabled: ["ask_user"] })).json().approvalMode).toBe("smart");
		} finally {
			app.sessions.update(boss, { toolOverrides: {} });
			await api("PUT", route, { disabled: [], approvalMode: "smart" });
		}
	});

	test("always asks before a tool runs; refusal does not edit the title", async () => {
		const { name, id } = await create("every-call");
		try {
			expect((await api("PUT", "/configuration/tools", { disabled: [], approvalMode: "always" })).json().approvalMode).toBe("always");
			const edit = { action: "set", name, title: "new" };
			const q = await change("peer", edit);
			expect(q.question).toContain("peer");
			expect(q.question).toContain('action: "set"');
			await answer(q, "거절");
			expect(app.sessions.get(id).title).toBe("Harness Watch");
			await answer(await change("peer", edit), "실행 승인");
			expect(app.sessions.get(id).title).toBe("new");
		} finally { await api("PUT", "/configuration/tools", { disabled: [], approvalMode: "smart" }); }
	});

	test("home moves use owner approval even with questions disabled server-wide", async () => {
		const { name, id } = await create("server-off");
		expect((await api("PUT", "/configuration/tools", { disabled: ["ask_user"] })).statusCode).toBe(200);
		try {
			const q = await change("peer", { action: "set", name, cwd });
			expect(q.independentApproval).toBe(true);
			expect(app.sessions.get(id).cwd).toBe(old);
			await answer(q);
			expect(app.sessions.get(id).cwd).toBe(cwd);
		} finally { await api("PUT", "/configuration/tools", { disabled: [] }); }
	});

	test("owner approval works independently of the caller tool list", async () => {
		const { name, id } = await create("restricted");
		const caller = await app.sessions.create({ cwd: old, tools: ["read"] });
		const q = await change("peer", { action: "set", name, cwd }, caller.id);
		expect(q.independentApproval).toBe(true);
		await answer(q, null);
		expect(app.sessions.get(id).cwd).toBe(old);
	});

	test("automation and paired devices cannot approve in place of the server owner", async () => {
		const questions = new QuestionManager(app.bus);
		const pending = questions.ask({ sessionId: boss, toolCallId: "protected", sessionChange: true, question: "Move?", options: ["No", "Yes"], allowFreeText: false });
		for (const role of ["automation", "client"] as const) expect(questions.answer(boss, "protected", { answer: "Yes" }, role)).toBe("invalid");
		expect(questions.answer(boss, "protected", { answer: "Yes" }, "owner")).toBe("ok");
		expect(await pending).toEqual({ status: "answered", answer: "Yes" });
	});

	test("explicit remote destination never invokes a local edit or outbound call", async () => {
		const [tool] = buildTools(["peer"], ws);
		for (const action of ["get", "set"]) await expect(tool!.execute("t", { action, server: "other", name: "target", cwd })).rejects.toThrow(/remote/);
	});

	test("server_settings selects an existing system model with questions disabled", async () => {
		const show = async () => JSON.parse(await call("server_settings", { action: "show", section: "system" }));
		const set = (model: unknown) => call("server_settings", { action: "set", section: "system", values: { model } });
		const before = await show();
		app.sessions.update(boss, { toolOverrides: { ask_user: false } });
		try {
			const model = { provider: "echo", model: ECHO_MODEL.id };
			await set(model);
			expect(await show()).toMatchObject({ model, tasks: before.tasks, refreshEvery: before.refreshEvery });
		} finally {
			await set(before.model);
			app.sessions.update(boss, { toolOverrides: {} });
		}
	});

	test("models can be added, renamed and deleted by an agent with questions off; the owner still authorizes each mutation", async () => {
		const provider = "curated", path = `/configuration/providers/${provider}`;
		const spec = { id: "vendor/first", contextWindow: 16384, maxTokens: 4096, reasoning: true, vision: false };
		const row = { ...spec, fromUpstream: true, name: "First", maxConcurrent: 4 };
		const providerBody = { name: "Curated", baseUrl: upstream.baseUrl, api: "openai-completions", authRequired: false };
		expect((await api("PUT", path, { ...providerBody, models: [row] })).statusCode).toBe(200);
		const args = (values: object) => ({ action: "set", section: "models", values: { provider, ...values } });
		const rows = async () => (await api("GET", "/configuration")).json().providers.find((p: { id: string }) => p.id === provider).models;
		app.sessions.update(boss, { toolOverrides: { ask_user: false } });
		try {
			const next = "vendor/revised";
			const rename = args({ model: row.id, patch: { id: next, maxConcurrent: null, defaultThinkingLevel: "high" } });
			const pending = await change("server_settings", rename);
			expect(pending.permission).toBe(true);
			expect(pending.independentApproval).toBe(true);
			expect(pending.question).toContain(next);
			expect(pending.question).toContain(row.id);
			await answer(pending);
			const renamed = (await rows())[0];
			expect(renamed).toMatchObject({ ...spec, id: next, name: row.name, defaultThinkingLevel: "high" });
			expect(renamed.fromUpstream).toBeUndefined();
			expect(renamed.maxConcurrent).toBeUndefined();
			await answer(await change("server_settings", args({ add: spec })));
			expect(await rows()).toHaveLength(2);
			expect(await call("server_settings", args({ model: next, patch: { id: row.id } }))).toContain("unique");
			expect(await call("server_settings", args({ model: next, patch: { id: " " } }))).toContain("invalid model id");
			const beforeRemoval = (await api("GET", "/configuration")).json().providers.find((p: { id: string }) => p.id === provider);
			const remove = args({ model: next, delete: true });
			expect(await call("server_settings", remove, true)).toContain("interactive run");
			const denied = await change("server_settings", remove);
			expect(denied.question).toContain("삭제");
			await answer(denied, "거절");
			expect(await rows()).toHaveLength(2);
			const stale = await change("server_settings", remove);
			expect((await api("PUT", "/configuration/defaults", { provider, model: next })).statusCode).toBe(200);
			await answer(stale);
			expect(result(boss)).toContain("default model");
			expect(await rows()).toHaveLength(2);
			await api("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id });
			const settings = app.sessions.serverSettings!;
			const assigned = await change("server_settings", remove);
			await settings("roles", { role: "light", model: { provider, model: next } });
			try {
				await answer(assigned);
				expect(result(boss)).toContain("in use by role");
				expect(await rows()).toHaveLength(2);
			} finally { await settings("roles", { role: "light", model: null }); }
			await settings("system", { model: { provider, model: next } });
			try {
				await answer(await change("server_settings", remove));
				expect(result(boss)).toContain("in use by system");
				expect(await rows()).toHaveLength(2);
			} finally { await settings("system", { model: null }); }
			await answer(await change("server_settings", remove));
			expect(await rows()).toMatchObject([spec]);
			const oldForm = await api("PUT", path, { ...providerBody, modelRevision: beforeRemoval.modelRevision, models: [row, { ...spec, id: next }] });
			expect(oldForm.statusCode).toBe(409);
			expect(oldForm.json().error.reason).toBe("models_changed");
			expect(await rows()).toMatchObject([spec]);
			expect(await call("peer", { action: "list_models" })).not.toContain(next);
			await answer(await change("server_settings", args({ model: spec.id, delete: true })));
			expect(await rows()).toEqual([]);
		} finally {
			app.sessions.update(boss, { toolOverrides: {} });
			await api("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id });
		}
	});

	test("agent rename and deletion recheck endpoint defaults, allowlists and compaction overrides at commit", async () => {
		const provider = "endpoint-refs", path = `/configuration/providers/${provider}`;
		const model = { provider, model: "helper" };
		const body = { name: "Test", baseUrl: upstream.baseUrl, api: "openai-completions", authRequired: false };
		const spec = { id: model.model, contextWindow: 8192, maxTokens: 1024, reasoning: false, vision: false, fromUpstream: true };
		expect((await api("PUT", path, { ...body, models: [spec] })).statusCode).toBe(200);
		const edit = (op: object) => change("server_settings", { action: "set", section: "models", values: { ...model, ...op } });
		const rename = { patch: { id: "renamed" } }, remove = { delete: true };
		const run = app.sessions.serverSettings!;
		const opened = (await api("GET", "/configuration")).json().providers.find((p: { id: string }) => p.id === provider);
		const saveRemoval = () => api("PUT", path, { ...body, models: [], modelRevision: opened.modelRevision });
		const pending = await edit(remove);
		await run("endpoint", model);
		try {
			const blocked = await saveRemoval();
			expect(blocked.statusCode).toBe(409);
			expect(blocked.json().error).toMatchObject({ reason: "model_in_use", slot: "endpoint" });
			await answer(pending);
			expect(result(boss)).toContain("endpoint default");
			await answer(await edit(rename));
			expect(result(boss)).toContain("endpoint default");
			expect(await run("endpoint")).toMatchObject({ endpoints: [model] });
			// The picker hides an inactive default; it still owns the ID until explicitly reset.
			expect((await api("PUT", path, { ...body, models: [{ ...spec, disabled: true }] })).statusCode).toBe(200);
			expect(await run("endpoint")).toMatchObject({ endpoints: [] });
			for (const op of [rename, remove]) {
				await answer(await edit(op));
				expect(result(boss)).toContain("endpoint default");
			}
			expect((await api("PUT", path, { ...body, models: [spec] })).statusCode).toBe(200);
			expect(await run("endpoint")).toMatchObject({ endpoints: [model] });
		} finally { await run("endpoint", { provider, model: null }); }
		const policy = (await api("GET", "/configuration")).json().tools.delegate;
		try {
			expect((await api("PUT", "/configuration/delegate", { ...policy, policy: "allowlist", models: [`${provider}/${model.model}`] })).statusCode).toBe(200);
			await answer(await edit(remove));
			expect(result(boss)).toContain("delegate allowlist");
		} finally { await api("PUT", "/configuration/delegate", policy); }
		const dependent = { ...spec, id: "chat", compaction: { model } };
		expect((await api("PUT", path, { ...body, models: [spec, dependent] })).statusCode).toBe(200);
		await answer(await edit(rename));
		expect(result(boss)).toContain("model-specific compaction");
		expect((await api("GET", "/configuration")).json().providers.find((p: { id: string }) => p.id === provider).models).toMatchObject([spec, dependent]);
	});

	test("server_settings models requires owner approval, preserves other models, rejects invalid patches atomically and refreshes cached peer models", async () => {
		let upstreamIds = ["m-primary", "m-other"];
		let refreshHits = 0;
		const mock = Bun.serve({
			hostname: "0.0.0.0",
			port: 0,
			fetch(req) {
				if (new URL(req.url).pathname.endsWith("/models")) {
					refreshHits += 1;
					return Response.json({ data: upstreamIds.map(id => ({ id })) });
				}
				return new Response("not found", { status: 404 });
			},
		});
		try {
			const provider = "mock-models";
			const mockBaseUrl = `http://127.0.0.1:${mock.port}/v1`;
			const primaryInit = { id: "m-primary", name: "Primary", contextWindow: 16384, maxTokens: 2048, reasoning: false, vision: false, fromUpstream: true, catalogId: "vendor/model-old", maxConcurrent: 3 };
			const otherInit = { id: "m-other", name: "Other", contextWindow: 32768, maxTokens: 4096, reasoning: true, vision: true, fromUpstream: true };
			expect((await api("PUT", `/configuration/providers/${provider}`, {
				name: "Mock Models", baseUrl: mockBaseUrl, api: "openai-completions", authRequired: false, models: [primaryInit, otherInit],
			})).statusCode).toBe(200);

			type ShownModel = { id: string; name?: string; catalogId?: string | null; contextWindow?: number; maxTokens?: number; reasoning?: boolean; vision?: boolean; disabled?: boolean; unavailable?: boolean };
			type ShownProvider = { id: string; models: ShownModel[] };
			const showRaw = () => call("server_settings", { action: "show", section: "models" });
			const showModels = async () => {
				const raw = await showRaw();
				expect(raw).not.toContain(mockBaseUrl);
				expect(raw).not.toContain(upstream.baseUrl);
				expect(raw).not.toContain("http://");
				expect(raw).not.toContain("baseUrl");
				const parsed = JSON.parse(raw) as { providers: ShownProvider[] };
				const entry = parsed.providers.find(p => p.id === provider);
				expect(entry).toBeDefined();
				return entry!.models;
			};

			const initial = await showModels();
			const edit = (patch: object) => ({ action: "set", section: "models", values: { provider, model: primaryInit.id, patch } });
			const mapping = edit({ catalogId: "vendor/model-new" });
			const run = app.sessions.serverSettings!;
			await expect(run("models", mapping.values)).rejects.toThrow("owner approval");
			for (const patch of [{}, { id: 12 }, { fromUpstream: false }, { name: "partial", maxTokens: 0 }, { keys: [] }, { proxy: "" }, { baseUrl: "other" }]) {
				await expect(run("models", edit(patch).values)).rejects.toThrow(/must|property|properties|schema/i);
			}
			expect(await call("server_settings", mapping, true)).toContain("interactive run");
			const denied = await change("server_settings", mapping);
			expect(denied.question).toContain("vendor/model-new");
			expect((await app.server.inject({
				method: "POST", url: `/sessions/${boss}/questions/${denied.toolCallId}`,
				headers: { authorization: "Bearer fixture", "x-pipaya-automated": "1" }, payload: { answer: "변경 승인" },
			})).statusCode).toBe(400);
			await answer(denied, "거절");
			expect(await showModels()).toEqual(initial);

			const interrupted = await change("server_settings", mapping);
			await app.sessions.abortAndWait(boss);
			expect((await api("POST", `/sessions/${boss}/questions/${interrupted.toolCallId}`, { answer: "변경 승인" })).statusCode).not.toBe(200);
			expect(await showModels()).toEqual(initial);

			// Cross-field validation and an unrelated concurrent edit both reject the entire patch.
			await answer(await change("server_settings", edit({ name: "invalid", maxTokens: 20000 })));
			expect(result(boss)).toContain("maxTokens");
			expect(await showModels()).toEqual(initial);
			const stale = await change("server_settings", mapping);
			const other = { ...otherInit, maxTokens: 8192 };
			expect((await api("PUT", `/configuration/providers/${provider}`, {
				name: "Mock Models", baseUrl: mockBaseUrl, api: "openai-completions", authRequired: false, models: [primaryInit, other],
			})).statusCode).toBe(200);
			await answer(stale);
			expect(result(boss)).toContain("connection changed");
			expect((await showModels())[0]).toEqual(initial[0]);

			const events: unknown[] = [];
			const off = app.bus.subscribe(e => { if (e.type === "configuration_updated") events.push(e.data); });
			try { await answer(await change("server_settings", mapping)); } finally { off(); }
			expect(events).toContainEqual({ scope: "provider", id: provider, action: "saved" });
			expect((await showModels())[0]).toEqual({ ...initial[0]!, catalogId: "vendor/model-new" });
			const patch = { catalogId: null, name: "Primary Tuned", contextWindow: 65536, maxTokens: 4096, reasoning: true, vision: true, disabled: true };
			await answer(await change("server_settings", edit(patch)));
			const afterPatch = await showModels();
			expect(afterPatch[0]).toMatchObject({ id: primaryInit.id, ...patch });
			expect(afterPatch[1]).toMatchObject(other);
			const saved = (await api("GET", "/configuration")).json().providers.find((p: ShownProvider) => p.id === provider);
			expect(saved.models[0].maxConcurrent).toBe(3);

			// Warm the peer list_models cache before refresh: m-other is present, disabled m-primary is excluded.
			const beforeRefreshModels = await call("peer", { action: "list_models" });
			expect(beforeRefreshModels).toContain("m-other");
			expect(beforeRefreshModels).not.toContain("m-primary");

			// Upstream drops m-other; extension and denied refresh must not hit upstream or mutate models.
			const hits = refreshHits;
			upstreamIds = ["m-kept"];
			const refreshArgs = { action: "set", section: "models", values: { provider, refresh: true } };
			await call("server_settings", refreshArgs, true);
			expect(refreshHits).toBe(hits);
			const deniedRefresh = await change("server_settings", refreshArgs);
			expect(deniedRefresh.permission).toBe(true);
			await answer(deniedRefresh, "거절");
			expect(refreshHits).toBe(hits);

			// Approved refresh marks missing upstream model unavailable and excludes it from cached peer list_models.
			const db = store().database;
			db.exec("CREATE TEMP TRIGGER fail_missing BEFORE INSERT ON settings WHEN NEW.key = 'upstream_missing:mock-models' BEGIN SELECT RAISE(ABORT, 'fixture'); END;");
			try { await answer(await change("server_settings", refreshArgs)); } finally { db.exec("DROP TRIGGER fail_missing"); }
			expect(await showModels()).toEqual(afterPatch);
			const approvedRefresh = await change("server_settings", refreshArgs);
			expect(approvedRefresh.permission).toBe(true);
			await answer(approvedRefresh);
			expect(refreshHits).toBe(hits + 2);
			const afterRefresh = await showModels();
			expect(afterRefresh.find(m => m.id === "m-other")?.unavailable).toBe(true);
			expect(afterRefresh.find(m => m.id === "m-primary")).toMatchObject({ id: "m-primary", ...patch });
			const afterRefreshModels = await call("peer", { action: "list_models" });
			expect(afterRefreshModels).not.toContain("m-other");
			expect(afterRefreshModels).toContain("m-kept");
			const missing = { provider, model: other.id };
			await expect(app.sessions.create(missing)).rejects.toThrow("unavailable upstream");
			expect((await api("PUT", "/configuration/delegate", {
				policy: "allowlist", models: [`${provider}/${other.id}`], maxConcurrent: 4, maxCalls: 12, maxTurns: 30,
			})).statusCode).toBe(400);
			for (const section of ["defaults", "system", "compaction", "fallback", "roles"] as const) {
				await expect(run(section, { model: missing, ...(section === "roles" ? { role: "test" } : {}) })).rejects.toThrow(/hidden|unknown/);
			}
			upstreamIds = [primaryInit.id, other.id];
			await answer(await change("server_settings", refreshArgs));
			const returned = await call("peer", { action: "list_models" });
			expect(returned).toContain(other.id);
			expect(returned).not.toContain(primaryInit.id);

			const nativeId = "claude-sonnet-5-6";
			expect((await api("PUT", "/configuration/providers/mock-native", {
				name: "Native", baseUrl: mockBaseUrl, api: "anthropic-messages", authRequired: false,
				models: [{ ...otherInit, id: nativeId, fromUpstream: false }],
			})).statusCode).toBe(200);
			const levels = (thinkingLevels: string[]) => ({ action: "set", section: "models",
				values: { provider: "mock-native", model: nativeId, patch: { thinkingLevels } } });
			await answer(await change("server_settings", levels(["high", "low"])));
			const native = () => JSON.parse(result(boss)).providers.find((p: ShownProvider) => p.id === "mock-native").models[0];
			expect(native().thinkingLevels).toEqual(["low", "high"]);
			await answer(await change("server_settings", levels(["off", "low"])));
			expect(result(boss)).toContain("unsupported native reasoning");
		} finally {
			mock.stop(true);
		}
	}, 15000); // multiple complete user turns, approvals, interruptions and upstream refreshes
});
