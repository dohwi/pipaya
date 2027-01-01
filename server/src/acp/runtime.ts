import { realpathSync, statSync } from "node:fs";
import { isAbsolute, sep } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { QueueNotice } from "../concurrency-gate.ts";
import type { QuestionManager } from "../questions.ts";
import type { SkillRef } from "../skills.ts";
import { AcpAgent, type AcpAgentOptions, type AcpMcpServer, type AcpPermissionRequest } from "./agent.ts";
import { ACP_AGY_BRIDGE_SERVER, type AcpBridge, type AcpBridgeOpen } from "./bridge.ts";
import { resetFromReading, type AcpFailover } from "./failover.ts";
import { FILE_LINK_GUIDE } from "../session-types.ts";
import { bridgeInstructions } from "./bridge-proxy.ts";
import type { AcpLegacyTty } from "./legacy-tty.ts";
import { provisionSessionProfile } from "./provision.ts";
import type { AcpAgentKind, AcpLaunch, AcpProfiles } from "./profiles.ts";
import type { AcpStandby } from "./standby.ts";
import type { AcpSessionIds } from "./session-ids.ts";

/** What SessionManager needs to run a session on an agent CLI instead of pi's own loop. */
export interface AcpRuntimeDeps {
	onTurnTiming?: AcpAgentOptions["onTurnTiming"];
	profiles: AcpProfiles;
	ids: AcpSessionIds;
	questions: QuestionManager;
	skills: (cwd: string, id: string) => SkillRef[];
	home?: string;
	mcpServers: () => AcpMcpServer[];
	/** The models a CLI offers changed (re-register the providers so the picker shows them). */
	onCatalogChange?: () => void;
	bridge?: AcpBridge;
	/** Conversations carried over from the retired terminal mode: reopened strictly, never replaced by a new one. */
	legacy?: AcpLegacyTty;
	/** Automatic account switching (settings and which accounts are spent); without it a chat stays on its account. */
	failover?: AcpFailover;
	/** Last limit reading of an account (when it comes back after its limit was spent). */
	quotaReading?: (profileId: string) => import("./quota.ts").AcpQuotaReading | undefined;
	log?: (msg: string) => void;
}

/** "Allow once" is what a person picks by default when they just want the work to go on. */
const RECOMMENDED_KINDS = ["allow_once", "allow_always"];
/** An answer that also drops every later approval (Claude's plan exit "Yes, and bypass permissions"): never the recommended one, and labelled. */
const dropsApprovals = (o: { optionId: string; name: string }) => /bypass|full[-_ ]?access|dangerously/i.test(`${o.optionId} ${o.name}`);

/** Match the actual session's launch exactly, including the account's proxy and CLI settings. */
export function chatLaunch(profiles: AcpProfiles, profileId: string): { agent: AcpAgentKind; launch: AcpLaunch } {
	const { command, args, env, profile } = profiles.launch(profileId);
	const chatEnv = profile.agent === "agy" ? { ...env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" } : env;
	return { agent: profile.agent, launch: { command, args, env: chatEnv } };
}

/**
 * Builds the agent for one session. The profile comes from the model id (`acp-<agent>/<profile>[/<model>]`) and stays the
 * session's: switching to another profile is a person's choice (a new model pick), or automatic switching (failover.ts)
 * when the CLI's switch is on and the account spent its usage limit.
 */
export function createAcpAgent(deps: AcpRuntimeDeps, input: { modelInstructions?: AcpAgentOptions["modelInstructions"]; standby?: AcpStandby; newChat?: boolean; sessionId: string; cwd: string; checkCwd: () => void; model: Model<Api>; messages: AgentMessage[]; bridge?: AcpBridgeOpen; bridgeToolNames: () => readonly string[]; questionGuidance: (available: boolean) => string; permissionFallback: () => "once" | "ask" | "deny"; denyRequests?: () => boolean; promptNote?: () => string | null; onAcquire?: () => void; onQueue?: (notice: QueueNotice) => void; onState?: AcpAgentOptions["onState"]; archivedCalls?: AcpAgentOptions["archivedCalls"]; onToolCallChanged?: AcpAgentOptions["onToolCallChanged"]; onTurnFailure?: AcpAgentOptions["onTurnFailure"]; holdQueueOn?: AcpAgentOptions["holdQueueOn"]; waitForClose: () => Promise<void>; guardDispatch?: () => void; onDropQueued: () => void }): AcpAgent {
	// the model id is `<profile>` (the CLI's default model) or `<profile>/<the CLI's model value>`
	const { profile, value } = deps.profiles.resolveModel(input.model.id);
	const profileId = profile.id;
	const currentLogin = deps.profiles.catalogs.bind(profileId);
	const binding = deps.ids.get(input.sessionId, profileId);
	const { launch } = chatLaunch(deps.profiles, profileId);
	const bridge = input.bridge?.entry;
	const configDir = deps.profiles.configDir(profile);
	const agy = profile.agent === "agy";
	// agy supports per-session stdio servers. A separate name avoids the `pipaya` entry older versions
	// installed in the shared profile. Do not edit user MCP JSON or export a lease to other MCP servers.
	const codexBridge = profile.agent === "codex" ? bridge : undefined;
	const entry = codexBridge ? undefined : agy && bridge ? { ...bridge, name: ACP_AGY_BRIDGE_SERVER } : bridge;
	// the skill folders this start linked into the profile: reads inside them need no question (see readsLinkedSkill)
	let skillRoots: string[] = [];
	const beforeStart = async () => {
		await input.waitForClose();
		if (input.bridge?.signal.aborted) return;
		input.checkCwd();
		skillRoots = provisionSessionProfile({ agent: profile.agent, profileId, configDir,
			home: deps.home, skills: deps.skills(input.cwd, input.sessionId), log: deps.log });
	};
	const servers = deps.mcpServers().filter(({ name }) => name !== entry?.name);
	const agent = new AcpAgent({
		sessionId: input.sessionId,
		cwd: input.cwd,
		kind: profile.agent,
		launch,
		takeStandby: () => {
			if (!input.standby || !currentLogin()) return;
			const target = { profile: profileId, cwd: input.cwd, launch };
			if (input.newChat && !binding) return input.standby.take(target);
			if (!binding || binding.cwd !== input.cwd || binding.homeModes || deps.legacy?.has(input.sessionId)) return;
			return input.standby.take({ ...target, resume: input.sessionId });
		},
		model: input.model,
		messages: input.messages,
		beforeStart,
		onDropQueued: input.onDropQueued,
		guardDispatch: input.guardDispatch,
		mcpServers: entry ? [...servers, entry] : servers,
		// Resolve at the first prompt, not when the agent is constructed (the session is not live yet).
		bridgeInstructions: () => {
			const policy = input.questionGuidance(!!bridge && input.bridgeToolNames().includes("ask_user"));
			const guide = `${FILE_LINK_GUIDE} ${policy}`;
			return bridge ? `${bridgeInstructions} Pipaya working directory for this CLI connection: ${JSON.stringify(input.cwd)}. ${guide}` : guide;
		},
		expectBridge: !!bridge,
		codexBridge,
		promptNote: input.promptNote,
		modelInstructions: input.modelInstructions,
		acquireTurn: (signal) => { input.onAcquire?.(); return deps.profiles.acquireTurn(profileId, signal, input.onQueue); },
		onState: input.onState,
		onTurnTiming: deps.onTurnTiming,
		archivedCalls: input.archivedCalls,
		onToolCallChanged: input.onToolCallChanged,
		bridgeBearer: input.bridge?.bearer,
		...(value ? { modelValue: value } : {}),
		resumeSessionId: deps.legacy?.pending(input.sessionId, profileId)?.conversation ?? binding?.id,
		onSessionId: (acpId) => deps.ids.set(input.sessionId, profileId, acpId, input.cwd),
		mustResume: () => !!deps.legacy?.pending(input.sessionId, profileId) || (!!binding && (binding.cwd !== input.cwd || !!binding.homeModes)),
		// what the CLI reports when a session opens is the freshest list: keep it for the picker. A new conversation, read
		// before any choice was sent, shows the CLI's own default as a probe would, so it also counts as one.
		onCatalog: (c, fresh) => {
			if (!currentLogin()) return;
			const before = deps.profiles.catalogs.get(profileId);
			const after = deps.profiles.catalogs.set(profileId, c, fresh === true);
			// what a model offers is learnt as chats select it: a new model, strength list or fast switch re-registers the models
			if (JSON.stringify([after?.models, after?.efforts, after?.perModel]) !== JSON.stringify([before?.models, before?.efforts, before?.perModel])) deps.onCatalogChange?.();
		},
		// a CLI that fails to start or dies shows as broken in the settings until it works again
		onHealth: (h) => { if (currentLogin()) deps.profiles.report(profileId, h); },
		// a spent limit takes the account out of automatic switching until it resets (a lost login is known from its status)
		onTurnFailure: (f, retryable) => {
			if (currentLogin() && f.kind === "limit") deps.failover?.mark(profileId, "limit", f.resetsAt ?? resetFromReading(deps.quotaReading?.(profileId), Date.now()));
			input.onTurnFailure?.(f, retryable);
		},
		holdQueueOn: input.holdQueueOn,
		askPermission: (req, signal) => {
			if (input.denyRequests?.()) return Promise.resolve(null);
			// This lease serves only the session's enabled bridge tools, which still run through pipaya's own policy.
			const pipayaTool = req.bridgeTool && input.bridge && !input.bridge.signal.aborted && input.bridgeToolNames().includes(req.bridgeTool);
			// A CLI may still try a cached, disabled ask_user. Decline it rather than opening
			// an approval dialog for a question the bridge will never execute.
			if (req.bridgeTool === "ask_user" && !pipayaTool) return Promise.resolve(null);
			// agy also asks to read linked skill files; those were linked specifically so the CLI can read them.
			const linkedSkill = req.readPath && readsLinkedSkill(req.readPath, skillRoots);
			const allow = pipayaTool || linkedSkill ? allowOnce(req.options) : undefined;
			if (allow) return Promise.resolve(allow.optionId);
			// Only ask on an explicit interactive fallback. No suitable one-time option means refusal.
			const fallback = input.permissionFallback();
			if (fallback !== "ask") return Promise.resolve(fallback === "once" ? allowOnce(req.options)?.optionId ?? null : null);
			return askPermission(deps.questions, input.sessionId, req, signal);
		},
		log: deps.log,
	});
	if (binding?.homeModes) {
		const modes = JSON.parse(binding.homeModes);
		if (modes.permission || modes.current) agent.restoreOnNextPrompt = modes;
		agent.homeModeChecked = () => deps.ids.modeChecked(input.sessionId, profileId, input.cwd);
	}
	return agent;
}

/** The CLI's plain "allow this once" answer, if it offers one. */
export const allowOnce = (options: AcpPermissionRequest["options"]) => options.find((o) => o.kind === "allow_once" && !dropsApprovals(o));

/**
 * The file sits inside one of the skill folders linked into the CLI's profile (`roots`: their real paths), reached
 * through the profile's link or directly. Only an absolute path with no `..` step counts: the CLI then opens what is
 * checked here (a `..` after a link would climb out of the link's target, not out of the link).
 */
export function readsLinkedSkill(path: string, roots: readonly string[]): boolean {
	if (!roots.length || !isAbsolute(path) || path.split(/[\\/]/).includes("..")) return false;
	let file: string;
	try {
		file = realpathSync(path);
		if (!statSync(file).isFile()) return false;
	} catch { return false; }
	return roots.some((dir) => file.startsWith(dir.endsWith(sep) ? dir : dir + sep));
}

/** The agent asks before a tool runs: shown to the person as a question with the agent's own options. */
export async function askPermission(questions: QuestionManager, sessionId: string, req: AcpPermissionRequest, signal: AbortSignal): Promise<string | null> {
	if (!req.options.length) return null;
	const labels = uniqueLabels(req.options.map((o) => o.name?.trim() || o.kind?.trim() || o.optionId));
	const recommended = req.options.findIndex((o) => RECOMMENDED_KINDS.includes(o.kind) && !dropsApprovals(o));
	const warn = req.options.map((o) => dropsApprovals(o) ? "Turns off every later approval for this session" : "");
	const outcome = await questions.ask({
		sessionId,
		// the CLI's own call id: the client shows the question on that call's card (a prefixed id had no card, so it never showed)
		toolCallId: req.toolCallId,
		question: req.title ? `Allow: ${req.title}?` : "Allow this action?",
		options: labels,
		...(recommended >= 0 ? { recommended: labels[recommended] } : {}),
		...(warn.some(Boolean) ? { descriptions: warn } : {}),
		allowFreeText: false,
		permission: true,
	}, signal);
	if (outcome.status !== "answered") return null;
	// "left to you" or anything unexpected: refuse rather than guess a permission
	return req.options[labels.indexOf(outcome.answer)]?.optionId ?? null;
}

/** Reserve supplied labels first: a generated suffix must not steal another option's name. */
export function uniqueLabels(names: string[]): string[] {
	const taken = new Set(names.map(n => n.trim()).filter(Boolean));
	const used = new Set<string>();
	return names.map((name, index) => {
		const base = name.trim() || `Option ${index + 1}`;
		let label = base;
		for (let i = 2; used.has(label) || (taken.has(label) && label !== name.trim()); i++) label = `${base} (${i})`;
		used.add(label);
		return label;
	});
}
