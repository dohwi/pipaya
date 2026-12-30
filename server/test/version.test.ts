import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { compareVersions, SelfUpdater, type Run } from "../src/self-update.ts";
import { parseVersion } from "../src/shared/version.ts";
import { MIN_CLIENT_PROTOCOL, PROTOCOL_VERSION, SERVER_VERSION } from "../src/version.ts";

const TOKEN = "version-test-token-0123456789";
const auth = { authorization: `Bearer ${TOKEN}` };
const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const NEXT_VERSION = "99.0.0-canary.10";

test("canary ordering uses numeric run numbers and puts stable first at the same base", () => {
	expect(compareVersions("1.2.3-canary.10", "1.2.3-canary.9")).toBe(1);
	expect(compareVersions("1.2.3-canary.10", "1.2.3")).toBe(-1);
	expect(compareVersions("1.2.3-canary.", "1.2.3")).toBeNull();
});

test("beta builds sort below canary builds of the same base, and both below stable", () => {
	expect(compareVersions("1.2.3-beta.10", "1.2.3-beta.9")).toBe(1);
	expect(compareVersions("1.2.3-beta.1", "1.2.3-beta.1")).toBe(0);
	expect(compareVersions("1.2.3-beta.1", "1.2.3-canary.0")).toBe(-1);
	expect(compareVersions("1.2.3-canary.0", "1.2.3-beta.999")).toBe(1);
	expect(compareVersions("1.2.3-beta.9", "1.2.3")).toBe(-1);
	expect(compareVersions("1.2.3", "1.2.3-canary.9")).toBe(1);
	// The base version still outranks the channel: a new base beats any run of the old one.
	expect(compareVersions("1.2.4-beta.1", "1.2.3-canary.9")).toBe(1);
	expect(compareVersions("1.2.3-canary.9", "1.2.4-beta.1")).toBe(-1);
	// The public parse format is unchanged: numbers only, the run last, no channel name.
	expect(parseVersion("1.2.3-beta.2")).toEqual([1, 2, 3, 2]);
	expect(parseVersion("1.2.3-canary.2")).toEqual([1, 2, 3, 2]);
	expect(parseVersion("1.2.3")).toEqual([1, 2, 3]);
});

test("malformed prerelease versions are unreadable rather than guessed", () => {
	for (const bad of ["1.2.3-beta", "1.2.3-beta.", "1.2.3-beta.01", "1.2.3-beta.-1", "1.2.3-alpha.1", "1.2.3-Beta.1", "1.2.3-canary.01", "1.2.3-beta.1-canary.2", "1.2.3.4-beta.1", "v1.2.3-beta.1", "1.2.3-beta.9007199254740992"]) {
		expect(parseVersion(bad)).toBeNull();
		expect(compareVersions(bad, "1.2.3")).toBeNull();
		expect(compareVersions("1.2.3", bad)).toBeNull();
	}
});
/** Tip of the release branch in the fake remote, ahead of the release commit. */
const TIP = "c".repeat(40);

describe("version handshake", () => {
	let app: App;
	let dir: string;
	let base: string;
	let installs = 0;
	let restarts = 0;
	let running = 0;
	const fetched = NEW;

	/** A fake git: HEAD is OLD (until reset), the remote tip is `fetched`. */
	let head = OLD;
	const run: Run = async (cmd) => {
		const [, ...a] = cmd;
		const key = a.join(" ");
		if (key.startsWith("symbolic-ref")) return { code: 0, out: "main" };
		if (key === "rev-parse HEAD") return { code: 0, out: head };
		// The release branch is `main`, and the release commit is its tip: the tag names code that came through the branch.
		if (key === "ls-remote --symref origin HEAD") return { code: 0, out: `ref: refs/heads/main\tHEAD\n${fetched}\tHEAD` };
		if (key === "ls-remote origin refs/heads/main") return { code: 0, out: `${fetched}\trefs/heads/main` };
		if (key.startsWith("ls-remote")) return { code: 0, out: `${fetched}\trefs/tags/latest` };
		if (key.startsWith("fetch")) return { code: 0, out: "" };
		if (key === `show ${fetched}:server/package.json`) return { code: 0, out: JSON.stringify({ version: NEXT_VERSION }) };
		if (key.startsWith("diff")) return { code: 0, out: "server/bun.lock" };
		if (key.startsWith("reset")) {
			head = a[a.length - 1]!;
			return { code: 0, out: "" };
		}
		return { code: 1, out: "unexpected" };
	};

	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "pipaya-version-"));
		const root = join(dir, "repo");
		mkdirSync(join(root, ".git"), { recursive: true });
		mkdirSync(join(root, "server", "src"), { recursive: true });
		writeFileSync(join(root, "server", "src", "index.ts"), "");
		const cfg: Config = { host: "127.0.0.1", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: TOKEN, workspaceRoot: join(dir, "ws"), logLevel: "silent" };
		app = await buildApp(cfg, {
			selfUpdate: {
				root,
				serverDir: join(root, "server"),
				env: { PIPAYA_SELF_UPDATE: "1" },
				run,
				install: async () => (installs++, true),
				restart: () => void restarts++,
				running: () => running,
				cacheMs: 0,
			},
		});
		const addr = await app.server.listen({ host: "127.0.0.1", port: 0 });
		base = addr.replace("0.0.0.0", "127.0.0.1");
	});
	afterAll(async () => {
		await app.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const call = async (method: string, path: string, headers: Record<string, string> = auth, body?: unknown) => {
		const res = await fetch(base + path, { method, headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
		const text = await res.text();
		return { status: res.status, json: text ? JSON.parse(text) : undefined };
	};

	test("/health tells anyone the versions, with and without a token", async () => {
		for (const headers of [{}, auth]) {
			const { json } = await call("GET", "/health", headers);
			expect(json.version).toBe(SERVER_VERSION);
			expect(json.canary).toBe(SERVER_VERSION.includes("-canary."));
			expect(json.protocol).toBe(PROTOCOL_VERSION);
			expect(json.minClientProtocol).toBe(MIN_CLIENT_PROTOCOL);
		}
	});

	test("the protocol constants are consistent", () => {
		expect(Number.isInteger(PROTOCOL_VERSION)).toBe(true);
		expect(MIN_CLIENT_PROTOCOL).toBeLessThanOrEqual(PROTOCOL_VERSION);
	});

	test("a client that declares nothing, or a current protocol, is served", async () => {
		expect((await call("GET", "/tools")).status).toBe(200);
		expect((await call("GET", "/tools", { ...auth, "x-pipaya-protocol": String(PROTOCOL_VERSION) })).status).toBe(200);
	});

	test("a client below the minimum gets 426 with a reason, even with a good token", async () => {
		const r = await call("GET", "/tools", { ...auth, "x-pipaya-protocol": String(MIN_CLIENT_PROTOCOL - 1) });
		expect(r.status).toBe(426);
		expect(r.json.error.code).toBe("client_too_old");
		const q = await call("GET", `/events/types?protocol=${MIN_CLIENT_PROTOCOL - 1}`);
		expect(q.status).toBe(426);
	});

	test("an unreadable protocol value is ignored rather than trusted", async () => {
		expect((await call("GET", "/tools", { ...auth, "x-pipaya-protocol": "abc" })).status).toBe(200);
	});

	test("/health stays reachable for an old client, so it can read the versions and explain itself", async () => {
		const r = await call("GET", "/health", { "x-pipaya-protocol": "0" });
		expect(r.status).toBe(200);
	});

	test("the WebSocket hello carries the versions", async () => {
		const ws = new WebSocket(`${base.replace("http", "ws")}/ws?token=${TOKEN}`);
		const hello = await new Promise<any>((resolve, reject) => {
			ws.onmessage = (m) => resolve(JSON.parse(String(m.data)));
			ws.onerror = reject;
		});
		ws.close();
		expect(hello).toMatchObject({ type: "hello", version: SERVER_VERSION, protocol: PROTOCOL_VERSION, minClientProtocol: MIN_CLIENT_PROTOCOL });
	});

	describe("server self-update", () => {
		test("reports a newer commit on the tracked branch", async () => {
			const r = await call("GET", "/server/update");
			expect(r.status).toBe(200);
			expect(r.json).toMatchObject({ managed: true, ref: "main", current: OLD, latest: NEW, available: true });
		});

		test("needs the token", async () => {
			expect((await call("GET", "/server/update", {})).status).toBe(401);
			expect((await call("POST", "/server/update", {}, {})).status).toBe(401);
			expect((await call("DELETE", "/server/update", {})).status).toBe(401);
		});

		test("a paired device may not update or cancel the server update", async () => {
			const code = (await call("POST", "/pairing", auth, {})).json.code;
			const redeemed = await call("POST", "/pairing/redeem", {}, { code, name: "phone" });
			const device = redeemed.json.token as string;
			expect((await call("POST", "/server/update", { authorization: `Bearer ${device}` }, {})).status).toBe(403);
			expect((await call("DELETE", "/server/update", { authorization: `Bearer ${device}` })).status).toBe(403);
		});

		test("refuses while a session is running, unless forced or queued", async () => {
			running = 1;
			const r = await call("POST", "/server/update", auth, {});
			expect(r.status).toBe(409);
			expect(r.json.error.code).toBe("sessions_running");
			expect(restarts).toBe(0);
			expect(head).toBe(OLD);
			running = 0;
		});

		test("queues while sessions are running when queue is true, and can be cancelled", async () => {
			running = 2;
			const q = await call("POST", "/server/update", auth, { queue: true });
			expect(q.status).toBe(200);
			expect(q.json).toMatchObject({ ok: true, from: OLD, to: NEW, restarting: false, pending: true, runningSessions: 2 });
			expect(restarts).toBe(0);
			expect(head).toBe(OLD);

			const st = await call("GET", "/server/update");
			expect(st.status).toBe(200);
			expect(st.json).toMatchObject({ available: true, pending: true, runningSessions: 2 });

			// Idempotent repeat press while still pending
			const q2 = await call("POST", "/server/update", auth, { queue: true });
			expect(q2.status).toBe(200);
			expect(q2.json).toMatchObject({ ok: true, restarting: false, pending: true, runningSessions: 2 });

			const c1 = await call("DELETE", "/server/update");
			expect(c1.status).toBe(200);
			expect(c1.json).toEqual({ ok: true, cancelled: true });

			const c2 = await call("DELETE", "/server/update");
			expect(c2.status).toBe(200);
			expect(c2.json).toEqual({ ok: true, cancelled: false });

			const stAfter = await call("GET", "/server/update");
			expect(stAfter.json).toMatchObject({ pending: false, runningSessions: 2 });
			running = 0;
		});

		test("moves to the new commit, reinstalls and restarts", async () => {
			const r = await call("POST", "/server/update", auth, {});
			expect(r.status).toBe(200);
			expect(r.json).toMatchObject({ ok: true, from: OLD, to: NEW, restarting: true, fromVersion: SERVER_VERSION, toVersion: NEXT_VERSION });
			expect(head).toBe(NEW);
			expect(installs).toBe(1);
			expect(restarts).toBe(1);
		});

		test("says so when there is nothing newer", async () => {
			const r = await call("POST", "/server/update", auth, {});
			expect(r.status).toBe(409);
			expect(r.json.error.code).toBe("up_to_date");
		});
	});
});

describe("SelfUpdater", () => {
	const make = (over: Partial<ConstructorParameters<typeof SelfUpdater>[0]> = {}) => {
		const dir = mkdtempSync(join(tmpdir(), "pipaya-su-"));
		mkdirSync(join(dir, ".git"));
		mkdirSync(join(dir, "server", "src"), { recursive: true });
		writeFileSync(join(dir, "server", "src", "index.ts"), "");
		return { dir, u: new SelfUpdater({ root: dir, serverDir: join(dir, "server"), cacheMs: 0, ...over }) };
	};
	const fine: Run = async (cmd) => {
		const k = cmd.slice(1).join(" ");
		if (k.startsWith("symbolic-ref")) return { code: 0, out: "main" };
		if (k === "rev-parse HEAD") return { code: 0, out: OLD };
		// The release branch is `main`; TIP is ahead of the release, which lies on its history (`merge-base` answers 0 below).
		if (k === "ls-remote --symref origin HEAD") return { code: 0, out: `ref: refs/heads/main\tHEAD\n${TIP}\tHEAD` };
		if (k === "ls-remote origin refs/heads/main") return { code: 0, out: `${TIP}\trefs/heads/main` };
		if (k.startsWith("ls-remote")) return { code: 0, out: `${NEW}\trefs/tags/latest` };
		if (k === `show ${NEW}:server/package.json`) return { code: 0, out: JSON.stringify({ version: NEXT_VERSION }) };
		if (k.startsWith("diff")) return { code: 0, out: "server/bun.lock" };
		return { code: 0, out: "" };
	};

	test("is off when nothing would bring the process back", async () => {
		const { dir, u } = make({ env: {}, run: fine });
		expect((await u.status()).reason).toBe("unmanaged");
		await expect(u.apply()).rejects.toMatchObject({ code: "update_unavailable" });
		rmSync(dir, { recursive: true, force: true });
	});

	test("recognises systemd and launchd by the environment they set", async () => {
		for (const env of [{ INVOCATION_ID: "x" }, { XPC_SERVICE_NAME: "app.pipaya.server" }]) {
			const { dir, u } = make({ env, run: fine });
			expect((await u.status()).managed).toBe(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("PIPAYA_SELF_UPDATE=0 wins over a supervisor", async () => {
		const { dir, u } = make({ env: { INVOCATION_ID: "x", PIPAYA_SELF_UPDATE: "0" }, run: fine });
		expect((await u.status()).reason).toBe("disabled");
		rmSync(dir, { recursive: true, force: true });
	});

	test("names the versions, not only the commits, and reads the new one without checking it out", async () => {
		const calls: string[] = [];
		const run: Run = async (cmd, cwd, t) => {
			const k = cmd.slice(1).join(" ");
			calls.push(k);
			if (k.startsWith("fetch")) return { code: 0, out: "" };
			if (k === `show ${NEW}:server/package.json`) return { code: 0, out: JSON.stringify({ name: "pipaya-server", version: "0.5.0" }) };
			return fine(cmd, cwd, t);
		};
		const { dir, u } = make({ env: { PIPAYA_SELF_UPDATE: "1" }, run, version: "0.4.9" });
		expect(await u.status()).toMatchObject({ managed: true, available: true, currentVersion: "0.4.9", latestVersion: "0.5.0", current: OLD, latest: NEW });
		expect(calls.some((c) => c.startsWith("reset") || c.startsWith("checkout"))).toBe(false); // the tree stays as it is
		await u.status();
		expect(calls.filter((c) => c.startsWith("fetch")).length).toBe(1); // each release commit is read once
		rmSync(dir, { recursive: true, force: true });
	});

	test("compareVersions compares semver triples numerically and rejects invalid input", () => {
		expect(compareVersions("0.10.6", "0.10.5")).toBe(1);
		expect(compareVersions("0.10.0", "0.9.9")).toBe(1);
		expect(compareVersions("1.0.0", "0.10.9")).toBe(1);
		expect(compareVersions("0.10.5", "0.10.5")).toBe(0);
		expect(compareVersions("0.10.4", "0.10.5")).toBe(-1);
		expect(compareVersions("0.9.9", "0.10.0")).toBe(-1);
		for (const bad of [null, undefined, "", "0.10", "v0.10.5", "0.10.5-beta", "latest"]) {
			expect(compareVersions(bad, "0.10.5")).toBeNull();
			expect(compareVersions("0.10.5", bad)).toBeNull();
		}
	});

	test("same or older version on a different commit is not offered as an update", async () => {
		for (const latestVer of ["0.10.5", "0.10.4", "0.9.9"]) {
			const run: Run = async (cmd, cwd, t) => {
				const k = cmd.slice(1).join(" ");
				if (k === `show ${NEW}:server/package.json`) return { code: 0, out: JSON.stringify({ version: latestVer }) };
				return fine(cmd, cwd, t);
			};
			const { dir, u } = make({ env: { PIPAYA_SELF_UPDATE: "1" }, run, version: "0.10.5", install: async () => true, restart: () => {} });
			expect(await u.status()).toMatchObject({ managed: true, available: false, currentVersion: "0.10.5", latestVersion: latestVer, current: OLD, latest: NEW });
			await expect(u.apply()).rejects.toMatchObject({ status: 409, code: "up_to_date" });
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a commit whose version is missing or invalid is not offered as an update", async () => {
		const broken: ((k: string) => { code: number; out: string } | null)[] = [
			(k) => (k.startsWith("show") ? { code: 128, out: "bad object" } : null),
			(k) => (k.startsWith("show") ? { code: 0, out: "{not json" } : null),
			(k) => (k.startsWith("show") ? { code: 0, out: JSON.stringify({ version: "latest" }) } : null), // not x.y.z
			(k) => (k.startsWith("show") ? { code: 0, out: JSON.stringify({ version: "1.2.3; echo hi" }) } : null),
		];
		for (const b of broken) {
			const run: Run = async (cmd, cwd, t) => b(cmd.slice(1).join(" ")) ?? fine(cmd, cwd, t);
			const { dir, u } = make({ env: { PIPAYA_SELF_UPDATE: "1" }, run, version: "0.4.9" });
			expect(await u.status()).toMatchObject({ managed: true, available: false, currentVersion: "0.4.9", latestVersion: null });
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a fetch failure while reading the release version reports fetch_failed and retries next time", async () => {
		let failFetch = true;
		const run: Run = async (cmd, cwd, t) => {
			const k = cmd.slice(1).join(" ");
			if (k.startsWith("fetch") && failFetch) return { code: 128, out: "unable to access" };
			if (k === `show ${NEW}:server/package.json`) return { code: 0, out: JSON.stringify({ version: "0.10.0" }) };
			return fine(cmd, cwd, t);
		};
		const { dir, u } = make({ env: { PIPAYA_SELF_UPDATE: "1" }, run, version: "0.9.9" });
		expect(await u.status()).toMatchObject({ managed: false, reason: "fetch_failed", available: false, current: OLD, latest: NEW, latestVersion: null });
		failFetch = false;
		expect(await u.status(true)).toMatchObject({ managed: true, available: true, currentVersion: "0.9.9", latestVersion: "0.10.0" });
		rmSync(dir, { recursive: true, force: true });
	});

	test("nothing is downloaded to name a version when the server is already current", async () => {
		const calls: string[] = [];
		const run: Run = async (cmd, cwd, t) => {
			calls.push(cmd.slice(1).join(" "));
			return cmd[1] === "ls-remote" ? { code: 0, out: `${OLD}\trefs/tags/latest` } : fine(cmd, cwd, t);
		};
		const { dir, u } = make({ env: { PIPAYA_SELF_UPDATE: "1" }, run, version: "0.4.9" });
		expect(await u.status()).toMatchObject({ available: false, currentVersion: "0.4.9", latestVersion: "0.4.9" });
		expect(calls.some((c) => c.startsWith("fetch"))).toBe(false);
		rmSync(dir, { recursive: true, force: true });
	});

	test("an update reports the versions it moved between", async () => {
		const run: Run = async (cmd, cwd, t) => {
			const k = cmd.slice(1).join(" ");
			if (k === `show ${NEW}:server/package.json`) return { code: 0, out: JSON.stringify({ version: "0.5.0" }) };
			return fine(cmd, cwd, t);
		};
		const { dir, u } = make({ env: { PIPAYA_SELF_UPDATE: "1" }, run, version: "0.4.9", install: async () => true, restart: () => {} });
		expect(await u.apply()).toEqual({ from: OLD, to: NEW, fromVersion: "0.4.9", toVersion: "0.5.0", pending: false, runningSessions: 0 });
		rmSync(dir, { recursive: true, force: true });
	});

	test("a canary source install follows a moved tag even at the same base version", async () => {
		const run: Run = async (cmd, cwd, timeout) => {
			if (cmd.at(-1) === "refs/tags/canary") return { code: 0, out: `${NEW}\trefs/tags/canary` };
			if (cmd[1] === "show") return { code: 0, out: JSON.stringify({ version: "1.2.3" }) };
			return fine(cmd, cwd, timeout);
		};
		const { dir, u } = make({ env: { PIPAYA_SELF_UPDATE: "1", PIPAYA_RELEASE_TAG: "canary" }, run, version: "1.2.3" });
		try {
			expect(u.isCanary).toBe(true);
			expect(await u.status()).toMatchObject({ available: true, current: OLD, latest: NEW });
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});

	test("canary display versions follow the two commit IDs without affecting the update decision", async () => {
		const run: Run = async (cmd, cwd, timeout) => {
			if (cmd.includes("refs/tags/server-build/*")) return { code: 0, out: [
				`${NEW}\trefs/tags/canary`, `${OLD}\trefs/tags/server-build/1.2.3-canary.5`,
				`${NEW}\trefs/tags/server-build/1.2.3-canary.7`, `${OLD}\trefs/tags/server-build/1.2.3-canary.4`,
				`${OLD}\trefs/tags/server-build/9.9.9-canary.9`, `${TIP}\trefs/tags/server-build/1.2.3-canary.8`,
			].join("\n") };
			if (cmd[1] === "show") return { code: 0, out: JSON.stringify({ version: "1.2.3" }) };
			return fine(cmd, cwd, timeout);
		};
		const { dir, u } = make({ env: { PIPAYA_SELF_UPDATE: "1", PIPAYA_RELEASE_TAG: "canary" }, run, version: "1.2.3" });
		try {
			expect(await u.status()).toMatchObject({ available: true, currentVersion: "1.2.3-canary.5", latestVersion: "1.2.3-canary.7" });
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});

	test("a fork can follow its own release tag and launchd label", async () => {
		const asked: string[] = [];
		const recording: Run = async (cmd, cwd, t) => {
			if (cmd[1] === "ls-remote") {
				asked.push(cmd[cmd.length - 1]!);
				return { code: 0, out: `${NEW}\t${cmd[cmd.length - 1]}` }; // the remote answers for whichever tag was asked
			}
			return fine(cmd, cwd, t);
		};
		const forked = make({ env: { XPC_SERVICE_NAME: "org.fork.server", PIPAYA_LAUNCHD_LABEL: "org.fork.server", PIPAYA_RELEASE_TAG: "stable" }, run: recording });
		expect((await forked.u.status()).managed).toBe(true);
		expect(asked).toEqual(["refs/tags/stable"]);
		const stock = make({ env: { XPC_SERVICE_NAME: "org.fork.server" }, run: recording });
		expect((await stock.u.status()).reason).toBe("unmanaged"); // another label is not ours unless told so
		const odd = make({ env: { INVOCATION_ID: "x", PIPAYA_RELEASE_TAG: "a b;rm" }, run: recording });
		await odd.u.status();
		expect(asked.at(-1)).toBe("refs/tags/latest"); // a malformed tag is ignored, never passed to git
		for (const x of [forked, stock, odd]) rmSync(x.dir, { recursive: true, force: true });
	});

	test("a detached HEAD (a pinned tag or commit) is never moved", async () => {
		const detached: Run = async (cmd) => (cmd[1] === "symbolic-ref" ? { code: 1, out: "" } : fine(cmd, "", 0));
		const { dir, u } = make({ env: { PIPAYA_SELF_UPDATE: "1" }, run: detached });
		expect((await u.status()).reason).toBe("detached");
		rmSync(dir, { recursive: true, force: true });
	});

	test("a directory without .git is reported as such", async () => {
		const { dir, u } = make({ env: { PIPAYA_SELF_UPDATE: "1" }, run: fine });
		rmSync(join(dir, ".git"), { recursive: true });
		expect((await u.status()).reason).toBe("not_git");
		rmSync(dir, { recursive: true, force: true });
	});

	test("an unreachable remote is a soft failure, not an exception", async () => {
		const offline: Run = async (cmd) => (cmd[1] === "ls-remote" ? { code: 128, out: "unable to access" } : fine(cmd, "", 0));
		const { dir, u } = make({ env: { PIPAYA_SELF_UPDATE: "1" }, run: offline });
		expect(await u.status()).toMatchObject({ managed: false, reason: "fetch_failed", current: OLD });
		rmSync(dir, { recursive: true, force: true });
	});

	test("skips the dependency install when package.json and bun.lock did not change", async () => {
		let installs = 0;
		const same: Run = async (cmd, cwd, t) => (cmd[1] === "diff" ? { code: 0, out: "" } : fine(cmd, cwd, t));
		const { dir, u } = make({ env: { PIPAYA_SELF_UPDATE: "1" }, run: same, install: async () => (installs++, true), restart: () => {} });
		await u.apply();
		expect(installs).toBe(0);
		rmSync(dir, { recursive: true, force: true });
	});

	test("a failed install restores the previous commit and does not restart", async () => {
		const resets: string[] = [];
		const tracking: Run = async (cmd, cwd, t) => {
			if (cmd[1] === "reset") resets.push(cmd[cmd.length - 1]!);
			return fine(cmd, cwd, t);
		};
		let restarted = false;
		let installs = 0;
		const { dir, u } = make({ env: { PIPAYA_SELF_UPDATE: "1" }, run: tracking, install: async () => ++installs > 1, restart: () => (restarted = true) });
		await expect(u.apply()).rejects.toMatchObject({ status: 502, code: "update_failed" });
		expect(installs).toBe(2); // the new dependencies failed, the old ones were put back
		expect(resets).toEqual([NEW, OLD]);
		expect(restarted).toBe(false);
		rmSync(dir, { recursive: true, force: true });
	});

	test("a restore that fails is reported as such, not as a restored version", async () => {
		const broken: Run = async (cmd, cwd, t) => (cmd[1] === "reset" && cmd[cmd.length - 1] === OLD ? { code: 1, out: "boom" } : fine(cmd, cwd, t));
		const { dir, u } = make({ env: { PIPAYA_SELF_UPDATE: "1" }, run: broken, install: async () => false, restart: () => {} });
		await expect(u.apply()).rejects.toMatchObject({ status: 500, code: "update_restore_failed" });
		rmSync(dir, { recursive: true, force: true });
	});

	test("local changes in the checkout stop the update before anything is touched", async () => {
		const resets: string[] = [];
		const edited: Run = async (cmd, cwd, t) => {
			if (cmd[1] === "reset") resets.push(cmd[cmd.length - 1]!);
			return cmd[1] === "status" ? { code: 0, out: " M server/src/app.ts" } : fine(cmd, cwd, t);
		};
		const { dir, u } = make({ env: { PIPAYA_SELF_UPDATE: "1" }, run: edited, install: async () => true, restart: () => {} });
		await expect(u.apply()).rejects.toMatchObject({ status: 409, code: "dirty_checkout" });
		expect(resets).toEqual([]);
		rmSync(dir, { recursive: true, force: true });
	});

	describe("where the release comes from", () => {
		/** Runs an update against a fake git and records what was asked of it. */
		const attempt = async (answer: (key: string) => { code: number; out: string } | undefined, env: Record<string, string> = {}) => {
			const calls: string[] = [];
			let restarted = false;
			let installs = 0;
			const run: Run = async (cmd, cwd, t) => {
				const key = cmd.slice(1).join(" ");
				calls.push(key);
				return answer(key) ?? fine(cmd, cwd, t);
			};
			const { dir, u } = make({ env: { PIPAYA_SELF_UPDATE: "1", ...env }, run, install: async () => (installs++, true), restart: () => (restarted = true) });
			const result = await u.apply().then((v) => ({ ok: v }), (e) => ({ error: e as { status: number; code: string } }));
			rmSync(dir, { recursive: true, force: true });
			return { result, calls, restarted, installs, moved: calls.filter((c) => c.startsWith("reset")) };
		};

		test("a release on the branch is installed after a small slice of history", async () => {
			const r = await attempt(() => undefined);
			expect(r.result).toMatchObject({ ok: { from: OLD, to: NEW } });
			expect(r.restarted).toBe(true);
			expect(r.calls).toContain(`merge-base --is-ancestor ${NEW} ${TIP}`);
			expect(r.calls).toContain(`fetch --quiet --depth 64 origin ${TIP}`);
			expect(r.calls.some((c) => c.includes("--unshallow") || c.includes("--depth 512"))).toBe(false); // no more than needed
		});

		test("a release that is the tip of the branch needs no history at all", async () => {
			const r = await attempt((k) => (k === "ls-remote origin refs/heads/main" ? { code: 0, out: `${NEW}\trefs/heads/main` } : undefined));
			expect(r.result).toMatchObject({ ok: { to: NEW } });
			expect(r.calls.some((c) => c.startsWith("merge-base"))).toBe(false);
		});

		test("an older release is found by reaching further back", async () => {
			let depth = 0;
			const r = await attempt((k) => {
				const m = /^fetch --quiet --depth (\d+) origin c+$/.exec(k);
				if (m) depth = Number(m[1]);
				if (k.startsWith("merge-base")) return { code: depth >= 512 ? 0 : 1, out: "" };
				return undefined;
			});
			expect(r.result).toMatchObject({ ok: { to: NEW } });
			expect(r.calls.filter((c) => c.startsWith("merge-base")).length).toBe(2);
			expect(r.calls.some((c) => c.includes("--unshallow"))).toBe(false);
		});

		test("a tag moved to a commit that is not on the branch is refused and nothing is touched", async () => {
			const r = await attempt((k) => {
				if (k.startsWith("merge-base")) return { code: 1, out: "" };
				if (k === "rev-parse --is-shallow-repository") return { code: 0, out: "true" };
				return undefined;
			});
			expect(r.result).toMatchObject({ error: { status: 409, code: "update_untrusted" } });
			expect(r.moved).toEqual([]); // the working tree was never reset
			expect(r.installs).toBe(0);
			expect(r.restarted).toBe(false);
			// it said no only after the whole history had been looked at
			expect(r.calls).toContain("fetch --quiet --unshallow origin");
			expect(r.calls.filter((c) => c.startsWith("merge-base")).length).toBe(3);
		});

		test("a full clone is not fetched again to say no", async () => {
			const r = await attempt((k) => {
				if (k.startsWith("merge-base")) return { code: 1, out: "" };
				if (k === "rev-parse --is-shallow-repository") return { code: 0, out: "false" };
				return undefined;
			});
			expect(r.result).toMatchObject({ error: { code: "update_untrusted" } });
			expect(r.calls.some((c) => c.includes("--unshallow"))).toBe(false);
		});

		test("when the branch cannot be asked, the update is not applied (and not called untrusted)", async () => {
			for (const broken of [
				(k: string) => (k === "ls-remote --symref origin HEAD" ? { code: 128, out: "unable to access" } : undefined), // no default branch
				(k: string) => (k === "ls-remote --symref origin HEAD" ? { code: 0, out: `${TIP}\tHEAD` } : undefined), // a remote that names none
				(k: string) => (k === "ls-remote origin refs/heads/main" ? { code: 0, out: "" } : undefined), // the branch is gone
				(k: string) => (k.startsWith("fetch --quiet --depth 64") ? { code: 128, out: "timeout" } : undefined), // its history cannot be fetched
				(k: string) => (k.startsWith("merge-base") ? { code: 1, out: "" } : k === "rev-parse --is-shallow-repository" ? { code: 0, out: "true" } : k.includes("--unshallow") ? { code: 128, out: "x" } : undefined),
			]) {
				const r = await attempt(broken);
				expect(r.result).toMatchObject({ error: { status: 502, code: "update_unverified" } });
				expect(r.moved).toEqual([]);
				expect(r.restarted).toBe(false);
			}
		});

		test("Canary verifies dev on existing installations, never falling back to main", async () => {
			const tag = { PIPAYA_RELEASE_TAG: "canary" };
			const answer = (k: string) => k === "ls-remote --tags origin refs/tags/server-build/* refs/tags/canary" ? { code: 0, out: `${NEW}\trefs/tags/canary` } : undefined;
			const missing = await attempt(answer, tag);
			expect(missing.result).toMatchObject({ error: { code: "update_unverified" } });
			expect(missing.moved).toEqual([]);
			for (const branch of ["dev", "custom"]) {
				const lookup = `ls-remote origin refs/heads/${branch}`;
				const r = await attempt(k => k === lookup ? { code: 0, out: `${TIP}\trefs/heads/${branch}` } : answer(k),
					{ ...tag, PIPAYA_RELEASE_BRANCH: branch === "dev" ? "" : branch });
				expect(r.result).toMatchObject({ ok: { to: NEW } });
				expect(r.calls).toContain(lookup);
				expect(r.calls).not.toContain("ls-remote --symref origin HEAD");
			}
		});

		test("a fork names the branch its releases are cut from", async () => {
			const r = await attempt((k) => (k === "ls-remote origin refs/heads/release" ? { code: 0, out: `${TIP}\trefs/heads/release` } : undefined), { PIPAYA_RELEASE_BRANCH: "release" });
			expect(r.result).toMatchObject({ ok: { to: NEW } });
			expect(r.calls).not.toContain("ls-remote --symref origin HEAD"); // told, so the remote is not asked for its default
		});

		test("a branch name that is no branch name is never passed to git", async () => {
			for (const bad of ["a b;rm -rf", "--upload-pack=x", "-x"]) {
				const r = await attempt(() => undefined, { PIPAYA_RELEASE_BRANCH: bad });
				expect(r.result).toMatchObject({ error: { code: "update_unverified" } });
				expect(r.calls.some((c) => c.includes(bad))).toBe(false);
			}
		});

		test("looking for an update asks nothing about the branch: only applying one does", async () => {
			const calls: string[] = [];
			const run: Run = async (cmd, cwd, t) => (calls.push(cmd.slice(1).join(" ")), fine(cmd, cwd, t));
			const { dir, u } = make({ env: { PIPAYA_SELF_UPDATE: "1" }, run });
			expect((await u.status()).available).toBe(true);
			expect(calls.some((c) => c.includes("refs/heads") || c.includes("--symref") || c.startsWith("merge-base"))).toBe(false);
			rmSync(dir, { recursive: true, force: true });
		});
	});

	test("two updates at once: the second is turned away", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const slow: Run = async (cmd, cwd, t) => (cmd[1] === "reset" ? (await gate, fine(cmd, cwd, t)) : fine(cmd, cwd, t));
		const { dir, u } = make({ env: { PIPAYA_SELF_UPDATE: "1" }, run: slow, install: async () => true });
		const first = u.apply();
		await Bun.sleep(20);
		await expect(u.apply()).rejects.toMatchObject({ code: "update_in_progress" });
		release();
		await first;
		rmSync(dir, { recursive: true, force: true });
	});

	describe("queued update while sessions are running", () => {
		test("applies automatically once the last running session finishes", async () => {
			let running = 2;
			let restarted = 0;
			let installs = 0;
			const events: string[] = [];
			const { dir, u } = make({
				env: { PIPAYA_SELF_UPDATE: "1" },
				run: fine,
				running: () => running,
				install: async () => (installs++, true),
				restart: () => void restarted++,
				onChange: (ev) => events.push(`${ev.phase}:${ev.runningSessions}`),
			});
			const res = await u.apply({ queue: true });
			expect(res).toMatchObject({ pending: true, runningSessions: 2 });
			expect(u.isPending).toBe(true);
			expect(restarted).toBe(0);

			// One session finishes, one still running: broadcast count update, do not restart yet.
			running = 1;
			u.onActivityChange();
			await Bun.sleep(20);
			expect(restarted).toBe(0);
			expect(u.isPending).toBe(true);

			// Last session finishes: automatically applies and restarts.
			running = 0;
			u.onActivityChange();
			await Bun.sleep(50);
			expect(restarted).toBe(1);
			expect(installs).toBe(1);
			expect(u.isPending).toBe(false);
			expect(events).toEqual(["pending:2", "pending:1", "updating:0", "restarting:0"]);
			rmSync(dir, { recursive: true, force: true });
		});

		test("force: true overrides a queued update and restarts immediately", async () => {
			let restarted = 0;
			const { dir, u } = make({
				env: { PIPAYA_SELF_UPDATE: "1" },
				run: fine,
				running: () => 2,
				install: async () => true,
				restart: () => void restarted++,
			});
			expect((await u.apply({ queue: true })).pending).toBe(true);
			expect(u.isPending).toBe(true);
			const forced = await u.apply({ force: true });
			expect(forced.pending).toBe(false);
			expect(u.isPending).toBe(false);
			expect(restarted).toBe(1);
			rmSync(dir, { recursive: true, force: true });
		});

		test("applies immediately if running sessions finish during fetch/provenance", async () => {
			let running = 1;
			let restarted = 0;
			const run: Run = async (cmd, cwd, t) => {
				if (cmd[1] === "fetch") running = 0;
				return fine(cmd, cwd, t);
			};
			const { dir, u } = make({
				env: { PIPAYA_SELF_UPDATE: "1" },
				run,
				running: () => running,
				install: async () => true,
				restart: () => void restarted++,
			});
			const res = await u.apply({ queue: true });
			expect(res.pending).toBe(false);
			expect(u.isPending).toBe(false);
			expect(restarted).toBe(1);
			rmSync(dir, { recursive: true, force: true });
		});

		test("refuses dirty checkout up front without queuing", async () => {
			const edited: Run = async (cmd, cwd, t) => (cmd[1] === "status" ? { code: 0, out: " M server/src/app.ts" } : fine(cmd, cwd, t));
			const { dir, u } = make({ env: { PIPAYA_SELF_UPDATE: "1" }, run: edited, running: () => 1, install: async () => true });
			await expect(u.apply({ queue: true })).rejects.toMatchObject({ status: 409, code: "dirty_checkout" });
			expect(u.isPending).toBe(false);
			rmSync(dir, { recursive: true, force: true });
		});

		test("clears pending and emits error when auto-apply fails later, and ignores throwing listeners", async () => {
			let running = 1;
			let dirty = false;
			const phases: string[] = [];
			const run: Run = async (cmd, cwd, t) => (dirty && cmd[1] === "status" ? { code: 0, out: " M x.ts" } : fine(cmd, cwd, t));
			const { dir, u } = make({
				env: { PIPAYA_SELF_UPDATE: "1" },
				run,
				running: () => running,
				install: async () => true,
				onChange: (ev) => {
					phases.push(`${ev.phase}:${ev.code ?? ""}`);
					throw new Error("listener boom");
				},
			});
			expect((await u.apply({ queue: true })).pending).toBe(true);
			dirty = true;
			running = 0;
			u.onActivityChange();
			await Bun.sleep(50);
			expect(u.isPending).toBe(false);
			expect(phases).toEqual(["pending:", "error:dirty_checkout"]);
			rmSync(dir, { recursive: true, force: true });
		});
	});
});
