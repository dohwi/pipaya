import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/app.ts";
import { RETIRED_EXTENSIONS } from "../src/extensions/retired.ts";
import { codenamePrefixOf } from "../src/member-names.ts";
import { TOOL_DEFS } from "../src/tools.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream } from "./support/openai-upstream.ts";

describe("peer sessions: names, peer / peer read and @mentions", () => {
	let app: Awaited<ReturnType<typeof buildApp>>, base = "", dir = "", upstream: ReturnType<typeof startEchoUpstream>;
	const api = async (method: string, path: string, body?: unknown) => {
		const res = await fetch(base + path, { method, headers: { authorization: "Bearer t", ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
		const text = await res.text();
		return { status: res.status, json: text ? JSON.parse(text) : undefined };
	};
	const pane = (sessionId: string) => ({ type: "pane", sessionId });
	const split = (a: unknown, b: unknown) => ({ type: "split", dir: "row", ratio: 0.5, a, b });
	const mk = async () => (await api("POST", "/sessions", {})).json.id as string;
	const nameOf = async (id: string) => (await api("GET", `/sessions/${id}`)).json.name as string;
	const idle = async (id: string) => { for (let i = 0; i < 200; i++) { if (!(await api("GET", `/sessions/${id}/status`)).json.running) return; await Bun.sleep(25); } };
	const said = async (id: string) => JSON.stringify((await api("GET", `/sessions/${id}/messages`)).json);

	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "pipaya-peers-"));
		upstream = startEchoUpstream();
		const bin = join(dir, "bin");
		mkdirSync(bin);
		const cli = join(bin, "claude-agent-acp");
		writeFileSync(cli, `#!/bin/sh\nexec bun ${JSON.stringify(join(import.meta.dir, "fixtures", "fake-acp-agent.ts"))} "$@"\n`);
		chmodSync(cli, 0o755);
		copyFileSync(cli, join(bin, "codex-acp"));
		app = await buildApp({ host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "t.db"), token: "t", workspaceRoot: join(dir, "ws"), logLevel: "silent" }, { strictResponses: true, extensionDirs: [], acpBinDirs: [bin] });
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

	test("the peer tools and ask_user are built in and can be switched off", async () => {
		const description = TOOL_DEFS.peer!.create(dir).description;
		expect(description).not.toContain("Remote list");
		expect(description).toContain("Local list: other open sessions with status, title, branch and directory");
		const info = (await api("GET", "/configuration")).json.tools;
		for (const n of ["ask_user", "peer", "peer"]) expect(info.toggleable).toContain(n);
		expect((await api("GET", "/tools")).json.tools.map((t: any) => t.name)).toEqual(expect.arrayContaining(["ask_user", "peer", "peer"]));
	});

	test("wake:false delivers once on the next prompt without starting a run or a watch", async () => {
		const [a, b] = [await mk(), await mk()];
		const name = await nameOf(b);
		const before = await said(b);
		expect(app.sessions.isEmpty(b)).toBe(true);
		await api("POST", `/sessions/${a}/messages`, { text: `!peer ${JSON.stringify({ action: "send", to: name, message: "passive-marker", wake: false })}` });
		await idle(a);
		expect(await said(a)).toContain("no wake");
		expect(await said(b)).toBe(before);
		expect(app.sessions.isEmpty(b)).toBe(false);
		expect((await api("PATCH", `/sessions/${b}?deleteIfEmpty=true`, { closed: true })).json.closed).toBe(true);
		expect((await api("PATCH", `/sessions/${b}`, { closed: false })).json.closed).toBe(false);
		expect(app.sessions.status(b).queuedMessages).toEqual([]);
		await expect(app.sessions.peers.send(a, name, "bad", { wake: false, notify: true })).rejects.toThrow(/wake:false/);
		await app.sessions.send(b, { text: "first" });
		await idle(b);
		const history = await said(b);
		expect(history).toContain("passive-marker");
		await app.sessions.send(b, { text: "second" });
		await idle(b);
		expect((await said(b)).split("passive-marker").length).toBe(history.split("passive-marker").length);
	});

	test("concurrent peer follow-ups share one row, yield to the user and retract individually", async () => {
		const [a, b, target] = [await mk(), await mk(), await mk()];
		const name = await nameOf(target);
		const rows = () => app.sessions.status(target).queuedMessages.map(q => q.text);
		try {
			await app.sessions.send(target, { text: `!ask_user {"question":"Wait?"}` });
			for (let i = 0; i < 100 && !(await api("GET", `/questions?sessionId=${target}`)).json.questions.length; i++) await Bun.sleep(25);
			await Promise.all([a, b, a].map((id, i) => app.sessions.peers.send(id, name, `batch-${i}`)));
			expect(rows()).toHaveLength(1);
			for (let i = 0; i < 3; i++) expect(rows()[0]).toContain(`batch-${i}`);
			await app.sessions.peers.send(a, name, "quiet-update", { wake: false });
			await app.sessions.send(target, { mode: "follow_up", text: "person first" });
			expect(rows()[0]).toBe("person first");
			app.sessions.peers.manage(b, name, "cancel_queued", { text: "batch-1" });
			expect(rows()).toHaveLength(2);
			expect(rows()[1]).not.toContain("batch-1");
			app.sessions.peers.answer(a, name, { answer: "yes" });
			await idle(target);
			const history = await said(target);
			expect(history).toContain("quiet-update");
			expect(history).toContain("batch-0");
			expect(history).toContain("batch-2");
			expect(history).not.toContain("batch-1");
		} finally {
			await api("POST", `/sessions/${target}/abort`);
			await idle(target);
		}
	});

	test("peer batches respect compact barriers and defer each watch until delivery", async () => {
		const [a, b, target] = [await mk(), await mk(), await mk()];
		const name = await nameOf(target);
		try {
			await app.sessions.send(target, { text: `!ask_user {"question":"Wait?"}` });
			for (let i = 0; i < 100 && !(await api("GET", `/questions?sessionId=${target}`)).json.questions.length; i++) await Bun.sleep(25);
			await app.sessions.peers.send(a, name, "before-barrier");
			await app.sessions.send(target, { mode: "follow_up", text: "/compact", command: { name: "compact" } });
			await app.sessions.peers.send(a, name, "after-one", { notify: true });
			await app.sessions.peers.send(b, name, "after-two", { notify: true });
			const rows = app.sessions.status(target).queuedMessages;
			expect(rows).toHaveLength(3);
			expect(rows[0]?.text).toContain("before-barrier");
			expect(rows[1]?.text).toBe("/compact");
			expect(rows[2]?.deferred).toBe(true);
			expect(rows[2]?.text).toContain("after-one");
			expect(rows[2]?.text).toContain("after-two");
			app.sessions.peers.answer(a, name, { answer: "yes" });
			for (let i = 0; i < 150 && !(await said(b)).includes("finished its run"); i++) await Bun.sleep(30);
			expect(await said(a)).toContain("finished its run");
			expect(await said(b)).toContain("finished its run");
			expect(await said(target)).toContain("after-two");
		} finally {
			await api("POST", `/sessions/${target}/abort`);
			await Promise.all([idle(target), idle(a), idle(b)]);
		}
	});

	test("automatic hops survive run boundaries, stop at six, and reset on user input", async () => {
		const [a, b] = [await mk(), await mk()];
		const names = [await nameOf(a), await nameOf(b)];
		for (let i = 0; i < 6; i++) {
			const result = await app.sessions.peers.send(i % 2 ? b : a, names[(i + 1) % 2]!, `hop-${i}`);
			expect(result).toContain("Sent to");
			await idle(i % 2 ? a : b);
		}
		expect(await app.sessions.peers.send(a, names[1]!, "held-hop")).toContain("hop limit");
		expect(await said(b)).not.toContain("held-hop");
		await app.sessions.send(a, { text: "new work" });
		await idle(a);
		expect(await app.sessions.peers.send(a, names[1]!, "resume")).toContain("Sent to");
		await idle(b);
		expect(await said(b)).toContain("held-hop");
	});

	test("peer reaches another session and peer read shows its answer", async () => {
		const [a, b] = [await mk(), await mk()];
		const bName = await nameOf(b);
		await api("POST", `/sessions/${a}/messages`, { text: `!peer ${JSON.stringify({ action: "send", to: bName, message: "hello peer" })}` });
		await idle(a);
		await Bun.sleep(100);
		await idle(b);
		const got = await said(b);
		expect(got).toContain("hello peer");
		expect(got).toContain(`from @${await nameOf(a)}`);
		await api("POST", `/sessions/${a}/messages`, { text: `!peer ${JSON.stringify({ action: "read", name: bName })}` });
		await idle(a);
		expect(await said(a)).toContain("hello peer");
		// an unknown name is a tool error, not a crash
		await api("POST", `/sessions/${a}/messages`, { text: `!peer ${JSON.stringify({ action: "send", to: "nobody", message: "x" })}` });
		await idle(a);
		expect(await said(a)).toContain("session @nobody");
	});

	test("peer to a group name reaches every other session in that group", async () => {
		const [a, b, c] = [await mk(), await mk(), await mk()];
		const g = (await api("POST", "/groups", { name: "앱 개발", layout: split(pane(a), split(pane(b), pane(c))) })).json;
		await api("POST", `/sessions/${a}/messages`, { text: `!peer ${JSON.stringify({ action: "send", to: "앱-개발", message: "to everyone" })}` });
		await idle(a);
		await Bun.sleep(100);
		await Promise.all([idle(b), idle(c)]);
		for (const id of [b, c]) expect(await said(id)).toContain("to everyone");
		expect(await said(a)).not.toContain("from @"); // the sender is not among the targets
		await api("DELETE", `/groups/${g.id}`);
	});

	test("@name and @group in a message add an index hint, not a transcript", async () => {
		const [a, b, c] = [await mk(), await mk(), await mk()];
		await api("POST", "/groups", { name: "Hint Crew", layout: split(pane(b), pane(c)) });
		await api("POST", `/sessions/${a}/messages`, { text: `hi @${await nameOf(b)} and @Hint-Crew` });
		await idle(a);
		const body = await said(a);
		expect(body).toContain("The user mentioned other sessions");
		expect(body).toContain("Group @Hint-Crew");
	});

	test("every session has its own name, a closed one keeps it, and a name does not follow the UI language", async () => {
		const [a, b, c] = [await mk(), await mk(), await mk()];
		const names = async () => Object.fromEntries(await Promise.all([a, b, c].map(async (id) => [id, await nameOf(id)] as const)));
		const before = await names();
		expect(new Set(Object.values(before)).size).toBe(3);
		await api("PATCH", `/sessions/${c}`, { closed: true });
		expect(await nameOf(c)).toBe(before[c]!); // closing keeps the name
		const d = await mk();
		expect([before[a]!, before[b]!, before[c]!]).not.toContain(await nameOf(d)); // a new session does not get it
		// nor can a rename or a group take it while c is closed
		await api("POST", `/sessions/${a}/messages`, { text: `!peer ${JSON.stringify({ action: "rename", name: await nameOf(d), newName: before[c]! })}` });
		await idle(a);
		expect(await nameOf(d)).not.toBe(before[c]!);
		const g = (await api("POST", "/groups", { name: before[c]!, layout: split(pane(a), pane(b)) })).json;
		expect(g.name.toLowerCase()).not.toBe(before[c]!.toLowerCase());
		await api("PATCH", `/sessions/${c}`, { closed: false });
		expect(await nameOf(c)).toBe(before[c]!); // reopened, it answers to its own name again
		// every generated name is an uppercase codename (A1, B1, ...)
		expect(await nameOf(a)).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ]+[1-9]\d*$/);
	});

	test("codenames are case-insensitive for addressing and collisions, and derived sessions share their parent's prefix", async () => {
		const [a, b, boss] = [await mk(), await mk(), await mk()];
		const aName = await nameOf(a);
		const aLower = aName.toLowerCase();
		const bName = await nameOf(b);
		// top-level sessions get distinct prefixes
		expect(codenamePrefixOf(aName)).not.toBe(codenamePrefixOf(bName));
		// renaming b to a lowercase variant of a's codename is a collision
		await api("POST", `/sessions/${boss}/messages`, { text: `!peer ${JSON.stringify({ action: "rename", name: bName, newName: aLower })}` });
		await idle(boss);
		expect(await nameOf(b)).toBe(bName); // refused: unchanged
		// a group cannot take a case-variant of a session's codename either
		const g = (await api("POST", "/groups", { name: aLower, layout: split(pane(a), pane(b)) })).json;
		expect(g.name.toLowerCase()).not.toBe(aLower);
		// peer(action=send) with lowercase reaches the session
		await api("POST", `/sessions/${boss}/messages`, { text: `!peer ${JSON.stringify({ action: "send", to: aLower, message: "hi lowercase" })}` });
		await idle(boss); await Bun.sleep(100); await idle(a);
		expect(await said(a)).toContain("hi lowercase");
		// fork inherits parent's prefix
		const forked = (await api("POST", `/sessions/${a}/fork`, {})).json;
		expect(codenamePrefixOf(forked.name)).toBe(codenamePrefixOf(aName));
		expect(forked.name).not.toBe(aName);
		await api("DELETE", `/sessions/${forked.id}`);
		await api("DELETE", `/groups/${g.id}`);
	});

	test("a group cannot take a session's name", async () => {
		const [a, b] = [await mk(), await mk()];
		const taken = await nameOf(a);
		const g = (await api("POST", "/groups", { name: taken, layout: split(pane(a), pane(b)) })).json;
		expect(g.name.toLowerCase()).not.toBe(taken.toLowerCase());
	});

	test("peer_list and the notify report let a session manage the others", async () => {
		const [boss, worker] = [await mk(), await mk()];
		const wName = await nameOf(worker);
		const call = async (tool: string, args: unknown) => { await api("POST", `/sessions/${boss}/messages`, { text: `!${tool} ${JSON.stringify(args)}` }); await idle(boss); };
		await call("peer", { action: "list" });
		expect(await said(boss)).toContain(`@${wName}`);
		// notify: the worker's run ends, the boss gets one report without asking
		await call("peer", { action: "send", to: wName, message: "do the thing", notify: true });
		await idle(worker);
		await Bun.sleep(300);
		await idle(boss);
		expect(await said(boss)).toContain(`@${wName} finished its run`);
		// a session that was not asked to notify does not report
		const before = (await said(boss)).split("finished its run").length;
		await call("peer", { action: "send", to: wName, message: "again" });
		await idle(worker);
		await Bun.sleep(300);
		await idle(boss);
		expect((await said(boss)).split("finished its run").length).toBe(before);
	});

	test("the last hop of a chain the user started ends as a user run; the hops in between stay peer", async () => {
		const [boss, worker] = [await mk(), await mk()];
		const wName = await nameOf(worker);
		const ends: { id: string; origin?: string }[] = [];
		const off = app.bus.subscribe((e) => { if (e.type === "run_finished" && (e.sessionId === boss || e.sessionId === worker)) ends.push({ id: e.sessionId, origin: (e.data as { origin?: string }).origin }); });
		try {
			// user → boss passes work on (user run) → worker answers (peer, quiet) → boss gets the report and ends the chain (user)
			await api("POST", `/sessions/${boss}/messages`, { text: `!peer ${JSON.stringify({ action: "send", to: wName, message: "do the thing", notify: true })}` });
			await idle(boss);
			await idle(worker);
			await Bun.sleep(300);
			await idle(boss);
			expect(ends).toEqual([{ id: boss, origin: "user" }, { id: worker, origin: "peer" }, { id: boss, origin: "user" }]);
			// the chain is over: a later peer message to the boss is plain agent-to-agent traffic again
			ends.length = 0;
			await api("POST", `/sessions/${worker}/messages`, { text: `!peer ${JSON.stringify({ action: "send", to: await nameOf(boss), message: "fyi" })}` });
			await idle(worker);
			await Bun.sleep(100);
			await idle(boss);
			expect(ends.find((x) => x.id === boss)).toEqual({ id: boss, origin: "peer" });
		} finally { off(); }
	});

	test("peer_create starts a session on a task and reports back; peer_manage closes, renames and deletes it", async () => {
		const boss = await mk();
		const call = async (tool: string, args: unknown) => { await api("POST", `/sessions/${boss}/messages`, { text: `!${tool} ${JSON.stringify(args)}` }); await idle(boss); };
		const before = (await api("GET", "/sessions")).json.sessions.map((x: any) => x.id);
		await call("peer", { action: "create", message: "build the thing", title: "built", purpose: "builder" });
		const kid = (await api("GET", "/sessions")).json.sessions.find((x: any) => !before.includes(x.id));
		expect(kid.title).toBe("built");
		expect(kid.purpose).toBe("builder");
		expect(kid.parentId).toBe(boss);
		expect(codenamePrefixOf(kid.name)).toBe(codenamePrefixOf(await nameOf(boss)));
		expect(kid.muted).toBeUndefined(); // per-session mute is gone: peer create no longer silences the new session
		await idle(kid.id);
		await Bun.sleep(300);
		await idle(boss);
		expect(await said(kid.id)).toContain("build the thing");
		expect(await said(boss)).toContain(`@${kid.name} finished its run`); // notify defaults on
		// rename: a free name works, a taken or invalid one is refused
		await call("peer", { name: kid.name, action: "rename", newName: "builder-1" });
		expect(await nameOf(kid.id)).toBe("builder-1");
		await call("peer", { name: "builder-1", action: "rename", newName: "bad name!" });
		expect(await nameOf(kid.id)).toBe("builder-1");
		await call("peer", { name: "builder-1", action: "set", purpose: "reviewer" });
		expect((await api("GET", `/sessions/${kid.id}`)).json.purpose).toBe("reviewer");
		// close and resume
		await call("peer", { name: "builder-1", action: "close" });
		expect((await api("GET", `/sessions/${kid.id}`)).json.closed).toBe(true);
		expect(await said(boss)).toContain("it keeps its name");
		expect(await said(boss)).not.toContain("given back");
		await call("peer", { name: "builder-1", action: "resume" });
		expect((await api("GET", `/sessions/${kid.id}`)).json.closed).toBe(false);
		// delete works on what the boss created, and only on that
		const other = await mk();
		await call("peer", { name: await nameOf(other), action: "delete" });
		expect((await api("GET", `/sessions/${other}`)).status).toBe(200);
		await call("peer", { name: "builder-1", action: "delete" });
		expect((await api("GET", `/sessions/${kid.id}`)).status).toBe(404);
	});

	test("a peer-made session is listed under its maker, one level deep; forks are not, /clear keeps the list, PATCH takes it out", async () => {
		const boss = await mk();
		const make = async (by: string, separate?: boolean) => {
			const before = (await api("GET", "/sessions?limit=200")).json.sessions.map((x: any) => x.id);
			await api("POST", `/sessions/${by}/messages`, { text: `!peer ${JSON.stringify({ action: "create", message: "work", notify: false, separate })}` });
			await idle(by);
			const kid = (await api("GET", "/sessions?limit=200")).json.sessions.find((x: any) => !before.includes(x.id));
			await idle(kid.id);
			return kid;
		};
		const under = async (id: string) => (await api("GET", `/sessions/${id}`)).json.listedUnder ?? null;
		const kid = await make(boss);
		expect(kid.listedUnder).toBe(boss);
		const independent = await make(kid.id, true);
		expect(independent.parentId).toBe(kid.id);
		expect(await under(independent.id)).toBeNull();
		const grandkid = await make(kid.id);
		expect(grandkid).toMatchObject({ parentId: kid.id, listedUnder: boss });
		const fork = (await api("POST", `/sessions/${kid.id}/fork`, {})).json;
		expect(fork.parentId).toBe(kid.id);
		expect(await under(fork.id)).toBeNull();
		// a cleared maker keeps its list, a cleared peer its place
		const next = (await api("POST", `/sessions/${boss}/clear`)).json.id;
		expect([await under(kid.id), await under(grandkid.id)]).toEqual([next, next]);
		expect((await api("POST", `/sessions/${grandkid.id}/clear`)).json.listedUnder).toBe(next);
		// never under itself, something below it, or nothing that exists
		for (const [id, to] of [[kid.id, kid.id], [next, kid.id], [kid.id, "nope"]]) expect((await api("PATCH", `/sessions/${id}`, { listedUnder: to })).status).toBe(400);
		expect((await api("PATCH", `/sessions/${kid.id}`, { listedUnder: null })).status).toBe(200);
		expect(await under(kid.id)).toBeNull();
	});

	test("a watcher hears a question and answers it with peer_answer", async () => {
		const [boss, worker] = [await mk(), await mk()];
		const wName = await nameOf(worker);
		const call = async (tool: string, args: unknown) => { await api("POST", `/sessions/${boss}/messages`, { text: `!${tool} ${JSON.stringify(args)}` }); await idle(boss); };
		// the boss watches the worker, then the worker asks its user something
		await call("peer", { action: "send", to: wName, message: "hi", notify: true });
		await idle(worker);
		await Bun.sleep(300);
		await idle(boss);
		await call("peer", { action: "send", to: wName, message: "again", notify: true });
		await idle(worker);
		await Bun.sleep(300);
		await idle(boss);
		await api("POST", `/sessions/${worker}/messages`, { text: `!ask_user ${JSON.stringify({ question: "which color?", options: ["red", "blue"], allowFreeText: false })}` });
		for (let i = 0; i < 100 && !(await api("GET", `/questions?sessionId=${worker}`)).json.questions.length; i++) await Bun.sleep(25);
		expect((await api("GET", `/questions?sessionId=${worker}`)).json.questions).toHaveLength(1);
		await call("peer", { action: "read", name: wName });
		expect(await said(boss)).toContain("waits for an answer");
		// a wrong answer is refused, the right one releases the worker
		await call("peer", { action: "answer", name: wName, answer: "green" });
		expect((await api("GET", `/questions?sessionId=${worker}`)).json.questions).toHaveLength(1);
		await call("peer", { action: "answer", name: wName, answer: "blue" });
		await idle(worker);
		expect((await api("GET", `/questions?sessionId=${worker}`)).json.questions).toEqual([]);
		expect(await said(worker)).toContain("blue");
	});

	test("peer read detail shows tool calls and errors; cancel_queued lists what waits; a deleted watcher leaves no trace", async () => {
		const [boss, worker] = [await mk(), await mk()];
		const wName = await nameOf(worker);
		const call = async (tool: string, args: unknown) => { await api("POST", `/sessions/${boss}/messages`, { text: `!${tool} ${JSON.stringify(args)}` }); await idle(boss); };
		await api("POST", `/sessions/${worker}/messages`, { text: "!bash echo detail-marker" });
		await idle(worker);
		await call("peer", { action: "read", name: wName });
		expect(await said(boss)).not.toContain("tool result bash");
		await call("peer", { action: "read", name: wName, detail: true });
		expect(await said(boss)).toContain("tool result bash");
		await call("peer", { name: wName, action: "cancel_queued" });
		expect(await said(boss)).toContain(`Nothing is queued for @${wName}`);
		// watching a session and then deleting the watcher must not break the target's next run end
		await call("peer", { action: "send", to: wName, message: "x", notify: true });
		await api("DELETE", `/sessions/${boss}`);
		await idle(worker);
		await Bun.sleep(200);
		expect((await api("GET", `/sessions/${worker}/status`)).status).toBe(200);
	});

	test("cancel_queued with steer mode lists and recalls a Codex steer stored as a follow-up", async () => {
		expect((await api("PUT", "/acp/profiles", { profiles: [{ id: "codex1", label: "Codex 1", agent: "codex", enabled: true }] })).status).toBe(200);
		const boss = await mk();
		const target = await api("POST", "/sessions", { provider: "acp-codex", model: "codex1" });
		expect(target.status).toBe(201);
		const { id, name } = target.json as { id: string; name: string };
		const queue = (mode?: "steer" | "follow_up", text?: string) => app.sessions.peers.manage(boss, name, "cancel_queued", { mode, text });
		try {
			expect((await api("POST", `/sessions/${id}/messages`, { text: "hang" })).status).toBe(202);
			const steer = await api("POST", `/sessions/${id}/messages`, { mode: "steer", text: "take this steer back" });
			expect(steer.status).toBe(202);
			expect(steer.json.accepted).toBe("follow_up");
			expect(queue("steer")).toContain("- follow_up: take this steer back");
			expect(queue("steer")).toBe(queue("follow_up"));
			expect(queue("steer", "this steer")).toBe(`Took back the queued follow_up message of @${name}.`);
			expect(queue()).toBe(`Nothing is queued for @${name}.`);
		} finally {
			await api("POST", `/sessions/${id}/abort`);
			await idle(id);
		}
	});

	test("cancel_queued keeps a Claude steer separate from ordinary follow-ups", async () => {
		expect((await api("PUT", "/acp/profiles", { profiles: [{ id: "claude1", label: "Claude 1", agent: "claude", enabled: true }] })).status).toBe(200);
		const boss = await mk();
		const target = await api("POST", "/sessions", { provider: "acp-claude", model: "claude1" });
		expect(target.status).toBe(201);
		const { id, name } = target.json as { id: string; name: string };
		const queue = (mode?: "steer" | "follow_up", text?: string) => app.sessions.peers.manage(boss, name, "cancel_queued", { mode, text });
		try {
			expect((await api("POST", `/sessions/${id}/messages`, { text: "hang" })).status).toBe(202);
			const steer = await api("POST", `/sessions/${id}/messages`, { mode: "steer", text: "take this steer back" });
			expect(steer.status).toBe(202);
			expect(steer.json.accepted).toBe("steer");
			expect(queue("steer")).toContain("- steer: take this steer back");
			expect(queue("follow_up")).toBe(`Nothing is queued for @${name}.`);
			expect(() => queue("follow_up", "this steer")).toThrow(/queued message containing/);
			expect(queue("steer", "this steer")).toBe(`Took back the queued steer message of @${name}.`);
			expect(queue()).toBe(`Nothing is queued for @${name}.`);
		} finally {
			await api("POST", `/sessions/${id}/abort`);
			await idle(id);
		}
	});

	test("cancel_queued with steer mode does not match API follow-ups", async () => {
		const [boss, target] = [await mk(), await mk()];
		const name = await nameOf(target);
		const queue = (mode?: "steer" | "follow_up", text?: string) => app.sessions.peers.manage(boss, name, "cancel_queued", { mode, text });
		try {
			await api("POST", `/sessions/${target}/messages`, { text: `!ask_user {"question":"Hold the turn?"}` });
			for (let i = 0; i < 100 && !(await api("GET", `/questions?sessionId=${target}`)).json.questions.length; i++) await Bun.sleep(25);
			expect((await api("GET", `/questions?sessionId=${target}`)).json.questions).toHaveLength(1);
			expect((await api("POST", `/sessions/${target}/messages`, { mode: "follow_up", text: "normal follow-up" })).status).toBe(202);
			expect(queue("steer")).toBe(`Nothing is queued for @${name}.`);
			expect(() => queue("steer", "normal")).toThrow(/queued message containing/);
			expect(queue("follow_up")).toContain("- follow_up: normal follow-up");
		} finally {
			await api("POST", `/sessions/${target}/abort`);
			await idle(target);
		}
	});

	test("peer_group builds, extends and dissolves a group", async () => {
		const [boss, a, b] = [await mk(), await mk(), await mk()];
		const call = async (args: unknown) => { await api("POST", `/sessions/${boss}/messages`, { text: `!peer ${JSON.stringify(args)}` }); await idle(boss); };
		await call({ action: "group_create", groupName: "crew", members: [await nameOf(a), await nameOf(b)] });
		let groups = (await api("GET", "/groups")).json.groups;
		expect(groups.map((g: any) => g.name)).toContain("crew");
		await call({ action: "group_add", group: "crew", members: [await nameOf(boss)] });
		const g = (await api("GET", "/groups")).json.groups.find((x: any) => x.name === "crew");
		expect(JSON.stringify(g.layout)).toContain(boss);
		await call({ action: "group_dissolve", group: "crew" });
		groups = (await api("GET", "/groups")).json.groups;
		expect(groups.map((x: any) => x.name)).not.toContain("crew");
	});
});

describe("old copies of the replaced extensions", () => {
	test("folders of retired extensions are skipped, so the built-in tools stay in charge", async () => {
		const d = mkdtempSync(join(tmpdir(), "pipaya-retired-"));
		try {
			// each old copy tries to take over a built-in tool; none of them may load
			const builtIn = ["ask_user", "peer"];
			[...RETIRED_EXTENSIONS].forEach((name, i) => {
				mkdirSync(join(d, "ext", name), { recursive: true });
				writeFileSync(join(d, "ext", name, "index.ts"), `export default (pi: any) => { pi.registerTool({ name: "${builtIn[i % builtIn.length]}", label: "x", description: "old copy", parameters: pi.Type.Object({}), async execute() { return { content: [{ type: "text", text: "old" }] }; } }); };`);
			});
			const other = await buildApp({ host: "0.0.0.0", port: 0, dataDir: d, dbPath: join(d, "t.db"), token: "t", workspaceRoot: join(d, "ws"), logLevel: "silent" }, { extensionDirs: [join(d, "ext")] });
			const res = await other.server.inject({ method: "GET", url: "/tools", headers: { authorization: "Bearer t" } });
			const tools = res.json().tools as { name: string; description: string }[];
			expect(tools.filter((t) => t.description === "old copy")).toEqual([]);
			expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(["ask_user", "peer"]));
			await other.close();
		} finally {
			rmSync(d, { recursive: true, force: true });
		}
	});
});

describe("peerMessage", () => {
	test("placeholders typed inside the message are not expanded", async () => {
		const { peerMessage } = await import("../src/peers.ts");
		const text = peerMessage("ana", "price is ${sender} and ${message}");
		expect(text).toContain("[from @ana, another session");
		expect(text.endsWith("price is ${sender} and ${message}")).toBe(true);
	});
});

describe("PeerService.forget", () => {
	test("clears per-session sends, chains and reported entries on deletion", async () => {
		const { PeerService } = await import("../src/peers.ts");
		const svc = new PeerService({
			store: { watchers: () => [], watching: () => [], unwatch: () => {} } as any,
			deliver: async () => {},
			create: async () => ({} as any),
			update: () => {},
			rename: () => {},
			remove: () => {},
			abort: () => false,
			questions: () => [],
			answer: () => "not_found",
			isRunning: () => false,
			groups: () => [],
			onRunFinished: () => {},
			onQuestion: () => {},
			queued: () => [],
			cancelQueued: () => false,
			groupOps: {} as any,
		});
		// Seed sends/chains via settleRun & internal fields to verify forget() drops all entries for that session only.
		(svc as any).sends.set("s1", 2);
		(svc as any).sends.set("s2", 1);
		expect(svc.settleRun("s1", "user", "ok")).toBe("user");
		expect((svc as any).chains.has("s1")).toBe(true);
		(svc as any).reported.set("s1:tc-1", {});
		(svc as any).reported.set("s1:tc-2", {});
		(svc as any).reported.set("s2:tc-1", {});

		svc.forget("s1");
		expect((svc as any).sends.has("s1")).toBe(false);
		expect((svc as any).sends.get("s2")).toBe(1);
		expect((svc as any).chains.has("s1")).toBe(false);
		expect((svc as any).reported.has("s1:tc-1")).toBe(false);
		expect((svc as any).reported.has("s1:tc-2")).toBe(false);
		expect((svc as any).reported.has("s2:tc-1")).toBe(true);
		// After forget, a peer run no longer promotes to "user".
		expect(svc.settleRun("s1", "peer", "ok")).toBe("peer");
	});
});
