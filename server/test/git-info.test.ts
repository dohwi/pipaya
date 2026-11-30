import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import { branchOf, repoOf, worktreesOf } from "../src/git-info.ts";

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
	test("a submodule's linked worktree resolves the same root as the submodule itself", () => {
		// Standard git submodule config stores core.worktree relative to `.git/modules/<name>`
		writeFileSync(join(main, ".git/modules/lib/config"), "[core]\n\tworktree = ../../../vendor/lib\n");
		const subWt = join(dir, "lib-wt");
		mkdirSync(join(main, ".git/modules/lib/worktrees/lib-wt"), { recursive: true });
		writeFileSync(join(main, ".git/modules/lib/worktrees/lib-wt/HEAD"), "ref: refs/heads/sub-feat\n");
		writeFileSync(join(main, ".git/modules/lib/worktrees/lib-wt/commondir"), "../..\n");
		mkdirSync(subWt);
		writeFileSync(join(subWt, ".git"), `gitdir: ${join(main, ".git/modules/lib/worktrees/lib-wt")}\n`);
		expect(repoOf(subWt, "/nowhere")).toEqual({ root: sub, top: subWt, branch: "sub-feat", main: false });
	});
	test("worktreesOf enumerates linked worktrees of a bare repo without listing the bare gitdir itself", () => {
		const bare = join(dir, "bare.git");
		const bareWt = join(dir, "bare-wt");
		mkdirSync(join(bare, "worktrees/bare-wt"), { recursive: true });
		writeFileSync(join(bare, "HEAD"), "ref: refs/heads/main\n");
		mkdirSync(bareWt);
		writeFileSync(join(bareWt, ".git"), `gitdir: ${join(bare, "worktrees/bare-wt")}\n`);
		writeFileSync(join(bare, "worktrees/bare-wt/HEAD"), "ref: refs/heads/bare-feat\n");
		writeFileSync(join(bare, "worktrees/bare-wt/gitdir"), `${join(bareWt, ".git")}\n`);
		expect(worktreesOf(bare)).toEqual([{ path: bareWt, branch: "bare-feat" }]);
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
			expect(r.json().repos[viaSymMain]).toEqual({ root: main, top: viaSymMain, branch: "main", main: true });
			expect(r.json().repos[viaSymWt]).toEqual({ root: main, top: viaSymWt, branch: "feat/x", main: false });
		} finally {
			await confined.close();
		}
	});
});
