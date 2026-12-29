import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGY_TOKEN_FILE } from "../src/acp/account.ts";
import { LOGIN_MARK } from "../src/acp/login.ts";
import { AcpProfiles, defaultLabel, PENDING_PROFILE_MS, type AcpAgentKind } from "../src/acp/profiles.ts";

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
	return { profiles, db, advance: (ms: number) => { now += ms; }, idle: () => false };
}

test("retired accounts never launch or reappear, but keep their saved data, ids and folders", () => {
	const { profiles, db } = setup();
	const kept = [
		{ id: "claude-1", agent: "pi", enabled: true, label: "old", pendingSince: 1 },
		{ id: "second", agent: "opencode", enabled: true, label: "other", configDir: join(root, "reserved") },
	];
	const current = { id: "work", agent: "codex" as const, enabled: true, label: "work" };
	db.query("INSERT INTO settings VALUES ('acp_profiles', ?)").run(JSON.stringify([...kept, current]));
	try {
		expect(profiles.list()).toEqual([current]);
		expect(profiles.providers().map(p => p.id)).toEqual(["acp-claude", "acp-codex", "acp-agy", "acp-copilot"]);
		for (const p of kept) {
			expect(profiles.refreshModels(p.id)).toBe(false);
			expect(() => profiles.launch(p.id)).toThrow();
			expect(() => profiles.set([{ ...current, id: p.id }])).toThrow(/duplicate/);
			expect(() => profiles.set([{ ...current, configDir: profiles.configDir(p) }])).toThrow(/folder/);
		}
		expect(profiles.addPending("claude").id).toBe("claude-2");
		profiles.set([]);
		expect(profiles.list()).toEqual([]);
		const row = db.query("SELECT data FROM settings WHERE key = 'acp_profiles'").get() as { data: string };
		expect(JSON.parse(row.data)).toEqual(kept);
	} finally { db.close(); }
});

test("disabling stops probes without orphaning live chat health after re-enable", async () => {
	const { profiles, db } = setup();
	const p = { id: "work", agent: "claude" as const, enabled: true, label: "Work" };
	try {
		profiles.set([p]);
		const currentLogin = profiles.catalogs.bind(p.id);
		const probe = profiles.catalogs.probe(p.id, { command: process.execPath, args: ["-e", "process.exit(1)"], env: {} }, root);
		profiles.set([{ ...p, enabled: false }]);
		expect(profiles.catalogs.probing(p.id)).toBe(false);
		expect(await probe).toBeNull();
		profiles.set([p]);
		expect(currentLogin()).toBe(true);
		if (currentLogin()) profiles.report(p.id, { kind: "auth" });
		expect(profiles.cachedLogin(p)).toBe(false);
		profiles.set([{ ...p, proxy: "http://127.0.0.1:9999" }]);
		expect(currentLogin()).toBe(false);
	} finally { await profiles.close(); db.close(); }
});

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

	test("Copilot: expiry requires a completed login, and a stale marker cannot override refusal", async () => {
		const { profiles, advance, idle } = setup();
		const first = profiles.addPending("copilot");
		const dir = profiles.configDir(first);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "settings.json"), "{}");
		advance(PENDING_PROFILE_MS);
		expect(await profiles.expirePending(idle)).toEqual([first.id]);
		expect(existsSync(dir)).toBe(true);
		const next = profiles.addPending("copilot");
		expect(next.id).not.toBe(first.id);
		mkdirSync(profiles.configDir(next), { recursive: true });
		writeFileSync(join(profiles.configDir(next), LOGIN_MARK), "");
		advance(PENDING_PROFILE_MS);
		expect(await profiles.expirePending(idle)).toEqual([]);
		const p = profiles.get(next.id)!;
		expect(p.pendingSince).toBeUndefined();
		profiles.report(p.id, { kind: "auth" });
		await profiles.refreshStatus(p.id);
		expect(profiles.view(p).setup.loggedIn).toBe(false);
		profiles.forgetStatus(p.id);
		await profiles.refreshStatus(p.id);
		expect(profiles.view(p).setup.loggedIn).toBe(true);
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
		expect(profiles.view(p).setup.fault).toBeDefined();
		writeFileSync(join(profiles.configDir(p), "signed-in"), "");
		await profiles.recheck(p.id);
		expect(profiles.view(p).setup.fault).toBeUndefined();
		expect(profiles.view(p).models.loading).toBe(false);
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

function writeIdentity(dir: string, agent: AcpAgentKind, email: string) {
	mkdirSync(agent === "agy" ? join(dir, ".gemini", "antigravity-cli") : dir, { recursive: true });
	if (agent === "agy") writeFileSync(join(dir, ".gemini", AGY_TOKEN_FILE), JSON.stringify({ id_token_email: email }));
	else if (agent === "claude") writeFileSync(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: email } }));
	else {
		const claims = Buffer.from(JSON.stringify({ email })).toString("base64url");
		writeFileSync(join(dir, "auth.json"), JSON.stringify({ tokens: { id_token: `fixture.${claims}.fixture` } }));
	}
}

describe("adding an account after deleting another of the same CLI", () => {
	for (const agent of ["claude", "codex", "agy"] as const) test(`${agent}: identity and models wait for the first completed login`, () => {
		const { profiles } = setup();
		const kept = { id: `${agent}-1`, label: "Work", agent, enabled: true };
		const gone = { id: `${agent}-2`, label: "Old", agent, enabled: true };
		profiles.set([kept, gone]);
		writeIdentity(profiles.configDir(kept), agent, "work@example.test");
		writeIdentity(profiles.configDir(gone), agent, "old@example.test");
		profiles.set([kept]);
		const made = profiles.addPending(agent);
		expect(made.id).toBe(`${agent}-3`);
		const dir = profiles.configDir(made);
		expect(existsSync(dir)).toBe(false);
		const model = `acp-${agent}/${made.id}`;
		// While the CLI waits for a code, its files appear to name the other account.
		writeIdentity(dir, agent, "work@example.test");
		writeFileSync(join(dir, LOGIN_MARK), "");
		profiles.syncLabels();
		const waiting = profiles.get(made.id)!;
		expect(waiting.label).toBe(defaultLabel(agent, 3));
		expect(profiles.view(waiting, "flow")).toMatchObject({ account: null, sameAccountAs: [], setup: { pending: true, login: "flow", loggedIn: false } });
		expect(profiles.view(waiting).accountAlias).toBeUndefined();
		expect(profiles.view(kept).sameAccountAs).toEqual([]);
		expect(profiles.ownerModelNames().has(model)).toBe(false);
		expect(profiles.canLaunch(`acp-${agent}`, made.id)).toBe(false);
		expect(() => profiles.launch(made.id)).toThrow(/signing in/);
		expect(profiles.quotaCommand(made.id)).toMatchObject({ error: "auth" });

		writeIdentity(dir, agent, "current@example.test");
		profiles.settle(made.id);
		expect(profiles.ownerModelNames().get(model)).toBe("current@example.test");
		// A save prepared before login must not put the pending name back.
		profiles.set([kept, { ...waiting, maxConcurrent: 2 }]);
		const signed = profiles.get(made.id)!;
		expect(profiles.view(signed)).toMatchObject({ label: "current@example.test", account: { email: "current@example.test" }, maxConcurrent: 2 });
		expect(signed.pendingSince).toBeUndefined();
		writeIdentity(profiles.configDir(kept), agent, "current@example.test");
		expect(profiles.view(kept)).toMatchObject({ label: "Work", sameAccountAs: [made.id] });
		expect(profiles.view(signed).sameAccountAs).toEqual([kept.id]);
		const identities = spyOn(profiles, "account");
		try {
			expect(profiles.views().every(v => !v.account && !v.sameAccountAs.length)).toBe(true);
			expect(identities).not.toHaveBeenCalled();
			expect(profiles.views(() => undefined).map(v => v.sameAccountAs)).toEqual([[made.id], [kept.id]]);
			expect(identities).toHaveBeenCalledTimes(2);
		} finally { identities.mockRestore(); }
		expect(profiles.account(gone)?.email).toBe("old@example.test");
	});

	test("a pending name saved by an older server is safe before the first refresh, without overwriting a manual name", () => {
		const { profiles, db } = setup();
		const p = profiles.addPending("claude");
		db.query("UPDATE settings SET data = ? WHERE key = 'acp_profiles'").run(JSON.stringify([{ ...p, label: "deleted@example.test" }]));
		expect(profiles.get(p.id)?.label).toBe("Claude 1");
		expect(profiles.addPending("claude").label).toBe("Claude 1");
		profiles.set([{ ...p, label: "Work", autoLabel: false }]);
		writeIdentity(profiles.configDir(p), p.agent, "new@example.test");
		expect(profiles.addPending("claude").label).toBe("Work");
		profiles.settle(p.id);
		expect(profiles.get(p.id)?.label).toBe("Work");
	});
});

describe("POST /acp/profiles/add", () => {
	test("taps in a row, even at once, leave one account; the running sign-in is handed back", async () => {
		const { buildApp } = await import("../src/app.ts");
		const dir = join(root, `app-${n++}`);
		const bin = join(dir, "bin");
		mkdirSync(bin, { recursive: true });
		const fake = join(import.meta.dir, "fixtures", "fake-acp-agent.ts");
		writeFileSync(join(bin, "claude-agent-acp"), `#!/bin/sh\nexec bun ${JSON.stringify(fake)} "$@"\n`, { mode: 0o755 });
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

			// A refresh, cancellation and resumed first login all see the same neutral name, even with CLI metadata.
			const folder = join(dir, "acp-profiles", "claude-1");
			writeIdentity(folder, "claude", "old@example.test");
			const waiting = { label: "Claude 1", account: null, setup: { pending: true, loggedIn: false } };
			expect((await call("GET", "/acp/profiles")).json.profiles[0]).toMatchObject(waiting);
			expect((await call("GET", "/acp/usage")).json.quotas).toEqual([]);
			expect((await call("GET", "/models?provider=acp-claude")).json.models).toEqual([]);
			expect((await call("DELETE", `/acp/logins/${login.json.id}`)).json.status).toBe("cancelled");
			expect((await call("POST", "/acp/profiles/add", { agent: "claude" })).json.profiles[0]).toMatchObject(waiting);
			let retry = await call("POST", "/acp/profiles/claude-1/login");
			for (let i = 0; retry.status === 409 && i < 50; i++) {
				await Bun.sleep(10);
				retry = await call("POST", "/acp/profiles/claude-1/login");
			}
			expect(retry.status).toBe(200);
			expect(retry.json.id).not.toBe(login.json.id);
			writeIdentity(folder, "claude", "new@example.test");
			const path = `/acp/logins/${retry.json.id}`;
			let state = await call("POST", `${path}/answer`, { code: "good-code" });
			for (let i = 0; i < 200 && state.json.status === "running"; i++) {
				await Bun.sleep(10);
				state = await call("GET", path);
			}
			expect(state.json.status).toBe("done");
			// No intervening profile read or model probe is needed to publish the new name.
			expect((await call("GET", "/models?provider=acp-claude")).json.models).toContainEqual(expect.objectContaining({ id: "claude-1", name: "new@example.test" }));
			expect((await call("GET", "/acp/profiles")).json.profiles[0]).toMatchObject({ label: "new@example.test", setup: { loggedIn: true } });
		} finally {
			await app.close();
		}
	});
});
