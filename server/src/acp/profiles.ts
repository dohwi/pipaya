import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { createAssistantMessageEventStream, createProvider, type AssistantMessage, type Model, type Provider } from "@earendil-works/pi-ai";
import Type, { type Static } from "typebox";
import { badRequest } from "../errors.ts";
import { Nullable } from "../schemas.ts";
import { LOGIN_MARK, type AcpLoginCommand } from "./login.ts";
import { AcpTools, cleanEnv } from "./tools.ts";

/**
 * Agent profiles: one official agent CLI (Claude Code, Codex, Antigravity) bound to its own config folder.
 *
 * pipaya never reads or stores the CLI's login. The person logs in once with the official CLI inside that folder
 * (the command is shown in the settings), and every session bound to the profile runs that unmodified CLI over ACP.
 * A session keeps the profile it was started with: nothing here switches accounts automatically.
 */

export const ACP_PROVIDER_ID = "acp";
export const ACP_API = "acp";
export const ACP_AGENT_KINDS = ["claude", "codex", "agy"] as const;
export type AcpAgentKind = (typeof ACP_AGENT_KINDS)[number];

const PROFILE_ID = "^[a-z0-9][a-z0-9-]{0,30}$";

export const AcpProfileSchema = Type.Object({
	id: Type.String({ pattern: PROFILE_ID, description: "Slug used in the model id acp/<id>" }),
	label: Type.String({ minLength: 1, maxLength: 60 }),
	agent: Type.Union([Type.Literal("claude"), Type.Literal("codex"), Type.Literal("agy")]),
	configDir: Type.Optional(Type.String({ maxLength: 1000, description: "Absolute folder holding this profile's login; default <data>/acp-profiles/<id>" })),
	enabled: Type.Boolean(),
}, { additionalProperties: false });
export type AcpProfile = Static<typeof AcpProfileSchema>;

export const AcpProfilesBody = Type.Object({
	profiles: Type.Array(AcpProfileSchema, { maxItems: 30 }),
}, { additionalProperties: false });

export const AcpProfileView = Type.Object({
	id: Type.String(),
	label: Type.String(),
	agent: Type.String(),
	agentName: Type.String(),
	configDir: Type.String(),
	enabled: Type.Boolean(),
	model: Type.String({ description: "Model id to pick in a session: acp/<id>" }),
	binary: Type.Object({ found: Type.Boolean(), command: Type.String(), path: Type.Optional(Type.String()), install: Type.String() }),
	loginCommand: Type.String({ description: "Run once in a terminal to log this profile in with the official CLI" }),
	setup: Type.Object({
		installed: Type.Boolean({ description: "The agent CLI can be started (installed by the server, or found on PATH)" }),
		installing: Type.Boolean(),
		installError: Type.Optional(Type.String()),
		loggedIn: Nullable(Type.Boolean({ description: "null: not known (the CLI has no status check)" })),
		login: Type.Optional(Type.String({ description: "Id of a running in-app login" })),
	}),
});
export const AcpProfilesResult = Type.Object({
	profiles: Type.Array(AcpProfileView),
	/** The agent CLIs a profile can use, with their display names (the apps carry no product names of their own). */
	agents: Type.Array(Type.Object({ id: Type.String(), name: Type.String() })),
});

export const acpAgentList = () => ACP_AGENT_KINDS.map((id) => ({ id, name: AGENT_SPECS[id].name }));

interface AgentSpec {
	name: string;
	/** The maker mark the apps show next to the profile's model (a brand id the client already knows). */
	icon: string;
	/** Executable on PATH, used when the server has not installed the agent itself. */
	command: string;
	args: (configDir: string) => string[];
	/** Environment that points the official CLI at the profile's folder. */
	env: (configDir: string) => Record<string, string>;
	/** What to run by hand when the server cannot install it (shown in the settings). */
	install: string;
	login: (configDir: string) => string;
}

const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

export const AGENT_SPECS: Record<AcpAgentKind, AgentSpec> = {
	claude: {
		name: "Claude Code",
		icon: "claude",
		command: "claude-agent-acp",
		args: () => [],
		env: (dir) => ({ CLAUDE_CONFIG_DIR: dir }),
		install: "npm i -g @agentclientprotocol/claude-agent-acp @anthropic-ai/claude-code",
		login: (dir) => `CLAUDE_CONFIG_DIR=${q(dir)} claude auth login`,
	},
	codex: {
		name: "Codex",
		icon: "openai",
		command: "codex-acp",
		args: () => [],
		env: (dir) => ({ CODEX_HOME: dir }),
		install: "npm i -g @agentclientprotocol/codex-acp @openai/codex",
		login: (dir) => `CODEX_HOME=${q(dir)} codex login --device-auth`,
	},
	agy: {
		name: "Antigravity",
		icon: "gemini",
		command: "agy",
		// `--app-data-dir` only moves logs and caches: the login stays in ~/.config/antigravity (checked with agy 1.5.22).
		// A separate HOME is what keeps each profile's login apart on a headless server (file-based secret storage).
		args: () => ["acp"],
		env: (dir) => ({ HOME: dir, USERPROFILE: dir }),
		install: "curl -fsSL https://antigravity.google/cli/install.sh | sh",
		login: (dir) => `HOME=${q(dir)} agy acp --login`,
	},
};

/** Looks a command up in `firstDirs`, then on PATH, then in the server's own node_modules/.bin. */
export function findBinary(command: string, firstDirs: string[] = [], env: Record<string, string | undefined> = process.env): string | undefined {
	const dirs = [...firstDirs, ...(env.PATH ?? "").split(delimiter).filter(Boolean), ...defaultBinDirs()];
	const names = process.platform === "win32" ? [`${command}.exe`, `${command}.cmd`, command] : [command];
	for (const d of dirs) {
		for (const n of names) {
			const p = join(d, n);
			try {
				if (statSync(p).isFile()) return p;
			} catch { /* not here */ }
		}
	}
	return undefined;
}

function defaultBinDirs(): string[] {
	return [resolve(import.meta.dir, "../../node_modules/.bin")];
}

/** Environment for the agent process: the host's, minus pipaya's own variables, plus the profile's folder. */
export function agentEnv(spec: AgentSpec, configDir: string, source: Record<string, string | undefined> = process.env): Record<string, string> {
	return { ...cleanEnv(source), ...spec.env(configDir) };
}

export interface AcpLaunch { command: string; args: string[]; env: Record<string, string> }

export class AcpProfiles {
	private onChange: (() => void) | undefined;
	/** Login status per profile folder, checked with the CLI's own status command (cached: it starts a process). */
	private status = new Map<string, { at: number; loggedIn: boolean | null }>();
	private checking = new Map<string, Promise<boolean | null>>();

	constructor(private db: Database, private dataDir: string, private binDirs: string[] = [], readonly tools = new AcpTools(join(dataDir, "acp-tools"))) {}

	/** Called after the list is saved (re-registers the provider). */
	listen(fn: () => void): void { this.onChange = fn; }

	list(): AcpProfile[] {
		const row = this.db.query("SELECT data FROM settings WHERE key = 'acp_profiles'").get() as { data: string } | null;
		if (!row) return [];
		try {
			const parsed: unknown = JSON.parse(row.data);
			return Array.isArray(parsed) ? (parsed as AcpProfile[]) : [];
		} catch {
			return [];
		}
	}

	get(id: string): AcpProfile | undefined {
		return this.list().find((p) => p.id === id);
	}

	set(profiles: AcpProfile[]): AcpProfile[] {
		const seen = new Set<string>();
		const clean = profiles.map((p) => {
			if (!new RegExp(PROFILE_ID).test(p.id)) throw badRequest(`invalid profile id ${p.id}`);
			if (seen.has(p.id)) throw badRequest(`duplicate profile id ${p.id}`);
			seen.add(p.id);
			if (!ACP_AGENT_KINDS.includes(p.agent)) throw badRequest(`unknown agent ${String(p.agent)}`);
			const label = p.label.trim();
			if (!label) throw badRequest("a profile needs a name");
			const configDir = p.configDir?.trim();
			if (configDir && !isAbsolute(configDir)) throw badRequest(`configDir of ${p.id} must be an absolute path`);
			return { id: p.id, label, agent: p.agent, ...(configDir ? { configDir: resolve(configDir) } : {}), enabled: p.enabled };
		});
		const dirs = new Map<string, string>();
		for (const p of clean) {
			const dir = this.configDir(p);
			const other = dirs.get(dir);
			if (other) throw badRequest(`profiles ${other} and ${p.id} use the same folder; each login needs its own`);
			dirs.set(dir, p.id);
		}
		this.db.query("INSERT INTO settings (key, data) VALUES ('acp_profiles', $data) ON CONFLICT(key) DO UPDATE SET data = $data")
			.run({ data: JSON.stringify(clean) });
		this.onChange?.();
		return clean;
	}

	configDir(p: Pick<AcpProfile, "id" | "configDir">): string {
		return p.configDir ?? join(this.dataDir, "acp-profiles", p.id);
	}

	/**
	 * How to start an agent: the copy the server installed itself first (it runs on the server's own Bun), else a CLI found
	 * on PATH (a test fixture in `binDirs`, or one the person installed).
	 */
	private resolve(agent: AcpAgentKind, dir: string): AcpLaunch | undefined {
		const spec = AGENT_SPECS[agent];
		const path = findBinary(spec.command, this.binDirs);
		if (this.binDirs.length && path) return { command: path, args: spec.args(dir), env: agentEnv(spec, dir) };
		if (agent === "agy") {
			const own = this.tools.agyBinary() ?? path;
			return own ? { command: own, args: spec.args(dir), env: agentEnv(spec, dir) } : undefined;
		}
		const script = this.tools.script(agent);
		if (script && this.tools.installed(agent)) {
			const r = this.tools.runner();
			const codex = agent === "codex" ? this.tools.codexBinary() : undefined;
			return { command: r.command, args: [...r.prefix, script, ...spec.args(dir)], env: { ...agentEnv(spec, dir), ...r.env, ...(codex ? { CODEX_PATH: codex } : {}) } };
		}
		return path ? { command: path, args: spec.args(dir), env: agentEnv(spec, dir) } : undefined;
	}

	/** The official CLI's own login command for this profile, run by the server for an in-app login. */
	loginCommand(p: AcpProfile): AcpLoginCommand {
		const dir = this.configDir(p);
		const spec = AGENT_SPECS[p.agent];
		const launch = this.resolve(p.agent, dir);
		if (!launch) throw badRequest(`${spec.name} is not installed yet`);
		switch (p.agent) {
			// the adapter's `--cli` runs the Claude CLI it ships with, so login and sessions use the same build
			case "claude": return { ...launch, args: [...launch.args, "--cli", "auth", "login", "--claudeai"] };
			case "codex": {
				const codex = this.tools.codexBinary() ?? findBinary("codex", this.binDirs);
				if (!codex) throw badRequest("the Codex CLI is not installed yet");
				return { command: codex, args: ["login", "--device-auth"], env: agentEnv(spec, dir) };
			}
			case "agy": return { ...launch, args: ["acp", "--login"] };
		}
	}

	/** The CLI's own "am I logged in" check; null when it has none (Antigravity: the marker an in-app login leaves). */
	private statusCommand(p: AcpProfile): AcpLoginCommand | null {
		const dir = this.configDir(p);
		const launch = this.resolve(p.agent, dir);
		if (!launch) return null;
		if (p.agent === "claude") return { ...launch, args: [...launch.args, "--cli", "auth", "status"] };
		if (p.agent === "codex") {
			const codex = this.tools.codexBinary() ?? findBinary("codex", this.binDirs);
			return codex ? { command: codex, args: ["login", "status"], env: agentEnv(AGENT_SPECS.codex, dir) } : null;
		}
		return null;
	}

	/** Forget a profile's cached status (after a login, or when a session reports it is not logged in). */
	forgetStatus(id: string): void {
		const p = this.get(id);
		if (p) this.status.delete(this.configDir(p));
	}

	/** Checks every profile's login (cached for a minute), so `views()` can report it. */
	async refreshStatus(): Promise<void> {
		await Promise.all(this.list().map((p) => this.loggedIn(p)));
	}

	private loggedIn(p: AcpProfile): Promise<boolean | null> {
		const dir = this.configDir(p);
		const hit = this.status.get(dir);
		if (hit && Date.now() - hit.at < 60_000) return Promise.resolve(hit.loggedIn);
		const running = this.checking.get(dir);
		if (running) return running;
		const check = (async (): Promise<boolean | null> => {
			if (!existsSync(dir)) return false;
			if (p.agent === "agy") return existsSync(join(dir, LOGIN_MARK)) ? true : null;
			const cmd = this.statusCommand(p);
			if (!cmd) return null;
			try {
				const proc = Bun.spawn([cmd.command, ...cmd.args], { cwd: dir, env: cmd.env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
				const timer = setTimeout(() => proc.kill(), 15_000);
				const code = await proc.exited;
				clearTimeout(timer);
				return code === 0;
			} catch {
				return null;
			}
		})().then((loggedIn) => {
			this.status.set(dir, { at: Date.now(), loggedIn });
			return loggedIn;
		}).finally(() => this.checking.delete(dir));
		this.checking.set(dir, check);
		return check;
	}

	view(p: AcpProfile, login?: string) {
		const spec = AGENT_SPECS[p.agent];
		const dir = this.configDir(p);
		const launch = this.resolve(p.agent, dir);
		const cached = this.status.get(dir);
		const installError = this.tools.error(p.agent);
		return {
			id: p.id, label: p.label, agent: p.agent, agentName: spec.name, configDir: dir, enabled: p.enabled,
			model: `${ACP_PROVIDER_ID}/${p.id}`,
			binary: { found: Boolean(launch), command: spec.command, ...(launch ? { path: launch.command } : {}), install: spec.install },
			loginCommand: spec.login(dir),
			setup: {
				installed: Boolean(launch), installing: this.tools.installing(p.agent),
				...(installError ? { installError } : {}),
				loggedIn: cached ? cached.loggedIn : null,
				...(login ? { login } : {}),
			},
		};
	}

	/** How to start the profile's agent. Creates its folder (the CLIs refuse a missing one). */
	launch(id: string): AcpLaunch & { profile: AcpProfile } {
		const p = this.get(id);
		if (!p) throw badRequest(`agent profile ${id} does not exist`);
		if (!p.enabled) throw badRequest(`agent profile ${p.label} is switched off`);
		const dir = this.configDir(p);
		const launch = this.resolve(p.agent, dir);
		if (!launch) throw badRequest(`${AGENT_SPECS[p.agent].name} is not installed yet; open Settings → Agent CLIs to install it`);
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
		return { profile: p, ...launch };
	}

	/** Model icons for `describeModels`: each profile shows its agent's maker mark. */
	icons(): Map<string, string> {
		return new Map(this.list().map((p) => [`${ACP_PROVIDER_ID}/${p.id}`, AGENT_SPECS[p.agent].icon]));
	}

	/** The `acp` provider: one chat model per enabled profile, so the usual model picker lists them. */
	provider(): Provider {
		const models = this.list().filter((p) => p.enabled).map((p) => acpModel(p));
		return createProvider({
			id: ACP_PROVIDER_ID,
			name: "Agent CLIs",
			models,
			api: { stream: refuseStream, streamSimple: refuseStream },
			auth: { apiKey: { name: "Agent CLI login (per profile)", resolve: async () => ({ auth: { apiKey: "acp" } }) } },
		});
	}
}

export function acpModel(p: Pick<AcpProfile, "id" | "label" | "agent">): Model<typeof ACP_API> {
	return {
		id: p.id, name: p.label, api: ACP_API, provider: ACP_PROVIDER_ID, baseUrl: "",
		reasoning: false, input: ["text", "image"], contextWindow: 200_000, maxTokens: 32_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		acpAgent: p.agent,
	} as Model<typeof ACP_API>;
}

export function isAcpProvider(provider: string | undefined): boolean {
	return provider === ACP_PROVIDER_ID;
}

/** ACP models never go through a model API call; anything that tries (a summary, a title) gets a clear error. */
function refuseStream(model: Model<string>) {
	const stream = createAssistantMessageEventStream();
	const message: AssistantMessage = {
		role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "error", errorMessage: "agent CLI models only run through an ACP session", timestamp: Date.now(),
	} as AssistantMessage;
	queueMicrotask(() => {
		stream.push({ type: "error", reason: "error", error: message });
		stream.end(message);
	});
	return stream;
}
