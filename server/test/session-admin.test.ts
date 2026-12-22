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

describe("local session settings", () => {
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

	test("title and tab changes need no question; disabled questions block home and combined edits", async () => {
		const { name, id } = await create("manual");
		app.sessions.update(boss, { toolOverrides: { ask_user: false } });
		try {
			const edit = { action: "set", name, title: "explicit" };
			expect(await call("peer", { ...edit, cwd })).toContain("enabled questions");
			expect(app.sessions.get(id)).toMatchObject({ cwd: old, title: "Harness Watch" });
			expect(await call("peer", edit, true)).toContain("interactive run");
			expect(JSON.parse(await call("peer", edit))).toMatchObject({ name, title: "explicit", titlePinned: true });
			expect(JSON.parse(await call("sidebar", { action: "pin_tab", session: name }))).toMatchObject({ id, pinned: true });
		} finally { app.sessions.update(boss, { toolOverrides: {} }); }
	});

	test("an unavailable question tool cannot be bypassed by peer set", async () => {
		const { name, id } = await create("restricted");
		const caller = await app.sessions.create({ cwd: old, tools: ["read"] });
		await send(caller.id, `!peer ${JSON.stringify({ action: "set", name, cwd })}`);
		await idle(caller.id);
		expect(result(caller.id)).toContain("enabled questions");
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
});
