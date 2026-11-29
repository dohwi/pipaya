import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpError } from "../src/errors.ts";
import { applyGitHunk, buildCanonicalHunkPatch, MAX_HUNK_PATCH_BYTES, quoteGitPath } from "../src/git-hunk.ts";
import { parseUnifiedDiff, safeInsideRoot } from "../src/routes/workspace-viewer-routes.ts";

function git(cwd: string, ...args: string[]): string {
	const proc = Bun.spawnSync(["git", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...process.env,
			GIT_TERMINAL_PROMPT: "0",
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	});
	if (proc.exitCode !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
	}
	return proc.stdout.toString();
}

describe("git-hunk", () => {
	let repoDir: string;

	beforeEach(() => {
		repoDir = mkdtempSync(join(tmpdir(), "pipaya-git-hunk-"));
		git(repoDir, "init");
		git(repoDir, "config", "user.name", "Test");
		git(repoDir, "config", "user.email", "test@example.com");
	});

	afterEach(() => {
		rmSync(repoDir, { recursive: true, force: true });
	});

	it("stages, unstages, and reverts a single hunk from a multi-hunk file", async () => {
		const initial = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
		writeFileSync(join(repoDir, "sample.txt"), initial, "utf-8");
		git(repoDir, "add", "sample.txt");
		git(repoDir, "commit", "-m", "initial");

		const editedLines = initial.trimEnd().split("\n");
		editedLines[1] = "line 2 EDITED";
		editedLines[17] = "line 18 EDITED";
		writeFileSync(join(repoDir, "sample.txt"), `${editedLines.join("\n")}\n`, "utf-8");

		const rawDiff = git(repoDir, "diff", "--no-color", "--unified=3", "--", "sample.txt");
		const parsed = parseUnifiedDiff(rawDiff);
		expect(parsed.hunks).toHaveLength(2);
		expect(parsed.hunks[0]?.patch).toBeDefined();
		expect(parsed.hunks[1]?.patch).toBeDefined();

		// Stage only the first hunk
		await applyGitHunk(repoDir, "sample.txt", "stage", parsed.hunks[0]!.patch!);
		const stagedDiff = git(repoDir, "diff", "--cached", "--no-color", "--unified=3", "--", "sample.txt");
		expect(stagedDiff).toContain("line 2 EDITED");
		expect(stagedDiff).not.toContain("line 18 EDITED");

		const remainingUnstaged = git(repoDir, "diff", "--no-color", "--unified=3", "--", "sample.txt");
		expect(remainingUnstaged).not.toContain("line 2 EDITED");
		expect(remainingUnstaged).toContain("line 18 EDITED");

		// Unstage the first hunk
		const stagedParsed = parseUnifiedDiff(stagedDiff);
		expect(stagedParsed.hunks).toHaveLength(1);
		await applyGitHunk(repoDir, "sample.txt", "unstage", stagedParsed.hunks[0]!.patch!);
		expect(git(repoDir, "diff", "--cached", "--", "sample.txt")).toBe("");

		// Revert only the second hunk in working tree
		const unstagedAgain = parseUnifiedDiff(git(repoDir, "diff", "--no-color", "--unified=3", "--", "sample.txt"));
		expect(unstagedAgain.hunks).toHaveLength(2);
		await applyGitHunk(repoDir, "sample.txt", "revert", unstagedAgain.hunks[1]!.patch!);

		const finalContent = readFileSync(join(repoDir, "sample.txt"), "utf-8");
		expect(finalContent).toContain("line 2 EDITED");
		expect(finalContent).toContain("line 18\n");
		expect(finalContent).not.toContain("line 18 EDITED");
	});

	it("preserves '\\ No newline at end of file' across stage, unstage, and revert", async () => {
		writeFileSync(join(repoDir, "no-eof.txt"), "alpha\nbeta", "utf-8"); // no trailing newline
		git(repoDir, "add", "no-eof.txt");
		git(repoDir, "commit", "-m", "no eof");

		writeFileSync(join(repoDir, "no-eof.txt"), "alpha\nbeta-modified", "utf-8"); // still no trailing newline
		const rawDiff = git(repoDir, "diff", "--no-color", "--unified=3", "--", "no-eof.txt");
		expect(rawDiff).toContain("\\ No newline at end of file");

		const parsed = parseUnifiedDiff(rawDiff);
		expect(parsed.hunks).toHaveLength(1);
		expect(parsed.hunks[0]!.patch).toContain("\\ No newline at end of file");

		await applyGitHunk(repoDir, "no-eof.txt", "stage", parsed.hunks[0]!.patch!);
		const staged = git(repoDir, "diff", "--cached", "--no-color", "--unified=3", "--", "no-eof.txt");
		expect(staged).toContain("beta-modified");

		const stagedParsed = parseUnifiedDiff(staged);
		await applyGitHunk(repoDir, "no-eof.txt", "unstage", stagedParsed.hunks[0]!.patch!);
		expect(git(repoDir, "diff", "--cached", "--", "no-eof.txt")).toBe("");

		await applyGitHunk(repoDir, "no-eof.txt", "revert", parsed.hunks[0]!.patch!);
		expect(readFileSync(join(repoDir, "no-eof.txt"), "utf-8")).toBe("alpha\nbeta");
	});

	it("returns 409 conflict when file changed concurrently and hunk context no longer matches", async () => {
		writeFileSync(join(repoDir, "conflict.txt"), "one\ntwo\nthree\n", "utf-8");
		git(repoDir, "add", "conflict.txt");
		git(repoDir, "commit", "-m", "init");

		writeFileSync(join(repoDir, "conflict.txt"), "one\ntwo-v1\nthree\n", "utf-8");
		const stale = parseUnifiedDiff(git(repoDir, "diff", "--no-color", "--unified=3", "--", "conflict.txt"));

		// Concurrent modification in working tree before revert
		writeFileSync(join(repoDir, "conflict.txt"), "one\ntwo-v2-completely-different\nthree\n", "utf-8");

		let caught: unknown;
		try {
			await applyGitHunk(repoDir, "conflict.txt", "revert", stale.hunks[0]!.patch!);
		} catch (e) {
			caught = e;
		}
		expect(caught).toBeInstanceOf(HttpError);
		expect((caught as HttpError).status).toBe(409);
	});

	it("rejects untracked and gitignored files with 422", async () => {
		writeFileSync(join(repoDir, "new-file.txt"), "hello\n", "utf-8");
		let caught: unknown;
		try {
			await applyGitHunk(repoDir, "new-file.txt", "stage", "@@ -0,0 +1,1 @@\n+hello\n");
		} catch (e) {
			caught = e;
		}
		expect(caught).toBeInstanceOf(HttpError);
		expect((caught as HttpError).status).toBe(422);

		// .gitignored file must also be rejected even on revert
		writeFileSync(join(repoDir, ".gitignore"), ".env\n", "utf-8");
		writeFileSync(join(repoDir, ".env"), "SECRET=1\n", "utf-8");
		let ignoredErr: unknown;
		try {
			await applyGitHunk(repoDir, ".env", "revert", "@@ -1,1 +1,1 @@\n-SECRET=0\n+SECRET=1\n");
		} catch (e) {
			ignoredErr = e;
		}
		expect(ignoredErr).toBeInstanceOf(HttpError);
		expect((ignoredErr as HttpError).status).toBe(422);
	});

	it("safely handles option-like filenames ('--flag.txt') without option injection and blocks path escapes", async () => {
		// Path traversal & symlink escapes are blocked by safeInsideRoot
		expect(safeInsideRoot(repoDir, "../escape.txt")).toBeNull();
		expect(safeInsideRoot(repoDir, "/etc/passwd")).toBeNull();
		expect(safeInsideRoot(repoDir, "foo\0bar")).toBeNull();
		const outsideDir = mkdtempSync(join(tmpdir(), "pipaya-outside-"));
		try {
			const outsideFile = join(outsideDir, "secret.txt");
			writeFileSync(outsideFile, "secret\n", "utf-8");
			symlinkSync(outsideFile, join(repoDir, "link.txt"));
			expect(safeInsideRoot(repoDir, "link.txt")).toBeNull();
		} finally {
			rmSync(outsideDir, { recursive: true, force: true });
		}

		// Real tracked file whose name starts with "--" must be treated strictly as a path, never as a git option
		writeFileSync(join(repoDir, "--flag.txt"), "before\n", "utf-8");
		git(repoDir, "add", "--", "--flag.txt");
		git(repoDir, "commit", "-m", "add flag file");

		writeFileSync(join(repoDir, "--flag.txt"), "after\n", "utf-8");
		const parsed = parseUnifiedDiff(git(repoDir, "diff", "--no-color", "--unified=3", "--", "--flag.txt"));
		await applyGitHunk(repoDir, "--flag.txt", "stage", parsed.hunks[0]!.patch!);
		expect(git(repoDir, "diff", "--cached", "--", "--flag.txt")).toContain("+after");
	});

	it("blocks multi-hunk injection, cross-file header spoofing, NUL bytes, and oversized patches", () => {
		// Cross-file spoof: canonical builder rewrites headers strictly to target repoRel
		const spoofed = [
			"diff --git a/other.txt b/other.txt",
			"--- a/other.txt",
			"+++ b/other.txt",
			"@@ -1,1 +1,1 @@",
			"-a",
			"+b",
		].join("\n");
		const res = buildCanonicalHunkPatch("allowed.txt", spoofed);
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.patch).toContain("diff --git a/allowed.txt b/allowed.txt");
			expect(res.patch).not.toContain("other.txt");
		}

		// Multi-hunk injection rejected
		const multi = "@@ -1,1 +1,1 @@\n-a\n+b\n@@ -10,1 +10,1 @@\n-c\n+d\n";
		expect(buildCanonicalHunkPatch("a.txt", multi).ok).toBe(false);

		// Line-count mismatch / trailing header smuggling rejected
		const smuggled = "@@ -1,1 +1,1 @@\n-a\n+b\n--- a/evil.txt\n+++ b/evil.txt\n";
		expect(buildCanonicalHunkPatch("a.txt", smuggled).ok).toBe(false);

		// NUL byte rejected
		expect(buildCanonicalHunkPatch("a.txt", "@@ -1,1 +1,1 @@\n+a\0b\n").ok).toBe(false);

		// Oversized patch rejected
		const huge = `@@ -1,1 +1,1 @@\n+${"x".repeat(MAX_HUNK_PATCH_BYTES + 10)}\n`;
		expect(buildCanonicalHunkPatch("a.txt", huge).ok).toBe(false);

		// C-style quoting for special/non-ASCII paths
		expect(quoteGitPath("a/plain.ts")).toBe("a/plain.ts");
		expect(quoteGitPath('a/with "quote".ts')).toBe('"a/with \\"quote\\".ts"');

		// /dev/null structural headers rejected
		expect(
			buildCanonicalHunkPatch("new.txt", "--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,1 @@\n+hello\n").ok,
		).toBe(false);
		expect(
			buildCanonicalHunkPatch("del.txt", "--- a/del.txt\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-hello\n").ok,
		).toBe(false);
	});

	it("rejects hunk actions on newly added or deleted files and omits patch on structural diffs", async () => {
		writeFileSync(join(repoDir, "existing.txt"), "keep\n", "utf-8");
		git(repoDir, "add", "existing.txt");
		git(repoDir, "commit", "-m", "initial");

		// Newly staged file (A)
		writeFileSync(join(repoDir, "added.txt"), "brand new\n", "utf-8");
		git(repoDir, "add", "added.txt");
		const addedDiff = git(repoDir, "diff", "--cached", "--no-color", "--unified=3", "--", "added.txt");
		const parsedAdded = parseUnifiedDiff(addedDiff);
		expect(parsedAdded.structural).toBe(true);
		expect(parsedAdded.hunks).toHaveLength(1);
		expect(parsedAdded.hunks[0]?.patch).toBeUndefined();

		let err: unknown;
		try {
			await applyGitHunk(repoDir, "added.txt", "unstage", "@@ -0,0 +1,1 @@\n+brand new\n");
		} catch (e) {
			err = e;
		}
		expect(err).toBeInstanceOf(HttpError);
		expect((err as HttpError).status).toBe(422);
		expect((err as HttpError).code).toBe("structural_change");

		// Deleted file in working tree (D)
		rmSync(join(repoDir, "existing.txt"));
		const deletedDiff = git(repoDir, "diff", "--no-color", "--unified=3", "--", "existing.txt");
		const parsedDeleted = parseUnifiedDiff(deletedDiff);
		expect(parsedDeleted.structural).toBe(true);
		expect(parsedDeleted.hunks).toHaveLength(1);
		expect(parsedDeleted.hunks[0]?.patch).toBeUndefined();

		let delErr: unknown;
		try {
			await applyGitHunk(repoDir, "existing.txt", "stage", "@@ -1,1 +0,0 @@\n-keep\n");
		} catch (e) {
			delErr = e;
		}
		expect(delErr).toBeInstanceOf(HttpError);
		expect((delErr as HttpError).status).toBe(422);
		expect((delErr as HttpError).code).toBe("structural_change");
	});

	it("disables repo core.fsmonitor when running git hunk commands", async () => {
		writeFileSync(join(repoDir, "tracked.txt"), "one\n", "utf-8");
		git(repoDir, "add", "tracked.txt");
		git(repoDir, "commit", "-m", "init");

		writeFileSync(join(repoDir, "tracked.txt"), "two\n", "utf-8");
		const parsed = parseUnifiedDiff(git(repoDir, "diff", "--no-color", "--unified=3", "--", "tracked.txt"));

		const marker = join(repoDir, "fsmonitor-pwned");
		git(repoDir, "config", "core.fsmonitor", `sh -c 'touch "${marker}"'`);
		await applyGitHunk(repoDir, "tracked.txt", "stage", parsed.hunks[0]!.patch!);

		const { existsSync } = await import("node:fs");
		expect(existsSync(marker)).toBe(false);
	});
});
