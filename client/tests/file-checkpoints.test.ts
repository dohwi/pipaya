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

		// Now resolve the stale earlier page — it must be ignored because token was bumped
		resolveEarlier([{ seq: 2, role: "user", createdAt: 2000, message: { role: "user", content: "stale", timestamp: 2000 } }]);
		await loadPromise;
		expect(chat.items.length).toBe(0);
	});
});
