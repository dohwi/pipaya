import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compileModule } from "svelte/compiler";
import ts from "typescript";
import type * as ChatModule from "../src/lib/chat.svelte";
import type { Api } from "../src/lib/api";

let ChatState: typeof ChatModule.ChatState;
let dir: string;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "pipaya-chat-ckpt-"));
	const build = await Bun.build({
		entrypoints: [resolve("src/lib/chat.svelte.ts")],
		target: "bun",
		plugins: [
			{
				name: "runes",
				setup(builder) {
					builder.onLoad({ filter: /\.svelte\.ts$/ }, async ({ path }) => {
						const source = ts.transpileModule(await Bun.file(path).text(), {
							compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
						}).outputText;
						return { contents: compileModule(source, { filename: path, generate: "client" }).js.code, loader: "js" };
					});
				},
			},
		],
	});
	if (!build.success) throw new Error(build.logs.join("\n"));
	const file = join(dir, "chat.mjs");
	await writeFile(file, await build.outputs[0]!.text());
	({ ChatState } = await import(file));
});

afterAll(async () => {
	if (dir) await rm(dir, { recursive: true, force: true });
});

describe("ChatState file checkpoints & rewind", () => {
	test("loadCheckpoints indexes turns by turnSeq and session_rewound truncates transcript", async () => {
		let checkpointCalls = 0;
		const turnsByCall = [
			[
				{ turnSeq: 0, fileCount: 1, createdAt: 1000, files: [{ relPath: "a.ts", action: "restore" as const, skippedReason: null }] },
				{ turnSeq: 2, fileCount: 1, createdAt: 2000, files: [{ relPath: "b.ts", action: "delete" as const, skippedReason: null }] },
			],
			[
				{ turnSeq: 0, fileCount: 1, createdAt: 1000, files: [{ relPath: "a.ts", action: "restore" as const, skippedReason: null }] },
			],
		];

		const fakeApi = {
			sessionCheckpoints: async () => ({ turns: turnsByCall[Math.min(checkpointCalls++, turnsByCall.length - 1)]! }),
		} as unknown as Api;

		const chat = new ChatState("sess-1", fakeApi);
		chat.items = [
			{ kind: "user", key: "u0", seq: 0, text: "first", images: [], ts: 1000 },
			{ kind: "assistant", key: "a1", seq: 1, blocks: [{ type: "text", text: "ok1" }], ts: 1001 },
			{ kind: "user", key: "u2", seq: 2, text: "second", images: [], ts: 2000 },
			{ kind: "assistant", key: "a3", seq: 3, blocks: [{ type: "text", text: "ok2" }], ts: 2001 },
		];
		chat.lastSeq = 3;

		await chat.loadCheckpoints();
		expect(Object.keys(chat.checkpoints).map(Number).sort()).toEqual([0, 2]);
		expect(chat.checkpoints[2]?.files[0]?.relPath).toBe("b.ts");

		// Apply session_rewound event with truncatedFromSeq = 2
		chat.apply({
			id: 1,
			sessionId: "sess-1",
			type: "session_rewound",
			ts: 3000,
			data: { turnSeq: 2, mode: "files_and_chat", restored: [], deleted: ["b.ts"], truncatedFromSeq: 2 },
		});

		// Transcript trimmed to seq < 2
		expect(chat.items.map((i) => (i.kind === "user" || i.kind === "assistant" ? i.seq : null))).toEqual([0, 1]);
		expect(chat.lastSeq).toBe(1);

		// Wait a microtask for loadCheckpoints triggered by session_rewound
		await new Promise((r) => setTimeout(r, 10));
		expect(Object.keys(chat.checkpoints).map(Number)).toEqual([0]);
	});

	test("rollbackToSeq with rewindId is idempotent so a late HTTP response cannot wipe newer messages", async () => {
		const fakeApi = {
			sessionCheckpoints: async () => ({ turns: [] }),
		} as unknown as Api;

		const chat = new ChatState("sess-2", fakeApi);
		chat.items = [
			{ kind: "user", key: "u0", seq: 0, text: "first", images: [], ts: 1000 },
			{ kind: "assistant", key: "a1", seq: 1, blocks: [{ type: "text", text: "ok1" }], ts: 1001 },
			{ kind: "user", key: "u2", seq: 2, text: "old second", images: [], ts: 2000 },
		];
		chat.lastSeq = 2;

		// 1. SSE session_rewound arrives first with rewindId = "rw-123"
		chat.apply({
			id: 10,
			sessionId: "sess-2",
			type: "session_rewound",
			ts: 3000,
			data: { rewindId: "rw-123", turnSeq: 2, mode: "files_and_chat", restored: [], deleted: [], truncatedFromSeq: 2 },
		});
		expect(chat.items.map((i) => (i.kind === "user" || i.kind === "assistant" ? i.seq : null))).toEqual([0, 1]);

		// 2. User immediately sends a new message (seq 2) before the HTTP rewind response returns
		chat.items.push({ kind: "user", key: "u2-new", seq: 2, text: "new second", images: [], ts: 3100 });
		chat.lastSeq = 2;

		// 3. Late HTTP rewind response arrives and calls rollbackToSeq(2, "rw-123") -> must be a no-op!
		const appliedAgain = chat.rollbackToSeq(2, "rw-123");
		expect(appliedAgain).toBe(false);
		expect(chat.items.length).toBe(3);
		expect(chat.items[2]?.kind === "user" && chat.items[2].text).toBe("new second");
	});

	test("rollbackToSeq invalidates in-flight earlier-page prefetch so stale pages are discarded", async () => {
		let resolveEarlier!: (msgs: unknown[]) => void;
		const earlierPromise = new Promise<unknown[]>((r) => {
			resolveEarlier = r;
		});
		const fakeApi = {
			sessionCheckpoints: async () => ({ turns: [] }),
			tailMessages: () => earlierPromise,
		} as unknown as Api;

		const chat = new ChatState("sess-3", fakeApi);
		chat.items = [
			{ kind: "user", key: "u4", seq: 4, text: "m4", images: [], ts: 4000 },
			{ kind: "user", key: "u5", seq: 5, text: "m5", images: [], ts: 5000 },
		];
		chat.hasEarlier = true;
		(chat as unknown as { firstSeq: number }).firstSeq = 4;
		chat.lastSeq = 5;

		// Start loading earlier page (in-flight)
		const loadPromise = chat.loadEarlier();
		const revBefore = chat.earlierRevision;

		// Rewind truncates from seq 4 before loadEarlier resolves
		chat.rollbackToSeq(4, "rw-456");
		expect(chat.earlierRevision).toBeGreaterThan(revBefore);

		// Now resolve the stale earlier page — it must be ignored because earlierToken was bumped
		resolveEarlier([{ seq: 2, role: "user", createdAt: 2000, message: { role: "user", content: "stale", timestamp: 2000 } }]);
		await loadPromise;
		expect(chat.items.length).toBe(0);
	});

	test("rollbackToSeq during an in-flight load() does not break load()'s syncing/buffer drain", async () => {
		let resolveTail!: (msgs: unknown[]) => void;
		const tailPromise = new Promise<unknown[]>((r) => {
			resolveTail = r;
		});
		const fakeApi = {
			sessionCheckpoints: async () => ({ turns: [] }),
			tailMessages: () => tailPromise,
			getSession: async () => ({
				status: { running: false, pendingToolCalls: [], pendingQuestions: 0, streamingMessage: null, queuedMessages: [] },
				usage: null,
				context: null,
				compaction: null,
			}),
			questions: async () => [],
			serverExtensionEntries: async () => [],
		} as unknown as Api;

		const chat = new ChatState("sess-load-race", fakeApi);
		const loadPromise = chat.load();

		// While load() is still awaiting tailMessages, a late HTTP rewind response calls rollbackToSeq().
		chat.rollbackToSeq(2, "rw-during-load");

		// A live SSE event arrives while load() is syncing — it gets buffered until load() finishes.
		chat.apply({
			id: 50,
			sessionId: "sess-load-race",
			type: "run_started",
			ts: 5000,
			data: {},
		});

		resolveTail([
			{ seq: 0, role: "user", createdAt: 1000, message: { role: "user", content: "hi", timestamp: 1000 } },
			{ seq: 1, role: "assistant", createdAt: 1001, message: { role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 1001 } },
		]);
		await loadPromise;

		// load() must have exited syncing and drained the buffered run_started event!
		expect(chat.ready).toBe(true);
		expect(chat.running).toBe(true);
		// Subsequent live events must apply immediately (not stuck in buffer).
		chat.apply({
			id: 51,
			sessionId: "sess-load-race",
			type: "run_finished",
			ts: 5100,
			data: { status: "ok" },
		});
		expect(chat.running).toBe(false);
	});

	test("HTTP rollbackToSeq during load() defers into buffer so stale tail is truncated and reused seq is preserved", async () => {
		let resolveSession!: (detail: unknown) => void;
		const sessionPromise = new Promise<unknown>((r) => {
			resolveSession = r;
		});
		const oldTail = [
			{ seq: 0, role: "user", createdAt: 1000, message: { role: "user", content: "turn 0", timestamp: 1000 } },
			{ seq: 1, role: "assistant", createdAt: 1001, message: { role: "assistant", content: [{ type: "text", text: "reply 0" }], timestamp: 1001 } },
			{ seq: 2, role: "user", createdAt: 2000, message: { role: "user", content: "turn 2 OLD", timestamp: 2000 } },
			{ seq: 3, role: "assistant", createdAt: 2001, message: { role: "assistant", content: [{ type: "text", text: "reply 2 OLD" }], timestamp: 2001 } },
		];
		const fakeApi = {
			sessionCheckpoints: async () => ({ turns: [] }),
			tailMessages: async () => oldTail,
			getSession: () => sessionPromise,
			questions: async () => [],
			serverExtensionEntries: async () => [],
		} as unknown as Api;

		const chat = new ChatState("sess-load-http-sse-race", fakeApi);
		const loadPromise = chat.load();
		// Let tailMessages resolve while getSession is still pending.
		await Promise.resolve();

		// 1. SSE session_rewound arrives while load() is syncing -> buffered.
		chat.apply({
			id: 100,
			sessionId: "sess-load-http-sse-race",
			type: "session_rewound",
			ts: 3000,
			data: { rewindId: "rw-race-1", truncatedFromSeq: 2 },
		});
		// 2. A new turn reuses seq 2 while load() is still syncing -> buffered.
		chat.apply({
			id: 101,
			sessionId: "sess-load-http-sse-race",
			type: "message_end",
			ts: 3001,
			data: { seq: 2, message: { role: "user", content: "turn 2 NEW", timestamp: 3001 } },
		});
		// 3. HTTP executeRewind resolves and calls rollbackToSeq with the same rewindId.
		chat.rollbackToSeq(2, "rw-race-1");

		// Now getSession finishes and load() installs oldTail then drains the buffer.
		resolveSession({
			status: { running: false, pendingToolCalls: [], pendingQuestions: 0, streamingMessage: null, queuedMessages: [] },
			usage: null,
			context: null,
			compaction: null,
		});
		await loadPromise;

		// Old turns 2 & 3 must be gone, and the new turn at reused seq 2 must be present!
		const users = chat.items.filter((i) => i.kind === "user");
		expect(users.map((u) => ({ seq: u.seq, text: u.text }))).toEqual([
			{ seq: 0, text: "turn 0" },
			{ seq: 2, text: "turn 2 NEW" },
		]);
		expect(chat.items.filter((i) => i.kind === "assistant")).toHaveLength(1);
		expect(chat.lastSeq).toBe(2);
	});

	test("stale loadEarlier rejection/completion does not clobber newer loadEarlier state", async () => {
		let rejectFirst!: (err: Error) => void;
		let resolveSecond!: (msgs: unknown[]) => void;
		let call = 0;
		const fakeApi = {
			sessionCheckpoints: async () => ({ turns: [] }),
			tailMessages: () => {
				call++;
				if (call === 1) {
					return new Promise<unknown[]>((_res, rej) => {
						rejectFirst = rej;
					});
				}
				return new Promise<unknown[]>((res) => {
					resolveSecond = res;
				});
			},
		} as unknown as Api;

		const chat = new ChatState("sess-earlier-guard", fakeApi);
		chat.items = [
			{ kind: "user", key: "u4", seq: 4, text: "m4", images: [], ts: 4000 },
			{ kind: "user", key: "u5", seq: 5, text: "m5", images: [], ts: 5000 },
		];
		chat.hasEarlier = true;
		(chat as unknown as { firstSeq: number }).firstSeq = 4;
		chat.lastSeq = 5;

		const firstLoad = chat.loadEarlier();
		expect(chat.loadingEarlier).toBe(true);

		// Rollback invalidates the first loadEarlier and resets loadingEarlier
		chat.rollbackToSeq(5, "rw-earlier-1");
		expect(chat.loadingEarlier).toBe(false);

		// Start a second loadEarlier before the first settles
		const secondLoad = chat.loadEarlier();
		expect(chat.loadingEarlier).toBe(true);

		// First (stale) loadEarlier rejects — must NOT set earlierFailed or flip loadingEarlier to false
		rejectFirst(new Error("offline"));
		await firstLoad;
		expect(chat.earlierFailed).toBe(false);
		expect(chat.loadingEarlier).toBe(true);

		// Now second loadEarlier resolves cleanly
		resolveSecond([{ seq: 2, role: "user", createdAt: 2000, message: { role: "user", content: "m2", timestamp: 2000 } }]);
		await secondLoad;
		expect(chat.loadingEarlier).toBe(false);
		expect(chat.items.map((i) => (i.kind === "user" ? i.seq : null))).toEqual([2, 4]);
	});
});
