import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOGIN_MARK } from "../src/acp/login.ts";
import { AcpProfiles, PENDING_PROFILE_MS } from "../src/acp/profiles.ts";

/**
 * "계정 추가" works like a new chat: one account per CLI waits for its first sign-in and is handed back while it waits;
 * nobody signing in for five minutes removes it (and its folder) again.
 */
const root = mkdtempSync(join(tmpdir(), "pipaya-acp-pending-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

/** `status`: exit code of the fake CLI's `auth status` (0 = signed in). */
function setup(status = 1) {
	const dir = join(root, String(n++));
	const bin = join(dir, "bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "claude-agent-acp"), `#!/bin/sh\nif test -f "$PWD/signed-in"; then exit 0; fi\nexit ${status}\n`, { mode: 0o755 });
	const db = new Database(":memory:", { strict: true });
	db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE sessions (provider TEXT, model TEXT);");
	const profiles = new AcpProfiles(db, dir, [bin]);
	let now = 1_000_000;
	profiles.now = () => now;
	return { profiles, advance: (ms: number) => { now += ms; }, idle: () => false };
}

describe("adding an account", () => {
	test("hands back the one still waiting instead of adding another, per CLI", () => {
		const { profiles } = setup();
		const a = profiles.addPending("claude");
		expect(a).toMatchObject({ id: "claude-1", label: "Claude 1", autoLabel: true });
		expect(profiles.addPending("claude").id).toBe("claude-1");
		expect(profiles.addPending("claude").id).toBe("claude-1");
		expect(profiles.addPending("codex").id).toBe("codex-1");
		expect(profiles.list().map((p) => p.id)).toEqual(["claude-1", "codex-1"]);
		expect(profiles.view(profiles.get("claude-1")!).setup.pending).toBe(true);
	});

	test("a signed-in account is not reused: the next add makes a new one", () => {
		const { profiles } = setup();
		profiles.addPending("claude");
		profiles.settle("claude-1");
		expect(profiles.view(profiles.get("claude-1")!).setup.pending).toBeUndefined();
		expect(profiles.addPending("claude").id).toBe("claude-2");
	});

	test("a deleted account's folder is never handed to a new one, nor removed with it", async () => {
		const { profiles, advance, idle } = setup();
		const old = profiles.addPending("agy");
		const token = join(profiles.configDir(old), ".gemini", "antigravity-cli", "antigravity-oauth-token");
		mkdirSync(join(token, ".."), { recursive: true });
		writeFileSync(token, JSON.stringify({ id_token_email: "old@example.com" }));
		profiles.settle(old.id);
		profiles.set([]);
		const made = profiles.addPending("agy");
		expect(made.id).toBe("agy-2");
		await profiles.refreshStatus();
		expect(profiles.view(profiles.get(made.id)!)).toMatchObject({ account: null, label: "Antigravity 2" });
		expect(profiles.view(profiles.get(made.id)!).setup.loggedIn).not.toBe(true);
		mkdirSync(profiles.configDir(made), { recursive: true });
		expect(profiles.addPending("agy").id).toBe("agy-2"); // still waiting: its own folder does not count
		advance(PENDING_PROFILE_MS);
		expect(await profiles.expirePending(idle)).toEqual(["agy-2"]);
		expect(existsSync(token)).toBe(true);
	});

	test("a saved list never marks an account pending and keeps the mark of one that stays", () => {
		const { profiles } = setup();
		profiles.addPending("claude");
		const saved = profiles.set([
			{ ...profiles.get("claude-1")!, label: "Renamed" },
			{ id: "codex-9", label: "Codex 9", agent: "codex", enabled: true, pendingSince: 1 },
		]);
		expect(saved.find((p) => p.id === "claude-1")?.pendingSince).toBeDefined();
		expect(saved.find((p) => p.id === "codex-9")?.pendingSince).toBeUndefined();
		// the same id coming back under another CLI is a different account: not pending
		const swapped = profiles.set([{ id: "claude-1", label: "x", agent: "codex", enabled: true }]);
		expect(swapped[0]?.pendingSince).toBeUndefined();
	});
});

describe("removing accounts nobody signed in", () => {
	test("goes after five minutes, with its folder; not a moment sooner", async () => {
		const { profiles, advance, idle } = setup();
		const p = profiles.addPending("claude");
		const dir = profiles.configDir(p);
		mkdirSync(dir, { recursive: true });
		advance(PENDING_PROFILE_MS - 1);
		expect(await profiles.expirePending(idle)).toEqual([]);
		advance(1);
		expect(await profiles.expirePending(idle)).toEqual(["claude-1"]);
		expect(profiles.list()).toEqual([]);
		expect(existsSync(dir)).toBe(false);
		// the next add starts over at the same number
		expect(profiles.addPending("claude").id).toBe("claude-1");
	});

	test("a login folder created during expiry is never mistaken for a signed-out account", async () => {
		const { profiles, advance, idle } = setup();
		const p = profiles.addPending("claude");
		advance(PENDING_PROFILE_MS);
		const sweep = profiles.expirePending(idle);
		mkdirSync(profiles.configDir(p), { recursive: true });
		const marker = join(profiles.configDir(p), "signed-in");
		writeFileSync(marker, "");
		expect(await sweep).toEqual([]);
		expect(existsSync(marker)).toBe(true);
		expect(await profiles.expirePending(idle)).toEqual([]);
		expect(profiles.get(p.id)?.pendingSince).toBeUndefined();
	});

	test("expiration leaves nonempty folders reserved, never reusing CLI data", async () => {
		const { profiles, advance, idle } = setup();
		const p = profiles.addPending("claude");
		mkdirSync(profiles.configDir(p), { recursive: true });
		const marker = join(profiles.configDir(p), "unexpected");
		writeFileSync(marker, "");
		advance(PENDING_PROFILE_MS);
		expect(await profiles.expirePending(idle)).toEqual([p.id]);
		expect(existsSync(marker)).toBe(true);
		expect(profiles.addPending("claude").id).not.toBe(p.id);
	});

	for (const code of [2, 127]) test(`unknown login status (${code}) cannot expire an account`, async () => {
		const { profiles, advance, idle } = setup(code);
		const p = profiles.addPending("claude");
		mkdirSync(profiles.configDir(p), { recursive: true });
		advance(PENDING_PROFILE_MS);
		expect(await profiles.expirePending(idle)).toEqual([]);
		expect(existsSync(profiles.configDir(p))).toBe(true);
		expect(profiles.get(p.id)?.pendingSince).toBeDefined();
	});

	test("disabling during the last login check keeps the pending folder and suspends checks", async () => {
		const { profiles, advance, idle } = setup();
		const p = profiles.addPending("claude");
		const dir = profiles.configDir(p);
		mkdirSync(dir, { recursive: true });
		advance(PENDING_PROFILE_MS);
		const sweep = profiles.expirePending(idle);
		profiles.set([{ ...p, enabled: false }]);
		expect(await sweep).toEqual([]);
		expect(await profiles.expirePending(idle)).toEqual([]);
		expect(existsSync(dir)).toBe(true);
	});

	test("adding again or starting a sign-in gives five fresh minutes", async () => {
		const { profiles, advance, idle } = setup();
		profiles.addPending("claude");
		advance(4 * 60_000);
		profiles.addPending("claude");
		advance(4 * 60_000);
		expect(await profiles.expirePending(idle)).toEqual([]);
		profiles.touchPending("claude-1");
		advance(4 * 60_000);
		expect(await profiles.expirePending(idle)).toEqual([]);
		advance(60_000);
		expect(await profiles.expirePending(idle)).toEqual(["claude-1"]);
	});

	test("stays while busy (a sign-in running, its CLI installing)", async () => {
		const { profiles, advance } = setup();
		profiles.addPending("claude");
		advance(PENDING_PROFILE_MS * 3);
		expect(await profiles.expirePending(() => true)).toEqual([]);
		expect(profiles.get("claude-1")).toBeDefined();
	});

	test("an account signed in elsewhere (a terminal, or the in-app mark) stays for good", async () => {
		const { profiles, advance, idle } = setup();
		const a = profiles.addPending("claude");
		const b = profiles.addPending("codex");
		mkdirSync(profiles.configDir(a), { recursive: true });
		writeFileSync(join(profiles.configDir(a), "signed-in"), "");
		mkdirSync(profiles.configDir(b), { recursive: true });
		writeFileSync(join(profiles.configDir(b), LOGIN_MARK), "");
		advance(PENDING_PROFILE_MS);
		expect(await profiles.expirePending(idle)).toEqual([]);
		expect(profiles.list().map((p) => [p.id, p.pendingSince])).toEqual([["claude-1", undefined], ["codex-1", undefined]]);
	});

	test("never touches accounts that were not added as pending, nor a folder someone chose", async () => {
		const { profiles, advance, idle } = setup();
		const own = join(root, `own-${n}`);
		mkdirSync(own, { recursive: true });
		profiles.set([{ id: "kept", label: "Kept", agent: "claude", enabled: true }]);
		profiles.addPending("claude");
		profiles.set(profiles.list().map((p) => (p.id === "claude-1" ? { ...p, configDir: own } : p)));
		advance(PENDING_PROFILE_MS);
		expect(await profiles.expirePending(idle)).toEqual(["claude-1"]);
		expect(profiles.list().map((p) => p.id)).toEqual(["kept"]);
		expect(existsSync(own)).toBe(true);
	});
});

describe("POST /acp/profiles/add", () => {
	test("taps in a row, even at once, leave one account; the running sign-in is handed back", async () => {
		const { buildApp } = await import("../src/app.ts");
		const dir = join(root, `app-${n++}`);
		const bin = join(dir, "bin");
		mkdirSync(bin, { recursive: true });
		// `auth login` waits like a real sign-in; `auth status` says signed out
		writeFileSync(join(bin, "claude-agent-acp"), `#!/bin/sh\ncase "$*" in *"auth login"*) echo "https://example.test/oauth?x=1 "; sleep 30;; esac\nexit 1\n`, { mode: 0o755 });
		const app = await buildApp(
			{ host: "127.0.0.1", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "t", workspaceRoot: dir, logLevel: "silent" },
			{ strictResponses: true, home: dir, acpBinDirs: [bin], extensionDirs: [], builtinSkills: false },
		);
		await app.server.listen({ host: "127.0.0.1", port: 0 });
		const base = `http://127.0.0.1:${(app.server.server.address() as { port: number }).port}`;
		const call = async (method: string, path: string, body?: unknown) => {
			const res = await fetch(base + path, { method, headers: { authorization: "Bearer t", ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
			return { status: res.status, json: await res.json() as Record<string, unknown> & { profiles: { id: string; setup: { pending?: boolean; login?: string } }[] } };
		};
		try {
			const many = await Promise.all([1, 2, 3, 4, 5].map(() => call("POST", "/acp/profiles/add", { agent: "claude" })));
			expect(many.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
			expect(new Set(many.map((r) => r.json.added))).toEqual(new Set(["claude-1"]));
			const login = await call("POST", "/acp/profiles/claude-1/login");
			expect(login.status).toBe(200);
			const again = await call("POST", "/acp/profiles/add", { agent: "claude" });
			expect(again.json.added).toBe("claude-1");
			expect(again.json.profiles.map((p) => p.id)).toEqual(["claude-1"]);
			expect(again.json.profiles[0]?.setup).toMatchObject({ pending: true, login: login.json.id });
			// starting the sign-in again resumes the same one
			expect((await call("POST", "/acp/profiles/claude-1/login")).json.id).toBe(login.json.id);
			expect((await call("POST", "/acp/profiles/add", { agent: "nope" })).status).toBe(400);
		} finally {
			await app.close();
		}
	});
});
