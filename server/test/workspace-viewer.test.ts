import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { copyFileSync, existsSync, linkSync, lstatSync, readdirSync, readFileSync, renameSync, unlinkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { folderZip } from "../src/folder-zip.ts";
import { moveFile } from "../src/routes/workspace-entry.ts";
import { openDb } from "../src/db.ts";
import { SessionStore } from "../src/store.ts";
import { parseUnifiedDiff, registerWorkspaceViewerRoutes, safeInsideRoot } from "../src/routes/workspace-viewer-routes.ts";

const temps: string[] = [];

function mkTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	temps.push(dir);
	return dir;
}

async function git(cwd: string, args: string[]) {
	const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	await proc.exited;
}

async function initRepo() {
	const dir = mkTempDir("pipaya-wv-");
	await git(dir, ["init", "-b", "main"]);
	await git(dir, ["config", "user.email", "test@pipaya.dev"]);
	await git(dir, ["config", "user.name", "Pipaya"]);
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "README.md"), "# Hello\nline2\n");
	writeFileSync(join(dir, "src", "app.ts"), "export const x = 1;\nexport const y = 2;\n");
	await git(dir, ["add", "-A"]);
	await git(dir, ["commit", "-m", "init"]);
	return dir;
}

async function setupServer(cwd: string, opts?: { isRewinding?: (id: string) => boolean }) {
	const db = openDb(":memory:");
	const store = new SessionStore(db);
	const now = Date.now();
	store.create({
		id: "s1",
		title: "Viewer Test",
		name: "viewer",
		purpose: "",
		cwd,
		provider: "test",
		model: "m1",
		thinkingLevel: "off",
		serviceTier: null,
		systemPrompt: "",
		tools: ["read", "write", "edit", "bash"],
		parentId: null,
		closed: false,
		activeDir: null,
		createdAt: now,
		updatedAt: now,
	});
	const app = Fastify();
	const dataDir = mkTempDir("pipaya-bin-");
	registerWorkspaceViewerRoutes(app, { dataDir, store, isRewinding: opts?.isRewinding });
	await app.ready();
	return { app, db, dataDir };
}

afterEach(() => {
	while (temps.length) {
		const d = temps.pop()!;
		try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
	}
});

test("workspace search and git metadata are shared in flight, never after completion", async () => {
	const dir = await initRepo();
	const { app, db } = await setupServer(dir);
	const tree = (q: string) => app.inject({ method: "GET", url: `/sessions/s1/workspace/tree?q=${q}` });
	try {
		const [a, b] = await Promise.all([tree("readme"), tree("readme")]);
		expect(a.statusCode).toBe(200);
		expect(b.json()).toEqual(a.json());
		expect(a.json().entries.map((v: any) => v.name)).toEqual(["README.md"]);
		writeFileSync(join(dir, "readme2.txt"), "more");
		await git(dir, ["checkout", "-b", "second"]);
		const next = (await tree("readme")).json();
		expect(next.branch).toBe("second");
		expect(next.entries).toHaveLength(2);
	} finally { await app.close(); db.close(); }
});

describe("workspace viewer helpers", () => {
	test("blocks path traversal and parses +++ / --- code lines inside hunks", () => {
		const dir = mkTempDir("pipaya-wv-safe-");
		writeFileSync(join(dir, "a.txt"), "ok");
		expect(safeInsideRoot(dir, "a.txt")).toBe(join(dir, "a.txt"));
		expect(safeInsideRoot(dir, "../etc/passwd")).toBeNull();
		expect(safeInsideRoot(dir, "/etc/passwd")).toBeNull();
		expect(safeInsideRoot(dir, "a\0b")).toBeNull();

		const diff = parseUnifiedDiff([
			"--- a/a.ts",
			"+++ b/a.ts",
			"@@ -1,2 +1,2 @@",
			"--- sql comment",
			"+++i;",
		].join("\n"));
		expect(diff.additions).toBe(1);
		expect(diff.deletions).toBe(1);
		expect(diff.hunks[0]!.lines[0]!.text).toBe("-- sql comment");
		expect(diff.hunks[0]!.lines[1]!.text).toBe("++i;");
	});
});

describe("workspace viewer routes", () => {
	test("a search says when it left files out", async () => {
		const dir = mkTempDir("pipaya-wv-cut-");
		const touch = (...path: string[]) => writeFileSync(join(dir, ...path), "");
		for (const d of ["many", "node_modules", "zz"]) mkdirSync(join(dir, d));
		for (let i = 0; i < 200; i++) touch("many", `hit-${i}.txt`);
		touch("node_modules", "hit-skipped.txt"); // a skipped folder is not a file left out
		const { app, db } = await setupServer(dir);
		const search = async (q: string) => (await app.inject({ url: `/sessions/s1/workspace/tree?q=${q}` })).json() as { entries: { path: string }[]; truncated: boolean };
		try {
			const fits = await search("hit-");
			expect(fits.entries).toHaveLength(200);
			expect(fits.truncated).toBe(false);
			expect(await search("no-such-file")).toMatchObject({ entries: [], truncated: false });

			touch("zz", "hit-200.txt");
			const cut = await search("hit-");
			expect(cut.entries).toHaveLength(200); // which one is left out depends on the order the folders are read in
			expect(cut.truncated).toBe(true);
			expect(await search("hit-200")).toMatchObject({ entries: [{ path: "zz/hit-200.txt" }], truncated: false });

			// the scan gives up in a huge folder: nothing found so far does not mean nothing is there
			for (let i = 0; i < 15_000; i++) touch("zz", `f${i}`);
			expect(await search("no-such-file")).toMatchObject({ entries: [], truncated: true });
		} finally {
			await app.close();
			db.close();
		}
	}, 20_000);

	test("directory pages expose all ordinary entries, including folder-only search hits", async () => {
		const dir = mkTempDir("pipaya-wv-pages-");
		const { app, db } = await setupServer(dir);
		const list = (params: string) => app.inject({ url: `/sessions/s1/workspace/tree?includeChanges=false&${params}` });
		try {
			const sub = join(dir, "many");
			mkdirSync(sub);
			for (let i = 0; i < 500; i++) writeFileSync(join(sub, `item-${i}`), "");
			const exact = (await list("dir=many")).json();
			expect(exact.entries).toHaveLength(500);
			expect(exact.truncated).toBe(false);
			expect(exact.nextOffset).toBeUndefined();
			mkdirSync(join(sub, "empty-folder"));
			symlinkSync(sub, join(sub, "empty-link"), "dir");
			writeFileSync(join(sub, ".git"), "");
			const first = (await list("dir=many")).json();
			expect(first).toMatchObject({ truncated: true, nextOffset: 500, folderCopy: true });
			expect(first.entries[0]).toEqual({ name: "empty-folder", path: "many/empty-folder", dir: true });
			const last = (await list(`dir=many&offset=${first.nextOffset}`)).json();
			expect(last.truncated).toBe(false);
			expect(last.nextOffset).toBeUndefined();
			expect([...first.entries.slice(1), ...last.entries]).toEqual(exact.entries);
			expect((await list("q=empty&offset=500")).json().entries).toEqual([first.entries[0]]);
			expect((await list("offset=-1")).statusCode).toBe(400);
		} finally {
			await app.close();
			db.close();
		}
	});

	test("lists tree, subdirectories, search, git changes, file contents, and diffs", async () => {
		const repo = await initRepo();
		writeFileSync(join(repo, "src", "app.ts"), "export const x = 10;\nexport const y = 2;\nexport const z = 3;\n");
		writeFileSync(join(repo, "src", "new.ts"), "export const fresh = true;\n");

		const { app, db } = await setupServer(repo);
		try {
			// Root tree
			const rootRes = await app.inject({ method: "GET", url: "/sessions/s1/workspace/tree" });
			expect(rootRes.statusCode).toBe(200);
			const root = rootRes.json();
			expect(root.isRepo).toBe(true);
			expect(root.branch).toBe("main");
			expect(typeof root.head).toBe("string");
			expect(root.head.length).toBeGreaterThanOrEqual(7);
			expect(root.entries.map((e: { name: string }) => e.name)).toEqual(["src", "README.md"]);
			expect(root.changes.map((c: { path: string }) => c.path).sort()).toEqual(["src/app.ts", "src/new.ts"]);

			// Metadata-only viewers need the same root listing and branch, but not the repository-wide diff.
			const light = await app.inject({ url: "/sessions/s1/workspace/tree?includeChanges=false" });
			expect(light.statusCode).toBe(200);
			expect(light.json()).toEqual({ ...root, changes: [] });
			const full = await app.inject({ url: "/sessions/s1/workspace/tree?includeChanges=true" });
			expect(full.json()).toEqual(root);

			// Subdir listing keeps git metadata without full diff work
			const subRes = await app.inject({ method: "GET", url: "/sessions/s1/workspace/tree?dir=src" });
			expect(subRes.statusCode).toBe(200);
			const sub = subRes.json();
			expect(sub.isRepo).toBe(true);
			expect(sub.branch).toBe("main");
			expect(sub.head).toBe(root.head);
			expect(sub.entries.map((e: { path: string }) => e.path)).toEqual(["src/app.ts", "src/new.ts"]);

			mkdirSync(join(repo, "src", "empty"));
			for (const dir of ["src/empty/", "src/missing", "src/app.ts", "../outside"]) {
				const listing = await app.inject({ url: `/sessions/s1/workspace/tree?dir=${encodeURIComponent(dir)}` });
				expect(listing.json()).toMatchObject({ dirExists: dir === "src/empty/", entries: [] });
			}

			// Search
			const qRes = await app.inject({ method: "GET", url: "/sessions/s1/workspace/tree?q=new.ts" });
			expect(qRes.statusCode).toBe(200);
			expect(qRes.json().entries.map((e: { path: string }) => e.path)).toEqual(["src/new.ts"]);

			// Read file
			const fRes = await app.inject({ method: "GET", url: "/sessions/s1/workspace/file?path=src/app.ts" });
			expect(fRes.statusCode).toBe(200);
			const file = fRes.json();
			expect(file.binary).toBe(false);
			expect(file.lineCount).toBe(4);
			expect(file.content).toContain("export const z = 3;");

			// Traversal refused
			const badRes = await app.inject({ method: "GET", url: "/sessions/s1/workspace/file?path=../secret" });
			expect(badRes.statusCode).toBe(400);

			// Tracked file diff
			const diffRes = await app.inject({ method: "GET", url: "/sessions/s1/workspace/diff?path=src/app.ts" });
			expect(diffRes.statusCode).toBe(200);
			const diff = diffRes.json();
			expect(diff.additions).toBe(2);
			expect(diff.deletions).toBe(1);
			expect(diff.hunks.length).toBe(1);

			// Untracked file diff
			const uDiffRes = await app.inject({ method: "GET", url: "/sessions/s1/workspace/diff?path=src/new.ts" });
			expect(uDiffRes.statusCode).toBe(200);
			expect(uDiffRes.json().additions).toBe(1);

			// Save edited file
			const putRes = await app.inject({
				method: "PUT",
				url: "/sessions/s1/workspace/file",
				payload: { path: "src/app.ts", content: "export const x = 42;\n" },
			});
			expect(putRes.statusCode).toBe(200);
			expect(putRes.json().lineCount).toBe(2);
			const verifyRes = await app.inject({ method: "GET", url: "/sessions/s1/workspace/file?path=src/app.ts" });
			expect(verifyRes.json().content).toBe("export const x = 42;\n");

			// A save based on an older read is refused and leaves the newer file alone
			const { version } = verifyRes.json();
			expect(putRes.json().version).toBe(version);
			writeFileSync(join(repo, "src/app.ts"), "export const x = 'elsewhere';\n");
			const save = (payload: object) => app.inject({ method: "PUT", url: "/sessions/s1/workspace/file", payload: { path: "src/app.ts", content: "mine\n", ...payload } });
			const stale = await save({ version });
			expect(stale.statusCode).toBe(409);
			expect(stale.json().message).toBe("the file changed on disk");
			const now = (await app.inject({ method: "GET", url: "/sessions/s1/workspace/file?path=src/app.ts" })).json();
			expect(now.content).toBe("export const x = 'elsewhere';\n");
			expect((await save({ version: now.version })).statusCode).toBe(200);

			// Traversal refused on save
			const badPut = await app.inject({
				method: "PUT",
				url: "/sessions/s1/workspace/file",
				payload: { path: "../escape.ts", content: "nope" },
			});
			expect(badPut.statusCode).toBe(400);

			// Symlinked ancestor directory & dangling symlink refused on save
			const outside = mkTempDir("pipaya-wv-out-");
			symlinkSync(outside, join(repo, "ext-link"));
			symlinkSync(join(outside, "dangling.txt"), join(repo, "dangling-link.txt"));
			expect(safeInsideRoot(repo, "ext-link/new-file.txt")).toBeNull();
			expect(safeInsideRoot(repo, "dangling-link.txt")).toBeNull();
			const symDirPut = await app.inject({
				method: "PUT",
				url: "/sessions/s1/workspace/file",
				payload: { path: "ext-link/new-file.txt", content: "nope" },
			});
			expect(symDirPut.statusCode).toBe(400);
			const danglingPut = await app.inject({
				method: "PUT",
				url: "/sessions/s1/workspace/file",
				payload: { path: "dangling-link.txt", content: "nope" },
			});
			expect(danglingPut.statusCode).toBe(400);
		} finally {
			await app.close();
			db.close();
		}
	});

	test("saves refuse a file on disk that is not valid UTF-8, and normal saves still work", async () => {
		const dir = mkTempDir("pipaya-wv-encoding-");
		const { app, db } = await setupServer(dir);
		try {
			// A hand-written EUC-KR file: GET decodes it lossily, so a save of what the viewer showed must not be written back.
			const euckr = Buffer.concat([Buffer.from("hello "), Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]), Buffer.from("\n")]);
			writeFileSync(join(dir, "legacy.txt"), euckr);
			const read = await app.inject({ method: "GET", url: "/sessions/s1/workspace/file?path=legacy.txt" });
			expect(read.statusCode).toBe(200);
			expect(read.json().content).toContain("\uFFFD");
			const save = (payload: object) =>
				app.inject({ method: "PUT", url: "/sessions/s1/workspace/file", payload: { path: "legacy.txt", ...payload } });
			// No `version` in the body: the refusal cannot depend on the optional compare-and-swap token.
			for (const payload of [{ content: read.json().content }, { content: "mine\n", version: read.json().version }]) {
				const res = await save(payload);
				expect(res.statusCode).toBe(400);
				expect(res.json().message).toMatch(/not valid UTF-8/);
				expect(Buffer.compare(readFileSync(join(dir, "legacy.txt")), euckr)).toBe(0);
			}

			// A new file has nothing on disk to check, and a normal UTF-8 save keeps working.
			const created = await save({ path: "created.txt", content: "new\n" });
			expect(created.statusCode).toBe(200);
			expect(readFileSync(join(dir, "created.txt"), "utf8")).toBe("new\n");
			const normal = await app.inject({ method: "PUT", url: "/sessions/s1/workspace/file", payload: { path: "note.txt", content: "a\n" } });
			expect(normal.statusCode).toBe(200);
			const again = await app.inject({ method: "PUT", url: "/sessions/s1/workspace/file", payload: { path: "note.txt", content: "b\n", version: normal.json().version } });
			expect(again.statusCode).toBe(200);
			expect(readFileSync(join(dir, "note.txt"), "utf8")).toBe("b\n");
		} finally {
			await app.close();
			db.close();
		}
	});

	test("previews UTF-16 LE/BE BOM text read-only, without a save version", async () => {
		const dir = mkTempDir("pipaya-wv-utf16-");
		const text = "h\u00e9llo\nworld\ud83c\udf0d\n";
		const le = Buffer.from(text, "utf16le");
		writeFileSync(join(dir, "le.txt"), Buffer.concat([Buffer.from([0xff, 0xfe]), le]));
		writeFileSync(join(dir, "be.txt"), Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(le).swap16()]));
		writeFileSync(join(dir, "utf8.txt"), Buffer.from(text, "utf-8"));
		const { app, db } = await setupServer(dir);
		try {
			for (const name of ["le.txt", "be.txt"]) {
				const res = await app.inject({ method: "GET", url: `/sessions/s1/workspace/file?path=${name}` });
				expect(res.statusCode).toBe(200);
				const file = res.json();
				expect(file.binary).toBe(false);
				expect(file.readOnly).toBe(true);
				expect(file.content).toBe(text);
				expect(file.lineCount).toBe(3);
				expect(file.truncated).toBe(false);
				expect(file.version).toBeUndefined();
				// The bytes are not UTF-8, so the write path must refuse rather than re-encode them.
				const before = readFileSync(join(dir, name));
				const put = await app.inject({ method: "PUT", url: "/sessions/s1/workspace/file", payload: { path: name, content: file.content } });
				expect(put.statusCode).toBe(400);
				expect(Buffer.compare(readFileSync(join(dir, name)), before)).toBe(0);
			}
			// Plain UTF-8 keeps its editable view: writable and versioned, with no readOnly flag.
			const utf8 = (await app.inject({ method: "GET", url: "/sessions/s1/workspace/file?path=utf8.txt" })).json();
			expect(utf8.readOnly).toBeUndefined();
			expect(utf8.binary).toBe(false);
			expect(utf8.content).toBe(text);
			expect(typeof utf8.version).toBe("string");
		} finally {
			await app.close();
			db.close();
		}
	});

	test("keeps malformed UTF-16 and binary previews binary and cuts truncated text on a codepoint boundary", async () => {
		const dir = mkTempDir("pipaya-wv-utf16-bad-");
		// BOM followed by an odd trailing byte: not usable UTF-16, so it stays binary.
		writeFileSync(join(dir, "odd.txt"), Buffer.from([0xff, 0xfe, 0x61, 0x00, 0x62]));
		// BOM with an unpaired surrogate: invalid UTF-16, so it stays binary.
		writeFileSync(join(dir, "lone.txt"), Buffer.from([0xfe, 0xff, 0xdc, 0x00]));
		// A lone BOM carries no text.
		writeFileSync(join(dir, "bom-only.txt"), Buffer.from([0xff, 0xfe]));
		writeFileSync(join(dir, "nul.bin"), Buffer.from([0xff, 0xfe, 0x61, 0, 0, 0]));
		writeFileSync(join(dir, "bin.dat"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]));
		// Larger than the 256 KiB preview cap: the 2-byte BOM plus 131_070 BMP units fill it exactly, so the
		// capped read ends on the lead half of the following surrogate pair.
		const prefix = "a".repeat(131_070);
		const big = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`${prefix}\ud83d\ude00tail\n`, "utf16le")]);
		writeFileSync(join(dir, "big.txt"), big);
		// Same shape in big-endian: the capped read ends on a dangling lead surrogate too.
		writeFileSync(join(dir, "big-be.txt"), Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(`${prefix}\ud83d\ude00tail\n`, "utf16le").swap16()]));
		const { app, db } = await setupServer(dir);
		try {
			for (const name of ["odd.txt", "lone.txt", "bom-only.txt", "nul.bin", "bin.dat"]) {
				const res = await app.inject({ method: "GET", url: `/sessions/s1/workspace/file?path=${name}` });
				expect(res.statusCode).toBe(200);
				const file = res.json();
				expect(file.binary).toBe(true);
				expect(file.readOnly).toBeUndefined();
				expect(file.content).toBe("");
				expect(file.version).toBeUndefined();
			}
			for (const name of ["big.txt", "big-be.txt"]) {
				const res = await app.inject({ method: "GET", url: `/sessions/s1/workspace/file?path=${name}` });
				expect(res.statusCode).toBe(200);
				const file = res.json();
				expect(file.binary).toBe(false);
				expect(file.readOnly).toBe(true);
				expect(file.truncated).toBe(true);
				expect(file.version).toBeUndefined();
				// The half-decoded surrogate pair at the boundary is dropped, not turned into U+FFFD.
				expect(file.content).toBe(prefix);
				expect(file.content).not.toContain("\uFFFD");
			}
		} finally {
			await app.close();
			db.close();
		}
	});

	test("handles non-git working directory gracefully", async () => {
		const dir = mkTempDir("pipaya-wv-nogit-");
		writeFileSync(join(dir, "note.txt"), "plain text\n");
		const { app, db } = await setupServer(dir);
		try {
			const res = await app.inject({ method: "GET", url: "/sessions/s1/workspace/tree" });
			expect(res.statusCode).toBe(200);
			const data = res.json();
			expect(data.isRepo).toBe(false);
			expect(data.branch).toBeNull();
			expect(data.head).toBeNull();
			expect(data.changes).toEqual([]);
			expect(data.entries.map((e: { name: string }) => e.name)).toEqual(["note.txt"]);
		} finally {
			await app.close();
			db.close();
		}
	});

	test("reports detached HEAD short sha, branch switch, and unborn repo accurately", async () => {
		const repo = await initRepo();
		const { app, db } = await setupServer(repo);
		try {
			// Branch switch updates branch immediately
			await git(repo, ["checkout", "-b", "feat/sidebar-meta"]);
			const brRes = await app.inject({ method: "GET", url: "/sessions/s1/workspace/tree" });
			expect(brRes.statusCode).toBe(200);
			const br = brRes.json();
			expect(br.isRepo).toBe(true);
			expect(br.branch).toBe("feat/sidebar-meta");
			expect(typeof br.head).toBe("string");

			// Detached HEAD returns branch: null and short sha in head
			await git(repo, ["checkout", "--detach", "HEAD"]);
			const detRes = await app.inject({ method: "GET", url: "/sessions/s1/workspace/tree" });
			expect(detRes.statusCode).toBe(200);
			const det = detRes.json();
			expect(det.isRepo).toBe(true);
			expect(det.branch).toBeNull();
			expect(det.head).toBe(br.head);
		} finally {
			await app.close();
			db.close();
		}

		// Unborn repo (no commits yet): branch is reported, head is null
		const unborn = mkTempDir("pipaya-wv-unborn-");
		await git(unborn, ["init", "-b", "main"]);
		writeFileSync(join(unborn, "draft.txt"), "hi\n");
		const { app: app2, db: db2 } = await setupServer(unborn);
		try {
			const res = await app2.inject({ method: "GET", url: "/sessions/s1/workspace/tree" });
			expect(res.statusCode).toBe(200);
			const data = res.json();
			expect(data.isRepo).toBe(true);
			expect(data.branch).toBe("main");
			expect(data.head).toBeNull();
		} finally {
			await app2.close();
			db2.close();
		}
	});

	test("blocks .git writes (root and nested), rejects mutations while rewinding, and marks structural diffs", async () => {
		const repo = await initRepo();
		mkdirSync(join(repo, "sub", ".git"), { recursive: true });
		let rewinding = false;
		const { app, db } = await setupServer(repo, { isRewinding: () => rewinding });
		try {
			// PUT /workspace/file blocks root, nested, Windows-normalized, and symlinked .git segments
			symlinkSync(join(repo, ".git"), join(repo, "gitlink"));
			for (const badPath of [".git/config", ".GIT/hooks/pre-commit", "sub/.git/config", ".git./config", "gitlink/hooks/post-checkout"]) {
				const res = await app.inject({
					method: "PUT",
					url: "/sessions/s1/workspace/file",
					payload: { path: badPath, content: "pwned" },
				});
				expect(res.statusCode).toBe(400);
			}

			// Rewinding guard returns 409 for both PUT /file and POST /diff/hunk
			rewinding = true;
			const putRewind = await app.inject({
				method: "PUT",
				url: "/sessions/s1/workspace/file",
				payload: { path: "README.md", content: "blocked" },
			});
			expect(putRewind.statusCode).toBe(409);

			const hunkRewind = await app.inject({
				method: "POST",
				url: "/sessions/s1/workspace/diff/hunk",
				payload: { path: "README.md", action: "stage", patch: "@@ -1,1 +1,1 @@\n-# Hello\n+# Hi\n" },
			});
			expect(hunkRewind.statusCode).toBe(409);
			rewinding = false;

			// Nested .git segment is also rejected on POST /diff/hunk
			const nestedGitHunk = await app.inject({
				method: "POST",
				url: "/sessions/s1/workspace/diff/hunk",
				payload: { path: "sub/.git/config", action: "stage", patch: "@@ -1,1 +1,1 @@\n-a\n+b\n" },
			});
			expect(nestedGitHunk.statusCode).toBe(400);

			// Structural diff (newly staged file) sets structural: true and omits hunk patch
			writeFileSync(join(repo, "brand-new.ts"), "export const n = 1;\n");
			await git(repo, ["add", "brand-new.ts"]);
			const diffRes = await app.inject({
				method: "GET",
				url: "/sessions/s1/workspace/diff?path=brand-new.ts&scope=staged",
			});
			expect(diffRes.statusCode).toBe(200);
			const diffBody = diffRes.json();
			expect(diffBody.structural).toBe(true);
			expect(diffBody.hunks).toHaveLength(1);
			expect(diffBody.hunks[0].patch).toBeUndefined();
		} finally {
			await app.close();
			db.close();
		}
	});
});

test("entry actions require the same workspace, canonical paths, distinct names and empty folders for legacy rmdir", async () => {
	const workDir = mkTempDir("pipaya-wv-actions-");
	let rewinding = false;
	const { app, db } = await setupServer(workDir, { isRewinding: () => rewinding });
	const request = (action: string, path: string, extra: Record<string, string> = {}) => app.inject({
		method: "POST", url: "/sessions/s1/workspace/entry", payload: { action, path, workDir, ...extra },
	});
	const act = async (action: string, path: string, name?: string, root = workDir) => {
		const version = (await request("stat", path)).json().version;
		return (await request(action, path, { workDir: root, version, ...(name ? { name } : {}) })).statusCode;
	};
	try {
		expect(await act("mkdir", "docs")).toBe(200);
		expect(await act("create", "docs/new")).toBe(200);
		writeFileSync(join(workDir, "docs/new"), "keep");
		expect(await act("create", "docs/new")).toBe(409);
		expect(await act("create", "taken")).toBe(200);
		expect(await act("rename", "taken", "docs")).toBe(409);
		expect(await act("rename", "docs/new", "../escape")).toBe(400);
		expect(await act("rename", "docs/new", "한 글.md")).toBe(200);
		const path = "docs/한 글.md";
		expect(await Bun.file(join(workDir, path)).text()).toBe("keep");
		expect(await act("rmdir", "docs")).toBe(409);
		expect(await act("delete", "docs")).toBe(400);
		symlinkSync(join(workDir, "docs"), join(workDir, "alias"), "dir");
		symlinkSync(join(workDir, path), join(workDir, "link"));
		for (const invalid of ["../escape", "/absolute", ".git/config", "docs/../taken", "link", "alias/한 글.md", "docs\\new", "."]) {
			expect(await act("delete", invalid)).toBe(400);
		}
		expect(await act("delete", path, undefined, "elsewhere")).toBe(409);
		rewinding = true;
		expect(await act("delete", path)).toBe(409);
		rewinding = false;
		const stale = (await request("stat", path)).json().version;
		writeFileSync(join(workDir, path), "new version");
		expect((await request("delete", path, { version: stale })).statusCode).toBe(409);
		expect((await request("delete", path)).statusCode).toBe(409);
		expect(await act("copy", path, "copy")).toBe(200);
		expect(await act("move", "copy", "docs/second")).toBe(200);
		expect(await act("rename", "docs", "renamed")).toBe(200);
		expect(await act("move", "renamed", "renamed/nested")).toBe(400);
		expect(await act("rename", "renamed", "docs")).toBe(200);
		expect(await act("delete", "docs/second")).toBe(200);
		expect(await act("delete", path)).toBe(200);
		const items = (await request("trash", "")).json().entries;
		expect(items).toHaveLength(2);
		const item = items.find((entry: {path:string}) => entry.path === path);
		expect(await act("restore", "wrong", item.id)).toBe(400);
		expect(await act("restore", path, item.id)).toBe(200);
		expect(await Bun.file(join(workDir, path)).text()).toBe("new version");
		expect(await act("delete", path)).toBe(200);
		expect((await request("upload", "blob", { content: "AP8=" })).statusCode).toBe(200);
		expect(await Bun.file(join(workDir, "blob")).bytes()).toEqual(new Uint8Array([0,255]));
		expect((await request("upload", "blob", {content:""})).statusCode).toBe(409);
		expect(await act("rmdir", "docs")).toBe(200);
		// A legacy empty folder has no payload, just a record.
		const empty = (await request("trash", "")).json().entries.find((e: { dir: boolean }) => e.dir);
		expect(await act("restore", "docs", empty.id)).toBe(200);
		expect(readdirSync(join(workDir, "docs"))).toEqual([]);
	} finally {
		await app.close();
		db.close();
	}
});

test("folder copies publish complete independent trees or nothing", async () => {
	const workDir = mkTempDir("pipaya-entry-copy-");
	const { app, db } = await setupServer(workDir);
	const src = join(workDir, "src.v2"), dest = join(workDir, "src.v2 (1)");
	const request = (action: string, name?: string, version?: string) => app.inject({
		method: "POST", url: "/sessions/s1/workspace/entry", payload: { workDir, action, path: "src.v2", name, version },
	});
	const copy = async (name: string) => request("copy", name, (await request("stat")).json().version);
	try {
		mkdirSync(join(src, "nested", "empty"), { recursive: true });
		if (process.platform !== "win32") {
			fs.chmodSync(src, 0o755);
			fs.chmodSync(join(src, "nested"), 0o750);
		}
		writeFileSync(join(src, "nested", "한 글"), "original");
		writeFileSync(join(src, ".hidden"), "hidden");
		const binary = Buffer.concat([Buffer.alloc(150_000, 0x80), Buffer.from([0, 255])]);
		writeFileSync(join(src, "data.bin"), binary);
		expect((await request("copy", "stale", "stale")).statusCode).toBe(409);
		expect((await copy("src.v2/nested/child")).statusCode).toBe(400);
		expect((await copy("src.v2 (1)")).statusCode).toBe(200);
		expect(readdirSync(join(dest, "nested", "empty"))).toEqual([]);
		if (process.platform !== "win32") {
			expect(lstatSync(dest).mode & 0o777).toBe(0o755 & ~process.umask());
			expect(lstatSync(join(dest, "nested")).mode & 0o777).toBe(0o750 & ~process.umask());
		}
		expect(readFileSync(join(dest, ".hidden"), "utf8")).toBe("hidden");
		expect(readFileSync(join(dest, "data.bin")).equals(binary)).toBe(true);
		expect(readFileSync(join(dest, "nested", "한 글"), "utf8")).toBe("original");
		writeFileSync(join(dest, "nested", "한 글"), "independent");
		expect((await copy("src.v2 (1)")).statusCode).toBe(409);
		expect(readFileSync(join(src, "nested", "한 글"), "utf8")).toBe("original");
		expect(readFileSync(join(dest, "nested", "한 글"), "utf8")).toBe("independent");

		const readOnly = join(src, "nested", "empty");
		if (process.platform !== "win32") fs.chmodSync(readOnly, 0o555);
		const publish = spyOn(fs, "renameSync").mockImplementationOnce(() => {
			throw Object.assign(new Error("busy"), { code: "EBUSY" });
		});
		try {
			expect((await copy("busy")).json().message).toBe("folder unavailable");
		} finally { publish.mockRestore(); }
		expect(readdirSync(workDir).sort()).toEqual(["src.v2", "src.v2 (1)"]);
		const large = join(src, "too-large");
		writeFileSync(large, "");
		fs.truncateSync(large, 256 * 1024 * 1024 + 1);
		expect((await copy("oversize")).json().message).toBe("folder copy too large");
		unlinkSync(large);
		const link = join(src, "nested", "link");
		symlinkSync(dest, link, "dir");
		expect((await copy("unsafe")).statusCode).toBe(409);
		unlinkSync(link);
		writeFileSync(join(src, "nested", ".git"), "gitdir: elsewhere");
		expect((await copy("unsafe")).statusCode).toBe(409);
		expect(readdirSync(workDir).sort()).toEqual(["src.v2", "src.v2 (1)"]);
	} finally {
		await app.close();
		db.close();
	}
});

test("folder trash and restore move one tree, without following links or replacing another entry", async () => {
	const workDir = mkTempDir("pipaya-entry-trash-");
	const outside = mkTempDir("pipaya-entry-out-");
	const { app, db, dataDir } = await setupServer(workDir);
	const request = (action: string, path: string, extra: Record<string, unknown> = {}) => app.inject({
		method: "POST", url: "/sessions/s1/workspace/entry", payload: { action, path, workDir, ...extra },
	});
	const version = async () => (await request("stat", "docs")).json().version;
	const trash = async () => (await request("trash", "")).json().entries;
	const doc = join(workDir, "docs");
	const note = join(doc, "nested", "한 글.md");
	const restore = (name: string) => request("restore", "docs", { name });
	try {
		mkdirSync(join(doc, "nested"), { recursive: true });
		writeFileSync(note, "노트");
		writeFileSync(join(outside, "keep"), "outside data");
		symlinkSync(outside, join(doc, "nested", "link"), "dir");
		symlinkSync(outside, join(workDir, "alias"), "dir");
		expect((await request("rmdir", "alias", { recursive: true })).statusCode).toBe(400);
		expect((await request("delete", "docs", { version: await version(), recursive: true })).statusCode).toBe(400);
		const stale = await version();
		renameSync(doc, join(workDir, "old"));
		mkdirSync(doc);
		expect((await request("rmdir", "docs", { version: stale, recursive: true })).statusCode).toBe(409);
		renameSync(doc, join(workDir, "empty"));
		renameSync(join(workDir, "old"), doc);
		writeFileSync(join(doc, ".hidden"), "hidden");

		// No copy-and-remove fallback: a failed rename leaves the original and permits retry.
		const confirmed = { version: await version(), recursive: true };
		const move = spyOn(fs, "renameSync").mockImplementationOnce(() => {
			throw Object.assign(new Error("different volume"), { code: "EXDEV" });
		});
		try {
			const failed = await request("rmdir", "docs", confirmed);
			expect(failed.statusCode).toBe(409);
			expect(failed.json().message).toBe("trash is on another volume");
		} finally { move.mockRestore(); }
		expect(readFileSync(note, "utf8")).toBe("노트");
		const bins = join(dataDir, "workspace-trash");
		const bin = join(bins, readdirSync(bins)[0]!);
		expect(readdirSync(bin)).toEqual([]);

		const result = await request("rmdir", "docs", confirmed);
		expect(result.statusCode).toBe(200);
		const { item } = result.json();
		expect(item).toMatchObject({ path: "docs", dir: true });
		expect(await trash()).toEqual([item]);
		expect(existsSync(doc)).toBe(false);
		expect(readFileSync(join(outside, "keep"), "utf8")).toBe("outside data");
		expect((await request("restore", "other", { name: item.id })).statusCode).toBe(400);
		mkdirSync(doc);
		expect((await restore(item.id)).statusCode).toBe(409);
		expect(readdirSync(doc)).toEqual([]);
		renameSync(doc, join(workDir, "taken"));

		// A missing or replaced payload must not be restored as an empty folder or a link.
		const payload = join(bin, item.id);
		const backup = `${payload}.backup`;
		renameSync(payload, backup);
		expect(await trash()).toEqual([]);
		expect((await restore(item.id)).statusCode).toBe(400);
		symlinkSync(outside, payload, "dir");
		expect((await restore(item.id)).statusCode).toBe(400);
		expect(existsSync(doc)).toBe(false);
		unlinkSync(payload);
		renameSync(backup, payload);
		expect((await restore(item.id)).statusCode).toBe(200);
		expect(await trash()).toEqual([]);
		expect(readFileSync(note, "utf8")).toBe("노트");
		expect(readFileSync(join(doc, ".hidden"), "utf8")).toBe("hidden");
		expect(lstatSync(join(doc, "nested", "link")).isSymbolicLink()).toBe(true);
		expect(readFileSync(join(outside, "keep"), "utf8")).toBe("outside data");
	} finally {
		await app.close();
		db.close();
	}
});

test("workspace move: a failed copy or unlink keeps the original, and retry can use the same destination", async () => {
	const workDir = mkTempDir("pipaya-entry-move-");
	const { app, db } = await setupServer(workDir);
	const from = join(workDir, "original"), to = join(workDir, "moved");
	writeFileSync(from, "original text");
	const version = async () => (await app.inject({
		method: "POST", url: "/sessions/s1/workspace/entry", payload: { action: "stat", workDir, path: "original" },
	})).json().version;
	const external = () => { throw Object.assign(new Error("different volume"), { code: "EXDEV" }); };
	try {
		const first = await version();
		expect(() => moveFile(from, to, first, { linkSync: external, copyFileSync: () => { throw new Error("full"); }, unlinkSync })).toThrow("full");
		expect(readdirSync(workDir)).toEqual(["original"]);
		for (const link of [external, linkSync]) {
			const current = await version();
			expect(() => moveFile(from, to, current, {
				linkSync: link, copyFileSync,
				unlinkSync(path) {
					if (path === from) throw new Error("locked");
					unlinkSync(path);
				},
			})).toThrow("locked");
			expect(await Bun.file(from).text()).toBe("original text");
			expect(existsSync(to)).toBe(false);
		}
		moveFile(from, to, await version(), { linkSync: external, copyFileSync, unlinkSync });
		expect(await Bun.file(to).text()).toBe("original text");
		expect(existsSync(from)).toBe(false);
	} finally { await app.close(); db.close(); }
});

test("folder ZIP is complete, scoped, versioned, and rejects links, Git metadata and excessive size", async () => {
	const { unzipSync } = await import("fflate");
	const workDir = mkTempDir("pipaya-zip-");
	const { app, db } = await setupServer(workDir);
	const folder = "결과 폴더";
	const dir = join(workDir, folder);
	const stat = async () => (await app.inject({ method: "POST", url: "/sessions/s1/workspace/entry", payload: { action: "stat", workDir, path: folder } })).json();
	const download = (version: string, path = folder, root = workDir) => app.inject({
		method: "POST", url: "/sessions/s1/workspace/folder.zip", payload: { path, workDir: root, version },
	});
	try {
		mkdirSync(join(dir, "empty"), { recursive: true });
		const data = Buffer.from(Array.from({ length: 270_000 }, (_, i) => (i >> 4) % 251));
		writeFileSync(join(dir, "a.bin"), data);
		let checks = 0;
		await expect(folderZip(dir, () => ++checks > 2)).rejects.toThrow("entry changed");
		const info = await stat();
		expect(info.zip).toBe(true);
		const res = await download(info.version);
		expect(res.statusCode).toBe(200);
		expect(res.headers["content-type"]).toBe("application/zip");
		const entries = unzipSync(new Uint8Array(res.rawPayload));
		expect(Object.keys(entries).sort()).toEqual([`${folder}/`, `${folder}/a.bin`, `${folder}/empty/`]);
		expect(Buffer.from(entries[`${folder}/a.bin`]!).equals(data)).toBe(true);
		for (const path of ["", ".", "..", "../out", ".git", dir, `${folder}/../x`]) expect((await download(info.version, path)).statusCode).toBe(400);
		expect((await download("stale")).statusCode).toBe(409);
		expect((await download(info.version, folder, "elsewhere")).statusCode).toBe(409);
		const link = join(dir, "link");
		symlinkSync(join(dir, "a.bin"), link);
		expect((await download((await stat()).version)).statusCode).toBe(409);
		unlinkSync(link);
		writeFileSync(join(dir, ".git"), "metadata");
		expect((await download((await stat()).version)).statusCode).toBe(409);
		unlinkSync(join(dir, ".git"));
		fs.truncateSync(join(dir, "a.bin"), 51 * 1024 * 1024);
		expect((await download((await stat()).version)).statusCode).toBe(413);
	} finally { await app.close(); db.close(); }
});
