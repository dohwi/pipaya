import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compileModule } from "svelte/compiler";
import ts from "typescript";
import { workspaceDrop, buildEditHunk, buildFullFileDiff, canUseWorkingTreeHighlight, deriveLatestTurnEdits, formatCompactCount, formatLineSpec, restoreEol, splitHighlightedHtml } from "../src/lib/workspace-edits";
import type { ChatState } from "../src/lib/chat.svelte";
import type { WorkspaceViewerStore as WorkspaceViewerStoreType } from "../src/lib/workspace-viewer.svelte";

function fakeChat(items: ChatState["items"], tools: ChatState["tools"] = {}): ChatState {
	return { items, tools } as unknown as ChatState;
}

describe("restoreEol", () => {
	it("keeps CRLF, untouched mixed breaks and LF files as they were", () => {
		expect(restoreEol("a\r\nb\r\n", "a\nB\nnew\n")).toBe("a\r\nB\r\nnew\r\n");
		expect(restoreEol("a\nb\r\nc\r\nd\n", "a\nb\nX\nd\n")).toBe("a\nb\r\nX\r\nd\n");
		expect(restoreEol("a\r\nb\r\nc", "c")).toBe("c");
		expect(restoreEol("a\nb", "a\nx\nb")).toBe("a\nx\nb");
	});
});

describe("workspace-viewer recent edits", () => {
	it("returns no changes for an empty session", () => {
		const res = deriveLatestTurnEdits(fakeChat([]), "/repo");
		expect(res.changes).toEqual([]);
		expect(res.diffs.size).toBe(0);
	});

	it("returns only the latest editing turn and ignores earlier turns or errored edits", () => {
		const chat = fakeChat(
			[
				{ kind: "user", key: "u1", seq: 1, text: "first", images: [], files: [], ts: 1 },
				{
					kind: "assistant",
					key: "a1",
					seq: 2,
					streaming: false,
					ts: 2,
					blocks: [
						{ type: "tool", id: "t1", name: "edit", args: { path: "old.ts", oldText: "a", newText: "b" } },
					],
				},
				{ kind: "user", key: "u2", seq: 3, text: "second", images: [], files: [], ts: 3 },
				{
					kind: "assistant",
					key: "a2",
					seq: 4,
					streaming: false,
					ts: 4,
					blocks: [
						{ type: "tool", id: "t2", name: "edit", args: { path: "/repo/src/app.ts", oldText: "x", newText: "y" } },
						{ type: "tool", id: "t3", name: "edit", args: { path: "failed.ts", oldText: "1", newText: "2" } },
						{ type: "tool", id: "t4", name: "write", args: { path: "./src/new.ts", content: "export const ok = 1;\n" } },
					],
				},
			],
			{
				t1: { state: "done", output: "" },
				t2: { state: "done", output: "" },
				t3: { state: "error", output: "not found" },
				t4: { state: "running", output: "" },
			},
		);

		const res = deriveLatestTurnEdits(chat, "/repo");
		expect(res.changes.map((c) => ({ path: c.path, status: c.status, pending: c.pending }))).toEqual([
			{ path: "src/app.ts", status: "M", pending: false },
			{ path: "src/new.ts", status: "A", pending: true },
		]);
		expect(res.diffs.get("src/app.ts")?.hunks.length).toBe(1);
		expect(res.diffs.get("src/new.ts")?.additions).toBe(1);
	});

	it("scans back past non-editing turns but never reads history older than the last edit", () => {
		const items: ChatState["items"] = [
			{ kind: "user", key: "old", seq: 1, text: "older", images: [], files: [], ts: 1 },
			{ kind: "user", key: "edited", seq: 2, text: "edit", images: [], files: [], ts: 2 },
			{ kind: "assistant", key: "a", seq: 3, streaming: false, ts: 3,
				blocks: [{ type: "tool", id: "call", name: "write", args: { path: "a.ts", content: "a" } }] },
			{ kind: "user", key: "new", seq: 4, text: "follow up", images: [], files: [], ts: 4 },
		];
		Object.defineProperty(items, 0, { get() { throw new Error("read past latest edit"); } });
		expect(deriveLatestTurnEdits(fakeChat(items), "/repo").changes.map((c) => c.path)).toEqual(["a.ts"]);
		// A paged transcript can start in the middle of an editing turn, before any loaded prompt.
		expect(deriveLatestTurnEdits(fakeChat(items.slice(2)), "/repo").changes.map((c) => c.path)).toEqual(["a.ts"]);
	});

	it("extracts multiple hunks from edit.edits[] calls", () => {
		const chat = fakeChat(
			[
				{ kind: "user", key: "u1", seq: 1, text: "batch edit", images: [], files: [], ts: 1 },
				{
					kind: "assistant",
					key: "a1",
					seq: 2,
					streaming: false,
					ts: 2,
					blocks: [
						{
							type: "tool",
							id: "t1",
							name: "edit",
							args: {
								path: "src/app.ts",
								edits: [
									{ oldText: "const a = 1;", newText: "const a = 10;" },
									{ oldText: "const b = 2;", newText: "const b = 20;\nconst c = 30;" },
								],
							},
						},
					],
				},
			],
			{ t1: { state: "done", output: "" } },
		);
		const res = deriveLatestTurnEdits(chat, "/repo");
		expect(res.changes).toEqual([{ path: "src/app.ts", status: "M", additions: 3, deletions: 2, pending: false }]);
		expect(res.diffs.get("src/app.ts")?.hunks.length).toBe(2);
	});

	it("anchors diff hunk line numbers to actual file lines when file content is available", () => {
		const content = "line1\nline2\nline3\nconst x = 2;\nline5\n";
		const { hunk, additions, deletions } = buildEditHunk("const x = 1;", "const x = 2;", content);
		expect(additions).toBe(1);
		expect(deletions).toBe(1);
		expect(hunk.newStart).toBe(4);
		expect(hunk.lines.find((l) => l.type === "add")?.newLine).toBe(4);
	});

	it("merges hunks into the complete file contents with inline del/add rows and changeStart markers", () => {
		const content = ["line1", "line2", "addedA", "addedB", "line4", "line5", "line6"].join("\n");
		const { hunk } = buildEditHunk("line2\noldLine3\nline4", "line2\naddedA\naddedB\nline4", content);
		const rows = buildFullFileDiff(content, [hunk]);

		expect(rows.map((r) => `${r.type}:${r.text}`)).toEqual([
			"context:line1",
			"context:line2",
			"del:oldLine3",
			"add:addedA",
			"add:addedB",
			"context:line4",
			"context:line5",
			"context:line6",
		]);
		expect(rows.filter((r) => r.changeStart).map((r) => r.text)).toEqual(["oldLine3"]);
		expect(rows.find((r) => r.text === "line6")?.newLine).toBe(7);
		expect(rows.find((r) => r.text === "line6")?.oldLine).toBe(6);
	});

	it("snaps hunks with unanchored line numbers to their actual position in the full file", () => {
		const content = ["a", "b", "c", "d", "NEW_LINE", "f", "g"].join("\n");
		// Simulate a hunk whose newStart was 1 (created before file content was loaded)
		const { hunk } = buildEditHunk("d\nOLD_LINE\nf", "d\nNEW_LINE\nf");
		expect(hunk.newStart).toBe(1);
		const rows = buildFullFileDiff(content, [hunk]);
		expect(rows.map((r) => `${r.type}:${r.text}`)).toEqual([
			"context:a",
			"context:b",
			"context:c",
			"context:d",
			"del:OLD_LINE",
			"add:NEW_LINE",
			"context:f",
			"context:g",
		]);
	});

	it("formats non-contiguous and contiguous line numbers cleanly", () => {
		expect(formatLineSpec([6])).toBe("6");
		expect(formatLineSpec([3, 4, 5, 6])).toBe("3-6");
		expect(formatLineSpec([14, 3, 5, 4, 9, 15])).toBe("3-5,9,14-15");
	});

	it("formats large diff and file counts compactly without overflowing narrow chrome", () => {
		expect(formatCompactCount(0)).toBe("0");
		expect(formatCompactCount(-5)).toBe("0");
		expect(formatCompactCount(Number.NaN)).toBe("0");
		expect(formatCompactCount(Number.POSITIVE_INFINITY)).toBe("0");
		expect(formatCompactCount(42)).toBe("42");
		expect(formatCompactCount(999)).toBe("999");
		expect(formatCompactCount(1_000)).toBe("1k");
		expect(formatCompactCount(1_049)).toBe("1k");
		expect(formatCompactCount(1_250)).toBe("1.3k");
		expect(formatCompactCount(9_949)).toBe("9.9k");
		expect(formatCompactCount(9_950)).toBe("10k");
		expect(formatCompactCount(12_450)).toBe("12k");
		expect(formatCompactCount(999_499)).toBe("999k");
		expect(formatCompactCount(999_500)).toBe("1M");
		expect(formatCompactCount(1_250_000)).toBe("1.3M");
		expect(formatCompactCount(12_000_000)).toBe("12M");
		expect(formatCompactCount(1_000_000_000)).toBe("999M+");
	});

	it("splits multi-line highlighted HTML while keeping span tags balanced on every line", () => {
		const html = '<span class="hljs-comment">/* line 1\n * <span class="hljs-doctag">@param</span> x\n */</span>\nconst a = 1;';
		expect(splitHighlightedHtml(html)).toEqual([
			'<span class="hljs-comment">/* line 1</span>',
			'<span class="hljs-comment"> * <span class="hljs-doctag">@param</span> x</span>',
			'<span class="hljs-comment"> */</span>',
			"const a = 1;",
		]);
		expect(splitHighlightedHtml("")).toEqual([]);
	});

	it("counts huge write tool payloads without allocating all lines", () => {
		const big = "line\n".repeat(100_000);
		const chat = fakeChat([
			{ key: "u1", kind: "user", text: "gen", images: [], seq: 1 } as never,
			{
				key: "a1",
				kind: "assistant",
				seq: 2,
				blocks: [{ type: "tool", id: "t1", name: "write", args: { path: "big.txt", content: big } }],
			} as never,
		], { t1: { state: "done" } as never });
		const t0 = performance.now();
		const res = deriveLatestTurnEdits(chat, "/repo");
		const ms = performance.now() - t0;
		expect(res.changes[0]?.additions).toBe(100_000);
		expect(res.diffs.get("big.txt")?.truncated).toBe(true);
		expect(res.diffs.get("big.txt")?.hunks[0]?.lines.length).toBe(400);
		expect(ms).toBeLessThan(200);
	});
});

describe("WorkspaceViewerStore repo & branch metadata", () => {
	let WorkspaceViewerStore: typeof WorkspaceViewerStoreType;
	let tmpDir: string;

	beforeAll(async () => {
		tmpDir = await mkdtemp(join(tmpdir(), "pipaya-wv-store-"));
		const srcPath = resolve("src/lib/workspace-viewer.svelte.ts");
		const build = await Bun.build({
			entrypoints: [srcPath],
			target: "bun",
			plugins: [
				{
					name: "runes",
					setup(builder) {
						builder.onLoad({ filter: /workspace-viewer\.svelte\.ts$/ }, async ({ path }) => {
							const raw = await Bun.file(path).text();
							const rewritten = raw.replace(/from "(\.\/[^"]+)"/g, (_, rel) => `from ${JSON.stringify(resolve("src/lib", rel))}`);
							const source = ts.transpileModule(rewritten, {
								compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
							}).outputText;
							return { contents: compileModule(source, { filename: path, generate: "client" }).js.code, loader: "js" };
						});
					},
				},
			],
		});
		if (!build.success) throw new Error(build.logs.join("\n"));
		const out = join(tmpDir, "workspace-viewer.mjs");
		await writeFile(out, await build.outputs[0]!.text());
		WorkspaceViewerStore = (await import(out)).WorkspaceViewerStore;
	});

	afterAll(async () => {
		if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
	});

	it("keeps tab order and focus after renames and closes the deleted tab", () => {
		const store = new WorkspaceViewerStore();
		store.openFiles = ["a", "b", "c"];
		store.activeFile = "b";
		store.renameTab("a", "first");
		expect(store.activeFile).toBe("b");
		store.renameTab("b", "second");
		expect(store.activeFile).toBe("second");
		expect(store.selectedPath).toBe("second");
		expect(store.openFiles).toEqual(["first", "second", "c"]);
		store.closeFile("second");
		expect(store.activeFile).toBe("c");
		expect(store.openFiles).toEqual(["first", "c"]);
	});

	it("moves nested tabs and expanded folders without touching siblings with a shared prefix", () => {
		const store = new WorkspaceViewerStore();
		store.openFiles = ["src/a.ts", "src/lib/b.ts", "src-old/c.ts"];
		store.activeFile = "src/lib/b.ts";
		store.expandedDirs = { src: true, "src/lib": true, "src-old": true };
		store.renameTab("src", "app");
		expect(store.activeFile).toBe("app/lib/b.ts");
		expect(store.openFiles).toEqual(["app/a.ts", "app/lib/b.ts", "src-old/c.ts"]);
		expect(store.expandedDirs).toEqual({ app: true, "app/lib": true, "src-old": true });
	});

	it("closes a trashed subtree as a batch and ignores late directory replies", async () => {
		const store = new WorkspaceViewerStore();
		const opened: string[] = [];
		const api = {
			baseUrl: "http://trash.test",
			workspaceTree: async () => ({ entries: [], isRepo: false, branch: null }),
			workspaceFile: async (_id: string, path: string) => { opened.push(path); return { path, content: path }; },
		} as never;
		store.bind(api, "s", "/repo");
		store.openFiles = ["first", "src/a", "src/lib/b", "src/c", "src-old/keep", "last"];
		store.activeFile = store.selectedPath = "src/lib/b";
		store.expandedDirs = { src: true, "src/lib": true, "src-old": true };
		store.dirEntries = { src: [], "src/lib": [], "src-old": [] };
		const late = store.loadDir("src/lib");
		store.closeFolder("src");
		await late;
		expect(store.openFiles).toEqual(["first", "src-old/keep", "last"]);
		expect(store.activeFile).toBe("src-old/keep");
		expect(opened).toEqual(["src-old/keep"]);
		expect(store.expandedDirs).toEqual({ "src-old": true });
		expect(store.dirEntries).toEqual({ "src-old": [] });
		await store.openFile("src-old/keep", "file", "right");
		store.closeFolder("src-old");
		expect(store.splitEdge).toBeNull();
		expect(store.selectedPath).toBeNull();
		expect(store.fileData).toBeNull();
	});

	it("hydrates initialRepo hint on bind, updates detached HEAD, notifies onMeta, and clears stale state on dir switch or initial error", async () => {
		const store = new WorkspaceViewerStore();
		const metas: { workDir: string; isRepo: boolean; branch: string | null }[] = [];
		let treeReply: () => Promise<unknown> = async () => ({
			workDir: "/repo-a",
			dir: "",
			isRepo: true,
			branch: null,
			head: "abc1234",
			entries: [{ name: "README.md", path: "README.md", dir: false }],
			truncated: false,
			changes: [],
		});
		const fakeApi = {
			baseUrl: "http://example.test",
			workspaceTree: () => treeReply(),
		} as never;

		store.bind(fakeApi, "s1", "/repo-a", undefined, {
			initialRepo: { branch: "main" },
			onMeta: (m) => metas.push(m),
		});
		expect(store.isRepo).toBe(true);
		expect(store.branch).toBe("main");
		expect(store.head).toBeNull();

		await store.refreshTree();
		expect(store.isRepo).toBe(true);
		expect(store.branch).toBeNull();
		expect(store.head).toBe("abc1234");
		expect(metas).toEqual([{ workDir: "/repo-a", isRepo: true, branch: null }]);

		// Switching to another folder resets repo/branch/head cleanly
		store.bind(fakeApi, "s2", "/plain-dir", undefined, {
			initialRepo: null,
			onMeta: (m) => metas.push(m),
		});
		expect(store.isRepo).toBe(false);
		expect(store.branch).toBeNull();
		expect(store.head).toBeNull();

		// Initial refresh failure clears hinted repo info instead of keeping stale metadata
		store.bind(fakeApi, "s3", "/missing-dir", undefined, {
			initialRepo: { branch: "stale-branch" },
			onMeta: (m) => metas.push(m),
		});
		expect(store.branch).toBe("stale-branch");
		treeReply = async () => {
			throw new Error("working directory not found");
		};
		await store.refreshTree();
		expect(store.treeError).toBeTruthy();
		expect(store.isRepo).toBe(false);
		expect(store.branch).toBeNull();
		expect(store.head).toBeNull();
	});

	it("pages root and nested folders separately, ignores stale pages and tolerates older servers", async () => {
		const store = new WorkspaceViewerStore();
		const file = (path: string) => ({ path, name: path, dir: false });
		const late = Promise.withResolvers<unknown>();
		let reads = 0, legacy = false;
		const api = {
			baseUrl: "http://pages.test",
			workspaceTree: async (_id: string, { dir = "", offset }: { dir?: string; offset?: number }) => {
				const meta = { workDir: "/repo", dir, isRepo: false, branch: null };
				if (!offset) return { ...meta, entries: [file(`${dir}a`)], truncated: true, ...(legacy ? {} : { nextOffset: 1, folderCopy: true }) };
				reads++;
				if (dir) return late.promise;
				return { ...meta, entries: [file("a"), file("b")], truncated: false };
			},
		} as never;
		store.bind(api, "s", "/repo");
		await store.refreshTree();
		expect(store.folderCopy).toBe(true);
		await store.loadDir("src");
		await store.loadMore("");
		expect(store.rootEntries.map((f) => f.path)).toEqual(["a", "b"]);
		expect(store.pages.has("")).toBe(false);
		await store.refreshTree({ preserveOpenDirs: true });
		expect(store.rootEntries.map((f) => f.path)).toEqual(["a", "b"]);
		const pending = store.loadMore("src");
		await store.loadMore("src");
		expect(reads).toBe(3);
		store.closeFolder("src");
		late.resolve({ dir: "src", workDir: "/repo", entries: [file("src/b")] });
		await pending;
		expect(store.dirEntries.src).toBeUndefined();
		expect(store.pages.has("src")).toBe(false);
		legacy = true;
		await store.refreshTree();
		expect(store.folderCopy).toBe(false);
		expect(store.pages.get("")).toEqual({ offset: undefined });
		await store.loadMore("");
		expect(reads).toBe(3);
	});

	it("an expanded folder survives a racing legacy root refresh, but not a newer read of the same folder", async () => {
		const store = new WorkspaceViewerStore();
		const older = Promise.withResolvers<unknown>();
		let folderReads = 0;
		const api = {
			baseUrl: "http://example.test",
			listDirs: async () => ({ entries: [{ name: "src" }] }),
			listFiles: async (_: string, q: string) => {
				if (!q) return { entries: [] };
				if (++folderReads === 2) return older.promise;
				return { entries: [{ path: `src/${folderReads}.ts`, dir: false }] };
			},
		} as never;
		store.bind(api, "s", "/repo");
		store.supported = false;
		await Promise.all([store.toggleDir("src"), store.refreshTree()]);
		expect(store.dirEntries.src?.[0]?.name).toBe("1.ts");
		const load = store.loadDir("src");
		await store.loadDir("src");
		older.resolve({ entries: [] });
		await load;
		expect(store.dirEntries.src?.[0]?.name).toBe("3.ts");
	});

	it("keeps chat active for a split, reuses its tab and clears the split on close or navigation", async () => {
		const store = new WorkspaceViewerStore();
		const api = { baseUrl: "http://split.test", workspaceFile: async () => ({ path: "a.ts", content: "" }) } as never;
		store.bind(api, "s", "/repo");
		await store.openFile("a.ts", undefined, "left");
		expect(store.activeFile).toBeNull();
		expect(store.selectedPath).toBe("a.ts");
		expect(store.splitEdge).toBe("left");
		const draft = { base: "", text: "work in progress" };
		store.drafts.set(store.draftKey, draft);
		store.bind(api, "peer", "/repo");
		expect(store.splitEdge).toBe("left");
		expect(store.drafts.get(store.draftKey)).toBe(draft);
		await store.activateFile("a.ts");
		expect(store.splitEdge).toBeNull();
		expect(store.activeFile).toBe("a.ts");
		await store.openFile("a.ts", undefined, "bottom");
		expect(store.openFiles).toEqual(["a.ts"]);
		store.closeFile("a.ts");
		expect(store.splitEdge).toBeNull();
		await store.openFile("a.ts", undefined, "right");
		store.bind(api, "other", "/other");
		expect(store.splitEdge).toBeNull();
		await store.openFile("a.ts");
		expect(store.drafts.has(store.draftKey)).toBe(false);
		store.forgetServer("http://split.test");
		expect(store.drafts.size).toBe(0);
	});

	it("a rename carries unsaved text along, and a re-opened folder is read again", async () => {
		const store = new WorkspaceViewerStore();
		let reads = 0;
		const api = { baseUrl: "http://rename.test", workspaceFile: async (_: string, path: string) => ({ path, content: "" }),
			workspaceTree: async () => ({ workDir: "/repo", isRepo: false, branch: null, entries: [{ name: `${++reads}`, path: `src/${reads}`, dir: false }] }) } as never;
		store.bind(api, "s", "/repo");
		await store.openFile("src/a.ts");
		const draft = { base: "", text: "unsaved" };
		store.drafts.set(store.draftKey, draft);
		await store.openFile("b.ts");
		expect(store.hasDraft("src")).toBe(true);
		expect(store.hasDraft("sr")).toBe(false);
		store.renameTab("src", "lib");
		expect(store.hasDraft("src")).toBe(false);
		await store.activateFile("lib/a.ts");
		expect(store.drafts.get(store.draftKey)).toBe(draft);
		await store.toggleDir("src");
		const first = store.dirEntries.src?.[0]?.name;
		await store.toggleDir("src");
		await store.toggleDir("src");
		expect(store.dirEntries.src?.[0]?.name).not.toBe(first);
	});

	it("a slow earlier pick does not clear the diff of the file picked after it", async () => {
		const store = new WorkspaceViewerStore();
		const slow = Promise.withResolvers<unknown>();
		const api = { baseUrl: "http://pick.test",
			workspaceFile: (_: string, path: string) => path === "a.ts" ? slow.promise : Promise.resolve({ path, content: "b" }),
			workspaceDiff: async (_: string, path: string) => ({ path, hunks: [{}] }) } as never;
		store.bind(api, "s", "/repo");
		store.isRepo = true;
		const a = store.selectFile("a.ts");
		await store.selectFile("b.ts", "diff");
		expect(store.diffData?.path).toBe("b.ts");
		slow.resolve({ path: "a.ts", content: "a" });
		await a;
		expect(store.diffData?.path).toBe("b.ts");
	});

	it("distinguishes folder drops and ignores malformed workspace data", () => {
		for (const raw of ["{", "null", "{}", '{"path":4}', '{"path":" "}']) expect(workspaceDrop(raw)).toBeNull();
		expect(workspaceDrop('{"path":"src","dir":true}')).toEqual({ path: "src", dir: true });
		expect(workspaceDrop('{"path":"a.ts"}')).toEqual({ path: "a.ts", dir: false });
	});

	it("keeps a docked file visible through tree renames and clears it after moving it to trash", async () => {
		const store = new WorkspaceViewerStore();
		const api = { baseUrl: "http://split.test", workspaceFile: async (_id: string, path: string) => ({ path, content: path }) } as never;
		store.bind(api, "s", "/repo");
		await store.openFile("src/a.ts", undefined, "right");
		store.renameTab("src", "lib");
		await Promise.resolve();
		expect(store.activeFile).toBeNull();
		expect(store.splitEdge).toBe("right");
		expect(store.selectedPath).toBe("lib/a.ts");
		expect(store.fileData?.path).toBe("lib/a.ts");
		store.closeFile("lib/a.ts");
		expect(store.splitEdge).toBeNull();
		expect(store.selectedPath).toBeNull();
	});

	it("skips hidden listings on navigation and edit bursts, catches up once on open and keeps open files live", async () => {
		const store = new WorkspaceViewerStore();
		const calls: string[] = [];
		const api = {
			baseUrl: "http://example.test",
			workspaceTree: async (sid: string, opts: { dir?: string }) => {
				calls.push(`${sid}:${opts.dir ?? "root"}`);
				return { workDir: "/repo", entries: [], isRepo: true, branch: "main" };
			},
			workspaceFile: async () => { calls.push("file"); return { path: "a.ts", content: "" }; },
		} as never;
		const bind = (sid: string) => store.bind(api, sid, "/repo", undefined, { refreshRepo: path => calls.push(path) });
		bind("s1");
		store.expandedDirs = { src: true, test: true };
		await store.followTree(false, true);
		bind("s2");
		await store.followTree(false, true);
		expect(calls).toEqual([]);
		const finish = () => store.onEvent({ id: 0, ts: 1, type: "run_finished", sessionId: "s2", data: {} });
		finish(); finish();
		await Bun.sleep(300);
		expect(calls).toEqual(["/repo"]);
		await store.followTree(true, false);
		await store.followTree(true, true);
		expect(calls).toEqual(["/repo", "s2:root", "s2:src", "s2:test"]);
		calls.length = 0;
		store.openFiles = ["a.ts"];
		store.selectedPath = store.activeFile = "a.ts";
		await store.followTree(false, true);
		finish();
		await Bun.sleep(300);
		expect(calls).toEqual(["s2:root", "file"]);
		expect(store.mediaRefreshTick).toBe(1);
	});

	it("clearing search, closing the drawer or rebinding cancels even a response already in flight", async () => {
		for (const stop of ["clear", "close", "rebind"]) {
			const store = new WorkspaceViewerStore();
			const pending = Promise.withResolvers<unknown>();
			let signal!: AbortSignal;
			const api = { baseUrl: "http://example.test", scoped: (s: AbortSignal) => {
				signal = s;
				return { workspaceTree: () => pending.promise };
			} } as never;
			store.bind(api, "s", "/repo");
			const search = store.runSearch("a");
			if (stop === "clear") store.setSearch("");
			if (stop === "close") await store.followTree(false, true);
			if (stop === "rebind") store.bind(api, "other", "/other");
			expect(signal.aborted).toBe(true);
			pending.resolve({ entries: [{ name: "a", path: "a", dir: false }], isRepo: true, branch: "old" });
			await search;
			expect(store.searchEntries).toEqual([]);
			expect(store.branch).toBeNull();
		}
	});

	it("says that a search was cut short until the next one is complete or it is cleared", async () => {
		const store = new WorkspaceViewerStore();
		let truncated = true;
		const api = { baseUrl: "http://example.test", scoped: () => ({ workspaceTree: async () => ({ workDir: "/repo", entries: [], isRepo: true, branch: "main", truncated }) }) } as never;
		store.bind(api, "s", "/repo");
		await store.runSearch("a");
		expect(store.searchTruncated).toBe(true);
		truncated = false;
		await store.runSearch("ab");
		expect(store.searchTruncated).toBe(false);
		truncated = true;
		await store.runSearch("a");
		store.setSearch("");
		expect(store.searchTruncated).toBe(false);
	});

	it("does not poll Git for read-only messages and refreshes metadata once for an edit burst", async () => {
		const store = new WorkspaceViewerStore();
		const calls: unknown[] = [];
		store.bind({
			baseUrl: "http://example.test",
			workspaceTree: async (sid: string, opts: unknown) => {
				calls.push([sid, opts]);
				return { workDir: "/repo", entries: [], isRepo: true, branch: "main" };
			},
		} as never, "s", "/repo");
		const result = (toolName: string) => store.onEvent({ id: 1, sessionId: "s", ts: 1, type: "message_end", data: { message: { role: "toolResult", toolName } } });
		for (let i = 0; i < 10; i++) result("read");
		await Bun.sleep(300);
		expect(calls).toEqual([]);
		result("write");
		result("edit");
		await Bun.sleep(300);
		expect(calls).toEqual([["s", { includeChanges: false }]]);
		store.onEvent({ id: 2, sessionId: "s", ts: 1, type: "run_finished", data: {} });
		await Bun.sleep(300);
		expect(calls).toHaveLength(2);
	});

	it("does not look up sibling folders or schedule edit scans for a burst of prose", () => {
		const store = new WorkspaceViewerStore();
		let lookups = 0;
		store.bind(null, "focus", "/repo", undefined, { getSessionDir: () => { lookups++; return "/elsewhere"; } });
		const sync = spyOn(store, "scheduleSyncRecentChanges").mockImplementation(() => {});
		const delta = (sessionId: string, type: string) => store.onEvent({ id: 0, sessionId, ts: 1, type: "message_update", data: { event: { type } } });
		for (let i = 0; i < 500; i++) {
			for (const id of ["sibling", "focus"]) delta(id, i % 2 ? "text_delta" : "thinking_delta");
		}
		expect(lookups).toBe(0);
		expect(sync).not.toHaveBeenCalled();
		delta("focus", "toolcall_end");
		expect(sync).toHaveBeenCalledTimes(1);
		store.onEvent({ id: 0, sessionId: "sibling", ts: 1, type: "run_finished", data: {} });
		expect(lookups).toBe(1);
	});

	it("refreshes branch metadata when a sibling session in the same workDir triggers workspace_changed", async () => {
		const store = new WorkspaceViewerStore();
		let currentBranch = "main";
		let calls = 0;
		let resolveSecond!: () => void;
		const secondDone = new Promise<void>((r) => {
			resolveSecond = r;
		});
		const fakeApi = {
			baseUrl: "http://example.test",
			workspaceTree: async () => {
				calls++;
				const res = {
					workDir: "/repo-shared",
					dir: "",
					isRepo: true,
					branch: currentBranch,
					head: "1112223",
					entries: [],
					truncated: false,
					changes: [],
				};
				if (calls >= 2) queueMicrotask(resolveSecond);
				return res;
			},
		} as never;

		store.bind(fakeApi, "s1", "/repo-shared", undefined, {
			getSessionDir: (id) => (id === "s1" || id === "s2" ? "/repo-shared" : "/other"),
		});
		await store.refreshTree();
		expect(store.branch).toBe("main");

		// Sibling session s2 switches branch via bash in the same directory
		currentBranch = "feat/switched";
		store.onEvent({ id: 1, sessionId: "s2", type: "workspace_changed", data: { tool: "bash", path: null }, ts: Date.now() });
		await Promise.race([
			secondDone,
			new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out waiting for sibling refresh")), 2000)),
		]);
		expect(store.branch).toBe("feat/switched");
		expect(store.changes).toEqual([]);
	});

	it("ignores stale workspaceTree responses whose workDir mismatches the currently bound folder", async () => {
		const store = new WorkspaceViewerStore();
		const fakeApi = {
			baseUrl: "http://example.test",
			workspaceTree: async () => ({
				workDir: "/old-worktree",
				dir: "",
				isRepo: true,
				branch: "old-branch",
				head: "0000000",
				entries: [{ name: "stale.txt", path: "stale.txt", dir: false }],
				truncated: false,
				changes: [],
			}),
		} as never;

		store.bind(fakeApi, "s1", "/new-worktree", undefined, { initialRepo: { branch: "feat/new" } });
		await store.refreshTree();
		expect(store.workDir).toBe("/new-worktree");
		expect(store.branch).toBe("feat/new");
		expect(store.rootEntries).toEqual([]);
	});

	it("never reuses working-tree content for staged diff highlighting", () => {
		expect(canUseWorkingTreeHighlight({ scope: "staged" }, { content: "working tree text", binary: false })).toBeNull();
		expect(canUseWorkingTreeHighlight({ scope: "unstaged" }, { content: "working tree text", binary: false })).toBe("working tree text");
		expect(canUseWorkingTreeHighlight({ scope: "unstaged" }, { content: "bin", binary: true })).toBeNull();
	});

	it("keeps live server Git diff intact when refreshTree runs syncRecentChanges after applyHunk", async () => {
		const store = new WorkspaceViewerStore();
		const chat = fakeChat(
			[
				{ kind: "user", key: "u1", seq: 1, text: "edit", images: [], files: [], ts: 1 },
				{
					kind: "assistant",
					key: "a1",
					seq: 2,
					streaming: false,
					ts: 2,
					blocks: [
						{ type: "tool", id: "t1", name: "edit", args: { path: "a.ts", oldText: "old1", newText: "new1" } },
					],
				},
			],
			{ t1: { state: "done", output: "" } },
		);
		const remainingServerDiff = {
			path: "a.ts",
			isRepo: true,
			scope: "unstaged" as const,
			hasStaged: true,
			hasUnstaged: true,
			untracked: false,
			hunks: [
				{
					header: "@@ -10,1 +10,1 @@",
					oldStart: 10,
					newStart: 10,
					lines: [
						{ type: "del" as const, oldLine: 10, newLine: null, text: "old2" },
						{ type: "add" as const, oldLine: null, newLine: 10, text: "new2" },
					],
					patch: "@@ -10,1 +10,1 @@\n-old2\n+new2\n",
				},
			],
			additions: 1,
			deletions: 1,
			binary: false,
			truncated: false,
		};
		const fakeApi = {
			baseUrl: "http://example.test",
			workspaceTree: async () => ({
				workDir: "/repo",
				dir: "",
				isRepo: true,
				branch: "main",
				head: "abc1234",
				entries: [{ name: "a.ts", path: "a.ts", dir: false }],
				truncated: false,
				changes: [],
			}),
			workspaceFile: async () => ({
				path: "a.ts",
				content: "new1\n",
				binary: false,
				truncated: false,
				size: 5,
				lineCount: 1,
			}),
			workspaceDiff: async () => remainingServerDiff,
			workspaceDiffHunk: async () => ({ ok: true, path: "a.ts", action: "stage" }),
		} as never;

		store.bind(fakeApi, "s1", "/repo", () => chat, { initialRepo: { branch: "main" } });
		await store.selectFile("a.ts", "diff");
		const res = await store.applyHunk("stage", "@@ -1,1 +1,1 @@\n-old1\n+new1\n");
		expect(res.ok).toBe(true);
		// Wait for background refreshTree() triggered by applyHunk to complete
		await store.refreshTree();
		expect(store.diffData?.isRepo).toBe(true);
		expect(store.diffData?.hunks[0]?.patch).toBe("@@ -10,1 +10,1 @@\n-old2\n+new2\n");
	});
});
