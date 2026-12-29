import type { FastifyInstance } from "fastify";
import Type from "typebox";
import { AcpLoginStateSchema, type AcpLogins } from "../acp/login.ts";
import { AGENT_SPECS, ACP_AGENT_KINDS, publicLabel, acpAgentList, AcpCompactionBody, AcpProfilesBody, AcpProfilesResult, type AcpAgentKind, type AcpProfiles } from "../acp/profiles.ts";
import { AcpFailoverBody, AcpFailoverSchema, DEFAULT_ACP_FAILOVER, type AcpFailover } from "../acp/failover.ts";
import { AcpQuotaView, type AcpQuotas } from "../acp/quota.ts";
import { checkProxy, normalizeProxyUrl, ALL_PROXY_SCHEMES, restoreProxyPassword } from "../proxy-url.ts";
import type { AcpRefresher } from "../acp/refresh.ts";
import { badRequest, conflict, HttpError, notFound } from "../errors.ts";
import type { EventBus } from "../events.ts";
import type { HttpAuthContext } from "../http-hooks.ts";
import { errors } from "../schemas.ts";
import type { TypeBoxProvider } from "../typebox-provider.ts";

/** Agent CLI sessions no longer run as the CLI's own terminal (TUI); every one is a pipaya chat. */
export const terminalModeRemoved = () =>
	new HttpError(400, "terminal_mode_removed", "agent CLI sessions run only as chats now; the terminal mode was removed (update the app)");

/** How long a profile list waits for the CLIs' own login checks before answering with what it knows. */
const STATUS_WAIT_MS = 4000;

/**
 * Agent profiles: official agent CLIs (Claude Code, Codex, Antigravity) a session can run on, each with its own login
 * folder. The server installs a profile's CLI itself when it is missing and runs the CLI's own login for the apps.
 */
export function registerAcpRoutes(server: FastifyInstance, profiles: AcpProfiles, logins: AcpLogins, bus: EventBus, { extensionCallerOf, deviceOf }: Pick<HttpAuthContext, "extensionCallerOf" | "deviceOf">, quotas?: AcpQuotas, refresher?: Pick<AcpRefresher, "noteInterest" | "forget">, failover?: AcpFailover, restartProfile?: (id: string) => void): void {
	const app = server.withTypeProvider<TypeBoxProvider>();
	// `sessionMode` is always "chat": agent CLIs run only as chats now; kept for apps that still read it
	const result = Type.Object({ ...AcpProfilesResult.properties, failover: AcpFailoverSchema, sessionMode: Type.Literal("chat") });
	const changed = () => bus.publish(null, "configuration_updated", { scope: "acp" });
	const view = (showAccount = true) => ({
		profiles: profiles.views(showAccount ? id => logins.active(id)?.id : undefined),
		compaction: profiles.compaction(),
		failover: failover?.get() ?? DEFAULT_ACP_FAILOVER(),
		agents: acpAgentList(),
		sessionMode: "chat" as const,
	});
	/** Installs the CLI of every profile that has none yet, in the background; the apps hear when each one ends. */
	const installMissing = () => {
		const agents = new Set(profiles.list().filter((p) => p.enabled).map((p) => p.agent));
		for (const agent of agents) {
			if (profiles.view({ id: "_", label: "_", agent, enabled: true }).setup.installed || profiles.tools.installing(agent)) continue;
			void profiles.tools.install(agent).then(() => profiles.clearAgentFaults(agent), () => {}).finally(changed);
		}
	};

	app.get("/acp/profiles", {
		schema: { response: { 200: result, ...errors(401) } },
		handler: async (req, reply) => {
			reply.header("cache-control", "no-store");
			const showAccount = !extensionCallerOf.has(req.raw) && !deviceOf.has(req.raw);
			await Promise.race([profiles.refreshStatus(), Bun.sleep(STATUS_WAIT_MS)]);
			// a signed-in account whose models were never read (made before this, or signed in from a terminal): read them once.
			// Not while its CLI is broken: the failed read would announce a change, every app would ask again, and so on
			// forever; "다시 시도" (POST …/check) reads again on purpose.
			const snapshot = view(showAccount);
			for (const v of snapshot.profiles) {
				if (v.enabled && v.setup.loggedIn === true && !v.setup.fault && v.models.fetchedAt === null && !v.models.loading) {
					v.models.loading = profiles.refreshModels(v.id, changed);
				}
			}
			return snapshot;
		},
	});
	app.put("/acp/profiles", {
		schema: {
			querystring: Type.Object({ base: Type.Optional(Type.String({ maxLength: 2000, description: "Comma-separated ids of the list this save was made from; 409 when accounts were added or removed since" })) }),
			body: AcpProfilesBody, response: { 200: result, ...errors(400, 401, 409) },
		},
		handler: async (req) => {
			const before = profiles.list();
			// The body is the whole list: one made before another device deleted an account would bring it back, still signed
			// in from its kept folder, and one made before an account was added would delete that.
			if (req.query.base !== undefined) {
				const seen = new Set(req.query.base.split(",").filter(Boolean));
				if (seen.size !== before.length || before.some((p) => !seen.has(p.id))) throw conflict("the accounts changed in the meantime; check the list and try again", { reason: "profiles_changed" });
			}
			const after = new Map(profiles.set(req.body.profiles).map((p) => [p.id, p]));
			for (const old of before) {
				const p = after.get(old.id);
				if (!p || p.agent !== old.agent || profiles.configDir(p) !== profiles.configDir(old)) {
					logins.invalidate(old.id);
					refresher?.forget(old.id);
					quotas?.forget(old.id);
					failover?.forget(old.id);
				}
				// a CLI that runs takes its proxy when it starts: one whose account now goes out another way starts again
				else if ((old.enabled && !p.enabled) || p.proxy !== old.proxy) {
					logins.invalidate(old.id);
					if (p.proxy !== old.proxy) restartProfile?.(old.id);
					refresher?.forget(old.id);
					quotas?.forget(old.id);
				}
			}
			installMissing();
			changed();
			return view();
		},
	});
	/**
	 * "계정 추가": an account of `agent` waiting for its first sign-in, removed again when nobody signs in for five minutes.
	 * While one waits, adding again hands that one back (with its running sign-in), so repeated taps never pile accounts up.
	 */
	app.post("/acp/profiles/add", {
		schema: {
			body: Type.Object({ agent: Type.Union(ACP_AGENT_KINDS.map((k) => Type.Literal(k))) }, { additionalProperties: false }),
			response: { 200: Type.Object({ ...result.properties, added: Type.String({ description: "Id of the account waiting for its sign-in" }) }), ...errors(400, 401, 409) },
		},
		handler: async (req) => {
			const made = profiles.addPending(req.body.agent);
			installMissing();
			changed();
			return { ...view(), added: made.id };
		},
	});
	/**
	 * How each CLI compacts its own context (every account of it). Applies to CLIs started from now on: a chat whose CLI
	 * is already running keeps what it started with until that CLI stops.
	 */
	app.put("/acp/compaction", {
		schema: { body: AcpCompactionBody, response: { 200: result, ...errors(400, 401, 403) } },
		handler: async (req) => {
			profiles.setCompaction(req.body);
			changed();
			return view();
		},
	});
	/**
	 * Automatic account switching per CLI: a chat whose account spent its usage limit (or, when asked, was signed out)
	 * goes on with the next account of that CLI, in the order of the accounts. A save names only what it changes.
	 */
	app.put("/acp/failover", {
		schema: { body: AcpFailoverBody, response: { 200: result, ...errors(400, 401, 403) } },
		handler: async (req) => {
			if (!failover) throw badRequest("automatic account switching is not available on this server");
			failover.set(req.body);
			changed();
			return view();
		},
	});
	/** "다시 사용": an account marked as having spent its limit takes part in switching again now. */
	app.post("/acp/profiles/:id/available", {
		schema: { params: Type.Object({ id: Type.String() }), response: { 200: result, ...errors(400, 401, 404) } },
		handler: async (req) => {
			if (!profiles.get(req.params.id)) throw notFound("agent profile");
			failover?.clear(req.params.id);
			changed();
			return view();
		},
	});
	/**
	 * The public IP the internet sees for an account: through `proxy` when the body names one (a masked password is the
	 * saved one), else through the account's saved proxy, else the server's own. Checked by the server, not by the CLI.
	 */
	app.post("/acp/profiles/:id/proxy-check", {
		schema: {
			params: Type.Object({ id: Type.String() }),
			body: Type.Optional(Type.Object({ proxy: Type.Optional(Type.String({ maxLength: 500 })) }, { additionalProperties: false })),
			response: { 200: Type.Object({ ok: Type.Boolean(), ip: Type.Optional(Type.String()), error: Type.Optional(Type.String()), durationMs: Type.Number(), via: Type.Union([Type.Literal("proxy"), Type.Literal("direct")]) }), ...errors(400, 401, 404) },
		},
		handler: async (req, reply) => {
			reply.header("cache-control", "no-store");
			const p = profiles.get(req.params.id);
			if (!p) throw notFound("agent profile");
			const asked = req.body?.proxy;
			const url = asked === undefined ? p.proxy : restoreProxyPassword(normalizeProxyUrl(asked, ALL_PROXY_SCHEMES), p.proxy);
			const r = await checkProxy(url);
			return { ...r, via: url ? "proxy" as const : "direct" as const };
		},
	});
	// Older apps still save the display mode: "chat" is accepted as is, the retired terminal mode is refused.
	app.put("/acp/settings", {
		schema: { body: Type.Object({ sessionMode: Type.Union([Type.Literal("chat"), Type.Literal("terminal")]) }), response: { 200: result, ...errors(400, 401, 403) } },
		handler: async (req) => {
			if (req.body.sessionMode === "terminal") throw terminalModeRemoved();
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
	/**
	 * How much of each signed-in account's plan limit is left, asked from its CLI (cached for a few minutes, see
	 * quota.ts). `refresh=1` reads again now; `id` limits the answer to one profile. Profiles that are off or signed out
	 * are left out.
	 */
	if (quotas) app.get("/acp/usage", {
		schema: {
			querystring: Type.Object({ id: Type.Optional(Type.String({ maxLength: 40 })), refresh: Type.Optional(Type.Union([Type.Literal("1"), Type.Literal("0")])) }),
			response: { 200: Type.Object({ quotas: Type.Array(AcpQuotaView) }), ...errors(400, 401, 404) },
		},
		handler: async (req, reply) => {
			reply.header("cache-control", "no-store");
			const { id, refresh } = req.query;
			// someone looks at limits: the background keeps them fresh from now on (acp/refresh.ts)
			refresher?.noteInterest();
			if (id && !profiles.get(id)) throw notFound("agent profile");
			await Promise.race([profiles.refreshStatus(id), Bun.sleep(STATUS_WAIT_MS)]);
			const wanted = profiles.list().filter((p) => (id ? p.id === id : true) && p.enabled && profiles.cachedLogin(p) !== false);
			// an extension polls: it gets what the cache holds (refreshed behind it when due) and never forces a CLI run
			const extension = extensionCallerOf.has(req.raw);
			const showAccount = !extension && !deviceOf.has(req.raw);
			await Promise.all(wanted.map((p) => extension ? quotas.readStale(p.id) : quotas.read(p.id, refresh === "1")));
			// A sibling may have kept us waiting past a login or proxy change. Assemble from current bindings and
			// their current cache only, synchronously; forget() removes both completed and outstanding readings.
			const list = [];
			for (const old of wanted) {
				const p = profiles.get(old.id);
				const q = quotas.cached(old.id);
				if (!q || !p?.enabled || old.agent !== p.agent || old.proxy !== p.proxy || profiles.configDir(old) !== profiles.configDir(p)) continue;
				if (profiles.cachedLogin(p) === false) continue;
				// a CLI's error text can name the account: only the owner's apps see it
				const { error, ownerHandle, ...rest } = q;
				const handle = p.agent === "copilot" && p.autoLabel && !logins.active(p.id) ? ownerHandle : undefined;
				const plan = p.agent === "agy" && q.status === "ok" ? profiles.catalogs.get(p.id)?.agyPlan : undefined;
				list.push({ ...rest, ...(plan ? { plan } : {}), ...(showAccount && error ? { error } : {}), agent: p.agent, label: showAccount ? (handle ?? p.label) : publicLabel(p) });
			}
			return { quotas: list };
		},
	});
	const restartManual = (id: string) => {
		profiles.catalogs.cancel(id);
		restartProfile?.(id);
	};
	/**
	 * The settings' "새로고침": every switched-on account (or only `id`) reads its model list and, when limits are read
	 * here, its plan limits again now, in the background. The apps hear of new models (configuration_updated) and changed
	 * limits (acp_usage_updated) when the CLIs answer.
	 */
	app.post("/acp/refresh", {
		schema: { body: Type.Optional(Type.Object({ id: Type.Optional(Type.String({ maxLength: 40 })) })), response: { 200: result, ...errors(400, 401, 404) } },
		handler: async (req, reply) => {
			reply.header("cache-control", "no-store");
			const id = req.body?.id;
			if (id && !profiles.get(id)) throw notFound("agent profile");
			await Promise.race([profiles.refreshStatus(id), Bun.sleep(STATUS_WAIT_MS)]);
			for (const p of profiles.list()) {
				if ((id && p.id !== id) || !p.enabled) continue;
				const manual = AGENT_SPECS[p.agent].manual;
				const refused = profiles.cachedLogin(p) === false;
				if (refused && !manual) continue;
				// Terminal sign-in has no callback. A deliberate account refresh must also replace
				// existing CLI processes: both adapters can retain the previous credentials in memory.
				if (manual && (id || refused)) restartManual(p.id);
				profiles.refreshModels(p.id, changed);
				if (quotas) { refresher?.noteInterest(); void quotas.read(p.id, true).catch(() => {}); }
			}
			return view();
		},
	});
	app.post("/acp/profiles/:id/check", {
		schema: { params: Type.Object({ id: Type.String() }), response: { 200: result, ...errors(400, 401, 404) } },
		handler: async (req, reply) => {
			reply.header("cache-control", "no-store");
			const p = profiles.get(req.params.id);
			if (!p) throw notFound("agent profile");
			if (AGENT_SPECS[p.agent].manual && p.enabled) restartManual(p.id);
			// the login check answers quickly; a model read that starts the CLI reports on its own when it ends
			await Promise.race([profiles.recheck(p.id, changed), Bun.sleep(STATUS_WAIT_MS)]);
			changed();
			return view();
		},
	});
	app.post("/acp/tools/:agent/install", {
		schema: { params: Type.Object({ agent: Type.String() }), response: { 200: result, ...errors(400, 401) } },
		handler: async (req) => {
			const agent = req.params.agent as AcpAgentKind;
			if (!ACP_AGENT_KINDS.includes(agent)) throw badRequest(`unknown agent ${agent}`);
			if (AGENT_SPECS[agent].manual && profiles.view({ id: "_", label: "_", agent, enabled: true }).setup.installed) return view();
			void profiles.tools.install(agent).then(() => profiles.clearAgentFaults(agent), () => {}).finally(changed);
			return view();
		},
	});
	app.post("/acp/profiles/:id/login", {
		schema: { querystring: Type.Object({ plaintext: Type.Optional(Type.Literal("1")) }), params: Type.Object({ id: Type.String() }), response: { 200: AcpLoginStateSchema, ...errors(400, 401, 404, 409) } },
		handler: async (req, reply) => {
			reply.header("cache-control", "no-store");
			const p = profiles.get(req.params.id);
			if (!p) throw notFound("agent profile");
			if (req.query.plaintext) throw badRequest("update the app to approve storage during sign-in");
			const active = logins.active(p.id);
			if (active) return active;
			profiles.touchPending(p.id);
			const state = logins.start(p.id, p.agent, profiles.configDir(p), profiles.loginCommand(p), !p.configDir);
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
	for (const action of ["consent", "allow-fallback"]) app.post(`/acp/logins/:id/${action}`, {
		schema: { params: LoginParams, body: Type.Object({ allowPlaintext: Type.Literal(true) }), response: { 200: AcpLoginStateSchema, ...errors(400, 401, 404, 409) } },
		handler: async (req, reply) => {
			reply.header("cache-control", "no-store");
			const p = profiles.get(logins.get(req.params.id).profileId);
			if (!p || p.agent !== "copilot" || p.configDir) throw badRequest("file storage requires a managed Copilot profile");
			return action === "consent" ? logins.consent(req.params.id) : logins.allowFallback(req.params.id);
		},
	});
	app.delete("/acp/logins/:id", {
		schema: { params: LoginParams, response: { 200: AcpLoginStateSchema, ...errors(401, 404) } },
		handler: async (req) => logins.cancel(req.params.id),
	});
}
