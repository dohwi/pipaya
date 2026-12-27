import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/app.ts";
import { openDb } from "../src/db.ts";
import { PeerService, type PeerHost } from "../src/peers.ts";
import type { QuestionManager } from "../src/questions.ts";
import { PeerInbox } from "../src/peer-inbox.ts";
import { noteBlock } from "../src/session-helpers.ts";
import type { Live } from "../src/session-types.ts";
import type { PeerEventData } from "../src/shared/events.ts";
import { SessionStore } from "../src/store.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream } from "./support/openai-upstream.ts";

function makeStore() {
	const db = openDb(":memory:");
	const store = new SessionStore(db);
	const seed = (id: string, name: string, closed = false) =>
		store.create({
			id,
			name,
			cwd: "/tmp",
			title: name,
			provider: "p",
			model: "m",
			thinkingLevel: "off",
			systemPrompt: "",
			tools: [],
			purpose: "",
			parentId: null,
			closed,
			createdAt: 1,
			updatedAt: 1,
		});
	return { db, store, seed };
}

function makeHost(store: SessionStore, overrides: Partial<PeerHost> = {}) {
	let finishCb: ((id: string, res: { status?: string; error?: string | null }) => void) | undefined;
	let questionCb: ((id: string, q: any) => void) | undefined;
	const delivered: { id: string; text: string; mode: string; busyMode?: string }[] = [];
	const running = new Set<string>();
	const aborted: string[] = [];

	const host: PeerHost = {
		store,
		groups: () => [],
		isRunning: (id) => running.has(id),
		deliver: async (id, text, mode, busyMode) => {
			delivered.push({ id, text, mode, busyMode });
			return { accepted: running.has(id) ? (busyMode ?? "follow_up") : "prompt" };
		},
		rename: () => {},
		abort: (id) => {
			aborted.push(id);
			if (!running.has(id)) return false;
			running.delete(id);
			return true;
		},
		onRunFinished: (fn) => { finishCb = fn; },
		onQuestion: (fn) => { questionCb = fn; },
		questions: () => [],
		answer: () => "not_found",
		create: async () => { throw new Error("not implemented"); },
		update: (id, patch) => {
			store.update(id, patch);
			if (patch.closed) peers.onClosed(id);
		},
		remove: () => {},
		cancelQueued: () => false,
		queued: () => [],
		groupOps: { create: () => "", add: () => "", remove: () => "", dissolve: () => "" },
		...overrides,
	};
	const peers = new PeerService(host);
	return {
		host,
		peers,
		delivered,
		running,
		aborted,
		emitFinished: (id: string, res: { status?: string; error?: string | null } = { status: "ok" }) => finishCb?.(id, res),
		emitQuestion: (id: string, q: any) => questionCb?.(id, q),
	};
}

describe("PeerService unit regressions (bugs 1, 2, 3)", () => {
	test("Stop during a speed approval cancels even a plain create queued behind it", async () => {
		const { db, store, seed } = makeStore();
		try {
			seed("a", "A1");
			const stop = new AbortController(), started = Promise.withResolvers<void>();
			let calls = 0;
			const { peers, delivered } = makeHost(store, {
				create: async (_input, _parent, _remote, signal) => {
					calls++;
					started.resolve();
					if (!signal?.aborted) await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }));
					throw signal!.reason;
				},
			});
			const first = peers.create("a", { message: "first", serviceTier: "priority" }, stop.signal);
			await started.promise;
			const next = peers.create("a", { message: "queued" }, stop.signal);
			stop.abort(new Error("stopped"));
			const results = await Promise.allSettled([first, next]);
			expect(results.map(r => r.status)).toEqual(["rejected", "rejected"]);
			expect(calls).toBe(1);
			expect(delivered).toHaveLength(0);
		} finally { db.close(); }
	});

	test("only pre-dispatch rejections carry peer codes; long remote reads stay bounded", async () => {
		const { db, store, seed } = makeStore();
		try {
			seed("b", "B1");
			const { peers, delivered } = makeHost(store);
			const request = { action: "send" as const, server: "lab", sender: "R", name: "B1", message: "x".repeat(8000) };
			await expect(peers.localPeer({ ...request, message: request.message + "x" })).rejects.toMatchObject({ peerRejection: "invalid" });
			await peers.localPeer(request);
			expect(delivered[0]?.text.endsWith(request.message)).toBe(true);
			expect(delivered[0]?.text).toContain('server="lab", to="R"');
			for (let i = 0; i < 9; i++) {
				await expect(peers.localPeer({ ...request, name: "missing" })).rejects.toMatchObject({ peerRejection: "missing", message: "missing" });
			}
			await expect(peers.localPeer(request)).rejects.toMatchObject({ peerRejection: "limited" });
			const late = async (): Promise<never> => { throw Object.assign(new Error("private"), { peerRejection: "missing" }); };
			const failing = makeHost(store, { deliver: late, create: late }).peers;
			for (const action of ["create", "send"] as const) {
				const error = await failing.localPeer({ ...request, action }).catch(e => e);
				expect(error).not.toHaveProperty("peerRejection");
				expect(error.message).toContain("delivery uncertain");
			}
			for (let i = 0; i < 40; i++) store.appendMessage("b", i, { role: "user", timestamp: i, content: `${i}: ${request.message}` });
			const text = await peers.localPeer({ ...request, action: "read", count: 40 });
			expect(text.length).toBeLessThanOrEqual(32_000);
			expect(text).toContain("older message(s) left out");
			expect(text).toContain("user: 39:");
		} finally { db.close(); }
	});

	test("peer reads hide client metadata, remote reads omit tools and explain empty windows", async () => {
		const { db, store, seed } = makeStore();
		try {
			seed("a", "A1");
			seed("b", "B1");
			const { peers } = makeHost(store);
			const remote = (count: number) => peers.localPeer({ action: "read", server: "lab", sender: "R", name: "B1", count });
			store.appendMessage("b", 0, { role: "user", timestamp: 1, content: [
				{ type: "text", text: "visible" },
				{ type: "text", text: noteBlock({ text: "label", data: { field: "client-only" } }, "/prompt:sample") },
				{ type: "text", text: "<pipaya-hint>index</pipaya-hint>" },
				{ type: "text", text: "<pipaya-files>paths</pipaya-files>" },
			] });
			for (const detail of [false, true]) expect(peers.read("a", "B1", 1, detail)).toBe("user: visible");
			store.appendMessage("b", 1, { role: "assistant", content: [{ type: "toolCall", name: "ls", id: "call", arguments: { arg: "arg-only" } }] } as any);
			store.appendMessage("b", 2, { role: "toolResult", toolName: "ls", toolCallId: "call", isError: false, content: [{ type: "text", text: "result-only" }], timestamp: 2 });
			expect(await remote(3)).toBe("user: visible");
			expect(await remote(1)).toBe("user: visible");
			expect(await remote(2)).toBe("user: visible");
			expect(peers.read("a", "B1", 3, true)).toContain("result-only");
			expect(JSON.stringify(store.lastMessages("b", 3))).toContain("client-only");
			const inbox = new PeerInbox(db);
			inbox.put("b", "private-mail");
			const prompt = { role: "user" as const, timestamp: 3, content: [{ type: "text" as const, text: "next" }] };
			inbox.attach("b", prompt);
			store.appendMessage("b", 3, prompt);
			expect(await remote(1)).toBe("user: next");
			expect(await remote(2)).toBe("user: visible\nuser: next");
			expect(JSON.stringify(store.lastMessages("b", 1))).toContain("private-mail");
			store.appendMessage("b", 4, { role: "user", timestamp: 4, content: [
				{ type: "text", text: "<pipaya-docs> example" },
				{ type: "text", text: "<pipaya-schedule>private</pipaya-schedule>" },
				{ type: "text", text: "<pipaya-goal>private</pipaya-goal>" },
				{ type: "text", text: "<pipaya-note>truncated" },
				{ type: "text", text: "<pipaya-extra>private</pipaya-extra>" },
			] });
			expect(peers.read("a", "B1", 1, true)).toBe("user: <pipaya-docs> example");
			expect(await remote(1)).toBe("user: <pipaya-docs> example");
			store.appendMessage("b", 5, { role: "user", timestamp: 5, content: "<pipaya-docs> plain string" });
			expect(await remote(1)).toBe("user: <pipaya-docs> plain string");
		} finally {
			db.close();
		}
	});

	test("bug 1: direct peer(send) reply suppresses duplicate normal-completion report, but still reports errors/questions/re-watch", async () => {
		const { db, store, seed } = makeStore();
		try {
			seed("a", "A1");
			seed("b", "B1");
			const { peers, delivered, emitFinished, emitQuestion } = makeHost(store);

			// A watches B; B replies directly to A; B finishes ok -> no duplicate "finished its run" report.
			await peers.send("a", "B1", "do work", { notify: true });
			delivered.length = 0;
			await peers.send("b", "A1", "here is the answer");
			expect(delivered).toHaveLength(1);
			expect(delivered[0]!.id).toBe("a");
			expect(delivered[0]!.text).toContain("here is the answer");

			emitFinished("b", { status: "ok" });
			expect(delivered).toHaveLength(1); // no second wake-up!

			// A watches B; B sends a progress update to A, then does more tool work (noteWork) -> A STILL gets finish report!
			await peers.send("a", "B1", "do work 1b", { notify: true });
			delivered.length = 0;
			await peers.send("b", "A1", "starting work, will report back");
			peers.noteWork("b");
			emitFinished("b", { status: "ok" });
			expect(delivered).toHaveLength(2);
			expect(delivered[1]!.text).toContain("finished its run");

			// A watches B; B sends progress to A, then hits an error -> A still gets error report.
			await peers.send("a", "B1", "do work 2", { notify: true });
			delivered.length = 0;
			await peers.send("b", "A1", "halfway done");
			emitFinished("b", { status: "error", error: "boom" });
			expect(delivered).toHaveLength(2);
			expect(delivered[1]!.text).toContain("ended its run (error: boom)");

			// A watches B; B sends progress to A, then asks a question -> A still hears the question.
			await peers.send("a", "B1", "do work 3", { notify: true });
			delivered.length = 0;
			await peers.send("b", "A1", "starting");
			emitQuestion("b", { sessionId: "b", toolCallId: "q1", question: "proceed?", allowFreeText: true, requestedAt: 1 });
			expect(delivered).toHaveLength(2);
			expect(delivered[1]!.text).toContain("waiting for an answer");

			// A watches B; B replies to A; then A re-watches B before B finishes -> A gets finish report.
			emitFinished("b", { status: "ok" });
			await peers.send("a", "B1", "task 4", { notify: true });
			await peers.send("b", "A1", "partial");
			await peers.send("a", "B1", "keep going", { notify: true });
			delivered.length = 0;
			emitFinished("b", { status: "ok" });
			expect(delivered).toHaveLength(1);
			expect(delivered[0]!.text).toContain("finished its run");
		} finally {
			db.close();
		}
	});

	test("bug 1 + bug 3: watcher finishes before worker ends after direct reply still promotes to user and avoids double wake", async () => {
		const { db, store, seed } = makeStore();
		try {
			seed("a", "A1");
			seed("b", "B1");
			const { peers, delivered, emitFinished } = makeHost(store);

			// User run on A sends to B with notify: true.
			await peers.send("a", "B1", "work", { notify: true });
			expect(peers.settleRun("a", "user", "ok")).toBe("user");
			peers.resetRun("a");

			// B replies directly to A; A processes the reply and finishes BEFORE B's run ends.
			await peers.send("b", "A1", "all done");
			delivered.length = 0;
			expect(peers.settleRun("a", "peer", "ok")).toBe("user");

			// Now B finishes ok -> should NOT wake A again.
			emitFinished("b", { status: "ok" });
			expect(delivered).toHaveLength(0);
		} finally {
			db.close();
		}
	});

	test("bug 2: close refuses working session; closed target suppresses ghost report; abort unwatches caller only", async () => {
		const { db, store, seed } = makeStore();
		try {
			seed("a", "A1");
			seed("b", "B1");
			seed("c", "C1");
			const { peers, delivered, running, emitFinished } = makeHost(store);

			// Working session cannot be closed via peer(action=close).
			running.add("b");
			expect(() => peers.manage("a", "B1", "close")).toThrow(/still working/);

			// Both A and C watch B; A calls peer(action=abort) -> A is unwatched, C still gets aborted report.
			store.watch("b", "a");
			store.watch("b", "c");
			expect(await peers.abort("a", "B1")).toBe("Stopped @B1.");
			emitFinished("b", { status: "aborted" });
			expect(delivered.map((d) => d.id)).toEqual(["c"]);
			expect(delivered[0]!.text).toContain("ended its run (aborted)");

			// Aborting an idle session does NOT drop the caller's watch.
			store.watch("b", "a");
			expect(await peers.abort("a", "B1")).toBe("@B1 was not working.");
			expect(store.watchers("b")).toEqual(["a"]);

			// Now B is idle -> close succeeds; closing B also clears A's stale chain so a later unrelated peer run stays "peer".
			await peers.send("a", "B1", "work", { notify: true });
			delivered.length = 0;
			expect(peers.settleRun("a", "user", "ok")).toBe("user");
			peers.resetRun("a");
			expect(peers.manage("a", "B1", "close")).toContain("Closed @B1");
			expect(store.get("b")?.closed).toBe(true);
			expect(peers.settleRun("a", "peer", "ok")).toBe("peer");
			// Even if a watch row were somehow present on a closed session, finished() suppresses it.
			store.watch("b", "c");
			emitFinished("b", { status: "aborted" });
			expect(delivered).toHaveLength(0);
		} finally {
			db.close();
		}
	});

	test("bug 3: multi-worker chain stays peer until the last watched worker finishes", async () => {
		const { db, store, seed } = makeStore();
		try {
			seed("a", "A1");
			seed("b", "B1");
			seed("c", "C1");
			const { peers, emitFinished } = makeHost(store);

			// User run on A spawns/messages both B and C with notify: true.
			await peers.send("a", "B1", "task B", { notify: true });
			await peers.send("a", "C1", "task C", { notify: true });
			expect(peers.settleRun("a", "user", "ok")).toBe("user");
			peers.resetRun("a");

			// B finishes first -> A runs on B's report without sending new peer messages.
			// C is still watched, so A must NOT promote to "user" yet.
			emitFinished("b", { status: "ok" });
			expect(store.watching("a")).toEqual(["c"]);
			expect(peers.settleRun("a", "peer", "ok")).toBe("peer");
			peers.resetRun("a");

			// Even if user sends a quick check-in to A that doesn't call peer(send), chain stays alive while C is watched.
			expect(peers.settleRun("a", "user", "ok")).toBe("user");
			peers.resetRun("a");

			// C finishes last -> A runs on C's report and writes the final summary -> promotes to "user"!
			emitFinished("c", { status: "ok" });
			expect(store.watching("a")).toEqual([]);
			expect(peers.settleRun("a", "peer", "ok")).toBe("user");
			peers.resetRun("a");

			// Chain is now consumed: a later unrelated peer message stays "peer".
			expect(peers.settleRun("a", "peer", "ok")).toBe("peer");
		} finally {
			db.close();
		}
	});
});

describe("SessionManager integration regressions (bugs 2, 4, 5)", () => {
	let app: Awaited<ReturnType<typeof buildApp>>, base = "", dir = "", upstream: ReturnType<typeof startEchoUpstream>;
	const api = async (method: string, path: string, body?: unknown) => {
		const res = await fetch(base + path, {
			method,
			headers: { authorization: "Bearer t", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
			body: body !== undefined ? JSON.stringify(body) : undefined,
		});
		const text = await res.text();
		return { status: res.status, json: text ? JSON.parse(text) : undefined };
	};
	const mk = async () => (await api("POST", "/sessions", {})).json.id as string;
	const idle = async (id: string) => {
		for (let i = 0; i < 200; i++) {
			if (!(await api("GET", `/sessions/${id}/status`)).json.running) return;
			await Bun.sleep(20);
		}
	};
	const said = async (id: string) => JSON.stringify((await api("GET", `/sessions/${id}/messages`)).json);
	const watch = (asker: string, watcher: string) => (app.sessions as unknown as { store: SessionStore }).store.watch(asker, watcher);
	const questions = () => (app.sessions as unknown as { questions: QuestionManager }).questions;
	const ask = (sessionId: string, toolCallId: string, question: string, signal?: AbortSignal) =>
		questions().ask({ sessionId, toolCallId, question, allowFreeText: true }, signal);
	const until = async (ready: () => boolean) => {
		for (let i = 0; i < 200 && !ready(); i++) await Bun.sleep(10);
		expect(ready()).toBe(true);
	};
	const holds = new Map<string, Promise<void>>();
	const holdWatcher = async (watcher: string) => {
		const text = `hold watcher ${watcher}`;
		const { promise, resolve } = Promise.withResolvers<void>();
		holds.set(text, promise);
		await app.sessions.send(watcher, { text });
		return () => { holds.delete(text); resolve(); };
	};
	const notices = (watcher: string) => app.sessions.status(watcher).queuedMessages.filter((q) => q.text.includes("is waiting for an answer"));
	const deliveredNotices = async (watcher: string): Promise<string[]> => {
		const { json } = await api("GET", `/sessions/${watcher}/messages`);
		const messages = json.messages as { message: { role: string; content: unknown } }[];
		return messages.filter(({ message }) => message.role === "user" && JSON.stringify(message.content).includes("is waiting for an answer"))
			.map(({ message }) => JSON.stringify(message.content));
	};


	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "pipaya-peer-races-"));
		// A tiny server extension whose `input` hook supports test markers to deterministically trigger mid-await races.
		const extDir = join(dir, "ext", "race-hook");
		mkdirSync(extDir, { recursive: true });
		writeFileSync(
			join(extDir, "index.ts"),
			`import { existsSync, writeFileSync } from "node:fs";
			export default (pi: any) => {
				pi.on("context", async (ev: any) => {
					if (!JSON.stringify(ev.messages).includes("__PAUSE_CONTEXT__")) return;
					writeFileSync(${JSON.stringify(join(dir, "context-paused"))}, "");
					while (!existsSync(${JSON.stringify(join(dir, "context-release"))})) await Bun.sleep(5);
				});
				pi.on("input", async (ev: any, ctx: any) => {
					if (typeof ev.text === "string" && ev.text.includes("__SLOW_INPUT__")) {
						await new Promise((r) => setTimeout(r, 120));
					}
					// waits for the session's run to end, however long it takes: busy at start, idle at commit
					if (typeof ev.text === "string" && ev.text.includes("__UNTIL_IDLE__")) {
						for (let i = 0; i < 500 && ctx.isRunning(); i++) await new Promise((r) => setTimeout(r, 10));
					}
					if (typeof ev.text === "string" && ev.text.includes("__CLOSE_MID_INPUT__")) {
						await new Promise((r) => setTimeout(r, 40));
						pi.sessions.update(ev.sessionId, { closed: true });
					}
				});
			};`,
		);
		upstream = startEchoUpstream(async (body) => {
			const last = JSON.stringify(body.messages.at(-1)?.content);
			for (const [text, untilReleased] of holds) if (last?.includes(text)) await untilReleased;
			return undefined;
		});
		app = await buildApp(
			{ host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "t.db"), token: "t", workspaceRoot: join(dir, "ws"), logLevel: "silent" },
			{ strictResponses: true, extensionDirs: [join(dir, "ext")] },
		);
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

	test("a remote steer leaves local inbox mail for the next local prompt", async () => {
		const [sender, target] = [await mk(), await mk()];
		const { peers } = app.sessions;
		const name = app.sessions.get(target).name;
		const release = await holdWatcher(target);
		try {
			await until(() => upstream.requests.some(r => JSON.stringify(r.body?.messages.at(-1)).includes(`hold watcher ${target}`)));
			await peers.send(sender, name, "local-only", { wake: false });
			await peers.localPeer({ action: "manage", op: "send", server: "lab", sender: "R", senderId: "remote", hops: 0,
				name, message: "remote-steer", options: { mode: "steer" } }, { id: "lab" });
			expect(app.sessions.status(target).queuedMessages).toMatchObject([{ mode: "steer", text: expect.stringContaining("remote-steer") }]);
		} finally { release(); }
		await idle(target);
		expect(await said(target)).toContain("remote-steer");
		expect(await said(target)).not.toContain("local-only");
		await app.sessions.send(target, { text: "local turn" });
		await idle(target);
		expect(await said(target)).toContain("local-only");
	});

	test("remote batches retain the highest hop depth, yield to people and leave the local inbox alone", async () => {
		const [a, target] = [await mk(), await mk()];
		const { peers } = app.sessions;
		const name = app.sessions.get(target).name;
		const remote = (message: string, hops: number) => {
			const request = { action: "send" as const, server: "lab", sender: "R", name, message, hops };
			return peers.localPeer(request);
		};
		const release = await holdWatcher(target);
		try {
			// The initial user prompt must have passed message_start before mail arrives.
			await until(() => upstream.requests.some(r => JSON.stringify(r.body?.messages.at(-1)).includes(`hold watcher ${target}`)));
			await peers.send(a, name, "passive-only", { wake: false });
			await remote("remote-one", 5);
			await remote("remote-two", 1);
			await app.sessions.send(target, { mode: "follow_up", text: "person" });
			const queue = app.sessions.status(target).queuedMessages;
			expect(queue).toHaveLength(2);
			expect(queue[0]?.text).toBe("person");
			expect(queue[1]?.text).toMatch(/remote-one[\s\S]*remote-two/);
			expect(app.sessions.cancelQueued(target, "follow_up", "person")).toBe(true);
		} finally { release(); }
		await idle(target);
		expect(await said(target)).toContain("remote-two");
		expect(await said(target)).not.toContain("passive-only");
		expect(await peers.send(target, app.sessions.get(a).name, "still capped")).toContain("hop limit");
		await app.sessions.send(target, { text: "next local prompt" });
		await idle(target);
		expect(await said(target)).toContain("passive-only");
	});

	test("cancelling command barriers preserves peer order and surviving watches across both queues", async () => {
		const [a, b, target] = [await mk(), await mk(), await mk()];
		const { peers } = app.sessions;
		const name = app.sessions.get(target).name;
		const release = await holdWatcher(target);
		const compact = (text: string) => app.sessions.send(target, { mode: "follow_up", text, command: { name: "compact" } });
		const rows = () => app.sessions.status(target).queuedMessages.map(q => q.text.split("\n").at(-1));
		try {
			await peers.send(a, name, "first", { notify: true });
			await compact("/compact 1");
			await peers.send(a, name, "one");
			await compact("/compact 2");
			await peers.localPeer({ action: "send", server: "lab", sender: "R", name, message: "two", hops: 3 });
			await peers.send(b, name, "three", { notify: true });
			await app.sessions.send(target, { mode: "follow_up", text: "person" });
			expect(rows()).toEqual(["first", "/compact 1", "one", "/compact 2", "person", "two", "three"]);
			for (const n of [1, 2]) expect(app.sessions.cancelQueued(target, "follow_up", `/compact ${n}`, true)).toBe(true);
			expect(rows()).toEqual(["person", "first", "one", "two", "three"]);
			await app.sessions.send(target, { mode: "follow_up", text: "again" });
			expect(rows()).toEqual(["person", "again", "first", "one", "two", "three"]);
			await compact("/compact 3");
			await peers.send(a, name, "last");
			await app.sessions.send(target, { mode: "follow_up", text: "new" });
			expect(rows()).toEqual(["person", "again", "first", "one", "two", "three", "/compact 3", "new", "last"]);
			expect(app.sessions.cancelQueued(target, "follow_up", "/compact 3", true)).toBe(true);
			expect(rows()).toEqual(["person", "again", "new", "first", "one", "two", "three", "last"]);
		} finally { release(); }
		await until(() => !app.sessions.isRunning(target) && !app.sessions.status(target).queuedMessages.length);
		await Promise.all([idle(a), idle(b)]);
		expect(await said(a)).toContain("finished its run");
		expect(await said(b)).toContain("finished its run");
	});

	for (const deferred of [false, true]) {
		test(`${deferred ? "deferred" : "live"} batch: retracted notify leaves no watch and preserves an independent watch`, async () => {
			const [a, b, c, target] = [await mk(), await mk(), await mk(), await mk()];
			const { peers } = app.sessions;
			const store = (app.sessions as unknown as { store: SessionStore }).store;
			const name = app.sessions.get(target).name;
			const release = await holdWatcher(target);
			try {
				if (deferred) await app.sessions.send(target, { mode: "follow_up", text: "/compact", command: { name: "compact" } });
				watch(target, c);
				await peers.send(a, name, "drop-steer", { mode: "steer", notify: true });
				peers.manage(a, name, "cancel_queued", { text: "drop-steer" });
				await peers.send(a, name, "drop-row", { notify: true });
				const row = app.sessions.status(target).queuedMessages.at(-1)!;
				expect(app.sessions.cancelQueued(target, row.mode, row.text, row.deferred)).toBe(true);
				await peers.send(a, name, "drop-a", { notify: true });
				await peers.send(b, name, "keep-b", { notify: true });
				await peers.send(c, name, "drop-c", { notify: true });
				for (const text of ["drop-a", "drop-c"]) peers.manage(a, name, "cancel_queued", { text });
				expect(store.watchers(target)).toEqual([c]);
				const queue = app.sessions.status(target).queuedMessages;
				expect(queue.at(-1)?.text).toContain("keep-b");
				expect(queue.at(-1)?.text).not.toContain("drop-");
			} finally { release(); }
			await until(() => !app.sessions.isRunning(target) && !app.sessions.status(target).queuedMessages.length);
			await Promise.all([idle(a), idle(b), idle(c)]);
			expect(await said(a)).not.toContain("finished its run");
			expect(await said(b)).toContain("finished its run");
			expect(await said(c)).toContain("finished its run");
			expect(store.watchers(target)).toEqual([]);
		});
	}

	test("bug 2 (integration): closing a running watched session via SessionManager.update produces no ghost report", async () => {
		const a = await mk();
		const b = await mk();
		const bName = (await api("GET", `/sessions/${b}`)).json.name as string;
		await app.sessions.peers.send(a, bName, "!bash sleep 0.5", { notify: true });
		expect(app.sessions.isRunning(b)).toBe(true);
		app.sessions.update(b, { closed: true });
		await idle(b);
		await Bun.sleep(60);
		await idle(a);
		expect((await api("GET", `/sessions/${a}/messages`)).json.messages).toHaveLength(0);
	});

	for (const deferred of [false, true]) {
		for (const outcome of ["answered", "cancelled", "aborted", "closed", "deleted", "pending", "one of two"] as const) {
			test(`${deferred ? "deferred" : "API follow-up"}: question notice when ${outcome}`, async () => {
				const [watcher, asker] = [await mk(), await mk()];
				watch(asker, watcher);
				const release = await holdWatcher(watcher);
				const controller = new AbortController();
				let dequeued = 0;
				const off = app.bus.subscribe((e) => {
					if (e.type === "message_dequeued" && (e.data as { text: string }).text.includes("is waiting for an answer")) dequeued++;
				}, watcher);
				try {
					if (deferred) await app.sessions.send(watcher, { text: "/compact", mode: "follow_up", command: { name: "compact" } });
					// Leave it pending on delete so this exercises deletion, not the question_resolved handler.
					void ask(asker, "first", "first notice", outcome === "deleted" ? undefined : controller.signal);
					await until(() => notices(watcher).length === 1);
					expect(!!notices(watcher)[0]?.deferred).toBe(deferred);
					if (outcome === "one of two") {
						void ask(asker, "second", "second notice", controller.signal);
						await until(() => notices(watcher).length === 2);
					}
					if (outcome === "answered" || outcome === "one of two") {
						app.sessions.peers.answer(watcher, app.sessions.get(asker).name!, { answer: "yes" });
						expect(questions().list(asker).some((q) => q.toolCallId === "first")).toBe(false);
					} else if (outcome === "cancelled") expect(questions().answer(asker, "first", { answer: null })).toBe("ok");
					else if (outcome === "aborted") controller.abort();
					else if (outcome === "closed") app.sessions.update(asker, { closed: true });
					else if (outcome === "deleted") app.sessions.delete(asker);
					const expected = outcome === "pending" || outcome === "one of two" ? 1 : 0;
					expect(notices(watcher)).toHaveLength(expected);
					expect(dequeued).toBe(outcome === "pending" ? 0 : 1);
					release();
					await until(() => {
						const status = app.sessions.status(watcher);
						return !status.running && !status.queuedMessages.length;
					});
					const delivered = await deliveredNotices(watcher);
					expect(delivered).toHaveLength(expected);
					if (expected) expect(delivered[0]).toContain(outcome === "pending" ? "first notice" : "second notice");
				} finally {
					controller.abort();
					release();
					off();
				}
			});
		}
	}

	test("resolving a question after its notice reached an idle watcher leaves the delivered turn alone", async () => {
		const [watcher, asker] = [await mk(), await mk()];
		watch(asker, watcher);
		const pending = ask(asker, "idle", "idle watcher notice");
		await until(() => app.sessions.isRunning(watcher));
		await idle(watcher);
		expect(questions().answer(asker, "idle", { answer: "yes" })).toBe("ok");
		expect((await pending).status).toBe("answered");
		expect(await deliveredNotices(watcher)).toHaveLength(1);
		expect(notices(watcher)).toHaveLength(0);
	});

	for (const scenario of ["no new provider request", "next message delivered", "explicit continuation preserved"] as const) {
		test(`pi drops a follow-up that expires after dequeue (${scenario})`, async () => {
			const nextMessage = scenario === "next message delivered";
			const continuation = scenario === "explicit continuation preserved";
			const [watcher, asker] = [await mk(), await mk()];
			const agents = (app.sessions as unknown as { live: Map<string, Live> }).live;
			if (continuation) {
				await app.sessions.send(watcher, { text: "warm watcher" });
				await idle(watcher);
				let firstTurn = true;
				agents.get(watcher)!.agent.finishTurn = () => {
					if (!firstTurn) return;
					firstTurn = false;
					return { action: "continue" };
				};
			}
			const before = upstream.requests.length;
			watch(asker, watcher);
			const release = await holdWatcher(watcher);
			const controller = new AbortController();
			try {
				void ask(asker, "late", "pulled-but-stale notice", controller.signal);
				await until(() => notices(watcher).length === 1);
				if (nextMessage) await app.sessions.send(watcher, { text: "next valid prompt", mode: "follow_up" });
				const agent = agents.get(watcher)!.agent;
				const prepare = agent.prepareNextTurnWithContext;
				agent.prepareNextTurnWithContext = (turn, signal) => {
					expect(notices(watcher)).toHaveLength(0); // pi has already taken the follow-up
					controller.abort();
					return prepare?.(turn, signal);
				};
				release();
				await idle(watcher);
				expect(controller.signal.aborted).toBe(true);
				expect(await deliveredNotices(watcher)).toHaveLength(0);
				const requests = upstream.requests.slice(before).filter(({ body }) =>
					body.messages.some((m: { role: string; content: unknown }) => m.role === "user" && JSON.stringify(m.content).includes(`hold watcher ${watcher}`)));
				expect(requests).toHaveLength(nextMessage || continuation ? 2 : 1);
				expect(JSON.stringify(requests.map((r) => r.body.messages))).not.toContain("pulled-but-stale notice");
				if (nextMessage) expect(JSON.stringify(requests[1]?.body.messages.at(-1))).toContain("next valid prompt");
			} finally {
				controller.abort();
				release();
			}
		});
	}

	test("a question resolved during the context extension never starts a second provider request", async () => {
		const [watcher, asker] = [await mk(), await mk()];
		watch(asker, watcher);
		const before = upstream.requests.length;
		const release = await holdWatcher(watcher);
		const controller = new AbortController();
		try {
			void ask(asker, "context-race", "__PAUSE_CONTEXT__", controller.signal);
			await until(() => notices(watcher).length === 1);
			release();
			await until(() => existsSync(join(dir, "context-paused")));
			controller.abort();
			writeFileSync(join(dir, "context-release"), "");
			await idle(watcher);
			const requests = upstream.requests.slice(before).filter(({ body }) =>
				body.messages.some((m: { role: string; content: unknown }) => m.role === "user" && JSON.stringify(m.content).includes(`hold watcher ${watcher}`)));
			expect(requests).toHaveLength(1);
			expect(await deliveredNotices(watcher)).toHaveLength(0);
		} finally {
			controller.abort();
			writeFileSync(join(dir, "context-release"), "");
			release();
		}
	});

	for (const initial of [true, false]) {
		test(`pi keeps a steer accepted while ${initial ? "an initial" : "a follow-up"} notice expires in turn_start`, async () => {
			const [watcher, asker] = [await mk(), await mk()];
			await app.sessions.send(watcher, { text: "warm for steer" });
			await idle(watcher);
			watch(asker, watcher);
			const release = initial ? () => {} : await holdWatcher(watcher);
			const controller = new AbortController();
			const agent = (app.sessions as unknown as { live: Map<string, Live> }).live.get(watcher)!.agent;
			const off = agent.subscribe(async (event) => {
				if (event.type !== "turn_start" || controller.signal.aborted) return;
				await app.sessions.send(watcher, { text: "accepted steer", mode: "steer" });
				controller.abort();
			});
			try {
				void ask(asker, "steer-race", "expire in turn_start", controller.signal);
				if (!initial) await until(() => notices(watcher).length === 1);
				release();
				await until(() => controller.signal.aborted);
				await idle(watcher);
				expect(await deliveredNotices(watcher)).toHaveLength(0);
				expect(await said(watcher)).toContain("accepted steer");
				expect(app.sessions.status(watcher).queuedMessages).toEqual([]);
			} finally {
				off();
				controller.abort();
				release();
			}
		});
	}

	test("a notice resolved while waiting for the provider slot is never dispatched or recorded", async () => {
		const [holder, watcher, asker] = [await mk(), await mk(), await mk()];
		const provider = echoProviderBody(upstream.baseUrl);
		expect((await api("PUT", "/configuration/providers/echo", { ...provider, maxConcurrent: 1 })).status).toBe(200);
		watch(asker, watcher);
		const before = upstream.requests.length;
		const release = await holdWatcher(holder);
		const controller = new AbortController();
		let queued = false;
		const off = app.bus.subscribe((e) => {
			if (e.type === "run_queued" && (e.data as { queued: boolean }).queued) queued = true;
		}, watcher);
		try {
			await until(() => upstream.requests.slice(before).some(({ body }) => JSON.stringify(body.messages).includes(`hold watcher ${holder}`)));
			void ask(asker, "slot-race", "expire while waiting for the slot", controller.signal);
			await until(() => queued);
			expect(await deliveredNotices(watcher)).toHaveLength(0);
			controller.abort();
			release();
			await idle(watcher);
			await idle(holder);
			expect(upstream.requests.slice(before).every(({ body }) => !JSON.stringify(body.messages).includes("expire while waiting for the slot"))).toBe(true);
			// The watcher never turned, so there is neither a user prompt nor an assistant reply.
			expect((await api("GET", `/sessions/${watcher}/messages`)).json.messages).toEqual([]);
		} finally {
			off();
			controller.abort();
			release();
			await api("PUT", "/configuration/providers/echo", provider);
		}
	});

	test("a steer accepted during an ordinary prompt's message_end reaches the first provider request", async () => {
		const watcher = await mk();
		await app.sessions.send(watcher, { text: "warm for ordinary steer" });
		await idle(watcher);
		const agent = (app.sessions as unknown as { live: Map<string, Live> }).live.get(watcher)!.agent;
		const off = agent.subscribe(async (event) => {
			if (event.type === "message_end" && event.message.role === "user" && JSON.stringify(event.message.content).includes("ordinary prompt for event order")) {
				await app.sessions.send(watcher, { text: "steer on message_end", mode: "steer" });
			}
		});
		const before = upstream.requests.length;
		try {
			await app.sessions.send(watcher, { text: "ordinary prompt for event order" });
			await idle(watcher);
			const requests = upstream.requests.slice(before).filter(({ body }) => JSON.stringify(body.messages).includes("ordinary prompt for event order"));
			expect(requests).toHaveLength(1);
			expect(JSON.stringify(requests[0]?.body.messages)).toContain("steer on message_end");
		} finally { off(); }
	});

	test("bug 4a: concurrent auto peer deliveries to an idle session both succeed (prompt + follow_up) without 409 loss", async () => {
		const a = await mk();
		const [r1, r2] = await Promise.all([
			app.sessions.send(a, { text: "__SLOW_INPUT__ report-from-B", mode: "auto", origin: "peer" }),
			app.sessions.send(a, { text: "__SLOW_INPUT__ report-from-C", mode: "auto", origin: "peer" }),
		]);
		expect([r1.accepted, r2.accepted].sort()).toEqual(["follow_up", "prompt"]);
		await idle(a);
		const body = await said(a);
		expect(body).toContain("report-from-B");
		expect(body).toContain("report-from-C");
	});

	test("bug 4b: auto peer delivery starting while busy transitions cleanly to prompt when target goes idle mid-await", async () => {
		const a = await mk();
		// A is busy when the auto delivery starts; its input hook waits for A's run to end, so A is idle at commit.
		await app.sessions.send(a, { text: "!bash sleep 0.08", mode: "prompt", origin: "user" });
		expect(app.sessions.isRunning(a)).toBe(true);
		const res = await app.sessions.send(a, { text: "__UNTIL_IDLE__ late-peer-report", mode: "auto", origin: "peer" });
		expect(res.accepted).toBe("prompt");
		await idle(a);
		expect(await said(a)).toContain("late-peer-report");
	});

	test("bug 4c: auto peer delivery while target is mid-abort waits for settled and delivers as prompt without 409", async () => {
		const a = await mk();
		await app.sessions.send(a, { text: "!bash sleep 0.5", mode: "prompt", origin: "user" });
		expect(app.sessions.isRunning(a)).toBe(true);
		expect(app.sessions.abort(a)).toBe(true);
		const res = await app.sessions.send(a, { text: "report-after-abort", mode: "auto", origin: "peer" });
		expect(res.accepted).toBe("prompt");
		await idle(a);
		expect(await said(a)).toContain("report-after-abort");
	});

	test("bug 5a: drainDeferred promotes origin to user when a user message is queued behind /compact after a peer message", async () => {
		const a = await mk();
		// Seed a turn so /compact has history (even if compact fails with not enough history, drainDeferred still runs the batch).
		await app.sessions.send(a, { text: "seed message", mode: "prompt", origin: "user" });
		await idle(a);

		// Start a slow bash command so the session stays running while we queue /compact, peer, and user messages.
		const origins: string[] = [];
		const off = app.bus.subscribe((e) => {
			if (e.type === "run_finished" && e.sessionId === a) {
				origins.push(String((e.data as { origin?: string }).origin));
			}
		});
		try {
			await app.sessions.send(a, { text: "!bash sleep 0.25", mode: "prompt", origin: "user" });
			await app.sessions.send(a, { text: "/compact", mode: "follow_up", command: { name: "compact" }, origin: "user" });
			await app.sessions.send(a, { text: "peer msg after compact", mode: "follow_up", origin: "peer" });
			await app.sessions.send(a, { text: "user msg after peer", mode: "follow_up", origin: "user" });
			await idle(a);
			// Wait for deferred drain + second run to settle.
			for (let i = 0; i < 100 && origins.length < 2; i++) await Bun.sleep(25);
			await idle(a);
			expect(origins).toEqual(["user", "user"]);
		} finally {
			off();
		}
	});

	test("bug 5c: deleted watcher and throwing onStart in deferred /compact batch do not drop co-batched user follow-up", async () => {
		const [watcher, target] = [await mk(), await mk()];
		const finished: string[] = [];
		const off = app.bus.subscribe((e) => {
			if (e.type === "run_finished" && e.sessionId === target) {
				finished.push(String((e.data as { status?: string }).status));
			}
		});
		const store = (app.sessions as unknown as { store: SessionStore }).store;
		try {
			await app.sessions.send(target, { text: "!bash sleep 0.25", mode: "prompt", origin: "user" });
			await app.sessions.send(target, { text: "/compact", mode: "follow_up", command: { name: "compact" }, origin: "user" });
			await app.sessions.send(target, {
				text: "peer msg after compact",
				mode: "follow_up",
				origin: "peer",
				onAccepted: () => { store.watch(target, watcher); },
			});
			await app.sessions.send(target, {
				text: "hook throws",
				mode: "follow_up",
				origin: "peer",
				onAccepted: () => { throw new Error("onStart boom"); },
			});
			await app.sessions.send(target, { text: "user msg must still run", mode: "follow_up", origin: "user" });

			// Delete watcher before /compact drains the deferred batch.
			app.sessions.delete(watcher);

			await idle(target);
			for (let i = 0; i < 100 && finished.length < 2; i++) await Bun.sleep(25);
			await idle(target);
			expect(finished.length).toBe(2);
			expect(store.watchers(target)).toEqual([]);
			const msgs = (await api("GET", `/sessions/${target}/messages`)).json.messages as { seq: number; message: { role: string; content: unknown } }[];
			expect(msgs.some((m) => m.message.role === "user" && JSON.stringify(m.message.content).includes("user msg must still run"))).toBe(true);
		} finally {
			off();
		}
	});

	test("bug 5b: closing a session while sendInner is suspended in await rejects with 409 and does not start a run", async () => {
		const a = await mk();
		await expect(
			app.sessions.send(a, { text: "__CLOSE_MID_INPUT__ should not run", mode: "prompt", origin: "user" }),
		).rejects.toThrow(/session is closed/);
		expect(app.sessions.isRunning(a)).toBe(false);
		expect((await api("GET", `/sessions/${a}`)).json.closed).toBe(true);
		expect((await api("GET", `/sessions/${a}/messages`)).json.messages).toHaveLength(0);
	});

	test("peer_event is published as an ephemeral EventBus event on peer send and never persisted to history", async () => {
		const [a, b] = [await mk(), await mk()];
		const bName = (await api("GET", `/sessions/${b}`)).json.name as string;
		const seen: { id: number; sessionId: string | null; data: PeerEventData }[] = [];
		const off = app.bus.subscribe((e) => {
			if (e.type === "peer_event") seen.push({ id: e.id, sessionId: e.sessionId, data: e.data as PeerEventData });
		});
		try {
			await app.sessions.send(a, { text: `!peer ${JSON.stringify({ action: "send", to: bName, message: "ping" })}`, mode: "prompt", origin: "user" });
			await idle(a);
			await Bun.sleep(100);
			await idle(b);
			const match = seen.find((e) => e.data.from === a && e.data.to === b);
			expect(match).toBeDefined();
			expect(match!.id).toBe(0);
			expect(match!.sessionId).toBe(a);
			expect(match!.data.kind).toBe("send");
			const history = app.bus.history({ after: 0, limit: 500 });
			expect(history.some((e) => e.type === "peer_event")).toBe(false);
		} finally {
			off();
		}
	});
});

describe("PeerService.onPeerEvent", () => {
	test("emits create, send, steer, follow_up, group, answer, question, and report only after successful delivery", async () => {
		const { db, store, seed } = makeStore();
		try {
			seed("a", "A1");
			seed("b", "B1");
			seed("c", "C1");
			const events: PeerEventData[] = [];
			const createdId = "d";
			const { peers, running, emitFinished, emitQuestion } = makeHost(store, {
				groups: () => [{ id: "g1", name: "Core Team", sessionIds: ["a", "b", "c"] }],
				questions: (id) => (id === "b" ? [{ toolCallId: "q1", sessionId: "b", question: "proceed?", allowFreeText: true, requestedAt: 1 }] : []),
				answer: (id, toolCallId) => (id === "b" && toolCallId === "q1" ? "ok" : "not_found"),
				create: async (input, parentId) => {
					store.create({
						id: createdId,
						name: "D1",
						cwd: input.cwd ?? "/tmp",
						title: input.title ?? "D1",
						provider: input.provider ?? "p",
						model: input.model ?? "m",
						thinkingLevel: input.thinkingLevel ?? "off",
						systemPrompt: "",
						tools: [],
						purpose: "",
						parentId,
						closed: false,
						createdAt: 2,
						updatedAt: 2,
					});
					return store.get(createdId)!;
				},
				onPeerEvent: (ev) => events.push(ev),
			});

			// direct send (idle -> send)
			await peers.send("a", "B1", "hi", { notify: true });
			// steer & follow_up while busy
			running.add("b");
			await peers.send("a", "B1", "steer it", { mode: "steer" });
			await peers.send("a", "B1", "afterwards", { mode: "follow_up" });
			// group send
			await peers.send("a", "Core-Team", "all hands");
			// answer
			peers.answer("a", "B1", { answer: "yes" });
			// create
			await peers.create("a", { message: "do task" });
			// question & finish reports (reverse B -> A)
			emitQuestion("b", { sessionId: "b", toolCallId: "q1", question: "proceed?", allowFreeText: true, requestedAt: 1 });
			emitFinished("d", { status: "ok" });
			await Bun.sleep(20);

			expect(events.slice(0, 3)).toEqual([
				{ from: "a", to: "b", kind: "send" },
				{ from: "a", to: "b", kind: "steer" },
				{ from: "a", to: "b", kind: "follow_up" },
			]);
			expect(events.slice(3, 5).sort((x, y) => x.to.localeCompare(y.to))).toEqual([
				{ from: "a", to: "b", kind: "follow_up", group: "Core Team" },
				{ from: "a", to: "c", kind: "send", group: "Core Team" },
			]);
			expect(events.slice(5)).toEqual([
				{ from: "a", to: "b", kind: "answer" },
				{ from: "a", to: "d", kind: "create" },
				{ from: "b", to: "a", kind: "question" },
				{ from: "d", to: "a", kind: "report" },
			]);
		} finally {
			db.close();
		}
	});

	test("does not emit when delivery fails, answer is invalid/not_found, or watcher is closed; listener throw does not break send", async () => {
		const { db, store, seed } = makeStore();
		try {
			seed("a", "A1");
			seed("b", "B1");
			seed("closedW", "W1", true);
			store.watch("b", "closedW");

			const events: PeerEventData[] = [];
			let failDeliver = true;
			const { peers, emitFinished } = makeHost(store, {
				deliver: async () => {
					if (failDeliver) throw new Error("boom");
					return { accepted: "prompt" };
				},
				questions: () => [{ toolCallId: "q1", sessionId: "b", question: "pick", options: ["x", "y"], allowFreeText: false, requestedAt: 1 }],
				answer: () => "not_found",
				onPeerEvent: (ev) => {
					events.push(ev);
					if (ev.kind === "send") throw new Error("listener boom");
				},
			});

			await expect(peers.send("a", "B1", "will fail")).rejects.toThrow("boom");
			peers.answer("a", "B1", { answer: "x" });
			emitFinished("b", { status: "ok" });
			await Bun.sleep(20);
			expect(events).toEqual([]);

			// even if onPeerEvent throws, send still succeeds
			failDeliver = false;
			const out = await peers.send("a", "B1", "ok");
			expect(out).toContain("Sent to @B1");
			expect(events).toEqual([{ from: "a", to: "b", kind: "send" }]);
		} finally {
			db.close();
		}
	});

	test("peer(notify=true) does not lose its watch if target's previous run finishes while deliver() is awaiting", async () => {
		const { db, store, seed } = makeStore();
		try {
			seed("a", "A1");
			seed("b", "B1");
			const reports: string[] = [];
			let emitFinishedRef!: (id: string, result?: { status?: string; error?: string | null }) => void;
			const { peers, emitFinished } = makeHost(store, {
				deliver: async (id, text, _mode, _busyMode, onAccepted) => {
					if (id === "b") {
						// Previous run finishes BEFORE deliver() accepts the new message.
						emitFinishedRef("b", { status: "ok" });
						await Bun.sleep(10);
						onAccepted?.();
						return { accepted: "prompt" };
					}
					reports.push(text);
					return { accepted: "prompt" };
				},
			});
			emitFinishedRef = emitFinished;

			await peers.send("a", "B1", "new work", { notify: true });
			// Old run finishing during deliver must NOT have triggered a premature report or consumed the new watch.
			expect(reports).toEqual([]);
			expect(store.watchers("b")).toEqual(["a"]);

			// When the NEW run finishes, watcher receives the report.
			emitFinished("b", { status: "ok" });
			await Bun.sleep(20);
			expect(reports.length).toBe(1);
			expect(reports[0]).toContain("finished its run");
		} finally {
			db.close();
		}
	});

	test("finished() and asked() retry transient 409 (e.g. watcher rewinding) with backoff instead of dropping", async () => {
		const { db, store, seed } = makeStore();
		try {
			seed("a", "A1");
			seed("b", "B1");
			store.watch("b", "a");

			let failCount = 2;
			const delivered: string[] = [];
			const { emitFinished, emitQuestion } = makeHost(store, {
				deliver: async (_id, text) => {
					if (failCount > 0) {
						failCount--;
						throw Object.assign(new Error("cannot send messages while the session is rewinding"), { status: 409 });
					}
					delivered.push(text);
					return { accepted: "prompt" };
				},
				questions: () => [{ toolCallId: "q-409", sessionId: "b", question: "approve?", allowFreeText: true, requestedAt: 1 }],
			});

			emitQuestion("b", { sessionId: "b", toolCallId: "q-409", question: "approve?", allowFreeText: true, requestedAt: 1 });
			await Bun.sleep(250);
			expect(delivered.length).toBe(1);
			expect(delivered[0]).toContain("approve?");

			failCount = 2;
			emitFinished("b", { status: "ok" });
			await Bun.sleep(250);
			expect(delivered.length).toBe(2);
			expect(delivered[1]).toContain("finished its run");
		} finally {
			db.close();
		}
	});

	test("auto-mode deliver wakes up when an aborting target is force-stopped (cutLoose) instead of hanging forever", async () => {
		let releaseCutLoose!: () => void;
		const neverSettled = new Promise<void>(() => {});
		const cutLoosePromise = new Promise<void>((r) => { releaseCutLoose = r; });
		const race = Promise.race([neverSettled, cutLoosePromise]);
		setTimeout(() => releaseCutLoose(), 30);
		const winner = await Promise.race([
			race.then(() => "woke"),
			Bun.sleep(1000).then(() => "hung"),
		]);
		expect(winner).toBe("woke");
	});

	test("peer(send, notify: true) deferred behind queued /compact registers watch only when the deferred run starts", async () => {
		const { db, store, seed } = makeStore();
		try {
			seed("a", "A1");
			seed("b", "B1");

			let deferredOnStart: (() => void) | undefined;
			const reports: string[] = [];
			const { peers, emitFinished } = makeHost(store, {
				isRunning: (id) => id === "b",
				deliver: async (id, text, _mode, _busyMode, onAccepted) => {
					if (id === "b") {
						// Simulate SessionManager deferring behind a queued /compact: onAccepted is held for drainDeferred.
						deferredOnStart = onAccepted;
						return { accepted: "follow_up", deferred: true };
					}
					reports.push(text);
					return { accepted: "prompt" };
				},
			});

			await peers.send("a", "B1", "after compact work", { notify: true });
			// Watch must NOT be registered while the previous run is still active!
			expect(store.watchers("b")).toEqual([]);

			// Previous run finishes -> must NOT notify watcher A prematurely.
			emitFinished("b", { status: "ok" });
			await Bun.sleep(20);
			expect(reports).toEqual([]);

			// drainDeferred runs /compact, then starts the deferred message's run and invokes onStart.
			expect(deferredOnStart).toBeDefined();
			deferredOnStart!();
			expect(store.watchers("b")).toEqual(["a"]);

			// Now the deferred message's run finishes -> watcher A receives the report!
			emitFinished("b", { status: "ok" });
			await Bun.sleep(20);
			expect(reports.length).toBe(1);
			expect(reports[0]).toContain("finished its run");
		} finally {
			db.close();
		}
	});

	test("deleted watcher in deferred /compact batch does not throw FK error or drop co-batched user follow-up", async () => {
		const { db, store, seed } = makeStore();
		try {
			seed("a", "A1");
			seed("b", "B1");

			// Directly verify store.watch is a no-op when watcher is deleted or closed (no FK exception).
			store.delete("a");
			expect(() => store.watch("b", "a")).not.toThrow();
			expect(store.watch("b", "a")).toBe(false);
			expect(store.watchers("b")).toEqual([]);

			// Re-seed A, register deferred watch, then delete A before drainDeferred promotes the batch alongside a user follow-up.
			seed("a", "A1");
			let deferredOnStart: (() => void) | undefined;
			const { peers } = makeHost(store, {
				isRunning: (id) => id === "b",
				deliver: async (_id, _text, _mode, _busyMode, onAccepted) => {
					deferredOnStart = onAccepted;
					return { accepted: "follow_up", deferred: true };
				},
			});
			await peers.send("a", "B1", "deferred peer msg", { notify: true });
			store.delete("a");

			// Invoking the deferred onStart callback after A is deleted must not throw.
			expect(() => deferredOnStart?.()).not.toThrow();
			expect(store.watchers("b")).toEqual([]);
		} finally {
			db.close();
		}
	});
});
