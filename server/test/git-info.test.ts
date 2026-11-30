import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import { branchOf, repoOf, worktreesOf } from "../src/git-info.ts";
import { movedNote, placeText, stayHint } from "../src/work-tree.ts";

const TOKEN = "git-info-test-token-0123456789abcd";
let dir: string;
let main: string;
let wt: string;
let plain: string;
let sub: string;
let app: App;

/** A main checkout on `main` and a worktree of it on `feat/x`, laid out the way git writes them. */
beforeAll(async () => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-git-")));
	main = join(dir, "app");
	wt = join(dir, "app-x");
	plain = join(dir, "notes");
	sub = join(main, "vendor/lib");
	mkdirSync(join(main, ".git/worktrees/app-x"), { recursive: true });
	mkdirSync(join(main, "client/src"), { recursive: true });
	writeFileSync(join(main, ".git/HEAD"), "ref: refs/heads/main\n");
	mkdirSync(wt);
	writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git/worktrees/app-x")}\n`);
	writeFileSync(join(main, ".git/worktrees/app-x/HEAD"), "ref: refs/heads/feat/x\n");
	writeFileSync(join(main, ".git/worktrees/app-x/commondir"), "../..\n");
	// a submodule: its `.git` points into the parent's modules, with no commondir
	mkdirSync(join(main, ".git/modules/lib"), { recursive: true });
	writeFileSync(join(main, ".git/modules/lib/HEAD"), "0123456789abcdef0123456789abcdef01234567\n");
	mkdirSync(sub, { recursive: true });
	writeFileSync(join(sub, ".git"), "gitdir: ../../.git/modules/lib\n");
	mkdirSync(plain);
	app = await buildApp({ host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: TOKEN, workspaceRoot: dir, logLevel: "silent" }, { strictResponses: true });
});
afterAll(async () => {
	await app.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("repoOf", () => {
	test("the main checkout and its worktree name the same root, each with its own branch", () => {
		expect(repoOf(main, "/nowhere")).toEqual({ root: main, top: main, branch: "main", main: true });
		expect(repoOf(wt, "/nowhere")).toEqual({ root: main, top: wt, branch: "feat/x", main: false });
		expect(branchOf(wt)).toBe("feat/x");
	});
	test("a folder inside the repository belongs to it", () => {
		expect(repoOf(join(main, "client/src"), "/nowhere")).toEqual({ root: main, top: main, branch: "main", main: true });
	});
	test("a submodule is its own repository; a detached HEAD has no branch", () => {
		expect(repoOf(sub, "/nowhere")).toEqual({ root: sub, top: sub, branch: null, main: true });
	});
	test("outside a repository, and a repository at home, are not repositories", () => {
		expect(repoOf(plain, "/nowhere")).toBeNull();
		expect(repoOf(main, main)).toBeNull();
		expect(repoOf(join(dir, "missing"), "/nowhere")).toBeNull();
	});
	test("a main checkout and linked worktree accessed through a symlink resolve to the same canonical root", () => {
		const linkRoot = join(dir, "ws-link");
		symlinkSync(dir, linkRoot);
		const viaLinkMain = join(linkRoot, "app");
		const viaLinkWt = join(linkRoot, "app-x");
		expect(repoOf(viaLinkMain, "/nowhere")).toEqual({ root: main, top: viaLinkMain, branch: "main", main: true });
		expect(repoOf(viaLinkWt, "/nowhere")).toEqual({ root: main, top: viaLinkWt, branch: "feat/x", main: false });
	});
	test("a deleted worktree path nested inside a repository returns null instead of claiming the parent repo", () => {
		expect(repoOf(join(main, ".worktrees/deleted"), "/nowhere")).toBeNull();
	});
	test("a symlink pointing directly to a subdirectory inside a checkout still finds its repository", () => {
		const subLink = join(dir, "client-src-alias");
		symlinkSync(join(main, "client/src"), subLink);
		expect(repoOf(subLink, "/nowhere")).toEqual({ root: main, top: main, branch: "main", main: true });
	});
	test("a symlink inside repo A pointing to a subdirectory of repo B reports repo B (not lexical parent repo A)", () => {
		const repoB = join(dir, "repo-b");
		mkdirSync(join(repoB, ".git"), { recursive: true });
		mkdirSync(join(repoB, "pkg"), { recursive: true });
		writeFileSync(join(repoB, ".git/HEAD"), "ref: refs/heads/b-main\n");
		const crossLink = join(main, "link-to-b");
		symlinkSync(join(repoB, "pkg"), crossLink);
		expect(repoOf(crossLink, "/nowhere")).toEqual({ root: repoB, top: repoB, branch: "b-main", main: true });
	});
	test("a submodule's linked worktree resolves the same root as the submodule itself (including quoted worktree and ignoring non-core sections)", () => {
		// Non-core sections must be ignored; quoted core.worktree with trailing comment must parse
		writeFileSync(
			join(main, ".git/modules/lib/config"),
			'[alias]\n\tworktree = /wrong/path\n[core]\n\tworktree = "../../../vendor/lib" ; comment\n',
		);
		const subWt = join(dir, "lib-wt");
		mkdirSync(join(main, ".git/modules/lib/worktrees/lib-wt"), { recursive: true });
		writeFileSync(join(main, ".git/modules/lib/worktrees/lib-wt/HEAD"), "ref: refs/heads/sub-feat\n");
		writeFileSync(join(main, ".git/modules/lib/worktrees/lib-wt/commondir"), "../..\n");
		mkdirSync(subWt);
		writeFileSync(join(subWt, ".git"), `gitdir: ${join(main, ".git/modules/lib/worktrees/lib-wt")}\n`);
		expect(repoOf(subWt, "/nowhere")).toEqual({ root: sub, top: subWt, branch: "sub-feat", main: false });
	});
	test("a spoofed core.worktree pointing to an unrelated directory without a matching .git back-pointer falls back to bare shared dir", () => {
		const fakeMod = join(dir, "fake-mod-git");
		const unrelated = join(dir, "unrelated-dir");
		const fakeWt = join(dir, "fake-wt");
		mkdirSync(join(fakeMod, "worktrees/w1"), { recursive: true });
		mkdirSync(unrelated, { recursive: true });
		mkdirSync(fakeWt, { recursive: true });
		writeFileSync(join(fakeMod, "config"), `[core]\n\tworktree = "${unrelated}"\n`);
		writeFileSync(join(fakeMod, "worktrees/w1/HEAD"), "ref: refs/heads/spoof\n");
		writeFileSync(join(fakeMod, "worktrees/w1/commondir"), "../..\n");
		writeFileSync(join(fakeWt, ".git"), `gitdir: ${join(fakeMod, "worktrees/w1")}\n`);
		expect(repoOf(fakeWt, "/nowhere")).toEqual({ root: fakeMod, top: fakeWt, branch: "spoof", main: false, bare: true });
	});
	test("a broken .git pointer whose target gitdir is gone returns null instead of a fake detached-HEAD main repo", () => {
		const broken = join(dir, "broken-wt");
		mkdirSync(broken, { recursive: true });
		writeFileSync(join(broken, ".git"), `gitdir: ${join(dir, "does-not-exist")}\n`);
		expect(repoOf(broken, "/nowhere")).toBeNull();
	});
	test("a symlink inside repo A pointing to a plain non-repo directory outside returns null (not repo A)", () => {
		const plain = join(dir, "plain-outside");
		mkdirSync(plain, { recursive: true });
		const linkToPlain = join(main, "link-to-plain");
		symlinkSync(plain, linkToPlain);
		expect(repoOf(linkToPlain, "/nowhere")).toBeNull();
	});
	test("readCoreConfig ignores [core \"subsection\"] and recognizes git boolean bare = yes", () => {
		const bareDir = join(dir, "bare-yes");
		const wt = join(dir, "bare-yes-wt");
		mkdirSync(join(bareDir, "worktrees/w1"), { recursive: true });
		mkdirSync(wt, { recursive: true });
		writeFileSync(join(bareDir, "config"), '[core]\n\tbare = yes\n[core "sub"]\n\tbare = false\n\tworktree = /wrong\n');
		writeFileSync(join(bareDir, "worktrees/w1/HEAD"), "ref: refs/heads/by\n");
		writeFileSync(join(bareDir, "worktrees/w1/commondir"), "../..\n");
		writeFileSync(join(wt, ".git"), `gitdir: ${join(bareDir, "worktrees/w1")}\n`);
		expect(repoOf(wt, "/nowhere")).toEqual({ root: bareDir, top: wt, branch: "by", main: false, bare: true });
	});
	test("a non-regular FIFO at .git/HEAD never blocks repoOf and returns null", () => {
		if (process.platform === "win32") return;
		const fifoRepo = join(dir, "fifo-repo");
		mkdirSync(join(fifoRepo, ".git"), { recursive: true });
		const headPath = join(fifoRepo, ".git/HEAD");
		const mk = Bun.spawnSync(["mkfifo", headPath]);
		if (mk.exitCode !== 0 || !existsSync(headPath)) return;
		expect(repoOf(fifoRepo, "/nowhere")).toBeNull();
	});
	test("a normal .git-directory repository with core.worktree configured still groups its linked worktree with main (non-bare)", () => {
		const norm = join(dir, "norm-wt-cfg");
		const normWt = join(dir, "norm-wt-cfg-linked");
		mkdirSync(join(norm, ".git/worktrees/w1"), { recursive: true });
		mkdirSync(normWt, { recursive: true });
		writeFileSync(join(norm, ".git/HEAD"), "ref: refs/heads/main\n");
		writeFileSync(join(norm, ".git/config"), `[core] worktree = ${norm}\n`);
		writeFileSync(join(norm, ".git/worktrees/w1/HEAD"), "ref: refs/heads/feat\n");
		writeFileSync(join(norm, ".git/worktrees/w1/commondir"), "../..\n");
		writeFileSync(join(normWt, ".git"), `gitdir: ${join(norm, ".git/worktrees/w1")}\n`);
		expect(repoOf(norm, "/nowhere")).toEqual({ root: norm, top: norm, branch: "main", main: true });
		expect(repoOf(normWt, "/nowhere")).toEqual({ root: norm, top: normWt, branch: "feat", main: false });
	});
	test("worktreesOf respects allowed confinement and skips out-of-bounds worktrees", () => {
		expect(worktreesOf(main, (p) => p === main || p.startsWith(`${main}/`))).toEqual([{ path: main, branch: "main" }]);
	});
	test("worktreesOf enumerates linked worktrees of a bare repo without listing the bare gitdir itself, and repoOf marks it bare", () => {
		const bare = join(dir, "bare.git");
		const bareWt = join(dir, "bare-wt");
		mkdirSync(join(bare, "worktrees/bare-wt"), { recursive: true });
		writeFileSync(join(bare, "HEAD"), "ref: refs/heads/main\n");
		mkdirSync(bareWt);
		writeFileSync(join(bareWt, ".git"), `gitdir: ${join(bare, "worktrees/bare-wt")}\n`);
		writeFileSync(join(bare, "worktrees/bare-wt/HEAD"), "ref: refs/heads/bare-feat\n");
		writeFileSync(join(bare, "worktrees/bare-wt/commondir"), "../..\n");
		writeFileSync(join(bare, "worktrees/bare-wt/gitdir"), `${join(bareWt, ".git")}\n`);
		expect(worktreesOf(bare)).toEqual([{ path: bareWt, branch: "bare-feat" }]);
		expect(repoOf(bareWt, "/nowhere")).toEqual({ root: bare, top: bareWt, branch: "bare-feat", main: false, bare: true });
	});
});

describe("POST /fs/repos", () => {
	const post = async (body: unknown) => {
		const r = await app.server.inject({ method: "POST", url: "/fs/repos", headers: { authorization: `Bearer ${TOKEN}` }, payload: body as object });
		return { status: r.statusCode, json: r.json() };
	};
	test("answers per folder", async () => {
		const r = await post({ paths: [main, wt, plain, "relative/path", "/"] });
		expect(r.status).toBe(200);
		expect(r.json.repos[main]).toEqual({ root: main, top: main, branch: "main", main: true });
		expect(r.json.repos[wt]).toEqual({ root: main, top: wt, branch: "feat/x", main: false });
		expect(r.json.repos[plain]).toBeNull();
		expect(r.json.repos["relative/path"]).toBeNull();
		expect(r.json.repos["/"]).toBeNull();
	});
	test("needs the token", async () => {
		const r = await app.server.inject({ method: "POST", url: "/fs/repos", payload: { paths: [main] } });
		expect(r.statusCode).toBe(401);
	});
	test("resolves repositories when --workspace itself is a symlink", async () => {
		const symWs = join(dir, "sym-workspace");
		symlinkSync(dir, symWs);
		const confined = await buildApp(
			{ host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "db-sym.sqlite"), token: TOKEN, workspaceRoot: symWs, restrictWorkspace: true, logLevel: "silent" },
			{ strictResponses: true },
		);
		try {
			const viaSymMain = join(symWs, "app");
			const viaSymWt = join(symWs, "app-x");
			const r = await confined.server.inject({
				method: "POST",
				url: "/fs/repos",
				headers: { authorization: `Bearer ${TOKEN}` },
				payload: { paths: [viaSymMain, viaSymWt] },
			});
			expect(r.statusCode).toBe(200);
			// Projected into the lexical workspace prefix so clients can reuse `root` in `/fs/repos` and `/sessions`
			expect(r.json().repos[viaSymMain]).toEqual({ root: viaSymMain, top: viaSymMain, branch: "main", main: true });
			expect(r.json().repos[viaSymWt]).toEqual({ root: viaSymMain, top: viaSymWt, branch: "feat/x", main: false });
			// Passing the returned `root` back into `/fs/repos` succeeds inside lexical confinement (fixes promoted worktree inheritance)
			const rRoot = await confined.server.inject({
				method: "POST",
				url: "/fs/repos",
				headers: { authorization: `Bearer ${TOKEN}` },
				payload: { paths: [r.json().repos[viaSymWt].root] },
			});
			expect(rRoot.statusCode).toBe(200);
			expect(rRoot.json().repos[viaSymMain]).toEqual({ root: viaSymMain, top: viaSymMain, branch: "main", main: true });
		} finally {
			await confined.close();
		}
	});
	test("confined --workspace refuses to read .git metadata or core.worktree pointing outside the workspace", async () => {
		const ws = join(dir, "confined-ws");
		const outside = join(dir, "outside-secret-repo");
		mkdirSync(join(ws, "escaped"), { recursive: true });
		mkdirSync(join(outside, ".git"), { recursive: true });
		writeFileSync(join(outside, ".git/HEAD"), "ref: refs/heads/secret-branch\n");
		writeFileSync(join(ws, "escaped/.git"), `gitdir: ${join(outside, ".git")}\n`);

		const confined = await buildApp(
			{ host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "db-conf.sqlite"), token: TOKEN, workspaceRoot: ws, restrictWorkspace: true, logLevel: "silent" },
			{ strictResponses: true },
		);
		try {
			const r = await confined.server.inject({
				method: "POST",
				url: "/fs/repos",
				headers: { authorization: `Bearer ${TOKEN}` },
				payload: { paths: [join(ws, "escaped")] },
			});
			expect(r.statusCode).toBe(200);
			expect(r.json().repos[join(ws, "escaped")]).toBeNull();

			// Even when `.git` directory sits inside workspace, a symlinked HEAD pointing outside is refused
			mkdirSync(join(ws, "head-escape/.git"), { recursive: true });
			symlinkSync(join(outside, ".git/HEAD"), join(ws, "head-escape/.git/HEAD"));
			const r2 = await confined.server.inject({
				method: "POST",
				url: "/fs/repos",
				headers: { authorization: `Bearer ${TOKEN}` },
				payload: { paths: [join(ws, "head-escape")] },
			});
			expect(r2.statusCode).toBe(200);
			expect(r2.json().repos[join(ws, "head-escape")]).toBeNull();

			// Workdir display/hint helpers must also respect metaAllowed confinement and never leak outside branch names
			const inWs = (p: string) => p === ws || p.startsWith(`${ws}/`);
			expect(placeText(join(ws, "escaped"), inWs)).toBe(join(ws, "escaped"));
			expect(movedNote(join(ws, "escaped"), join(ws, "escaped"), null, "user", inWs)).not.toContain("secret-branch");
			expect(stayHint(join(ws, "escaped"), join(ws, "escaped"), join(outside, "file.ts"), inWs)).toBeNull();
		} finally {
			await confined.close();
		}
	});
});
