import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compileModule } from "svelte/compiler";
import ts from "typescript";
import {
	forgetGraphPin,
	GRAPH_PINS_KEY,
	graphSessionPinKey,
	onGraphPinTransferred,
	readGraphPins,
	transferGraphPin,
	writeGraphPins,
} from "../src/lib/graph-pins";
import { sidebarDirs } from "../src/lib/nav";
import { DEFAULT_SESSION_TITLE } from "../src/lib/session-title";
import type * as SidebarModule from "../src/lib/sidebar.svelte";
import { buildClearedSessionInput, type ClearSourceSession } from "../src/lib/store/clear-session";
import type * as EventHandlerModule from "../src/lib/store/event-handler";
import type { OpenEventContext } from "../src/lib/store/event-handler";
import type { PipayaEvent, Session } from "../src/lib/types";

let SidebarState: typeof SidebarModule.SidebarState;
let handleOpenServerEvent: typeof EventHandlerModule.handleOpenServerEvent;
let dir: string;

function makeStorage() {
	const map = new Map<string, string>();
	return {
		map,
		storage: {
			getItem: (k: string) => map.get(k) ?? null,
			setItem: (k: string, v: string) => {
				map.set(k, String(v));
			},
			removeItem: (k: string) => {
				map.delete(k);
			},
		},
	};
}

async function loadCompiled(relPath: string, outName: string) {
	const build = await Bun.build({
		entrypoints: [resolve(relPath)],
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
	const file = join(dir, `${outName}.mjs`);
	await writeFile(file, await build.outputs[0]!.text());
	return import(file);
}

const makeSession = (id: string, createdAt: number, extra: Partial<Session> = {}): Session =>
	({
		id,
		title: extra.title ?? id,
		name: id,
		purpose: "",
		cwd: "/repo",
		activeDir: null,
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		thinkingLevel: "medium",
		serviceTier: null,
		systemPrompt: "",
		tools: [],
		parentId: null,
		closed: false,
		createdAt,
		updatedAt: createdAt,
		...extra,
	}) as Session;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "pipaya-clear-session-"));
	(globalThis as Record<string, unknown>).localStorage ??= makeStorage().storage;
	(globalThis as Record<string, unknown>).sessionStorage ??= makeStorage().storage;
	({ SidebarState } = await loadCompiled("src/lib/sidebar.svelte.ts", "sidebar"));
	({ handleOpenServerEvent } = await loadCompiled("src/lib/store/event-handler.ts", "event-handler"));
});

afterAll(async () => {
	if (dir) await rm(dir, { recursive: true, force: true });
});

describe("buildClearedSessionInput", () => {
	const base = (overrides: Partial<ClearSourceSession> = {}): ClearSourceSession => ({
		title: "결제 API",
		cwd: "/repo",
		activeDir: null,
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		thinkingLevel: "high",
		serviceTier: "priority",
		...overrides,
	});

	test("preserves trimmed custom title and model settings", () => {
		const { input, activeDir } = buildClearedSessionInput(base({ title: "  결제 API  " }));
		expect(input).toEqual({
			title: "결제 API",
			cwd: "/repo",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			thinkingLevel: "high",
			serviceTier: "priority",
		});
		expect(activeDir).toBeNull();
	});

	test("legacy clear keeps explicit account and scheduling choices without adding false defaults", () => {
		expect(buildClearedSessionInput(base({ accountPinned: true, scheduled: true })).input).toMatchObject({ accountPinned: true, scheduled: true });
	});

	test("omits title for default marker, empty, or whitespace-only titles", () => {
		for (const title of [DEFAULT_SESSION_TITLE, "", "   "]) {
			const { input } = buildClearedSessionInput(base({ title }));
			expect("title" in input).toBe(false);
		}
	});

	test("preserves home cwd and returns activeDir when moved to a git worktree", () => {
		const { input, activeDir } = buildClearedSessionInput(base({ cwd: "/repo", activeDir: "/repo-wt" }));
		expect(input.cwd).toBe("/repo");
		expect(activeDir).toBe("/repo-wt");
	});

	test("treats null, empty, or same-as-cwd activeDir as no worktree move", () => {
		for (const activeDir of [null, undefined, "", "/repo"]) {
			const res = buildClearedSessionInput(base({ cwd: "/repo", activeDir, serviceTier: null }));
			expect(res.input.cwd).toBe("/repo");
			expect(res.input.serviceTier).toBeNull();
			expect(res.activeDir).toBeNull();
		}
	});
});

describe("SidebarState.replaceTab", () => {
	test("preserves pinned index and tab slot with a single onEdit", () => {
		const { map, storage } = makeStorage();
		const prev = (globalThis as Record<string, unknown>).localStorage;
		(globalThis as Record<string, unknown>).localStorage = storage;
		try {
			const sb = new SidebarState();
			const edits: string[] = [];
			sb.onEdit = (sid) => edits.push(sid);
			sb.pinnedTabs = { s1: ["p1", "from", "p2"], s2: ["from"] };
			sb.tabOrder = { s1: ["otherDir1", "p1", "from", "p2", "u1"], s2: ["from"] };

			const changed = sb.replaceTab("s1", "from", "made", ["p1", "from", "p2", "u1"]);
			expect(changed).toBe(true);
			expect(edits).toEqual(["s1"]);
			expect(sb.pinnedTabs).toEqual({ s1: ["p1", "made", "p2"], s2: ["from"] });
			expect(sb.tabOrder).toEqual({ s1: ["otherDir1", "p1", "made", "p2", "u1"], s2: ["from"] });
			expect(JSON.parse(map.get("pipaya.pinnedtabs")!)).toEqual({ s1: ["p1", "made", "p2"], s2: ["from"] });
			expect(JSON.parse(map.get("pipaya.taborder")!)).toEqual({ s1: ["otherDir1", "p1", "made", "p2", "u1"], s2: ["from"] });
		} finally {
			(globalThis as Record<string, unknown>).localStorage = prev;
		}
	});

	test("keeps an unpinned tab unpinned while keeping its position even when tabOrder was empty", () => {
		const { storage } = makeStorage();
		const prev = (globalThis as Record<string, unknown>).localStorage;
		(globalThis as Record<string, unknown>).localStorage = storage;
		try {
			const sb = new SidebarState();
			const edits: string[] = [];
			sb.onEdit = (sid) => edits.push(sid);

			const changed = sb.replaceTab("s1", "from", "made", ["a", "from", "b"]);
			expect(changed).toBe(true);
			expect(edits).toEqual(["s1"]);
			expect(sb.pinnedTabs).toEqual({});
			expect(sb.tabOrder).toEqual({ s1: ["a", "made", "b"] });

			const sessions = [makeSession("a", 1), makeSession("b", 2), makeSession("made", 3)];
			const dirs = sidebarDirs(sessions, [], [], { tabOrder: sb.tabOrder.s1, pinnedTabs: sb.pinnedTabs.s1 });
			expect(dirs[0]!.tabs.map((t) => t.id)).toEqual(["a", "made", "b"]);
		} finally {
			(globalThis as Record<string, unknown>).localStorage = prev;
		}
	});

	test("deduplicates when toId already arrived via SSE before replaceTab runs", () => {
		const { storage } = makeStorage();
		const prev = (globalThis as Record<string, unknown>).localStorage;
		(globalThis as Record<string, unknown>).localStorage = storage;
		try {
			const sb = new SidebarState();
			sb.pinnedTabs = { s1: ["p1", "from", "made"] };
			sb.tabOrder = { s1: ["p1", "from", "b", "made"] };

			sb.replaceTab("s1", "from", "made", ["made", "p1", "from", "b"]);
			expect(sb.pinnedTabs.s1).toEqual(["p1", "made"]);
			expect(sb.tabOrder.s1).toEqual(["p1", "made", "b"]);
		} finally {
			(globalThis as Record<string, unknown>).localStorage = prev;
		}
	});

	test("replaces stored tabOrder entry when dirTabIds is omitted", () => {
		const { storage } = makeStorage();
		const prev = (globalThis as Record<string, unknown>).localStorage;
		(globalThis as Record<string, unknown>).localStorage = storage;
		try {
			const sb = new SidebarState();
			sb.tabOrder = { s1: ["a", "from", "b"] };
			expect(sb.replaceTab("s1", "from", "made")).toBe(true);
			expect(sb.tabOrder.s1).toEqual(["a", "made", "b"]);
		} finally {
			(globalThis as Record<string, unknown>).localStorage = prev;
		}
	});

	test("returns false and does not emit onEdit for invalid args or unknown tabs", () => {
		const { storage } = makeStorage();
		const prev = (globalThis as Record<string, unknown>).localStorage;
		(globalThis as Record<string, unknown>).localStorage = storage;
		try {
			const sb = new SidebarState();
			const edits: string[] = [];
			sb.onEdit = (sid) => edits.push(sid);
			sb.pinnedTabs = { s1: ["a"] };
			sb.tabOrder = { s1: ["a"] };

			expect(sb.replaceTab("", "a", "b")).toBe(false);
			expect(sb.replaceTab("s1", "", "b")).toBe(false);
			expect(sb.replaceTab("s1", "a", "")).toBe(false);
			expect(sb.replaceTab("s1", "a", "a")).toBe(false);
			expect(sb.replaceTab("s1", "missing", "b", ["a"])).toBe(false);
			expect(edits).toEqual([]);
		} finally {
			(globalThis as Record<string, unknown>).localStorage = prev;
		}
	});

	test("incoming session_updated closed event for old session does not unpin the replacement", () => {
		const { storage } = makeStorage();
		const prev = (globalThis as Record<string, unknown>).localStorage;
		(globalThis as Record<string, unknown>).localStorage = storage;
		try {
			const sb = new SidebarState();
			sb.pinnedTabs = { s1: ["p1", "from"] };
			sb.tabOrder = { s1: ["p1", "from", "u1"] };
			const p1 = makeSession("p1", 1);
			const from = makeSession("from", 2, { title: "중요 작업" });
			const u1 = makeSession("u1", 3);
			const made = makeSession("made", 4, { title: "중요 작업" });

			const before = sidebarDirs([p1, from, u1], [], [], { pinnedTabs: sb.pinnedTabs.s1, tabOrder: sb.tabOrder.s1 });
			sb.replaceTab("s1", from.id, made.id, before[0]!.tabs.map((t) => t.id));

			let sessions = [made, p1, from, u1];
			let groups: OpenEventContext["groups"] = [];
			const closedIds: string[] = [];
			const ctx: OpenEventContext = {
				activeId: made.id,
				quietPeers: true,
				get sessions() {
					return sessions;
				},
				get groups() {
					return groups;
				},
				terminals: [],
				running: {},
				compacting: {},
				awaiting: {},
				unread: {},
				failed: {},
				chats: {},
				setSessions: (next) => {
					sessions = next;
				},
				setGroups: (next) => {
					groups = next;
				},
				setToolsInfo: () => {},
				setWorkdirInfo: () => {},
				neighbourOf: () => undefined,
				forgetInGroups: () => {},
				leave: () => {},
				dropFull: () => {},
				dropTerminal: () => {},
				onSessionClosed: (id) => {
					closedIds.push(id);
					sb.unpinTab("s1", id);
				},
				onSessionDeleted: () => {},
				onGroupDeleted: () => {},
				cue: () => {},
				announce: () => {},
				bumpSkills: () => {},
				bumpMcp: () => {},
				bumpSchedules: () => {},
				bumpGoals: () => {},
				bumpConfig: () => {},
				bumpVoice: () => {},
				refreshWorkspace: () => {},
				refreshProviders: () => {},
				refreshServerExtensions: () => {},
				refreshActivity: () => {},
				syncLocales: () => {},
				onClientSettings: () => {},
				flushHeld: () => {},
			};
			handleOpenServerEvent(
				ctx,
				{ type: "session_updated", sessionId: from.id, ts: 10, data: { ...from, closed: true } } as unknown as PipayaEvent,
			);

			expect(closedIds).toEqual([from.id]);
			expect(sb.isTabPinned("s1", made.id)).toBe(true);
			expect(sb.isTabPinned("s1", from.id)).toBe(false);
			const after = sidebarDirs(sessions, [], [], { pinnedTabs: sb.pinnedTabs.s1, tabOrder: sb.tabOrder.s1 });
			expect(after[0]!.tabs.map((t) => t.id)).toEqual(["p1", "made", "u1"]);
		} finally {
			(globalThis as Record<string, unknown>).localStorage = prev;
		}
	});
});

describe("transferGraphPin", () => {
	test("moves pin coordinates to replacement, notifies listeners, and survives old session cleanup", () => {
		const { map, storage } = makeStorage();
		const prev = (globalThis as Record<string, unknown>).localStorage;
		(globalThis as Record<string, unknown>).localStorage = storage;
		try {
			const fromKey = graphSessionPinKey("s1", "from");
			const toKey = graphSessionPinKey("s1", "made");
			const otherKey = graphSessionPinKey("s1", "other");
			writeGraphPins({ [fromKey]: { x: 120, y: 340 }, [otherKey]: { x: 10, y: 20 } });

			const transferred: { from: string; to: string; x: number; y: number }[] = [];
			const off = onGraphPinTransferred((f, t, pin) => transferred.push({ from: f, to: t, ...pin }));
			try {
				expect(transferGraphPin("s1", "from", "made")).toBe(true);
				expect(transferred).toEqual([{ from: fromKey, to: toKey, x: 120, y: 340 }]);
				expect(readGraphPins()).toEqual({ [toKey]: { x: 120, y: 340 }, [otherKey]: { x: 10, y: 20 } });

				// subsequent cleanup of closed old session must not drop replacement pin
				forgetGraphPin("s1", "from");
				expect(readGraphPins()).toEqual({ [toKey]: { x: 120, y: 340 }, [otherKey]: { x: 10, y: 20 } });

				// no-op when absent or invalid
				const beforeRaw = map.get(GRAPH_PINS_KEY);
				expect(transferGraphPin("s1", "missing", "new1")).toBe(false);
				expect(transferGraphPin("", "made", "new1")).toBe(false);
				expect(transferGraphPin("s1", "made", "")).toBe(false);
				expect(transferGraphPin("s1", "made", "made")).toBe(false);
				expect(map.get(GRAPH_PINS_KEY)).toBe(beforeRaw);
			} finally {
				off();
			}
		} finally {
			(globalThis as Record<string, unknown>).localStorage = prev;
		}
	});
});
