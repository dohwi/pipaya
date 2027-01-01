import { MOCK } from "./fake-copilot.ts";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpBridge, acpBridgeBaseUrl, isAcpBridgePeer } from "../src/acp/bridge.ts";
import { EXTENSION_CALLER_HEADER } from "../src/auth-policy.ts";
import { AcpRpc, redactSecrets } from "../src/acp/rpc.ts";
import { allowOnce, askPermission, readsLinkedSkill, uniqueLabels } from "../src/acp/runtime.ts";
import { LEFT_TO_AGENT, QuestionManager } from "../src/questions.ts";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { CONTINUATION_PROMPT } from "../src/goals.ts";
import { GOAL_NOTE } from "../src/session-helpers.ts";
import type { Live } from "../src/session-types.ts";
import { ownerScheduledKey } from "../src/sessions.ts";
import type { SessionStore } from "../src/store.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream } from "./support/openai-upstream.ts";

/**
 * The whole path of an agent-CLI session through the app: profile → model acp-<agent>/<id> → session → prompt → the fake ACP
 * agent → events and stored messages, plus the guard rails (no scheduled runs, no compaction, admin-only profile edits).
 */
let app: App;
let dir: string;
let ws: string;
let bin: string;

const api = async (method: any, url: string, payload?: unknown, token = "test-token", headers: Record<string, string> = {}) => {
	const r = await app.server.inject({
		method,
		url,
		headers: { ...headers, authorization: `Bearer ${token}`, ...(payload !== undefined ? { "content-type": "application/json" } : {}) },
		...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
	});
	return { status: r.statusCode, json: r.body ? r.json() : undefined };
};

/** The stored transcript: the API wraps each message as `{ seq, role, message }`. */
const transcript = async (id: string) => ((await api("GET", `/sessions/${id}/messages`)).json.messages as any[]).map((m) => m.message);

/** A permission question is waiting on the session. */
async function asked(id: string) {
	for (let i = 0; i < 250; i++) {
		if (((await api("GET", `/questions?sessionId=${id}`)).json.questions ?? []).length) return;
		await Bun.sleep(20);
	}
	throw new Error("no question was asked");
}

async function untilIdle(id: string) {
	for (let i = 0; i < 500; i++) {
		if (!(await api("GET", `/sessions/${id}/status`)).json.running) return;
		await Bun.sleep(20);
	}
	throw new Error("never idle");
}

/** The marker a completed in-app login leaves in the profile's folder. */
const MARK = ".pipaya-login";

/** Poll a login until `done` holds: a framed CLI answers over several round trips, not at once. */
async function loginUntil(path: string, done: (s: any) => boolean, tries = 300) {
	let state = (await api("GET", path)).json;
	for (let i = 0; i < tries && !done(state); i++) { await Bun.sleep(10); state = (await api("GET", path)).json; }
	return state;
}

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-acp-"));
	ws = join(dir, "ws");
	bin = join(dir, "bin");
	mkdirSync(ws, { recursive: true });
	mkdirSync(bin, { recursive: true });
	// Stand-ins for the real adapters: the same fake ACP agent under each command name.
	const fake = join(import.meta.dir, "fixtures", "fake-acp-agent.ts");
	for (const name of ["claude-agent-acp", "codex-acp"]) {
		const target = join(bin, name);
		writeFileSync(target, `#!/bin/sh\nexec bun ${JSON.stringify(fake)} "$@"\n`);
		chmodSync(target, 0o755);
	}
	writeFileSync(join(bin, "copilot-mock.js"), MOCK);
	writeFileSync(join(bin, "copilot"), `#!/bin/sh
[ -n "$COPILOT_HOME" ] || exit 1
if [ "$*" = "--acp --stdio" ]; then exec bun ${JSON.stringify(fake)} "$@"; fi
[ "$*" = "--headless --no-auto-update --stdio" ] || exit 2
[ "$PWD" = "$COPILOT_HOME" ] && [ "$GH_CONFIG_DIR" = "$PWD/gh" ] || exit 3
echo login >> .fake-log
exec bun ${JSON.stringify(join(bin, "copilot-mock.js"))}
`, { mode: 0o755 });
	copyFileSync(fake, join(bin, "fake.ts"));
	const cfg: Config = { host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "test-token", workspaceRoot: ws, logLevel: "silent" };
	const extension = join(dir, "bridge-policy.js");
	writeFileSync(extension, `export default (pi) => {
		pi.registerCommand("local", { handler: () => "local extension expansion" });
		pi.on("input", e => e.text === "pending input hook" ? new Promise(() => {}) : e.text.startsWith("/cli-echo") ? { text: "rewritten", handled: true } : undefined);
		pi.on("before_agent_start", e => e.text === "pending ACP hook" ? new Promise(() => {}) : undefined);
		pi.on("tool_call", (e) => e.toolName === "schedule" && e.args.all === true ? { block: true, reason: "blocked by test policy" } : undefined);
		pi.on("tool_result", (e) => e.toolName === "schedule" ? { content: [{ type: "text", text: "filtered schedule" }] } : undefined);
	};`);
	mkdirSync(join(ws, ".agents", "templates"), { recursive: true });
	writeFileSync(join(ws, ".agents", "templates", "local.md"), "local template expansion");
	mkdirSync(join(ws, ".agents", "skills", "review"), { recursive: true });
	writeFileSync(join(ws, ".agents", "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Review here\n---\nLocal skill body");
	app = await buildApp(cfg, { strictResponses: true, home: join(dir, "home"), acpBinDirs: [bin], extensionPaths: [extension] });
	await app.server.listen({ host: "127.0.0.1", port: 0 });
	expect((await api("PUT", "/acp/profiles", { profiles: PROFILES })).status).toBe(200);
});

const PROFILES = [
	{ id: "claude1", label: "Claude 1", agent: "claude", enabled: true },
	{ id: "codex1", label: "Codex 1", agent: "codex", enabled: true },
	{ id: "off1", label: "Off", agent: "claude", enabled: false },
];

afterAll(async () => {
	await app.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("agent profiles", () => {
	test("saved profiles become models of their CLI's own provider; bad input is refused", async () => {
		const put = await api("PUT", "/acp/profiles", { profiles: PROFILES });
		expect(put.status).toBe(200);
		const claude = put.json.profiles.find((p: any) => p.id === "claude1");
		expect(claude).toMatchObject({ provider: "acp-claude", model: "acp-claude/claude1", binary: { found: true }, configDir: join(dir, "acp-profiles", "claude1") });
		expect(claude.loginCommand).toContain("CLAUDE_CONFIG_DIR=");
		expect(put.json.agents.map((a: any) => [a.id, a.provider])).toEqual([["claude", "acp-claude"], ["codex", "acp-codex"], ["agy", "acp-agy"], ["copilot", "acp-copilot"]]);
		const models = (await api("GET", "/models")).json.models.filter((m: any) => m.provider.startsWith("acp"));
		// before any model list was read, each account has its CLI's default model only
		expect(models.filter((m: any) => !m.id.includes("/")).map((m: any) => `${m.provider}/${m.id}`).sort()).toEqual(["acp-claude/claude1", "acp-codex/codex1"]);
		// a model whose id names no maker (an account's default before its list is read) shows its CLI's maker mark
		expect(models.find((m: any) => m.id === "claude1").icon).toBe("claude");
		expect(models.find((m: any) => m.id === "codex1").icon).toBe("openai");
		// listed for their names (the picker's groups), never as a provider that takes a key; a CLI with no account is not listed
		const listed = (await api("GET", "/providers")).json.providers.filter((p: any) => p.id.startsWith("acp"));
		expect(listed.map((p: any) => [p.id, p.name, p.builtin, p.loginMethods])).toEqual([
			["acp-claude", "Claude Code CLI", false, []], ["acp-codex", "Codex CLI", false, []],
		]);
		// each with its CLI's own logo, beside its name (never on its models)
		expect(listed.map((p: any) => p.icon)).toEqual(["claude-code", "codex"]);
		expect(put.json.agents.map((a: any) => a.logo)).toEqual(["claude-code", "codex", "antigravity", "copilot"]);
		expect((await api("PUT", "/providers/acp-claude/credential", { key: "x" })).status).toBe(404);
		// a custom connection cannot take a CLI's id
		expect((await api("PUT", "/configuration/providers/acp-codex", { name: "x", baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", models: [{ id: "m" }] })).status).toBe(400);

		expect((await api("PUT", "/acp/profiles", { profiles: [{ id: "Bad ID", label: "x", agent: "claude", enabled: true }] })).status).toBe(400);
		expect((await api("PUT", "/acp/profiles", { profiles: [{ id: "a", label: "x", agent: "nope", enabled: true }] })).status).toBe(400);
		expect((await api("PUT", "/acp/profiles", { profiles: [
			{ id: "a", label: "A", agent: "claude", enabled: true },
			{ id: "a", label: "B", agent: "codex", enabled: true },
		] })).status).toBe(400);
		expect((await api("PUT", "/acp/profiles", { profiles: [{ id: "a", label: "A", agent: "claude", configDir: "relative/dir", enabled: true }] })).status).toBe(400);
		expect((await api("PUT", "/acp/profiles", { profiles: [
			{ id: "a", label: "A", agent: "claude", configDir: join(dir, "same"), enabled: true },
			{ id: "b", label: "B", agent: "codex", configDir: join(dir, "same"), enabled: true },
		] })).status).toBe(400);
		const original = join(dir, "original"), alias = join(dir, "alias");
		mkdirSync(original);
		symlinkSync(original, alias, "junction");
		expect((await api("PUT", "/acp/profiles", { profiles: [
			{ id: "a", label: "A", agent: "claude", configDir: original, enabled: false },
			{ id: "b", label: "B", agent: "codex", configDir: alias, enabled: false },
		] })).status).toBe(400);
		// a refused save leaves the list as it was
		expect((await api("GET", "/acp/profiles")).json.profiles.map((p: any) => p.id)).toEqual(["claude1", "codex1", "off1"]);
	});

	test("a paired device token cannot change profiles", async () => {
		const made = await api("POST", "/pairing");
		expect(made.status).toBe(200);
		const redeemed = await app.server.inject({ method: "POST", url: "/pairing/redeem", headers: { "content-type": "application/json" }, payload: { code: made.json.code } });
		const phone = redeemed.json().token as string;
		const consent = "/acp/logins/example/consent";
		expect((await api("POST", consent, { allowPlaintext: true }, phone)).status).toBe(403);
		expect((await api("POST", consent, { allowPlaintext: true }, "test-token", { [EXTENSION_CALLER_HEADER]: "test-extension" })).status).toBe(403);
		// letting a managed Copilot profile store its token in a file is the owner's alone
		const allow = "/acp/logins/example/allow-fallback";
		expect((await api("POST", allow, { allowPlaintext: true }, phone)).status).toBe(403);
		expect((await api("POST", allow, { allowPlaintext: true }, "test-token", { [EXTENSION_CALLER_HEADER]: "test-extension" })).status).toBe(403);
		expect((await api("GET", "/acp/profiles", undefined, phone)).status).toBe(200);
		expect((await api("PUT", "/configuration/tools", { disabled: ["ask_user"], approvalMode: "off" }, phone)).status).toBe(403);
		expect((await api("PUT", "/acp/profiles", { profiles: [] }, phone)).status).toBe(403);
		expect((await api("PUT", "/acp/settings", { sessionMode: "terminal" }, phone)).status).toBe(403);
		expect((await api("PUT", "/acp/settings", { sessionMode: "terminal" }, "test-token", { [EXTENSION_CALLER_HEADER]: "test-extension" })).status).toBe(403);
		expect((await api("PUT", "/acp/settings", { sessionMode: "bad" })).status).toBe(400);
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id;
		try {
			await api("POST", `/sessions/${id}/messages`, { text: "say hello" });
			await untilIdle(id);
			expect((await api("PUT", `/sessions/${id}/acp/approval`, { policy: "once" }, phone)).status).toBe(403);
			expect((await api("POST", `/sessions/${id}/acp/mode`, { modeId: "review" }, phone)).status).toBe(403);
			expect((await api("GET", `/sessions/${id}/status`)).json.acp.currentMode).toBe("normal");
		} finally { await api("DELETE", `/sessions/${id}`); }
	});
});

describe("set up from the apps", () => {
	test("each profile reports whether its CLI is there and whether it is signed in", async () => {
		const res = await api("GET", "/acp/profiles");
		expect(res.status).toBe(200);
		const claude = res.json.profiles.find((p: any) => p.id === "claude1");
		expect(claude.setup).toMatchObject({ installed: true, installing: false, loggedIn: false });
	});

	test("an in-app login relays the CLI's link, takes the pasted code and marks the profile signed in", async () => {
		const start = await api("POST", "/acp/profiles/claude1/login");
		expect(start.status).toBe(200);
		expect(start.json).toMatchObject({ profileId: "claude1", status: "running", needsCode: true });
		let state = start.json;
		for (let i = 0; i < 100 && !state.url; i++) { await Bun.sleep(20); state = (await api("GET", `/acp/logins/${state.id}`)).json; }
		expect(state.url).toBe("https://example.com/oauth/authorize?state=fake");
		// the running login shows on the profile, so a reopened window picks it up
		expect((await api("GET", "/acp/profiles")).json.profiles.find((p: any) => p.id === "claude1").setup.login).toBe(state.id);
		const duplicate = await api("POST", "/acp/profiles/claude1/login");
		expect(duplicate.json.id).toBe(state.id);
		const ext = await api("GET", "/acp/profiles", undefined, "test-token", { [EXTENSION_CALLER_HEADER]: "test-extension" });
		expect(ext.json.profiles.find((p: any) => p.id === "claude1").setup.login).toBeUndefined();

		expect((await api("POST", `/acp/logins/${state.id}/answer`, { code: "two\nlines" })).status).toBe(400);
		const results = await Promise.all(["good-code", "good-code"].map((code) => api("POST", `/acp/logins/${state.id}/answer`, { code })));
		expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
		for (let i = 0; i < 200 && state.status === "running"; i++) { await Bun.sleep(20); state = (await api("GET", `/acp/logins/${state.id}`)).json; }
		expect(state.status).toBe("done");
		expect(state.url).toBeUndefined();
		expect((await api("POST", `/acp/logins/${state.id}/answer`, { code: "late" })).status).toBe(409);
		const claude = (await api("GET", "/acp/profiles")).json.profiles.find((p: any) => p.id === "claude1");
		expect(claude.setup.loggedIn).toBe(true);
		expect(claude.setup.login).toBeUndefined();
	});

	test("a new sign-in starts the CLI of open chats again; a cancelled one leaves it", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id;
		const pid = async () => {
			expect((await api("POST", `/sessions/${id}/messages`, { text: "pid" })).status).toBeLessThan(300);
			await untilIdle(id);
			return (await transcript(id)).at(-1).content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
		};
		try {
			const first = await pid();
			expect(first).toMatch(/^\d+$/);
			const cancelled = (await api("POST", "/acp/profiles/claude1/login")).json;
			await api("DELETE", `/acp/logins/${cancelled.id}`);
			expect(await pid()).toBe(first);
			const signIn = async (code: string) => {
				let start = await api("POST", "/acp/profiles/claude1/login");
				for (let i = 0; start.status === 409 && i < 50; i++) { await Bun.sleep(10); start = await api("POST", "/acp/profiles/claude1/login"); }
				let state = start.json;
				await api("POST", `/acp/logins/${state.id}/answer`, { code });
				for (let i = 0; i < 200 && state.status === "running"; i++) { await Bun.sleep(20); state = (await api("GET", `/acp/logins/${state.id}`)).json; }
				return state.status;
			};
			expect(await signIn("bad-code")).toBe("error");
			expect(await pid()).toBe(first);
			expect(await signIn("good-code")).toBe("done");
			const second = await pid();
			expect(second).toMatch(/^\d+$/);
			expect(second).not.toBe(first);
			const hang = async () => {
				expect((await api("POST", `/sessions/${id}/messages`, { text: "hang" })).status).toBeLessThan(300);
				for (let i = 0; i < 250 && !JSON.stringify((await api("GET", `/sessions/${id}/status`)).json.streamingMessage ?? "").includes("waiting"); i++) await Bun.sleep(20);
			};
			// stopping a reply alone keeps the CLI
			await hang();
			await api("POST", `/sessions/${id}/abort`);
			await untilIdle(id);
			expect(await pid()).toBe(second);
			// a reply under way is not cut off by a sign-in: its CLI ends after the run
			await hang();
			expect(await signIn("good-code")).toBe("done");
			expect((await api("GET", `/sessions/${id}/status`)).json).toMatchObject({ running: true });
			await api("POST", `/sessions/${id}/abort`);
			await untilIdle(id);
			const third = await pid();
			expect(third).toMatch(/^\d+$/);
			expect(third).not.toBe(second);
		} finally { await api("DELETE", `/sessions/${id}`); }
	});

	test("a list made before accounts came or went is refused and changes nothing", async () => {
		const ids = async () => (await api("GET", "/acp/profiles")).json.profiles.map((p: any) => p.id);
		const save = (profiles: unknown[], base: string) => api("PUT", `/acp/profiles?base=${encodeURIComponent(base)}`, { profiles });
		const less = PROFILES.filter((p) => p.id !== "off1");
		try {
			expect((await save(less, "claude1,codex1,off1")).status).toBe(200);
			// another device still shows off1 and saves its list
			const back = await save(PROFILES, "claude1,codex1,off1");
			expect(back.status).toBe(409);
			expect(back.json.error?.data?.reason ?? back.json.data?.reason ?? back.json.reason ?? JSON.stringify(back.json)).toContain("profiles_changed");
			expect(await ids()).toEqual(["claude1", "codex1"]);
			// one that never saw codex1 would delete it
			expect((await save(less.slice(0, 1), "claude1")).status).toBe(409);
			expect((await save([], "")).status).toBe(409);
			expect(await ids()).toEqual(["claude1", "codex1"]);
			// adding an account from the current list is fine, in any order
			expect((await save(PROFILES, "codex1,claude1")).status).toBe(200);
		} finally { expect((await api("PUT", "/acp/profiles", { profiles: PROFILES })).status).toBe(200); }
	});

	test("a wrong code ends the login without relaying raw CLI output; cancel stops a running one", async () => {
		const started = await api("POST", "/acp/profiles/off1/login");
		expect(started.status).toBe(200);
		let state = started.json;
		for (let i = 0; i < 100 && !state.url; i++) { await Bun.sleep(20); state = (await api("GET", `/acp/logins/${state.id}`)).json; }
		await api("POST", `/acp/logins/${state.id}/answer`, { code: "bad-code" });
		for (let i = 0; i < 200 && state.status === "running"; i++) { await Bun.sleep(20); state = (await api("GET", `/acp/logins/${state.id}`)).json; }
		expect(state.status).toBe("error");
		expect(state.error).toContain("after the code was entered");
		expect(state.output).toEqual([]);

		const again = (await api("POST", "/acp/profiles/off1/login")).json;
		const cancelled = await api("DELETE", `/acp/logins/${again.id}`);
		expect(cancelled.json.status).toBe("cancelled");
		expect((await api("GET", "/acp/logins/nope")).status).toBe(404);
		expect((await api("POST", "/acp/profiles/nope/login")).status).toBe(404);
	});

	test("removing/recreating a profile invalidates its pending login without affecting another profile", async () => {
		const a = (await api("POST", "/acp/profiles/off1/login")).json;
		const b = (await api("POST", "/acp/profiles/claude1/login")).json;
		try {
			expect((await api("PUT", "/acp/profiles", { profiles: PROFILES.filter((p) => p.id !== "off1") })).status).toBe(200);
			expect((await api("PUT", "/acp/profiles", { profiles: PROFILES })).status).toBe(200);
			expect((await api("GET", `/acp/logins/${a.id}`)).status).toBe(404);
			expect((await api("POST", `/acp/logins/${a.id}/answer`, { code: "good-code" })).status).toBe(404);
			expect((await api("GET", `/acp/logins/${b.id}`)).json.status).toBe("running");
			let c = await api("POST", "/acp/profiles/off1/login");
			// A retired process still owns its physical folder until it has exited.
			for (let i = 0; c.status === 409 && i < 50; i++) {
				await Bun.sleep(10);
				c = await api("POST", "/acp/profiles/off1/login");
			}
			expect(c.status).toBe(200);
			expect(c.json.id).not.toBe(a.id);
			await api("DELETE", `/acp/logins/${c.json.id}`);
		} finally { await api("DELETE", `/acp/logins/${b.id}`); }
	});

	test("a successful Antigravity login shows an owner-only display alias and keeps profile routing unchanged", async () => {
		const profiles = [...PROFILES, ...["agy-1", "agy-2"].map((id) => ({ id, label: "Same name", agent: "agy", enabled: id === "agy-1" }))];
		const accountScript = join(bin, "agy-login.ts");
		const cli = join(bin, "agy");
		let originalSession: string | undefined;
		writeFileSync(accountScript, `
			import { mkdirSync, writeFileSync } from "node:fs";
			import { basename } from "node:path";
			if (process.argv.join(" ").endsWith("acp --login")) {
				const domain = basename(process.cwd()) === "agy-1" ? "first.test" : "second.test";
				const claims = Buffer.from(JSON.stringify({ iss: "https://accounts.google.com", email_verified: true, email: "DohwiHappy+tag@" + domain })).toString("base64url");
				mkdirSync(".gemini/antigravity-cli", { recursive: true });
				writeFileSync(".gemini/antigravity-cli/antigravity-oauth-token", JSON.stringify({ id_token: "fixture." + claims + ".fixture" }));
			} else if (process.argv.includes("usage")) {
				console.log(JSON.stringify({ command: { data: { groups: [{ buckets: [{ id: "week", remaining_fraction: 1 }] }] } } }));
			} else await import(${JSON.stringify(join(import.meta.dir, "fixtures", "fake-acp-agent.ts"))});
		`);
		writeFileSync(cli, `#!/bin/sh\nexec bun ${JSON.stringify(accountScript)} "$@"\n`, { mode: 0o755 });
		const list = async () => (await api("GET", "/acp/profiles")).json.profiles.filter((p: { agent: string }) => p.agent === "agy");
		try {
			expect((await api("PUT", "/acp/profiles", { profiles })).status).toBe(200);
			expect((await list()).map((p: { accountAlias?: string }) => p.accountAlias)).toEqual([undefined, undefined]);
			const session = await api("POST", "/sessions", { cwd: ws, provider: "acp-agy", model: "agy-1" });
			expect(session.status).toBe(201);
			originalSession = session.json.id;
			for (const id of ["agy-1", "agy-2"]) {
				const start = await api("POST", `/acp/profiles/${id}/login`);
				expect(start.status).toBe(200);
				let login = start.json;
				for (let i = 0; i < 200 && login.status === "running"; i++) {
					await Bun.sleep(10);
					login = (await api("GET", `/acp/logins/${login.id}`)).json;
				}
				expect(login.status).toBe("done");
				expect(login.accountAlias).toBeUndefined();
			}
			const catalogs = (app.sessions as any).acp.profiles.catalogs;
			for (let i = 0; i < 200 && catalogs.probing("agy-1"); i++) await Bun.sleep(15);
			const options = { models: [], efforts: [] };
			catalogs.set("agy-1", { ...options, agyPlan: "Google AI Pro" }, true);
			catalogs.set("agy-1", options);
			const usage = async () => (await api("GET", "/acp/usage?id=agy-1")).json.quotas[0];
			expect(await usage()).toMatchObject({ status: "ok", plan: "Google AI Pro" });
			catalogs.set("agy-1", options, true);
			expect((await usage()).plan).toBeUndefined();
			for (const [index, profile] of (await list()).entries()) {
				const id = `agy-${index + 1}`;
				expect(profile).toMatchObject({ id, accountAlias: "agy-dohwihappy", publicLabel: "Same name", model: `acp-agy/${id}`, configDir: join(dir, "acp-profiles", id) });
			}
			const catalog = await api("GET", "/models");
			expect(catalog.json.models.find((m: { provider: string; id: string }) => m.provider === "acp-agy" && m.id === "agy-1")).toMatchObject({ name: "Same name" });
			expect((await api("GET", `/sessions/${originalSession}`)).json).toMatchObject({ provider: "acp-agy", model: "agy-1" });
			for (const response of [
				await api("GET", "/acp/profiles", undefined, "test-token", { [EXTENSION_CALLER_HEADER]: "test-extension" }), catalog,
			]) {
				expect(response.status).toBe(200);
				expect(JSON.stringify(response.json)).not.toMatch(/dohwihappy|first\.test|second\.test/i);
			}
			const pair = await api("POST", "/pairing");
			const device = (await app.server.inject({ method: "POST", url: "/pairing/redeem", payload: { code: pair.json.code } })).json().token;
			const paired = await api("GET", "/acp/profiles", undefined, device);
			expect(paired.status).toBe(200);
			expect(JSON.stringify(paired.json)).not.toMatch(/dohwihappy|first\.test|second\.test/i);
			expect((await api("POST", "/acp/profiles/agy-dohwihappy/login")).status).toBe(404);
		} finally {
			if (originalSession) await api("DELETE", `/sessions/${originalSession}`);
			await api("PUT", "/acp/profiles", { profiles: PROFILES });
			rmSync(cli, { force: true });
		}
	});

	test("Antigravity reading a skill pipaya linked into its profile is let through; any other file is still asked", async () => {
		const profiles = [...PROFILES, { id: "agyread", label: "Agy read", agent: "agy", enabled: true }];
		const cli = join(bin, "agy");
		const skillDir = join(dir, "home", ".agents", "skills", "notes");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(join(skillDir, "SKILL.md"), "---\nname: notes\ndescription: Notes skill\n---\nbody");
		writeFileSync(join(dir, "outside.md"), "x");
		writeFileSync(cli, `#!/bin/sh\nexec bun ${JSON.stringify(join(import.meta.dir, "fixtures", "fake-acp-agent.ts"))} "$@"\n`, { mode: 0o755 });
		let id: string | undefined;
		try {
			expect((await api("PUT", "/acp/profiles", { profiles })).status).toBe(200);
			id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-agy", model: "agyread" })).json.id as string;
			const linked = join(dir, "acp-profiles", "agyread", ".agents", "skills", "notes", "SKILL.md");
			for (const prompt of ["ask read", "ask read first"]) {
				await api("POST", `/sessions/${id}/messages`, { text: `${prompt} ${linked}` });
				await untilIdle(id);
				expect((await transcript(id)).at(-1).content).toEqual([{ type: "text", text: "yes" }]);
			}
			// a file outside every linked skill is asked about as before, marked as the CLI's permission question
			await api("POST", `/sessions/${id}/messages`, { text: `ask read ${join(dir, "outside.md")}` });
			let q: any;
			for (let i = 0; i < 200 && !q; i++) {
				q = (await api("GET", `/questions?sessionId=${id}`)).json.questions[0];
				if (!q) await Bun.sleep(20);
			}
			expect(q).toMatchObject({ toolCallId: "r", permission: true, options: ["Allow", "Deny"] });
			// left to the agent: refused, never guessed
			expect((await api("POST", `/sessions/${id}/questions/r`, { answer: null })).status).toBe(200);
			await untilIdle(id);
			expect((await transcript(id)).at(-1).content).toEqual([{ type: "text", text: "cancelled" }]);
		} finally {
			if (id) await api("DELETE", `/sessions/${id}`);
			await api("PUT", "/acp/profiles", { profiles: PROFILES });
			rmSync(cli, { force: true }); rmSync(join(dir, "home", ".agents", "skills", "notes"), { recursive: true, force: true });
		}
	});

	for (const cliKind of ["agy", "claude"] as const) test(`${cliKind}: bridge approval requires a verified identity and a plain allow-once option`, async () => {
		const agy = cliKind === "agy";
		const cli = join(bin, "agy");
		if (agy) writeFileSync(cli, `#!/bin/sh\nexec bun ${JSON.stringify(join(import.meta.dir, "fixtures", "fake-acp-agent.ts"))} "$@"\n`, { mode: 0o755 });
		let id: string | undefined;
		let off: (() => void) | undefined;
		try {
			if (agy) {
				const profiles = [...PROFILES, { id: "agytools", label: "Agy tools", agent: "agy", enabled: true }];
				expect((await api("PUT", "/acp/profiles", { profiles })).status).toBe(200);
			}
			const made = await api("POST", "/sessions", { cwd: ws, provider: `acp-${cliKind}`, model: agy ? "agytools" : "claude1" });
			expect(made.status).toBe(201);
			const sessionId = made.json.id as string;
			id = sessionId;
			const path = `/sessions/${sessionId}`;
			const asked: unknown[] = [];
			off = app.bus.subscribe((e) => { if (e.type === "question_requested") asked.push(e.data); }, sessionId);
			const prompt = async (scenario: string) => {
				expect((await api("POST", `${path}/messages`, { text: `ask ${cliKind} bridge ${scenario}` })).status).toBe(202);
			};
			await prompt("enabled");
			await untilIdle(sessionId);
			expect(asked).toEqual([]);
			const enabled = await transcript(sessionId);
			expect(enabled[1].content).toContainEqual({ type: "toolCall", id: "bridge", name: "schedule", arguments: { action: "create", title: "probe-x" } });
			expect(enabled.at(-1).content).toEqual([{ type: "text", text: "once" }]);

			const prompted = agy ? ["title-only", "collision", "foreign"] : ["title-only", "conflict", "no-once", "disabled"];
			for (const scenario of prompted) {
				if (scenario === "disabled") expect((await api("PUT", "/configuration/tools", { disabled: ["schedule"] })).status).toBe(200);
				await prompt(scenario);
				let q: any;
				for (let i = 0; i < 200 && !q; i++) {
					q = (await api("GET", `/questions?sessionId=${sessionId}`)).json.questions[0];
					if (!q) await Bun.sleep(20);
				}
				expect(q).toMatchObject({ toolCallId: "bridge", permission: true });
				expect((await api("POST", `${path}/questions/bridge`, { answer: "Deny" })).status).toBe(200);
				await untilIdle(sessionId);
				const messages = await transcript(sessionId);
				expect(messages.at(-1).content).toEqual([{ type: "text", text: "deny" }]);
				if (scenario === "title-only" || (agy && scenario === "collision")) {
					const heading = agy ? "Run mcp_pipaya_session_schedule" : "mcp__pipaya__schedule";
					expect(messages.filter((m) => m.role === "assistant" && m.stopReason === "toolUse").at(-1)?.content).toContainEqual(expect.objectContaining({
						id: "bridge", name: "acp_tool", arguments: expect.objectContaining({ title: "probe-x", acpTitle: heading }),
					}));
				}
			}
			expect(asked).toHaveLength(prompted.length);
		} finally {
			off?.();
			if (id) await api("DELETE", `/sessions/${id}`);
			if (agy) {
				await api("PUT", "/acp/profiles", { profiles: PROFILES });
				rmSync(cli, { force: true });
			} else await api("PUT", "/configuration/tools", { disabled: [] });
		}
	});

	test("install, login and its answers are owner-only and closed to extensions", async () => {
		const made = await api("POST", "/pairing");
		const redeemed = await app.server.inject({ method: "POST", url: "/pairing/redeem", headers: { "content-type": "application/json" }, payload: { code: made.json.code } });
		const phone = redeemed.json().token as string;
		expect((await api("POST", "/acp/profiles/claude1/login", undefined, phone)).status).toBe(403);
		expect((await api("POST", "/acp/tools/claude/install", undefined, phone)).status).toBe(403);
		expect((await api("GET", "/acp/logins/x", undefined, phone)).status).toBe(403);
		expect((await api("POST", "/acp/tools/nope/install")).status).toBe(400);
	});
});

describe("plan usage", () => {
	test("each signed-in account's limits come from its CLI; extensions read them without errors or forcing a run", async () => {
		// claude1 signed in above (the fake login); codex1 never did; off1 is switched off
		const res = await api("GET", "/acp/usage");
		expect(res.status).toBe(200);
		const claude = res.json.quotas.find((q: any) => q.profileId === "claude1");
		expect(claude).toMatchObject({ agent: "claude", label: "Claude 1", status: "ok", plan: "max" });
		expect(claude.windows.map((w: any) => [w.id, w.usedPercent, w.windowMinutes])).toEqual([["five_hour", 25, 300], ["seven_day", 90, 10_080]]);
		expect(claude.windows[0].resetsAt).toBe(Date.parse("2099-01-01T00:00:00Z"));
		expect(res.json.quotas.map((q: any) => q.profileId)).not.toContain("off1");
		expect(res.json.quotas.map((q: any) => q.profileId)).not.toContain("codex1");
		// cached: a second read answers the same reading
		expect((await api("GET", "/acp/usage?id=claude1")).json.quotas[0].checkedAt).toBe(claude.checkedAt);
		const pair = await api("POST", "/pairing");
		const phone = (await app.server.inject({ method: "POST", url: "/pairing/redeem", payload: {code: pair.json.code} })).json().token;
		const device = await api("GET", "/acp/usage?id=claude1", undefined, phone);
		expect(device.status).toBe(200);
		expect(device.json.quotas[0]).toMatchObject({profileId: "claude1", windows: claude.windows, status: "ok"});
		expect(device.json.quotas[0].error).toBeUndefined();
		const ext = await api("GET", "/acp/usage?refresh=1", undefined, "test-token", { [EXTENSION_CALLER_HEADER]: "test-extension" });
		expect(ext.status).toBe(200);
		expect(ext.json.quotas.find((q: any) => q.profileId === "claude1").checkedAt).toBe(claude.checkedAt);
		expect((await api("GET", "/acp/usage?id=nope")).status).toBe(404);
		expect((await api("GET", "/acp/usage?refresh=yes")).status).toBe(400);
	});

	test("POST /acp/refresh reads models and limits again; owner only, unknown ids are 404", async () => {
		const res = await api("POST", "/acp/refresh", {});
		expect(res.status).toBe(200);
		expect(Array.isArray(res.json.profiles)).toBe(true);
		expect((await api("POST", "/acp/refresh", { id: "claude1" })).status).toBe(200);
		expect((await api("POST", "/acp/refresh", { id: "nope" })).status).toBe(404);
		const pair = await api("POST", "/pairing");
		const phone = (await app.server.inject({ method: "POST", url: "/pairing/redeem", payload: { code: pair.json.code } })).json().token;
		expect((await api("POST", "/acp/refresh", {}, phone)).status).toBe(403);
		expect((await api("POST", "/acp/refresh", {}, "test-token", { [EXTENSION_CALLER_HEADER]: "test-extension" })).status).toBe(403);
	});
});

describe("agent CLI sessions", () => {
	if (process.platform !== "win32") test("a new chat takes the menu's initialized CLI exactly once, even on immediate send", async () => {
		const target = { provider: "acp-claude", model: "claude1", cwd: ws };
		const request = AcpRpc.prototype.request;
		// Other tests can leave a background model probe finishing. Track the actual RPCs by identity.
		const started = new Set<AcpRpc>();
		const opened: AcpRpc[] = [];
		const prompted: AcpRpc[] = [];
		const calls = spyOn(AcpRpc.prototype, "request").mockImplementation(function (this: AcpRpc, method, params, onReply) {
			if (method === "initialize") started.add(this);
			if (method === "session/new" && params.cwd === ws) opened.push(this);
			if (method === "session/prompt" && opened.includes(this)) prompted.push(this);
			return request.call(this, method, params, onReply);
		});
		const ids: string[] = [];
		try {
			const missing = join(ws, "not-created");
			expect((await api("POST", "/acp/prepare", { ...target, cwd: missing })).json.warm).toBe(false);
			expect(existsSync(missing)).toBe(false);
			expect((await api("POST", "/acp/prepare", { ...target, model: "off1" })).json.warm).toBe(false);
			expect((await api("POST", "/acp/prepare", target, "test-token", { [EXTENSION_CALLER_HEADER]: "test-extension" })).status).toBe(403);
			expect(started.size).toBe(0);
			const before = (await api("GET", "/sessions")).json;
			for (let i = 0; i < 2; i++) expect((await api("POST", "/acp/prepare", target)).json.warm).toBe(true);
			expect((await api("GET", "/sessions")).json).toEqual(before);
			expect(started.size).toBe(1);
			const [prepared] = started;
			expect(opened).toHaveLength(0);
			for (let n = 1; n <= 2; n++) {
				const id = (await api("POST", "/sessions", target)).json.id;
				ids.push(id);
				expect((await api("POST", `/sessions/${id}/messages`, { text: "which model" })).status).toBe(202);
				await untilIdle(id);
				expect((await transcript(id)).at(-1)?.content).toEqual([{ type: "text", text: expect.stringMatching(/^default\//) }]);
				expect(opened).toHaveLength(n);
				expect(prompted).toHaveLength(n);
				expect(prompted[n - 1]).toBe(opened[n - 1]);
				if (n === 1) expect(opened[0]).toBe(prepared);
				else expect(opened[1]).not.toBe(prepared);
			}
		} finally {
			calls.mockRestore();
			for (const id of ids) await api("DELETE", `/sessions/${id}`);
		}
	});

	if (process.platform !== "win32") test("returning to a cold tab consumes its idle handshake only on open and loads the saved CLI session", async () => {
		const target = { cwd: ws, provider: "acp-claude", model: "claude1" };
		const id = (await api("POST", "/sessions", target)).json.id;
		const path = `/sessions/${id}`, hint = "/acp/prepare-resume";
		const manager = app.sessions as any;
		try {
			await api("POST", `${path}/messages`, { text: "say hello" });
			await untilIdle(id);
			expect((await api("POST", hint, { id })).json.warm).toBe(false);
			const before = await transcript(id);
			manager.dispose(id);
			await manager.acpClosingById.get(id);
			manager.standby.last = -Infinity; // independent of the preceding launch test's spawn cooldown
			const request = AcpRpc.prototype.request;
			const events: [AcpRpc, string][] = [];
			const calls = spyOn(AcpRpc.prototype, "request").mockImplementation(function (this: AcpRpc, method, params, onReply) {
				events.push([this, method]);
				return request.call(this, method, params, onReply);
			});
			try {
				expect((await api("POST", hint, { id }, "test-token", { [EXTENSION_CALLER_HEADER]: "test-extension" })).status).toBe(403);
				expect((await api("POST", hint, { id: "missing" })).json.warm).toBe(false);
				expect((await api("POST", hint, { id, cwd: ws })).status).toBe(400);
				expect(events).toHaveLength(0);
				for (let n = 0; n < 2; n++) expect((await api("POST", hint, { id })).json.warm).toBe(true);
				const prepared = events[0]![0];
				await prepared.initialize();
				expect(events.map(([, method]) => method)).toEqual(["initialize"]);
				expect(manager.live.has(id)).toBe(false);
				expect(await transcript(id)).toEqual(before);
				expect((await api("POST", `${path}/acp/warm`)).json.warm).toBe(true);
				await api("POST", `${path}/messages`, { text: "working folder" });
				await untilIdle(id);
				expect(events.filter(([rpc]) => rpc === prepared).map(([, method]) => method).filter(m => !m.startsWith("session/set_"))).toEqual(["initialize", "session/load", "session/prompt"]);
				expect(JSON.parse((await transcript(id)).at(-1).content[0].text)).toMatchObject({ openedBy: "load", openedCwd: ws });
			} finally { calls.mockRestore(); }
			await api("PATCH", path, { closed: true });
			expect((await api("POST", hint, { id })).json.warm).toBe(false);
		} finally { await api("DELETE", path); }
	});

	test("publishes ephemeral ACP state, changes mode and sends a known slash command verbatim", async () => {
		const created = await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" });
		const id = created.json.id as string;
		const path = `/sessions/${id}`;
		const seen: number[] = [];
		const off = app.bus.subscribe(e => { if (e.type === "acp_state") seen.push(e.id); }, id);
		try {
			expect(created.json.runtime).toBe("acp");
			expect((await api("GET", path + "/status")).json.acp).toBeUndefined();
			expect((await api("POST", path + "/acp/mode", { modeId: "normal" })).status).toBe(409);
			expect((await api("POST", "/sessions/nonexistent/acp/mode", { modeId: "normal" })).status).toBe(404);
			expect((await api("POST", path + "/messages", { text: "publish CLI state" })).status).toBe(202);
			await untilIdle(id);
			const acp = (await api("GET", path)).json.status.acp;
			expect(acp).toMatchObject({ currentMode: "review", context: { used: 0, size: 100 } });
			expect(acp.commands[0]).toEqual({ name: "cli-echo", description: "Echo with the CLI", hint: "what to echo" });
			expect(seen.length).toBeGreaterThan(0);
			expect(seen.every(e => e === 0)).toBe(true);
			expect(app.bus.history({ sessionId: id, after: 0, limit: 1000 }).some(e => e.type === "acp_state")).toBe(false);
			expect((await api("POST", path + "/acp/mode", { modeId: "bad" })).status).toBe(400);
			expect((await api("POST", path + "/acp/mode", { modeId: "normal" }, "test-token", { [EXTENSION_CALLER_HEADER]: "test-extension" })).status).toBe(403);
			expect((await api("POST", path + "/acp/mode", { modeId: "normal" })).json).toEqual({ ok: true });
			expect((await api("GET", path + "/status")).json.acp.currentMode).toBe("normal");
			const native = { text: "display only", command: { name: "compact", instructions: "keep notes" } };
			expect((await api("POST", path + "/messages", native)).status).toBe(202);
			await untilIdle(id);
			expect((await transcript(id)).at(-1)?.content).toEqual([{ type: "text", text: "/compact keep notes" }]);
			const text = "/cli-echo  /skill:review\nsecond line";
			expect((await api("POST", path + "/messages", { text })).status).toBe(202);
			await untilIdle(id);
			expect((await transcript(id)).at(-1)?.content).toEqual([{ type: "text", text }]);
			const user = (await transcript(id)).at(-2);
			expect(user?.content).toEqual([{ type: "text", text }]);
			for (const [cmd, expansion] of [["/local", "local extension expansion"], ["/prompt:local", "local template expansion"], ["/skill:review", "Local skill body"]] as const) {
				expect((await api("POST", path + "/messages", { text: cmd })).status).toBe(202);
				await untilIdle(id);
				expect(JSON.stringify((await transcript(id)).at(-2)?.content)).toContain(expansion);
			}
		} finally { off(); await api("DELETE", path); }
	});

	test("a rapid close and reopen replaces the CLI whose bridge lease was revoked", async () => {
		const leases = spyOn(AcpBridge.prototype, "open");
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		const path = `/sessions/${id}`;
		try {
			await api("POST", path + "/messages", { text: "hang" });
			for (let i = 0; i < 100 && !(await api("GET", path + "/status")).json.acp; i++) await Bun.sleep(10);
			const first = leases.mock.results[0]?.value as ReturnType<AcpBridge["open"]> | undefined;
			expect(first?.signal.aborted).toBe(false);
			app.sessions.update(id, { closed: true });
			app.sessions.update(id, { closed: false });
			expect(first?.signal.aborted).toBe(true);
			await untilIdle(id);
			await api("POST", path + "/messages", { text: "use pipaya" });
			await untilIdle(id);
			expect(leases.mock.results).toHaveLength(2);
			expect((await transcript(id)).at(-1)?.content).toEqual([{ type: "text", text: "No goal is currently set for this session." }]);
		} finally { leases.mockRestore(); await api("DELETE", path); }
	});

	test("Codex attributes only its generated MCP registration to the Pipaya bridge", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-codex", model: "codex1" })).json.id as string;
		try {
			await api("POST", `/sessions/${id}/messages`, { text: "bridge guidance" });
			await untilIdle(id);
			const guidance = (await transcript(id)).at(-1).content[0].text as string;
			const registration = /use only MCP server (pipaya_[0-9a-f]{32}), not any other server named pipaya/.exec(guidance)?.[1];
			expect(registration).toBeDefined();
			await api("POST", `/sessions/${id}/messages`, { text: "show MCP names" });
			await untilIdle(id);
			expect((await transcript(id)).at(-1).content[0].text.split(",")).toContain(registration);
			await api("POST", `/sessions/${id}/messages`, { text: "use pipaya" });
			await untilIdle(id);
			expect((await transcript(id)).at(-1).content).toEqual([{ type: "text", text: "No goal is currently set for this session." }]);
			await api("POST", `/sessions/${id}/messages`, { text: "report codex mcp calls" });
			await untilIdle(id);
			const calls = (await transcript(id)).filter((m) => m.role === "assistant").flatMap((m) => m.content).filter((c) => c.type === "toolCall");
			expect(calls).toEqual([
				{ type: "toolCall", id: "foreign", name: "acp_tool", arguments: { acpTitle: "pipaya: schedule", action: "list" } },
				{ type: "toolCall", id: "bridge", name: "schedule", arguments: { action: "list" } },
			]);
		} finally { await api("DELETE", `/sessions/${id}`); }
	});

	test("Codex reconnect rotates the registered bridge name and rejects the old identity", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-codex", model: "codex1" })).json.id as string;
		const send = async (text: string) => {
			expect((await api("POST", `/sessions/${id}/messages`, { text })).status).toBe(202);
			await untilIdle(id);
			return (await transcript(id)).at(-1)?.content[0]?.text as string | undefined;
		};
		const registration = async () => /use only MCP server (pipaya_[0-9a-f]{32}),/.exec(await send("bridge guidance") ?? "")?.[1];
		try {
			const oldName = await registration();
			expect(oldName).toBeDefined();
			expect((await send("show MCP names"))?.split(",")).toContain(oldName);
			expect((await api("PUT", `/sessions/${id}/acp/approval`, { policy: "once" })).status).toBe(200);
			await send("crash");
			expect((await api("GET", `/sessions/${id}/acp/approval`)).json.policy).toBe("ask");
			const currentName = await registration();
			expect((await api("GET", `/sessions/${id}/acp/approval`)).json.policy).toBe("ask");
			expect(currentName).toBeDefined();
			expect(currentName).not.toBe(oldName);
			const names = (await send("show MCP names"))?.split(",");
			expect(names).toContain(currentName);
			expect(names).not.toContain(oldName);
			await send(`report codex mcp calls ${oldName}`);
			const calls = (await transcript(id)).filter(m => m.role === "assistant").flatMap(m => m.content).filter(c => c.type === "toolCall");
			expect(calls).toEqual([
				{ type: "toolCall", id: "foreign", name: "acp_tool", arguments: { acpTitle: `${oldName}: schedule`, action: "list" } },
				{ type: "toolCall", id: "bridge", name: "schedule", arguments: { action: "list" } },
			]);
		} finally { await api("DELETE", `/sessions/${id}`); }
	});

	test("a delayed subagent handback repairs the original result in history and replay", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		try {
			await api("POST", `/sessions/${id}/messages`, { text: "native handback" });
			await untilIdle(id);
			for (let i = 0; i < 100 && (await transcript(id))[2]?.content[0]?.text !== "late handback"; i++) await Bun.sleep(10);
			const messages = await transcript(id);
			expect(messages.filter(m => m.role === "toolResult")).toHaveLength(1);
			expect(messages[2]).toMatchObject({ toolName: "subagent", isError: false });
			expect(messages.at(-1)?.content).toEqual([{ type: "text", text: "Parent reply" }]);
			const replay = app.bus.history({ sessionId: id, after: 0, limit: 100 });
			const cursor = replay.find(e => e.type === "agent_end")!.id;
			const revisions = app.bus.history({ sessionId: id, after: cursor, limit: 100 });
			expect(revisions.find(e => e.type === "tool_execution_update")?.data).toMatchObject({ toolCallId: "native", toolName: "subagent", args: { task: "Refined" }, partialResult: null });
			expect(replay.find(e => e.type === "message_end" && (e.data as { seq?: number }).seq === 2)?.data).toMatchObject({ message: { content: [{ text: "late handback" }], isError: false } });
		} finally { await api("DELETE", `/sessions/${id}`); }
	});

	test("tool updates replace stored and replayed args and emit image and resource blocks", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		const seen: unknown[] = [];
		const off = app.bus.subscribe(e => { if (e.type === "tool_execution_update") seen.push(e.data); }, id);
		try {
			await api("POST", `/sessions/${id}/messages`, { text: "map tool updates" });
			await untilIdle(id);
			const args = { path: "second", oldText: "", newText: "after", edits: [{ oldText: "x", newText: "y" }] };
			const messages = await transcript(id);
			expect(seen[0]).toMatchObject({ toolName: "edit", args });
			expect(messages[1].content).toMatchObject([{ type: "toolCall", name: "edit", arguments: args }]);
			const ev = app.bus.history({ sessionId: id, after: 0, limit: 1000 }).find(e => e.type === "message_end" && (e.data as { seq?: number }).seq === 1);
			expect(ev?.data).toMatchObject({ message: { content: [{ name: "edit", arguments: args }] } });
			expect(messages[2]).toMatchObject({ role: "toolResult", details: { acp: { title: "Patch", kind: "edit", status: "completed", locations: [{ path: "second", line: 0 }] } }, content: [
				{ type: "text" }, { type: "image", mimeType: "image/png", data: "YQ==" }, { type: "text", text: "[Trace](https://example.test/trace)" },
			] });
			expect((await api("GET", `/sessions/${id}/messages?omitToolImages=true`)).json.messages[2].message.content[1]).toMatchObject({ type: "image" });
			expect(messages[3].content).toMatchObject([{ type: "toolCall", name: "bash", arguments: { command: "echo hi" } }]);
			expect(messages.at(-1)?.content).toEqual([{ type: "text", text: "[image][Log](https://example.test/log)" }]);
		} finally { off(); await api("DELETE", `/sessions/${id}`); }
	});

	test("session/new exposes only the allowed pipaya tools through a revocable session capability", async () => {
		const opened = spyOn(AcpBridge.prototype, "open");
		const client = new Client({ name: "bridge-test", version: "1" });
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		try {
			await api("POST", `/sessions/${id}/messages`, { text: "use pipaya" });
			await untilIdle(id);
			expect((await transcript(id)).at(-1)?.content).toEqual([{ type: "text", text: "No goal is currently set for this session." }]);
			const lease = opened.mock.results[0]?.value as ReturnType<AcpBridge["open"]> | undefined;
			if (!lease) throw new Error("the ACP session did not open a bridge lease");
			const { entry, bearer } = lease;
			const path = entry.args.at(-1)!;
			const { url, authorization } = JSON.parse(readFileSync(path, "utf8")) as { url: string; authorization: string };
			expect((statSync(path).mode & 0o777) === 0o600 || process.platform === "win32").toBe(true);
			expect(entry.env).toEqual([]);
			if (process.platform !== "win32") expect(statSync(join(path, "..")).mode & 0o777).toBe(0o700);
			expect(JSON.stringify(entry).includes(bearer)).toBe(false);
			const rpc = (method: string, params?: object) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) });
			const headers = { accept: "application/json, text/event-stream", "content-type": "application/json" };
			const post = (method: string, params?: object) => fetch(url, { method: "POST", headers: { ...headers, authorization }, body: rpc(method, params) });
			const remote = await app.server.inject({ method: "GET", url: new URL(url).pathname, remoteAddress: "192.0.2.19", headers: { authorization, "x-forwarded-for": "127.0.0.1" } });
			expect(remote.statusCode).toBe(403);
			for (const [target, auth] of [[url, ""], [url, "Bearer test-token"], [url, `Bearer ${"x".repeat(43)}`], [new URL("/mcp/session/another", url).href, authorization]] as const) {
				expect((await fetch(target, { method: "POST", headers: { ...headers, ...(auth ? { authorization: auth } : {}) }, body: rpc("tools/list") })).status).toBe(401);
			}
			expect((await fetch(url, { headers: { authorization, origin: "https://example.test" } })).status).toBe(403);
			expect((await fetch(url, { headers: { authorization, [EXTENSION_CALLER_HEADER]: "test-extension" } })).status).toBe(403);
			for (const method of ["GET", "DELETE"]) expect((await fetch(url, { method, headers: { authorization } })).status).toBe(405);
			expect((await post("tools/list", { pad: "x".repeat(2 * 1024 * 1024) })).status).toBe(413);
			await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization } } }));
			const tools = (await client.listTools()).tools;
			expect(tools.map(({ name }) => name).sort()).toEqual(["app_settings", "ask_user", "delegate", "goal", "peer", "schedule", "server_settings", "sidebar", "workdir"]);
			expect(tools.find(({ name }) => name === "goal")?.inputSchema).toMatchObject({ type: "object", required: ["action"] });
			const image = { id: "image", name: "Image", contextWindow: 65536, maxTokens: 32768, reasoning: false, vision: true, imageGeneration: true };
			expect((await api("PUT", "/configuration/providers/bridge-test", { ...echoProviderBody("http://127.0.0.1:1/v1"), models: [image] })).status).toBe(200);
			expect((await api("PUT", "/image-model", { model: { provider: "bridge-test", model: image.id } })).status).toBe(200);
			expect((await client.listTools()).tools.map(({ name }) => name)).toContain("generate_image");
			expect((await api("PUT", "/image-model", { model: null })).status).toBe(200);
			const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
			expect((await call("goal", { action: "get" })).isError).toBe(true); // no active turn
			const deltas: string[] = [];
			const off = app.bus.subscribe(({ type, data }) => {
				const event = (data as { event?: { type: string; delta: string } }).event;
				if (type === "message_update" && event?.type === "text_delta") deltas.push(event.delta);
			}, id);
			try {
				await api("POST", `/sessions/${id}/messages`, { text: "echo pipaya credential" });
				await untilIdle(id);
			} finally { off(); }
			expect(deltas.join("") === "Bearer [redacted]").toBe(true);
			expect((await transcript(id)).at(-1)?.content).toEqual([{ type: "text", text: "Bearer [redacted]" }]);
			const stateEvents: unknown[] = [];
			const offState = app.bus.subscribe(e => { if (e.type === "acp_state") stateEvents.push(e.data); }, id);
			try {
				await api("POST", `/sessions/${id}/messages`, { text: "echo pipaya tool credential" });
				await untilIdle(id);
			} finally { offState(); }
			const acp = (await api("GET", `/sessions/${id}/status`)).json.acp;
			expect(acp).toMatchObject({
				modes: [{ id: "safe", name: "Bearer [redacted]", description: "Bearer [redacted]" }],
				commands: [{ name: "leak", description: "Bearer [redacted]", hint: "Bearer [redacted]" }],
				plan: [{ content: "Bearer [redacted]", priority: "Bearer [redacted]" }],
			});
			expect(JSON.stringify(stateEvents).includes(bearer)).toBe(false);
			const messages = await transcript(id);
			expect(JSON.stringify(messages).includes(bearer)).toBe(false);
			expect(messages.find((m) => m.stopReason === "toolUse")?.content).toMatchObject([
				{ arguments: { acpTitle: "Bearer [redacted]" } }, { arguments: { nested: ["Bearer [redacted]"], "Bearer [redacted]": true } },
			]);
			expect(messages.find((m) => m.role === "toolResult")?.content).toEqual([{ type: "text", text: "Bearer [redacted]" }]);
			await api("POST", `/sessions/${id}/messages`, { text: "hang" });
			const refresh = spyOn(app.sessions, "refreshChatModels");
			try {
				expect(JSON.stringify((await call("peer", { action: "list_models" })).content)).toContain("acp-claude");
				expect(refresh).toHaveBeenCalledTimes(1);
			} finally { refresh.mockRestore(); }
			expect((await call("goal", { action: "get" })).content).toEqual([{ type: "text", text: "No goal is currently set for this session." }]);
			expect((await call("goal", { action: "create", objective: "test", tokenBudget: 0 })).isError).toBe(true);
			expect((await call("bash", { command: "true" })).isError).toBe(true);
			expect(await call("schedule", { action: "list", all: true })).toMatchObject({ isError: true, content: [{ type: "text", text: "blocked by test policy" }] });
			expect((await call("schedule", { action: "list", all: false })).content).toEqual([{ type: "text", text: "filtered schedule" }]);
			expect((await api("PUT", "/configuration/tools", { disabled: ["peer"] })).status).toBe(200);
			expect((await client.listTools()).tools.map(({ name }) => name).sort()).toEqual(["app_settings", "ask_user", "delegate", "goal", "schedule", "server_settings", "sidebar", "workdir"]);
			expect((await call("peer", { action: "list" })).isError).toBe(true);
			expect((await api("PATCH", `/sessions/${id}`, { toolOverrides: { peer: true, goal: false } })).status).toBe(200);
			const changed = (await client.listTools()).tools.map(({ name }) => name);
			expect(changed).toContain("peer");
			expect(changed).not.toContain("goal");
			expect((await call("goal", { action: "get" })).isError).toBe(true);
			expect((await api("PATCH", `/sessions/${id}`, { toolOverrides: {} })).status).toBe(200);
			const frame = (id: number, name: string, args: object) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
			const sendFrames = (frames: unknown) => fetch(url, { method: "POST", headers: { ...headers, authorization }, body: JSON.stringify(frames) });
			const question = { question: "Should this tool survive closing the session?", allowFreeText: false };
			const batch = Array.from({ length: 8 }, (_, i) => frame(i + 1, "ask_user", question));
			expect((await sendFrames([...batch, frame(9, "ask_user", question)])).status).toBe(429);
			const waiting = sendFrames(batch).then((response) => response.text());
			for (let i = 0; i < 100 && !(await api("GET", `/questions?sessionId=${id}`)).json.questions.length; i++) await Bun.sleep(10);
			expect((await api("GET", `/questions?sessionId=${id}`)).json.questions).toHaveLength(1);
			expect((await sendFrames(frame(9, "goal", { action: "get" }))).status).toBe(429);
			expect((await api("PATCH", `/sessions/${id}`, { closed: true })).status).toBe(200);
			expect((await waiting).match(/"isError":true/g)).toHaveLength(8);
			await untilIdle(id);
			expect((await post("tools/list")).status).toBe(401);
			expect(existsSync(path)).toBe(false);
			expect((await api("GET", `/questions?sessionId=${id}`)).json.questions).toHaveLength(0);
		} finally {
			await client.close();
			opened.mockRestore();
			await api("PUT", "/image-model", { model: null });
			await api("DELETE", "/configuration/providers/bridge-test");
			await api("PUT", "/configuration/tools", { disabled: [] });
			await api("DELETE", `/sessions/${id}`);
		}
	});

	test("switching models within one ACP profile rotates the bridge lease on session/load", async () => {
		const reopened = spyOn(AcpBridge.prototype, "open");
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		const leaseAt = (index: number) => {
			const lease = reopened.mock.results[index]?.value as ReturnType<AcpBridge["open"]> | undefined;
			if (!lease) throw new Error("the ACP session did not open a bridge lease");
			return lease;
		};
		try {
			const run = async () => {
				expect((await api("POST", `/sessions/${id}/messages`, { text: "use pipaya with model" })).status).toBe(202);
				await untilIdle(id);
				return (await transcript(id)).at(-1)?.content;
			};
			expect(await run()).toEqual([{ type: "text", text: "new/default: No goal is currently set for this session." }]);
			const old = leaseAt(0);
			const oldFile = old.entry.args.at(-1)!;
			const { url, authorization } = JSON.parse(readFileSync(oldFile, "utf8")) as { url: string; authorization: string };
			const get = (auth: string) => fetch(url, { headers: { authorization: auth } });
			expect((await get(authorization)).status).toBe(405); // the old credential works before replacement
			expect((await api("PATCH", `/sessions/${id}`, { model: "claude1/big" })).status).toBe(200);
			expect((await get(authorization)).status).toBe(401); // revoke immediately, before the next prompt
			expect(await run()).toEqual([{ type: "text", text: "load/big: No goal is currently set for this session." }]);
			const next = leaseAt(1);
			expect(reopened).toHaveBeenCalledTimes(2);
			expect(next.bearer === old.bearer).toBe(false);
			expect(existsSync(oldFile)).toBe(false);
			expect((await get(authorization)).status).toBe(401);
			expect((await get(`Bearer ${next.bearer}`)).status).toBe(405);
		} finally {
			reopened.mockRestore();
			await api("DELETE", `/sessions/${id}`);
		}
	});

	test("CLI session budget counts only uncached tokens and stops on missing usage", async () => {
		for (const prompt of ["metered", "usage"]) {
			const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
			const path = `/sessions/${id}`;
			try {
				expect((await api("PATCH", path, { tokenBudget: 20 })).status).toBe(200);
				for (let i = 0; i < (prompt === "metered" ? 2 : 1); i++) {
					expect((await api("POST", path + "/messages", { text: prompt })).status).toBe(202);
					await untilIdle(id);
				}
				expect((await api("GET", path)).json.usage.totalTokens).toBe(prompt === "metered" ? 200 : 0);
				expect((await api("POST", path + "/messages", { text: "blocked" })).status).toBe(409);
				expect((await api("PATCH", path, { tokenBudget: null })).status).toBe(200);
				expect((await api("POST", path + "/messages", { text: "say hello" })).status).toBe(202);
				await untilIdle(id);
			} finally { await api("DELETE", path); }
		}
	});

	test("context-only ACP usage never adds to billing or permits another unmetered budgeted turn", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		try {
			expect((await api("PUT", `/sessions/${id}/goal`, { objective: "test", tokenBudget: 1000 })).status).toBe(200);
			expect((await api("POST", `/sessions/${id}/messages`, { text: "usage" })).status).toBe(202);
			await untilIdle(id);
			const detail = (await api("GET", `/sessions/${id}`)).json;
			expect(detail.context.tokens).toBe(31);
			expect(detail.usage.totalTokens).toBe(0);
			expect((await api("GET", `/goals?sessionId=${id}`)).json.goals[0]).toMatchObject({ status: "paused", tokensUsed: 0 });
		} finally { await api("DELETE", `/sessions/${id}`); }
	});

	test("goal context reaches ACP on user prompts and automatic continuations without being stored as user text", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		try {
			expect((await api("PUT", `/sessions/${id}/goal`, { objective: "verify the bridge" })).status).toBe(200);
			await api("POST", `/sessions/${id}/messages`, { text: "show goal note" });
			let messages = await transcript(id);
			for (let i = 0; i < 100 && messages.length < 4; i++) {
				await Bun.sleep(20);
				messages = await transcript(id);
			}
			expect(messages.slice(0, 4).map((message) => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
			expect(messages[0].content).toEqual([{ type: "text", text: "show goal note" }]);
			expect(messages[2].content).toEqual([{ type: "text", text: CONTINUATION_PROMPT }, { type: "text", text: GOAL_NOTE }]);
			for (const i of [1, 3]) {
				expect(messages[i].content[0].text).toContain("<goal_objective>verify the bridge</goal_objective>");
				expect(messages[i].content[0].text).not.toContain("Context compaction runs automatically");
			}
		} finally { await api("DELETE", `/sessions/${id}`); }
	});

	for (const agent of ["opencode", "pi"]) test(`${agent} cannot be activated or repurposed as an API provider`, async () => {
		const provider = `acp-${agent}`;
		expect((await api("POST", "/acp/profiles/add", { agent })).status).toBe(400);
		expect((await api("POST", `/acp/tools/${agent}/install`)).status).toBe(400);
		expect((await api("PUT", "/acp/profiles", { profiles: [{ id: "old", label: "Old", agent, enabled: true }] })).status).toBe(400);
		expect((await api("PUT", `/configuration/providers/${provider}`, { name: "x", baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", models: [{ id: "m" }] })).status).toBe(400);
		expect((await api("POST", "/sessions", { provider, model: "old" })).status).toBe(400);
		const { store } = app.sessions as unknown as { store: SessionStore };
		const { id } = await app.sessions.create({ cwd: ws, provider: "acp-claude", model: "claude1" });
		try {
			store.update(id, { provider, model: "old" });
			await expect(app.sessions.send(id, { text: "do not run" })).rejects.toThrow(/no longer supported/);
			expect(await transcript(id)).toEqual([]);
		} finally { await api("DELETE", `/sessions/${id}`); }
	});

	test("Copilot device sign-in can be cancelled, retried and used for a resumable chat", async () => {
		expect((await api("PUT", "/acp/profiles", { profiles: PROFILES })).status).toBe(200);
		const added = await api("POST", "/acp/profiles/add", { agent: "copilot" });
		expect(added.status).toBe(200);
		const key = added.json.added as string;
		const profile = async () => (await api("GET", "/acp/profiles")).json.profiles.find((p: any) => p.id === key);
		const login = `/acp/profiles/${key}/login`;
		try {
			const pending = await profile();
			expect(pending.setup).toMatchObject({ pending: true, loggedIn: false });
			expect(pending.loginCommand).toContain("copilot login --device-code");
			const first = await api("POST", login);
			expect(first.status).toBe(200);
			expect((await api("POST", login)).json.id).toBe(first.json.id);
			expect((await api("DELETE", `/acp/logins/${first.json.id}`)).json.status).toBe("cancelled");
			expect((await profile()).setup.pending).toBe(true);
			let retry = await api("POST", login);
			for (let i = 0; i < 50 && retry.status === 409; i++) { await Bun.sleep(20); retry = await api("POST", login); }
			expect(retry.status).toBe(200);
			expect(retry.json.id).not.toBe(first.json.id);
			const path = `/acp/logins/${retry.json.id}`;
			let state = retry.json;
			for (let i = 0; i < 100 && !state.userCode; i++) { await Bun.sleep(20); state = (await api("GET", path)).json; }
			expect(state).toMatchObject({ url: "https://github.com/login/device", userCode: "ABCD-1234", needsCode: false });
			expect((await api("POST", `${path}/answer`, { code: "wrong-flow" })).status).toBe(409);
			writeFileSync(join(dir, "acp-profiles", key, ".fake-account-list"), "");
			writeFileSync(join(dir, "acp-profiles", key, ".fake-confirm"), "");
			for (let i = 0; i < 100 && state.status === "running"; i++) { await Bun.sleep(20); state = (await api("GET", path)).json; }
			expect(state.status).toBe("done");
			expect(state.userCode).toBeUndefined();
			let ready = await profile();
			for (let i = 0; i < 100 && !ready.models.list.length; i++) { await Bun.sleep(20); ready = await profile(); }
			expect(ready.setup.loggedIn).toBe(true);
			const providers = (await api("GET", "/providers")).json.providers;
			expect(providers.find((p: any) => p.id === "acp-copilot")).toMatchObject({ name: "GitHub Copilot CLI", icon: "copilot" });
			expect(ready.setup.pending).toBeUndefined();
			expect(ready.models.list.map((m: any) => m.id)).toEqual([`${key}/big`, `${key}/small`]);
			const usage = `/acp/usage?id=${key}`;
			const owner = (await api("GET", usage)).json.quotas[0];
			expect(owner).toMatchObject({ label: "@octo-example", status: "unavailable", windows: [] });
			expect(owner.ownerHandle).toBeUndefined();
			const pair = await api("POST", "/pairing");
			const phone = (await app.server.inject({ method: "POST", url: "/pairing/redeem", payload: { code: pair.json.code } })).json().token;
			for (const response of [await api("GET", usage, undefined, phone), await api("GET", usage, undefined, "test-token", { [EXTENSION_CALLER_HEADER]: "test-extension" })]) {
				expect(response.json.quotas[0].label).toBe(ready.publicLabel);
				expect(JSON.stringify(response.json)).not.toContain("octo-example");
			}
			const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-copilot", model: key })).json.id;
			const chat = `/sessions/${id}`;
			const send = async (text: string) => {
				expect((await api("POST", `${chat}/messages`, { text, interactive: true })).status).toBe(202);
				await untilIdle(id);
				return (await transcript(id)).at(-1);
			};
			try {
				expect(await send("say hello")).toMatchObject({ provider: "acp-copilot", model: key, content: [{ type: "text", text: "hello" }] });
				expect((await api("GET", `${chat}/acp/approval`)).json.policy).toBe("ask");
				await api("POST", `${chat}/messages`, { text: "ask permission" });
				await asked(id);
				await api("POST", `${chat}/abort`);
				await untilIdle(id);
				expect((await transcript(id)).at(-1).stopReason).toBe("aborted");
				expect((await api("PUT", `${chat}/acp/approval`, { policy: "deny" })).status).toBe(200);
				expect((await send("ask permission")).content[0].text).toBe("cancelled");
				expect((await send("use tool")).content[0].text).toBe("finished");
				expect((await transcript(id)).at(-2)).toMatchObject({ role: "toolResult", isError: false, toolCallId: "a" });
				expect((await api("PATCH", chat, { model: `${key}/big` })).status).toBe(200);
				expect((await send("use pipaya with model")).content[0].text).toBe("load/big: No goal is currently set for this session.");
				expect(await api("PATCH", chat, { provider: "acp-claude", model: "claude1" })).toMatchObject({ status: 400, json: { error: { code: "agent_locked" } } });
			} finally { await api("DELETE", chat); }
		} finally { await api("PUT", "/acp/profiles", { profiles: PROFILES }); }
	}, 15_000);

	test("Copilot asks once, resumes on the original connection and never preconfigures storage", async () => {
		const key = (await api("POST", "/acp/profiles/add", { agent: "copilot" })).json.added;
		const folder = join(dir, "acp-profiles", key);
		const login = `/acp/profiles/${key}/login`;
		try {
			mkdirSync(folder, { recursive: true, mode: 0o700 });
			writeFileSync(join(folder, ".fake-plaintext-required"), "");
			expect((await api("POST", `${login}?plaintext=1`)).status).toBe(400);
			const first = (await api("POST", login)).json;
			const path = `/acp/logins/${first.id}`;
			const approve = (allowPlaintext = true) => api("POST", `${path}/consent`, { allowPlaintext });
			expect((await approve()).status).toBe(409);
			const asking = await loginUntil(path, s => s.needsPlaintext);
			expect(asking).toMatchObject({ status: "running", needsPlaintext: true, needsCode: false });
			expect(asking.userCode).toBeUndefined();
			expect((await approve(false)).status).toBe(400);
			expect((await approve()).json).toMatchObject({ id: first.id, status: "running" });
			expect((await approve()).status).toBe(409);
			expect((await loginUntil(path, s => s.status !== "running")).status).toBe("done");
			expect(readFileSync(join(folder, ".fake-log"), "utf8")).toBe("login\n");
			expect(existsSync(join(folder, "settings.json"))).toBe(false);
			expect(existsSync(join(folder, MARK))).toBe(true);
		} finally { await api("PUT", "/acp/profiles", { profiles: PROFILES }); }
	}, 15_000);

	test("a first sign-in with a complete account record needs no second CLI for the owner label", async () => {
		const key = (await api("POST", "/acp/profiles/add", { agent: "copilot" })).json.added;
		const folder = join(dir, "acp-profiles", key);
		const profiles = (app.sessions as any).acp.profiles;
		const lookup = spyOn(profiles, "quotaCommand");
		try {
			mkdirSync(folder, { recursive: true, mode: 0o700 });
			writeFileSync(join(folder, ".fake-first-user"), "");
			writeFileSync(join(folder, ".fake-confirm"), "");
			const result = await api("POST", `/acp/profiles/${key}/login`);
			const done = await loginUntil(`/acp/logins/${result.json.id}`, s => s.status !== "running");
			expect(done.status).toBe("done");
			expect(JSON.stringify(done)).not.toContain("octo-first");
			const owner = (await api("GET", `/acp/usage?id=${key}`)).json.quotas[0];
			expect(owner.label).toBe("@octo-first");
			expect(lookup.mock.calls.some(([id]) => id === key)).toBe(false);
		} finally { lookup.mockRestore(); await api("PUT", "/acp/profiles", { profiles: PROFILES }); }
	});

	test("the plaintext fallback is allowed for one sign-in only and is never remembered", async () => {
		const key = (await api("POST", "/acp/profiles/add", { agent: "copilot" })).json.added;
		const folder = join(dir, "acp-profiles", key);
		const login = `/acp/profiles/${key}/login`;
		try {
			mkdirSync(folder, { recursive: true, mode: 0o700 });
			writeFileSync(join(folder, ".fake-plaintext-required"), "");
			writeFileSync(join(folder, ".fake-wait-device"), "");
			const first = (await api("POST", login)).json;
			const path = `/acp/logins/${first.id}`;
			const allow = (body: unknown = { allowPlaintext: true }) => api("POST", `${path}/allow-fallback`, body);
			expect((await loginUntil(path, s => s.url)).canAllowFallback).toBe(true);
			expect((await allow({})).status).toBe(400);
			expect((await allow({ allowPlaintext: false })).status).toBe(400);
			const allowed = (await allow()).json;
			expect(allowed).toMatchObject({ id: first.id, status: "running" });
			expect(allowed.canAllowFallback).toBeUndefined();
			// one decision per sign-in: a replay is refused, not a second answer
			expect((await allow()).status).toBe(409);
			writeFileSync(join(folder, ".fake-confirm"), "");
			expect((await loginUntil(path, s => s.status !== "running")).status).toBe("done");
			expect(existsSync(join(folder, "settings.json"))).toBe(false);
			expect(existsSync(join(folder, MARK))).toBe(true);
			// the same folder asks again on the next sign-in: nothing was authorized for good
			let restart = await api("POST", login);
			for (let i = 0; i < 50 && restart.status === 409; i++) { await Bun.sleep(20); restart = await api("POST", login); }
			expect(restart.status).toBe(200);
			expect(restart.json.id).not.toBe(first.id);
			const second = `/acp/logins/${restart.json.id}`;
			expect((await loginUntil(second, s => s.needsPlaintext)).needsPlaintext).toBe(true);
			expect((await api("DELETE", second)).json.status).toBe("cancelled");
			// a cancelled sign-in has no pending decision left to give
			expect((await api("POST", `${second}/allow-fallback`, { allowPlaintext: true })).status).toBe(409);
		} finally { await api("PUT", "/acp/profiles", { profiles: PROFILES }); }
	}, 15_000);

	test("a custom Copilot folder cannot receive file storage consent", async () => {
		const configDir = join(dir, "external");
		mkdirSync(configDir, { recursive: true, mode: 0o700 });
		writeFileSync(join(configDir, ".fake-plaintext-required"), "");
		try {
			const custom = { id: "external", label: "External", agent: "copilot", configDir, enabled: true };
			expect((await api("PUT", "/acp/profiles", { profiles: [custom] })).status).toBe(200);
			const path = `/acp/logins/${(await api("POST", "/acp/profiles/external/login")).json.id}`;
			expect((await loginUntil(path, s => s.status !== "running")).status).toBe("error");
			expect((await api("POST", `${path}/consent`, { allowPlaintext: true })).status).toBe(400);
			expect((await api("POST", `${path}/allow-fallback`, { allowPlaintext: true })).status).toBe(400);
			expect(existsSync(join(configDir, MARK))).toBe(false);
		} finally { await api("PUT", "/acp/profiles", { profiles: PROFILES }); }
	});

	test("a prompt streams through the agent and is stored like any reply", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		expect((await api("POST", `/sessions/${id}/messages`, { text: "say hello" })).status).toBe(202);
		await untilIdle(id);
		const msgs = await transcript(id);
		const last = msgs.at(-1);
		expect(msgs.map((m) => m.role)).toEqual(["user", "assistant"]);
		expect(last).toMatchObject({ role: "assistant", provider: "acp-claude", model: "claude1", stopReason: "stop" });
		expect(last.content).toEqual([{ type: "text", text: "hello" }]);
		// the CLI's own session id is kept so a restart resumes it
		const db = new Database(join(dir, "db.sqlite"), { strict: true });
		try {
			expect(db.query("SELECT profile_id, acp_session_id FROM acp_sessions WHERE session_id = $sid").get({ sid: id })).toEqual({ profile_id: "claude1", acp_session_id: "fake-1" });
		} finally { db.close(); }
	});

	test("tool calls and results land in the transcript", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-codex", model: "codex1" })).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: "use tool" });
		await untilIdle(id);
		const msgs = await transcript(id);
		expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
		expect(msgs[1].content).toContainEqual(expect.objectContaining({ type: "toolCall", id: "a", name: "read", arguments: { path: "a" } }));
		expect(msgs[2]).toMatchObject({ toolCallId: "a", isError: false, content: [{ type: "text", text: "abc" }] });
		expect(msgs[3].content).toEqual([{ type: "text", text: "finished" }]);
	});

	test("a permission request is a question; the answer goes back to the agent", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: "ask permission" });
		let q: any;
		for (let i = 0; i < 200 && !q; i++) {
			q = (await api("GET", `/questions?sessionId=${id}`)).json.questions[0];
			if (!q) await Bun.sleep(20);
		}
		expect(q).toMatchObject({ question: "Allow: Run??", options: ["Allow"], recommended: "Allow", allowFreeText: false });
		expect((await api("POST", `/sessions/${id}/questions/${q.toolCallId}`, { answer: "Allow" })).status).toBe(200);
		await untilIdle(id);
		const last = (await transcript(id)).at(-1);
		expect(last.content).toEqual([{ type: "text", text: "yes" }]);
	});

	test("an unrelated switch keeps a CLI grant, but changing the bridge retires it and reports muted Ask", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id;
		const path = `/sessions/${id}`;
		const run = async (text: string) => {
			expect((await api("POST", `${path}/messages`, { text, interactive: true })).status).toBe(202);
			await untilIdle(id);
			return (await transcript(id)).at(-1).content[0].text;
		};
		try {
			await run("warm");
			expect((await api("PUT", `${path}/acp/approval`, { policy: "once" })).json.policy).toBe("once");
			expect((await api("PUT", "/configuration/tools", { disabled: ["glob"] })).status).toBe(200);
			expect(await run("ask permission")).toBe("yes");
			expect((await api("PATCH", path, { toolOverrides: { ask_user: false } })).status).toBe(200);
			expect(await run("ask permission")).toBe("cancelled");
			expect((await api("GET", `${path}/acp/approval`)).json).toEqual({ policy: "ask", muted: true });
		} finally {
			await api("PUT", "/configuration/tools", { disabled: [], approvalMode: "smart" });
			await api("DELETE", path);
		}
	});

	test("CLI approval starts in ask mode and owner choices never grant persistent access", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id;
		const path = `/sessions/${id}`;
		try {
			await api("POST", `${path}/messages`, { text: "warm" });
			await untilIdle(id);
			expect((await api("GET", `${path}/acp/approval`)).json.policy).toBe("ask");
			for (const [policy, text, result] of [["deny", "ask permission", "cancelled"], ["once", "ask permission", "yes"], ["once", "ask permanent", "cancelled"]]) {
				expect((await api("PUT", `${path}/acp/approval`, { policy })).status).toBe(200);
				await api("POST", `${path}/messages`, { text, interactive: true });
				await untilIdle(id);
				expect((await transcript(id)).at(-1).content[0].text).toBe(result);
			}
		} finally { await api("DELETE", path); }
	});

	test("extensions and internal sends cannot use the owner's CLI approval preference", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		const path = `/sessions/${id}`;
		try {
			await app.sessions.send(id, { text: "warm" });
			await untilIdle(id);
			expect((await api("PUT", `${path}/acp/approval`, { policy: "once" })).status).toBe(200);
			for (const headers of [{ [EXTENSION_CALLER_HEADER]: "test-extension" }, { "x-pipaya-automated": "1" }, {}, null] as (Record<string, string> | null)[]) {
				if (headers) expect((await api("POST", `${path}/messages`, { text: "ask permission", interactive: !!Object.keys(headers).length }, "test-token", headers)).status).toBe(202);
				else await app.sessions.send(id, { text: "ask permission" });
				await asked(id);
				const q = (await api("GET", `/questions?sessionId=${id}`)).json.questions[0];
				expect(q.permission).toBe(true);
				expect((await api("POST", `${path}/questions/${q.toolCallId}`, { answer: "Allow", requestedAt: q.requestedAt })).status).toBe(200);
				await untilIdle(id);
			}
		} finally { await api("DELETE", path); }
	});

	test("a peer prompt queued behind the owner's turn cannot inherit CLI auto approval", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		const path = `/sessions/${id}`;
		try {
			await app.sessions.send(id, { text: "ask permission" });
			await asked(id);
			const first = (await api("GET", `/questions?sessionId=${id}`)).json.questions[0];
			expect((await api("PUT", `${path}/acp/approval`, { policy: "once" })).status).toBe(200);
			await app.sessions.send(id, { text: "ask permission", mode: "follow_up", origin: "peer" });
			await api("POST", `${path}/questions/${first.toolCallId}`, { answer: "Allow" });
			await asked(id);
			const second = (await api("GET", `/questions?sessionId=${id}`)).json.questions[0];
			expect(second.permission).toBe(true);
			expect(second.requestedAt).toBeGreaterThan(first.requestedAt);
			expect((await api("POST", `${path}/questions/${second.toolCallId}`, { answer: "Allow", requestedAt: first.requestedAt })).status).toBe(404);
			await api("POST", `${path}/questions/${second.toolCallId}`, { answer: "Allow" });
			await untilIdle(id);
		} finally { await api("DELETE", path); }
	});

	test("owner opt-in auto-approves one-time CLI permissions but never persistent grants or explicit denial", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id;
		const path = `/sessions/${id}`;
		try {
			expect((await api("PUT", "/configuration/tools", { disabled: ["ask_user"], approvalMode: "off" })).status).toBe(200);
			for (const [text, expected, policy] of [["ask permission", "yes"], ["ask permanent", "cancelled"], ["ask permission", "cancelled", "deny"]]) {
				if (policy) expect((await api("PUT", `${path}/acp/approval`, { policy })).status).toBe(200);
				await api("POST", `${path}/messages`, { text, interactive: true });
				await untilIdle(id);
				expect((await transcript(id)).at(-1).content[0].text).toBe(expected);
			}
			expect((await api("PUT", `${path}/acp/approval`, { policy: "ask" })).json.policy).toBe("ask");
			await api("POST", `${path}/messages`, { text: "ask permission", interactive: true });
			await untilIdle(id);
			expect((await transcript(id)).at(-1).content[0].text).toBe("cancelled");
			expect(app.bus.history({ sessionId: id, after: 0, limit: 200 }).some(e => e.type === "question_requested")).toBe(false);
		} finally {
			await api("PUT", "/configuration/tools", { disabled: [], approvalMode: "smart" });
			await api("DELETE", path);
		}
	});

	test("Off retains CLI restrictions but never a grant when idle eviction replaces the agent", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id;
		const path = `/sessions/${id}`;
		const sessions = app.sessions as any;
		try {
			await api("PUT", "/configuration/tools", { disabled: ["ask_user"], approvalMode: "off" });
			await api("POST", `${path}/messages`, { text: "warm" });
			await untilIdle(id);
			for (const policy of ["deny", "ask", "once"]) {
				expect((await api("PUT", `${path}/acp/approval`, { policy })).status).toBe(200);
				const expected = policy === "once" ? "ask" : policy;
				expect(sessions.store.cliRestriction(id)).toBe(expected);
				sessions.live.get(id).lastActive = 0;
				sessions.evictIdle();
				expect(sessions.live.has(id)).toBe(false);
				await api("POST", `${path}/messages`, { text: "ask permission", interactive: true });
				await untilIdle(id);
				expect((await api("GET", `${path}/acp/approval`)).json.policy).toBe(expected);
				expect((await transcript(id)).at(-1).content[0].text).toBe("cancelled");
			}
		} finally {
			await api("PUT", "/configuration/tools", { disabled: [], approvalMode: "smart" });
			await api("DELETE", path);
		}
		expect(sessions.store.cliRestriction(id)).toBeUndefined();
	}, 15000);

	test("legacy and session opt-outs decline instead of asking or granting; restoring questions prompts again", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-codex", model: "codex1" })).json.id as string;
		const path = `/sessions/${id}`;
		try {
			for (const local of [false, true]) {
				if (local) expect((await api("PATCH", path, { toolOverrides: { ask_user: false } })).status).toBe(200);
				expect((await api("PUT", "/configuration/tools", { disabled: local ? [] : ["ask_user"] })).status).toBe(200);
				expect((await api("POST", `${path}/messages`, { text: "ask permission", interactive: true })).status).toBe(202);
				await untilIdle(id);
				expect((await transcript(id)).at(-1).content[0].text).toBe("cancelled");
			}
			expect(app.bus.history({ sessionId: id, after: 0, limit: 200 }).some(e => e.type === "question_requested")).toBe(false);
			expect((await api("PUT", "/configuration/tools", { disabled: ["ask_user"], approvalMode: "off" })).status).toBe(200);
			expect((await api("PATCH", path, { toolOverrides: { ask_user: true } })).status).toBe(200);
			await api("POST", `${path}/messages`, { text: "ask permission", interactive: true });
			await asked(id);
			const q = (await api("GET", `/questions?sessionId=${id}`)).json.questions[0];
			expect(q).toMatchObject({ permission: true, options: ["Allow"] });
			await api("POST", `${path}/questions/${q.toolCallId}`, { answer: "Allow" });
			await untilIdle(id);
			expect((await transcript(id)).at(-1).content[0].text).toBe("yes");
		} finally {
			await api("PUT", "/configuration/tools", { disabled: [], approvalMode: "smart" });
			await api("DELETE", path);
		}
	});

	test("Off follows an owner follow-up, not the internal prompt ahead of it or automation after it", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		const path = `/sessions/${id}`;
		try {
			expect((await api("PUT", "/configuration/tools", { disabled: ["ask_user"], approvalMode: "off" })).status).toBe(200);
			await app.sessions.send(id, { text: "ask permission" });
			expect((await api("POST", `${path}/messages`, { text: "ask permission", mode: "follow_up", interactive: true })).json.accepted).toBe("follow_up");
			await untilIdle(id);
			const callers: Record<string, string>[] = [{ "x-pipaya-automated": "1" }, { [EXTENSION_CALLER_HEADER]: "test-extension" }];
			for (const headers of callers) {
				expect((await api("POST", `${path}/messages`, { text: "ask permission", interactive: true }, "test-token", headers)).status).toBe(202);
				await untilIdle(id);
			}
			const pair = await api("POST", "/pairing");
			const phone = (await app.server.inject({ method: "POST", url: "/pairing/redeem", payload: { code: pair.json.code } })).json().token;
			expect((await api("POST", `${path}/messages`, { text: "ask permission", interactive: true }, phone)).status).toBe(202);
			await untilIdle(id);
			const replies = (await transcript(id)).filter(m => m.role === "assistant" && m.stopReason === "stop");
			expect(replies.map(m => m.content[0].text)).toEqual(["cancelled", "yes", "cancelled", "cancelled", "cancelled"]);
			expect(app.bus.history({ sessionId: id, after: 0, limit: 200 }).some(e => e.type === "question_requested")).toBe(false);
		} finally {
			await api("PUT", "/configuration/tools", { disabled: [], approvalMode: "smart" });
			await api("DELETE", path);
		}
	});

	test("mandatory Always ask takes precedence over a local question opt-out and one-time grants", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		const path = `/sessions/${id}`;
		try {
			expect((await api("PUT", "/configuration/tools", { disabled: [], approvalMode: "always" })).status).toBe(200);
			expect((await api("PATCH", path, { toolOverrides: { ask_user: false } })).status).toBe(200);
			await app.sessions.send(id, { text: "warm" });
			await untilIdle(id);
			expect((await api("PUT", `${path}/acp/approval`, { policy: "once" })).json.policy).toBe("ask");
			await api("POST", `${path}/messages`, { text: "ask permission", interactive: true });
			await asked(id);
			expect((await api("GET", `/questions?sessionId=${id}`)).json.questions[0]).toMatchObject({ permission: true, options: ["Allow"] });
			await api("POST", `${path}/abort`);
			await untilIdle(id);
		} finally {
			await api("PUT", "/configuration/tools", { disabled: [], approvalMode: "smart" });
			await api("DELETE", path);
		}
	});

	test("an ACP watcher does not receive a permission notice it already answered", async () => {
		const make = async () => (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		const [watcher, asker] = [await make(), await make()];
		const store = (app.sessions as unknown as { store: SessionStore }).store;
		const waiting = Promise.withResolvers<void>();
		const queued = Promise.withResolvers<void>();
		const off = app.bus.subscribe((e) => {
			if (e.type === "question_requested") waiting.resolve();
			if (e.type === "message_queued" && (e.data as { text: string }).text.includes("is waiting for an answer")) queued.resolve();
		}, watcher);
		try {
			await app.sessions.send(watcher, { text: "ask permission" });
			await waiting.promise;
			store.watch(asker, watcher);
			await app.sessions.send(asker, { text: "ask permission" });
			await queued.promise;
			// Keep the watcher on its first turn while it answers the peer and the peer finishes.
			expect(app.sessions.peers.answer(watcher, app.sessions.get(asker).name!, { answer: "Allow" })).toContain("Answered");
			await untilIdle(asker);
			await app.sessions.peers.send(asker, app.sessions.get(watcher).name!, "ordinary peer message");
			app.sessions.delete(asker);
			expect(app.sessions.status(watcher).queuedMessages.some((q) => q.text.includes("is waiting for an answer"))).toBe(false);
			const { json } = await api("GET", `/questions?sessionId=${watcher}`);
			expect((await api("POST", `/sessions/${watcher}/questions/${json.questions[0].toolCallId}`, { answer: "Allow" })).status).toBe(200);
			await untilIdle(watcher);
			const inputs = (await transcript(watcher)).filter((m) => m.role === "user");
			expect(JSON.stringify(inputs)).not.toContain("is waiting for an answer");
			expect(JSON.stringify(inputs)).toContain("ordinary peer message");
		} finally {
			off();
			await api("DELETE", `/sessions/${watcher}`);
			if (store.get(asker)) await api("DELETE", `/sessions/${asker}`);
		}
	});

	test("ACP skips a notice resolved after dequeue and gives the next message to the CLI once", async () => {
		const make = async () => (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		const [watcher, asker] = [await make(), await make()];
		const { store, live } = app.sessions as unknown as { store: SessionStore; live: Map<string, Live> };
		const { promise: paused, resolve: pause } = Promise.withResolvers<void>();
		const { promise: resume, resolve: release } = Promise.withResolvers<void>();
		const { promise: waiting, resolve: onWaiting } = Promise.withResolvers<string>();
		const { promise: queued, resolve: onQueued } = Promise.withResolvers<void>();
		const off = app.bus.subscribe((e) => {
			if (e.type === "question_requested") onWaiting((e.data as { toolCallId: string }).toolCallId);
			if (e.type === "message_queued" && (e.data as { text: string }).text.includes("is waiting for an answer")) onQueued();
		}, watcher);
		const prompts: string[] = [];
		const request = AcpRpc.prototype.request;
		const requests = spyOn(AcpRpc.prototype, "request").mockImplementation(function (this: AcpRpc, method, params, onReply) {
			if (method === "session/prompt") prompts.push(JSON.stringify(params.prompt));
			return request.call(this, method, params, onReply);
		});
		try {
			await app.sessions.send(watcher, { text: "ask permission" });
			const watcherQuestion = await waiting;
			store.watch(asker, watcher);
			await app.sessions.send(asker, { text: "ask permission" });
			await queued;
			await app.sessions.send(watcher, { text: "next ACP prompt", mode: "follow_up", clientRequestId: "follow-up-1" });
			// Hold the already-dequeued notice inside ACP startup, before the session/prompt RPC.
			const acp = live.get(watcher)!.acp as unknown as { restoreModes: () => Promise<void> };
			const restore = acp.restoreModes.bind(acp);
			acp.restoreModes = async () => { pause(); await resume; await restore(); };
			expect((await api("POST", `/sessions/${watcher}/questions/${watcherQuestion}`, { answer: "Allow" })).status).toBe(200);
			await paused;
			expect(app.sessions.status(watcher).queuedMessages.map((m) => m.text)).toEqual(["next ACP prompt"]);
			expect(app.sessions.peers.answer(watcher, app.sessions.get(asker).name!, { answer: "Allow" })).toContain("Answered");
			await untilIdle(asker);
			release();
			await untilIdle(watcher);
			expect(prompts.filter((p) => p.includes("next ACP prompt"))).toHaveLength(1);
			const echoed = app.bus.history({ sessionId: watcher, after: 0, limit: 100 }).filter(e => e.type === "message_end" && (e.data as { clientRequestId?: string }).clientRequestId === "follow-up-1");
			expect(echoed).toHaveLength(1);
			expect(prompts.join("\n")).not.toContain("is waiting for an answer");
			expect(JSON.stringify(await transcript(watcher))).not.toContain("is waiting for an answer");
		} finally {
			release();
			off();
			requests.mockRestore();
			await api("DELETE", `/sessions/${watcher}`);
			await api("DELETE", `/sessions/${asker}`);
		}
	});

	test("abort stops a hanging agent", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		const path = `/sessions/${id}`;
		try {
			expect((await api("POST", path + "/messages", { text: "hang" })).status).toBe(202);
			// Wait for actual output inside session/prompt, without depending on boundaries of ephemeral text chunks.
			let status;
			for (let i = 0; i < 125; i++) {
				status = (await api("GET", path + "/status")).json;
				if (status.streamingMessage?.content?.some((block: { text?: string }) => block.text === "waiting…")) break;
				if (!status.running) break;
				await Bun.sleep(20);
			}
			expect(status).toMatchObject({ running: true, streamingMessage: { content: [{ type: "text", text: "waiting…" }] } });
			expect((await api("POST", path + "/abort")).json).toEqual({ aborted: true });
			await untilIdle(id);
			expect((await transcript(id)).at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
		} finally { await api("DELETE", path); }
	});

	test("abort releases a peer run waiting for before_agent_start and allows the next prompt", async () => {
		const { id } = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json;
		const path = `/sessions/${id}`;
		const started = Promise.withResolvers<void>();
		const outcomes: unknown[] = [];
		const off = app.bus.subscribe(({ type, data }) => {
			if (type === "run_started") started.resolve();
			if (type === "run_finished") outcomes.push(data);
		}, id);
		try {
			await app.sessions.send(id, { text: "pending ACP hook", origin: "peer" });
			await started.promise;
			expect((await api("POST", path + "/abort")).json).toEqual({ aborted: true });
			await untilIdle(id);
			expect(outcomes).toMatchObject([{ status: "aborted", cause: "user", origin: "peer" }]);
			expect(await transcript(id)).toEqual([]);
			expect((await api("POST", path + "/abort")).json).toEqual({ aborted: false });
			await api("POST", path + "/messages", { text: "say hello" });
			await untilIdle(id);
			expect(outcomes.at(-1)).toMatchObject({ status: "ok" });
			expect((await transcript(id)).at(-1)?.content).toEqual([{ type: "text", text: "hello" }]);
		} finally { off(); await api("DELETE", path); }
	});

	test("abort cancels an unaccepted ACP send without waiting for a stalled input hook", async () => {
		const { id } = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json;
		const path = `/sessions/${id}`;
		try {
			const pending = app.sessions.send(id, { text: "pending input hook" });
			expect(app.sessions.abort(id)).toBe(true);
			await expect(pending).rejects.toMatchObject({ status: 409, data: { reason: "stopped" } });
			expect(app.bus.history({ sessionId: id, after: 0, limit: 100 }).map((e) => e.type)).not.toContain("run_started");
			expect((await api("GET", path + "/status")).json.running).toBe(false);
		} finally { await api("DELETE", path); }
	});

	test("a late input hook reply cannot execute a slash command after cancellation", async () => {
		const { id } = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json;
		const path = `/sessions/${id}`;
		const extensions = (app.sessions as any).ext;
		const original = extensions.emit.bind(extensions);
		const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
		const emit = spyOn(extensions, "emit").mockImplementation(async (event: unknown, ...args: unknown[]) => {
			if (event === "input") { entered.resolve(); await release.promise; }
			return original(event, ...args);
		});
		const cmd = spyOn(extensions, "runCommand");
		try {
			const send = app.sessions.send(id, { text: "/cli-do-not-run" });
			await entered.promise;
			expect(app.sessions.abort(id)).toBe(true);
			await expect(send).rejects.toMatchObject({ data: { reason: "stopped" } });
			release.resolve();
			await Bun.sleep(25);
			expect(cmd).not.toHaveBeenCalled();
			expect(app.bus.history({ sessionId: id, after: 0, limit: 100 }).map((e) => e.type)).not.toContain("run_started");
		} finally { release.resolve(); emit.mockRestore(); cmd.mockRestore(); await api("DELETE", path); }
	});

	test("cancellation resolves ACP permission, dequeues admitted follow-ups and refuses late follow-ups", async () => {
		process.env.FAKE_ACP_CANCEL_DELAY = "200";
		const { id } = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json;
		const path = `/sessions/${id}`;
		const asked = Promise.withResolvers<void>();
		const observed: { type: string; data: unknown }[] = [];
		const off = app.bus.subscribe(({ type, data }) => {
			if (type === "question_requested") asked.resolve();
			if (/^(question_|message_dequeued|run_finished)/.test(type)) observed.push({ type, data });
		}, id);
		try {
			await api("POST", path + "/messages", { text: "ask permission" });
			await asked.promise;
			const item = { text: "queued follow-up", mode: "follow_up", clientRequestId: "queue-1" };
			expect((await api("POST", path + "/messages", item)).json.accepted).toBe("follow_up");
			const [first, second] = [app.sessions.abort(id), app.sessions.abort(id)];
			expect([first, second]).toEqual([true, false]);
			const late = await api("POST", path + "/messages", { text: "late follow-up", mode: "follow_up" });
			expect(late.status).toBe(409);
			await untilIdle(id);
			expect(observed).toMatchObject([
				{ type: "question_requested" },
				{ type: "message_dequeued", data: { mode: "follow_up", text: "queued follow-up", reason: "stopped" } },
				{ type: "question_resolved", data: { answered: false, source: "abort" } },
				{ type: "run_finished", data: { status: "aborted" } },
			]);
			expect((await api("GET", path + "/status")).json).toMatchObject({ running: false, queued: false, pendingQuestions: 0 });
			expect((await api("POST", path + "/messages", { ...item, mode: "prompt" })).json.accepted).toBe("prompt");
			await untilIdle(id);
			expect((await transcript(id)).at(-1)?.content).toEqual([{ type: "text", text: item.text }]);
		} finally { delete process.env.FAKE_ACP_CANCEL_DELAY; off(); await api("DELETE", path); }
	});

	if (process.platform !== "win32") test("a replacement ACP agent waits for the old process to actually exit", async () => {
		const logFile = join(dir, "acp-lifecycle.log");
		process.env.FAKE_ACP_LIFECYCLE = logFile;
		const { id } = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json;
		const path = `/sessions/${id}`;
		try {
			await app.sessions.send(id, { text: "say hello" });
			await untilIdle(id);
			app.sessions.update(id, { model: "claude1/small" });
			await app.sessions.send(id, { text: "say hello" });
			await untilIdle(id);
			const lines = readFileSync(logFile, "utf8").trim().split("\n").filter((line) => !line.startsWith("set "));
			expect(lines.map((line) => line.split(" ")[0])).toEqual(["open", "close", "open"]);
			expect(lines[0]?.slice(5)).toBe(lines[1]?.slice(6));
			expect(app.bus.history({ sessionId: id, after: 0, limit: 100 }).filter((e) => e.type === "run_finished").map((e) => e.data)).toMatchObject([{ status: "ok" }, { status: "ok" }]);
		} finally { delete process.env.FAKE_ACP_LIFECYCLE; await api("DELETE", path); }
	});

	test("the first ACP prompt reaches the CLI without enumerating unrelated providers", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id;
		const refresh = spyOn(app.sessions, "refreshChatModels");
		try {
			expect((await api("POST", `/sessions/${id}/messages`, { text: "which model" })).status).toBe(202);
			await untilIdle(id);
			expect((await transcript(id)).at(-1)?.content).toEqual([{ type: "text", text: expect.stringMatching(/^default\//) }]);
			expect(refresh).not.toHaveBeenCalled();
		} finally {
			refresh.mockRestore();
			await api("DELETE", `/sessions/${id}`);
		}
	});

	if (process.platform !== "win32") test("a new chat starts its CLI before the first prompt, which reuses it; warming is limited and never for extensions", async () => {
		const logFile = join(dir, "acp-warm.log");
		process.env.FAKE_ACP_LIFECYCLE = logFile;
		const opens = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter((l) => l.startsWith("open")).length : 0);
		const made: string[] = [];
		const create = async () => { const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string; made.push(id); return id; };
		const until = async (n: number) => { for (let i = 0; i < 200 && opens() < n; i++) await Bun.sleep(15); return opens(); };
		try {
			const id = await create();
			expect(await until(1)).toBe(1); // started on create, before any prompt
			expect((await api("POST", `/sessions/${id}/acp/warm`)).json).toEqual({ warm: true });
			expect((await api("POST", `/sessions/${id}/messages`, { text: "which model" })).status).toBe(202);
			await untilIdle(id);
			expect((await transcript(id)).at(-1)?.content).toEqual([{ type: "text", text: expect.stringMatching(/^default\//) }]);
			expect(opens()).toBe(1); // the prompt went to the process the warm-up started
			// the app can warm again (opening the chat, typing); an extension cannot start processes this way
			expect((await api("POST", `/sessions/${id}/acp/warm`, undefined, "test-token", { [EXTENSION_CALLER_HEADER]: "test-extension" })).status).toBe(403);
			expect((await api("POST", "/sessions/nonexistent/acp/warm")).status).toBe(404);
			// a closed chat is not started again
			const closed = await create();
			await api("PATCH", `/sessions/${closed}`, { closed: true });
			expect((await api("POST", `/sessions/${closed}/acp/warm`)).json).toEqual({ warm: false });
			for (let i = 0; i < 100 && (app.sessions as any).live.get(closed); i++) await Bun.sleep(10);
			expect((app.sessions as any).live.get(closed)).toBeUndefined();
			// at most a few idle CLIs stay up: warming more stops the least recently used one
			for (let i = 0; i < 4; i++) { await create(); await until(opens() + 1); }
			for (let i = 0; i < 100 && (app.sessions as any).live.get(id); i++) await Bun.sleep(10);
			expect((app.sessions as any).live.get(id)).toBeUndefined();
			const warm = [...(app.sessions as any).live.values()].filter((l: any) => l.acp?.warmed);
			expect(warm.length).toBeLessThanOrEqual(4);
		} finally {
			delete process.env.FAKE_ACP_LIFECYCLE;
			for (const id of made) await api("DELETE", `/sessions/${id}`);
		}
	});

	test("a native cancelled reply publishes aborted even without a server abort", async () => {
		const { id } = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json;
		const path = `/sessions/${id}`;
		try {
			await app.sessions.send(id, { text: "native cancelled" });
			await untilIdle(id);
			const finished = app.bus.history({ sessionId: id, after: 0, limit: 100 }).filter((e) => e.type === "run_finished");
			expect(finished).toMatchObject([{ data: { status: "aborted" } }]);
			expect((await transcript(id)).at(-1)).toMatchObject({ stopReason: "aborted" });
		} finally { await api("DELETE", path); }
	});

	test("compaction is refused; a scheduled task runs the chat's CLI, its approvals answered once without a person", async () => {
		// a chat made for scheduled tasks, on a CLI model (as when the new-chat default is one)
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1", scheduled: true })).json.id as string;
		try {
			expect((await api("POST", `/sessions/${id}/compact`, {})).status).toBe(400);
			const made = await api("POST", "/schedules", { sessionId: id, prompt: "ask then run", kind: "once", runAt: Date.now() + 60 * 60_000 });
			expect(made.status).toBe(201);
			const run = await api("POST", `/schedules/${made.json.id}/run`);
			expect(run.status).toBe(200);
			expect(run.json).toMatchObject({ lastStatus: "ok" });
			await untilIdle(id);
			const t = await transcript(id);
			// nobody was there to answer: allowed once (never "always"), and the run finished instead of waiting forever
			expect(t.at(-1)?.content.at(-1)).toMatchObject({ type: "text", text: "yes" });
			expect(JSON.stringify(t[0]?.content)).toContain("scheduled task");
			expect((await api("GET", "/questions")).json.questions ?? []).toEqual([]);
			// a person's own message still asks, and so does one that claims to come from a scheduled task
			for (const body of [{ text: "ask permission" }, { text: "ask permission", origin: "schedule" }]) {
				await api("POST", `/sessions/${id}/messages`, body);
				await asked(id);
				await api("POST", `/sessions/${id}/abort`);
				await untilIdle(id);
			}
			await api("DELETE", `/schedules/${made.json.id}`);
		} finally { await api("DELETE", `/sessions/${id}`); }
	});

	test("a task an agent made or rewrote asks a person before the CLI's tool runs; the owner saving it again makes it the owner's", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		try {
			await api("POST", `/sessions/${id}/messages`, { text: `call pipaya schedule ${JSON.stringify({ action: "create", prompt: "ask permission", inMinutes: 600 })}` });
			await untilIdle(id);
			const task = ((await api("GET", "/schedules")).json.schedules as { id: string; sessionId: string }[]).find((s) => s.sessionId === id)!;
			const ran = api("POST", `/schedules/${task.id}/run`);
			await asked(id);
			expect((await ran).json).toMatchObject({ lastStatus: "ok" });
			await api("POST", `/sessions/${id}/abort`);
			await untilIdle(id);
			// the owner writes the prompt: its runs are the owner's
			expect((await api("PATCH", `/schedules/${task.id}`, { prompt: "ask then run", enabled: true, runAt: Date.now() + 3_600_000 })).status).toBe(200);
			await api("POST", `/schedules/${task.id}/run`);
			await untilIdle(id);
			expect((await transcript(id)).at(-1)?.content.at(-1)).toMatchObject({ type: "text", text: "yes" });
			// an agent changes it again: a person is asked again
			await api("POST", `/sessions/${id}/messages`, { text: `call pipaya schedule ${JSON.stringify({ action: "update", id: task.id, prompt: "ask permission", inMinutes: 600 })}` });
			await untilIdle(id);
			const again = api("POST", `/schedules/${task.id}/run`);
			await asked(id);
			await again;
			await api("POST", `/sessions/${id}/abort`);
			await untilIdle(id);
			await api("DELETE", `/schedules/${task.id}`);
		} finally { await api("DELETE", `/sessions/${id}`); }
	});

	test("a task a paired device writes or runs asks a person; only the owner's token makes it the owner's", async () => {
		const code = (await api("POST", "/pairing")).json.code as string;
		const device = (await api("POST", "/pairing/redeem", { code })).json.token as string;
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		try {
			// "ask then run" asks; unattended it is answered "yes" and the run ends by itself
			const attended = async (token: string, task: string) => {
				const ran = api("POST", `/schedules/${task}/run`, undefined, token);
				await asked(id);
				await api("POST", `/sessions/${id}/abort`);
				await ran;
				await untilIdle(id);
			};
			const made = (await api("POST", "/schedules", { sessionId: id, prompt: "ask then run", kind: "interval", everyMs: 3_600_000 }, device)).json.id as string;
			await attended("test-token", made);
			// the owner writes it anew, then runs it from a paired device: attended
			expect((await api("PATCH", `/schedules/${made}`, { prompt: "ask permission" }, "test-token")).status).toBe(200);
			expect((await api("PATCH", `/schedules/${made}`, { prompt: "ask then run" }, "test-token")).status).toBe(200);
			await attended(device, made);
			// the owner's own run of it: unattended
			expect((await api("POST", `/schedules/${made}/run`)).json).toMatchObject({ lastStatus: "ok" });
			await untilIdle(id);
			expect((await transcript(id)).at(-1)?.content.at(-1)).toMatchObject({ type: "text", text: "yes" });
			// rewritten from the device: not the owner's again
			expect((await api("PATCH", `/schedules/${made}`, { prompt: "ask permission" }, device)).status).toBe(200);
			expect((await api("PATCH", `/schedules/${made}`, { prompt: "ask then run" }, device)).status).toBe(200);
			await attended("test-token", made);
			await api("DELETE", `/schedules/${made}`);
		} finally { await api("DELETE", `/sessions/${id}`); }
	}, 20_000);

	test("only the scheduler's own prompt of an owner's task runs unattended; anything joining the run ends that", async () => {
		const { live } = app.sessions as unknown as { live: Map<string, Live> };
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		try {
			const unattended = () => live.get(id)?.unattended === true;
			for (const join of [{ origin: "peer" as const, mode: "follow_up" as const }, { origin: "goal" as const, mode: "steer" as const }, { origin: "user" as const, mode: "follow_up" as const }]) {
				await app.sessions.send(id, { text: "hang", origin: "schedule", [ownerScheduledKey]: true });
				expect(unattended()).toBe(true);
				await app.sessions.send(id, { text: "x", ...join });
				expect(unattended()).toBe(false);
				await app.sessions.abortAndWait(id);
				await untilIdle(id);
			}
			// a scheduled prompt without the scheduler's mark (an agent's task) is attended
			await app.sessions.send(id, { text: "hang", origin: "schedule" });
			expect(unattended()).toBe(false);
			await app.sessions.abortAndWait(id);
			await untilIdle(id);
		} finally { await api("DELETE", `/sessions/${id}`); }
	});

	test("the CLI bridge requests owner permission for a model ID edit even with ask_user off", async () => {
		const provider = "bridge-edit", path = `/configuration/providers/${provider}`;
		expect((await api("PUT", path, echoProviderBody("http://127.0.0.1:1/v1"))).status).toBe(200);
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		try {
			expect((await api("PATCH", `/sessions/${id}`, { toolOverrides: { ask_user: false } })).status).toBe(200);
			const args = { action: "set", section: "models", values: { provider, model: ECHO_MODEL.id, patch: { id: "custom-chat" } } };
			await api("POST", `/sessions/${id}/messages`, { text: `call pipaya server_settings ${JSON.stringify(args)}` });
			await asked(id);
			const q = (await api("GET", `/questions?sessionId=${id}`)).json.questions[0];
			expect(q.permission).toBe(true);
			expect(q.question).toContain("custom-chat");
			expect((await api("POST", `/sessions/${id}/questions/${q.toolCallId}`, { answer: "변경 승인" })).status).toBe(200);
			await untilIdle(id);
			const saved = (await api("GET", "/configuration")).json.providers.find((p: { id: string }) => p.id === provider);
			expect(saved.models[0].id).toBe("custom-chat");
		} finally { await api("DELETE", `/sessions/${id}`); await api("DELETE", path); }
	}, 15000);

	test("the bridge's schedule tool makes a task for its own agent CLI chat", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		try {
			await api("POST", `/sessions/${id}/messages`, { text: `call pipaya schedule ${JSON.stringify({ action: "create", prompt: "noop", inMinutes: 600 })}` });
			await untilIdle(id);
			const reply = (await transcript(id)).at(-1)?.content[0]?.text as string;
			expect(reply.startsWith("ERROR ")).toBe(false);
			const mine = ((await api("GET", "/schedules")).json.schedules as { id: string; sessionId: string }[]).filter((s) => s.sessionId === id);
			expect(mine).toHaveLength(1);
			await api("DELETE", `/schedules/${mine[0]!.id}`);
		} finally { await api("DELETE", `/sessions/${id}`); }
	});

	test("delegate `more` from a CLI chat runs the subagents together; their tokens count in the session totals", async () => {
		const said = (c: unknown) => typeof c === "string" ? c : Array.isArray(c) ? c.map((p: { text?: string }) => p.text ?? "").join("") : "";
		const upstream = startEchoUpstream((body) => ({ text: `answer to ${said(body.messages.findLast((m: { role: string }) => m.role === "user")?.content).slice(0, 20)}` }));
		mkdirSync(join(ws, ".agents", "subagents"), { recursive: true });
		writeFileSync(join(ws, ".agents", "subagents", "probe2.md"), `---\ndescription: probe\nmodel: deleg-echo2/${ECHO_MODEL.id}\ntools: [read]\n---\nAnswer briefly.`);
		expect((await api("PUT", "/configuration/providers/deleg-echo2", { ...echoProviderBody(upstream.baseUrl), models: [ECHO_MODEL] })).status).toBe(200);
		process.env.FAKE_ACP_REPORT_BRIDGE = "1";
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		const seen: unknown[] = [];
		const off = app.bus.subscribe(e => { if (e.type === "tool_execution_update") seen.push(e.data); }, id);
		try {
			await api("POST", `/sessions/${id}/messages`, { text: `call pipaya delegate ${JSON.stringify({ role: "probe2", task: "alpha", more: [{ task: "beta" }, { task: "gamma" }] })}` });
			await untilIdle(id);
			const t = await transcript(id);
			const reply = t.at(-1)?.content[0]?.text as string;
			for (const [i, w] of [[1, "alpha"], [2, "beta"], [3, "gamma"]] as const) { expect(reply).toContain(`[${i}/3] probe2`); expect(reply).toContain(`answer to ${w}`); }
			expect(seen).toContainEqual(expect.objectContaining({ toolName: "delegate", partialResult: expect.objectContaining({ details: expect.objectContaining({ model: `deleg-echo2/${ECHO_MODEL.id}` }) }) }));
			// the CLI's card of the call carries the batch's summed usage and turns
			const card = t.find((m) => m.role === "toolResult" && m.toolName === "delegate") as unknown as { details: { turns: number; usage: { totalTokens: number }; batch: unknown[] } };
			expect(card.details.batch).toHaveLength(3);
			expect(card.details.turns).toBe(3);
			expect(card.details.usage.totalTokens).toBeGreaterThan(0);
			// the session's totals include the three subagents' tokens (the fake CLI's own turns report none)
			const usage = (await api("GET", `/sessions/${id}/usage`)).json as { totalTokens: number };
			expect(usage.totalTokens).toBeGreaterThanOrEqual(card.details.usage.totalTokens);
		} finally {
			off();
			delete process.env.FAKE_ACP_REPORT_BRIDGE;
			await api("DELETE", `/sessions/${id}`);
			await api("DELETE", "/configuration/providers/deleg-echo2");
			rmSync(join(ws, ".agents", "subagents", "probe2.md"), { force: true });
			upstream.stop();
		}
	});

	test("a subagent of an agent CLI chat with no model of its own runs on the default API model", async () => {
		const upstream = startEchoUpstream(() => ({ text: "PONG from api" }));
		// a role with no model of its own: the subagent would inherit the chat's CLI model
		mkdirSync(join(ws, ".agents", "subagents"), { recursive: true });
		writeFileSync(join(ws, ".agents", "subagents", "probe.md"), "---\ndescription: probe\n---\nAnswer briefly.");
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		const ask = async () => {
			await api("POST", `/sessions/${id}/messages`, { text: `call pipaya delegate ${JSON.stringify({ role: "probe", task: "say PONG" })}` });
			await untilIdle(id);
			return (await transcript(id)).at(-1)?.content[0]?.text as string;
		};
		try {
			// no API default and no fallback: a clear refusal that says what to do
			const refused = await ask();
			expect(refused.startsWith("ERROR ")).toBe(true);
			expect(refused).toContain("use a role that names an API model");
			expect((await api("PUT", "/configuration/providers/deleg-echo", { ...echoProviderBody(upstream.baseUrl), models: [ECHO_MODEL] })).status).toBe(200);
			// the fallback alone serves too
			expect((await api("PUT", "/fallback-model", { model: { provider: "deleg-echo", model: ECHO_MODEL.id } })).status).toBe(200);
			expect(await ask()).toContain("PONG from api");
			expect((await api("PUT", "/fallback-model", { model: null })).status).toBe(200);
			const before = upstream.requests.length;
			expect((await api("PUT", "/configuration/defaults", { provider: "deleg-echo", model: ECHO_MODEL.id })).status).toBe(200);
			expect(await ask()).toContain("PONG from api");
			expect(upstream.requests.length).toBeGreaterThan(before);
		} finally {
			await api("DELETE", `/sessions/${id}`);
			await api("PUT", "/configuration/defaults", null);
			await api("PUT", "/fallback-model", { model: null });
			await api("DELETE", "/configuration/providers/deleg-echo");
			rmSync(join(ws, ".agents", "subagents", "probe.md"), { force: true });
			upstream.stop();
		}
	});

	test("deleting the session ends its agent process", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: "pid" });
		await untilIdle(id);
		const pid = Number((await transcript(id)).at(-1).content[0].text);
		expect(pid).toBeGreaterThan(1);
		expect(() => process.kill(pid, 0)).not.toThrow();
		expect((await api("DELETE", `/sessions/${id}`)).status).toBeLessThan(300);
		let alive = true;
		for (let i = 0; i < 150 && alive; i++) {
			try { process.kill(pid, 0); await Bun.sleep(20); } catch { alive = false; }
		}
		expect(alive).toBe(false);
	});

	test("agent CLI profiles cannot stand in for a model API", async () => {
		const model = { provider: "acp-claude", model: "claude1" };
		for (const [url, body] of [["/fallback-model", { model }], ["/system-model", { model }], ["/compaction", { model, auto: true }]] as const) {
			const rejected = await api("PUT", url, body);
			expect(rejected.status).toBe(400);
			expect(JSON.stringify(rejected.json)).toContain("an agent CLI profile cannot");
		}
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		expect((await api("POST", `/sessions/${id}/btw`, { question: "what?" })).status).toBe(400);
	});

	test("CLI retry continues an interrupted reply without truncating history", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: "say hello" });
		await untilIdle(id);
		expect((await api("POST", `/sessions/${id}/retry`)).status).toBe(409);
		const turn = (await api("GET", `/sessions/${id}/messages`)).json.messages[0].seq as number;
		expect((await api("POST", `/sessions/${id}/rewind`, { turnSeq: turn, mode: "conversation" })).status).toBe(400);
		expect((await transcript(id)).map((m) => m.role)).toEqual(["user", "assistant"]);
		await api("POST", `/sessions/${id}/messages`, { text: "hang" });
		for (let i = 0; i < 100 && (await transcript(id)).length < 3; i++) await Bun.sleep(20);
		await api("POST", `/sessions/${id}/abort`);
		await untilIdle(id);
		const before = await transcript(id);
		expect((await api("POST", `/sessions/${id}/retry`)).status).toBe(202);
		await untilIdle(id);
		const after = await transcript(id);
		expect(after.slice(0, before.length)).toEqual(before);
		expect(after[before.length].content[0].text).toContain("Continue the interrupted task");
	});

	test("a session that has talked keeps its profile: another one is a handoff, and the CLI goes on", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: "pid" });
		await untilIdle(id);
		const first = Number((await transcript(id)).at(-1).content[0].text);
		const refused = await api("PATCH", `/sessions/${id}`, { provider: "acp-codex", model: "codex1" });
		expect(refused.status).toBe(400);
		expect(refused.json.error.code).toBe("agent_locked");
		await api("POST", `/sessions/${id}/messages`, { text: "pid" });
		await untilIdle(id);
		const last = (await transcript(id)).at(-1);
		expect(last).toMatchObject({ provider: "acp-claude", model: "claude1" });
		expect(Number(last.content[0].text)).toBe(first);
	});

	test("a switched-off profile cannot run", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "off1" }));
		expect(id.status).toBe(400);
	});

	test("no fake binaries leaked into the data folder", () => {
		expect(readdirSync(join(dir, "acp-profiles")).sort()).toEqual(expect.arrayContaining(["claude1", "codex1"]));
	});
});

describe("each account's models", () => {
	test("a peer gets its default from the first prompt without launching a competing probe", async () => {
		const profiles = (app.sessions as any).acp.profiles;
		const model = "cold-peer";
		const list = [...PROFILES, { id: model, label: "Peer account", agent: "claude", enabled: true }];
		expect((await api("PUT", "/acp/profiles", { profiles: list })).status).toBe(200);
		const refresh = spyOn(profiles, "refreshModels");
		try {
			const parent = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id;
			const child = await app.sessions.create({ cwd: ws, provider: "acp-claude", model }, parent, { listUnderParent: true });
			await app.sessions.send(child.id, { text: "hello" });
			await untilIdle(child.id);
			expect(profiles.catalogs.get(model)?.defaultModel).toBe("default");
			expect(refresh.mock.calls.some(([id]) => id === model)).toBe(false);
		} finally { refresh.mockRestore(); await api("PUT", "/acp/profiles", { profiles: PROFILES }); }
	});
	test("opening empty chats reads the selected account's default from the first chat's own CLI start, even with a pre-upgrade catalog", async () => {
		const profiles = (app.sessions as any).acp.profiles;
		const model = "cold-start";
		const list = [...PROFILES, { id: model, label: "New account", agent: "claude", enabled: true }];
		expect((await api("PUT", "/acp/profiles", { profiles: list })).status).toBe(200);
		profiles.catalogs.set(model, { models: [{ value: "big", name: "Big" }], efforts: [], currentModel: "big" });
		const refresh = spyOn(profiles, "refreshModels");
		try {
			const create = () => api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model });
			const [a, b] = await Promise.all([create(), create()]);
			for (let i = 0; i < 200 && !profiles.catalogs.get(model)?.defaultCheckedAt; i++) await Bun.sleep(15);
			expect(profiles.catalogs.get(model)?.defaultModel).toBe("default"); // not the old session's "big"
			const c = await create();
			for (const session of [a, b, c]) expect(await transcript(session.json.id)).toEqual([]);
			// each new chat starts its own CLI ahead of the first prompt, and that start reads the default: no extra probe process
			expect(refresh.mock.calls.filter(([id]) => id === model)).toHaveLength(0);
		} finally { refresh.mockRestore(); await api("PUT", "/acp/profiles", { profiles: PROFILES }); }
	});
	test("refresh reads the CLI's models; each becomes a model, with the CLI's efforts as strengths", async () => {
		expect((await api("POST", "/acp/profiles/claude1/models")).status).toBe(200);
		let claude: any;
		for (let i = 0; i < 200; i++) {
			claude = (await api("GET", "/acp/profiles")).json.profiles.find((p: any) => p.id === "claude1");
			if (claude.models.fetchedAt && !claude.models.loading) break;
			await Bun.sleep(20);
		}
		expect(claude.models.list.map((m: any) => m.id)).toEqual(["claude1/big", "claude1/small"]);
		expect(claude.models.efforts).toEqual(["low", "high", "max"]);
		const models = (await api("GET", "/models")).json.models.filter((m: any) => m.provider === "acp-claude");
		// the CLI's "default" entry is the account's own model (no suffix), not a second copy
		expect(models.map((m: any) => [m.id, m.name])).toEqual([["claude1", "Claude 1"], ["claude1/big", "Claude 1 · Big 1"], ["claude1/small", "Claude 1 · Small 1"]]);
		expect(models[1]).toMatchObject({ reasoning: true, thinkingLevels: ["low", "high", "max"], icon: "claude", serviceTiers: ["priority"] });
		// the probe selected every model once: "small" has no effort option and no fast switch, like the real adapters' lighter models
		expect(models[2].reasoning).toBe(false);
		expect(models[2].thinkingLevels).toEqual([]);
		expect(models[2].serviceTiers).toBeUndefined();
		expect(claude.models.list.map((m: any) => [m.value, m.levels, m.fast, m.known])).toEqual([["big", ["low", "high", "max"], true, true], ["small", [], false, true]]);
		// a switched-off or unknown profile is not asked
		expect((await api("POST", "/acp/profiles/off1/models")).status).toBe(400);
		expect((await api("POST", "/acp/profiles/nope/models")).status).toBe(404);
	});

	test("per-model alias, starting strength and fast mode, with what the CLI lacks refused", async () => {
		expect((await api("POST", "/acp/profiles/claude1/models")).status).toBe(200);
		for (let i = 0; i < 200; i++) {
			const c = (await api("GET", "/acp/profiles")).json.profiles.find((p: any) => p.id === "claude1");
			if (c.models.fetchedAt && !c.models.loading && c.models.list.every((m: any) => m.known)) break;
			await Bun.sleep(20);
		}
		const put = (modelOptions: unknown) => api("PUT", "/acp/profiles", { profiles: PROFILES.map((p) => (p.id === "claude1" ? { ...p, modelOptions } : p)) });
		try {
			// what the CLI does not offer on a model cannot be saved: a strength on "small", a missing one, fast on "small"
			expect((await put({ small: { defaultThinkingLevel: "high" } })).status).toBe(400);
			const rejected = await put({ big: { defaultThinkingLevel: "medium" } });
			expect(rejected.status).toBe(400);
			expect(JSON.stringify(rejected.json.error)).toContain("must be one of Low, High, Max");
			expect((await put({ small: { defaultServiceTier: "priority" } })).status).toBe(400);
			expect((await put({ big: { defaultServiceTier: "flex" } })).status).toBe(400);
			expect((await put({ big: { name: "x".repeat(81) } })).status).toBe(400);
			expect((await put({ ["m".repeat(201)]: { name: "long" } })).status).toBe(400);
			// an alias is trimmed, an empty one is dropped, the account's own entry takes none
			const ok = await put({ big: { name: "  Opus  ", defaultThinkingLevel: "high", defaultServiceTier: "priority" }, small: { name: "  " }, default: { name: "ignored" } });
			expect(ok.status).toBe(200);
			expect(ok.json.profiles.find((p: any) => p.id === "claude1").modelOptions).toEqual({ big: { name: "Opus", defaultThinkingLevel: "high", defaultServiceTier: "priority" } });
			const models = (await api("GET", "/models")).json.models.filter((m: any) => m.provider === "acp-claude" && m.id.startsWith("claude1"));
			expect(models.map((m: any) => m.name)).toEqual(["Claude 1", "Claude 1 · Opus", "Claude 1 · Small 1"]);
			expect(models[1]).toMatchObject({ defaultThinkingLevel: "high", defaultServiceTier: "priority", serviceTiers: ["priority"] });
			// a new chat starts where the model says, and the CLI is switched to it before the first turn
			const created = await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1/big" });
			expect(created.status).toBe(201);
			expect(created.json).toMatchObject({ thinkingLevel: "high", serviceTier: "priority" });
			const id = created.json.id as string;
			expect((await api("POST", `/sessions/${id}/messages`, { text: "which speed" })).status).toBe(202);
			await untilIdle(id);
			expect((await transcript(id)).at(-1).content[0].text).toBe("big/fast");
			// standard turns it off again; "small" takes no speed at all
			expect((await api("PATCH", `/sessions/${id}`, { serviceTier: "default" })).status).toBe(200);
			expect((await api("POST", `/sessions/${id}/messages`, { text: "which speed" })).status).toBe(202);
			await untilIdle(id);
			expect((await transcript(id)).at(-1).content[0].text).toBe("big/standard");
			expect((await api("PATCH", `/sessions/${id}`, { model: "claude1/small", serviceTier: "priority" })).status).toBe(400);
			const small = await api("PATCH", `/sessions/${id}`, { model: "claude1/small" });
			expect(small.status).toBe(200);
			expect(small.json.serviceTier ?? null).toBeNull();
			expect((await api("POST", `/sessions/${id}/messages`, { text: "which model" })).status).toBe(202);
			await untilIdle(id);
			expect((await transcript(id)).at(-1).content[0].text).toBe("small/default");
			// a session made on "small" never sends a strength the CLI lacks there
			const plain = await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1/small", thinkingLevel: "max" });
			expect(plain.status).toBe(201);
			expect((await api("POST", `/sessions/${plain.json.id}/messages`, { text: "which model" })).status).toBe(202);
			await untilIdle(plain.json.id);
			expect((await transcript(plain.json.id)).at(-1).content[0].text).toBe("small/default");
		} finally { await api("PUT", "/acp/profiles", { profiles: PROFILES }); }
	});

	test("endpoint defaults are scoped to one CLI and base profile, including variants", async () => {
		const claude = { provider: "acp-claude", profile: "claude1", model: "claude1/big" };
		const other = { provider: "acp-claude", profile: "other1", model: "other1" };
		const profiles = [...PROFILES, { id: other.profile, label: "private account name", agent: "claude", enabled: true }];
		const setProfiles = (profiles: typeof PROFILES) => api("PUT", "/acp/profiles", { profiles });
		const set = (payload: unknown) => api("PUT", "/configuration/endpoint-default", payload);
		try {
			expect((await setProfiles(profiles)).status).toBe(200);
			await api("GET", "/acp/profiles");
			expect((await set(other)).status).toBe(400); // installed, but known logged out
			const login = await api("POST", `/acp/profiles/${other.profile}/login`);
			expect(login.status).toBe(200);
			expect((await api("POST", `/acp/logins/${login.json.id}/answer`, { code: "good-code" })).status).toBe(200);
			for (let i = 0; i < 100; i++) {
				const state = (await api("GET", `/acp/logins/${login.json.id}`)).json;
				if (state.status === "done") break;
				await Bun.sleep(20);
			}
			const views = (await api("GET", "/acp/profiles")).json.profiles;
			expect(views.find((p: any) => p.id === other.profile).setup.loggedIn).toBe(true);
			for (const wrong of [{ provider: claude.provider, model: claude.model }, { ...claude, profile: "claude1/big" },
				{ ...other, model: claude.model }, { ...claude, provider: "acp-codex" }, { ...claude, model: "claude1/not-listed" },
				{ ...claude, profile: "off1", model: "off1" }]) {
				expect((await set(wrong)).status).toBe(400);
			}
			expect((await set(claude)).json).toEqual({ endpointDefaults: [claude] });
			expect((await set(other)).json).toEqual({ endpointDefaults: [claude, other] });
			const hidden = profiles.map((p) => p.id === claude.profile ? { ...p, hiddenModels: ["big"] } : p);
			expect((await setProfiles(hidden)).status).toBe(200);
			expect((await set(claude)).status).toBe(400);
			expect((await api("GET", "/configuration")).json.endpointDefaults).toEqual([other]);
			expect((await set({ ...claude, model: null })).json).toEqual({ endpointDefaults: [other] });
			expect((await setProfiles(PROFILES)).status).toBe(200);
			expect((await set({ ...other, model: null })).json).toEqual({ endpointDefaults: [] });
		} finally {
			for (const ref of [claude, other]) await set({ ...ref, model: null });
			await setProfiles(PROFILES);
		}
	});

	test("a session on a model asks the CLI for that model and the session's strength", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1/big", thinkingLevel: "high" })).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: "which model" });
		await untilIdle(id);
		expect((await transcript(id)).at(-1).content[0].text).toBe("big/high");
		// the strength changes for the next turn; the model stays
		expect((await api("PATCH", `/sessions/${id}`, { thinkingLevel: "max" })).status).toBe(200);
		await api("POST", `/sessions/${id}/messages`, { text: "which model" });
		await untilIdle(id);
		expect((await transcript(id)).at(-1).content[0].text).toBe("big/max");
		// another model of the same account: the CLI resumes the conversation on it
		expect((await api("PATCH", `/sessions/${id}`, { provider: "acp-claude", model: "claude1/small" })).status).toBe(200);
		await api("POST", `/sessions/${id}/messages`, { text: "which model" });
		await untilIdle(id);
		expect((await transcript(id)).at(-1).content[0].text).toMatch(/^small\//);
	});

	test("the account's own model leaves the CLI on its default", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1" })).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: "which model" });
		await untilIdle(id);
		expect((await transcript(id)).at(-1).content[0].text).toMatch(/^default\//);
	});

	test("a model the account no longer offers is a clear error, not another model's answer", async () => {
		const deps = (app.sessions as any).acp;
		// the picker listed "gone" (from the last read), but the CLI no longer has it when the session opens (a plan change)
		deps.profiles.catalogs.set("claude1", { modelOption: "model", models: [{ value: "big", name: "Big" }, { value: "gone", name: "Gone" }], efforts: [] });
		deps.onCatalogChange();
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "claude1/gone" })).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: "which model" });
		await untilIdle(id);
		const last = (await transcript(id)).at(-1);
		expect(last).toMatchObject({ stopReason: "error" });
		expect(last.errorMessage).toContain("no longer offers");
	});

	test("profile ids, names and order: renaming renames the models; order is the picker's order", async () => {
		const reordered = [
			{ id: "codex1", label: "Work", agent: "codex", enabled: true },
			{ id: "claude1", label: "Personal", agent: "claude", enabled: true },
			{ id: "claude2", label: "Second", agent: "claude", enabled: true },
			{ id: "off1", label: "Off", agent: "claude", enabled: false },
		];
		expect((await api("PUT", "/acp/profiles", { profiles: reordered })).status).toBe(200);
		expect((await api("GET", "/acp/profiles")).json.profiles.map((p: any) => p.id)).toEqual(["codex1", "claude1", "claude2", "off1"]);
		const claudeModels = (await api("GET", "/models")).json.models.filter((m: any) => m.provider === "acp-claude");
		expect(claudeModels[0]).toMatchObject({ id: "claude1", name: "Personal" });
		expect(claudeModels.filter((m: any) => !m.acpAuto).at(-1)).toMatchObject({ id: "claude2", name: "Second" });
		// a profile its conversations keep their memory under cannot move to another CLI (they would lose it)
		expect((await api("PUT", "/acp/profiles", { profiles: [{ ...reordered[1], agent: "codex" }, reordered[0]] })).status).toBe(409);
		// one nobody talked to can, and loses the old CLI's models
		(app.sessions as any).acp.profiles.catalogs.set("claude2", { modelOption: "model", models: [{ value: "big", name: "Big" }], efforts: [] });
		expect((await api("PUT", "/acp/profiles", { profiles: [reordered[1], { ...reordered[2], agent: "codex" }, reordered[0]] })).status).toBe(200);
		const moved = (await api("GET", "/acp/profiles")).json.profiles.find((p: any) => p.id === "claude2");
		expect(moved.models.list).toEqual([]);
		expect((await api("PUT", "/acp/profiles", { profiles: PROFILES })).status).toBe(200);
	});

	test("hidden models leave the picker; the account's own model always stays; a bad list is cleaned", async () => {
		const deps = (app.sessions as any).acp;
		deps.profiles.catalogs.set("claude1", { modelOption: "model", models: [{ value: "default", name: "Default" }, { value: "big", name: "Big 1" }, { value: "small", name: "Small 1" }], efforts: [] });
		const hide = (hiddenModels: string[]) => api("PUT", "/acp/profiles", { profiles: PROFILES.map((p) => (p.id === "claude1" ? { ...p, hiddenModels } : p)) });
		const create = (model: string) => api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model });
		const original = await create("claude1/big");
		expect(original.status).toBe(201);
		const id = original.json.id as string;
		const configDefault = (model: string) => api("PUT", "/configuration/defaults", { provider: "acp-claude", model });
		expect((await configDefault("claude1/big")).status).toBe(200);
		expect((await api("POST", `/sessions/${id}/messages`, { text: "which model" })).status).toBe(202);
		await untilIdle(id);
		expect((await transcript(id)).at(-1).content[0].text).toMatch(/^big\//);
		expect((await hide([""])).status).toBe(400);
		const put = await hide(["big", " big ", "default", " "]);
		expect(put.status).toBe(200);
		const claude = put.json.profiles.find((p: any) => p.id === "claude1");
		expect(claude.hiddenModels).toEqual(["big"]);
		expect(claude.models.list.map((m: any) => [m.value, m.hidden])).toEqual([["big", true], ["small", false]]);
		const ids = async () => (await api("GET", "/models")).json.models.filter((m: any) => m.provider === "acp-claude").map((m: any) => m.id);
		expect(await ids()).toEqual(["claude1", "claude1/small"]);
		expect((await create("claude1/big")).status).toBe(400);
		expect((await api("POST", "/sessions", { cwd: ws, model: "acp-claude/claude1/big" })).status).toBe(400);
		expect((await configDefault("claude1/big")).status).toBe(400);
		expect((await api("PUT", "/model-roles", { roles: { test: { provider: "acp-claude", model: "claude1/big" } } })).status).toBe(400);
		expect((await api("GET", "/configuration")).json.effectiveDefaults).toBeNull();
		const other = await create("claude1/small");
		expect(other.status).toBe(201);
		expect((await api("PATCH", `/sessions/${other.json.id}`, { model: "claude1/big" })).status).toBe(400);
		// A hidden model remains usable both in the current process and after it is disposed on close.
		expect((await api("PATCH", `/sessions/${id}`, { model: "claude1/big", thinkingLevel: "high" })).status).toBe(200);
		for (const reopen of [false, true]) {
			if (reopen) {
				expect((await api("PATCH", `/sessions/${id}`, { closed: true })).status).toBe(200);
				expect((await api("PATCH", `/sessions/${id}`, { closed: false })).status).toBe(200);
			}
			expect((await api("POST", `/sessions/${id}/messages`, { text: "which model" })).status).toBe(202);
			await untilIdle(id);
			expect((await transcript(id)).at(-1).content[0].text).toBe("big/high");
		}
		expect((await api("PUT", "/configuration/defaults", null)).status).toBe(200);
		// every model hidden: the account's own default is still there
		expect((await hide(["big", "small"])).status).toBe(200);
		expect(await ids()).toEqual(["claude1"]);
		// a value the CLI no longer offers is kept (it comes back hidden if the CLI offers it again)
		expect((await hide(["gone"])).json.profiles.find((p: any) => p.id === "claude1").hiddenModels).toEqual(["gone"]);
		expect((await api("PUT", "/acp/profiles", { profiles: PROFILES })).status).toBe(200);
		expect(await ids()).toEqual(["claude1", "claude1/big", "claude1/small"]);
	});

	test("an opted-in profile takes the account name privately; a legacy or manual name stays", async () => {
		const profilesDir = join(dir, "acp-profiles");
		const signIn = (id: string, email: string, org = "org-1") =>
			writeFileSync(join(profilesDir, id, ".claude.json"), JSON.stringify({ userID: "u", oauthAccount: { emailAddress: email, organizationUuid: org, organizationName: "Acme" } }));
		expect((await api("PUT", "/acp/profiles", { profiles: [...PROFILES.map((p) => p.id === "claude1" ? { ...p, autoLabel: true } : p), { id: "claude2", label: "Claude 2", agent: "claude", enabled: true }, { id: "named", label: "Work", agent: "claude", enabled: true }] })).status).toBe(200);
		for (const id of ["claude1", "claude2", "named"]) mkdirSync(join(profilesDir, id), { recursive: true });
		signIn("claude1", "me@example.com");
		signIn("claude2", "ME@example.com");
		signIn("named", "work@example.com");
		writeFileSync(join(profilesDir, "claude1", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat-secret", subscriptionType: "max", rateLimitTier: "default_claude_max_5x" } }));
		(app.sessions as any).acp.profiles.forgetStatus("claude1");
		const res = await api("GET", "/acp/profiles");
		expect(JSON.stringify(res.json)).not.toContain("sk-ant-oat-secret");
		const byId = (id: string) => res.json.profiles.find((p: any) => p.id === id);
		expect(byId("claude1")).toMatchObject({ label: "me@example.com", publicLabel: "Claude 1", autoLabel: true, account: { email: "me@example.com", organization: "Acme", plan: "max_5x" } });
		expect(byId("named")).toMatchObject({ label: "Work", publicLabel: "Work", autoLabel: false, account: { email: "work@example.com" } });
		// two profiles on one account are pointed out
		expect(byId("claude1").sameAccountAs).toEqual(["claude2"]);
		expect(byId("claude2").sameAccountAs).toEqual(["claude1"]);
		expect(byId("named").sameAccountAs).toEqual([]);
		expect(byId("claude2")).toMatchObject({ label: "Claude 2", autoLabel: false });
		// The owner's catalog names an account the way its settings do (its email); never by the internal id.
		const cliNames = (json: any) => json.models.filter((m: any) => m.provider === "acp-claude").map((m: any) => [m.id, m.name]);
		const owner = await api("GET", "/models");
		expect(cliNames(owner.json)).toContainEqual(["claude1", "me@example.com"]);
		expect(cliNames(owner.json)).toContainEqual(["named", "Work"]);
		// Account-derived names stay private to the owner: extensions and paired devices get "<CLI> <n>", not the id either.
		const extModels = await api("GET", "/models", undefined, "test-token", { [EXTENSION_CALLER_HEADER]: "test-extension" });
		expect(cliNames(extModels.json)).toContainEqual(["claude1", "Claude 1"]);
		expect(cliNames(extModels.json)).toContainEqual(["named", "Work"]);
		expect(JSON.stringify(extModels.json)).not.toContain("me@example.com");
		const ext = await api("GET", "/acp/profiles", undefined, "test-token", { [EXTENSION_CALLER_HEADER]: "test-extension" });
		expect(ext.status).toBe(200);
		expect(ext.json.profiles.find((p: any) => p.id === "claude1")).toMatchObject({ label: "Claude 1", account: null, sameAccountAs: [] });
		expect(JSON.stringify(ext.json)).not.toMatch(/example\.com|Acme/);
		const pair = await api("POST", "/pairing");
		const paired = await app.server.inject({ method: "POST", url: "/pairing/redeem", payload: { code: pair.json.code } });
		const device = await api("GET", "/acp/profiles", undefined, paired.json().token);
		expect(device.status).toBe(200);
		expect(JSON.stringify(device.json)).not.toMatch(/example\.com|Acme/);
		const deviceModels = await api("GET", "/models", undefined, paired.json().token);
		expect(cliNames(deviceModels.json)).toContainEqual(["claude1", "Claude 1"]);
		expect(JSON.stringify(deviceModels.json)).not.toMatch(/example\.com/);
		for (const json of [owner.json, extModels.json, deviceModels.json]) for (const [, name] of cliNames(json)) expect(name).not.toMatch(/^(claude1|claude2|named)\b/);
		// a rename sticks, even after the account changes
		const renamed = res.json.profiles.map((p: any) => ({ id: p.id, label: p.id === "claude1" ? "Mine" : p.label, agent: p.agent, enabled: p.enabled, autoLabel: p.id === "claude1" ? false : p.autoLabel }));
		expect((await api("PUT", "/acp/profiles", { profiles: renamed })).status).toBe(200);
		signIn("claude1", "other@example.com");
		(app.sessions as any).acp.profiles.forgetStatus("claude1");
		expect((await api("GET", "/acp/profiles")).json.profiles.find((p: any) => p.id === "claude1").label).toBe("Mine");
		// back to following: the current account
		expect((await api("PUT", "/acp/profiles", { profiles: renamed.map((p: any) => (p.id === "claude1" ? { ...p, autoLabel: true } : p)) })).status).toBe(200);
		(app.sessions as any).acp.profiles.forgetStatus("claude1");
		expect((await api("GET", "/acp/profiles")).json.profiles.find((p: any) => p.id === "claude1").label).toBe("other@example.com");
		for (const id of ["claude1", "claude2", "named"]) rmSync(join(profilesDir, id, ".claude.json"), { force: true });
		rmSync(join(profilesDir, "claude1", ".credentials.json"), { force: true });
		expect((await api("PUT", "/acp/profiles", { profiles: PROFILES })).status).toBe(200);
	});

	test("refreshing models is owner-only", async () => {
		const made = await api("POST", "/pairing");
		const redeemed = await app.server.inject({ method: "POST", url: "/pairing/redeem", headers: { "content-type": "application/json" }, payload: { code: made.json.code } });
		expect((await api("POST", "/acp/profiles/claude1/models", undefined, redeemed.json().token)).status).toBe(403);
		expect((await api("POST", "/acp/profiles/claude1/check", undefined, redeemed.json().token)).status).toBe(403);
	});

	test("a broken CLI shows as a fault in the settings until a check finds it working", async () => {
		const profiles = (app.sessions as any).acp.profiles;
		profiles.report("claude1", { kind: "fault", message: "agent process exited (code 1): boom" });
		const broken = (await api("GET", "/acp/profiles")).json.profiles.find((p: any) => p.id === "claude1");
		expect(broken.setup.fault.message).toBe("agent process exited (code 1): boom");
		// listing a broken account does not start its CLI again (a failed read would announce a change: a refetch loop)
		const probe = spyOn(profiles, "refreshModels");
		await api("GET", "/acp/profiles");
		expect(probe.mock.calls.some(([id]) => id === "claude1")).toBe(false);
		probe.mockRestore();
		expect((await api("POST", "/acp/profiles/nope/check")).status).toBe(404);
		const checked = await api("POST", "/acp/profiles/claude1/check");
		expect(checked.status).toBe(200);
		expect(checked.json.profiles.find((p: any) => p.id === "claude1").setup.fault).toBeUndefined();
	});
});

describe("helpers", () => {
	test("stderr shown to the apps has token-like text masked", () => {
		const out = redactSecrets("Authorization: Bearer abcdefghijklmnop\nAPI_KEY=sk-ant-xyz1234567890abcdef https://x?code=4/0Adeu5BW&state=1 eyJhbGciOi.eyJzdWIiOiIx.SflKxwRJSMeKKF2QT4 ENOENT /usr/bin/node line 42");
		expect(out).not.toMatch(/abcdefghijklmnop|sk-ant-xyz|4\/0Adeu5BW|SflKxwRJ/);
		expect(out).toContain("ENOENT /usr/bin/node line 42");
	});

	test("permission options with the same name stay distinct", () => {
		expect(uniqueLabels(["A", "A", "A (2)", "B"])).toEqual(["A", "A (3)", "A (2)", "B"]);
		expect(new Set(uniqueLabels(["A", "A", "A (2)"])).size).toBe(3);
		// padded and blank names: shown trimmed, and every label is still one of a kind
		expect(uniqueLabels([" Allow ", "Allow", "   ", "\t"])).toEqual(["Allow", "Allow (2)", "Option 3", "Option 4"]);
		// a blank option never borrows another option's wording, and a generated label is never one already given
		expect(uniqueLabels(["", "Option 1"])).toEqual(["Option 1 (2)", "Option 1"]);
	});

	test("padded, blank and colliding permission labels round-trip to just the selected option", async () => {
		const questions = new QuestionManager({ publish() {} } as any);
		const options = [
			{ optionId: "first", kind: "allow_once", name: " Allow " },
			{ optionId: "second", kind: "allow_always", name: "Allow" },
			{ optionId: "third", kind: "reject_once", name: "Allow (2)" },
			{ optionId: "fourth", kind: "reject_always", name: "  " },
		];
		const labels = ["Allow", "Allow (3)", "Allow (2)", "reject_always"];
		for (const [i, option] of options.entries()) {
			const pending = askPermission(questions, "labels", { toolCallId: "p", title: "Run?", options }, new AbortController().signal);
			expect(questions.list()[0]).toMatchObject({ options: labels, recommended: "Allow" });
			expect(questions.answer("labels", "p", { answer: "unknown" })).toBe("invalid");
			expect(questions.answer("labels", "p", { answer: ` ${labels[i]} ` })).toBe("ok");
			expect(await pending).toBe(option.optionId);
		}
	});

	test("an answer that turns off every later approval is never the recommended one and says so", async () => {
		let asked: any;
		const questions = { ask: async (req: unknown) => { asked = req; return { status: "answered", answer: "Yes, manually approve edits" }; } } as any;
		const picked = await askPermission(questions, "s1", { toolCallId: "p", title: "Ready to code?", options: [
			{ optionId: "exit-plan-bypass", kind: "allow_always", name: "Yes, and bypass permissions" },
			{ optionId: "exit-plan-default", kind: "allow_once", name: "Yes, manually approve edits" },
			{ optionId: "no", kind: "reject_once", name: "No, keep planning" },
		] }, new AbortController().signal);
		expect(picked).toBe("exit-plan-default");
		expect(asked.recommended).toBe("Yes, manually approve edits");
		expect(asked.descriptions).toEqual(["Turns off every later approval for this session", "", ""]);
		await askPermission(questions, "s1", { toolCallId: "a", title: "Run?", options: [{ optionId: "y", kind: "allow_once", name: "Allow" }] }, new AbortController().signal);
		// asked under the call's own id, so the question shows on that call's card
		expect(asked.toolCallId).toBe("a");
		expect(asked.descriptions).toBeUndefined();
		expect(asked.recommended).toBe("Allow");
		// marked as the CLI's permission question: the client offers no "left to the agent" answer for it
		expect(asked.permission).toBe(true);
	});

	test("a left-to-the-agent answer to a permission question refuses it", async () => {
		const questions = { ask: async () => ({ status: "answered", answer: LEFT_TO_AGENT }) } as any;
		expect(await askPermission(questions, "s1", { toolCallId: "a", title: "Run?", options: [{ optionId: "y", kind: "allow_once", name: "Allow" }] }, new AbortController().signal)).toBeNull();
	});

	test("reads inside a linked skill folder are recognised; relative paths, `..`, escapes and other files are not", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "acp-skill-read-")));
		try {
			const skill = join(root, "builtin", "usage"), profile = join(root, "profile", "skills");
			mkdirSync(join(skill, "references"), { recursive: true }); mkdirSync(profile, { recursive: true }); mkdirSync(join(root, "other"));
			writeFileSync(join(skill, "SKILL.md"), "x"); writeFileSync(join(skill, "references", "a.md"), "x");
			writeFileSync(join(root, "secret.md"), "x"); writeFileSync(join(root, "builtin", "outside.md"), "x");
			// the CLI reads through the link pipaya put in its profile
			symlinkSync(skill, join(profile, "usage"), "dir");
			// a link inside the skill that points out of it is followed, then refused
			symlinkSync(join(root, "secret.md"), join(skill, "escape.md"));
			const roots = [skill];
			expect(readsLinkedSkill(join(profile, "usage", "references", "a.md"), roots)).toBe(true);
			expect(readsLinkedSkill(join(skill, "SKILL.md"), roots)).toBe(true);
			expect(readsLinkedSkill("builtin/usage/SKILL.md", roots)).toBe(false);
			expect(readsLinkedSkill(join(skill, "escape.md"), roots)).toBe(false);
			// `..` after the profile link climbs out of the link's target, so it is never let through
			expect(readsLinkedSkill(`${profile}/usage/../outside.md`, roots)).toBe(false);
			expect(readsLinkedSkill(`${skill}/references/../SKILL.md`, roots)).toBe(false);
			expect(readsLinkedSkill(join(skill, "missing.md"), roots)).toBe(false);
			expect(readsLinkedSkill(skill, roots)).toBe(false);
			expect(readsLinkedSkill(join(root, "builtin", "usage-other", "x"), roots)).toBe(false);
			expect(readsLinkedSkill("", roots)).toBe(false);
			expect(readsLinkedSkill(join(skill, "SKILL.md"), [])).toBe(false);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});

	test("allowOnce picks the plain allow-once answer, never one that drops approvals", () => {
		expect(allowOnce([{ optionId: "a", kind: "allow_always", name: "Always" }, { optionId: "o", kind: "allow_once", name: "Allow" }])?.optionId).toBe("o");
		expect(allowOnce([{ optionId: "b", kind: "allow_once", name: "Yes, and bypass permissions" }])).toBeUndefined();
		expect(allowOnce([{ optionId: "n", kind: "reject_once", name: "Deny" }])).toBeUndefined();
		expect(allowOnce([])).toBeUndefined();
	});
});


test("replacing a bridge lease revokes only the old instance, using the local bound address", () => {
	const base = acpBridgeBaseUrl({ address: "::", family: "IPv6", port: 1234 }, "0.0.0.0", 0);
	expect(base).toBe("http://[::1]:1234");
	const root = join(dir, "lease-test");
	const stale = join(root, "run-2147483647-orphan");
	mkdirSync(stale, { recursive: true });
	const bridge = new AcpBridge(() => base, root);
	if (process.platform !== "win32") expect(existsSync(stale)).toBe(false);
	const old = bridge.open("one");
	const oldAuth = `Bearer ${old.bearer}`;
	const signal = bridge.authorize("one", oldAuth)?.signal;
	const next = bridge.open("one");
	old.revoke();
	expect(signal?.aborted).toBe(true);
	expect(bridge.authorize("one", oldAuth)).toBeUndefined();
	expect(bridge.authorize("one", `Bearer ${next.bearer}`)?.signal.aborted).toBe(false);
	next.revoke();
	expect(bridge.authorize("one", `Bearer ${next.bearer}`)).toBeUndefined();
	bridge.close();
});


test("bridge peer gate matches loopback and concrete binds only", () => {
	const ipv4 = { address: "192.0.2.9", family: "IPv4", port: 1234 };
	const wildcard = { address: "::", family: "IPv6", port: 1234 };
	for (const peer of ["127.2.3.4", "::1", "::ffff:127.0.0.1"]) expect(isAcpBridgePeer(peer, wildcard)).toBe(true);
	for (const peer of ["192.0.2.9", "::ffff:192.0.2.9"]) expect(isAcpBridgePeer(peer, ipv4)).toBe(true);
	for (const peer of ["192.0.2.10", "192.0.2.9", "::", undefined]) expect(isAcpBridgePeer(peer, wildcard)).toBe(false);
});


test.skipIf(process.platform === "win32")("bridge leases remain owner-readable and writable under a strict umask", () => {
	// Run in a child: umask is process-wide, and the other tests must not inherit it.
	const script = `
		import { statSync } from "node:fs";
		import { AcpBridge } from "./src/acp/bridge.ts";
		process.umask(0o277);
		const bridge = new AcpBridge(() => "http://127.0.0.1:1234", process.argv.at(-1));
		try {
			const path = bridge.open("one").entry.args.at(-1);
			if ((statSync(path).mode & 0o777) !== 0o600) process.exitCode = 1;
		} finally { bridge.close(); }
	`;
	const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script, join(dir, "lease-umask")], { cwd: join(import.meta.dir, "..") });
	expect(child.stderr.toString()).toBe("");
	expect(child.exitCode).toBe(0);
});
