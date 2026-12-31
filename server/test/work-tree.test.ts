import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import { openDb } from "../src/db.ts";
import { worktreesOf } from "../src/git-info.ts";
import { SessionStore } from "../src/store.ts";
import { cdTarget, movedNote, resolveMove, stayHint, touchedDir, workTargets } from "../src/work-tree.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream, type EchoUpstream } from "./support/openai-upstream.ts";

let dir: string;
let main: string;
let wt: string;
let other: string;
let plain: string;

/** A worktree of `main` at `path` on `branch`, laid out the way git writes it (`.git` file, gitdir, commondir, HEAD). */
function addWorktree(path: string, branch: string): void {
	const meta = join(main, ".git/worktrees", path.split("/").pop()!);
	mkdirSync(meta, { recursive: true });
	mkdirSync(path, { recursive: true });
	writeFileSync(join(path, ".git"), `gitdir: ${meta}\n`);
	writeFileSync(join(meta, "HEAD"), `ref: refs/heads/${branch}\n`);
	writeFileSync(join(meta, "commondir"), "../..\n");
	writeFileSync(join(meta, "gitdir"), `${join(path, ".git")}\n`);
}

/** A main checkout on `main`, a worktree of it on `feat/x`, another repository and a plain folder. */
beforeAll(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-wt-")));
	main = join(dir, "app");
	wt = join(dir, "app-x");
	other = join(dir, "other");
	plain = join(dir, "notes");
	mkdirSync(join(main, ".git"), { recursive: true });
	mkdirSync(join(main, "client/src"), { recursive: true });
	writeFileSync(join(main, ".git/HEAD"), "ref: refs/heads/main\n");
	addWorktree(wt, "feat/x");
	mkdirSync(join(wt, "server/src"), { recursive: true });
	mkdirSync(join(other, ".git"), { recursive: true });
	writeFileSync(join(other, ".git/HEAD"), "ref: refs/heads/main\n");
	mkdirSync(plain);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("cdTarget", () => {
	test("follows each cd in order, relative to the one before", () => {
		expect(cdTarget("cd ../app-x && bun test", "/w/app", "/h")).toBe("/w/app-x");
		expect(cdTarget("cd /w/app-x; cd server && ls", "/w/app", "/h")).toBe("/w/app-x/server");
		expect(cdTarget("git status\ncd '../app-x'", "/w/app", "/h")).toBe("/w/app-x");
		expect(cdTarget("cd ~/w/app-x", "/w/app", "/h")).toBe("/h/w/app-x");
	});
	test("a command without a readable cd says nothing; making a worktree is not moving into it", () => {
		expect(cdTarget("git worktree add -b feat/x ../app-x origin/main", "/w/app", "/h")).toBeNull();
		expect(cdTarget("(cd ../app-x && bun install)", "/w/app", "/h")).toBeNull();
		expect(cdTarget("cd $WT", "/w/app", "/h")).toBeNull();
		expect(cdTarget("cd - && ls", "/w/app", "/h")).toBeNull();
		expect(cdTarget("echo cd ../x", "/w/app", "/h")).toBeNull();
		expect(cdTarget('echo "foo; cd ../app-x"', "/w/app", "/h")).toBeNull();
		expect(cdTarget("echo 'foo | cd ../app-x'", "/w/app", "/h")).toBeNull();
	});
	test("handles quoted directory names containing semicolons, pipes, or spaces", () => {
		expect(cdTarget('cd "my;dir" && ls', "/w/app", "/h")).toBe("/w/app/my;dir");
		expect(cdTarget("cd 'my dir' && pwd", "/w/app", "/h")).toBe("/w/app/my dir");
		expect(cdTarget('cd "a|b" && echo ok', "/w/app", "/h")).toBe("/w/app/a|b");
	});
});

describe("touchedDir", () => {
	test("bash by its cd, edit and write by the file's folder, other tools not at all", () => {
		expect(touchedDir("bash", { command: "cd ../app-x && ls" }, "/w/app", "/h")).toBe("/w/app-x");
		expect(touchedDir("edit", { path: "../app-x/server/a.ts" }, "/w/app", "/h")).toBe("/w/app-x/server");
		expect(touchedDir("write", { path: "/w/app-x/b.md" }, "/w/app", "/h")).toBe("/w/app-x");
		expect(touchedDir("read", { path: "../app-x/a.ts" }, "/w/app", "/h")).toBeNull();
		expect(touchedDir("bash", {}, "/w/app", "/h")).toBeNull();
	});
});

describe("working trees", () => {
	test("worktreesOf lists the main checkout first, then each worktree still on disk", () => {
		mkdirSync(join(main, ".git/worktrees/pruned"), { recursive: true });
		writeFileSync(join(main, ".git/worktrees/pruned/gitdir"), `${join(dir, "pruned/.git")}\n`);
		expect(worktreesOf(main)).toEqual([{ path: main, branch: "main" }, { path: wt, branch: "feat/x" }]);
	});
	test("workTargets puts the session's own working tree first, from either side", () => {
		expect(workTargets(main)).toEqual([{ path: main, branch: "main", home: true }, { path: wt, branch: "feat/x", home: false }]);
		expect(workTargets(join(wt, "server")).map((t) => [t.path, t.home])).toEqual([[wt, true], [main, false]]);
		expect(workTargets(main, (d) => d === main)).toHaveLength(1);
		expect(workTargets(plain)).toEqual([]);
	});
	test("workTargets preserves the session's symlinked home path instead of switching to the real root", () => {
		const linkRoot = join(dir, "wt-link");
		symlinkSync(dir, linkRoot);
		const viaLinkMain = join(linkRoot, "app");
		expect(workTargets(viaLinkMain)).toEqual([
			{ path: viaLinkMain, branch: "main", home: true },
			{ path: wt, branch: "feat/x", home: false },
		]);
		expect(resolveMove(viaLinkMain, main)).toBeNull();
	});
	test("resolveMove keeps exact permitted folders and returns null for home", () => {
		expect(resolveMove(main, join(wt, "server/src"))).toBe(join(wt, "server/src"));
		expect(resolveMove(main, join(main, "client"))).toBe(join(main, "client"));
		expect(resolveMove(wt, main)).toBe(main);
		expect(resolveMove(main, other)).toBe(other);
		expect(resolveMove(main, plain)).toBe(plain);
		expect(() => resolveMove(main, join(dir, "nowhere"))).toThrow(/is not a folder/);
		expect(resolveMove(plain, plain)).toBeNull();
		expect(() => resolveMove(main, wt, () => false)).toThrow(/outside the workspace/);
	});
	test("stayHint speaks only of another working tree of the same repository", () => {
		expect(stayHint(main, main, join(wt, "server"))).toContain(`call workdir (action move, path ${wt})`);
		expect(stayHint(main, wt, join(wt, "server"))).toBeNull(); // already there
		expect(stayHint(main, main, join(main, "client"))).toBeNull();
		expect(stayHint(main, main, other)).toBeNull();
		expect(stayHint(main, main, null)).toBeNull();
	});
	test("movedNote says who moved it and how to get back", () => {
		expect(movedNote(main, main, wt, "agent")).toContain(`moved from ${main} to ${wt} (branch feat/x)`);
		expect(movedNote(main, main, wt, "user")).toStartWith("[pipaya] The user moved this session");
		expect(movedNote(main, wt, null, "agent")).not.toContain("workdir back");
		expect(movedNote(main, join(dir, "gone"), null, "gone")).toContain("no longer exists");
	});
});

describe("SessionStore.setActiveDir", () => {
	test("is stored and read back without touching the list order", () => {
		const store = new SessionStore(openDb(":memory:"));
		store.create({ id: "s1", title: "t", name: "", purpose: "", cwd: main, provider: "p", model: "m", thinkingLevel: "off", systemPrompt: "", tools: [], parentId: null, closed: false, createdAt: 1, updatedAt: 1 });
		expect(store.get("s1")?.activeDir).toBeNull();
		const r = store.setActiveDir("s1", wt);
		expect(r?.activeDir).toBe(wt);
		expect(r?.updatedAt).toBe(1);
		expect(store.setActiveDir("s1", null)?.activeDir).toBeNull();
		expect(store.workdirChanges("s1")).toEqual([]);
	});

	test("markers respect the copied prefix, rewind boundary and deletion", () => {
		const store = new SessionStore(openDb(":memory:"));
		for (const id of ["src", "dst"]) store.create({ id, title: id, name: id, purpose: "", cwd: main, provider: "p", model: "m", thinkingLevel: "off", systemPrompt: "", tools: [], parentId: null, closed: false, createdAt: 1, updatedAt: 1 });
		const pref = store.recordSettingsChange("src", [{ key: "theme" }]);
		const first = store.recordWorkdirChange("src", main, wt, false, { actor: "peer", peerName: "planner", peerId: "p", home: true });
		store.appendMessage("src", 0, { role: "user", content: "hello", timestamp: 100 });
		store.recordWorkdirChange("src", wt, main, true);
		store.recordSettingsChange("src", [{ key: "volume" }]);
		store.copyMessages("src", "dst", 0);
		expect(store.settingsChanges("dst").map(c => c.changes)).toEqual([pref.changes]);
		expect(store.workdirChanges("dst")).toMatchObject([{ seq: 0, to: wt, actor: "peer", peerName: "planner", peerId: "p", home: true }]);
		store.deleteLastMessage("src");
		expect(store.workdirChanges("src").map(c => c.seq)).toEqual([0, 0]);
		store.appendMessage("src", 0, { role: "user", content: "retry", timestamp: 110 });
		store.recordWorkdirChange("src", main, wt, false);
		store.recordSettingsChange("src", [{ key: "sound" }]);
		store.truncateFrom("src", 0);
		expect(store.settingsChanges("src")).toMatchObject([pref, { seq: 0, changes: [{ key: "volume" }] }]);
		expect(store.workdirChanges("src")).toMatchObject([first, { seq: 0, back: true }]);
		store.delete("dst");
		expect(store.workdirChanges("dst")).toEqual([]);
		expect(store.settingsChanges("dst")).toEqual([]);
	});
});

describe("moving a session between working trees", () => {
	const TOKEN = "work-tree-test-token-0123456789ab";
	let app: App;
	let upstream: EchoUpstream;
	let base = "";
	const api = async (method: string, path: string, body?: unknown) => {
		const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${TOKEN}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
		const text = await res.text();
		return { status: res.status, json: text ? JSON.parse(text) : undefined };
	};
	const run = async (id: string, text: string) => {
		await api("POST", `/sessions/${id}/messages`, { text });
		for (let i = 0; i < 200; i++) {
			if (!(await api("GET", `/sessions/${id}/status`)).json.running) return;
			await Bun.sleep(25);
		}
		throw new Error("session never went idle");
	};
	const messages = async (id: string) => (await api("GET", `/sessions/${id}/messages`)).json.messages as { message: { role: string; content: { type: string; text?: string }[] } }[];
	const texts = (m: { message: { content: { type: string; text?: string }[] } }) => m.message.content.map((c) => c.text ?? "").join("\n");
	const lastToolText = async (id: string) => texts((await messages(id)).filter((m) => m.message.role === "toolResult").at(-1)!);
	const activeDir = async (id: string) => (await api("GET", `/sessions/${id}`)).json.activeDir ?? null;

	beforeAll(async () => {
		upstream = startEchoUpstream();
		app = await buildApp({ host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "api.db"), token: TOKEN, workspaceRoot: dir, logLevel: "silent" }, { strictResponses: true, extensionDirs: [], home: dir });
		await app.server.listen({ host: "127.0.0.1", port: 0 });
		base = `http://127.0.0.1:${(app.server.server.address() as { port: number }).port}`;
		expect((await api("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl))).status).toBe(200);
		expect((await api("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id })).status).toBe(200);
	});
	afterAll(async () => {
		await app.close();
		upstream.stop();
	});

	test("working in another worktree without moving only earns a hint, once per run", async () => {
		const { json: s } = await api("POST", "/sessions", { cwd: main });
		await run(s.id, "!bash cd ../app-x && pwd");
		expect(await activeDir(s.id)).toBeNull();
		expect(await lastToolText(s.id)).toContain(`call workdir (action move, path ${wt})`);
	});

	test("the agent moves with workdir: its tools start there, and back brings it home", async () => {
		const { json: s } = await api("POST", "/sessions", { cwd: main });
		await run(s.id, '!workdir {"action":"show"}');
		expect(await lastToolText(s.id)).toContain(`- ${wt} (feat/x)`);
		await run(s.id, '!workdir {"action":"move","path":"../app-x"}');
		expect(await activeDir(s.id)).toBe(wt);
		expect(await lastToolText(s.id)).toContain(`moved from ${main} to ${wt} (branch feat/x)`);
		await run(s.id, "!bash pwd");
		expect(await lastToolText(s.id)).toStartWith(wt);
		await run(s.id, '!write {"path":"note.md","content":"hi"}');
		expect(await Bun.file(join(wt, "note.md")).text()).toBe("hi");
		const res = await fetch(`${base}/sessions/${s.id}/files?path=note.md`, { headers: { authorization: `Bearer ${TOKEN}` } });
		expect(await res.text()).toBe("hi");
		const { json: fork } = await api("POST", `/sessions/${s.id}/fork`, {});
		expect(fork.activeDir).toBe(wt);
		await run(s.id, `!workdir {"action":"move","path":"~/missing"}`);
		expect(await lastToolText(s.id)).toContain("is not a folder");
		expect(await activeDir(s.id)).toBe(wt);
		await run(s.id, '!workdir {"action":"back"}');
		expect(await activeDir(s.id)).toBeNull();
		await run(s.id, "!bash pwd");
		expect(await lastToolText(s.id)).toStartWith(main);
	});

	test("home shorthand moves to a hidden folder with or without a slash", async () => {
		const dest = join(dir, ".pipaya");
		mkdirSync(dest, { recursive: true });
		const { json: s } = await api("POST", "/sessions", { cwd: plain });
		await run(s.id, '!workdir {"action":"move","path":"~/.pipaya"}');
		expect(await activeDir(s.id)).toBe(dest);
		expect((await api("GET", `/sessions/${s.id}/workdirs`)).json.workdirs).toMatchObject([{ path: plain, home: true }, { path: dest, current: true }]);
		await run(s.id, '!workdir {"action":"back"}');
		expect(await activeDir(s.id)).toBeNull();
		expect((await api("PATCH", `/sessions/${s.id}`, { workDir: "~/.pipaya/" })).json.activeDir).toBe(dest);
	});

	test("copy settings and clear inherit only an existing worktree without moving the source", async () => {
		const target = join(dir, "copy-target");
		addWorktree(target, "feat/copy-target");
		const { json: s } = await api("POST", "/sessions", { cwd: main });
		const path = `/sessions/${s.id}`;
		expect((await api("PATCH", path, { workDir: target })).json.activeDir).toBe(target);
		expect((await api("POST", `${path}/copy-settings`)).json.activeDir).toBe(target);
		rmSync(target, { recursive: true });
		writeFileSync(target, "not a folder");
		expect((await api("POST", `${path}/copy-settings`)).status).toBe(400);
		rmSync(target);
		for (const action of ["copy-settings", "clear"]) {
			const result = await api("POST", `${path}/${action}`);
			expect(result.status).toBe(201);
			expect(result.json.cwd).toBe(main);
			expect(await activeDir(result.json.id)).toBeNull();
			expect(await activeDir(s.id)).toBe(target);
		}
	});

	test("a cleared chat starts in its previous working tree before the first prompt", async () => {
		const { json: s } = await api("POST", "/sessions", { cwd: main });
		await api("PATCH", `/sessions/${s.id}`, { workDir: wt });
		const { json: cleared } = await api("POST", `/sessions/${s.id}/clear`);
		expect(cleared.activeDir).toBe(wt);
		expect(await activeDir(cleared.id)).toBe(wt);
		await run(cleared.id, "hello"); // consume the initial worktree hint before the echo fixture parses a command
		await run(cleared.id, "!bash pwd");
		expect(await lastToolText(cleared.id)).toStartWith(wt);
	});

	test("folder markers are replayable, ordered between messages and not part of the prompt history", async () => {
		const { json: s } = await api("POST", "/sessions", { cwd: main });
		const path = `/sessions/${s.id}`;
		const events: unknown[] = [];
		const off = app.bus.subscribe(e => { if (e.sessionId === s.id && e.type === "workdir_changed") events.push(e.data); });
		try {
			await run(s.id, "hello");
			const before = await messages(s.id);
			expect((await api("PATCH", path, { workDir: "~/missing" })).status).toBe(400);
			for (const workDir of [wt, wt, null, null]) expect((await api("PATCH", path, { workDir })).status).toBe(200);
			expect(events).toMatchObject([
				{ actor: "user", seq: before.length, from: main, to: wt, back: false },
				{ actor: "user", seq: before.length, from: wt, to: main, back: true },
			]);
			expect(await messages(s.id)).toEqual(before);
			for (const suffix of ["", "?view=chat"]) expect((await api("GET", path + suffix)).json.workdirChanges).toEqual(events);
		} finally { off(); }
	});

	test("the user moves a session with PATCH workDir, and its agent hears of it with the next message", async () => {
		const { json: s } = await api("POST", "/sessions", { cwd: main });
		expect((await api("GET", `/sessions/${s.id}/workdirs`)).json.workdirs).toEqual([
			{ path: main, branch: "main", home: true, current: true },
			{ path: wt, branch: "feat/x", home: false, current: false },
		]);
		expect((await api("PATCH", `/sessions/${s.id}`, { workDir: "~/missing" })).status).toBe(400);
		const moved = await api("PATCH", `/sessions/${s.id}`, { workDir: wt });
		expect(moved.status).toBe(200);
		expect(moved.json.activeDir).toBe(wt);
		await run(s.id, "hello"); // (the echo model would read the note into a !bash command)
		const all = await messages(s.id);
		expect(texts(all.find((m) => m.message.role === "user")!)).toContain("The user moved this session");
		await run(s.id, "!bash pwd");
		expect(texts((await messages(s.id)).filter((m) => m.message.role === "user").at(-1)!)).not.toContain("moved"); // told once
		expect(await lastToolText(s.id)).toStartWith(wt);
		expect((await api("PATCH", `/sessions/${s.id}`, { workDir: null })).json.activeDir ?? null).toBeNull();
		// other fields still go through the same PATCH
		expect((await api("PATCH", `/sessions/${s.id}`, { title: "renamed", workDir: wt })).json).toMatchObject({ title: "renamed", activeDir: wt });
	});

	test("a worktree removed under the session sends it home, and the agent is told", async () => {
		const gone = join(dir, "app-gone");
		addWorktree(gone, "feat/gone");
		const { json: s } = await api("POST", "/sessions", { cwd: main });
		await run(s.id, `!workdir {"action":"move","path":"${gone}"}`);
		expect(await activeDir(s.id)).toBe(gone);
		await run(s.id, `!bash rm -rf ${gone}`);
		expect(await activeDir(s.id)).toBeNull();
		expect(await lastToolText(s.id)).toContain(`${gone} no longer exists`);
		expect((await api("GET", `/sessions/${s.id}`)).json.workdirChanges).toMatchObject([
			{ actor: "agent", from: main, to: gone, back: false }, { actor: "system", from: gone, to: main, back: true },
		]);
		await run(s.id, "!bash pwd");
		expect(await lastToolText(s.id)).toStartWith(main);
	});
});
