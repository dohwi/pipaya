import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compileModule } from "svelte/compiler";
import ts from "typescript";
import type * as FeedbackModule from "../src/lib/feedback.svelte";
import type * as SidebarModule from "../src/lib/sidebar.svelte";
import type * as ServerPrefsModule from "../src/lib/server-prefs.svelte";
import type * as ExtensionRequestsModule from "../src/lib/extension-requests.svelte";
import type * as PairingFlowModule from "../src/lib/pairing-flow.svelte";
import type * as CloseGuardModule from "../src/lib/close-guard.svelte";
import type * as SessionCloseGuardModule from "../src/lib/session-close-guard.svelte";
import type * as IdleModule from "../src/lib/idle-extension-stores.svelte";
import { mergeServers, replaceServers } from "../src/lib/configuration-servers";
import { pinLocal } from "../src/lib/store-model";

// Compile the real rune module with Svelte, rather than substituting fake $state globals (as tests/compaction.test.ts does).
let Feedback: typeof FeedbackModule.Feedback;
let NOTICE_MAX: number;
let announces: typeof FeedbackModule.announces;
let announcesQuestion: typeof FeedbackModule.announcesQuestion;
let reorder: typeof SidebarModule.reorder;
let storedWidth: typeof SidebarModule.storedWidth;
let themeWidth: typeof SidebarModule.themeWidth;
let SidebarState: typeof SidebarModule.SidebarState;
let ServerPrefs: typeof ServerPrefsModule.ServerPrefs;
let ExtensionRequests: typeof ExtensionRequestsModule.ExtensionRequests;
let IdleExtensionStores: typeof IdleModule.IdleExtensionStores;
let PairingFlow: typeof PairingFlowModule.PairingFlow;
let CloseGuard: typeof CloseGuardModule.CloseGuard;
let SessionCloseGuard: typeof SessionCloseGuardModule.SessionCloseGuard;
let dir: string;

async function loadRunes(name: string) {
	const build = await Bun.build({
		entrypoints: [resolve(`src/lib/${name}.svelte.ts`)], target: "bun",
		plugins: [{ name: "runes", setup(builder) {
			builder.onLoad({ filter: /\.svelte\.ts$/ }, async ({ path }) => {
				const source = ts.transpileModule(await Bun.file(path).text(), { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText;
				return { contents: compileModule(source, { filename: path, generate: "client" }).js.code, loader: "js" };
			});
		} }],
	});
	if (!build.success) throw new Error(build.logs.join("\n"));
	const file = join(dir, `${name}.mjs`);
	await writeFile(file, await build.outputs[0]!.text());
	return import(file);
}

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "pipaya-store-parts-"));
	({ Feedback, NOTICE_MAX, announces, announcesQuestion } = await loadRunes("feedback"));
	// sidebar.svelte.ts reads localStorage at construction only; reorder is a pure function
	(globalThis as any).localStorage ??= { getItem: () => null, setItem: () => {} };
	({ reorder, SidebarState, storedWidth, themeWidth } = await loadRunes("sidebar"));
	({ ServerPrefs } = await loadRunes("server-prefs"));
	({ ExtensionRequests } = await loadRunes("extension-requests"));
	// the extension host and notifications modules it imports read session storage when they load
	(globalThis as any).sessionStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
	({ IdleExtensionStores } = await loadRunes("idle-extension-stores"));
	({ PairingFlow } = await loadRunes("pairing-flow"));
	({ CloseGuard } = await loadRunes("close-guard"));
	({ SessionCloseGuard } = await loadRunes("session-close-guard"));
});
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

describe("sidebar reorder", () => {
	test("moves an entry before or after another", () => {
		expect(reorder(["a", "b", "c"], "c", "a", false)).toEqual(["c", "a", "b"]);
		expect(reorder(["a", "b", "c"], "a", "c", true)).toEqual(["b", "c", "a"]);
	});
	test("no change when dropped on itself or on something not listed", () => {
		expect(reorder(["a", "b"], "a", "a", true)).toBeNull();
		expect(reorder(["a", "b"], "a", "z", true)).toBeNull();
	});
});

describe("sidebar width", () => {
	test("no stored width means none: the theme's --sidebar-w decides", () => {
		expect(storedWidth(null)).toBeNull();
		expect(storedWidth("300")).toBeNull();
		expect(storedWidth(Number.NaN)).toBeNull();
		expect(storedWidth(300)).toBe(300);
		expect(storedWidth(100)).toBe(220);
		expect(storedWidth(900)).toBe(560);
	});
	test("the theme's width is read in px and kept within the grip's range", () => {
		expect(themeWidth(" 340px")).toBe(340);
		expect(themeWidth("200px")).toBe(220);
		expect(themeWidth("")).toBe(288);
		expect(themeWidth("20rem")).toBe(288);
	});
	test("a fresh sidebar follows the theme until the user drags, and a reset forgets the drag", () => {
		const saved: Record<string, string> = {};
		const prev = (globalThis as any).localStorage;
		(globalThis as any).localStorage = { getItem: (k: string) => saved[k] ?? null, setItem: (k: string, v: string) => { saved[k] = v; }, removeItem: (k: string) => { delete saved[k]; } };
		try {
			const sb = new SidebarState();
			expect(sb.width).toBeNull();
			expect(sb.shownWidth()).toBe(288);
			sb.setWidth(320);
			expect(sb.width).toBe(320);
			expect(saved["pipaya.sidebar.w"]).toBe("320");
			expect(new SidebarState().width).toBe(320);
			sb.resetWidth();
			expect(sb.width).toBeNull();
			expect(saved["pipaya.sidebar.w"]).toBeUndefined();
		} finally {
			(globalThis as any).localStorage = prev;
		}
	});
});

describe("sidebar moveDir", () => {
	test("keeps hidden folders in their original slots while dragging visible ones", () => {
		const sb = new SidebarState();
		sb.dirOrder = { s1: ["/a", "/hidden", "/b", "/c"] };
		sb.moveDir("s1", ["/a", "/b", "/c"], "/c", "/a", false);
		expect(sb.dirOrder.s1).toEqual(["/c", "/hidden", "/a", "/b"]);
	});
});

describe("sidebar reveal", () => {
	test("unfolds the one node that holds the row and leaves the rest folded", () => {
		const sb = new SidebarState();
		sb.folded = ["s1", "s1\u0000/a", "s1\u0000/b", "s2"];
		sb.reveal("s1\u0000/a");
		expect(sb.folded).toEqual(["s1", "s1\u0000/b", "s2"]);
	});
	test("a node that is already open is not touched", () => {
		const sb = new SidebarState();
		sb.folded = ["s1"];
		const before = sb.folded;
		sb.reveal("s1\u0000/a");
		expect(sb.folded).toBe(before);
	});
});

describe("sidebar folders", () => {
	// Each scenario describes a fresh device, independent of the suite's browser storage.
	let previous: PropertyDescriptor | undefined;
	beforeEach(() => {
		previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
		const values = new Map<string, string>();
		Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: {
			getItem: (key: string) => values.get(key) ?? null,
			setItem: (key: string, value: string) => values.set(key, value),
			removeItem: (key: string) => values.delete(key),
		} });
	});
	afterEach(() => {
		if (previous) Object.defineProperty(globalThis, "localStorage", previous);
		else Reflect.deleteProperty(globalThis, "localStorage");
	});

	test("folders start folded and open only by hand, whatever is focused", () => {
		const sb = new SidebarState();
		expect(sb.isDirFolded("s\u0000/a")).toBe(true);
		sb.toggleDir("s\u0000/a");
		expect(sb.isDirFolded("s\u0000/a")).toBe(false);
		expect(sb.openDirs).toEqual(["s\u0000/a"]);
		sb.toggleDir("s\u0000/a");
		expect(sb.isDirFolded("s\u0000/a")).toBe(true);
	});

	test("folders inside a project start open and fold by hand", () => {
		const sb = new SidebarState();
		expect(sb.isDirFolded("s\u0000/r/a", true)).toBe(false);
		sb.toggleDir("s\u0000/r/a", true);
		expect(sb.isDirFolded("s\u0000/r/a", true)).toBe(true);
		expect(sb.openDirs).toEqual([]);
		sb.toggleDir("s\u0000/r/a", true);
		expect(sb.isDirFolded("s\u0000/r/a", true)).toBe(false);
	});
});

describe("automatic sidebar headers", () => {
	test("a fresh device does not treat synced folders as old standalone rows after reload", () => {
		const prev = (globalThis as any).localStorage;
		const bag: Record<string, string> = {};
		(globalThis as any).localStorage = { getItem: (k: string) => bag[k] ?? null, setItem: (k: string, v: string) => { bag[k] = v; } };
		try {
			const sb = new SidebarState();
			sb.applyShared("s", { dirOrder: ["/p/x"], pinnedDirs: ["/p/x"], pinnedTabs: ["t"] });
			const next = new SidebarState();
			next.carryTreeFolds("s", [{ path: "/p/x", tabs: [] }], { "/p/x": null });
			expect(next.isDirFolded("s\u0000/p/x", true)).toBe(false);
			expect(next.isPinned("s", "/p/x")).toBe(true);
			expect(next.isTabPinned("s", "t")).toBe(true);
		} finally {
			(globalThis as any).localStorage = prev;
		}
	});

	test("old standalone folds follow the folder once, without changing sync state or existing project folds", () => {
		const prev = (globalThis as any).localStorage;
		const bag: Record<string, string> = {
			"pipaya.dirorder": JSON.stringify({ s: ["/p/closed", "/p/open", "/git", "/wt", "/other", "/later", "/m/a", "/m/b"] }),
			"pipaya.opendirs": JSON.stringify(["s\u0000/p/open"]),
			"pipaya.foldedprojdirs": JSON.stringify(["s\u0000/wt"]),
			"pipaya.projects": JSON.stringify({ s: [{ id: "m", name: "manual", dirs: ["/m/a", "/m/b"] }] }),
		};
		(globalThis as any).localStorage = { getItem: (k: string) => bag[k] ?? null, setItem: (k: string, v: string) => { bag[k] = v; } };
		try {
			const sb = new SidebarState();
			const dirs = [...sb.dirOrder.s!, "/p/new"].map((path) => ({ path, tabs: [] }));
			const git = { root: "/git", top: "/git", branch: "main" };
			const partial = { "/p/closed": null, "/p/open": null, "/p/new": null, "/git": git, "/m/a": null, "/m/b": null };
			const before = sb.shared("s");
			sb.onEdit = () => { throw new Error("device folds must not sync"); };
			sb.carryTreeFolds("s", dirs, partial);
			expect(sb.foldedProjectDirs).toEqual(["s\u0000/wt", "s\u0000/p/closed"]);
			sb.toggleDir("s\u0000/p/closed", true);
			const repos = { ...partial, "/wt": { ...git, top: "/wt" }, "/other": { ...git, root: "/other", top: "/other" }, "/later": null };
			sb.carryTreeFolds("s", dirs.filter((d) => d.path !== "/later"), repos);
			expect(sb.foldedProjectDirs).toEqual(["s\u0000/wt", "s\u0000/other"]);
			expect(sb.shared("s")).toEqual(before);
			const next = new SidebarState();
			next.carryTreeFolds("s", dirs, repos);
			expect(next.foldedProjectDirs).toEqual(["s\u0000/wt", "s\u0000/other", "s\u0000/later"]);
			expect(next.isDirFolded("s\u0000/p/new", true)).toBe(false);
		} finally {
			(globalThis as any).localStorage = prev;
		}
	});
});

describe("sidebar fold all", () => {
	const targets = (o: Partial<Record<"servers" | "projects" | "standaloneDirs" | "projectDirs" | "groups", string[]>> = {}) => ({ servers: [], projects: [], standaloneDirs: [], projectDirs: [], groups: [], ...o });
	test("collapseAll folds projects, groups and project folders, closes standalone folders, keeps servers and unrelated keys", () => {
		const sb = new SidebarState();
		sb.folded = ["srv-x", "p1"];
		sb.openDirs = ["d1", "d2", "other"];
		sb.foldedProjectDirs = ["pd0"];
		const changed = sb.collapseAll(targets({ servers: ["srv"], projects: ["p1", "p2", "p2"], groups: ["g1"], standaloneDirs: ["d1", "d2"], projectDirs: ["pd1", "pd0"] }));
		expect(changed).toBe(true);
		expect(sb.folded).toEqual(["srv-x", "p1", "p2", "g1"]);
		expect(sb.openDirs).toEqual(["other"]);
		expect(sb.foldedProjectDirs).toEqual(["pd0", "pd1"]);
	});
	test("collapseAll leaves a folded server and returns false when nothing changes", () => {
		const sb = new SidebarState();
		sb.folded = ["srv"];
		expect(sb.collapseAll(targets({ servers: ["srv"] }))).toBe(false);
		expect(sb.folded).toEqual(["srv"]);
		expect(sb.collapseAll(targets())).toBe(false);
		sb.folded = ["p1"];
		sb.openDirs = ["x"];
		sb.foldedProjectDirs = ["pd"];
		expect(sb.collapseAll(targets({ projects: ["p1"], standaloneDirs: ["d"], projectDirs: ["pd"] }))).toBe(false);
	});
	test("expandAll unfolds servers, projects and groups, opens standalone folders, unfolds project folders", () => {
		const sb = new SidebarState();
		sb.folded = ["srv", "p1", "g1", "keep"];
		sb.openDirs = ["d1", "other"];
		sb.foldedProjectDirs = ["pd1", "keep2"];
		const changed = sb.expandAll(targets({ servers: ["srv"], projects: ["p1"], groups: ["g1"], standaloneDirs: ["d1", "d2", "d2"], projectDirs: ["pd1"] }));
		expect(changed).toBe(true);
		expect(sb.folded).toEqual(["keep"]);
		expect(sb.openDirs).toEqual(["d1", "other", "d2"]);
		expect(sb.foldedProjectDirs).toEqual(["keep2"]);
	});
	test("expandAll returns false when everything is already open", () => {
		const sb = new SidebarState();
		sb.openDirs = ["d1"];
		expect(sb.expandAll(targets({ servers: ["srv"], projects: ["p"], standaloneDirs: ["d1"], projectDirs: ["pd"] }))).toBe(false);
		expect(sb.expandAll(targets())).toBe(false);
	});
	test("only the lists that changed are persisted", () => {
		const writes: string[] = [];
		const ls = (globalThis as any).localStorage;
		const orig = ls.setItem;
		ls.setItem = (k: string) => { writes.push(k); };
		try {
			const sb = new SidebarState();
			sb.collapseAll(targets({ projects: ["p"] }));
			expect(writes.length).toBe(1);
			writes.length = 0;
			sb.collapseAll(targets({ projects: ["p"] }));
			expect(writes).toEqual([]);
		} finally {
			ls.setItem = orig;
		}
	});
});

describe("sidebar shared part", () => {
	test("edits are reported; the server's value replaces one server's pins only", () => {
		(globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
		const sb = new SidebarState();
		const edits: string[] = [];
		sb.onEdit = (id) => edits.push(id);
		expect(sb.shared("s1")).toBeUndefined();
		sb.togglePinned("s1", "/a");
		sb.toggleTabPinned("s1", "g1");
		sb.setDirName("s1", "/a", "A");
		expect(edits).toEqual(["s1", "s1", "s1"]);
		expect(JSON.parse(JSON.stringify(sb.shared("s1")))).toEqual({ pinnedDirs: ["/a"], pinnedTabs: ["g1"], dirOrder: [], tabOrder: [], dirNames: { "/a": "A" }, groupDir: {} });
		// hand-made projects travel only when set, so an older server (which rejects unknown fields) still takes the rest
		sb.setOverrides("s1", { projects: [{ id: "p", name: "회사", dirs: ["/a", "/b"] }], ungrouped: ["/c"] });
		expect(sb.shared("s1")?.projects).toEqual([{ id: "p", name: "회사", dirs: ["/a", "/b"] }]);
		expect(sb.shared("s1")?.ungrouped).toEqual(["/c"]);
		// setProjectWorkdir updates, syncs, skips no-ops, and clears on null/blank
		const beforeWd = edits.length;
		sb.setProjectWorkdir("s1", "p", "/b");
		expect(edits.length).toBe(beforeWd + 1);
		expect(sb.shared("s1")?.projects).toEqual([{ id: "p", name: "회사", dirs: ["/a", "/b"], workdir: "/b" }]);
		sb.setProjectWorkdir("s1", "p", "  /b  ");
		expect(edits.length).toBe(beforeWd + 1); // no-op does not trigger onEdit
		sb.setProjectWorkdir("s1", "missing", "/c");
		expect(edits.length).toBe(beforeWd + 1);
		sb.setProjectWorkdir("s1", "p", null);
		expect(edits.length).toBe(beforeWd + 2);
		expect(sb.shared("s1")?.projects).toEqual([{ id: "p", name: "회사", dirs: ["/a", "/b"] }]);
		sb.applyShared("s1", { projects: [{ id: "p", name: "회사", dirs: ["/a", "/b"], workdir: " /mono " }] });
		expect(sb.overrides("s1").projects).toEqual([{ id: "p", name: "회사", dirs: ["/a", "/b"], workdir: "/mono" }]);
		sb.applyShared("s1", { projects: [{ id: "q", name: "x", dirs: [] }, { id: 1 }], ungrouped: "x" });
		expect(sb.overrides("s1")).toEqual({ projects: [], ungrouped: [] });
		sb.togglePinned("s2", "/z");
		sb.applyShared("s1", { pinnedDirs: ["/b"], pinnedTabs: [1, "g2"], dirNames: "bad" });
		expect(JSON.parse(JSON.stringify(sb.pinned))).toEqual({ s1: ["/b"], s2: ["/z"] });
		expect([...sb.pinnedTabs.s1!]).toEqual(["g2"]);
		expect({ ...sb.dirNames.s1 }).toEqual({});
		const n = edits.length;
		sb.applyShared("s1", {});
		expect(edits.length).toBe(n); // a value from the server is not an edit
	});

	test("hand-made projects with fewer than two distinct folders are dropped on load, sync, and edit, and dissolved fold keys are cleaned", () => {
		const prevStorage = (globalThis as any).localStorage;
		const bag: Record<string, string> = {
			"pipaya.projects": JSON.stringify({
				s1: [
					{ id: "one", name: "One", dirs: ["/a"] },
					{ id: "dup", name: "Dup", dirs: ["/a", "/a"] },
					{ id: "ok", name: "OK", dirs: ["/a", "/b", "/a"] },
				],
			}),
			"pipaya.folded": JSON.stringify(["project\u0000s1\u0000manual:ok", "project\u0000s1\u0000/repo"]),
		};
		(globalThis as any).localStorage = {
			getItem: (k: string) => bag[k] ?? null,
			setItem: (k: string, v: string) => { bag[k] = v; },
			removeItem: (k: string) => { delete bag[k]; },
		};
		try {
			const sb = new SidebarState();
			expect(sb.overrides("s1").projects).toEqual([{ id: "ok", name: "OK", dirs: ["/a", "/b"] }]);
			// Dissolving "ok" drops its folded key while leaving unrelated project fold keys intact
			sb.setOverrides("s1", { projects: [{ id: "ok", name: "OK", dirs: ["/a"] }], ungrouped: [] });
			expect(sb.overrides("s1").projects).toEqual([]);
			expect([...sb.folded]).toEqual(["project\u0000s1\u0000/repo"]);
			// applyShared rejects < 2 distinct dirs and also drops fold keys for projects removed by sync
			sb.applyShared("s1", {
				projects: [
					{ id: "solo", name: "Solo", dirs: ["/x"] },
					{ id: "pair", name: "Pair", dirs: ["/x", "/y"] },
				],
			});
			expect(sb.overrides("s1").projects).toEqual([{ id: "pair", name: "Pair", dirs: ["/x", "/y"] }]);
			sb.toggleFolded("project\u0000s1\u0000manual:pair");
			expect(sb.folded).toContain("project\u0000s1\u0000manual:pair");
			sb.applyShared("s1", { projects: [] });
			expect([...sb.folded]).toEqual(["project\u0000s1\u0000/repo"]);
		} finally {
			(globalThis as any).localStorage = prevStorage;
		}
	});

	test("git project names stay separate from folder names across edits, sync, and forgetServer", () => {
		const prevStorage = (globalThis as any).localStorage;
		const bag: Record<string, string> = {};
		(globalThis as any).localStorage = {
			getItem: (k: string) => bag[k] ?? null,
			setItem: (k: string, v: string) => { bag[k] = v; },
			removeItem: (k: string) => { delete bag[k]; },
		};
		try {
			const sb = new SidebarState();
			const edits: string[] = [];
			sb.onEdit = (id) => edits.push(id);

			// Clearing an unset name is a no-op; prototype keys never resolve
			sb.setProjectName("s1", "/repo/app", "   ");
			expect(edits).toEqual([]);
			expect(sb.projectName("s1", "toString")).toBeUndefined();
			expect(sb.projectName("toString", "/repo/app")).toBeUndefined();
			expect(sb.shared("s1")).toBeUndefined();

			// Setting a git project name does not touch dirName for the same path
			sb.setProjectName("s1", "/repo/app", "  파이파야 앱  ");
			expect(sb.projectName("s1", "/repo/app")).toBe("파이파야 앱");
			expect(sb.dirName("s1", "/repo/app")).toBeUndefined();
			expect(edits).toEqual(["s1"]);
			// Shared payload is defined even when projectNames is the only non-empty field
			expect(JSON.parse(JSON.stringify(sb.shared("s1")))).toEqual({
				pinnedDirs: [],
				pinnedTabs: [],
				dirOrder: [],
				tabOrder: [],
				dirNames: {},
				groupDir: {},
				projectNames: { "/repo/app": "파이파야 앱" },
			});

			// Setting the same trimmed value is a no-op
			sb.setProjectName("s1", "/repo/app", "파이파야 앱");
			expect(edits).toEqual(["s1"]);

			// Renaming the main checkout folder itself does not overwrite the project name
			sb.setDirName("s1", "/repo/app", "메인 체크아웃");
			expect(sb.dirName("s1", "/repo/app")).toBe("메인 체크아웃");
			expect(sb.projectName("s1", "/repo/app")).toBe("파이파야 앱");

			// Falsy-looking name "0" is kept; blank clears and omits projectNames from shared()
			sb.setProjectName("s1", "/repo/app", "0");
			expect(sb.projectName("s1", "/repo/app")).toBe("0");
			sb.setProjectName("s1", "/repo/app", "");
			expect(sb.projectName("s1", "/repo/app")).toBeUndefined();
			expect(sb.dirName("s1", "/repo/app")).toBe("메인 체크아웃");
			expect(sb.shared("s1")?.projectNames).toBeUndefined();

			// Sync (applyShared) updates one server only, sanitizes invalid values, and does not trigger onEdit
			sb.setProjectName("s2", "/other", "Other");
			const beforeSync = edits.length;
			sb.applyShared("s1", { projectNames: { "/repo/app": "서버 이름", "/bad": 123 } });
			expect(edits.length).toBe(beforeSync);
			expect(sb.projectName("s1", "/repo/app")).toBe("서버 이름");
			expect(sb.projectName("s1", "/bad")).toBeUndefined();
			expect(sb.projectName("s2", "/other")).toBe("Other");

			sb.applyShared("s1", { projectNames: "bad" });
			expect(sb.projectName("s1", "/repo/app")).toBeUndefined();
			expect(sb.projectName("s2", "/other")).toBe("Other");

			// Reloading from localStorage preserves remaining server project names
			const reloaded = new SidebarState();
			expect(reloaded.projectName("s2", "/other")).toBe("Other");

			// forgetServer removes only that server's project names
			reloaded.setProjectName("s1", "/repo/app", "Temp");
			reloaded.forgetServer("s1");
			expect(reloaded.projectName("s1", "/repo/app")).toBeUndefined();
			expect(reloaded.projectName("s2", "/other")).toBe("Other");
		} finally {
			(globalThis as any).localStorage = prevStorage;
		}
	});
});

describe("feedback", () => {
	test("a dialog that failed again leaves one toast, and Esc puts only that one away, once", () => {
		const f = new Feedback();
		const action = { label: "reload", run: () => {} };
		f.toast("other", "error");
		f.partFailed("not loaded", action);
		f.partFailed("not drawn", action);
		expect(f.toasts.map((x) => x.text)).toEqual(["other", "not drawn"]);
		expect(f.dismissFailedPart()).toBe(true);
		expect(f.toasts.map((x) => x.text)).toEqual(["other"]);
		expect(f.dismissFailedPart()).toBe(false); // the next Esc is the usual one
		f.partFailed("not drawn", action);
		f.dismissToast(f.toasts.at(-1)!.id); // closed by hand or timed out
		expect(f.dismissFailedPart()).toBe(false);
		f.dismissToast(f.toasts[0]!.id);
	});

	test("a session's toast shows in its pane while on screen, globally otherwise", () => {
		const f = new Feedback();
		f.toast("global", "info", null, undefined, "copy");
		f.toast("about s1", "error", "s1");
		expect(f.global(["s1"]).map((x) => [x.text, x.icon])).toEqual([["global", "copy"]]);
		expect(f.of("s1", ["s1"]).map((x) => x.text)).toEqual(["about s1"]);
		expect(f.global([]).map((x) => x.text)).toEqual(["global", "about s1"]);
		for (const x of [...f.toasts]) f.dismissToast(x.id);
		expect(f.toasts).toEqual([]);
	});
	test("a requested readout opens in full without expanding unrelated toasts", () => {
		const f = new Feedback();
		f.toast("ordinary");
		f.toast("detail");
		f.readout("detail");
		f.readout("new detail");
		expect(f.toasts.map((x) => [x.text, x.readout, x.count])).toEqual([
			["ordinary", undefined, undefined], ["detail", true, 2], ["new detail", true, undefined],
		]);
		for (const x of [...f.toasts]) f.dismissToast(x.id);
	});
	test("the same toast again counts up on one card, moves it to the front and restarts its time", async () => {
		const f = new Feedback();
		f.toast("saved", "ok");
		f.toast("other", "info");
		const first = f.toasts[0]!;
		const rank = first.rank ?? first.id;
		f.toast("saved", "ok");
		f.toast("saved", "ok");
		expect(f.toasts.map((x) => x.text)).toEqual(["saved", "other"]);
		expect(f.toasts[0]!.count).toBe(3);
		expect(f.toasts[0]!.rank).toBeGreaterThan(Math.max(rank, f.toasts[1]!.id));
		// tone, session or an action make it a different toast
		f.toast("saved", "error");
		f.toast("saved", "ok", "s1");
		f.toast("saved", "ok", null, { label: "undo", run: () => {} });
		f.toast("saved", "ok", null, { label: "undo", run: () => {} });
		expect(f.toasts.length).toBe(6);
		expect(f.toasts.filter((x) => x.action).every((x) => x.count === undefined)).toBe(true);
		// '' and other falsy-looking texts still merge only with themselves
		f.toast("", "info");
		f.toast("", "info");
		expect(f.toasts.filter((x) => x.text === "").map((x) => x.count)).toEqual([2]);
		for (const x of [...f.toasts]) f.dismissToast(x.id);
	});
	test("a repeat of a paused toast stays paused with the full time back", async () => {
		const f = new Feedback();
		f.toast("hold", "info");
		const id = f.toasts[0]!.id;
		f.pauseToast(id);
		f.toast("hold", "info");
		await new Promise((r) => setTimeout(r, 30));
		expect(f.toasts.length).toBe(1);
		f.resumeToast(id);
		expect(f.toasts.length).toBe(1);
		f.dismissToast(id);
		expect(f.toasts).toEqual([]);
	});
	test("pauseToast and resumeToast are idempotent and safe on unknown or dismissed ids", () => {
		const f = new Feedback();
		f.toast("one", "info");
		const id = f.toasts[0]!.id;
		f.pauseToast(999999);
		f.resumeToast(999999);
		f.pauseToast(id);
		f.pauseToast(id);
		expect(f.toasts.length).toBe(1);
		f.resumeToast(id);
		f.resumeToast(id);
		expect(f.toasts.length).toBe(1);
		f.pauseToast(id);
		f.dismissToast(id);
		f.resumeToast(id);
		expect(f.toasts).toEqual([]);
	});
	test("one notice per session, newest first, at most NOTICE_MAX", () => {
		const f = new Feedback();
		f.announce("a", "done");
		f.announce("a", "failed");
		expect(f.notices.map((n) => [n.sid, n.tone])).toEqual([["a", "failed"]]);
		for (let i = 0; i < NOTICE_MAX + 2; i++) f.announce(`s${i}`, "done");
		expect(f.notices.length).toBe(NOTICE_MAX);
		expect(f.notices[0]!.sid).toBe(`s${NOTICE_MAX + 1}`);
		for (const n of [...f.notices]) f.dismissNotice(n.id);
	});
	test("pauseNotice and resumeNotice are safe on missing, double-called, and dismissed ids", () => {
		const f = new Feedback();
		f.announce("s1", "done");
		const id = f.notices[0]!.id;
		f.pauseNotice(999999);
		f.resumeNotice(999999);
		f.pauseNotice(id);
		f.pauseNotice(id);
		expect(f.notices.length).toBe(1);
		f.resumeNotice(id);
		f.resumeNotice(id);
		expect(f.notices.length).toBe(1);
		f.pauseNotice(id);
		f.dismissNotice(id);
		f.resumeNotice(id);
		expect(f.notices).toEqual([]);
	});
	test("a finished run is announced for any session but the focused one", () => {
		// another folder's session is on no pane at all: it is announced too, not only a pane of the open group
		expect(announces("other-folder", "here", "completed", false)).toBe(true);
		expect(announces("here", "here", "completed", false)).toBe(false);
		expect(announces("other", "here", "aborted", false)).toBe(false);
		expect(announces("other", "here", "error", true)).toBe(false);
		expect(announces("other", null, "error", false)).toBe(true);
	});
	test("announcesQuestion announces for unfocused sessions and dismissSessionNotices filters by session, server, and tone", () => {
		expect(announcesQuestion("other", "here")).toBe(true);
		expect(announcesQuestion("here", "here")).toBe(false);
		expect(announcesQuestion("other", null)).toBe(true);

		const f = new Feedback();
		f.announce("s1", "asking", "srv1");
		f.announce("s2", "restored", "srv1");
		f.announce("s1", "done", "srv2");

		// Tone filter: only dismiss asking on srv1, keeping srv2's done and srv1's restored
		f.dismissSessionNotices("s1", "srv1", ["asking"]);
		expect(f.notices.map((n) => [n.sid, n.server, n.tone])).toEqual([
			["s1", "srv2", "done"],
			["s2", "srv1", "restored"],
		]);

		// Dismissing with wrong server leaves srv2 untouched
		f.dismissSessionNotices("s1", "srv1");
		expect(f.notices.map((n) => [n.sid, n.server, n.tone])).toEqual([
			["s1", "srv2", "done"],
			["s2", "srv1", "restored"],
		]);

		// Dismissing matching server clears it; repeat/missing is a safe no-op
		f.dismissSessionNotices("s2", "srv1");
		f.dismissSessionNotices("missing", "srv1");
		expect(f.notices.map((n) => [n.sid, n.server, n.tone])).toEqual([["s1", "srv2", "done"]]);

		// Cleanup
		f.dismissSessionNotices("s1", "srv2");
		expect(f.notices).toEqual([]);
	});
});

describe("server preferences", () => {
	const store = new Map<string, string>();
	const model = (provider: string, id: string) => ({ provider, id }) as never;
	const make = (models: never[] = []) => {
		const changed: string[] = [];
		(globalThis as any).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
		return { changed, prefs: new ServerPrefs((k) => changed.push(k), () => models) };
	};

	test("stars are kept per server and reported as changes", () => {
		store.clear();
		const a = make();
		a.prefs.load("s1");
		a.prefs.toggleFavModel("openai", "gpt");
		a.prefs.toggleFavDir("/work");
		expect(a.changed).toEqual(["favModels", "favDirs"]);
		expect(a.prefs.isFavModel("openai", "gpt")).toBe(true);
		const b = make();
		b.prefs.load("s1");
		expect(b.prefs.favModels).toEqual(["openai\u0000gpt"]);
		expect(b.prefs.favDirs).toEqual(["/work"]);
		b.prefs.load("s2");
		expect(b.prefs.favModels).toEqual([]); // another server has its own stars
		b.prefs.toggleFavModel("openai", "gpt");
		expect(b.prefs.isFavModel("openai", "gpt")).toBe(true);
		b.prefs.toggleFavModel("openai", "gpt");
		expect(b.prefs.isFavModel("openai", "gpt")).toBe(false);
	});

	test("starred skills are kept per server, in starred order, synced and cleared", () => {
		store.clear();
		const a = make();
		a.prefs.load("s1");
		a.prefs.toggleFavSkill("b");
		a.prefs.toggleFavSkill("a");
		expect(a.changed).toEqual(["favSkills", "favSkills"]);
		expect(a.prefs.favSkills).toEqual(["b", "a"]);
		expect(a.prefs.isFavSkill("a")).toBe(true);
		const b = make();
		b.prefs.load("s1");
		expect(b.prefs.favSkills).toEqual(["b", "a"]);
		b.prefs.toggleFavSkill("b");
		expect(b.prefs.favSkills).toEqual(["a"]);
		b.prefs.load("s2");
		expect(b.prefs.favSkills).toEqual([]);
		const ad = b.prefs.adapters("s1");
		ad.favSkills!.apply(["x", "x", 5, "y"]);
		expect(b.prefs.favSkills).toEqual(["x", "y"]);
		b.prefs.clear();
		expect(b.prefs.favSkills).toEqual([]);
	});

	test("starred slash entries can be reordered up/down, including across hidden entries", () => {
		store.clear();
		const a = make();
		a.prefs.load("s1");
		a.prefs.toggleFavSkill(""); // ignored empty key
		expect(a.prefs.favSkills).toEqual([]);
		expect(a.changed).toEqual([]);

		for (const k of ["hidden-top", "/compact", "picked-skill", "/model", "prompt:standup"]) a.prefs.toggleFavSkill(k);
		a.changed.length = 0;

		// Moving without visibleKeys swaps direct neighbors and ignores out-of-bounds / unknown keys
		a.prefs.moveFavSkill("hidden-top", -1);
		a.prefs.moveFavSkill("prompt:standup", 1);
		a.prefs.moveFavSkill("missing", 1);
		a.prefs.moveFavSkill("", 1);
		expect(a.changed).toEqual([]);

		a.prefs.moveFavSkill("/model", 1);
		expect(a.prefs.favSkills).toEqual(["hidden-top", "/compact", "picked-skill", "prompt:standup", "/model"]);
		expect(a.changed).toEqual(["favSkills"]);

		// Moving with visibleKeys swaps directly with the adjacent visible favorite, skipping hidden/picked ones
		const visible = ["/compact", "prompt:standup", "/model"];
		a.prefs.moveFavSkill("/compact", 1, visible);
		expect(a.prefs.favSkills).toEqual(["hidden-top", "prompt:standup", "picked-skill", "/compact", "/model"]);
		expect(a.changed).toEqual(["favSkills", "favSkills"]);

		// Boundary inside visibleKeys is a no-op even when hidden entries exist before/after
		a.prefs.moveFavSkill("prompt:standup", -1, ["prompt:standup", "/compact", "/model"]);
		expect(a.prefs.favSkills).toEqual(["hidden-top", "prompt:standup", "picked-skill", "/compact", "/model"]);
		expect(a.changed).toEqual(["favSkills", "favSkills"]);

		// Reordered list persists to localStorage and syncs mixed keys in order
		const b = make();
		b.prefs.load("s1");
		expect(b.prefs.favSkills).toEqual(["hidden-top", "prompt:standup", "picked-skill", "/compact", "/model"]);
		const ad = b.prefs.adapters("s1");
		ad.favSkills!.apply(["/model", "orchestrate", "prompt:standup", "ext:snip:fix", "/model"]);
		expect(b.prefs.favSkills).toEqual(["/model", "orchestrate", "prompt:standup", "ext:snip:fix"]);
	});

	test("only models that still exist are listed, in the order they were starred", () => {
		store.clear();
		const { prefs } = make([model("a", "1"), model("b", "2")]);
		prefs.load("s");
		prefs.toggleFavModel("b", "2");
		prefs.toggleFavModel("gone", "x");
		prefs.toggleFavModel("a", "1");
		expect(prefs.favModelList.map((m) => `${m.provider}/${m.id}`)).toEqual(["b/2", "a/1"]);
	});

	test("starred models move up and down, past filtered-out favorites, and the order persists", () => {
		store.clear();
		const a = make([model("a", "1"), model("b", "2"), model("c", "3")]);
		a.prefs.load("s");
		a.prefs.toggleFavModel("a", "1");
		a.prefs.toggleFavModel("b", "2");
		a.prefs.toggleFavModel("c", "3");
		a.changed.length = 0;
		const keys = () => a.prefs.favModelList.map((m) => `${m.provider}/${m.id}`);

		// out of bounds / unknown: no change, no sync
		a.prefs.moveFavModel("a", "1", -1);
		a.prefs.moveFavModel("c", "3", 1);
		a.prefs.moveFavModel("zz", "9", 1);
		a.prefs.moveFavModel("a", "1", 1, ["a\u00001"]);
		expect(a.changed).toEqual([]);

		a.prefs.moveFavModel("c", "3", -1);
		expect(keys()).toEqual(["a/1", "c/3", "b/2"]);
		// with the picker filtered to a and b, a moves straight past the hidden c
		a.prefs.moveFavModel("a", "1", 1, ["a\u00001", "b\u00002"]);
		expect(keys()).toEqual(["b/2", "c/3", "a/1"]);
		expect(a.changed).toEqual(["favModels", "favModels"]);

		const b = make([model("a", "1"), model("b", "2"), model("c", "3")]);
		b.prefs.load("s");
		expect(b.prefs.favModelList.map((m) => `${m.provider}/${m.id}`)).toEqual(["b/2", "c/3", "a/1"]);
	});

	test("the notification delay accepts only the offered choices", () => {
		store.clear();
		const { prefs, changed } = make();
		prefs.load("s");
		expect(prefs.escalateMinutes).toBe(3);
		prefs.setEscalateMinutes(7); // not a choice
		prefs.setEscalateMinutes(3); // unchanged
		expect(changed).toEqual([]);
		prefs.setEscalateMinutes(10);
		expect(prefs.escalateMinutes).toBe(10);
		expect(changed).toEqual(["notificationPolicy"]);
		expect(store.get("pipaya.notify.escalate.s")).toBe("10");
	});

	test("quiet peers defaults on, persists per server and syncs inside notificationPolicy", () => {
		store.clear();
		const { prefs, changed } = make();
		prefs.load("s");
		expect(prefs.quietPeers).toBe(true);
		prefs.setQuietPeers(true); // unchanged
		expect(changed).toEqual([]);
		prefs.setQuietPeers(false);
		expect(changed).toEqual(["notificationPolicy"]);
		expect(store.get("pipaya.notify.quietPeers.s")).toBe("false");
		const ad = prefs.adapters("s");
		expect(ad.notificationPolicy!.read()).toEqual({ quietPeers: false });
		ad.notificationPolicy!.apply({ escalateMinutes: 5, quietPeers: true });
		expect(prefs.quietPeers).toBe(true);
		expect(ad.notificationPolicy!.read()).toEqual({ escalateMinutes: 5, quietPeers: true });
		prefs.load("s");
		expect(prefs.quietPeers).toBe(true);
	});

	test("notificationPolicyFor / setNotificationPolicyFor / applyNotificationPolicyFor read and write any serverId independently", () => {
		store.clear();
		const { prefs, changed } = make();
		prefs.load("s1");
		// s2 is not the open server: reads defaults, writes only s2 keys without disturbing s1 or firing s1 sync
		expect(prefs.notificationPolicyFor("s2")).toEqual({ escalateMinutes: 3, quietPeers: true });
		expect(prefs.setNotificationPolicyFor("s2", { quietPeers: false, escalateMinutes: 15 })).toEqual({ escalateMinutes: 15, quietPeers: false });
		expect(prefs.quietPeers).toBe(true);
		expect(prefs.escalateMinutes).toBe(3);
		expect(changed).toEqual([]);
		expect(store.get("pipaya.notify.quietPeers.s2")).toBe("false");
		expect(store.get("pipaya.notify.escalate.s2")).toBe("15");

		// applyNotificationPolicyFor ignores invalid choices and updates s1 live state when s1 is targeted
		expect(prefs.applyNotificationPolicyFor("s2", { escalateMinutes: 7, quietPeers: true })).toEqual({ escalateMinutes: 15, quietPeers: true });
		expect(prefs.applyNotificationPolicyFor("s1", { escalateMinutes: 30, quietPeers: false })).toEqual({ escalateMinutes: 30, quietPeers: false });
		expect(prefs.escalateMinutes).toBe(30);
		expect(prefs.quietPeers).toBe(false);

		// setNotificationPolicyFor on the open server delegates to reactive setters + sync notification
		prefs.setNotificationPolicyFor("s1", { escalateMinutes: 5 });
		expect(prefs.escalateMinutes).toBe(5);
		expect(changed).toEqual(["notificationPolicy"]);
	});

	test("damaged stored values fall back instead of breaking the load", () => {
		store.clear();
		store.set("pipaya.fav.models.s", JSON.stringify([1, "ok", null]));
		store.set("pipaya.fav.dirs.s", "{not json");
		store.set("pipaya.notify.escalate.s", JSON.stringify(99));
		const { prefs } = make();
		prefs.load("s");
		expect(prefs.favModels).toEqual(["ok"]);
		expect(prefs.favDirs).toEqual([]);
		expect(prefs.escalateMinutes).toBe(3);
	});

	test("the sync adapters offer only what this device chose, and apply what the server sends", () => {
		store.clear();
		const { prefs } = make();
		prefs.load("s");
		const ad = prefs.adapters("s");
		expect(ad.favModels!.read()).toBeUndefined();
		expect(ad.notificationPolicy!.read()).toBeUndefined();
		ad.favModels!.apply(["x", 5]);
		ad.notificationPolicy!.apply({ escalateMinutes: 15 });
		ad.notificationPolicy!.apply({ escalateMinutes: 8 }); // not a choice: ignored
		expect(prefs.favModels).toEqual(["x"]);
		expect(prefs.escalateMinutes).toBe(15);
		expect(ad.favModels!.read()).toEqual(["x"]);
		expect(ad.notificationPolicy!.read()).toEqual({ escalateMinutes: 15 });
	});

	test("clear forgets the open server", () => {
		store.clear();
		const { prefs } = make();
		prefs.load("s");
		prefs.toggleFavDir("/a");
		prefs.clear();
		expect(prefs.favDirs).toEqual([]);
		prefs.toggleFavDir("/b"); // no server in view: kept in memory only
		expect(store.get("pipaya.fav.dirs.s")).toBe(JSON.stringify(["/a"]));
	});
});

describe("extension requests", () => {
	const req = (title: string) => ({ owner: "x", ownerName: "X", kind: "confirm" as const, title });
	test("questions wait their turn: the second shows once the first is answered", async () => {
		const stopped = new ExtensionRequests();
		const ask = (owner: string, kind: "confirm" | "input") => stopped.ask({ owner, ownerName: owner, title: "t", kind } as never);
		const answers = [ask("x", "confirm"), ask("x", "input"), ask("y", "confirm")];
		await Bun.sleep(0);
		stopped.cancelOwner("x");
		expect(await answers[0]).toBe(false);
		expect(await answers[1]).toBeNull();
		await Bun.sleep(0);
		expect(stopped.dialog?.request.owner).toBe("y");
		stopped.answer(true);
		expect(await answers[2]).toBe(true);
		const r = new ExtensionRequests();
		const first = r.ask(req("one"));
		const second = r.ask(req("two"));
		await Promise.resolve();
		expect(r.dialog?.request.title).toBe("one");
		r.answer(true);
		expect(await first).toBe(true);
		await new Promise((f) => setTimeout(f, 0));
		expect(r.dialog?.request.title).toBe("two");
		r.answer(false);
		expect(await second).toBe(false);
		expect(r.dialog).toBeNull();
	});
	test("a second approval while one is open is refused, not queued", async () => {
		const r = new ExtensionRequests();
		const first = r.confirm("a");
		expect(await r.confirm("b")).toBe(false);
		expect(r.approval?.message).toBe("a");
		r.approve(true);
		expect(await first).toBe(true);
		expect(r.approval).toBeNull();
	});
});

describe("configuration servers", () => {
	const held = () => [
		{ id: "1", name: "home", baseUrl: "http://a:8787", token: "t1" },
		{ id: "2", name: "work", baseUrl: "http://b:8787", token: "t2" },
	];
	test("merge renames known addresses in place, adds new ones without a token, removes nothing", () => {
		const list = held();
		const first = list[0];
		mergeServers(list, [{ name: "Home", baseUrl: "http://a:8787" }, { name: "new", baseUrl: "http://c:8787" }]);
		expect(list[0]).toBe(first!);
		expect(list.map((s) => [s.name, s.token])).toEqual([["Home", "t1"], ["work", "t2"], ["new", ""]]);
	});
	test("replace keeps the document's list and order, ids and tokens of servers already held", () => {
		const out = replaceServers(held(), [{ name: "w", baseUrl: "http://b:8787" }, { name: "n", baseUrl: "http://c:8787" }]);
		expect(out.map((s) => s.name)).toEqual(["w", "n"]);
		expect(out[0]).toMatchObject({ id: "2", token: "t2" });
		expect(out[1]!.token).toBe("");
		expect(out[1]!.id).not.toBe("2");
	});
});

describe("pinned local server", () => {
	const local = { id: "l", name: "Local", baseUrl: "http://127.0.0.1:8788", token: "t", local: true };
	const a = { id: "a", name: "a", baseUrl: "http://a:8787", token: "1" };
	const b = { id: "b", name: "b", baseUrl: "http://b:8787", token: "2" };
	test("the local server moves to the front, once", () => {
		expect(pinLocal([a, local, b]).map((s) => s.id)).toEqual(["l", "a", "b"]);
		expect(pinLocal([a, b]).map((s) => s.id)).toEqual(["a", "b"]);
	});
	test("a list without it (a restored document) gets the held one back, without its old copy", () => {
		const stale = { ...local, local: undefined, id: "old" };
		expect(pinLocal([b, stale, a], local).map((s) => s.id)).toEqual(["l", "b", "a"]);
	});
});

describe("idle extension stores", () => {
	const make = (open: string | null, apis: Record<string, unknown> = {}) => new IdleExtensionStores({ openId: () => open, apiOf: (id) => (apis[id] as never) ?? null });

	test("the open server and a server not attached have no idle editor", () => {
		const idle = make("s1");
		expect(idle.of("s1")).toBeNull();
		expect(idle.of("s2")).toBeNull();
		expect(idle.of(null)).toBeNull();
	});
	test("attaching the open server, or one with no connection, does nothing", async () => {
		const idle = make("s1", {});
		await idle.attach("s1");
		await idle.attach("gone");
		expect(idle.tick).toBe(0);
	});
	test("dropping what was never attached resolves and changes nothing", async () => {
		const idle = make("s1");
		await idle.drop("s2");
		idle.handOver("s2");
		await idle.settled;
		expect(idle.tick).toBe(0);
	});
	test("another server's list is never the host's: no idle editor means no rows", () => {
		expect(make("s1").clientsOf("s2")).toEqual([]);
	});
});

describe("pairing flow", () => {
	const link = { baseUrl: "http://10.0.0.5:8787", code: "abcdefgh", name: "" };
	const make = () => {
		const added: unknown[] = [];
		return { added, flow: new PairingFlow({ add: (i) => (added.push(i), true), toast: () => {} }) };
	};

	test("a link only asks first: nothing is added before the user confirms", () => {
		const { flow, added } = make();
		flow.connect(link);
		expect(JSON.parse(JSON.stringify(flow.linking))).toEqual({ name: "10.0.0.5:8787", baseUrl: link.baseUrl, state: "confirm" });
		expect(added).toEqual([]);
	});
	test("the same code is taken once, until declining frees it", () => {
		const { flow } = make();
		flow.connect(link);
		flow.close();
		expect(flow.linking).toBeNull();
		flow.connect(link);
		expect(flow.linking?.state).toBe("confirm");
		flow.connect({ ...link, name: "other" }); // same code while the card is up: ignored
		expect(flow.linking?.name).toBe("10.0.0.5:8787");
	});
	test("confirming with no pending link does nothing", async () => {
		const { flow, added } = make();
		await flow.confirm();
		expect(flow.linking).toBeNull();
		expect(added).toEqual([]);
	});
});

describe("close guard", () => {
	const local = { id: "pc", name: "", baseUrl: "http://127.0.0.1:1", token: "t", local: true };
	const make = (o: { local?: typeof local; busy?: string[]; api?: unknown } = {}) => {
		const aborted: string[] = [];
		const api = "api" in o ? o.api : { abort: async (id: string) => void aborted.push(id) };
		const guard = new CloseGuard({ local: () => ("local" in o ? o.local : local), openId: () => "pc", openApi: () => api as never, busyIds: () => o.busy ?? [] });
		return { guard, aborted };
	};

	test("closes at once without a local server, without a connection, or with nothing running", async () => {
		expect(await make({ local: undefined }).guard.request()).toBe(true);
		expect(await make({ api: null, busy: ["a"] }).guard.request()).toBe(true);
		expect(await make({ busy: [] }).guard.request()).toBe(true);
	});
	test("running work asks; a second ask while it is open is refused; cancel keeps the window", async () => {
		const { guard, aborted } = make({ busy: ["a", "b"] });
		const first = guard.request();
		expect(guard.confirm?.count).toBe(2);
		expect(await guard.request()).toBe(false);
		guard.confirm!.cancel();
		expect(await first).toBe(false);
		expect(guard.confirm).toBeNull();
		expect(aborted).toEqual([]);
	});
	test("confirming stops every busy session, then lets the window close", async () => {
		const { guard, aborted } = make({ busy: ["a", "b"] });
		const asked = guard.request();
		guard.confirm!.confirm();
		expect(await asked).toBe(true);
		expect(aborted).toEqual(["a", "b"]);
		expect(guard.confirm).toBeNull();
	});
});

describe("session close guard", () => {
	const holds: Record<string, "working" | "asking"> = { busy: "working", q: "asking" };
	const make = () => new SessionCloseGuard((id) => holds[id] ?? null, (id) => `title ${id}`);

	test("an idle conversation closes at once, without asking", async () => {
		const guard = make();
		expect(await guard.request("idle")).toBe(true);
		expect(guard.ask).toBeNull();
	});
	test("a working one asks; cancel keeps it open", async () => {
		const guard = make();
		const asked = guard.request("busy");
		expect(guard.ask).toMatchObject({ id: "busy", title: "title busy", hold: "working" });
		guard.ask!.cancel();
		expect(await asked).toBe(false);
		expect(guard.ask).toBeNull();
	});
	test("confirming lets it close; a second request while asking is refused", async () => {
		const guard = make();
		const asked = guard.request("q");
		expect(guard.ask?.hold).toBe("asking");
		expect(await guard.request("busy")).toBe(false);
		expect(guard.ask?.id).toBe("q");
		guard.ask!.confirm();
		expect(await asked).toBe(true);
	});
});

describe("inactive server notificationPolicy and v0.10.9 sidebar fallback", () => {
	test("SidebarState.fallbackShared matches v0.10.9 'sidebar has an unknown field' and only persists legacy flag via markLegacyNoProjectNames", () => {
		const prevStorage = (globalThis as any).localStorage;
		const mem = new Map<string, string>();
		(globalThis as any).localStorage = {
			getItem: (k: string) => mem.get(k) ?? null,
			setItem: (k: string, v: string) => { mem.set(k, v); },
			removeItem: (k: string) => { mem.delete(k); },
		};
		try {
			const sb = new SidebarState();
			sb.setProjectName("srv-legacy", "/repo", "My Repo");
			sb.setDirName("srv-legacy", "/repo", "Repo Dir");
			const payload = sb.shared("srv-legacy")!;
			expect(payload.projectNames).toEqual({ "/repo": "My Repo" });

			// Unrelated 400 error returns undefined and does not mark legacy
			expect(sb.fallbackShared("srv-legacy", payload, new Error("invalid json"))).toBeUndefined();

			// Actual v0.10.9 error "sidebar has an unknown field" strips projectNames without marking legacy yet
			const stripped = sb.fallbackShared("srv-legacy", payload, new Error("sidebar has an unknown field"));
			expect(stripped).toBeDefined();
			expect(stripped?.projectNames).toBeUndefined();
			expect(stripped?.dirNames).toEqual({ "/repo": "Repo Dir" });
			// Before markLegacyNoProjectNames, shared() still includes projectNames
			expect(sb.shared("srv-legacy")?.projectNames).toEqual({ "/repo": "My Repo" });

			// Once retry succeeds, markLegacyNoProjectNames persists the flag
			sb.markLegacyNoProjectNames("srv-legacy");
			expect(sb.shared("srv-legacy")?.projectNames).toBeUndefined();
			expect(sb.projectName("srv-legacy", "/repo")).toBe("My Repo");

			// Server upgrade clears the legacy flag so projectNames sync resumes
			expect(sb.clearLegacyNoProjectNames("srv-legacy")).toBe(true);
			expect(sb.clearLegacyNoProjectNames("srv-legacy")).toBe(false);
			expect(sb.shared("srv-legacy")?.projectNames).toEqual({ "/repo": "My Repo" });
		} finally {
			(globalThis as any).localStorage = prevStorage;
		}
	});

	test("v0.10.9 -> v0.10.10 upgrade preserves local projectNames across initial pull while merging remote projects, then uploads them", async () => {
		const prevStorage = (globalThis as any).localStorage;
		const mem = new Map<string, string>();
		const storage = {
			getItem: (k: string) => mem.get(k) ?? null,
			setItem: (k: string, v: string) => { mem.set(k, v); },
			removeItem: (k: string) => { mem.delete(k); },
		};
		(globalThis as any).localStorage = storage;
		try {
			const { ServerSettingsSync } = await import("../src/lib/server-settings");
			const sb = new SidebarState();
			sb.setProjectName("srv1", "/repo", "My Local Repo");
			sb.markLegacyNoProjectNames("srv1");

			// Upgraded v0.10.10 server holds remote manual projects written by phone, without `projectNames` yet
			let remoteVal: unknown = { projects: [{ id: "p1", name: "PhoneProj", dirs: ["/a", "/b"] }] };
			let remoteAt = 100;
			const sync = new ServerSettingsSync({
				api: {
					clientSettings: async () => ({ settings: { sidebar: { value: remoteVal, updatedAt: remoteAt } } }),
					clientSetting: async () => ({ value: remoteVal, updatedAt: remoteAt }),
					putClientSetting: async (_k, v, at) => {
						remoteVal = v;
						remoteAt = at;
						return { value: v, updatedAt: at, applied: true };
					},
				},
				origin: "PC",
				storage,
				storageKey: "meta:upgrade",
				now: () => 200,
				debounceMs: 5,
				adapters: {
					sidebar: {
						read: () => sb.shared("srv1"),
						apply: (v) => sb.applyShared("srv1", v),
						fallback: (v, err) => sb.fallbackShared("srv1", v, err),
						onFallbackAccepted: () => sb.markLegacyNoProjectNames("srv1"),
					},
				},
			});
			// Initial pull happens BEFORE clearing legacy flag
			await sync.pull();
			expect(sb.projects.srv1).toEqual([{ id: "p1", name: "PhoneProj", dirs: ["/a", "/b"] }]);
			expect(sb.projectName("srv1", "/repo")).toBe("My Local Repo");

			// After pull, upgrade path clears legacy flag and triggers upload of preserved projectNames
			if (sb.clearLegacyNoProjectNames("srv1") && sb.hasProjectNames("srv1")) {
				sync.changed("sidebar");
			}
			await sync.flush();
			expect(JSON.parse(JSON.stringify(remoteVal))).toMatchObject({
				projects: [{ id: "p1", name: "PhoneProj", dirs: ["/a", "/b"] }],
				projectNames: { "/repo": "My Local Repo" },
			});
		} finally {
			(globalThis as any).localStorage = prevStorage;
		}
	});

	test("multi-device v0.10.9 upgrade merges local-only projectNames with already-migrated remote names and skips onEdit while legacy", () => {
		const prevStorage = (globalThis as any).localStorage;
		const mem = new Map<string, string>();
		(globalThis as any).localStorage = {
			getItem: (k: string) => mem.get(k) ?? null,
			setItem: (k: string, v: string) => { mem.set(k, v); },
			removeItem: (k: string) => { mem.delete(k); },
		};
		try {
			const sb = new SidebarState();
			const edits: string[] = [];
			sb.onEdit = (id) => edits.push(id);
			sb.markLegacyNoProjectNames("srv1");

			// Editing projectName on a v0.10.9 legacy server saves locally WITHOUT emitting onEdit (never clobbers remote projects)
			sb.setProjectName("srv1", "/r2", "Beta");
			sb.setProjectName("srv1", "/shared", "LocalShared");
			expect(edits).toEqual([]);

			// Device A already upgraded and uploaded { /r1: "Alpha", /shared: "RemoteShared" }.
			// Device B pulls it: remote wins on collision, local-only /r2 is preserved, and migration upload is flagged!
			sb.applyShared("srv1", { projectNames: { "/r1": "Alpha", "/shared": "RemoteShared" } });
			expect(sb.projectName("srv1", "/r1")).toBe("Alpha");
			expect(sb.projectName("srv1", "/r2")).toBe("Beta");
			expect(sb.projectName("srv1", "/shared")).toBe("RemoteShared");
			expect(sb.consumeProjectNamesMigration("srv1")).toBe(true);
			expect(sb.consumeProjectNamesMigration("srv1")).toBe(false);

			// Once migration PUT settles, subsequent remote deletes propagate normally
			sb.clearProjectNamesMerge("srv1");
			sb.applyShared("srv1", { projectNames: { "/r1": "Alpha" } });
			expect(sb.projectName("srv1", "/r2")).toBeUndefined();
		} finally {
			(globalThis as any).localStorage = prevStorage;
		}
	});

	test("real SidebarState preserves local Beta when newer Alpha SSE arrives BEFORE B's scheduled migration PUT, and normal non-legacy offline name deletion stays deleted", async () => {
		const prevStorage = (globalThis as any).localStorage;
		const mem = new Map<string, string>();
		const storage = {
			getItem: (k: string) => mem.get(k) ?? null,
			setItem: (k: string, v: string) => { mem.set(k, v); },
			removeItem: (k: string) => { mem.delete(k); },
		};
		(globalThis as any).localStorage = storage;
		try {
			const { ServerSettingsSync, markSyncDirty } = await import("../src/lib/server-settings");
			// Part 1 (H2): Real SidebarState B clears legacy after pull, schedules PUT, then A's newer Alpha SSE lands BEFORE B's PUT fires!
			let remoteVal: Record<string, unknown> = { projects: [] };
			let remoteAt = 100;
			const api = {
				clientSettings: async () => ({ settings: { sidebar: { value: remoteVal, updatedAt: remoteAt } } }),
				clientSetting: async () => ({ value: remoteVal, updatedAt: remoteAt }),
				putClientSetting: async (_k: string, v: unknown, at: number, _o: string, _s?: AbortSignal, extra?: { mergeProjectNames?: boolean }) => {
					const inc = v as Record<string, unknown>;
					if (remoteAt > at) return { value: remoteVal, updatedAt: remoteAt, applied: false };
					let next = inc;
					if (extra?.mergeProjectNames && remoteVal.projectNames && typeof remoteVal.projectNames === "object") {
						next = { ...inc, projectNames: { ...(remoteVal.projectNames as Record<string, string>), ...((inc.projectNames ?? {}) as Record<string, string>) } };
					}
					remoteVal = JSON.parse(JSON.stringify(next));
					remoteAt = at;
					return { value: remoteVal, updatedAt: remoteAt, applied: true };
				},
			};
			const sbB = new SidebarState();
			sbB.setProjectName("srv1", "/r2", "Beta");
			sbB.markLegacyNoProjectNames("srv1");
			let clockB = 200;
			const syncB = new ServerSettingsSync({
				api,
				origin: "B",
				storage,
				storageKey: "meta:real-h2",
				now: () => clockB,
				debounceMs: 30,
				onPulled: (keys) => {
					if (keys.has("sidebar") && sbB.clearLegacyNoProjectNames("srv1") && sbB.hasProjectNames("srv1")) {
						syncB.changed("sidebar");
					}
				},
				onApplied: (k) => {
					if (k === "sidebar" && sbB.consumeProjectNamesMigration("srv1")) syncB.changed("sidebar");
				},
				adapters: {
					sidebar: {
						read: () => sbB.shared("srv1"),
						apply: (v) => sbB.applyShared("srv1", v),
						deferPush: () => sbB.isLegacyNoProjectNames("srv1"),
						beforeDirtyPush: (rv) => sbB.mergeLegacyProjectNamesBeforePush("srv1", rv),
						putExtra: () => (sbB.wantsProjectNamesMerge("srv1") ? { mergeProjectNames: true } : undefined),
						onPutSettled: () => sbB.clearProjectNamesMerge("srv1"),
					},
				},
			});
			await syncB.pull();
			// B's migration PUT (at=200) is now debounced (30ms) and has NOT fired yet.
			// Device A writes newer Alpha@210 and SSE arrives on B BEFORE B's PUT fires!
			remoteVal = { projects: [{ id: "pA", name: "ProjA", dirs: ["/x", "/y"] }], projectNames: { "/r1": "Alpha" } };
			remoteAt = 210;
			clockB = 220;
			await syncB.onEvent({ key: "sidebar", updatedAt: 210, origin: "A" });
			// Wait for B's re-scheduled migration PUT to fire
			await new Promise((r) => setTimeout(r, 60));
			// Both server and B MUST hold A's latest projects AND BOTH Alpha and Beta!
			expect(sbB.projects.srv1).toEqual([{ id: "pA", name: "ProjA", dirs: ["/x", "/y"] }]);
			expect(sbB.projectName("srv1", "/r1")).toBe("Alpha");
			expect(sbB.projectName("srv1", "/r2")).toBe("Beta");
			expect(remoteVal.projectNames).toEqual({ "/r1": "Alpha", "/r2": "Beta" });

			// Part 2 (Medium): Normal upgraded (non-legacy) device deletes the ONLY value in sidebar (no dirOrder!) offline -> pull MUST upload the clear so server & reconnected clients drop it too!
			remoteVal = { projects: [], projectNames: { "/r1": "OldName" } };
			remoteAt = 300;
			const sbNorm = new SidebarState();
			sbNorm.setProjectName("srv2", "/r1", "OldName");
			storage.setItem("meta:norm-del", JSON.stringify({ sidebar: { at: 350, dirty: true, base: 300 } }));
			// User clears /r1 offline (sidebar is now completely empty)
			sbNorm.setProjectName("srv2", "/r1", "");
			expect(sbNorm.projectName("srv2", "/r1")).toBeUndefined();
			expect(sbNorm.shared("srv2")).toBeUndefined();
			const syncNorm = new ServerSettingsSync({
				api,
				origin: "N",
				storage,
				storageKey: "meta:norm-del",
				now: () => 360,
				debounceMs: 5,
				adapters: {
					sidebar: {
						read: (includeEmpty) => sbNorm.shared("srv2", includeEmpty),
						apply: (v) => sbNorm.applyShared("srv2", v),
						beforeDirtyPush: (rv) => sbNorm.mergeLegacyProjectNamesBeforePush("srv2", rv),
					},
				},
			});
			await syncNorm.pull();
			expect(sbNorm.projectName("srv2", "/r1")).toBeUndefined();
			expect(remoteVal.projectNames).toBeUndefined();

			// Part 3 (R6/R7 H1): Deleting Beta while migration PUT #1 is in flight preserves server-merged Alpha WITHOUT reviving Beta in PUT #2
			let r6Val: Record<string, unknown> = { projects: [] };
			let r6At = 100;
			const put1Gate = Promise.withResolvers<void>();
			let putCount = 0;
			const r6Api = {
				clientSettings: async () => ({ settings: { sidebar: { value: r6Val, updatedAt: r6At } } }),
				clientSetting: async () => ({ value: r6Val, updatedAt: r6At }),
				putClientSetting: async (_k: string, v: unknown, at: number, _o: string, _s?: AbortSignal, extra?: { mergeProjectNames?: boolean }) => {
					putCount++;
					const inc = v as Record<string, unknown>;
					if (r6At > at) return { value: r6Val, updatedAt: r6At, applied: false };
					let next = inc;
					if (extra?.mergeProjectNames && r6Val.projectNames && typeof r6Val.projectNames === "object") {
						next = { ...inc, projectNames: { ...(r6Val.projectNames as Record<string, string>), ...((inc.projectNames ?? {}) as Record<string, string>) } };
					}
					const snap = JSON.parse(JSON.stringify(next));
					r6Val = snap;
					r6At = at;
					if (putCount === 1) await put1Gate.promise;
					return { value: snap, updatedAt: at, applied: true };
				},
			};
			const sbR6 = new SidebarState();
			sbR6.setProjectName("srv3", "/r2", "Beta");
			sbR6.markLegacyNoProjectNames("srv3");
			let clk3 = 200;
			const sync3 = new ServerSettingsSync({
				api: r6Api,
				origin: "B",
				storage,
				storageKey: "meta:r6-h1",
				now: () => clk3,
				debounceMs: 5,
				onPulled: (keys) => {
					if (keys.has("sidebar") && sbR6.clearLegacyNoProjectNames("srv3") && sbR6.hasProjectNames("srv3")) {
						sync3.changed("sidebar");
					}
				},
				adapters: {
					sidebar: {
						read: (includeEmpty) => sbR6.shared("srv3", includeEmpty),
						apply: (v) => sbR6.applyShared("srv3", v),
						deferPush: () => sbR6.isLegacyNoProjectNames("srv3"),
						beforeDirtyPush: (rv, sv) => sbR6.mergeLegacyProjectNamesBeforePush("srv3", rv, sv),
						onRemoteMatched: (rv) => sbR6.confirmRemoteProjectNames("srv3", rv),
						putExtra: () => (sbR6.wantsProjectNamesMerge("srv3") ? { mergeProjectNames: true } : undefined),
						onPutSettled: () => sbR6.clearProjectNamesMerge("srv3"),
					},
				},
			});
			await sync3.pull();
			// Before PUT #1 hits the server, A already wrote Alpha@150
			r6Val = { projects: [], projectNames: { "/r1": "Alpha" } };
			r6At = 150;
			await new Promise((r) => setTimeout(r, 20)); // PUT #1 now in flight (merged Alpha + Beta on server, response held)
			expect(putCount).toBe(1);
			// User DELETES Beta while PUT #1 is still in flight, AND a delayed SSE GET arrives reading { Alpha, Beta }@200 before PUT #1 resolves!
			clk3 = 210;
			sbR6.setProjectName("srv3", "/r2", "");
			sync3.changed("sidebar");
			await sync3.onEvent({ key: "sidebar", updatedAt: 150, origin: "A" });
			put1Gate.resolve();
			await new Promise((r) => setTimeout(r, 50));
			expect(putCount).toBe(2);
			expect(r6Val.projectNames).toEqual({ "/r1": "Alpha" });
			expect(sbR6.projectName("srv3", "/r1")).toBe("Alpha");
			expect(sbR6.projectName("srv3", "/r2")).toBeUndefined();

			// Part 3b (R8 H1 same-key preservation): Server's older-timestamp merge branch keeps newer `x: "New"` and adds `y: "Beta"` (applied: true).
			// While PUT #1 is in flight, B pins `/p` without touching `x` or `y` -> PUT #2 MUST keep `x: "New"`, `y: "Beta"`, and pinned `/p`!
			let r8Val: Record<string, unknown> = { projects: [] };
			let r8At = 100;
			const r8Put1Gate = Promise.withResolvers<void>();
			let r8Puts = 0;
			const r8Api = {
				clientSettings: async () => ({ settings: { sidebar: { value: r8Val, updatedAt: r8At } } }),
				clientSetting: async () => ({ value: r8Val, updatedAt: r8At }),
				putClientSetting: async (_k: string, v: unknown, at: number, _o: string, _s?: AbortSignal, extra?: { mergeProjectNames?: boolean }) => {
					r8Puts++;
					const inc = v as Record<string, unknown>;
					if (r8At > at) {
						// Mirror real server `ClientSettings.put` older-timestamp mergeProjectNames branch: keep server's newer same-key values and add missing keys!
						if (extra?.mergeProjectNames && inc.projectNames && typeof inc.projectNames === "object") {
							const curNames = (r8Val.projectNames ?? {}) as Record<string, string>;
							const incNames = inc.projectNames as Record<string, string>;
							const merged = { ...incNames, ...curNames };
							if (Object.keys(merged).length > Object.keys(curNames).length) {
								const nextVal = JSON.parse(JSON.stringify({ ...r8Val, projectNames: merged }));
								const nextAt = Math.max(r8At, at) + 1;
								r8Val = nextVal;
								r8At = nextAt;
								if (r8Puts === 1) await r8Put1Gate.promise;
								return { value: nextVal, updatedAt: nextAt, applied: true };
							}
						}
						return { value: r8Val, updatedAt: r8At, applied: false };
					}
					const snap = JSON.parse(JSON.stringify(inc));
					r8Val = snap;
					r8At = at;
					if (r8Puts === 1) await r8Put1Gate.promise;
					return { value: snap, updatedAt: at, applied: true };
				},
			};
			const sbR8 = new SidebarState();
			sbR8.setProjectName("srv8", "/x", "Old");
			sbR8.setProjectName("srv8", "/y", "Beta");
			sbR8.markLegacyNoProjectNames("srv8");
			let clk8 = 200;
			const sync8 = new ServerSettingsSync({
				api: r8Api,
				origin: "B",
				storage,
				storageKey: "meta:r8-samekey",
				now: () => clk8,
				debounceMs: 5,
				onPulled: (keys) => {
					if (keys.has("sidebar") && sbR8.clearLegacyNoProjectNames("srv8") && sbR8.hasProjectNames("srv8")) {
						sync8.changed("sidebar");
					}
				},
				adapters: {
					sidebar: {
						read: (includeEmpty) => sbR8.shared("srv8", includeEmpty),
						apply: (v) => sbR8.applyShared("srv8", v),
						deferPush: () => sbR8.isLegacyNoProjectNames("srv8"),
						beforeDirtyPush: (rv, sv) => sbR8.mergeLegacyProjectNamesBeforePush("srv8", rv, sv),
						onRemoteMatched: (rv) => sbR8.confirmRemoteProjectNames("srv8", rv),
						putExtra: () => (sbR8.wantsProjectNamesMerge("srv8") ? { mergeProjectNames: true } : undefined),
						onPutSettled: () => sbR8.clearProjectNamesMerge("srv8"),
					},
				},
			});
			await sync8.pull();
			// Before PUT #1 (@200) hits server, A writes { /x: "New" }@210
			r8Val = { projects: [], projectNames: { "/x": "New" } };
			r8At = 210;
			await new Promise((r) => setTimeout(r, 20)); // PUT #1 runs older-timestamp merge -> { /x: "New", /y: "Beta" }@211, response held
			expect(r8Puts).toBe(1);
			// While PUT #1 is held, B pins `/p` without editing `/x` or `/y`
			clk8 = 250;
			sbR8.togglePinned("srv8", "/p");
			sync8.changed("sidebar");
			r8Put1Gate.resolve();
			await new Promise((r) => setTimeout(r, 50));
			expect(r8Puts).toBe(2);
			expect(r8Val.projectNames).toEqual({ "/x": "New", "/y": "Beta" });
			expect(r8Val.pinnedDirs).toEqual(["/p"]);
			expect(sbR8.projectName("srv8", "/x")).toBe("New");
			expect(sbR8.projectName("srv8", "/y")).toBe("Beta");

			// Part 3c (R9/R10 H1): A's @210 ALREADY has `/x: "New", /y: "Beta"` -> server snapshots `applied: false` @210 (held).
			// While PUT #1 is held, A adds `/z: "Gamma"` @230, B pins `/p` @250, and B processes A's SSE @230 BEFORE the stale @210
			// rejection returns -> PUT #2 MUST merge from @230 and keep `/x: "New"`, `/y: "Beta"`, `/z: "Gamma"`, and `/p`!
			let r9Val: Record<string, unknown> = { projects: [] };
			let r9At = 100;
			const r9Put1Gate = Promise.withResolvers<void>();
			let r9Puts = 0;
			const r9Api = {
				clientSettings: async () => ({ settings: { sidebar: { value: JSON.parse(JSON.stringify(r9Val)), updatedAt: r9At } } }),
				clientSetting: async () => ({ value: JSON.parse(JSON.stringify(r9Val)), updatedAt: r9At }),
				putClientSetting: async (_k: string, v: unknown, at: number, _o: string, _s?: AbortSignal, extra?: { mergeProjectNames?: boolean }) => {
					r9Puts++;
					const inc = v as Record<string, unknown>;
					if (r9At > at) {
						if (extra?.mergeProjectNames && inc.projectNames && typeof inc.projectNames === "object") {
							const curNames = (r9Val.projectNames ?? {}) as Record<string, string>;
							const incNames = inc.projectNames as Record<string, string>;
							const merged = { ...incNames, ...curNames };
							if (Object.keys(merged).length > Object.keys(curNames).length) {
								const nextVal = JSON.parse(JSON.stringify({ ...r9Val, projectNames: merged }));
								const nextAt = Math.max(r9At, at) + 1;
								r9Val = nextVal;
								r9At = nextAt;
								if (r9Puts === 1) await r9Put1Gate.promise;
								return { value: nextVal, updatedAt: nextAt, applied: true };
							}
						}
						const rejSnap = JSON.parse(JSON.stringify(r9Val));
						const rejAt = r9At;
						if (r9Puts === 1) await r9Put1Gate.promise;
						return { value: rejSnap, updatedAt: rejAt, applied: false };
					}
					let next = inc;
					if (extra?.mergeProjectNames && r9Val.projectNames && typeof r9Val.projectNames === "object") {
						next = { ...inc, projectNames: { ...(r9Val.projectNames as Record<string, string>), ...((inc.projectNames ?? {}) as Record<string, string>) } };
					}
					const snap = JSON.parse(JSON.stringify(next));
					r9Val = snap;
					r9At = at;
					return { value: snap, updatedAt: at, applied: true };
				},
			};
			const sbR9 = new SidebarState();
			sbR9.setProjectName("srv9", "/x", "Old");
			sbR9.setProjectName("srv9", "/y", "Beta");
			sbR9.markLegacyNoProjectNames("srv9");
			let clk9 = 200;
			const sync9 = new ServerSettingsSync({
				api: r9Api,
				origin: "B",
				storage,
				storageKey: "meta:r9-rejected",
				now: () => clk9,
				debounceMs: 5,
				onPulled: (keys) => {
					if (keys.has("sidebar") && sbR9.clearLegacyNoProjectNames("srv9") && sbR9.hasProjectNames("srv9")) {
						sync9.changed("sidebar");
					}
				},
				adapters: {
					sidebar: {
						read: (includeEmpty) => sbR9.shared("srv9", includeEmpty),
						apply: (v) => sbR9.applyShared("srv9", v),
						deferPush: () => sbR9.isLegacyNoProjectNames("srv9"),
						beforeDirtyPush: (rv, sv) => sbR9.mergeLegacyProjectNamesBeforePush("srv9", rv, sv),
						onRemoteMatched: (rv, sv) => sbR9.confirmRemoteProjectNames("srv9", rv, sv),
						putExtra: () => (sbR9.wantsProjectNamesMerge("srv9") ? { mergeProjectNames: true } : undefined),
						onPutSettled: () => sbR9.clearProjectNamesMerge("srv9"),
					},
				},
			});
			await sync9.pull();
			// Before PUT #1 (@200) hits server, A already wrote BOTH `/x: "New"` and `/y: "Beta"` at @210 -> PUT #1 snapshots applied: false @210
			r9Val = { projects: [], projectNames: { "/x": "New", "/y": "Beta" } };
			r9At = 210;
			await new Promise((r) => setTimeout(r, 20));
			expect(r9Puts).toBe(1);
			// While PUT #1's @210 rejection is held: A adds `/z: "Gamma"` @230, B pins `/p` @250, and B processes SSE @230 first!
			r9Val = { projects: [], projectNames: { "/x": "New", "/y": "Beta", "/z": "Gamma" } };
			r9At = 230;
			clk9 = 250;
			sbR9.togglePinned("srv9", "/p");
			sync9.changed("sidebar");
			await sync9.onEvent({ key: "sidebar", updatedAt: 230, origin: "A" });
			r9Put1Gate.resolve();
			await new Promise((r) => setTimeout(r, 50));
			expect(r9Puts).toBe(2);
			expect(r9Val.projectNames).toEqual({ "/x": "New", "/y": "Beta", "/z": "Gamma" });
			expect(r9Val.pinnedDirs).toEqual(["/p"]);
			expect(sbR9.projectName("srv9", "/x")).toBe("New");
			expect(sbR9.projectName("srv9", "/y")).toBe("Beta");
			expect(sbR9.projectName("srv9", "/z")).toBe("Gamma");
			expect(sbR9.isPinned("srv9", "/p")).toBe(true);
			expect(sbR9.wantsProjectNamesMerge("srv9")).toBe(false);

			// Part 3d (R11 H1 #1 — same-millisecond @210 overwrite): A writes `/z: "Gamma"` at the EXACT SAME timestamp @210
			// while PUT #1's @210 rejection is held. B pins `/p` @250 and processes SSE @210 before PUT #1 resolves ->
			// sync resolves the @210 tie synchronously before PUT #2 so `/z: "Gamma"` is preserved on server and client!
			let r11Val: Record<string, unknown> = { projects: [] };
			let r11At = 100;
			const r11Put1Gate = Promise.withResolvers<void>();
			let r11Puts = 0;
			const r11Api = {
				clientSettings: async () => ({ settings: { sidebar: { value: JSON.parse(JSON.stringify(r11Val)), updatedAt: r11At } } }),
				clientSetting: async () => ({ value: JSON.parse(JSON.stringify(r11Val)), updatedAt: r11At }),
				putClientSetting: async (_k: string, v: unknown, at: number, _o: string, _s?: AbortSignal, extra?: { mergeProjectNames?: boolean }) => {
					r11Puts++;
					const inc = v as Record<string, unknown>;
					if (r11At > at) {
						const rejSnap = JSON.parse(JSON.stringify(r11Val));
						const rejAt = r11At;
						if (r11Puts === 1) await r11Put1Gate.promise;
						return { value: rejSnap, updatedAt: rejAt, applied: false };
					}
					let next = inc;
					if (extra?.mergeProjectNames && r11Val.projectNames && typeof r11Val.projectNames === "object") {
						next = { ...inc, projectNames: { ...(r11Val.projectNames as Record<string, string>), ...((inc.projectNames ?? {}) as Record<string, string>) } };
					}
					const snap = JSON.parse(JSON.stringify(next));
					r11Val = snap;
					r11At = at;
					return { value: snap, updatedAt: at, applied: true };
				},
			};
			const sbR11 = new SidebarState();
			sbR11.setProjectName("srv11", "/x", "Old");
			sbR11.setProjectName("srv11", "/y", "Beta");
			sbR11.markLegacyNoProjectNames("srv11");
			let clk11 = 200;
			const sync11 = new ServerSettingsSync({
				api: r11Api,
				origin: "B",
				storage,
				storageKey: "meta:r11-tie",
				now: () => clk11,
				debounceMs: 5,
				onPulled: (keys) => {
					if (keys.has("sidebar") && sbR11.clearLegacyNoProjectNames("srv11") && sbR11.hasProjectNames("srv11")) {
						sync11.changed("sidebar");
					}
				},
				adapters: {
					sidebar: {
						read: (includeEmpty) => sbR11.shared("srv11", includeEmpty),
						apply: (v) => sbR11.applyShared("srv11", v),
						deferPush: () => sbR11.isLegacyNoProjectNames("srv11"),
						beforeDirtyPush: (rv, sv) => sbR11.mergeLegacyProjectNamesBeforePush("srv11", rv, sv),
						onRemoteMatched: (rv, sv) => sbR11.confirmRemoteProjectNames("srv11", rv, sv),
						putExtra: () => (sbR11.wantsProjectNamesMerge("srv11") ? { mergeProjectNames: true } : undefined),
						onPutSettled: () => sbR11.clearProjectNamesMerge("srv11"),
					},
				},
			});
			await sync11.pull();
			r11Val = { projects: [], projectNames: { "/x": "New", "/y": "Beta" } };
			r11At = 210;
			await new Promise((r) => setTimeout(r, 20));
			expect(r11Puts).toBe(1);
			// A writes `/z: "Gamma"` at the EXACT SAME ms @210 (server accepts ties)
			r11Val = { projects: [], projectNames: { "/x": "New", "/y": "Beta", "/z": "Gamma" } };
			r11At = 210;
			clk11 = 250;
			sbR11.togglePinned("srv11", "/p");
			sync11.changed("sidebar");
			await sync11.onEvent({ key: "sidebar", updatedAt: 210, origin: "A" });
			r11Put1Gate.resolve();
			await new Promise((r) => setTimeout(r, 50));
			expect(r11Puts).toBe(2);
			expect(r11Val.projectNames).toEqual({ "/x": "New", "/y": "Beta", "/z": "Gamma" });
			expect(r11Val.pinnedDirs).toEqual(["/p"]);
			expect(sbR11.projectName("srv11", "/x")).toBe("New");
			expect(sbR11.projectName("srv11", "/y")).toBe("Beta");
			expect(sbR11.projectName("srv11", "/z")).toBe("Gamma");
			expect(sbR11.isPinned("srv11", "/p")).toBe(true);

			// Part 3e (R11 H1 #2 — clamped PUT #1 @250->210 with NO re-edit while newer SSE @230 with `/z: "Gamma"` arrives):
			// When PUT #1 resolves (applied: true, updatedAt: 210), sync MUST synchronously apply @230 (NEVER revert UI/meta
			// back to @210) so an immediate pin `/p` @260 preserves `/z: "Gamma"`!
			let r11bVal: Record<string, unknown> = { projects: [] };
			let r11bAt = 100;
			const r11bPut1Gate = Promise.withResolvers<void>();
			let r11bPuts = 0;
			const r11bApi = {
				clientSettings: async () => ({ settings: { sidebar: { value: JSON.parse(JSON.stringify(r11bVal)), updatedAt: r11bAt } } }),
				clientSetting: async () => ({ value: JSON.parse(JSON.stringify(r11bVal)), updatedAt: r11bAt }),
				putClientSetting: async (_k: string, v: unknown, at: number, _o: string, _s?: AbortSignal, extra?: { mergeProjectNames?: boolean }) => {
					r11bPuts++;
					const inc = v as Record<string, unknown>;
					// First PUT (@250) is clamped by server clock to @210 and merges existing Alpha
					const stamped = r11bPuts === 1 ? 210 : at;
					if (r11bAt > stamped) return { value: JSON.parse(JSON.stringify(r11bVal)), updatedAt: r11bAt, applied: false };
					let next = inc;
					if (extra?.mergeProjectNames && r11bVal.projectNames && typeof r11bVal.projectNames === "object") {
						next = { ...inc, projectNames: { ...(r11bVal.projectNames as Record<string, string>), ...((inc.projectNames ?? {}) as Record<string, string>) } };
					}
					const snap = JSON.parse(JSON.stringify(next));
					r11bVal = snap;
					r11bAt = stamped;
					if (r11bPuts === 1) await r11bPut1Gate.promise;
					return { value: snap, updatedAt: stamped, applied: true };
				},
			};
			const sbR11b = new SidebarState();
			sbR11b.setProjectName("srv11b", "/y", "Beta");
			sbR11b.markLegacyNoProjectNames("srv11b");
			let clk11b = 250;
			const sync11b = new ServerSettingsSync({
				api: r11bApi,
				origin: "B",
				storage,
				storageKey: "meta:r11-clamped",
				now: () => clk11b,
				debounceMs: 5,
				onPulled: (keys) => {
					if (keys.has("sidebar") && sbR11b.clearLegacyNoProjectNames("srv11b") && sbR11b.hasProjectNames("srv11b")) {
						sync11b.changed("sidebar");
					}
				},
				adapters: {
					sidebar: {
						read: (includeEmpty) => sbR11b.shared("srv11b", includeEmpty),
						apply: (v) => sbR11b.applyShared("srv11b", v),
						deferPush: () => sbR11b.isLegacyNoProjectNames("srv11b"),
						beforeDirtyPush: (rv, sv) => sbR11b.mergeLegacyProjectNamesBeforePush("srv11b", rv, sv),
						onRemoteMatched: (rv, sv) => sbR11b.confirmRemoteProjectNames("srv11b", rv, sv),
						putExtra: () => (sbR11b.wantsProjectNamesMerge("srv11b") ? { mergeProjectNames: true } : undefined),
						onPutSettled: () => sbR11b.clearProjectNamesMerge("srv11b"),
					},
				},
			});
			await sync11b.pull();
			// Before PUT #1 hits server, A wrote Alpha @150 -> PUT #1 merges { Alpha, Beta } clamped to @210 (held)
			r11bVal = { projects: [], projectNames: { "/x": "Alpha" } };
			r11bAt = 150;
			await new Promise((r) => setTimeout(r, 20));
			expect(r11bPuts).toBe(1);
			// While PUT #1 response is held (NO local re-edit!), A adds `/z: "Gamma"` @230 and B processes SSE @230
			r11bVal = { projects: [], projectNames: { "/x": "Alpha", "/y": "Beta", "/z": "Gamma" } };
			r11bAt = 230;
			await sync11b.onEvent({ key: "sidebar", updatedAt: 230, origin: "A" });
			// Release PUT #1's clamped @210 response -> sync MUST apply @230 synchronously (NOT revert to @210!)
			r11bPut1Gate.resolve();
			await new Promise((r) => setTimeout(r, 20));
			expect(sbR11b.projectName("srv11b", "/z")).toBe("Gamma");
			// Immediately pin `/p` @260 -> PUT #2 must keep Alpha, Beta, Gamma AND `/p`!
			clk11b = 260;
			sbR11b.togglePinned("srv11b", "/p");
			sync11b.changed("sidebar");
			await sync11b.flush();
			expect(r11bPuts).toBe(2);
			expect(r11bVal.projectNames).toEqual({ "/x": "Alpha", "/y": "Beta", "/z": "Gamma" });
			expect(r11bVal.pinnedDirs).toEqual(["/p"]);
			expect(sbR11b.projectName("srv11b", "/z")).toBe("Gamma");
			expect(sbR11b.isPinned("srv11b", "/p")).toBe(true);

			// Part 3f (R12 H1 #1 — confirmation GET races with a later same-ms @210 SSE):
			// Confirmation GET reads `/z: "Gamma" @210` (held on gate); meanwhile A writes `/z: "Delta" @210` and B processes
			// SSE @210 (`known = Delta`). When stale confirmation GET resolves, sync MUST NOT overwrite `known` with Gamma ->
			// PUT #2 preserves `/z: "Delta"` on both server and client!
			let r12Val: Record<string, unknown> = { projects: [] };
			let r12At = 100;
			const r12Put1Gate = Promise.withResolvers<void>();
			const r12ConfirmGate = Promise.withResolvers<void>();
			const r12ConfirmStarted = Promise.withResolvers<void>();
			let r12Puts = 0;
			let r12Gets = 0;
			const r12Api = {
				clientSettings: async () => ({ settings: { sidebar: { value: JSON.parse(JSON.stringify(r12Val)), updatedAt: r12At } } }),
				clientSetting: async () => {
					r12Gets++;
					const snap = { value: JSON.parse(JSON.stringify(r12Val)), updatedAt: r12At };
					// GET #1 is the first SSE (@210 Gamma); GET #2 is the confirmation GET (read Gamma, hold until SSE #2 reads Delta!)
					if (r12Gets === 2) {
						r12ConfirmStarted.resolve();
						await r12ConfirmGate.promise;
					}
					return snap;
				},
				putClientSetting: async (_k: string, v: unknown, at: number, _o: string, _s?: AbortSignal, extra?: { mergeProjectNames?: boolean }) => {
					r12Puts++;
					const inc = v as Record<string, unknown>;
					if (r12At > at) {
						const rejSnap = JSON.parse(JSON.stringify(r12Val));
						const rejAt = r12At;
						if (r12Puts === 1) await r12Put1Gate.promise;
						return { value: rejSnap, updatedAt: rejAt, applied: false };
					}
					let next = inc;
					if (extra?.mergeProjectNames && r12Val.projectNames && typeof r12Val.projectNames === "object") {
						next = { ...inc, projectNames: { ...(r12Val.projectNames as Record<string, string>), ...((inc.projectNames ?? {}) as Record<string, string>) } };
					}
					const snap = JSON.parse(JSON.stringify(next));
					r12Val = snap;
					r12At = at;
					return { value: snap, updatedAt: at, applied: true };
				},
			};
			const sbR12 = new SidebarState();
			sbR12.setProjectName("srv12", "/x", "Old");
			sbR12.setProjectName("srv12", "/y", "Beta");
			sbR12.markLegacyNoProjectNames("srv12");
			let clk12 = 200;
			const sync12 = new ServerSettingsSync({
				api: r12Api,
				origin: "B",
				storage,
				storageKey: "meta:r12-race",
				now: () => clk12,
				debounceMs: 5,
				onPulled: (keys) => {
					if (keys.has("sidebar") && sbR12.clearLegacyNoProjectNames("srv12") && sbR12.hasProjectNames("srv12")) {
						sync12.changed("sidebar");
					}
				},
				adapters: {
					sidebar: {
						read: (includeEmpty) => sbR12.shared("srv12", includeEmpty),
						apply: (v) => sbR12.applyShared("srv12", v),
						deferPush: () => sbR12.isLegacyNoProjectNames("srv12"),
						beforeDirtyPush: (rv, sv) => sbR12.mergeLegacyProjectNamesBeforePush("srv12", rv, sv),
						onRemoteMatched: (rv, sv) => sbR12.confirmRemoteProjectNames("srv12", rv, sv),
						putExtra: () => (sbR12.wantsProjectNamesMerge("srv12") ? { mergeProjectNames: true } : undefined),
						onPutSettled: () => sbR12.clearProjectNamesMerge("srv12"),
					},
				},
			});
			await sync12.pull();
			r12Val = { projects: [], projectNames: { "/x": "New", "/y": "Beta" } };
			r12At = 210;
			await new Promise((r) => setTimeout(r, 20));
			expect(r12Puts).toBe(1);
			// A writes Gamma @210, B pins /p @250 and processes SSE #1 (GET #1 -> Gamma @210)
			r12Val = { projects: [], projectNames: { "/x": "New", "/y": "Beta", "/z": "Gamma" } };
			r12At = 210;
			clk12 = 250;
			sbR12.togglePinned("srv12", "/p");
			sync12.changed("sidebar");
			await sync12.onEvent({ key: "sidebar", updatedAt: 210, origin: "A" });
			// Release PUT #1 -> confirmation GET #2 starts and reads Gamma @210 (held on r12ConfirmGate)
			r12Put1Gate.resolve();
			await r12ConfirmStarted.promise;
			// While confirmation GET #2 is held, A writes Delta @210 and B processes SSE #2 (GET #3 -> Delta @210)!
			r12Val = { projects: [], projectNames: { "/x": "New", "/y": "Beta", "/z": "Delta" } };
			r12At = 210;
			await sync12.onEvent({ key: "sidebar", updatedAt: 210, origin: "A" });
			// Release stale confirmation GET #2 (Gamma @210) -> must NOT overwrite Delta!
			r12ConfirmGate.resolve();
			await new Promise((r) => setTimeout(r, 50));
			expect(r12Puts).toBe(2);
			expect(r12Val.projectNames).toEqual({ "/x": "New", "/y": "Beta", "/z": "Delta" });
			expect(r12Val.pinnedDirs).toEqual(["/p"]);
			expect(sbR12.projectName("srv12", "/z")).toBe("Delta");
			expect(sbR12.isPinned("srv12", "/p")).toBe(true);

			// Part 3g (R12/R13 H1 #2 — confirmation GET fails + stale pre-PUT SSE #2 resolves AFTER pendingTie is armed):
			// A slow pre-PUT SSE #2 reading Old @210 resolves AFTER PUT #1 won with New @210 and confirmation GET failed ->
			// MUST NOT consume pendingTie or revert New to Old! Only a fresh reconnect() GET resolves the tie and uploads PUT #2!
			let r12bVal: Record<string, unknown> = { projects: [] };
			let r12bAt = 100;
			const r12bPut1Hit = Promise.withResolvers<void>();
			const r12bPut1Proceed = Promise.withResolvers<void>();
			const r12bPut1Resp = Promise.withResolvers<void>();
			const r12bSlowSseStarted = Promise.withResolvers<void>();
			const r12bSlowSseGate = Promise.withResolvers<void>();
			let r12bPuts = 0;
			let r12bGets = 0;
			let r12bFailNextGet = false;
			const r12bApi = {
				clientSettings: async () => ({ settings: { sidebar: { value: JSON.parse(JSON.stringify(r12bVal)), updatedAt: r12bAt } } }),
				clientSetting: async () => {
					if (r12bFailNextGet) {
						r12bFailNextGet = false;
						throw new Error("transient confirm failure");
					}
					r12bGets++;
					const snap = { value: JSON.parse(JSON.stringify(r12bVal)), updatedAt: r12bAt };
					if (r12bGets === 2) {
						// Second SSE GET reads Old @210 before PUT #1 lands, then stays held until after pendingTie is armed!
						r12bSlowSseStarted.resolve();
						await r12bSlowSseGate.promise;
					}
					return snap;
				},
				putClientSetting: async (_k: string, v: unknown, at: number, _o: string, _s?: AbortSignal, extra?: { mergeProjectNames?: boolean }) => {
					r12bPuts++;
					if (r12bPuts === 1) {
						r12bPut1Hit.resolve();
						await r12bPut1Proceed.promise;
					}
					const inc = v as Record<string, unknown>;
					if (r12bAt > at) return { value: JSON.parse(JSON.stringify(r12bVal)), updatedAt: r12bAt, applied: false };
					let next = inc;
					if (extra?.mergeProjectNames && r12bVal.projectNames && typeof r12bVal.projectNames === "object") {
						next = { ...inc, projectNames: { ...(r12bVal.projectNames as Record<string, string>), ...((inc.projectNames ?? {}) as Record<string, string>) } };
					}
					const snap = JSON.parse(JSON.stringify(next));
					r12bVal = snap;
					r12bAt = at;
					if (r12bPuts === 1) await r12bPut1Resp.promise;
					return { value: snap, updatedAt: at, applied: true };
				},
			};
			const sbR12b = new SidebarState();
			sbR12b.setProjectName("srv12b", "/x", "New");
			sbR12b.markLegacyNoProjectNames("srv12b");
			let clk12b = 210;
			const sync12b = new ServerSettingsSync({
				api: r12bApi,
				origin: "B",
				storage,
				storageKey: "meta:r12-confirm-fail",
				now: () => clk12b,
				debounceMs: 5,
				onPulled: (keys) => {
					if (keys.has("sidebar") && sbR12b.clearLegacyNoProjectNames("srv12b") && sbR12b.hasProjectNames("srv12b")) {
						sync12b.changed("sidebar");
					}
				},
				adapters: {
					sidebar: {
						read: (includeEmpty) => sbR12b.shared("srv12b", includeEmpty),
						apply: (v) => sbR12b.applyShared("srv12b", v),
						deferPush: () => sbR12b.isLegacyNoProjectNames("srv12b"),
						beforeDirtyPush: (rv, sv) => sbR12b.mergeLegacyProjectNamesBeforePush("srv12b", rv, sv),
						onRemoteMatched: (rv, sv) => sbR12b.confirmRemoteProjectNames("srv12b", rv, sv),
						putExtra: () => (sbR12b.wantsProjectNamesMerge("srv12b") ? { mergeProjectNames: true } : undefined),
						onPutSettled: () => sbR12b.clearProjectNamesMerge("srv12b"),
					},
				},
			});
			await sync12b.pull();
			// PUT #1 (`/x: "New" @210`) starts, paused before server applies it
			await r12bPut1Hit.promise;
			// A writes `/x: "Old" @210` and B's SSE #1 reads `Old @210`; SSE #2 also reads `Old @210` and stays held!
			r12bVal = { projects: [], projectNames: { "/x": "Old" } };
			r12bAt = 210;
			await sync12b.onEvent({ key: "sidebar", updatedAt: 210, origin: "A" });
			const r12bSlowSse = sync12b.onEvent({ key: "sidebar", updatedAt: 210, origin: "A" });
			await r12bSlowSseStarted.promise;
			// Now PUT #1 lands on server at same ms @210 -> server accepts tie with `/x: "New" @210`!
			r12bPut1Proceed.resolve();
			await new Promise((r) => setTimeout(r, 10));
			expect(r12bVal.projectNames).toEqual({ "/x": "New" });
			// While PUT #1 response is held, B pins `/p` @250, and confirmation GET fails transiently!
			clk12b = 250;
			sbR12b.togglePinned("srv12b", "/p");
			sync12b.changed("sidebar");
			r12bFailNextGet = true;
			r12bPut1Resp.resolve();
			await new Promise((r) => setTimeout(r, 30));
			// Release stale pre-PUT SSE #2 (`Old @210`) AFTER pendingTie is armed -> MUST be ignored (NOT revert New to Old)!
			r12bSlowSseGate.resolve();
			await r12bSlowSse;
			await sync12b.flush();
			expect(r12bPuts).toBe(1);
			expect(r12bVal.projectNames).toEqual({ "/x": "New" });
			expect(sbR12b.projectName("srv12b", "/x")).toBe("New");
			// Warm reconnect refetches authoritative `/x: "New" @210`, resolves tie, and uploads PUT #2 with `/x: "New"` + `/p`!
			await sync12b.reconnect();
			expect(r12bPuts).toBe(2);
			expect(r12bVal.projectNames).toEqual({ "/x": "New" });
			expect(r12bVal.pinnedDirs).toEqual(["/p"]);
			expect(sbR12b.projectName("srv12b", "/x")).toBe("New");
			expect(sbR12b.isPinned("srv12b", "/p")).toBe(true);

			// Part 3h (R13 H1 #1 & #3 — double confirmation race leaves tie unresolved, AND cold restart preserves `pendingTieSent`
			// so brand-new engine + SidebarState 3-way merges server's `/x: "New"` & `/z: "Delta"` instead of overwriting with `Old`!):
			let r13Val: Record<string, unknown> = { projects: [] };
			let r13At = 100;
			const r13Put1Gate = Promise.withResolvers<void>();
			const r13C1Started = Promise.withResolvers<void>();
			const r13C1Gate = Promise.withResolvers<void>();
			const r13Sse3Started = Promise.withResolvers<void>();
			const r13Sse3Gate = Promise.withResolvers<void>();
			const r13C2Started = Promise.withResolvers<void>();
			const r13C2Gate = Promise.withResolvers<void>();
			let r13Puts = 0;
			let r13Gets = 0;
			const r13Api = {
				clientSettings: async () => ({ settings: { sidebar: { value: JSON.parse(JSON.stringify(r13Val)), updatedAt: r13At } } }),
				clientSetting: async () => {
					r13Gets++;
					const snap = { value: JSON.parse(JSON.stringify(r13Val)), updatedAt: r13At };
					if (r13Gets === 2) {
						// Confirm attempt #1 reads Gamma @210, held
						r13C1Started.resolve();
						await r13C1Gate.promise;
					} else if (r13Gets === 4) {
						// SSE #3 reads Gamma @210, held so retry GET #2 reads Delta @210 first, then SSE #3 completes BEFORE retry GET #2!
						r13Sse3Started.resolve();
						await r13Sse3Gate.promise;
					} else if (r13Gets === 5) {
						// Confirm attempt #2 reads Delta @210, held until AFTER SSE #3 completes!
						r13C2Started.resolve();
						await r13C2Gate.promise;
					}
					return snap;
				},
				putClientSetting: async (_k: string, v: unknown, at: number, _o: string, _s?: AbortSignal, extra?: { mergeProjectNames?: boolean }) => {
					r13Puts++;
					const inc = v as Record<string, unknown>;
					if (r13At > at) {
						const rejSnap = JSON.parse(JSON.stringify(r13Val));
						const rejAt = r13At;
						if (r13Puts === 1) await r13Put1Gate.promise;
						return { value: rejSnap, updatedAt: rejAt, applied: false };
					}
					let next = inc;
					if (extra?.mergeProjectNames && r13Val.projectNames && typeof r13Val.projectNames === "object") {
						next = { ...inc, projectNames: { ...(r13Val.projectNames as Record<string, string>), ...((inc.projectNames ?? {}) as Record<string, string>) } };
					}
					const snap = JSON.parse(JSON.stringify(next));
					r13Val = snap;
					r13At = at;
					return { value: snap, updatedAt: at, applied: true };
				},
			};
			const sbR13a = new SidebarState();
			sbR13a.setProjectName("srv13", "/x", "Old");
			sbR13a.setProjectName("srv13", "/y", "Beta");
			sbR13a.markLegacyNoProjectNames("srv13");
			let clk13 = 200;
			const sync13a = new ServerSettingsSync({
				api: r13Api,
				origin: "B",
				storage,
				storageKey: "meta:r13-restart",
				now: () => clk13,
				debounceMs: 5,
				onPulled: (keys) => {
					if (keys.has("sidebar") && sbR13a.clearLegacyNoProjectNames("srv13") && sbR13a.hasProjectNames("srv13")) {
						sync13a.changed("sidebar");
					}
				},
				adapters: {
					sidebar: {
						read: (includeEmpty) => sbR13a.shared("srv13", includeEmpty),
						apply: (v) => sbR13a.applyShared("srv13", v),
						deferPush: () => sbR13a.isLegacyNoProjectNames("srv13"),
						beforeDirtyPush: (rv, sv) => sbR13a.mergeLegacyProjectNamesBeforePush("srv13", rv, sv),
						onRemoteMatched: (rv, sv) => sbR13a.confirmRemoteProjectNames("srv13", rv, sv),
						putExtra: () => (sbR13a.wantsProjectNamesMerge("srv13") ? { mergeProjectNames: true } : undefined),
						onPutSettled: () => sbR13a.clearProjectNamesMerge("srv13"),
					},
				},
			});
			await sync13a.pull();
			r13Val = { projects: [], projectNames: { "/x": "New", "/y": "Beta" } };
			r13At = 210;
			await new Promise((r) => setTimeout(r, 20));
			expect(r13Puts).toBe(1);
			// SSE #1 (GET #1 -> Gamma @210) + pin `/p` @250
			r13Val = { projects: [], projectNames: { "/x": "New", "/y": "Beta", "/z": "Gamma" } };
			r13At = 210;
			clk13 = 250;
			sbR13a.togglePinned("srv13", "/p");
			sync13a.changed("sidebar");
			await sync13a.onEvent({ key: "sidebar", updatedAt: 210, origin: "A" });
			// Release PUT #1 -> confirm attempt #1 (GET #2 -> Gamma) starts; SSE #2 (GET #3 -> Gamma) completes to force retry!
			r13Put1Gate.resolve();
			await r13C1Started.promise;
			await sync13a.onEvent({ key: "sidebar", updatedAt: 210, origin: "A" });
			// Start SSE #3 (GET #4 -> Gamma @210, held!) BEFORE releasing confirm attempt #1
			const r13Sse3 = sync13a.onEvent({ key: "sidebar", updatedAt: 210, origin: "A" });
			await r13Sse3Started.promise;
			// Now A writes Delta @210, release confirm attempt #1 -> confirm attempt #2 (GET #5) reads Delta @210 (held!)
			r13Val = { projects: [], projectNames: { "/x": "New", "/y": "Beta", "/z": "Delta" } };
			r13At = 210;
			r13C1Gate.resolve();
			await r13C2Started.promise;
			// Reverse completion order: SSE #3 (Gamma) completes BEFORE confirm attempt #2 (Delta)!
			r13Sse3Gate.resolve();
			await r13Sse3;
			r13C2Gate.resolve();
			await new Promise((r) => setTimeout(r, 30));
			// Double race MUST leave tie unresolved (NO blind PUT #2 writing Gamma over Delta!)
			await sync13a.flush();
			expect(r13Puts).toBe(1);
			expect(r13Val.projectNames).toEqual({ "/x": "New", "/y": "Beta", "/z": "Delta" });
			// Cold restart into brand-new SidebarState + ServerSettingsSync:
			// (R14 H1 #1) Before the new engine even attaches, an offline pin `/q` runs `markSyncDirty()` -> MUST preserve `pendingTieSent`!
			// (R14 H1 #2) Cold `pull()` reads Delta @210 (held), A writes Epsilon @210, SSE reads Epsilon @210 (held),
			// then `pull()` resolves BEFORE SSE -> `pull()` MUST defer to the in-flight SSE instead of pushing Delta @250!
			sync13a.dispose();
			const sbR13b = new SidebarState();
			sbR13b.togglePinned("srv13", "/q");
			markSyncDirty(storage, "meta:r13-restart", "sidebar", 255);
			const r13ColdPullStarted = Promise.withResolvers<void>();
			const r13ColdPullGate = Promise.withResolvers<void>();
			const r13EpsSseStarted = Promise.withResolvers<void>();
			const r13EpsSseGate = Promise.withResolvers<void>();
			const r13bApi = {
				...r13Api,
				clientSettings: async () => {
					const snap = { settings: { sidebar: { value: JSON.parse(JSON.stringify(r13Val)), updatedAt: r13At } } };
					r13ColdPullStarted.resolve();
					await r13ColdPullGate.promise;
					return snap;
				},
				clientSetting: async () => {
					const snap = { value: JSON.parse(JSON.stringify(r13Val)), updatedAt: r13At };
					r13EpsSseStarted.resolve();
					await r13EpsSseGate.promise;
					return snap;
				},
			};
			const sync13b = new ServerSettingsSync({
				api: r13bApi,
				origin: "B",
				storage,
				storageKey: "meta:r13-restart",
				now: () => 260,
				debounceMs: 5,
				onPulled: (keys) => {
					if (keys.has("sidebar") && sbR13b.clearLegacyNoProjectNames("srv13") && sbR13b.hasProjectNames("srv13")) {
						sync13b.changed("sidebar");
					}
				},
				adapters: {
					sidebar: {
						read: (includeEmpty) => sbR13b.shared("srv13", includeEmpty),
						apply: (v) => sbR13b.applyShared("srv13", v),
						deferPush: () => sbR13b.isLegacyNoProjectNames("srv13"),
						beforeDirtyPush: (rv, sv) => sbR13b.mergeLegacyProjectNamesBeforePush("srv13", rv, sv),
						onRemoteMatched: (rv, sv) => sbR13b.confirmRemoteProjectNames("srv13", rv, sv),
						putExtra: () => (sbR13b.wantsProjectNamesMerge("srv13") ? { mergeProjectNames: true } : undefined),
						onPutSettled: () => sbR13b.clearProjectNamesMerge("srv13"),
					},
				},
			});
			const coldPull = sync13b.pull();
			await r13ColdPullStarted.promise; // cold pull holds Delta @210
			// Meanwhile A writes Epsilon @210 and B's SSE starts and holds Epsilon @210
			r13Val = { projects: [], projectNames: { "/x": "New", "/y": "Beta", "/z": "Epsilon" } };
			r13At = 210;
			const epsSse = sync13b.onEvent({ key: "sidebar", updatedAt: 210, origin: "A" });
			await r13EpsSseStarted.promise;
			// Release cold pull BEFORE SSE -> cold pull MUST NOT clear pendingTie or push Delta!
			r13ColdPullGate.resolve();
			await coldPull;
			expect(r13Puts).toBe(1);
			// Now release Epsilon SSE -> resolves pendingTie cleanly and pushes PUT #2 with New, Beta, Epsilon + BOTH pins `/p` and `/q`!
			r13EpsSseGate.resolve();
			await epsSse;
			expect(r13Puts).toBe(2);
			expect(r13Val.projectNames).toEqual({ "/x": "New", "/y": "Beta", "/z": "Epsilon" });
			expect(r13Val.pinnedDirs).toEqual(["/p", "/q"]);
			expect(sbR13b.projectName("srv13", "/x")).toBe("New");
			expect(sbR13b.projectName("srv13", "/y")).toBe("Beta");
			expect(sbR13b.projectName("srv13", "/z")).toBe("Epsilon");
			expect(sbR13b.isPinned("srv13", "/p")).toBe(true);
			expect(sbR13b.isPinned("srv13", "/q")).toBe(true);
			expect(sbR13b.wantsProjectNamesMerge("srv13")).toBe(false);

			// Part 3i (R15 H1 #1): `push()` confirmation GET reads Delta @220 (> base 210) while held; A writes Epsilon @220
			// and SSE arrives (held). Releasing confirmation GET MUST NOT bypass `arrivalRaced` via `220 > 210` -> PUT #2 keeps Epsilon!
			let r15aVal: Record<string, unknown> = { projects: [] };
			let r15aAt = 100;
			const r15aPut1Gate = Promise.withResolvers<void>();
			const r15aC1Started = Promise.withResolvers<void>();
			const r15aC1Gate = Promise.withResolvers<void>();
			const r15aSseStarted = Promise.withResolvers<void>();
			const r15aSseGate = Promise.withResolvers<void>();
			let r15aPuts = 0;
			let r15aGets = 0;
			const r15aApi = {
				clientSettings: async () => ({ settings: { sidebar: { value: JSON.parse(JSON.stringify(r15aVal)), updatedAt: r15aAt } } }),
				clientSetting: async () => {
					r15aGets++;
					const snap = { value: JSON.parse(JSON.stringify(r15aVal)), updatedAt: r15aAt };
					if (r15aGets === 2) {
						// Confirm attempt #1 reads Delta @220 (held)
						r15aC1Started.resolve();
						await r15aC1Gate.promise;
					} else if (r15aGets === 3) {
						// Concurrent SSE GET reads Epsilon @220 (held)
						r15aSseStarted.resolve();
						await r15aSseGate.promise;
					}
					return snap;
				},
				putClientSetting: async (_k: string, v: unknown, at: number, _o: string, _s?: AbortSignal, extra?: { mergeProjectNames?: boolean }) => {
					r15aPuts++;
					const inc = v as Record<string, unknown>;
					if (r15aAt > at) {
						const rejSnap = JSON.parse(JSON.stringify(r15aVal));
						const rejAt = r15aAt;
						if (r15aPuts === 1) await r15aPut1Gate.promise;
						return { value: rejSnap, updatedAt: rejAt, applied: false };
					}
					let next = inc;
					if (extra?.mergeProjectNames && r15aVal.projectNames && typeof r15aVal.projectNames === "object") {
						next = { ...inc, projectNames: { ...(r15aVal.projectNames as Record<string, string>), ...((inc.projectNames ?? {}) as Record<string, string>) } };
					}
					const snap = JSON.parse(JSON.stringify(next));
					r15aVal = snap;
					r15aAt = at;
					return { value: snap, updatedAt: at, applied: true };
				},
			};
			const sbR15a = new SidebarState();
			sbR15a.setProjectName("srv15a", "/x", "Old");
			sbR15a.setProjectName("srv15a", "/y", "Beta");
			sbR15a.markLegacyNoProjectNames("srv15a");
			let clk15a = 200;
			const sync15a = new ServerSettingsSync({
				api: r15aApi,
				origin: "B",
				storage,
				storageKey: "meta:r15-confirm-arrival",
				now: () => clk15a,
				debounceMs: 5,
				onPulled: (keys) => {
					if (keys.has("sidebar") && sbR15a.clearLegacyNoProjectNames("srv15a") && sbR15a.hasProjectNames("srv15a")) {
						sync15a.changed("sidebar");
					}
				},
				adapters: {
					sidebar: {
						read: (includeEmpty) => sbR15a.shared("srv15a", includeEmpty),
						apply: (v) => sbR15a.applyShared("srv15a", v),
						deferPush: () => sbR15a.isLegacyNoProjectNames("srv15a"),
						beforeDirtyPush: (rv, sv) => sbR15a.mergeLegacyProjectNamesBeforePush("srv15a", rv, sv),
						onRemoteMatched: (rv, sv) => sbR15a.confirmRemoteProjectNames("srv15a", rv, sv),
						putExtra: () => (sbR15a.wantsProjectNamesMerge("srv15a") ? { mergeProjectNames: true } : undefined),
						onPutSettled: () => sbR15a.clearProjectNamesMerge("srv15a"),
					},
				},
			});
			await sync15a.pull();
			// A writes { /x: "New", /y: "Beta" } @210 -> PUT #1 snapshots rejection @210 (held)
			r15aVal = { projects: [], projectNames: { "/x": "New", "/y": "Beta" } };
			r15aAt = 210;
			await new Promise((r) => setTimeout(r, 20));
			expect(r15aPuts).toBe(1);
			// SSE #1 (GET #1 -> Gamma @210) + local pin `/p` @250
			r15aVal = { projects: [], projectNames: { "/x": "New", "/y": "Beta", "/z": "Gamma" } };
			r15aAt = 210;
			clk15a = 250;
			sbR15a.togglePinned("srv15a", "/p");
			sync15a.changed("sidebar");
			await sync15a.onEvent({ key: "sidebar", updatedAt: 210, origin: "A" });
			// Server moves to Delta @220 (> base 210), release PUT #1 -> confirm attempt #1 (GET #2) reads Delta @220 (held)
			r15aVal = { projects: [], projectNames: { "/x": "New", "/y": "Beta", "/z": "Delta" } };
			r15aAt = 220;
			r15aPut1Gate.resolve();
			await r15aC1Started.promise;
			// A writes Epsilon @220 and SSE arrives (GET #3 holds Epsilon @220)
			r15aVal = { projects: [], projectNames: { "/x": "New", "/y": "Beta", "/z": "Epsilon" } };
			r15aAt = 220;
			const r15aEpsSse = sync15a.onEvent({ key: "sidebar", updatedAt: 220, origin: "A" });
			await r15aSseStarted.promise;
			// Release stale confirm attempt #1 (Delta @220) BEFORE SSE -> MUST NOT accept Delta via `220 > 210`!
			r15aC1Gate.resolve();
			await new Promise((r) => setTimeout(r, 40));
			r15aSseGate.resolve();
			await r15aEpsSse;
			await new Promise((r) => setTimeout(r, 40));
			expect(r15aPuts).toBe(2);
			expect(r15aVal.projectNames).toEqual({ "/x": "New", "/y": "Beta", "/z": "Epsilon" });
			expect(r15aVal.pinnedDirs).toEqual(["/p"]);
			expect(sbR15a.projectName("srv15a", "/z")).toBe("Epsilon");
			expect(sbR15a.isPinned("srv15a", "/p")).toBe(true);

			// Part 3j (R15 H1 #2): Legacy sidebar with offline dirty pin `@255` (NO pendingTie). During cold `pull()`,
			// SSE #1 reads Delta @210 (held), A writes Epsilon @210 and SSE #2 arrives -> SSE #1 MUST yield to SSE #2
			// instead of pushing Delta @255 before SSE #2 reads!
			let r15bVal: Record<string, unknown> = { projects: [], projectNames: { "/z": "Delta" } };
			let r15bAt = 210;
			const r15bPullStarted = Promise.withResolvers<void>();
			const r15bPullGate = Promise.withResolvers<void>();
			const r15bSse1Started = Promise.withResolvers<void>();
			const r15bSse1Gate = Promise.withResolvers<void>();
			let r15bPuts = 0;
			let r15bGets = 0;
			const r15bApi = {
				clientSettings: async () => {
					const snap = { settings: { sidebar: { value: JSON.parse(JSON.stringify(r15bVal)), updatedAt: r15bAt } } };
					r15bPullStarted.resolve();
					await r15bPullGate.promise;
					return snap;
				},
				clientSetting: async () => {
					r15bGets++;
					const snap = { value: JSON.parse(JSON.stringify(r15bVal)), updatedAt: r15bAt };
					if (r15bGets === 1) {
						r15bSse1Started.resolve();
						await r15bSse1Gate.promise;
					}
					return snap;
				},
				putClientSetting: async (_k: string, v: unknown, at: number, _o: string, _s?: AbortSignal, extra?: { mergeProjectNames?: boolean }) => {
					r15bPuts++;
					const inc = v as Record<string, unknown>;
					if (r15bAt > at) return { value: JSON.parse(JSON.stringify(r15bVal)), updatedAt: r15bAt, applied: false };
					let next = inc;
					if (extra?.mergeProjectNames && r15bVal.projectNames && typeof r15bVal.projectNames === "object") {
						next = { ...inc, projectNames: { ...(r15bVal.projectNames as Record<string, string>), ...((inc.projectNames ?? {}) as Record<string, string>) } };
					}
					const snap = JSON.parse(JSON.stringify(next));
					r15bVal = snap;
					r15bAt = at;
					return { value: snap, updatedAt: at, applied: true };
				},
			};
			const sbR15b = new SidebarState();
			sbR15b.setProjectName("srv15b", "/y", "Beta");
			sbR15b.togglePinned("srv15b", "/p");
			sbR15b.markLegacyNoProjectNames("srv15b");
			markSyncDirty(storage, "meta:r15-deferred-sse", "sidebar", 255);
			const sync15b = new ServerSettingsSync({
				api: r15bApi,
				origin: "B",
				storage,
				storageKey: "meta:r15-deferred-sse",
				now: () => 260,
				debounceMs: 5,
				onPulled: (keys) => {
					if (keys.has("sidebar") && sbR15b.clearLegacyNoProjectNames("srv15b") && sbR15b.hasProjectNames("srv15b")) {
						sync15b.changed("sidebar");
					}
				},
				adapters: {
					sidebar: {
						read: (includeEmpty) => sbR15b.shared("srv15b", includeEmpty),
						apply: (v) => sbR15b.applyShared("srv15b", v),
						deferPush: () => sbR15b.isLegacyNoProjectNames("srv15b"),
						beforeDirtyPush: (rv, sv) => sbR15b.mergeLegacyProjectNamesBeforePush("srv15b", rv, sv),
						onRemoteMatched: (rv, sv) => sbR15b.confirmRemoteProjectNames("srv15b", rv, sv),
						putExtra: () => (sbR15b.wantsProjectNamesMerge("srv15b") ? { mergeProjectNames: true } : undefined),
						onPutSettled: () => sbR15b.clearProjectNamesMerge("srv15b"),
					},
				},
			});
			const r15bPull = sync15b.pull();
			await r15bPullStarted.promise;
			// SSE #1 starts and holds Delta @210
			const r15bSse1 = sync15b.onEvent({ key: "sidebar", updatedAt: 210, origin: "A" });
			await r15bSse1Started.promise;
			// A writes Epsilon @210 and SSE #2 arrives (queued behind SSE #1 in serialEvent)
			r15bVal = { projects: [], projectNames: { "/z": "Epsilon" } };
			r15bAt = 210;
			const r15bSse2 = sync15b.onEvent({ key: "sidebar", updatedAt: 210, origin: "A" });
			// Release pull and SSE #1 -> NEITHER may push Delta @255; SSE #2 reads Epsilon and pushes `{ /y: "Beta", /z: "Epsilon" }`!
			r15bPullGate.resolve();
			await r15bPull;
			r15bSse1Gate.resolve();
			await Promise.all([r15bSse1, r15bSse2]);
			expect(r15bPuts).toBe(1);
			expect(r15bVal.projectNames).toEqual({ "/y": "Beta", "/z": "Epsilon" });
			expect(r15bVal.pinnedDirs).toEqual(["/p"]);
			expect(sbR15b.projectName("srv15b", "/z")).toBe("Epsilon");
			expect(sbR15b.projectName("srv15b", "/y")).toBe("Beta");
			expect(sbR15b.isPinned("srv15b", "/p")).toBe(true);

			// Part 4 (R6 H2): Failed migration PUT followed by app restart (new SidebarState + new ServerSettingsSync) preserves Beta alongside newer remote Alpha
			let r6H2Val: Record<string, unknown> = { projects: [] };
			let r6H2At = 100;
			let failPut = true;
			const r6H2Api = {
				clientSettings: async () => ({ settings: { sidebar: { value: r6H2Val, updatedAt: r6H2At } } }),
				clientSetting: async () => ({ value: r6H2Val, updatedAt: r6H2At }),
				putClientSetting: async (_k: string, v: unknown, at: number, _o: string, _s?: AbortSignal, extra?: { mergeProjectNames?: boolean }) => {
					if (failPut) throw new Error("offline");
					const inc = v as Record<string, unknown>;
					if (r6H2At > at) return { value: r6H2Val, updatedAt: r6H2At, applied: false };
					let next = inc;
					if (extra?.mergeProjectNames && r6H2Val.projectNames && typeof r6H2Val.projectNames === "object") {
						next = { ...inc, projectNames: { ...(r6H2Val.projectNames as Record<string, string>), ...((inc.projectNames ?? {}) as Record<string, string>) } };
					}
					r6H2Val = JSON.parse(JSON.stringify(next));
					r6H2At = at;
					return { value: r6H2Val, updatedAt: r6H2At, applied: true };
				},
			};
			const sbBefore = new SidebarState();
			sbBefore.setProjectName("srv4", "/r2", "Beta");
			sbBefore.markLegacyNoProjectNames("srv4");
			const syncBefore = new ServerSettingsSync({
				api: r6H2Api,
				origin: "B",
				storage,
				storageKey: "meta:r6-h2",
				now: () => 200,
				debounceMs: 5,
				onPulled: (keys) => {
					if (keys.has("sidebar") && sbBefore.clearLegacyNoProjectNames("srv4") && sbBefore.hasProjectNames("srv4")) {
						syncBefore.changed("sidebar");
					}
				},
				adapters: {
					sidebar: {
						read: (includeEmpty) => sbBefore.shared("srv4", includeEmpty),
						apply: (v) => sbBefore.applyShared("srv4", v),
						deferPush: () => sbBefore.isLegacyNoProjectNames("srv4"),
						beforeDirtyPush: (rv) => sbBefore.mergeLegacyProjectNamesBeforePush("srv4", rv),
						putExtra: () => (sbBefore.wantsProjectNamesMerge("srv4") ? { mergeProjectNames: true } : undefined),
						onPutSettled: () => sbBefore.clearProjectNamesMerge("srv4"),
					},
				},
			});
			await syncBefore.pull();
			await new Promise((r) => setTimeout(r, 25)); // PUT failed while offline
			syncBefore.dispose();
			// Device A uploads newer Alpha@250, then B restarts (fresh SidebarState + fresh ServerSettingsSync reading same storage)
			r6H2Val = { projects: [], projectNames: { "/r1": "Alpha" } };
			r6H2At = 250;
			failPut = false;
			const sbAfter = new SidebarState();
			const syncAfter = new ServerSettingsSync({
				api: r6H2Api,
				origin: "B",
				storage,
				storageKey: "meta:r6-h2",
				now: () => 300,
				debounceMs: 5,
				onApplied: (k) => {
					if (k === "sidebar" && sbAfter.consumeProjectNamesMigration("srv4")) syncAfter.changed("sidebar");
				},
				adapters: {
					sidebar: {
						read: (includeEmpty) => sbAfter.shared("srv4", includeEmpty),
						apply: (v) => sbAfter.applyShared("srv4", v),
						deferPush: () => sbAfter.isLegacyNoProjectNames("srv4"),
						beforeDirtyPush: (rv) => sbAfter.mergeLegacyProjectNamesBeforePush("srv4", rv),
						putExtra: () => (sbAfter.wantsProjectNamesMerge("srv4") ? { mergeProjectNames: true } : undefined),
						onPutSettled: () => sbAfter.clearProjectNamesMerge("srv4"),
					},
				},
			});
			await syncAfter.pull();
			await new Promise((r) => setTimeout(r, 40));
			expect(sbAfter.projectName("srv4", "/r1")).toBe("Alpha");
			expect(sbAfter.projectName("srv4", "/r2")).toBe("Beta");
			expect(r6H2Val.projectNames).toEqual({ "/r1": "Alpha", "/r2": "Beta" });

			// Part 5 (R6 M1 + M2): Clean refetch after skipped pull triggers migration; SSE containing all local keys clears merge flag so subsequent delete works
			let r6MVal: Record<string, unknown> = { projects: [], dirOrder: ["/r2"] };
			let r6MAt = 100;
			let failSingle = true;
			const mPullGate = Promise.withResolvers<void>();
			const r6MApi = {
				clientSettings: async () => {
					const snap = { settings: { sidebar: { value: r6MVal, updatedAt: r6MAt } } };
					await mPullGate.promise;
					return snap;
				},
				clientSetting: async () => {
					if (failSingle) throw new Error("net");
					return { value: r6MVal, updatedAt: r6MAt };
				},
				putClientSetting: async (_k: string, v: unknown, at: number, _o: string, _s?: AbortSignal, extra?: { mergeProjectNames?: boolean }) => {
					const inc = v as Record<string, unknown>;
					if (r6MAt > at) return { value: r6MVal, updatedAt: r6MAt, applied: false };
					let next = inc;
					if (extra?.mergeProjectNames && r6MVal.projectNames && typeof r6MVal.projectNames === "object") {
						next = { ...inc, projectNames: { ...(r6MVal.projectNames as Record<string, string>), ...((inc.projectNames ?? {}) as Record<string, string>) } };
					}
					r6MVal = JSON.parse(JSON.stringify(next));
					r6MAt = at;
					return { value: r6MVal, updatedAt: r6MAt, applied: true };
				},
			};
			const sbM1 = new SidebarState();
			sbM1.setProjectName("srv5", "/r2", "Beta");
			sbM1.markLegacyNoProjectNames("srv5");
			const syncM1 = new ServerSettingsSync({
				api: r6MApi,
				origin: "B",
				storage,
				storageKey: "meta:r6-m1",
				now: () => 200,
				debounceMs: 5,
				onPulled: (keys) => {
					if (keys.has("sidebar") && sbM1.clearLegacyNoProjectNames("srv5") && sbM1.hasProjectNames("srv5")) {
						syncM1.changed("sidebar");
					}
				},
				adapters: {
					sidebar: {
						read: (includeEmpty) => sbM1.shared("srv5", includeEmpty),
						apply: (v) => sbM1.applyShared("srv5", v),
						deferPush: () => sbM1.isLegacyNoProjectNames("srv5"),
						beforeDirtyPush: (rv) => sbM1.mergeLegacyProjectNamesBeforePush("srv5", rv),
						putExtra: () => (sbM1.wantsProjectNamesMerge("srv5") ? { mergeProjectNames: true } : undefined),
						onPutSettled: () => sbM1.clearProjectNamesMerge("srv5"),
					},
				},
			});
			const mPull = syncM1.pull();
			await syncM1.onEvent({ key: "sidebar", updatedAt: 100, origin: "A" }); // fails -> pull skips sidebar
			mPullGate.resolve();
			await mPull;
			expect(sbM1.isLegacyNoProjectNames("srv5")).toBe(true);
			// Clean reconnect refetches upgraded server value (still without projectNames) -> onPulled clears legacy & uploads Beta!
			failSingle = false;
			await syncM1.reconnect();
			await new Promise((r) => setTimeout(r, 30));
			expect(sbM1.isLegacyNoProjectNames("srv5")).toBe(false);
			expect(r6MVal.projectNames).toEqual({ "/r2": "Beta" });

			// R6/R7 M2: Before B's scheduled migration PUT fires, A sends SSE byte-for-byte IDENTICAL to B's shared() -> merge flag clears -> deleting Beta succeeds!
			const sbM2 = new SidebarState();
			sbM2.dirOrder = { srv6: ["/r2"] };
			sbM2.setProjectName("srv6", "/r2", "Beta");
			sbM2.markLegacyNoProjectNames("srv6");
			let m2Val: Record<string, unknown> = { dirOrder: ["/r2"] };
			let m2At = 100;
			let clk6 = 200;
			const m2Api = {
				clientSettings: async () => ({ settings: { sidebar: { value: m2Val, updatedAt: m2At } } }),
				clientSetting: async () => ({ value: m2Val, updatedAt: m2At }),
				putClientSetting: async (_k: string, v: unknown, at: number, _o: string, _s?: AbortSignal, extra?: { mergeProjectNames?: boolean }) => {
					const inc = v as Record<string, unknown>;
					if (m2At > at) return { value: m2Val, updatedAt: m2At, applied: false };
					let next = inc;
					if (extra?.mergeProjectNames && m2Val.projectNames && typeof m2Val.projectNames === "object") {
						next = { ...inc, projectNames: { ...(m2Val.projectNames as Record<string, string>), ...((inc.projectNames ?? {}) as Record<string, string>) } };
					}
					m2Val = JSON.parse(JSON.stringify(next));
					m2At = at;
					return { value: m2Val, updatedAt: m2At, applied: true };
				},
			};
			const syncM2 = new ServerSettingsSync({
				api: m2Api,
				origin: "B",
				storage,
				storageKey: "meta:r6-m2",
				now: () => clk6,
				debounceMs: 40,
				onPulled: (keys) => {
					if (keys.has("sidebar") && sbM2.clearLegacyNoProjectNames("srv6") && sbM2.hasProjectNames("srv6")) {
						syncM2.changed("sidebar");
					}
				},
				adapters: {
					sidebar: {
						read: (includeEmpty) => sbM2.shared("srv6", includeEmpty),
						apply: (v) => sbM2.applyShared("srv6", v),
						deferPush: () => sbM2.isLegacyNoProjectNames("srv6"),
						onRemoteMatched: (rv) => sbM2.confirmRemoteProjectNames("srv6", rv),
						putExtra: () => (sbM2.wantsProjectNamesMerge("srv6") ? { mergeProjectNames: true } : undefined),
						onPutSettled: () => sbM2.clearProjectNamesMerge("srv6"),
					},
				},
			});
			await syncM2.pull();
			expect(sbM2.wantsProjectNamesMerge("srv6")).toBe(true);
			// Newer SSE is byte-for-byte IDENTICAL to B's shared("srv6") (applyRemote takes !changed branch) -> still clears pendingProjectNamesMerge!
			m2Val = JSON.parse(JSON.stringify(sbM2.shared("srv6")));
			m2At = 210;
			await syncM2.onEvent({ key: "sidebar", updatedAt: 210, origin: "A" });
			expect(sbM2.wantsProjectNamesMerge("srv6")).toBe(false);
			// Now user deletes Beta -> must actually delete on server (not revive via stale mergeProjectNames)!
			clk6 = 250;
			sbM2.setProjectName("srv6", "/r2", "");
			syncM2.changed("sidebar");
			await syncM2.flush();
			expect(sbM2.projectName("srv6", "/r2")).toBeUndefined();
			expect(m2Val.projectNames).toBeUndefined();

			// R7/R8 M1: Initial pull @100 had Ghost (deleted by @150 SSE without projectNames); SSE succeeds first and triggers
			// Beta migration, then late pull @100 arrives -> must NOT revive Ghost via beforeDirtyPush!
			const sbM3 = new SidebarState();
			sbM3.setProjectName("srv7", "/r2", "Beta");
			sbM3.markLegacyNoProjectNames("srv7");
			const m3PullGate = Promise.withResolvers<void>();
			let m3Val: Record<string, unknown> = { dirOrder: ["/r2"], projectNames: { "/ghost": "Ghost" } };
			let m3At = 100;
			const m3Api = {
				clientSettings: async () => {
					const snap = { settings: { sidebar: { value: JSON.parse(JSON.stringify(m3Val)), updatedAt: m3At } } };
					await m3PullGate.promise;
					return snap;
				},
				clientSetting: async () => ({ value: JSON.parse(JSON.stringify(m3Val)), updatedAt: m3At }),
				putClientSetting: async (_k: string, v: unknown, at: number, _o: string, _s?: AbortSignal, extra?: { mergeProjectNames?: boolean }) => {
					const inc = v as Record<string, unknown>;
					if (m3At > at) return { value: m3Val, updatedAt: m3At, applied: false };
					let next = inc;
					if (extra?.mergeProjectNames && m3Val.projectNames && typeof m3Val.projectNames === "object") {
						next = { ...inc, projectNames: { ...(m3Val.projectNames as Record<string, string>), ...((inc.projectNames ?? {}) as Record<string, string>) } };
					}
					m3Val = JSON.parse(JSON.stringify(next));
					m3At = at;
					return { value: m3Val, updatedAt: m3At, applied: true };
				},
			};
			const syncM3 = new ServerSettingsSync({
				api: m3Api,
				origin: "B",
				storage,
				storageKey: "meta:r7-m1",
				now: () => 250,
				debounceMs: 5,
				onPulled: (keys) => {
					if (keys.has("sidebar") && sbM3.clearLegacyNoProjectNames("srv7") && sbM3.hasProjectNames("srv7")) {
						syncM3.changed("sidebar");
					}
				},
				adapters: {
					sidebar: {
						read: (includeEmpty) => sbM3.shared("srv7", includeEmpty),
						apply: (v) => sbM3.applyShared("srv7", v),
						deferPush: () => sbM3.isLegacyNoProjectNames("srv7"),
						beforeDirtyPush: (rv, sv) => sbM3.mergeLegacyProjectNamesBeforePush("srv7", rv, sv),
						onRemoteMatched: (rv) => sbM3.confirmRemoteProjectNames("srv7", rv),
						putExtra: () => (sbM3.wantsProjectNamesMerge("srv7") ? { mergeProjectNames: true } : undefined),
						onPutSettled: () => sbM3.clearProjectNamesMerge("srv7"),
					},
				},
			});
			const m3Pull = syncM3.pull(); // reads snapshot @100 containing Ghost, held on gate
			// Newer SSE @150 deletes Ghost (no projectNames field) and succeeds BEFORE initial pull resolves
			m3Val = { dirOrder: ["/r2", "/r3"] };
			m3At = 150;
			await syncM3.onEvent({ key: "sidebar", updatedAt: 150, origin: "A" });
			m3PullGate.resolve();
			await m3Pull;
			await new Promise((r) => setTimeout(r, 30));
			expect(sbM3.isLegacyNoProjectNames("srv7")).toBe(false);
			expect(m3Val.projectNames).toEqual({ "/r2": "Beta" });

			// R9 M1: B is ALREADY offline-dirty (at: 250, base: 80) with Beta when initial pull reads Ghost@100 (held).
			// Newer SSE @150 (no Ghost) arrives first -> starts PUT #1 (held). B pins /p @260, then late initial pull @100 resolves ->
			// must NOT revive Ghost into PUT #2!
			const sbM4 = new SidebarState();
			sbM4.setProjectName("srv10", "/r2", "Beta");
			sbM4.markLegacyNoProjectNames("srv10");
			storage.setItem("meta:r9-m1", JSON.stringify({ sidebar: { at: 250, dirty: true, base: 80 } }));
			const m4PullGate = Promise.withResolvers<void>();
			const m4Put1Gate = Promise.withResolvers<void>();
			let m4Puts = 0;
			let m4Val: Record<string, unknown> = { dirOrder: ["/r2"], projectNames: { "/ghost": "Ghost" } };
			let m4At = 100;
			const m4Api = {
				clientSettings: async () => {
					const snap = { settings: { sidebar: { value: JSON.parse(JSON.stringify(m4Val)), updatedAt: m4At } } };
					await m4PullGate.promise;
					return snap;
				},
				clientSetting: async () => ({ value: JSON.parse(JSON.stringify(m4Val)), updatedAt: m4At }),
				putClientSetting: async (_k: string, v: unknown, at: number, _o: string, _s?: AbortSignal, extra?: { mergeProjectNames?: boolean }) => {
					m4Puts++;
					const inc = v as Record<string, unknown>;
					if (m4At > at) return { value: m4Val, updatedAt: m4At, applied: false };
					let next = inc;
					if (extra?.mergeProjectNames && m4Val.projectNames && typeof m4Val.projectNames === "object") {
						next = { ...inc, projectNames: { ...(m4Val.projectNames as Record<string, string>), ...((inc.projectNames ?? {}) as Record<string, string>) } };
					}
					const snap = JSON.parse(JSON.stringify(next));
					m4Val = snap;
					m4At = at;
					if (m4Puts === 1) await m4Put1Gate.promise;
					return { value: snap, updatedAt: at, applied: true };
				},
			};
			const clk10 = 260;
			const syncM4 = new ServerSettingsSync({
				api: m4Api,
				origin: "B",
				storage,
				storageKey: "meta:r9-m1",
				now: () => clk10,
				debounceMs: 5,
				onPulled: (keys) => {
					if (keys.has("sidebar") && sbM4.clearLegacyNoProjectNames("srv10") && sbM4.hasProjectNames("srv10")) {
						syncM4.changed("sidebar");
					}
				},
				adapters: {
					sidebar: {
						read: (includeEmpty) => sbM4.shared("srv10", includeEmpty),
						apply: (v) => sbM4.applyShared("srv10", v),
						deferPush: () => sbM4.isLegacyNoProjectNames("srv10"),
						beforeDirtyPush: (rv, sv) => sbM4.mergeLegacyProjectNamesBeforePush("srv10", rv, sv),
						onRemoteMatched: (rv, sv) => sbM4.confirmRemoteProjectNames("srv10", rv, sv),
						putExtra: () => (sbM4.wantsProjectNamesMerge("srv10") ? { mergeProjectNames: true } : undefined),
						onPutSettled: () => sbM4.clearProjectNamesMerge("srv10"),
					},
				},
			});
			const m4Pull = syncM4.pull(); // reads Ghost@100, held
			// Newer SSE @150 has NO Ghost -> runs dirty branch and starts PUT #1 (held on m4Put1Gate)
			m4Val = { dirOrder: ["/r2", "/r3"] };
			m4At = 150;
			const m4Sse = syncM4.onEvent({ key: "sidebar", updatedAt: 150, origin: "A" });
			await new Promise((r) => setTimeout(r, 20));
			expect(m4Puts).toBe(1);
			// While PUT #1 is held, B pins `/p` @260, then late initial pull @100 resolves!
			sbM4.togglePinned("srv10", "/p");
			syncM4.changed("sidebar");
			m4PullGate.resolve();
			await m4Pull;
			m4Put1Gate.resolve();
			await m4Sse;
			await new Promise((r) => setTimeout(r, 50));
			expect(m4Puts).toBe(2);
			expect(m4Val.projectNames).toEqual({ "/r2": "Beta" });
			expect(m4Val.pinnedDirs).toEqual(["/p"]);
			expect(sbM4.projectName("srv10", "/ghost")).toBeUndefined();
		} finally {
			(globalThis as any).localStorage = prevStorage;
		}
	});

	test("passive SidebarState.pin() and silent remote cleanup never emit onEdit so they never clobber another device's manual projects", () => {
		const prevStorage = (globalThis as any).localStorage;
		const mem = new Map<string, string>();
		(globalThis as any).localStorage = {
			getItem: (k: string) => mem.get(k) ?? null,
			setItem: (k: string, v: string) => { mem.set(k, v); },
			removeItem: (k: string) => { mem.delete(k); },
		};
		try {
			const sb = new SidebarState();
			const edits: string[] = [];
			sb.onEdit = (id) => edits.push(id);
			sb.pin("srv1", ["/a", "/b"], ["t1", "t2"], { g1: "/a" });
			sb.pinnedTabs = { srv1: ["t1", "t2"] };
			sb.unpinTab("srv1", "t1", true);
			sb.forgetTab("srv1", "t2", true);
			sb.prunePinnedTabs("srv1", new Set(), true);
			expect(sb.dirOrder.srv1).toEqual(["/a", "/b"]);
			expect(sb.tabOrder.srv1).toEqual(["t1"]);
			expect(edits).toEqual([]);
		} finally {
			(globalThis as any).localStorage = prevStorage;
		}
	});

	test("loadRemoteNotificationPolicy treats 404 as default, surfaces transient errors, and saveRemoteNotificationPolicy adopts applied:false value", async () => {
		const prevStorage = (globalThis as any).localStorage;
		const mem = new Map<string, string>();
		(globalThis as any).localStorage = {
			getItem: (k: string) => mem.get(k) ?? null,
			setItem: (k: string, v: string) => { mem.set(k, v); },
			removeItem: (k: string) => { mem.delete(k); },
		};
		try {
			const serverPrefs = new ServerPrefs();
			// Seed a stale local cache for remote server "srv-remote"
			serverPrefs.setNotificationPolicyFor("srv-remote", { escalateMinutes: 30, quietPeers: false });

			let getHandler: () => Promise<{ value: unknown; updatedAt: number }> = async () => ({
				value: { escalateMinutes: 5, quietPeers: true },
				updatedAt: 100,
			});
			let putHandler: (v: unknown) => Promise<{ value: unknown; updatedAt: number; applied: boolean }> = async (v) => ({
				value: v,
				updatedAt: 200,
				applied: true,
			});
			const api = {
				clientSetting: async () => getHandler(),
				putClientSetting: async (_key: string, value: unknown) => putHandler(value),
			};

			// 1. Transient 500 error MUST reject instead of falling back to stale cache
			getHandler = async () => { throw Object.assign(new Error("internal error"), { status: 500 }); };
			await expect(serverPrefs.loadRemoteNotificationPolicy("srv-remote", api)).rejects.toThrow(/internal error/);

			// 2. 404 (setting unset on server) resolves to clean defaults and updates cache
			getHandler = async () => { throw Object.assign(new Error("not found"), { status: 404 }); };
			const def = await serverPrefs.loadRemoteNotificationPolicy("srv-remote", api);
			expect(def).toEqual({ escalateMinutes: 3, quietPeers: true });
			expect(serverPrefs.notificationPolicyFor("srv-remote")).toEqual({ escalateMinutes: 3, quietPeers: true });

			// 3. PUT returning applied: false adopts the server's winning value instead of local next
			putHandler = async () => ({ value: { escalateMinutes: 10, quietPeers: false }, updatedAt: 9999, applied: false });
			const adopted = await serverPrefs.saveRemoteNotificationPolicy("srv-remote", api, "origin-1", { escalateMinutes: 0, quietPeers: true });
			expect(adopted).toEqual({ escalateMinutes: 10, quietPeers: false });
			expect(serverPrefs.notificationPolicyFor("srv-remote")).toEqual({ escalateMinutes: 10, quietPeers: false });

			// 4. Partial remote GET response ({ escalateMinutes: 0 }) replaces cache using server defaults (quietPeers: true), NOT stale local quietPeers: false
			getHandler = async () => ({ value: { escalateMinutes: 0 }, updatedAt: 10000 });
			const partialGet = await serverPrefs.loadRemoteNotificationPolicy("srv-remote", api);
			expect(partialGet).toEqual({ escalateMinutes: 0, quietPeers: true });
			expect(serverPrefs.notificationPolicyFor("srv-remote")).toEqual({ escalateMinutes: 0, quietPeers: true });

			// 5. Partial remote PUT applied: false response also resolves against server defaults instead of merging with stale local cache
			serverPrefs.setNotificationPolicyFor("srv-remote", { escalateMinutes: 10, quietPeers: false });
			putHandler = async () => ({ value: { escalateMinutes: 5 }, updatedAt: 10001, applied: false });
			const partialPut = await serverPrefs.saveRemoteNotificationPolicy("srv-remote", api, "origin-1", { escalateMinutes: 15, quietPeers: false });
			expect(partialPut).toEqual({ escalateMinutes: 5, quietPeers: true });
			expect(serverPrefs.notificationPolicyFor("srv-remote")).toEqual({ escalateMinutes: 5, quietPeers: true });
		} finally {
			(globalThis as any).localStorage = prevStorage;
		}
	});
});
