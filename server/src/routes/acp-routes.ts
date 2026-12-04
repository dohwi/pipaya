import type { FastifyInstance } from "fastify";
import Type from "typebox";
import { AcpLoginStateSchema, type AcpLogins } from "../acp/login.ts";
import { ACP_AGENT_KINDS, acpAgentList, AcpProfilesBody, AcpProfilesResult, type AcpAgentKind, type AcpProfiles } from "../acp/profiles.ts";
import { AcpSessionMode, type AcpSessionSettings } from "../acp/session-mode.ts";
import { badRequest, conflict, notFound } from "../errors.ts";
import type { EventBus } from "../events.ts";
import type { HttpAuthContext } from "../http-hooks.ts";
import { errors } from "../schemas.ts";
import type { TypeBoxProvider } from "../typebox-provider.ts";

/** How long a profile list waits for the CLIs' own login checks before answering with what it knows. */
const STATUS_WAIT_MS = 4000;

/** The sessions side of renaming a profile: end its idle CLIs first (refusing while one works), then republish them. */
export interface ProfileSessions {
	release: (profileId: string) => Promise<string[]>;
	renamed: (sessionIds: string[]) => void;
}

/**
 * Agent profiles: official agent CLIs (Claude Code, Codex, Antigravity) a session can run on, each with its own login
 * folder. The server installs a profile's CLI itself when it is missing and runs the CLI's own login for the apps.
 */
export function registerAcpRoutes(server: FastifyInstance, profiles: AcpProfiles, logins: AcpLogins, bus: EventBus, settings: AcpSessionSettings, onModeChange: (previous: AcpSessionMode) => void, { extensionCallerOf, deviceOf }: Pick<HttpAuthContext, "extensionCallerOf" | "deviceOf">, sessions?: ProfileSessions): void {
	const app = server.withTypeProvider<TypeBoxProvider>();
	const result = Type.Object({ ...AcpProfilesResult.properties, sessionMode: AcpSessionMode });
	const changed = () => bus.publish(null, "configuration_updated", { scope: "acp" });
	const view = (showAccount = true) => ({
		profiles: profiles.list().map((p) => profiles.view(p, showAccount ? logins.active(p.id)?.id : undefined, showAccount)),
		agents: acpAgentList(),
		sessionMode: settings.get(),
	});
	/** Installs the CLI of every profile that has none yet, in the background; the apps hear when each one ends. */
	const installMissing = () => {
		const agents = new Set(profiles.list().filter((p) => p.enabled).map((p) => p.agent));
		for (const agent of agents) {
			if (profiles.view({ id: "_", label: "_", agent, enabled: true }).setup.installed || profiles.tools.installing(agent)) continue;
			void profiles.tools.install(agent).catch(() => {}).finally(changed);
		}
	};

	app.get("/acp/profiles", {
		schema: { response: { 200: result, ...errors(401) } },
		handler: async (req, reply) => {
			reply.header("cache-control", "no-store");
			const showAccount = !extensionCallerOf.has(req.raw) && !deviceOf.has(req.raw);
			await Promise.race([profiles.refreshStatus(), Bun.sleep(STATUS_WAIT_MS)]);
			// a signed-in account whose models were never read (made before this, or signed in from a terminal): read them once
			for (const p of profiles.list()) {
				const v = profiles.view(p, undefined, false);
				if (p.enabled && v.setup.loggedIn === true && v.models.fetchedAt === null && !v.models.loading) profiles.refreshModels(p.id, changed);
			}
			return view(showAccount);
		},
	});
	app.put("/acp/profiles", {
		schema: { body: AcpProfilesBody, response: { 200: result, ...errors(400, 401, 409) } },
		handler: async (req) => {
			const before = profiles.list();
			const after = new Map(profiles.set(req.body.profiles).map((p) => [p.id, p]));
			for (const old of before) {
				const p = after.get(old.id);
				if (!p || p.agent !== old.agent || profiles.configDir(p) !== profiles.configDir(old)) logins.invalidate(old.id);
			}
			installMissing();
			changed();
			return view();
		},
	});
	app.post("/acp/profiles/:id/rename", {
		schema: {
			params: Type.Object({ id: Type.String() }),
			body: Type.Object({ id: Type.String({ minLength: 1, maxLength: 31 }) }, { additionalProperties: false }),
			response: { 200: result, ...errors(400, 401, 404, 409) },
		},
		handler: async (req) => {
			const from = req.params.id;
			const to = req.body.id.trim();
			if (!profiles.get(from)) throw notFound("agent profile");
			// the sign-in writes into the profile's folder, which moves with the id
			if (from !== to && logins.active(from)) throw conflict("a sign-in is running for this profile; finish or cancel it first", { reason: "profile_busy" });
			let ids: string[] = [];
			await profiles.rename(from, to, async (pid) => { ids = (await sessions?.release(pid)) ?? []; });
			if (from !== to) {
				logins.invalidate(from);
				sessions?.renamed(ids);
				changed();
			}
			return view();
		},
	});
	app.put("/acp/settings", {
		schema: { body: Type.Object({ sessionMode: AcpSessionMode }), response: { 200: result, ...errors(400, 401, 403) } },
		handler: async (req) => {
			const previous = settings.get();
			settings.set(req.body.sessionMode);
			changed();
			if (previous !== req.body.sessionMode) onModeChange(previous);
			return view();
		},
	});
	app.post("/acp/profiles/:id/models", {
		schema: { params: Type.Object({ id: Type.String() }), response: { 200: result, ...errors(400, 401, 404) } },
		handler: async (req) => {
			const p = profiles.get(req.params.id);
			if (!p) throw notFound("agent profile");
			if (!profiles.refreshModels(p.id, changed)) throw badRequest("the profile is off or its CLI is not installed");
			return view();
		},
	});
	app.post("/acp/tools/:agent/install", {
		schema: { params: Type.Object({ agent: Type.String() }), response: { 200: result, ...errors(400, 401) } },
		handler: async (req) => {
			const agent = req.params.agent as AcpAgentKind;
			if (!ACP_AGENT_KINDS.includes(agent)) throw badRequest(`unknown agent ${agent}`);
			void profiles.tools.install(agent).catch(() => {}).finally(changed);
			return view();
		},
	});
	app.post("/acp/profiles/:id/login", {
		schema: { params: Type.Object({ id: Type.String() }), response: { 200: AcpLoginStateSchema, ...errors(400, 401, 404, 409) } },
		handler: async (req, reply) => {
			reply.header("cache-control", "no-store");
			const p = profiles.get(req.params.id);
			if (!p) throw notFound("agent profile");
			const active = logins.active(p.id);
			if (active) return active;
			const state = logins.start(p.id, p.agent, profiles.configDir(p), profiles.loginCommand(p));
			changed(); // A pane reopened while the start request was in flight can discover it on the next list refresh.
			return state;
		},
	});
	const LoginParams = Type.Object({ id: Type.String() });
	app.get("/acp/logins/:id", {
		schema: { params: LoginParams, response: { 200: AcpLoginStateSchema, ...errors(401, 404) } },
		handler: async (req, reply) => {
			reply.header("cache-control", "no-store");
			return logins.get(req.params.id);
		},
	});
	app.post("/acp/logins/:id/answer", {
		schema: { params: LoginParams, body: Type.Object({ code: Type.String({ minLength: 1, maxLength: 4000 }) }), response: { 200: AcpLoginStateSchema, ...errors(400, 401, 404, 409) } },
		handler: async (req, reply) => {
			reply.header("cache-control", "no-store");
			return logins.answer(req.params.id, req.body.code);
		},
	});
	app.delete("/acp/logins/:id", {
		schema: { params: LoginParams, response: { 200: AcpLoginStateSchema, ...errors(401, 404) } },
		handler: async (req) => logins.cancel(req.params.id),
	});
}
