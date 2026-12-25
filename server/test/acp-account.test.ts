import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountDisplayAlias, agyAccount, claudeAccount, claudePlan, codexAccount, jwtClaims, readAccount, sameAccount } from "../src/acp/account.ts";
import { acpModel, agentEnv, AGENT_SPECS, AcpProfiles, defaultLabel, followsAccount, publicLabel } from "../src/acp/profiles.ts";

const root = mkdtempSync(join(tmpdir(), "pipaya-acp-account-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const folder = (files: Record<string, unknown>) => {
	const dir = join(root, String(n++));
	for (const [name, body] of Object.entries(files)) {
		mkdirSync(join(dir, name, ".."), { recursive: true });
		writeFileSync(join(dir, name), typeof body === "string" ? body : JSON.stringify(body));
	}
	return dir;
};
/** An unsigned JWT with these claims (the reader never checks a signature). */
const jwt = (claims: object) => `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
const SECRET = "sk-secret-token-value";

describe("display-only account aliases", () => {
	test("uses a sanitized ASCII local part, not the domain or plus-address tag", () => {
		expect(accountDisplayAlias("agy", "DohwiHappy+private@example.test")).toBe("agy-dohwihappy");
		expect(accountDisplayAlias("codex", "..EXAMPLE__User-@example.test")).toBe("codex-example-user");
		expect(accountDisplayAlias("agy", "DohwiHappy@other.test")).toBe("agy-dohwihappy");
	});
	test("omits ambiguous, missing or oversized aliases instead of inventing one", () => {
		for (const hint of ["", "not an email", "..@example.test", "테스트@example.test", "a\u202eb@example.test", `${"a".repeat(49)}@example.test`]) {
			expect(accountDisplayAlias("agy", hint)).toBeUndefined();
		}
	});
});

test("an in-flight negative check cannot cache stale status after login succeeds", async () => {
	const dir = folder({});
	const bin = join(dir, "bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "claude-agent-acp"), `#!/bin/sh
if test -f signed-in; then exit 0; fi
touch checking
while ! test -f release-check; do sleep 0.01; done
exit 1
`, { mode: 0o755 });
	const db = new Database(":memory:", { strict: true });
	db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE sessions (provider TEXT, model TEXT);");
	const profiles = new AcpProfiles(db, dir, [bin]);
	const [profile] = profiles.set([{ id: "race", label: "Race", agent: "claude", enabled: true }]);
	const configDir = profiles.configDir(profile!);
	mkdirSync(configDir, { recursive: true });
	const before = profiles.refreshStatus();
	try {
		for (let i = 0; i < 100 && !existsSync(join(configDir, "checking")); i++) await Bun.sleep(10);
		expect(existsSync(join(configDir, "checking"))).toBe(true);
		writeFileSync(join(configDir, "signed-in"), "");
		profiles.forgetStatus("race");
		writeFileSync(join(configDir, "release-check"), "");
		await before;
		await profiles.refreshStatus();
		expect(profiles.view(profile!).setup.loggedIn).toBe(true);
	} finally {
		writeFileSync(join(configDir, "release-check"), "");
		await before;
		await profiles.close();
		db.close();
	}
});

describe("Claude Code account", () => {
	test("email, organisation and plan come from .claude.json and .credentials.json; no token is returned", () => {
		const dir = folder({
			".claude.json": { userID: "u", oauthAccount: { emailAddress: "me@example.com", organizationUuid: "org-1", organizationName: "Acme", accountUuid: "a" } },
			".credentials.json": { claudeAiOauth: { accessToken: SECRET, refreshToken: SECRET, subscriptionType: "max", rateLimitTier: "default_claude_max_20x" } },
		});
		const a = claudeAccount(dir);
		expect(a).toEqual({ email: "me@example.com", organization: "Acme", organizationId: "org-1", plan: "max_20x" });
		expect(JSON.stringify(a)).not.toContain(SECRET);
	});
	test("a folder before login, a damaged file, or no email is no account", () => {
		expect(claudeAccount(folder({ ".claude.json": { userID: "u", firstStartTime: "x" } }))).toBeNull();
		expect(claudeAccount(folder({ ".claude.json": "{not json" }))).toBeNull();
		expect(claudeAccount(folder({ ".claude.json": { oauthAccount: { emailAddress: "" } } }))).toBeNull();
		expect(claudeAccount(folder({ ".claude.json": { oauthAccount: { emailAddress: "not an email" } } }))).toBeNull();
		expect(claudeAccount(folder({ ".claude.json": { oauthAccount: null } }))).toBeNull();
		expect(claudeAccount(join(root, "missing"))).toBeNull();
	});
	test("rejects leaf symlinks, FIFOs, directories and over-limit files", () => {
		const dir = folder({ target: { oauthAccount: { emailAddress: "a@example.com" } } });
		const state = join(dir, ".claude.json");
		if (process.platform !== "win32") {
			symlinkSync(join(dir, "target"), state);
			expect(readAccount("claude", dir)).toBeNull();
			rmSync(state);
			expect(Bun.spawnSync(["mkfifo", state]).exitCode).toBe(0);
			expect(readAccount("claude", dir)).toBeNull();
			rmSync(state);
		}
		mkdirSync(state);
		expect(readAccount("claude", dir)).toBeNull();
		rmSync(state, { recursive: true });
		writeFileSync(state, "{}");
		truncateSync(state, 32 * 1024 * 1024 + 1);
		expect(readAccount("claude", dir)).toBeNull();
	});
	test("the older .config.json and a login without a plan", () => {
		expect(claudeAccount(folder({ ".config.json": { oauthAccount: { emailAddress: "old@example.com" } } }))).toEqual({ email: "old@example.com" });
	});
	test("plan: the tier only refines Max", () => {
		expect(claudePlan("max", "default_claude_max_5x")).toBe("max_5x");
		expect(claudePlan("Pro", "default_claude_max_20x")).toBe("pro");
		expect(claudePlan("", "default_claude_max_20x")).toBeUndefined();
		expect(claudePlan(undefined, undefined)).toBeUndefined();
		expect(claudePlan("team", 0)).toBe("team");
	});
});

describe("Codex account", () => {
	test("email and plan from the id_token claims; tokens are not returned", () => {
		const dir = folder({ "auth.json": { OPENAI_API_KEY: null, tokens: { id_token: jwt({ email: "dev@example.com", "https://api.openai.com/auth": { chatgpt_plan_type: "Plus" } }), access_token: SECRET, refresh_token: SECRET, account_id: "acc" } } });
		const a = codexAccount(dir);
		expect(a).toEqual({ email: "dev@example.com", plan: "plus" });
		expect(JSON.stringify(a)).not.toContain(SECRET);
	});
	test("the profile claim's email when the top one is missing", () => {
		const dir = folder({ "auth.json": { tokens: { id_token: jwt({ "https://api.openai.com/profile": { email: "p@example.com" } }) } } });
		expect(codexAccount(dir)).toEqual({ email: "p@example.com" });
	});
	test("an API-key login, a broken token or no email is no account", () => {
		expect(codexAccount(folder({ "auth.json": { OPENAI_API_KEY: SECRET } }))).toBeNull();
		expect(codexAccount(folder({ "auth.json": { tokens: { id_token: "a.b" } } }))).toBeNull();
		expect(codexAccount(folder({ "auth.json": { tokens: { id_token: "a.!!!.c" } } }))).toBeNull();
		expect(codexAccount(folder({ "auth.json": { tokens: { id_token: jwt({ sub: "x" }) } } }))).toBeNull();
		expect(codexAccount(folder({ "auth.json": "[]" }))).toBeNull();
	});
});

describe("Antigravity account", () => {
	const token = (claims: object, shape: "current" | "legacy" = "current") =>
		shape === "current"
			? { auth_method: "oauth", token: { access_token: SECRET, refresh_token: SECRET, expiry: "0001-01-01T00:00:00Z" }, id_token: jwt(claims) }
			: { access_token: SECRET, id_token: jwt(claims) };
	test("a verified Google email from the file-stored login, current and older shapes", () => {
		const claims = { iss: "https://accounts.google.com", sub: "1", email: "g@example.com", email_verified: true };
		const a = folder({ ".gemini/antigravity-cli/antigravity-oauth-token": token(claims) });
		expect(agyAccount([join(a, ".gemini")])).toEqual({ email: "g@example.com" });
		const b = folder({ ".gemini/antigravity-cli/antigravity-oauth-token": token({ ...claims, iss: "accounts.google.com" }, "legacy") });
		expect(readAccount("agy", b, [join(b, ".gemini")])).toEqual({ email: "g@example.com" });
		expect(JSON.stringify(agyAccount([join(a, ".gemini")]))).not.toContain(SECRET);
	});
	test("unverified, another issuer, a keyring login (no file) or a refreshed token without id_token is unknown", () => {
		const claims = { iss: "https://accounts.google.com", sub: "1", email: "g@example.com" };
		expect(agyAccount([join(folder({ ".gemini/antigravity-cli/antigravity-oauth-token": token(claims) }), ".gemini")])).toBeNull();
		expect(agyAccount([join(folder({ ".gemini/antigravity-cli/antigravity-oauth-token": token({ ...claims, email_verified: true, iss: "https://evil.example" }) }), ".gemini")])).toBeNull();
		expect(agyAccount([join(folder({}), ".gemini")])).toBeNull();
		expect(agyAccount([join(folder({ ".gemini/antigravity-cli/antigravity-oauth-token": { token: { access_token: SECRET } } }), ".gemini")])).toBeNull();
		expect(agyAccount([])).toBeNull();
	});
	test("a newer login that keeps only id_token_email; a present id_token still decides", () => {
		const current = { auth_method: "consumer", token: { access_token: SECRET, refresh_token: SECRET, expiry: "x", expires_in: 3599 }, id_token_email: "n@example.com" };
		const a = folder({ ".gemini/antigravity-cli/antigravity-oauth-token": current });
		expect(agyAccount([join(a, ".gemini")])).toEqual({ email: "n@example.com" });
		expect(JSON.stringify(agyAccount([join(a, ".gemini")]))).not.toContain(SECRET);
		expect(agyAccount([join(folder({ ".gemini/antigravity-cli/antigravity-oauth-token": { ...current, id_token_email: "not an email" } }), ".gemini")])).toBeNull();
		const forged = { ...current, id_token: jwt({ iss: "https://evil.example", email: "g@example.com", email_verified: true }) };
		expect(agyAccount([join(folder({ ".gemini/antigravity-cli/antigravity-oauth-token": forged }), ".gemini")])).toBeNull();
	});
});

describe("helpers", () => {
	test("jwtClaims reads the middle part only", () => {
		expect(jwtClaims(jwt({ a: 1 }))).toEqual({ a: 1 });
		expect(jwtClaims(42)).toBeUndefined();
		expect(jwtClaims("x".repeat(70_000))).toBeUndefined();
	});
	test("same account: email in any case, and the same organisation when both name one", () => {
		expect(sameAccount({ email: "A@x.com" }, { email: "a@x.com" })).toBe(true);
		expect(sameAccount({ email: "a@x.com", organizationId: "1" }, { email: "a@x.com" })).toBe(true);
		expect(sameAccount({ email: "a@x.com", organizationId: "1" }, { email: "a@x.com", organizationId: "2" })).toBe(false);
		expect(sameAccount({ email: "a@x.com" }, { email: "b@x.com" })).toBe(false);
	});
	test("a cached read follows a file that changes", () => {
		const dir = folder({ ".claude.json": { oauthAccount: { emailAddress: "first@example.com" } } });
		expect(readAccount("claude", dir)?.email).toBe("first@example.com");
		writeFileSync(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "second-longer@example.com" } }));
		expect(readAccount("claude", dir)?.email).toBe("second-longer@example.com");
	});
	test("the public name is never the internal id: an account-derived name becomes '<CLI> <n>'", () => {
		expect(publicLabel({ id: "agy-1", label: "me@x.test", agent: "agy", autoLabel: true })).toBe("Antigravity 1");
		expect(publicLabel({ id: "claude12", label: "Claude 12", agent: "claude", autoLabel: true })).toBe("Claude 12");
		expect(publicLabel({ id: "work", label: "me@x.test", agent: "codex" })).toBe("Codex");
		expect(publicLabel({ id: "work", label: "Work", agent: "codex", autoLabel: false })).toBe("Work");
		// the catalog name: the public one by default, the owner's (email) only when given
		const p = { id: "agy-1", label: "me@x.test", agent: "agy" as const, autoLabel: true };
		expect([acpModel(p).name, acpModel(p, { value: "neon", name: "Neon" }).name]).toEqual(["Antigravity 1", "Antigravity 1 · Neon"]);
		expect(acpModel(p, { value: "neon", name: "Neon" }, p.label)).toMatchObject({ id: "agy-1/neon", name: "me@x.test · Neon" });
	});
	test("default names, and which names follow the account", () => {
		expect(defaultLabel("claude", 1)).toBe("Claude 1");
		expect(defaultLabel("agy", 2)).toBe("Antigravity 2");
		expect(followsAccount({ agent: "claude", label: "Claude 3" })).toBe(false);
		expect(followsAccount({ agent: "claude", label: "Work" })).toBe(false);
		expect(followsAccount({ agent: "codex", label: "Claude 1" })).toBe(false);
		expect(followsAccount({ agent: "claude", label: "Claude 1", autoLabel: false })).toBe(false);
		expect(followsAccount({ agent: "claude", label: "me@example.com", autoLabel: true })).toBe(true);
	});
	test("keys in the server's environment never sign a Claude Code or Codex account in", () => {
		const keys = { ANTHROPIC_API_KEY: "k", anthropic_auth_token: "k", ANTHROPIC_BASE_URL: "http://x", CLAUDE_CODE_OAUTH_TOKEN: "k", CLAUDE_CODE_USE_BEDROCK: "1", OPENAI_API_KEY: "k", CODEX_API_KEY: "k", CODEX_ACCESS_TOKEN: "k" };
		const claude = agentEnv(AGENT_SPECS.claude, "/p/c", { PATH: "/bin", ...keys });
		expect(claude).toMatchObject({ PATH: "/bin", CLAUDE_CONFIG_DIR: "/p/c" });
		expect(Object.keys(claude).filter((k) => /anthropic|claude_code/i.test(k))).toEqual([]);
		const codex = agentEnv(AGENT_SPECS.codex, "/p/x", { PATH: "/bin", ...keys });
		expect(codex).toMatchObject({ PATH: "/bin", CODEX_HOME: "/p/x" });
		expect(Object.keys(codex).filter((k) => /openai|codex_(api|access)/i.test(k))).toEqual([]);
	});
	test("every known way to sign in through the environment is dropped; proxy, certificates and tool switches stay", () => {
		const kept = { HTTPS_PROXY: "http://p", NODE_EXTRA_CA_CERTS: "/ca", CODEX_PATH: "/codex", CLAUDE_CODE_USE_POWERSHELL_TOOL: "1", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "1" };
		const claude = ["BEDROCK", "VERTEX", "FOUNDRY", "ANTHROPIC_AWS", "MANTLE", "ANTHROPIC_GOOGLE_CLOUD", "GATEWAY", "SOME_NEW_CLOUD"].map((n) => `CLAUDE_CODE_USE_${n}`)
			.concat("ANTHROPIC_BEDROCK_MANTLE_BASE_URL", "ANTHROPIC_IDENTITY_TOKEN_FILE", "CLAUDE_CODE_OAUTH_REFRESH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_TRUSTED_DEVICE_TOKEN", "CLAUDE_CODE_API_BASE_URL", "CLAUDE_CODE_CUSTOM_OAUTH_URL", "ANTHROPIC_UNIX_SOCKET");
		const codex = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "DEFAULT_AUTH_REQUEST", "MODEL_PROVIDER", "CODEX_APP_SERVER_CHATGPT_BASE_URL", "CODEX_AUTHAPI_BASE_URL", "CODEX_APP_SERVER_LOGIN_ISSUER"];
		const agy = ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_GEMINI_BASE_URL", "CLOUD_CODE_URL", "AGY_ADC_AUTH"];
		for (const [agent, names] of [["claude", claude], ["codex", codex], ["agy", agy]] as const) {
			const spec = AGENT_SPECS[agent];
			const env = agentEnv(spec, "/p/x", { ...kept, ...Object.fromEntries([...names, ...(spec.scrub ?? [])].map((n) => [n, "1"])) });
			expect(env).toMatchObject(kept);
			expect([...names, ...(spec.scrub ?? [])].filter((n) => n in env)).toEqual([]);
		}
	});
	test("a Codex adapter gets no login or provider from the server, but keeps its other settings", () => {
		const env = agentEnv(AGENT_SPECS.codex, "/p/x", { DEFAULT_AUTH_REQUEST: "{}", MODEL_PROVIDER: "x", CODEX_CONFIG: JSON.stringify({ model_provider: "x", "model_providers.x.base_url": "http://x", cli_auth_credentials_store: "keyring", model_verbosity: "low" }) });
		expect(env.DEFAULT_AUTH_REQUEST).toBeUndefined();
		expect(env.MODEL_PROVIDER).toBeUndefined();
		expect(JSON.parse(env.CODEX_CONFIG!)).toEqual({ model_verbosity: "low" });
		for (const CODEX_CONFIG of ['{"model_provider":"x"}', "not json", "[1]", "null"]) expect(agentEnv(AGENT_SPECS.codex, "/p/x", { CODEX_CONFIG }).CODEX_CONFIG).toBeUndefined();
	});
	test("Antigravity runs in its own HOME with file-stored login, without Google keys of the server", () => {
		const env = agentEnv(AGENT_SPECS.agy, "/p/agy1", { PATH: "/bin", GEMINI_API_KEY: "k", google_api_key: "k", GEMINI_HOME: "/x", HOME: "/home/me" });
		expect(env).toMatchObject({ PATH: "/bin", HOME: "/p/agy1", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" });
		// its own background updater flashes a console window on Windows: the server updates it instead
		expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
		expect(env.SSH_CONNECTION).toBeTruthy();
		expect(env.GEMINI_API_KEY).toBeUndefined();
		expect(env.google_api_key).toBeUndefined();
		expect(env.GEMINI_HOME).toBeUndefined();
		// signed in by hand, it must land in the same file, not in a shared keyring
		expect(AGENT_SPECS.agy.login("/p/agy1")).toContain("AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1");
		// other CLIs keep what they get
		expect(agentEnv(AGENT_SPECS.claude, "/p/c", { GEMINI_API_KEY: "k" }).GEMINI_API_KEY).toBe("k");
	});
});
