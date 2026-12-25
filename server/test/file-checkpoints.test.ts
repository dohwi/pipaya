import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { FileCheckpoints, isSensitiveRelPath } from "../src/file-checkpoints.ts";
import { SessionStore } from "../src/store.ts";
import { buildTools, withPathLock } from "../src/tools.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()!();
});

function mkTmp(prefix = "pipaya-ckpt-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function makeFixture(limits?: { maxFileBytes?: number; maxCheckpointsPerSession?: number; maxBytesPerSession?: number; maxGlobalBytes?: number }) {
	const root = mkTmp();
	const ws = join(root, "ws");
	mkdirSync(ws, { recursive: true });
	const db = openDb(":memory:");
	cleanups.push(() => db.close());
	const store = new SessionStore(db);
	const now = Date.now();
	const session = {
		id: "sess-1",
		title: "test",
		name: "A1",
		purpose: "",
		cwd: ws,
		provider: "mock",
		model: "mock-1",
		thinkingLevel: "off" as const,
		serviceTier: null,
		systemPrompt: "",
		tools: ["read", "write", "edit"],
		parentId: null,
		closed: false,
		activeDir: null,
		createdAt: now,
		updatedAt: now,
	};
	store.create(session);
	const ckpt = new FileCheckpoints(db, limits);
	return { root, ws, db, store, session, ckpt };
}

function makeTools(ws: string, ckpt: FileCheckpoints, sessionId: string, getTurn: () => number) {
	const readTracker = new Map<string, { mtimeMs: number; size: number }>();
	const tools = buildTools(["write", "edit"], ws, [], {
		sessionId,
		getCwd: () => ws,
		readTracker,
		fileCheckpoint: {
			beforeWrite: (file) => ckpt.beforeWrite(sessionId, getTurn(), ws, file),
			afterWrite: (token, content) => ckpt.afterWrite(token as any, content),
		},
	});
	const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
	return {
		write: (path: string, content: string) => byName.write!.execute("tc-w", { path, content }),
		edit: (path: string, oldText: string, newText: string) => byName.edit!.execute("tc-e", { path, oldText, newText }),
	};
}

describe("FileCheckpoints unit", () => {
	test("same file modified twice in one turn stores only earliest original and restores it", async () => {
		const { ws, db, session, ckpt } = makeFixture();
		const target = join(ws, "hello.txt");
		writeFileSync(target, "original\n", "utf8");

		const turn = 1;
		const t = makeTools(ws, ckpt, session.id, () => turn);
		await t.edit("hello.txt", "original", "v1");
		await t.edit("hello.txt", "v1", "v2");

		expect(readFileSync(target, "utf8")).toBe("v2\n");
		const rowCount = (db.query("SELECT COUNT(*) AS c FROM file_checkpoints WHERE session_id = ?").get(session.id) as { c: number }).c;
		expect(rowCount).toBe(1);

		const turns = ckpt.listTurns(session.id);
		expect(turns).toHaveLength(1);
		expect(turns[0]!.turnSeq).toBe(1);
		expect(turns[0]!.files).toEqual([{ relPath: "hello.txt", action: "restore", skippedReason: null }]);

		const res = await ckpt.rewind(session.id, 1, ws);
		expect(res.applied).toBe(true);
		expect(res.conflicts).toEqual([]);
		expect(res.restored).toEqual(["hello.txt"]);
		expect(readFileSync(target, "utf8")).toBe("original\n");
		expect(ckpt.listTurns(session.id)).toEqual([]);
	});

	test("newly created file via write is deleted on rewind", async () => {
		const { ws, session, ckpt } = makeFixture();
		const t = makeTools(ws, ckpt, session.id, () => 2);
		await t.write("sub/new-file.txt", "created content");
		await t.edit("sub/new-file.txt", "created", "updated");

		const target = join(ws, "sub/new-file.txt");
		expect(existsSync(target)).toBe(true);

		const res = await ckpt.rewind(session.id, 2, ws);
		expect(res.applied).toBe(true);
		expect(res.deleted).toEqual(["sub/new-file.txt"]);
		expect(existsSync(target)).toBe(false);
	});

	test("multi-turn rewind to turn 1 reverts both turn 1 and turn 2", async () => {
		const { ws, session, ckpt } = makeFixture();
		writeFileSync(join(ws, "a.txt"), "a0", "utf8");

		let turn = 1;
		const t = makeTools(ws, ckpt, session.id, () => turn);
		await t.write("a.txt", "a1");
		await t.write("b.txt", "b1");

		turn = 3;
		await t.write("a.txt", "a2");
		await t.write("b.txt", "b2");
		await t.write("c.txt", "c1");

		// Preview turn 1
		const preview = await ckpt.rewind(session.id, 1, ws, { dryRun: true });
		expect(preview.applied).toBe(false);
		expect(preview.dryRun).toBe(true);
		expect(preview.files.map((f) => `${f.action}:${f.path}`).sort()).toEqual([
			"delete:b.txt",
			"delete:c.txt",
			"restore:a.txt",
		]);
		// Disk untouched by dryRun
		expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("a2");

		// Execute rewind to turn 1
		const res = await ckpt.rewind(session.id, 1, ws);
		expect(res.applied).toBe(true);
		expect(res.restored).toEqual(["a.txt"]);
		expect(res.deleted.sort()).toEqual(["b.txt", "c.txt"]);
		expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("a0");
		expect(existsSync(join(ws, "b.txt"))).toBe(false);
		expect(existsSync(join(ws, "c.txt"))).toBe(false);
	});

	test("external modification conflict blocks rewind by default and succeeds with force: true", async () => {
		const { ws, session, ckpt } = makeFixture();
		const target = join(ws, "config.txt");
		writeFileSync(target, "before", "utf8");

		const t = makeTools(ws, ckpt, session.id, () => 1);
		await t.write("config.txt", "agent-edit");

		// External user edit on disk
		writeFileSync(target, "user-manual-edit", "utf8");

		const blocked = await ckpt.rewind(session.id, 1, ws);
		expect(blocked.applied).toBe(false);
		expect(blocked.conflicts).toEqual(["config.txt"]);
		expect(blocked.files[0]?.conflict).toBe(true);
		expect(blocked.files[0]?.conflictReason).toBe("modified");
		// File was NOT overwritten
		expect(readFileSync(target, "utf8")).toBe("user-manual-edit");

		const forced = await ckpt.rewind(session.id, 1, ws, { force: true });
		expect(forced.applied).toBe(true);
		expect(forced.restored).toEqual(["config.txt"]);
		expect(readFileSync(target, "utf8")).toBe("before");
	});

	test("empty file (0 bytes) is captured and restored accurately", async () => {
		const { ws, session, ckpt } = makeFixture();
		const target = join(ws, "empty.txt");
		writeFileSync(target, "", "utf8");

		const t = makeTools(ws, ckpt, session.id, () => 0);
		await t.write("empty.txt", "non-empty now");
		expect(readFileSync(target, "utf8")).toBe("non-empty now");

		const res = await ckpt.rewind(session.id, 0, ws);
		expect(res.applied).toBe(true);
		expect(res.restored).toEqual(["empty.txt"]);
		expect(readFileSync(target, "utf8")).toBe("");
	});

	test("oversized file and binary file are recorded as skipped and not overwritten", async () => {
		const { ws, session, ckpt } = makeFixture({ maxFileBytes: 64 });
		const big = join(ws, "big.txt");
		const bin = join(ws, "data.bin");
		writeFileSync(big, "x".repeat(128), "utf8");
		writeFileSync(bin, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

		const t = makeTools(ws, ckpt, session.id, () => 1);
		await t.write("big.txt", "smaller");
		await t.write("data.bin", "text");

		const res = await ckpt.rewind(session.id, 1, ws);
		expect(res.applied).toBe(true);
		expect(res.skipped).toEqual([
			{ path: "big.txt", reason: "too_large" },
			{ path: "data.bin", reason: "binary" },
		]);
		expect(readFileSync(big, "utf8")).toBe("smaller");
		expect(readFileSync(bin, "utf8")).toBe("text");
	});

	test("symlink escape, outside workspace, and .git internals are blocked", async () => {
		const { root, ws, session, ckpt } = makeFixture();
		const outside = join(root, "secret.txt");
		writeFileSync(outside, "top-secret", "utf8");

		// 1. Symlink inside workspace pointing outside
		const linkPath = join(ws, "escape.txt");
		symlinkSync(outside, linkPath);

		// 2. .git/HEAD inside workspace
		mkdirSync(join(ws, ".git"), { recursive: true });
		writeFileSync(join(ws, ".git/HEAD"), "ref: refs/heads/main\n", "utf8");

		// 3. Regular file later swapped with symlink before rewind (TOCTOU defense)
		const normal = join(ws, "normal.txt");
		writeFileSync(normal, "safe-before", "utf8");

		const t = makeTools(ws, ckpt, session.id, () => 1);
		await t.write("escape.txt", "pwned");
		await t.write(".git/HEAD", "ref: refs/heads/evil\n");
		await t.write("../secret.txt", "outside-write");
		await t.write("normal.txt", "safe-after");

		// Swap normal.txt with a symlink to outside before rewind
		rmSync(normal);
		symlinkSync(outside, normal);

		const res = await ckpt.rewind(session.id, 1, ws, { force: true });
		expect(res.applied).toBe(false);
		expect(res.partial).toBe(true);
		expect(res.restored).toEqual([]);
		expect(res.skipped.map((s) => `${s.path}:${s.reason}`).sort()).toEqual([
			".git/HEAD:sensitive_path",
			"escape.txt:symlink_escape",
		]);
		expect(res.failed.map((f) => `${f.path}:${f.reason}`)).toEqual(["normal.txt:symlink_escape"]);
		// Outside file was NOT reverted to "safe-before"
		expect(readFileSync(outside, "utf8")).toBe("outside-write");
		// Failed snapshot row for normal.txt is preserved in SQLite for retry
		const remaining = ckpt.listTurns(session.id);
		expect(remaining.some((turn) => turn.files.some((f) => f.relPath === "normal.txt"))).toBe(true);
	});

	test("prunes oldest turns when per-session checkpoint limit is exceeded", async () => {
		const { ws, session, ckpt } = makeFixture({ maxCheckpointsPerSession: 2 });
		let turn = 1;
		const t = makeTools(ws, ckpt, session.id, () => turn);
		await t.write("f1.txt", "1");
		turn = 2;
		await t.write("f2.txt", "2");
		turn = 3;
		await t.write("f3.txt", "3");

		const turns = ckpt.listTurns(session.id);
		expect(turns.map((x) => x.turnSeq)).toEqual([2, 3]);
	});

	test("byte cap prunes older turns before inserting so new turns keep capturing snapshots", async () => {
		const { ws, session, ckpt } = makeFixture({ maxBytesPerSession: 100 });
		writeFileSync(join(ws, "a.txt"), "a".repeat(70), "utf8");
		writeFileSync(join(ws, "b.txt"), "b".repeat(70), "utf8");

		let turn = 1;
		const t = makeTools(ws, ckpt, session.id, () => turn);
		await t.write("a.txt", "a-new");

		turn = 2;
		await t.write("b.txt", "b-new");

		// Turn 1 was pruned to make room for turn 2 (70 + 70 > 100), so turn 2 is captured normally.
		const turns = ckpt.listTurns(session.id);
		expect(turns.map((x) => x.turnSeq)).toEqual([2]);
		expect(turns[0]?.files[0]?.action).toBe("restore");

		const res = await ckpt.rewind(session.id, 2, ws);
		expect(res.applied).toBe(true);
		expect(res.restored).toEqual(["b.txt"]);
		expect(readFileSync(join(ws, "b.txt"), "utf8")).toBe("b".repeat(70));
	});

	test("enforces per-session quota even within a single turn and blocks nested/case-variant .git", async () => {
		const { ws, session, ckpt } = makeFixture({ maxCheckpointsPerSession: 2 });
		const t = makeTools(ws, ckpt, session.id, () => 1);
		await t.write("f1.txt", "1");
		await t.write("f2.txt", "2");
		await t.write("f3.txt", "3");

		mkdirSync(join(ws, "sub/.GIT"), { recursive: true });
		writeFileSync(join(ws, "sub/.GIT/config"), "git-cfg", "utf8");
		await t.write("sub/.GIT/config", "modified");

		const res = await ckpt.rewind(session.id, 1, ws, { dryRun: true });
		const byPath = Object.fromEntries(res.files.map((f) => [f.path, f]));
		expect(byPath["f1.txt"]?.action).toBe("delete");
		expect(byPath["f2.txt"]?.action).toBe("delete");
		expect(byPath["f3.txt"]?.action).toBe("skip");
		expect(byPath["f3.txt"]?.skippedReason).toBe("limit_exceeded");
		expect(byPath["sub/.GIT/config"]?.action).toBe("skip");
		expect(byPath["sub/.GIT/config"]?.skippedReason).toBe("sensitive_path");
	});

	test("deleting session cascades and removes all file checkpoints", async () => {
		const { ws, db, store, session, ckpt } = makeFixture();
		const t = makeTools(ws, ckpt, session.id, () => 1);
		await t.write("a.txt", "hello");

		const before = (db.query("SELECT COUNT(*) AS c FROM file_checkpoints WHERE session_id = ?").get(session.id) as { c: number }).c;
		expect(before).toBe(1);

		store.delete(session.id);

		const after = (db.query("SELECT COUNT(*) AS c FROM file_checkpoints WHERE session_id = ?").get(session.id) as { c: number }).c;
		expect(after).toBe(0);
	});

	test("an external change between two turns is a conflict, not silently overwritten", async () => {
		const { ws, db, session, ckpt } = makeFixture();
		const target = join(ws, "f.txt");
		writeFileSync(target, "A", "utf8");
		const t0 = makeTools(ws, ckpt, session.id, () => 0);
		const t2 = makeTools(ws, ckpt, session.id, () => 2);
		await t0.write("f.txt", "B");
		writeFileSync(target, "C: user's own work", "utf8");
		await t2.write("f.txt", "D");

		// Preview and a non-forced rewind both report the conflict and touch nothing.
		const preview = await ckpt.rewind(session.id, 0, ws, { dryRun: true, mode: "files_only" });
		expect(preview.conflicts).toEqual(["f.txt"]);
		expect(preview.files[0]?.conflict).toBe(true);
		expect(preview.files[0]?.conflictReason).toBe("modified");

		const blocked = await ckpt.rewind(session.id, 0, ws, { mode: "files_only" });
		expect(blocked.applied).toBe(false);
		expect(blocked.conflicts).toEqual(["f.txt"]);
		expect(readFileSync(target, "utf8")).toBe("D");
		// The only copy of the user's text is still on disk and the rows are kept for a retry.
		expect(db.query("SELECT COUNT(*) AS n FROM file_checkpoints").get()).toEqual({ n: 2 });

		// force: true goes on, as it does today for the last-row conflict.
		const forced = await ckpt.rewind(session.id, 0, ws, { mode: "files_only", force: true });
		expect(forced.applied).toBe(true);
		expect(forced.restored).toEqual(["f.txt"]);
		expect(readFileSync(target, "utf8")).toBe("A");

		// The file the user deleted between the turns is reported as `deleted`, not as `modified`.
		const gone = makeFixture();
		const goneTarget = join(gone.ws, "gone.txt");
		writeFileSync(goneTarget, "A", "utf8");
		await makeTools(gone.ws, gone.ckpt, gone.session.id, () => 0).write("gone.txt", "B");
		rmSync(goneTarget);
		await makeTools(gone.ws, gone.ckpt, gone.session.id, () => 2).write("gone.txt", "D");
		const goneRes = await gone.ckpt.rewind(gone.session.id, 0, gone.ws, { mode: "files_only" });
		expect(goneRes.conflicts).toEqual(["gone.txt"]);
		expect(goneRes.files[0]?.conflictReason).toBe("deleted");
	});

	test("skipped captures keep the hash a later row is checked against", async () => {
		const { ws, db, session, ckpt } = makeFixture({ maxFileBytes: 8 });
		const tooLarge = join(ws, "big.txt");
		const bin = join(ws, "data.bin");
		const bigBytes = Buffer.from("x".repeat(32));
		const binBytes = Buffer.concat([Buffer.from("P"), Buffer.from([0])]);
		writeFileSync(tooLarge, bigBytes);
		writeFileSync(bin, binBytes);

		// Both first rows are capture-skipped but their bytes are readable, so `before_hash` is still stored.
		await makeTools(ws, ckpt, session.id, () => 0).write("big.txt", "agent v1");
		await makeTools(ws, ckpt, session.id, () => 0).write("data.bin", "agent v1");
		const rows = db.query("SELECT rel_path, skipped_reason, before_hash FROM file_checkpoints ORDER BY rel_path").all() as {
			rel_path: string;
			skipped_reason: string;
			before_hash: string;
		}[];
		const hashOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
		expect(rows.map((r) => [r.rel_path, r.skipped_reason])).toEqual([["big.txt", "too_large"], ["data.bin", "binary"]]);
		expect(rows[0]!.before_hash).toBe(hashOf(bigBytes));
		expect(rows[1]!.before_hash).toBe(hashOf(binBytes));

		// A normal second turn on the same bytes is therefore not mistaken for an external change.
		await makeTools(ws, ckpt, session.id, () => 2).write("big.txt", "agent v2");
		const res = await ckpt.rewind(session.id, 0, ws, { mode: "files_only", dryRun: true });
		expect(res.conflicts).toEqual([]);

		// A sensitive path never stores a hash (its content is not ours to keep).
		await makeTools(ws, ckpt, session.id, () => 4).write(".env", "A=1");
		const envRow = db.query("SELECT before_hash, after_hash, skipped_reason FROM file_checkpoints WHERE rel_path = '.env'").get();
		expect(envRow).toEqual({ before_hash: null, after_hash: null, skipped_reason: "sensitive_path" });
	});

	test("an unknown before state after a gap is a conflict, and a missing after_hash is not", async () => {
		const { ws, db, session, ckpt } = makeFixture();
		const target = join(ws, "f.txt");
		writeFileSync(target, "A", "utf8");
		const t0 = makeTools(ws, ckpt, session.id, () => 0);
		const t2 = makeTools(ws, ckpt, session.id, () => 2);
		await t0.write("f.txt", "B");
		// Turn 2's capture is skipped (sensitive path), so its `before` state is unknown.
		await t2.write(".env", "SECRET=1");
		await t2.write("f.txt", "D");
		// Forget what turn 2 saw of f.txt: its `before` state is now unknown, so it counts as a conflict.
		db.query("UPDATE file_checkpoints SET before_hash = NULL WHERE turn_seq = 2 AND rel_path = 'f.txt'").run();

		const res = await ckpt.rewind(session.id, 0, ws, { mode: "files_only" });
		expect(res.conflicts).toEqual(["f.txt"]);
		expect(readFileSync(target, "utf8")).toBe("D");

		// A missing after_hash on the previous row (an aborted agent write) is not itself a conflict: the chain
		// check has nothing to compare that step with, and the last row still matches the disk.
		db.query("UPDATE file_checkpoints SET before_hash = ? WHERE turn_seq = 2 AND rel_path = 'f.txt'")
			.run(createHash("sha256").update("D").digest("hex"));
		db.query("UPDATE file_checkpoints SET after_hash = NULL WHERE turn_seq = 0 AND rel_path = 'f.txt'").run();
		const noAfter = await ckpt.rewind(session.id, 0, ws, { mode: "files_only" });
		expect(noAfter.conflicts).toEqual([]);
		expect(readFileSync(target, "utf8")).toBe("A");
	});

	test("a write or edit whose run was stopped, or whose file somebody saved, during the checkpoint writes nothing", async () => {
		const { ws, db, session, ckpt } = makeFixture({ maxFileBytes: 4 });
		const target = join(ws, "large.txt");
		let during = () => {};
		const tools = Object.fromEntries(buildTools(["write", "edit"], ws, [], {
			sessionId: session.id,
			getCwd: () => ws,
			fileCheckpoint: {
				beforeWrite: async (file) => { const snap = await ckpt.beforeWrite(session.id, 0, ws, file); during(); return snap; },
				afterWrite: (token, content) => ckpt.afterWrite(token as any, content),
			},
		}).map((t) => [t.name, t]));
		const calls = { write: { path: "large.txt", content: "agent" }, edit: { path: "large.txt", oldText: "original", newText: "agent" } };
		for (const [name, args] of Object.entries(calls)) {
			writeFileSync(target, "original text", "utf8");
			const stop = new AbortController();
			during = () => { stop.abort(); writeFileSync(target, "saved after the stop", "utf8"); };
			await expect(tools[name]!.execute("tc", args as never, stop.signal)).rejects.toThrow("aborted");
			expect(readFileSync(target, "utf8")).toBe("saved after the stop");

			writeFileSync(target, "original text", "utf8");
			during = () => writeFileSync(target, "saved by the user meanwhile", "utf8");
			await expect(tools[name]!.execute("tc", args as never)).rejects.toThrow("modified on disk");
			expect(readFileSync(target, "utf8")).toBe("saved by the user meanwhile");
		}
		// The same for a file that did not exist: a stopped write leaves nothing, not even its folder.
		const stop = new AbortController();
		during = () => stop.abort();
		await expect(tools.write!.execute("tc", { path: "new/file.txt", content: "agent" } as never, stop.signal)).rejects.toThrow("aborted");
		expect(existsSync(join(ws, "new"))).toBe(false);
		expect(db.query("SELECT COUNT(*) AS n FROM file_checkpoints").get()).toEqual({ n: 0 });

		during = () => {};
		await tools.write!.execute("tc", { path: "new/file.txt", content: "agent" } as never, new AbortController().signal);
		expect(readFileSync(join(ws, "new", "file.txt"), "utf8")).toBe("agent");
	});

	test("a write that waited for another call does not replace what somebody saved meanwhile", async () => {
		const { ws, session, ckpt } = makeFixture();
		const target = join(ws, "shared.txt");
		const chat = (hold?: Promise<void>) => Object.fromEntries(buildTools(["write", "edit"], ws, [], {
			sessionId: session.id,
			getCwd: () => ws,
			fileCheckpoint: {
				beforeWrite: async (file) => { await hold; return ckpt.beforeWrite(session.id, 0, ws, file); },
				afterWrite: (token, content) => ckpt.afterWrite(token as any, content),
			},
		}).map((t) => [t.name, t]));
		const write = (tools: ReturnType<typeof chat>, content: string, signal?: AbortSignal) =>
			tools.write!.execute("tc", { path: "shared.txt", content } as never, signal).then(() => "written", (e: Error) => e.message);
		const gate = () => { let open!: () => void; const wait = new Promise<void>((r) => { open = r; }); return { wait, open }; };
		const settle = () => new Promise((r) => setTimeout(r, 30));

		// The first call is stopped while it holds the lock, the user saves, then the waiting one gets its turn.
		writeFileSync(target, "original", "utf8");
		let held = gate();
		const stop = new AbortController();
		const first = write(chat(held.wait), "first", stop.signal);
		const waiting = write(chat(), "waiting");
		await settle();
		stop.abort();
		writeFileSync(target, "saved by the user meanwhile", "utf8");
		const later = write(chat(), "called after the save");
		await settle();
		const [a, b] = [first, waiting];
		held.open();
		expect(await a).toContain("aborted");
		expect(await b).toContain("modified on disk");
		// Called with the user's version in place, so it may replace it.
		expect(await later).toBe("written");
		expect(readFileSync(target, "utf8")).toBe("called after the save");

		// An edit that waited: its text matches only what the user saved. Neither it nor the write behind it may touch that,
		// whether the call before them was stopped or refused.
		for (const abort of [true, false]) {
			writeFileSync(target, "original", "utf8");
			held = gate();
			const cancel = new AbortController();
			const before = write(chat(held.wait), "before", cancel.signal);
			const edit = chat().edit!.execute("tc", { path: "shared.txt", oldText: "new note", newText: "" } as never).then(() => "edited", (e: Error) => e.message);
			const behind = write(chat(), "behind");
			await settle();
			if (abort) cancel.abort();
			writeFileSync(target, "original with a new note", "utf8");
			held.open();
			expect(await before).toContain(abort ? "aborted" : "modified on disk");
			expect(await edit).toContain("modified on disk");
			expect(await behind).toContain("modified on disk");
			expect(readFileSync(target, "utf8")).toBe("original with a new note");
		}

		// Calls that only follow each other all go through, in order, for a new file too.
		for (const start of ["original", null]) {
			if (start === null) rmSync(target); else writeFileSync(target, start, "utf8");
			held = gate();
			const one = write(chat(held.wait), "one");
			const two = chat().edit!.execute("tc", { path: "shared.txt", oldText: "one", newText: "two" } as never);
			const three = write(chat(), "three");
			await settle();
			held.open();
			expect(await one).toBe("written");
			await two;
			expect(await three).toBe("written");
			expect(readFileSync(target, "utf8")).toBe("three");
		}

		// A waiting call whose own run was stopped writes nothing.
		held = gate();
		const holder = write(chat(held.wait), "holder");
		const own = new AbortController();
		const stopped = write(chat(), "stopped", own.signal);
		own.abort();
		held.open();
		expect([await holder, await stopped]).toEqual(["written", expect.stringContaining("aborted")]);
		expect(readFileSync(target, "utf8")).toBe("holder");

		// An edit of a file that is not there still says so.
		await expect(chat().edit!.execute("tc", { path: "missing.txt", oldText: "a", newText: "b" } as never)).rejects.toThrow("ENOENT");
	});

	test("a second write in the same turn over a user's edit is a conflict", async () => {
		const { ws, db, session, ckpt } = makeFixture();
		const target = join(ws, "same-turn.txt");
		writeFileSync(target, "A", "utf8");
		// beforeWrite() reuses the turn's first row, so turn 0's second write currently hides the user's text.
		const first = await ckpt.beforeWrite(session.id, 0, ws, target);
		writeFileSync(target, "B", "utf8");
		ckpt.afterWrite(first!, "B");
		writeFileSync(target, "C: user", "utf8");
		const second = await ckpt.beforeWrite(session.id, 0, ws, target);
		writeFileSync(target, "D", "utf8");
		ckpt.afterWrite(second!, "D");

		const res = await ckpt.rewind(session.id, 0, ws, { mode: "files_only" });
		expect(res.conflicts).toEqual(["same-turn.txt"]);
		expect(readFileSync(target, "utf8")).toBe("D");
		expect(db.query("SELECT COUNT(*) AS n FROM file_checkpoints").get()).toEqual({ n: 1 });
	});

	test("a second write in the same turn reports a user's edit it could not read, or made after the session moved", async () => {
		for (const how of ["unreadable", "moved"] as const) {
			const { root, ws, session, ckpt } = makeFixture();
			const target = join(ws, "f.txt");
			const other = join(root, "other");
			mkdirSync(other);
			writeFileSync(target, "A", "utf8");
			const first = await ckpt.beforeWrite(session.id, 0, ws, target);
			writeFileSync(target, "B", "utf8");
			ckpt.afterWrite(first!, "B");
			writeFileSync(target, "C: user", "utf8");
			if (how === "unreadable") chmodSync(target, 0o200);
			const second = await ckpt.beforeWrite(session.id, 0, how === "moved" ? other : ws, target);
			chmodSync(target, 0o644);
			writeFileSync(target, "D", "utf8");
			ckpt.afterWrite(second!, "D");

			const res = await ckpt.rewind(session.id, 0, ws, { mode: "files_only" });
			expect([how, res.applied, res.conflicts]).toEqual([how, false, ["f.txt"]]);
			expect(readFileSync(target, "utf8")).toBe("D");
		}
	});

	test("a user's edit is still reported after the session moved to a folder that makes the path a sensitive one", async () => {
		const { root, session, ckpt } = makeFixture();
		const inner = join(root, ".ssh", "work");
		mkdirSync(inner, { recursive: true });
		const target = join(inner, "f.txt");
		writeFileSync(target, "A", "utf8");
		for (const [folder, text] of [[inner, "B"], [root, "C"]] as const) {
			const capture = await ckpt.beforeWrite(session.id, 0, folder, target);
			writeFileSync(target, text, "utf8");
			ckpt.afterWrite(capture!, text);
		}
		writeFileSync(target, "D: user", "utf8");
		const res = await ckpt.rewind(session.id, 0, inner, { mode: "files_only" });
		expect([res.applied, res.conflicts]).toEqual([false, ["f.txt"]]);
		expect(readFileSync(target, "utf8")).toBe("D: user");
	});

	test("a row of an older version that does not say what it found is a conflict, which force passes", async () => {
		const { ws, db, session, ckpt } = makeFixture({ maxFileBytes: 8 });
		const target = join(ws, "f.txt");
		writeFileSync(target, "A", "utf8");
		await makeTools(ws, ckpt, session.id, () => 0).write("f.txt", "grown by the agent");
		await makeTools(ws, ckpt, session.id, () => 2).write("f.txt", "D");
		expect((await ckpt.rewind(session.id, 0, ws, { mode: "files_only", dryRun: true })).conflicts).toEqual([]);
		// Captures that were skipped had no hash before.
		expect(db.query("UPDATE file_checkpoints SET before_hash = NULL WHERE skipped_reason = 'too_large'").run().changes).toBe(1);
		expect((await ckpt.rewind(session.id, 0, ws, { mode: "files_only" })).conflicts).toEqual(["f.txt"]);
		expect((await ckpt.rewind(session.id, 0, ws, { mode: "files_only", force: true })).restored).toEqual(["f.txt"]);
		expect(readFileSync(target, "utf8")).toBe("A");
	});

	test("no conflict when the disk already equals the rewind target", async () => {
		const { ws, session, ckpt } = makeFixture();
		const target = join(ws, "clean.txt");
		writeFileSync(target, "A", "utf8");
		const t0 = makeTools(ws, ckpt, session.id, () => 0);
		const t2 = makeTools(ws, ckpt, session.id, () => 2);
		await t0.write("clean.txt", "B");
		await t2.write("clean.txt", "D");
		// Already back at the target: nothing to restore, so nothing to complain about.
		writeFileSync(target, "A", "utf8");

		const res = await ckpt.rewind(session.id, 0, ws, { mode: "files_only" });
		expect(res.conflicts).toEqual([]);
		expect(res.applied).toBe(true);
		expect(readFileSync(target, "utf8")).toBe("A");
	});

	test("a path whose capture was skipped keeps its later snapshots in files_only mode", async () => {
		const { ws, db, session, ckpt } = makeFixture({ maxFileBytes: 64 });
		const big = join(ws, "big.txt");
		const small = join(ws, "small.txt");
		writeFileSync(big, "x".repeat(128), "utf8");
		writeFileSync(small, "S0", "utf8");

		// Turn 0: big.txt is too large to snapshot; small.txt is a normal restore.
		const t0 = makeTools(ws, ckpt, session.id, () => 0);
		await t0.write("big.txt", "agent v1");
		await t0.write("small.txt", "S1");
		// Turn 2: big.txt now fits, so this row holds the only usable snapshot of it.
		const t2 = makeTools(ws, ckpt, session.id, () => 2);
		await t2.write("big.txt", "agent v2");

		const res = await ckpt.rewind(session.id, 0, ws, { mode: "files_only" });
		expect(res.applied).toBe(true);
		expect(res.partial).toBe(false);
		expect(res.restored).toEqual(["small.txt"]);
		expect(res.skipped).toEqual([{ path: "big.txt", reason: "too_large" }]);
		// Nothing of big.txt could be restored, so its later snapshot must survive.
		expect(readFileSync(big, "utf8")).toBe("agent v2");
		const rows = db.query("SELECT turn_seq, rel_path FROM file_checkpoints WHERE session_id = ? ORDER BY turn_seq, rel_path").all(session.id);
		expect(rows).toEqual([{ turn_seq: 0, rel_path: "big.txt" }, { turn_seq: 2, rel_path: "big.txt" }]);
	});
});

describe("FileCheckpoints HTTP routes", () => {
	async function startTestApp() {
		const root = mkTmp("pipaya-ckpt-app-");
		const dataDir = join(root, "data");
		const ws = join(root, "ws");
		mkdirSync(dataDir, { recursive: true });
		mkdirSync(ws, { recursive: true });

		let releaseStream: (() => void) | null = null;
		let streamStarted: (() => void) | null = null;
		const upstream = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: async (req) => {
				if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response("not found", { status: 404 });
				await req.json();
				const enc = new TextEncoder();
				const stream = new ReadableStream({
					start(controller) {
						controller.enqueue(
							enc.encode(
								`data: ${JSON.stringify({
									id: "chatcmpl-test",
									object: "chat.completion.chunk",
									created: 1,
									model: "mock-1",
									choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
								})}\n\n`,
							),
						);
						streamStarted?.();
						streamStarted = null;
						const finish = () => {
							try {
								controller.enqueue(
									enc.encode(
										`data: ${JSON.stringify({
											id: "chatcmpl-test",
											object: "chat.completion.chunk",
											created: 1,
											model: "mock-1",
											choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }],
										})}\n\n`,
									),
								);
								controller.enqueue(enc.encode("data: [DONE]\n\n"));
								controller.close();
							} catch { /* already closed */ }
						};
						releaseStream = finish;
						req.signal.addEventListener("abort", () => {
							try { controller.close(); } catch { /* already closed */ }
						}, { once: true });
					},
				});
				return new Response(stream, { headers: { "content-type": "text/event-stream" } });
			},
		});
		cleanups.push(() => upstream.stop(true));

		const cfg: Config = {
			host: "127.0.0.1",
			port: 0,
			token: "test-token",
			dataDir,
			dbPath: join(dataDir, "pipaya.db"),
			workspaceRoot: ws,
			logLevel: "silent",
		};
		const app = await buildApp(cfg);
		cleanups.push(() => app.close());
		const auth = { authorization: `Bearer ${cfg.token}` };

		await app.server.inject({
			method: "PUT",
			url: "/configuration/providers/mock",
			headers: { ...auth, "content-type": "application/json" },
			payload: JSON.stringify({
				name: "Mock",
				baseUrl: `http://127.0.0.1:${upstream.port}/v1`,
				api: "openai-completions",
				authRequired: false,
				models: [{ id: "mock-1", name: "Mock 1", contextWindow: 8192, maxTokens: 1024, reasoning: false, vision: false }],
			}),
		});
		await app.server.inject({
			method: "PUT",
			url: "/configuration/defaults",
			headers: { ...auth, "content-type": "application/json" },
			payload: JSON.stringify({ provider: "mock", model: "mock-1" }),
		});

		return {
			app,
			cfg,
			ws,
			auth,
			waitForStream: () => new Promise<void>((r) => { streamStarted = r; }),
			release: () => { releaseStream?.(); releaseStream = null; },
		};
	}

	test("GET /checkpoints and POST /rewind support dryRun, files_and_chat truncation, and 404/400", async () => {
		const { app, ws, auth, waitForStream, release } = await startTestApp();

		const created = await app.server.inject({
			method: "POST",
			url: "/sessions",
			headers: auth,
			payload: { title: "rewind-test", cwd: ws },
		});
		expect(created.statusCode).toBe(201);
		const sessionId = created.json().id as string;

		// Run turn 0 and turn 2 through the real session pipeline
		const s0 = waitForStream();
		await app.server.inject({ method: "POST", url: `/sessions/${sessionId}/messages`, headers: auth, payload: { text: "turn 0" } });
		await s0;
		release();
		await app.sessions.idle();

		const s2 = waitForStream();
		await app.server.inject({ method: "POST", url: `/sessions/${sessionId}/messages`, headers: auth, payload: { text: "turn 2" } });
		await s2;
		release();
		await app.sessions.idle();

		// Record a checkpoint at turn 2
		const file = join(ws, "app.ts");
		writeFileSync(file, "const v = 1;\n", "utf8");
		const snap = await app.sessions.checkpoints.beforeWrite(sessionId, 2, ws, file);
		writeFileSync(file, "const v = 2;\n", "utf8");
		app.sessions.checkpoints.afterWrite(snap!, "const v = 2;\n");

		// GET /checkpoints
		const listRes = await app.server.inject({
			method: "GET",
			url: `/sessions/${sessionId}/checkpoints`,
			headers: auth,
		});
		expect(listRes.statusCode).toBe(200);
		expect(listRes.json().turns).toHaveLength(1);
		expect(listRes.json().turns[0].turnSeq).toBe(2);

		// POST /rewind with files_and_chat
		const rewindRes = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 2, mode: "files_and_chat" },
		});
		expect(rewindRes.statusCode).toBe(200);
		const body = rewindRes.json();
		expect(body.applied).toBe(true);
		expect(body.restored).toEqual(["app.ts"]);
		expect(body.truncatedFromSeq).toBe(2);
		expect(readFileSync(file, "utf8")).toBe("const v = 1;\n");

		// Messages >= 2 were truncated
		const msgsRes = await app.server.inject({
			method: "GET",
			url: `/sessions/${sessionId}/messages`,
			headers: auth,
		});
		expect(msgsRes.json().messages.map((m: { seq: number }) => m.seq)).toEqual([0, 1]);

		// 404 for unknown session
		const missing = await app.server.inject({
			method: "GET",
			url: "/sessions/does-not-exist/checkpoints",
			headers: auth,
		});
		expect(missing.statusCode).toBe(404);

		// 400 for negative turnSeq
		const bad = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: -1 },
		});
		expect(bad.statusCode).toBe(400);
	});

	test("POST /rewind returns 409 when session is busy (running)", async () => {
		const { app, ws, auth, waitForStream, release } = await startTestApp();
		const created = await app.server.inject({
			method: "POST",
			url: "/sessions",
			headers: auth,
			payload: { title: "busy-test", cwd: ws },
		});
		expect(created.statusCode).toBe(201);
		const sessionId = created.json().id as string;

		const started = waitForStream();
		const sendRes = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/messages`,
			headers: auth,
			payload: { text: "hello" },
		});
		expect(sendRes.statusCode).toBe(202);
		await started;

		const res = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 0 },
		});
		expect(res.statusCode).toBe(409);

		release();
		await app.sessions.idle();
	});

	test("sensitive files (.env, keys, credentials, secrets) are never read or stored in SQLite", async () => {
		const { ws, db, session, ckpt } = makeFixture();
		const sensitiveFiles = [
			".env",
			".env.production",
			"certs/server.pem",
			"certs/private.key",
			".ssh/id_rsa",
			"id_ed25519",
			"credentials.json",
			".npmrc",
			".netrc",
			"token",
			"secrets.yaml",
		];
		for (const rel of sensitiveFiles) {
			expect(isSensitiveRelPath(rel)).toBe(true);
			const full = join(ws, rel);
			mkdirSync(join(full, ".."), { recursive: true });
			writeFileSync(full, `SUPER_SECRET_VALUE_${rel}`, "utf8");
		}
		expect(isSensitiveRelPath("src/token-counter.ts")).toBe(false);
		expect(isSensitiveRelPath("src/auth.ts")).toBe(false);

		const t = makeTools(ws, ckpt, session.id, () => 1);
		for (const rel of sensitiveFiles) {
			await t.write(rel, `NEW_SECRET_${rel}`);
		}

		const rows = db.query("SELECT rel_path, before_content, before_hash, after_hash, skipped_reason FROM file_checkpoints WHERE session_id = ?").all(session.id) as {
			rel_path: string;
			before_content: Uint8Array | null;
			before_hash: string | null;
			after_hash: string | null;
			skipped_reason: string | null;
		}[];
		expect(rows.length).toBe(sensitiveFiles.length);
		for (const row of rows) {
			expect(row.skipped_reason).toBe("sensitive_path");
			expect(row.before_content).toBeNull();
			expect(row.before_hash).toBeNull();
			expect(row.after_hash).toBeNull();
		}
	});

	test("hardlink inode and content are preserved in-place on restore", async () => {
		const { ws, session, ckpt } = makeFixture();
		const orig = join(ws, "orig.txt");
		const hard = join(ws, "hard.txt");
		writeFileSync(orig, "original-content", "utf8");
		linkSync(orig, hard);
		const origIno = lstatSync(orig).ino;
		expect(lstatSync(hard).ino).toBe(origIno);

		const t = makeTools(ws, ckpt, session.id, () => 1);
		await t.write("orig.txt", "modified-content");
		expect(readFileSync(hard, "utf8")).toBe("modified-content");

		const res = await ckpt.rewind(session.id, 1, ws);
		expect(res.applied).toBe(true);
		expect(res.partial).toBe(false);
		expect(readFileSync(orig, "utf8")).toBe("original-content");
		expect(readFileSync(hard, "utf8")).toBe("original-content");
		expect(lstatSync(orig).ino).toBe(origIno);
		expect(lstatSync(orig).nlink).toBe(2);
	});

	test("TOCTOU external edit between plan and apply lock is caught inside withPathLock", async () => {
		const { ws, session, ckpt } = makeFixture();
		const file = join(ws, "race.txt");
		writeFileSync(file, "v1", "utf8");
		const t = makeTools(ws, ckpt, session.id, () => 1);
		await t.write("race.txt", "v2");

		// Acquire the path lock before calling rewind so rewind pauses right at withPathLock after planning.
		let releaseLock!: () => void;
		const lockHeld = new Promise<void>((r) => { releaseLock = r; });
		let lockAcquired!: () => void;
		const acquired = new Promise<void>((r) => { lockAcquired = r; });
		const canonical = lstatSync(file) && join(ws, "race.txt");
		// Use realpath of ws to match canonical key used by withPathLock
		const lockPromise = withPathLock(canonical, async () => {
			lockAcquired();
			await lockHeld;
		});
		await acquired;

		const rewindPromise = ckpt.rewind(session.id, 1, ws, { force: false });
		// Give plan phase time to hash "v2" and queue behind withPathLock
		await new Promise((r) => setTimeout(r, 30));
		// Mutate file externally before releasing the lock
		writeFileSync(file, "external-v3", "utf8");
		releaseLock();
		await lockPromise;

		const res = await rewindPromise;
		expect(res.applied).toBe(false);
		expect(res.conflicts).toContain("race.txt");
		// External edit must NOT be overwritten
		expect(readFileSync(file, "utf8")).toBe("external-v3");
	});

	test("partial failure preserves failed/other-worktree rows, skips chat truncation, and gives unique ids for same relPath across worktrees", async () => {
		const { app, ws, auth } = await startTestApp();
		const ws2 = mkTmp("pipaya-wt2-");

		const created = await app.server.inject({
			method: "POST",
			url: "/sessions",
			headers: auth,
			payload: { title: "partial-test", cwd: ws },
		});
		const sessionId = created.json().id as string;

		// Seed user turn 0 and assistant turn 1
		const store = (app.sessions as unknown as { store: SessionStore }).store;
		store.appendMessage(sessionId, 0, { role: "user", content: "turn 0", timestamp: Date.now() });
		store.appendMessage(sessionId, 1, { role: "assistant", content: [{ type: "text", text: "done" }], timestamp: Date.now() } as never);

		// Write same.txt in worktree 1 (ws)
		writeFileSync(join(ws, "same.txt"), "wt1-before", "utf8");
		const t1 = makeTools(ws, app.sessions.checkpoints, sessionId, () => 0);
		await t1.write("same.txt", "wt1-after");

		// Also write same.txt in worktree 2 (ws2) under the same turn
		writeFileSync(join(ws2, "same.txt"), "wt2-before", "utf8");
		const t2 = makeTools(ws2, app.sessions.checkpoints, sessionId, () => 0);
		await t2.write("same.txt", "wt2-after");

		// Preview from ws: both items have relPath "same.txt" but distinct ids
		const previewRes = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 0, dryRun: true },
		});
		expect(previewRes.statusCode).toBe(200);
		const preview = previewRes.json();
		expect(preview.files.length).toBe(2);
		expect(preview.files[0].path).toBe("same.txt");
		expect(preview.files[1].path).toBe("same.txt");
		expect(preview.files[0].id).not.toBe(preview.files[1].id);

		// Execute files_and_chat rewind from ws: ws/same.txt succeeds, ws2/same.txt is outside_workspace
		const execRes = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 0, mode: "files_and_chat" },
		});
		expect(execRes.statusCode).toBe(200);
		const body = execRes.json();
		expect(body.partial).toBe(true);
		expect(body.applied).toBe(true);
		expect(body.restored).toEqual(["same.txt"]);
		expect(body.failed).toEqual([{ path: "same.txt", reason: "outside_workspace" }]);
		expect(body.truncatedFromSeq).toBeNull();
		expect(typeof body.rewindId).toBe("string");

		// ws/same.txt was restored, ws2/same.txt was untouched
		expect(readFileSync(join(ws, "same.txt"), "utf8")).toBe("wt1-before");
		expect(readFileSync(join(ws2, "same.txt"), "utf8")).toBe("wt2-after");

		// Chat messages were NOT truncated because of partial failure!
		const msgs = store.messages(sessionId);
		expect(msgs.map((m) => m.seq)).toEqual([0, 1]);

		// Only the succeeded ws row was deleted; ws2's checkpoint row is preserved!
		const remaining = app.sessions.checkpoints.listTurns(sessionId);
		expect(remaining.length).toBe(1);
		expect(remaining[0]!.files.length).toBe(1);
	});

	test("files_only rewind keeps the rows of skipped paths, files_and_chat still clears the turn", async () => {
		const { app, ws, auth } = await startTestApp();
		const created = await app.server.inject({
			method: "POST",
			url: "/sessions",
			headers: auth,
			payload: { title: "skip-rows", cwd: ws },
		});
		const sessionId = created.json().id as string;
		const store = (app.sessions as unknown as { store: SessionStore }).store;
		store.appendMessage(sessionId, 0, { role: "user", content: "turn 0", timestamp: 1000 });
		store.appendMessage(sessionId, 1, { role: "assistant", content: [{ type: "text", text: "reply 0" }], stopReason: "stop", timestamp: 1001 } as never);
		store.appendMessage(sessionId, 2, { role: "user", content: "turn 2", timestamp: 2000 });
		store.appendMessage(sessionId, 3, { role: "assistant", content: [{ type: "text", text: "reply 2" }], stopReason: "stop", timestamp: 2001 } as never);

		const bin = join(ws, "data.bin");
		writeFileSync(bin, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
		const ok = join(ws, "ok.txt");
		writeFileSync(ok, "before", "utf8");
		const t0 = makeTools(ws, app.sessions.checkpoints, sessionId, () => 0);
		await t0.write("data.bin", "now text");
		await t0.write("ok.txt", "after");
		const t2 = makeTools(ws, app.sessions.checkpoints, sessionId, () => 2);
		await t2.write("data.bin", "agent v2");

		const res = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 0, mode: "files_only" },
		});
		expect(res.statusCode).toBe(200);
		const body = res.json();
		expect(body.applied).toBe(true);
		expect(body.partial).toBe(false);
		expect(body.restored).toEqual(["ok.txt"]);
		expect(body.skipped).toEqual([{ path: "data.bin", reason: "binary" }]);
		expect(readFileSync(ok, "utf8")).toBe("before");
		// Nothing of data.bin was restored, so its rows (the later snapshot included) must survive for a retry.
		expect(app.sessions.checkpoints.listTurns(sessionId).map((t) => t.files.map((f) => f.relPath))).toEqual([["data.bin"], ["data.bin"]]);
		expect(readFileSync(bin, "utf8")).toBe("agent v2");

		// files_and_chat reuses the truncated turns' seq numbers, so all rows from the turn must go even when skipped.
		const chat = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 0, mode: "files_and_chat" },
		});
		expect(chat.statusCode).toBe(200);
		expect(chat.json().truncatedFromSeq).toBe(0);
		expect(app.sessions.checkpoints.listTurns(sessionId)).toEqual([]);
	});

	test("write_error during restore preserves failed checkpoint row and blocks chat truncation", async () => {
		const { ws, session, ckpt } = makeFixture();
		const subDir = join(ws, "locked");
		mkdirSync(subDir, { recursive: true });
		const target = join(subDir, "fail.txt");
		writeFileSync(target, "before", "utf8");
		writeFileSync(join(ws, "ok.txt"), "ok-before", "utf8");

		const t = makeTools(ws, ckpt, session.id, () => 1);
		await t.write("locked/fail.txt", "after");
		await t.write("ok.txt", "ok-after");

		// Make locked directory read-only so temp file creation fails with EACCES
		chmodSync(subDir, 0o555);
		cleanups.push(() => { try { chmodSync(subDir, 0o755); } catch {} });

		const res = await ckpt.rewind(session.id, 1, ws, { mode: "files_and_chat" });
		chmodSync(subDir, 0o755);

		if (process.getuid?.() !== 0) {
			expect(res.partial).toBe(true);
			expect(res.restored).toEqual(["ok.txt"]);
			expect(res.failed).toEqual([{ path: "locked/fail.txt", reason: "write_error" }]);
			expect(readFileSync(join(ws, "ok.txt"), "utf8")).toBe("ok-before");
			const remaining = ckpt.listTurns(session.id);
			expect(remaining.length).toBe(1);
			expect(remaining[0]!.files.map((f) => f.relPath)).toEqual(["locked/fail.txt"]);
		}
	});

	test("global byte cap prunes oldest turns across sessions (LRU) and redundant index is dropped", async () => {
		const { ws, db, store, session, ckpt } = makeFixture({ maxGlobalBytes: 120 });
		// Verify migration dropped redundant idx_file_checkpoints_session_turn and added created_at index
		const idxNames = (db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'file_checkpoints'").all() as { name: string }[]).map((r) => r.name);
		expect(idxNames).not.toContain("idx_file_checkpoints_session_turn");
		expect(idxNames).toContain("idx_file_checkpoints_created_at");

		const now = Date.now();
		const s2 = {
			id: "sess-2",
			title: "s2",
			name: "A2",
			purpose: "",
			cwd: ws,
			provider: "fake",
			model: "fake",
			thinkingLevel: "off" as const,
			serviceTier: null,
			systemPrompt: "",
			tools: ["read", "write", "edit"],
			parentId: null,
			closed: false,
			activeDir: null,
			createdAt: now,
			updatedAt: now,
		};
		store.create(s2);

		writeFileSync(join(ws, "a.txt"), "a".repeat(80), "utf8");
		writeFileSync(join(ws, "b.txt"), "b".repeat(80), "utf8");

		const t1 = makeTools(ws, ckpt, session.id, () => 1);
		await t1.write("a.txt", "a-new");
		expect(ckpt.listTurns(session.id).length).toBe(1);

		await new Promise((r) => setTimeout(r, 5));
		const t2 = makeTools(ws, ckpt, s2.id, () => 1);
		await t2.write("b.txt", "b-new");

		// Session 1's older turn was pruned globally to make room for Session 2's 80-byte snapshot
		expect(ckpt.listTurns(session.id).length).toBe(0);
		expect(ckpt.listTurns(s2.id).length).toBe(1);
	});

	test("POST /rewind rejects closed session (409), active bgBash (409), and non-user turnSeq (400)", async () => {
		const { app, ws, auth } = await startTestApp();
		const created = await app.server.inject({
			method: "POST",
			url: "/sessions",
			headers: auth,
			payload: { title: "guards-test", cwd: ws },
		});
		const sessionId = created.json().id as string;
		const store = (app.sessions as unknown as { store: SessionStore }).store;
		store.appendMessage(sessionId, 0, { role: "user", content: "hi", timestamp: Date.now() });
		store.appendMessage(sessionId, 1, { role: "assistant", content: [{ type: "text", text: "yo" }], timestamp: Date.now() } as never);

		// Non-user turnSeq (assistant seq 1) -> 400
		const nonUser = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 1 },
		});
		expect(nonUser.statusCode).toBe(400);

		// Non-existent turnSeq (99) -> 400
		const missingSeq = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 99 },
		});
		expect(missingSeq.statusCode).toBe(400);

		// Active bgBash job -> 409
		const bgJob = (app.sessions as unknown as { bgBash: { start: (sid: string, input: { command: string; cwd: string; env: Record<string, string> }) => { jobId: string }; stopSession: (sid: string) => void } }).bgBash;
		bgJob.start(sessionId, { command: "sleep 30", cwd: ws, env: {} });
		cleanups.push(() => bgJob.stopSession(sessionId));

		const withBg = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 0 },
		});
		expect(withBg.statusCode).toBe(409);
		bgJob.stopSession(sessionId);

		// Closed session -> 409
		await app.server.inject({
			method: "PATCH",
			url: `/sessions/${sessionId}`,
			headers: auth,
			payload: { closed: true },
		});
		const closedRes = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 0 },
		});
		expect(closedRes.statusCode).toBe(409);
	});

	test("retry() is refused with 409 while rewinding or compacting, and files_and_chat clears loadedMcpTools + emits matching rewindId", async () => {
		const { app, ws, auth } = await startTestApp();
		const created = await app.server.inject({
			method: "POST",
			url: "/sessions",
			headers: auth,
			payload: { title: "state-test", cwd: ws },
		});
		const sessionId = created.json().id as string;
		const store = (app.sessions as unknown as { store: SessionStore }).store;
		store.appendMessage(sessionId, 0, { role: "user", content: "hi", timestamp: Date.now() });
		store.appendMessage(sessionId, 1, { role: "assistant", content: [], stopReason: "error", timestamp: Date.now() } as never);

		// Simulate rewinding flag -> retry() throws 409
		const internal = app.sessions as unknown as {
			rewinding: Set<string>;
			loadedMcpTools: Map<string, Set<string>>;
			bus: { subscribe: (fn: (e: { type: string; data: unknown }) => void, sid?: string) => () => void };
		};
		internal.rewinding.add(sessionId);
		expect(() => app.sessions.retry(sessionId)).toThrow(/rewinding/i);
		internal.rewinding.delete(sessionId);

		// Seed loadedMcpTools and capture SSE events during files_and_chat rewind
		internal.loadedMcpTools.set(sessionId, new Set(["mcp_foo_bar"]));
		const events: { type: string; data: Record<string, unknown> }[] = [];
		const unsub = internal.bus.subscribe((e) => {
			events.push({ type: e.type, data: e.data as Record<string, unknown> });
		}, sessionId);
		cleanups.push(unsub);

		const res = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 0, mode: "files_and_chat" },
		});
		expect(res.statusCode).toBe(200);
		const body = res.json();
		expect(body.applied).toBe(true);
		expect(body.truncatedFromSeq).toBe(0);
		expect(typeof body.rewindId).toBe("string");
		expect(internal.loadedMcpTools.has(sessionId)).toBe(false);

		const rewoundEvent = events.find((e) => e.type === "session_rewound");
		expect(rewoundEvent).toBeDefined();
		expect(rewoundEvent!.data.rewindId).toBe(body.rewindId);
	});

	test("compact() claims compacting before checkAuth await so concurrent rewind/retry are blocked with 409", async () => {
		const { app, ws, auth } = await startTestApp();
		const created = await app.server.inject({
			method: "POST",
			url: "/sessions",
			headers: auth,
			payload: { title: "compact-race-test", cwd: ws },
		});
		const sessionId = created.json().id as string;
		const store = (app.sessions as unknown as { store: SessionStore }).store;
		// Seed enough messages for manual compaction pickCut to succeed
		for (let i = 0; i < 12; i++) {
			store.appendMessage(sessionId, i * 2, { role: "user", content: `prompt ${i} ${"x".repeat(400)}`, timestamp: Date.now() + i });
			store.appendMessage(sessionId, i * 2 + 1, {
				role: "assistant",
				content: [{ type: "text", text: `reply ${i} ${"y".repeat(400)}` }],
				stopReason: "stop",
				timestamp: Date.now() + i,
			} as never);
		}

		// Pause checkAuth() so we can test concurrency right inside the pre-flight await window
		let releaseAuth!: (ok: boolean) => void;
		const authEntered = new Promise<void>((resolveEntered) => {
			const registry = (app.sessions as unknown as { registry: { models: { checkAuth: (p: string) => Promise<boolean> } } }).registry;
			const origCheckAuth = registry.models.checkAuth.bind(registry.models);
			registry.models.checkAuth = async (_provider: string) => {
				resolveEntered();
				const ok = await new Promise<boolean>((r) => { releaseAuth = r; });
				registry.models.checkAuth = origCheckAuth;
				return ok;
			};
		});

		const compactPromise = app.sessions.compact(sessionId, undefined, "manual").catch((e) => e);
		await authEntered;

		// While checkAuth() is still awaiting, rewind and retry MUST both be rejected with 409!
		const rewindDuringCompact = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 0 },
		});
		expect(rewindDuringCompact.statusCode).toBe(409);
		expect(() => app.sessions.retry(sessionId)).toThrow(/busy/i);

		// Reject auth to cleanly end compact() and verify compacting flag is released
		releaseAuth(false);
		await compactPromise;

		const rewindAfter = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 0, dryRun: true },
		});
		expect(rewindAfter.statusCode).toBe(200);
	});

	test("TOCTOU on alreadyClean entries (restore & delete) is caught inside withPathLock", async () => {
		// Case 1: restore entry is alreadyClean at plan time, then externally edited before lock is acquired.
		{
			const { ws, session, ckpt } = makeFixture();
			const file = join(ws, "clean-restore.txt");
			writeFileSync(file, "v1", "utf8");
			const t = makeTools(ws, ckpt, session.id, () => 1);
			await t.write("clean-restore.txt", "v2");
			// Revert disk to v1 so plan marks alreadyClean = true
			writeFileSync(file, "v1", "utf8");

			let releaseLock!: () => void;
			const lockHeld = new Promise<void>((r) => { releaseLock = r; });
			let lockAcquired!: () => void;
			const acquired = new Promise<void>((r) => { lockAcquired = r; });
			const lockPromise = withPathLock(file, async () => {
				lockAcquired();
				await lockHeld;
			});
			await acquired;

			const rewindPromise = ckpt.rewind(session.id, 1, ws, { force: false });
			await new Promise((r) => setTimeout(r, 30));
			writeFileSync(file, "external-concurrent-edit", "utf8");
			releaseLock();
			await lockPromise;

			const res = await rewindPromise;
			expect(res.applied).toBe(false);
			expect(res.conflicts).toContain("clean-restore.txt");
			expect(readFileSync(file, "utf8")).toBe("external-concurrent-edit");
		}

		// Case 2: delete entry is alreadyClean (file missing at plan time), then another session creates it before lock is acquired.
		{
			const { ws, session, ckpt } = makeFixture();
			const file = join(ws, "clean-delete.txt");
			const t = makeTools(ws, ckpt, session.id, () => 1);
			await t.write("clean-delete.txt", "created-by-agent");
			// Remove disk file so plan marks alreadyClean = true for delete action
			rmSync(file);

			let releaseLock!: () => void;
			const lockHeld = new Promise<void>((r) => { releaseLock = r; });
			let lockAcquired!: () => void;
			const acquired = new Promise<void>((r) => { lockAcquired = r; });
			const lockPromise = withPathLock(file, async () => {
				lockAcquired();
				await lockHeld;
			});
			await acquired;

			const rewindPromise = ckpt.rewind(session.id, 1, ws, { force: false });
			await new Promise((r) => setTimeout(r, 30));
			writeFileSync(file, "created-by-other-session", "utf8");
			releaseLock();
			await lockPromise;

			const res = await rewindPromise;
			expect(res.applied).toBe(false);
			expect(res.conflicts).toContain("clean-delete.txt");
			expect(readFileSync(file, "utf8")).toBe("created-by-other-session");
		}
	});

	test("rewind preview returns historyRevision and CAS rejects stale expectedHistoryRevision with 409", async () => {
		const { app, ws, auth } = await startTestApp();
		const created = await app.server.inject({
			method: "POST",
			url: "/sessions",
			headers: auth,
			payload: { title: "cas-test", cwd: ws },
		});
		const sessionId = created.json().id as string;
		const store = (app.sessions as unknown as { store: SessionStore }).store;
		store.appendMessage(sessionId, 0, { role: "user", content: "turn 0", timestamp: 1000 });
		store.appendMessage(sessionId, 1, { role: "assistant", content: [{ type: "text", text: "reply 0" }], stopReason: "stop", timestamp: 1001 } as never);
		store.appendMessage(sessionId, 2, { role: "user", content: "turn 2 old", timestamp: 2000 });
		store.appendMessage(sessionId, 3, { role: "assistant", content: [{ type: "text", text: "reply 2 old" }], stopReason: "stop", timestamp: 2001 } as never);

		// Device A and Device B both preview turnSeq 2 at the current persisted historyRevision (4 appends).
		const previewA = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 2, dryRun: true },
		});
		expect(previewA.statusCode).toBe(200);
		const rev0 = previewA.json().historyRevision as number;
		expect(rev0).toBe(4);

		// Device A confirms files_and_chat rewind with expectedHistoryRevision = rev0 -> succeeds and bumps revision.
		const execA = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 2, mode: "files_and_chat", expectedHistoryRevision: rev0 },
		});
		expect(execA.statusCode).toBe(200);
		expect(execA.json().applied).toBe(true);
		const revAfterA = execA.json().historyRevision as number;
		expect(revAfterA).toBeGreaterThan(rev0);

		// A new turn reuses seq 2 (which also bumps history_revision).
		store.appendMessage(sessionId, 2, { role: "user", content: "turn 2 new", timestamp: 3000 });
		expect(store.historyRevision(sessionId)).toBeGreaterThan(revAfterA);

		// Device B confirms its stale modal with expectedHistoryRevision = rev0 -> MUST fail with 409 and preserve the new turn!
		const execB = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 2, mode: "files_and_chat", expectedHistoryRevision: rev0 },
		});
		expect(execB.statusCode).toBe(409);
		expect(store.messageRoleAt(sessionId, 2)).toBe("user");

		// Legacy client omitting expectedHistoryRevision remains backwards-compatible.
		const legacyExec = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 2, mode: "files_and_chat" },
		});
		expect(legacyExec.statusCode).toBe(200);
		expect(legacyExec.json().historyRevision).toBeGreaterThan(revAfterA + 1);
	});

	test("historyRevision bumps on appendMessage/checkpoint mutations and rejects stale rewind before file I/O", async () => {
		const { app, ws, auth } = await startTestApp();
		const created = await app.server.inject({
			method: "POST",
			url: "/sessions",
			headers: auth,
			payload: { title: "rev-append-ckpt", cwd: ws },
		});
		const sessionId = created.json().id as string;
		const store = (app.sessions as unknown as { store: SessionStore }).store;
		store.appendMessage(sessionId, 0, { role: "user", content: "turn 0", timestamp: 1000 });
		store.appendMessage(sessionId, 1, { role: "assistant", content: [{ type: "text", text: "reply 0" }], stopReason: "stop", timestamp: 1001 } as never);

		const fileA = join(ws, "a.txt");
		writeFileSync(fileA, "v1", "utf8");
		const capA = await app.sessions.checkpoints.beforeWrite(sessionId, 0, ws, fileA);
		writeFileSync(fileA, "v2", "utf8");
		app.sessions.checkpoints.afterWrite(capA!, "v2");

		// Device A previews turn 0.
		const previewA = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 0, dryRun: true },
		});
		expect(previewA.statusCode).toBe(200);
		const revAtPreview = previewA.json().historyRevision as number;

		// Device B appends a new turn and writes a new file checkpoint before Device A confirms.
		store.appendMessage(sessionId, 2, { role: "user", content: "turn 2", timestamp: 2000 });
		const fileB = join(ws, "b.txt");
		const capB = await app.sessions.checkpoints.beforeWrite(sessionId, 2, ws, fileB);
		writeFileSync(fileB, "created-in-turn-2", "utf8");
		app.sessions.checkpoints.afterWrite(capB!, "created-in-turn-2");

		// Device A confirms with stale revAtPreview -> MUST fail with 409 BEFORE any file I/O.
		const execStale = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 0, mode: "files_and_chat", expectedHistoryRevision: revAtPreview },
		});
		expect(execStale.statusCode).toBe(409);
		expect(readFileSync(fileA, "utf8")).toBe("v2");
		expect(existsSync(fileB)).toBe(true);
		expect(readFileSync(fileB, "utf8")).toBe("created-in-turn-2");
		expect(store.messageRoleAt(sessionId, 2)).toBe("user");
	});

	test("historyRevision persists in SQLite across server restart and blocks stale rewind", async () => {
		const { app, cfg, ws, auth } = await startTestApp();
		const created = await app.server.inject({
			method: "POST",
			url: "/sessions",
			headers: auth,
			payload: { title: "rev-restart", cwd: ws },
		});
		const sessionId = created.json().id as string;
		const store = (app.sessions as unknown as { store: SessionStore }).store;
		store.appendMessage(sessionId, 0, { role: "user", content: "turn 0", timestamp: 1000 });
		store.appendMessage(sessionId, 1, { role: "assistant", content: [{ type: "text", text: "reply 0" }], stopReason: "stop", timestamp: 1001 } as never);
		store.appendMessage(sessionId, 2, { role: "user", content: "turn 2 old", timestamp: 2000 });

		const previewBefore = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 2, dryRun: true },
		});
		const staleRev = previewBefore.json().historyRevision as number;

		// Rewind turn 2, then write a new turn 2.
		const firstRewind = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 2, mode: "files_and_chat", expectedHistoryRevision: staleRev },
		});
		expect(firstRewind.statusCode).toBe(200);
		store.appendMessage(sessionId, 2, { role: "user", content: "turn 2 rewritten", timestamp: 3000 });
		const revBeforeRestart = store.historyRevision(sessionId);
		expect(revBeforeRestart).toBeGreaterThan(staleRev);

		// Simulate server restart against the same SQLite database.
		await app.close();
		const restarted = await buildApp(cfg);
		cleanups.push(() => restarted.close());

		const previewAfter = await restarted.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 2, dryRun: true },
		});
		expect(previewAfter.statusCode).toBe(200);
		expect(previewAfter.json().historyRevision).toBe(revBeforeRestart);

		// Stale modal from before restart (both staleRev and 0) must be rejected with 409.
		for (const badRev of [staleRev, 0]) {
			const staleExec = await restarted.server.inject({
				method: "POST",
				url: `/sessions/${sessionId}/rewind`,
				headers: auth,
				payload: { turnSeq: 2, mode: "files_and_chat", expectedHistoryRevision: badRev },
			});
			expect(staleExec.statusCode).toBe(409);
		}
		const restartedStore = (restarted.sessions as unknown as { store: SessionStore }).store;
		expect(restartedStore.messageRoleAt(sessionId, 2)).toBe("user");
	});

	test("isSensitiveRelPath allows secret*.ts source files while blocking secret data files and NTFS bypasses", () => {
		// Source files must NOT be false-positived
		expect(isSensitiveRelPath("src/secrets.ts")).toBe(false);
		expect(isSensitiveRelPath("src/secret.service.ts")).toBe(false);
		expect(isSensitiveRelPath("server/test/secrets.test.ts")).toBe(false);

		// Secret data files must be blocked
		expect(isSensitiveRelPath("config/secrets.json")).toBe(true);
		expect(isSensitiveRelPath("config/secret.yaml")).toBe(true);
		expect(isSensitiveRelPath("deploy/.secrets.env")).toBe(true);
		expect(isSensitiveRelPath("secret.txt")).toBe(true);
		expect(isSensitiveRelPath("secrets.toml")).toBe(true);
		expect(isSensitiveRelPath("secret.ini")).toBe(true);
		expect(isSensitiveRelPath("secrets.conf")).toBe(true);
		expect(isSensitiveRelPath("secret.cfg")).toBe(true);

		// Windows/NTFS trailing dots, spaces, and ADS streams must be blocked
		expect(isSensitiveRelPath(".env.")).toBe(true);
		expect(isSensitiveRelPath(".env ")).toBe(true);
		expect(isSensitiveRelPath(".env::$DATA")).toBe(true);
		expect(isSensitiveRelPath(".git./config")).toBe(true);
		expect(isSensitiveRelPath(".ssh /id_rsa")).toBe(true);
		expect(isSensitiveRelPath("secrets.json::$DATA")).toBe(true);
		expect(isSensitiveRelPath("server.key.")).toBe(true);
	});

	test("preview rejects with 409 if historyRevision changes during async plan, and conflict response returns revisionBefore", async () => {
		const { app, ws, auth } = await startTestApp();
		const created = await app.server.inject({
			method: "POST",
			url: "/sessions",
			headers: auth,
			payload: { title: "rev-capture-race", cwd: ws },
		});
		const sessionId = created.json().id as string;
		const store = (app.sessions as unknown as { store: SessionStore }).store;
		store.appendMessage(sessionId, 0, { role: "user", content: "turn 0", timestamp: 1000 });
		store.appendMessage(sessionId, 1, { role: "assistant", content: [{ type: "text", text: "reply 0" }], stopReason: "stop", timestamp: 1001 } as never);

		const fileA = join(ws, "a.txt");
		writeFileSync(fileA, "v1", "utf8");
		const capA = await app.sessions.checkpoints.beforeWrite(sessionId, 0, ws, fileA);
		writeFileSync(fileA, "v2", "utf8");
		app.sessions.checkpoints.afterWrite(capA!, "v2");

		// Simulate concurrent checkpoint prune (e.g. pruneGlobal) incrementing historyRevision while dry-run is in flight.
		const origRewind = app.sessions.checkpoints.rewind.bind(app.sessions.checkpoints);
		let pruneOnCall = true;
		app.sessions.checkpoints.rewind = async (sid, turnSeq, workDir, opts) => {
			const res = await origRewind(sid, turnSeq, workDir, opts);
			if (pruneOnCall) {
				pruneOnCall = false;
				// Prune the checkpoint row mid-flight, bumping historyRevision from revBefore -> revBefore + 1.
				app.sessions.checkpoints.deleteFromTurn(sid, 0);
			}
			return res;
		};

		const previewRes = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 0, dryRun: true },
		});
		// Dry-run MUST reject with 409 instead of returning the post-prune revision paired with the pre-prune file plan.
		expect(previewRes.statusCode).toBe(409);

		// Now test conflict (!applied) response: restore checkpoint, create external edit conflict, and prune mid-flight.
		writeFileSync(fileA, "v1", "utf8");
		const capA2 = await app.sessions.checkpoints.beforeWrite(sessionId, 0, ws, fileA);
		writeFileSync(fileA, "v2", "utf8");
		app.sessions.checkpoints.afterWrite(capA2!, "v2");
		// Modify fileA externally so non-force rewind returns applied: false with conflicts.
		writeFileSync(fileA, "user-edited", "utf8");

		const revBeforeConflict = store.historyRevision(sessionId);
		pruneOnCall = true;
		const conflictRes = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 0, mode: "files_and_chat", expectedHistoryRevision: revBeforeConflict },
		});
		expect(conflictRes.statusCode).toBe(200);
		const conflictBody = conflictRes.json();
		expect(conflictBody.applied).toBe(false);
		expect(conflictBody.conflicts.length).toBe(1);
		// Must return revBeforeConflict, NOT the newer post-prune revision.
		expect(conflictBody.historyRevision).toBe(revBeforeConflict);
		expect(store.historyRevision(sessionId)).toBeGreaterThan(revBeforeConflict);

		// Confirming with the returned historyRevision MUST fail with 409 instead of deleting chat with 0 files restored.
		app.sessions.checkpoints.rewind = origRewind;
		const staleForceRes = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 0, mode: "files_and_chat", force: true, expectedHistoryRevision: conflictBody.historyRevision },
		});
		expect(staleForceRes.statusCode).toBe(409);
		expect(store.messageRoleAt(sessionId, 0)).toBe("user");
		expect(readFileSync(fileA, "utf8")).toBe("user-edited");
	});

	test("expectedHistoryRevision CAS runs before messageRoleAt so already-truncated turn returns 409 instead of 400", async () => {
		const { app, ws, auth } = await startTestApp();
		const created = await app.server.inject({
			method: "POST",
			url: "/sessions",
			headers: auth,
			payload: { title: "cas-before-role", cwd: ws },
		});
		const sessionId = created.json().id as string;
		const store = (app.sessions as unknown as { store: SessionStore }).store;
		store.appendMessage(sessionId, 0, { role: "user", content: "turn 0", timestamp: 1000 });
		store.appendMessage(sessionId, 1, { role: "assistant", content: [{ type: "text", text: "reply 0" }], stopReason: "stop", timestamp: 1001 } as never);

		const preview = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 0, dryRun: true },
		});
		expect(preview.statusCode).toBe(200);
		const revAtPreview = preview.json().historyRevision as number;

		// Device A rewinds turn 0 (deleting turn 0 from messages and bumping historyRevision).
		const first = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 0, mode: "files_and_chat", expectedHistoryRevision: revAtPreview },
		});
		expect(first.statusCode).toBe(200);
		expect(store.messageRoleAt(sessionId, 0)).toBeNull();

		// Device B confirms with stale revAtPreview for turn 0 -> MUST return 409 Conflict, NOT 400 Bad Request.
		const second = await app.server.inject({
			method: "POST",
			url: `/sessions/${sessionId}/rewind`,
			headers: auth,
			payload: { turnSeq: 0, mode: "files_and_chat", expectedHistoryRevision: revAtPreview },
		});
		expect(second.statusCode).toBe(409);
	});
});
