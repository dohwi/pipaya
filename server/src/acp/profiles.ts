import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { createAssistantMessageEventStream, createProvider, type AssistantMessage, type Model, type Provider } from "@earendil-works/pi-ai";
import Type, { type Static } from "typebox";
import { badRequest } from "../errors.ts";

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
	/** Executable started for ACP. */
	command: string;
	args: (configDir: string) => string[];
	/** Environment that points the official CLI at the profile's folder. */
	env: (configDir: string) => Record<string, string>;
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
		login: (dir) => `CODEX_HOME=${q(dir)} codex login`,
	},
	agy: {
		name: "Antigravity",
		icon: "gemini",
		command: "agy",
		// `--app-data-dir` only moves logs and caches: the login stays in ~/.config/antigravity (checked with agy 1.5.22).
		// A separate HOME is what keeps each profile's login apart on a headless server (file-based secret storage).
		args: () => ["acp"],
		env: (dir) => ({ HOME: dir }),
		install: "curl -fsSL https://antigravity.google/cli/install.sh | sh",
		login: (dir) => `HOME=${q(dir)} agy`,
	},
};

/** Looks a command up in `firstDirs`, then on PATH, then in the server's own node_modules/.bin (where the npm adapters can be installed). */
export function findBinary(command: string, firstDirs: string[] = [], env: Record<string, string | undefined> = process.env): string | undefined {
	const dirs = [...firstDirs, ...(env.PATH ?? "").split(delimiter).filter(Boolean), ...defaultBinDirs()];
	for (const d of dirs) {
		const p = join(d, command);
		try {
			if (statSync(p).isFile()) return p;
		} catch { /* not here */ }
	}
	return undefined;
}

function defaultBinDirs(): string[] {
	return [resolve(import.meta.dir, "../../node_modules/.bin")];
}

/** Environment for the agent process: the host's, minus pipaya's own variables, plus the profile's folder. */
export function agentEnv(spec: AgentSpec, configDir: string, source: Record<string, string | undefined> = process.env): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(source)) {
		if (v !== undefined && !/^PIPAYA_/i.test(k)) env[k] = v;
	}
	return { ...env, ...spec.env(configDir) };
}

export interface AcpLaunch { command: string; args: string[]; env: Record<string, string> }

export class AcpProfiles {
	private onChange: (() => void) | undefined;

	constructor(private db: Database, private dataDir: string, private binDirs: string[] = []) {}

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

	view(p: AcpProfile) {
		const spec = AGENT_SPECS[p.agent];
		const dir = this.configDir(p);
		const path = findBinary(spec.command, this.binDirs);
		return {
			id: p.id, label: p.label, agent: p.agent, agentName: spec.name, configDir: dir, enabled: p.enabled,
			model: `${ACP_PROVIDER_ID}/${p.id}`,
			binary: { found: Boolean(path), command: spec.command, ...(path ? { path } : {}), install: spec.install },
			loginCommand: spec.login(dir),
		};
	}

	/** How to start the profile's agent. Creates its folder (the CLIs refuse a missing one). */
	launch(id: string): AcpLaunch & { profile: AcpProfile } {
		const p = this.get(id);
		if (!p) throw badRequest(`agent profile ${id} does not exist`);
		if (!p.enabled) throw badRequest(`agent profile ${p.label} is switched off`);
		const spec = AGENT_SPECS[p.agent];
		const path = findBinary(spec.command, this.binDirs);
		if (!path) throw badRequest(`${spec.command} is not installed; install it with: ${spec.install}`);
		const dir = this.configDir(p);
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
		return { profile: p, command: path, args: spec.args(dir), env: agentEnv(spec, dir) };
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
