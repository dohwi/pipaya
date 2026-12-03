import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { QuestionManager } from "../questions.ts";
import { AcpAgent, type AcpMcpServer, type AcpPermissionRequest } from "./agent.ts";
import type { AcpBridge, AcpBridgeEntry } from "./bridge.ts";
import type { AcpProfiles } from "./profiles.ts";
import type { AcpSessionIds } from "./session-ids.ts";

/** What SessionManager needs to run a session on an agent CLI instead of pi's own loop. */
export interface AcpRuntimeDeps {
	profiles: AcpProfiles;
	ids: AcpSessionIds;
	questions: QuestionManager;
	mcpServers: () => AcpMcpServer[];
	/** The models a CLI offers changed (re-register the providers so the picker shows them). */
	onCatalogChange?: () => void;
	bridge?: AcpBridge;
	log?: (msg: string) => void;
}

/** "Allow once" is what a person picks by default when they just want the work to go on. */
const RECOMMENDED_KINDS = ["allow_once", "allow_always"];

/**
 * Builds the agent for one session. The profile comes from the model id (`acp-<agent>/<profile>[/<model>]`) and stays the
 * session's: switching to another profile is a person's choice (a new model pick), never something pipaya does on its own.
 */
export function createAcpAgent(deps: AcpRuntimeDeps, input: { sessionId: string; cwd: string; model: Model<Api>; messages: AgentMessage[]; bridge?: { entry: AcpBridgeEntry; bearer: string }; promptNote?: () => string | null;
	/** Answers permission requests without asking anyone (a subagent): the chosen optionId, or null to cancel. */
	autoPermission?: (req: AcpPermissionRequest) => string | null }): AcpAgent {
	// the model id is `<profile>` (the CLI's default model) or `<profile>/<the CLI's model value>`
	const { profile, value } = deps.profiles.resolveModel(input.model.id);
	const profileId = profile.id;
	const launch = deps.profiles.launch(profileId);
	const bridge = input.bridge?.entry;
	const servers = deps.mcpServers();
	return new AcpAgent({
		sessionId: input.sessionId,
		cwd: input.cwd,
		kind: launch.profile.agent,
		launch: { command: launch.command, args: launch.args, env: launch.env },
		model: input.model,
		messages: input.messages,
		mcpServers: bridge ? [...servers.filter(({ name }) => name !== bridge.name), bridge] : servers,
		promptNote: input.promptNote,
		bridgeBearer: input.bridge?.bearer,
		...(value ? { modelValue: value } : {}),
		resumeSessionId: deps.ids.get(input.sessionId, profileId),
		onSessionId: (acpId) => deps.ids.set(input.sessionId, profileId, acpId),
		// what the CLI reports when a session opens is the freshest list: keep it for the picker
		onCatalog: (c) => {
			const before = JSON.stringify(deps.profiles.catalogs.get(profileId)?.models ?? []);
			deps.profiles.catalogs.set(profileId, c);
			if (JSON.stringify(c.models) !== before) deps.onCatalogChange?.();
		},
		askPermission: input.autoPermission ? async (req) => input.autoPermission!(req) : (req, signal) => askPermission(deps.questions, input.sessionId, req, signal),
		log: deps.log,
	});
}

/** The agent asks before a tool runs: shown to the person as a question with the agent's own options. */
export async function askPermission(questions: QuestionManager, sessionId: string, req: AcpPermissionRequest, signal: AbortSignal): Promise<string | null> {
	if (!req.options.length) return null;
	const labels = uniqueLabels(req.options.map((o) => o.name || o.kind || o.optionId));
	const recommended = req.options.findIndex((o) => RECOMMENDED_KINDS.includes(o.kind));
	const outcome = await questions.ask({
		sessionId,
		toolCallId: `acp-permission-${req.toolCallId}`,
		question: req.title ? `Allow: ${req.title}?` : "Allow this action?",
		options: labels,
		...(recommended >= 0 ? { recommended: labels[recommended] } : {}),
		allowFreeText: false,
	}, signal);
	if (outcome.status !== "answered") return null;
	const i = labels.indexOf(outcome.answer);
	// "left to you" or anything unexpected: refuse rather than guess a permission
	return i >= 0 ? req.options[i]!.optionId : null;
}

/** The client keys answer buttons by text, so two options with the same name get a suffix. */
export function uniqueLabels(names: string[]): string[] {
	const used = new Set<string>();
	return names.map((n) => {
		let label = n;
		for (let i = 2; used.has(label); i++) label = `${n} (${i})`;
		used.add(label);
		return label;
	});
}
