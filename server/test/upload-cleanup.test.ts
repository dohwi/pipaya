import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import * as FILE_PROMISES from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type App, buildApp } from "../src/app.ts";
import { openDb } from "../src/db.ts";
import { HINT_OPEN } from "../src/peers.ts";
import { SessionStore } from "../src/store.ts";
import { hasOtherServer, UploadCleanup } from "../src/upload-cleanup.ts";
import { filesNote, inlineImagesHint, notedUploads, saveInlineImages, saveUploads, sumOf, UPLOAD_DIR } from "../src/uploads.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream, type EchoUpstream, type Plan } from "./support/openai-upstream.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) fn(); });
const b64 = (text: string) => Buffer.from(text).toString("base64");

function setup() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-upload-cleanup-")));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const ws = join(root, "ws");
	mkdirSync(ws);
	const db = openDb(":memory:");
	cleanups.push(() => db.close());
	const store = new SessionStore(db);
	const other = { installed: false };
	const uploads = new UploadCleanup(db, () => other.installed);
	const chat = (id: string, cwd = ws, activeDir: string | null = null) => {
		const now = Date.now();
		store.create({
			id, title: id, name: id.toUpperCase(), purpose: "", cwd, provider: "mock", model: "mock-1", thinkingLevel: "off", serviceTier: null,
			systemPrompt: "", tools: [], parentId: null, closed: false, activeDir, createdAt: now, updatedAt: now,
		} as Parameters<SessionStore["create"]>[0]);
	};
	const say = (id: string, content: unknown, role = "user") => store.appendMessage(id, store.nextSeq(id), { role, content, timestamp: Date.now() } as never);
	/** A message with one attached file, as `send` stores it. Returns where the file is. */
	const attach = async (id: string, name = "notes.txt", dir = ws) => {
		const saved = await saveUploads(dir, [{ name, data: b64(`bytes of ${name}`) }]);
		say(id, [{ type: "text", text: "look at #file1" }, { type: "text", text: filesNote(saved) }]);
		return join(dir, saved[0]!.path);
	};
	const remove = (id: string) => { uploads.release(store.get(id)!); store.delete(id); };
	return { root, ws, db, store, other, uploads, chat, say, attach, remove };
}

/** Runs `act` right after a clean-up that was just started has read its `n`th transcript row: with `stepMs` 0 it pauses after each one. */
async function afterRow(uploads: UploadCleanup, n: number, act: () => void) {
	uploads.stepMs = 0;
	let pauses = 0;
	const sleep = spyOn(Bun, "sleep").mockImplementation(async () => { if (++pauses === n) act(); });
	try { await uploads.idle(); } finally { sleep.mockRestore(); }
	expect(pauses).toBeGreaterThanOrEqual(n);
}

describe("notedUploads", () => {
	test("reads back what the two notes name, and nothing a person typed", () => {
		const dir = join(tmpdir(), "w");
		const file = { path: ".pipaya/uploads/abc123-a.pdf", name: "a.pdf", size: 7, mimeType: "application/pdf", dir, sum: "0a1b" };
		const image = { path: ".pipaya/uploads/def456-image-1.png", absPath: "/w (1)/.pipaya/uploads/def456-image-1.png", size: 9, mimeType: "image/png", sum: "2c3d" };
		const typed = { type: "text", text: filesNote([{ ...file, path: ".pipaya/uploads/bad000-x" }]) };
		expect(notedUploads([typed, { type: "text", text: filesNote([file]) }, { type: "text", text: inlineImagesHint([{ ...image, n: 1 }, image]) }])).toEqual([
			{ path: join(dir, file.path), size: 7, sum: "0a1b" }, { path: image.absPath, size: 9, sum: "2c3d" }, { path: image.absPath, size: 9, sum: "2c3d" },
		]);
		// Without the folder it was saved in (stored by an older version), or with a relative one, nobody knows which file it was.
		for (const unknown of [undefined, "w", 1]) expect(notedUploads([typed, { type: "text", text: filesNote([{ ...file, dir: unknown as string }]) }])).toEqual([]);
		// Without the sum of its content (an older version too) nobody knows whether it is still that file.
		const { sum: _file, ...bareFile } = file;
		const { sum: _image, ...bareImage } = image;
		expect(notedUploads([typed, { type: "text", text: filesNote([bareFile]) }, { type: "text", text: inlineImagesHint([bareImage]) }])).toEqual([]);
		for (const none of ["plain", undefined, [], [typed], [typed, null, { type: "image" }, { type: "text", text: "<pipaya-files>{broken" }, { type: "text", text: `${HINT_OPEN}something else</pipaya-hint>` }]]) expect(notedUploads(none)).toEqual([]);
	});
});

describe("attachments of a deleted chat", () => {
	test("go with it: files and pictures, and only its own", async () => {
		const { ws, uploads, chat, say, attach, remove } = setup();
		chat("a"); chat("b");
		const file = await attach("a");
		const [picture] = await saveInlineImages(ws, [{ data: b64("png"), mimeType: "image/png" }]);
		say("a", [{ type: "text", text: "and #image1" }, { type: "text", text: inlineImagesHint([picture!]) }]);
		const other = await attach("b");
		const orphan = join(ws, UPLOAD_DIR, "0a1b2c-left-by-an-older-chat.txt");
		const own = join(ws, UPLOAD_DIR, "my-own.txt");
		writeFileSync(orphan, "x"); writeFileSync(own, "x");
		const logged: string[] = [];
		uploads.log = (m) => void logged.push(m);

		remove("a");
		expect(existsSync(file)).toBe(true); // in the background: deleting the chat does not wait for it
		await uploads.idle();
		expect(existsSync(file)).toBe(false);
		expect(existsSync(picture!.absPath)).toBe(false);
		expect([other, orphan, own].map((p) => existsSync(p))).toEqual([true, true, true]);
		expect(logged).toEqual(["removed 2 attached file(s) of deleted chats"]);
	});

	test("are found in the worktree the chat had moved to", async () => {
		const { root, ws, uploads, chat, attach, remove } = setup();
		const tree = join(root, "tree");
		mkdirSync(tree);
		chat("a", ws, tree);
		const [before, after] = [await attach("a", "before.txt", ws), await attach("a", "after.txt", tree)];
		remove("a");
		await uploads.idle();
		expect([existsSync(before), existsSync(after)]).toEqual([false, false]);
	});

	test("only where they were saved: the same path in a folder the chat moved to is another file", async () => {
		const { root, ws, store, uploads, chat, say, attach, remove } = setup();
		const copy = join(root, "copy");
		const twinOf = (file: string) => {
			const twin = join(copy, UPLOAD_DIR, basename(file));
			mkdirSync(dirname(twin), { recursive: true });
			copyFileSync(file, twin);
			const before = new Date(Date.now() - 60_000);
			utimesSync(twin, before, before);
			return twin;
		};
		// Moved by the agent or the user: the home folder is still one of the chat's own.
		chat("a", ws, copy);
		const file = await attach("a");
		const twin = twinOf(file);
		remove("a");
		await uploads.idle();
		expect([existsSync(file), existsSync(twin)]).toEqual([false, true]);

		// A new home: the old folder is no longer the chat's, so its file stays too.
		chat("b");
		const left = await attach("b");
		const leftTwin = twinOf(left);
		store.setHome("b", copy);
		remove("b");
		await uploads.idle();
		expect([existsSync(left), existsSync(leftTwin)]).toEqual([true, true]);

		// Stored by a version that did not note the folder.
		chat("c");
		const [saved] = await saveUploads(ws, [{ name: "old.txt", data: b64("old") }]);
		const { dir: _dir, ...old } = saved!;
		say("c", [{ type: "text", text: "#file1" }, { type: "text", text: filesNote([old]) }]);
		remove("c");
		await uploads.idle();
		expect(existsSync(join(ws, old.path))).toBe(true);
	});

	test("stay when the chat's folder is a link that leads to a copy by now", async () => {
		const { root, ws, uploads, chat, say, attach, remove } = setup();
		const [link, copy] = [join(root, "current"), join(root, "copy")];
		symlinkSync(ws, link, "junction");
		chat("a", link);
		const file = basename(await attach("a", "notes.txt", link));
		const [picture] = await saveInlineImages(link, [{ data: b64("png"), mimeType: "image/png" }]);
		say("a", [{ type: "text", text: "#image1" }, { type: "text", text: inlineImagesHint([picture!]) }]);
		cpSync(ws, copy, { recursive: true, preserveTimestamps: true });
		unlinkSync(link);
		symlinkSync(copy, link, "junction");
		remove("a");
		await uploads.idle();
		for (const at of [ws, copy]) expect(readdirSync(join(at, UPLOAD_DIR)).sort()).toEqual([file, basename(picture!.path)].sort());

		// While the link still leads there, the file goes as usual.
		chat("b", link);
		const own = await attach("b", "own.txt", link);
		const [ownPicture] = await saveInlineImages(link, [{ data: b64("png"), mimeType: "image/png" }]);
		say("b", [{ type: "text", text: "#image1" }, { type: "text", text: inlineImagesHint([ownPicture!]) }]);
		expect([own, ownPicture!.absPath].map((p) => existsSync(p))).toEqual([true, true]);
		remove("b");
		await uploads.idle();
		expect([own, ownPicture!.absPath].map((p) => existsSync(p))).toEqual([false, false]);
	});

	test("stay while another server is installed, also when it appears during the search", async () => {
		const { other, uploads, chat, say, attach, remove } = setup();
		chat("a"); chat("b"); chat("c");
		const [first, second] = [await attach("a"), await attach("b")];
		say("c", "something");
		other.installed = true;
		remove("a");
		await uploads.idle();
		expect(existsSync(first)).toBe(true);
		other.installed = false;
		remove("b");
		await afterRow(uploads, 1, () => { other.installed = true; });
		expect(existsSync(second)).toBe(true);
	});

	test("another server is one with a database in a usual place, never this one", () => {
		const { root } = setup();
		const install = (...path: string[]) => {
			const dir = join(root, ...path);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "pipaya.db"), "");
			return dir;
		};
		const stable = install(".pipaya");
		mkdirSync(join(root, ".pipaya-canary"));
		symlinkSync(stable, join(root, "alias"), "junction");
		expect([stable, join(root, "alias")].map((dir) => hasOtherServer(dir, root, {}))).toEqual([false, false]);
		expect(hasOtherServer(join(root, "custom"), root, {})).toBe(true);
		install(".pipaya-canary");
		expect(hasOtherServer(stable, root, {})).toBe(true);
		for (const base of [".local/share", "Library/Application Support", "AppData/Local"]) {
			const home = join(root, "homes", base);
			const app = install("homes", base, base, "work.pipaya.app", "server");
			expect([hasOtherServer(app, home, {}), hasOtherServer(join(home, ".pipaya"), home, {})]).toEqual([false, true]);
		}
		install("data", "work.pipaya.app.canary", "server");
		for (const name of ["XDG_DATA_HOME", "LOCALAPPDATA"]) expect(hasOtherServer(join(root, "x"), join(root, "empty"), { [name]: join(root, "data") })).toBe(true);
		expect(hasOtherServer(join(root, "x"), join(root, "empty"), {})).toBe(false);
	});

	test("stay while another chat mentions them, whoever wrote it, and go with the last one", async () => {
		const { store, uploads, chat, say, attach, remove } = setup();
		for (const role of ["user", "assistant", "toolResult"]) {
			chat("a"); chat("b");
			const file = await attach("a");
			say("b", [{ type: "text", text: `see C:\\work\\.pipaya\\uploads\\${basename(file)}` }], role);
			remove("a");
			await uploads.idle();
			expect(existsSync(file)).toBe(true);
			remove("b");
		}
		chat("a"); chat("fork");
		const file = await attach("a");
		store.copyMessages("a", "fork");
		remove("a");
		await uploads.idle();
		expect(existsSync(file)).toBe(true);
		remove("fork");
		await uploads.idle();
		expect(existsSync(file)).toBe(false);
	});

	test("stay while something that is not in a transcript yet mentions them", async () => {
		const { db, uploads, chat, attach, remove } = setup();
		chat("keeper");
		const at = Date.now();
		const holders: Record<string, (text: string) => void> = {
			"a message on its way": (text) => uploads.mention("keeper", text),
			"a summary of what was said": (text) => void db.query("INSERT INTO session_compactions (session_id, upto_seq, summary, tokens_before, created_at) VALUES ('keeper', 0, ?, 1, ?)").run(text, at),
			"a waiting note": (text) => void db.query("INSERT INTO settings (key, data) VALUES ('note', ?)").run(JSON.stringify(text)),
			"a scheduled prompt": (text) => void db.query("INSERT INTO scheduled_tasks (id, session_id, prompt, kind, created_at, updated_at) VALUES ('t', 'keeper', ?, 'once', ?, ?)").run(text, at, at),
			"the title of a scheduled task": (text) => void db.query("UPDATE scheduled_tasks SET prompt = 'x', title = ?").run(text),
			"the title of another chat": (text) => void db.query("UPDATE sessions SET title = ? WHERE id = 'keeper'").run(text),
			"the role of another chat": (text) => void db.query("UPDATE sessions SET purpose = ? WHERE id = 'keeper'").run(text),
			"a prompt cut off by a restart": (text) => void db.query("INSERT INTO active_runs (session_id, origin, started_at, pending_prompt) VALUES ('keeper', 'user', ?, ?)").run(at, text),
		};
		for (const [what, hold] of Object.entries(holders)) {
			chat("a");
			const file = await attach("a");
			hold(`later: ${basename(file)}`); // as a listing of the folder names it
			remove("a");
			await uploads.idle();
			expect([what, existsSync(file)]).toEqual([what, true]);
		}
	});

	test("stay when a message that mentions them arrives while the transcripts are being read", async () => {
		const { store, uploads, chat, say, attach, remove } = setup();
		chat("a"); chat("b"); chat("last");
		const file = await attach("a");
		for (let i = 0; i < 3; i++) say("b", `line ${i}`);
		say("last", "the newest row");
		remove("a");
		// Just after the newest row was read, it goes, and the new message takes its place in the table.
		await afterRow(uploads, 4, () => { store.delete("last"); say("b", basename(file), "toolResult"); });
		expect(existsSync(file)).toBe(true);
	});

	test("a chat that was deleted no longer keeps what it was sent", async () => {
		const { uploads, chat, attach, remove } = setup();
		chat("a"); chat("b");
		const file = await attach("a");
		uploads.mention("b", basename(file));
		remove("b");
		remove("a");
		await uploads.idle();
		expect(existsSync(file)).toBe(false);
	});

	test("stay when they were changed, replaced or linked since", async () => {
		const { root, ws, store, uploads, chat, attach, remove } = setup();
		chat("a");
		const [grown, edited, linked] = [await attach("a", "grown.txt"), await attach("a", "edited.txt"), await attach("a", "linked.txt")];
		writeFileSync(grown, "somebody added more to it");
		const later = new Date(Date.now() + 60_000);
		utimesSync(edited, later, later);
		const target = join(root, "target.txt");
		renameSync(linked, target);
		symlinkSync(target, linked);
		remove("a");
		await uploads.idle();
		expect([grown, edited, linked, target].map((p) => existsSync(p))).toEqual([true, true, true, true]);

		// Changed while its message waited in a queue: later than the message was written, earlier than it was stored.
		chat("c");
		const saved = await saveUploads(ws, [{ name: "waited.txt", data: b64("draft") }]);
		const waited = join(ws, saved[0]!.path);
		const written = Date.now() - 60_000;
		utimesSync(waited, new Date(written + 30_000), new Date(written + 30_000));
		store.appendMessage("c", 0, { role: "user", content: [{ type: "text", text: "#file1" }, { type: "text", text: filesNote(saved) }], timestamp: written } as never);
		remove("c");
		await uploads.idle();
		expect(existsSync(waited)).toBe(true);
	});

	test("stay when another content of the same size lies there, however old it looks", async () => {
		const { root, ws, uploads, chat, say, attach, remove } = setup();
		chat("a"); chat("b");
		// Edited after it was saved and before its message got a time (another file was still being saved).
		const saved = await saveUploads(ws, [{ name: "draft.txt", data: b64("draft=0") }]);
		const edited = join(ws, saved[0]!.path);
		writeFileSync(edited, "draft=1");
		const old = new Date(Date.now() - 60_000);
		utimesSync(edited, old, old);
		say("a", [{ type: "text", text: "#file1" }, { type: "text", text: filesNote(saved) }]);
		// An older file moved to its place keeps its time.
		const olderFileAt = (path: string) => {
			const mine = join(root, "mine.txt");
			writeFileSync(mine, "x".repeat(`bytes of ${basename(path).slice(7)}`.length));
			utimesSync(mine, old, old);
			renameSync(mine, path);
		};
		const replaced = await attach("a", "replaced.txt");
		olderFileAt(replaced);
		const [picture] = await saveInlineImages(ws, [{ data: b64("png"), mimeType: "image/png" }]);
		say("a", [{ type: "text", text: "#image1" }, { type: "text", text: inlineImagesHint([picture!]) }]);
		writeFileSync(picture!.absPath, "gnp");
		utimesSync(picture!.absPath, old, old);
		const untouched = await attach("a", "untouched.txt");
		remove("a");
		await uploads.idle();
		expect([edited, replaced, picture!.absPath, untouched].map((p) => existsSync(p))).toEqual([true, true, true, false]);

		// The same after its content was compared, while the transcripts are being read.
		const late = await attach("b", "late.txt");
		chat("c");
		say("c", "something");
		remove("b");
		await afterRow(uploads, 1, () => olderFileAt(late));
		expect(existsSync(late)).toBe(true);
	});

	test("stay when something else than a file lies there: a link is not followed, a pipe does not hang", async () => {
		const { root, uploads, chat, attach, remove } = setup();
		chat("a");
		const linked = await attach("a", "linked.txt");
		const target = join(root, "target.txt");
		renameSync(linked, target); // the same bytes, so only the link tells
		symlinkSync(target, linked);
		const paths = [linked, target];
		if (process.platform !== "win32") {
			const pipe = await attach("a", "pipe.txt");
			unlinkSync(pipe);
			expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
			paths.push(pipe);
		}
		remove("a");
		await uploads.idle();
		expect(paths.map((p) => lstatSync(p).isFile())).toEqual([false, true, false].slice(0, paths.length));
	});

	test("stay when the server stops while their content is compared", async () => {
		const { uploads, chat, attach, remove } = setup();
		chat("a");
		const files = [await attach("a", "one.txt"), await attach("a", "two.txt")];
		remove("a");
		const real = FILE_PROMISES.open;
		let opened = 0;
		const open = spyOn(FILE_PROMISES, "open").mockImplementation(((...args: Parameters<typeof real>) => { opened++; uploads.close(); return real(...args); }) as typeof real);
		try { await uploads.idle(); } finally { open.mockRestore(); }
		expect(files.map((f) => existsSync(f))).toEqual([true, true]);
		expect(opened).toBeLessThanOrEqual(1);
	});

	test("stay when their folder becomes a link to another place while the transcripts are being read", async () => {
		const { root, ws, uploads, chat, say, attach, remove } = setup();
		chat("a"); chat("b");
		const file = await attach("a");
		say("b", "something");
		remove("a");
		const elsewhere = join(root, "elsewhere");
		await afterRow(uploads, 1, () => { renameSync(join(ws, UPLOAD_DIR), elsewhere); symlinkSync(elsewhere, join(ws, UPLOAD_DIR)); });
		expect(existsSync(join(elsewhere, basename(file)))).toBe(true);
	});

	test("stay when git tracks them or cannot tell", async () => {
		const { ws, uploads, chat, attach, remove } = setup();
		const git = (...args: string[]) => expect(Bun.spawnSync(["git", ...args], { cwd: ws, stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);
		git("init", "-q");
		chat("a"); chat("b");
		const [tracked, loose] = [await attach("a", "tracked.txt"), await attach("a", "loose.txt")];
		git("add", "-f", tracked);
		remove("a");
		await uploads.idle();
		expect([existsSync(tracked), existsSync(loose)]).toEqual([true, false]);

		const unknown = await attach("b");
		rmSync(join(ws, ".git"), { recursive: true });
		writeFileSync(join(ws, ".git"), "gitdir: /nowhere/at/all\n");
		remove("b");
		await uploads.idle();
		expect(existsSync(unknown)).toBe(true);
	});

	test("nothing outside the upload folder is ever deleted, whatever a message claims", async () => {
		const { root, ws, uploads, chat, say, remove } = setup();
		const elsewhere = join(root, "other", UPLOAD_DIR);
		mkdirSync(elsewhere, { recursive: true });
		mkdirSync(join(ws, UPLOAD_DIR, "deep"), { recursive: true });
		const files = [join(ws, "abc123-top.txt"), join(ws, UPLOAD_DIR, "deep", "abc123-deep.txt"), join(elsewhere, "abc123-other.txt"), join(ws, UPLOAD_DIR, "report.txt")];
		for (const f of files) writeFileSync(f, "1234");
		chat("a");
		const claim = (path: string, dir = ws) => ({ path, name: "x", size: 4, mimeType: "text/plain", dir, sum: sumOf(Buffer.from("1234")) });
		say("a", [{ type: "text", text: "hi" }, { type: "text", text: filesNote([claim("abc123-top.txt"), claim(`${UPLOAD_DIR}/../../abc123-top.txt`), claim(`${UPLOAD_DIR}/deep/abc123-deep.txt`), claim(files[2]!), claim(`${UPLOAD_DIR}/abc123-other.txt`, join(root, "other")), claim(`${UPLOAD_DIR}/report.txt`)]) }]);
		remove("a");
		await uploads.idle();
		expect(files.map((f) => existsSync(f))).toEqual([true, true, true, true]);

		// The folder is a link to one that belongs to something else.
		chat("b");
		const linkedWs = join(root, "linked");
		mkdirSync(join(linkedWs, ".pipaya"), { recursive: true });
		symlinkSync(elsewhere, join(linkedWs, UPLOAD_DIR), "junction");
		chat("c", linkedWs);
		say("c", [{ type: "text", text: "hi" }, { type: "text", text: filesNote([claim(`${UPLOAD_DIR}/abc123-other.txt`, linkedWs)]) }]);
		remove("c");
		await uploads.idle();
		expect(existsSync(files[2]!)).toBe(true);
	});

	test("a server that stops leaves them, and a missing file or folder is no error", async () => {
		const { ws, uploads, chat, attach, remove } = setup();
		chat("gone"); chat("a");
		unlinkSync(await attach("gone"));
		remove("gone");
		await uploads.idle();
		const file = await attach("a");
		remove("a");
		uploads.close();
		await uploads.idle();
		expect(existsSync(file)).toBe(true);
		rmSync(join(ws, ".pipaya"), { recursive: true });
	});
});

describe("through the server", () => {
	let app: App;
	let dir: string;
	let ws: string;
	let upstream: EchoUpstream;
	/** What the model answers instead of an echo. */
	let respond: ((prompt: string) => Plan | undefined | Promise<undefined>) | undefined;
	const api = async (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: unknown) => {
		const r = await app.server.inject({ method, url, headers: { authorization: "Bearer test-token", ...(payload !== undefined ? { "content-type": "application/json" } : {}) }, ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}) });
		return { status: r.statusCode, json: r.body ? r.json() : undefined };
	};
	const files = () => readdirSync(join(ws, UPLOAD_DIR)).map((f) => f.slice(7)).sort();
	/** A chat that was sent one file and one picture, and got its answer. */
	const chat = async (name: string) => {
		const { id } = (await api("POST", "/sessions", { cwd: ws })).json as { id: string };
		const sent = await api("POST", `/sessions/${id}/messages`, { text: "see #file1 and #image1", files: [{ name: `${name}.txt`, data: b64(name) }], images: [{ type: "image", data: b64(`${name} pixels`), mimeType: "image/png" }] });
		expect(sent.status).toBe(202);
		await app.sessions.idle();
		return id;
	};

	const appData = { XDG_DATA_HOME: process.env.XDG_DATA_HOME, LOCALAPPDATA: process.env.LOCALAPPDATA };

	beforeAll(async () => {
		for (const name of Object.keys(appData)) delete process.env[name]; // a pipaya app on this machine is no other server here
		dir = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-upload-cleanup-app-")));
		ws = join(dir, "ws");
		mkdirSync(ws);
		upstream = startEchoUpstream((body) => respond?.(JSON.stringify(body.messages.at(-1))));
		app = await buildApp({ host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "test-token", workspaceRoot: ws, logLevel: "silent" }, { strictResponses: true, home: dir, extensionDirs: [] });
		const model = { ...ECHO_MODEL, id: "vision-model", vision: true };
		expect((await api("PUT", "/configuration/providers/up", { ...echoProviderBody(upstream.baseUrl), models: [model] })).status).toBe(200);
		expect((await api("PUT", "/configuration/defaults", { provider: "up", model: model.id })).status).toBe(200);
	});
	afterAll(async () => {
		for (const [name, value] of Object.entries(appData)) if (value !== undefined) process.env[name] = value;
		await app.close();
		upstream.stop();
		rmSync(dir, { recursive: true, force: true });
	});

	test("deleting one chat, several chats and old chats takes their attachments along; closing does not", async () => {
		const [one, two, three, old, kept] = [await chat("one"), await chat("two"), await chat("three"), await chat("old"), await chat("kept")];
		expect(files()).toHaveLength(10);

		expect((await api("DELETE", `/sessions/${one}`)).status).toBe(204);
		expect((await api("POST", "/sessions/delete", { ids: [two, three] })).json.deleted).toEqual([two, three]);
		await app.sessions.idle();
		expect(files()).toEqual(["image-1.png", "image-1.png", "kept.txt", "old.txt"]);

		expect((await api("PATCH", `/sessions/${kept}`, { closed: true })).status).toBe(200);
		expect((await api("PATCH", `/sessions/${old}`, { closed: true })).status).toBe(200);
		const { Database } = await import("bun:sqlite");
		const db = new Database(join(dir, "db.sqlite"));
		try { db.query("UPDATE sessions SET updated_at = ? WHERE id = ?").run(Date.now() - 40 * 24 * 3600_000, old); } finally { db.close(); }
		expect((await api("PUT", "/retention", { enabled: true, days: 30, onlyClosed: true })).status).toBe(200);
		expect((await api("POST", "/retention/run")).json).toEqual({ deleted: 1 });
		await app.sessions.idle();
		expect(files()).toEqual(["image-1.png", "kept.txt"]);
		expect(dirname(join(ws, UPLOAD_DIR))).toBe(join(ws, ".pipaya"));
	});

	test("a message that waits for a compaction, and what the compaction was asked for, keep the files they name", async () => {
		const [owner, waiting] = [await chat("wanted"), await chat("waiting")];
		const other = await chat("asked");
		for (const text of ["a", "b", "c"]) { await api("POST", `/sessions/${waiting}/messages`, { text }); await app.sessions.idle(); }
		const saved = (name: string) => readdirSync(join(ws, UPLOAD_DIR)).find((f) => f.endsWith(`-${name}.txt`))!;
		const { models } = (app.sessions as any).registry;
		const original = models.completeSimple;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		models.completeSimple = async (...args: unknown[]) => { await gate; return original.apply(models, args); };
		try {
			const compact = api("POST", `/sessions/${waiting}/compact`, { customInstructions: `keep ${saved("asked")}` });
			while (!(app.sessions as any).live.get(waiting)?.compacting) await Bun.sleep(5);
			const sent = api("POST", `/sessions/${waiting}/messages`, { text: `read ${saved("wanted")}` });
			await Bun.sleep(30);
			expect((await api("POST", "/sessions/delete", { ids: [owner, other] })).json.deleted).toEqual([owner, other]);
			await app.sessions.uploads.idle();
			expect(files()).toEqual(expect.arrayContaining(["asked.txt", "wanted.txt"]));
			release();
			expect([(await compact).status, (await sent).status]).toEqual([200, 202]);
			await app.sessions.idle();
		} finally {
			release();
			models.completeSimple = original;
		}
	});

	test("a queued message that was edited, and tool results whose turn is still going, keep the files they name", async () => {
		const [edited, listed, seen] = [await chat("edited"), await chat("listed"), await chat("seen")];
		const { id } = (await api("POST", "/sessions", { cwd: ws })).json as { id: string };
		// Two calls of one reply: their results are stored together, once the slow one (a subagent) is done too.
		mkdirSync(join(ws, ".agents", "subagents"), { recursive: true });
		writeFileSync(join(ws, ".agents", "subagents", "helper.md"), "---\nname: helper\ndescription: helps\n---\nHelp.");
		let release!: () => void;
		const gate = new Promise<undefined>((resolve) => { release = () => resolve(undefined); });
		let waiting = false;
		const glob = (name: string) => ({ name: "glob", args: JSON.stringify({ pattern: `.pipaya/uploads/*-${name}.txt` }) });
		respond = (prompt) => {
			if (prompt.includes("-seen.txt")) { waiting = true; return gate; } // the subagent has looked too, and goes on
			if (prompt.includes("take your time")) return { text: "", tools: [glob("seen")] };
			if (!prompt.includes("look around")) return undefined;
			return { text: "", tools: [glob("listed"), { name: "delegate", args: '{"role":"helper","task":"take your time"}' }] };
		};
		cleanups.push(() => { release(); respond = undefined; });
		await api("POST", `/sessions/${id}/messages`, { text: "look around" });
		for (let i = 0; i < 400 && !(waiting && (await api("GET", `/sessions/${id}/status`)).json.pendingToolCalls.length === 1); i++) await Bun.sleep(10);
		expect((await api("GET", `/sessions/${id}/messages`)).json.messages.map((m: any) => m.message.role)).toEqual(["user", "assistant"]);
		await api("POST", `/sessions/${id}/messages`, { text: "placeholder", mode: "follow_up" });
		const change = { mode: "follow_up", text: "placeholder", replacement: `read ${readdirSync(join(ws, UPLOAD_DIR)).find((f) => f.endsWith("-edited.txt"))}` };
		expect((await api("POST", `/sessions/${id}/queue/change`, change)).json).toEqual({ changed: true });
		expect((await api("POST", "/sessions/delete", { ids: [edited, listed, seen] })).json.deleted).toEqual([edited, listed, seen]);
		await app.sessions.uploads.idle();
		expect(files()).toEqual(expect.arrayContaining(["edited.txt", "listed.txt", "seen.txt"]));
		release();
		await app.sessions.idle();
	});
});
