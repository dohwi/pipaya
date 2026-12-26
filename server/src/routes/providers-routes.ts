import { ACP_AGENT_KINDS, acpProviderId, AGENT_SPECS, isAcpProvider } from "../acp/profiles.ts";
import type { Database } from "bun:sqlite";
import type { FastifyInstance } from "fastify";
import { PRIMARY_KEY_ID } from "../connection-keys.ts";
import { AccountEmails } from "../account-email.ts";
import type { Configuration } from "../configuration.ts";
import type { SqliteCredentialStore } from "../credential-store.ts";
import { HttpError, notFound } from "../errors.ts";
import type { EventBus } from "../events.ts";
import type { HttpAuthContext } from "../http-hooks.ts";
import { builtinProvider, type ModelRegistry } from "../models.ts";
import { deviceId, ProviderLogins } from "../provider-login.ts";
import * as S from "../schemas.ts";
import type { TypeBoxProvider } from "../typebox-provider.ts";
import { RESERVED_CREDENTIAL_IDS } from "../voice-input.ts";
import { ProviderUsageView, type ProviderLimits } from "../provider-limits.ts";
import Type from "typebox";

export interface ProviderRoutesDeps {
	db: Database;
	registry: ModelRegistry;
	credentials: SqliteCredentialStore;
	configuration: Configuration;
	bus: EventBus;
	extensionCallerOf: HttpAuthContext["extensionCallerOf"];
	/** Plan limits of the subscriptions signed in here (GET /providers/usage). */
	providerLimits?: ProviderLimits;
}

/** Provider catalog, interactive login flows, and API key credential routes. */
export function registerProviderRoutes(server: FastifyInstance, deps: ProviderRoutesDeps): ProviderLogins {
	const { db, registry, credentials, configuration, bus, extensionCallerOf, providerLimits } = deps;
	const app = server.withTypeProvider<TypeBoxProvider>();

	const accountEmails = new AccountEmails(db);
	const logins = new ProviderLogins(
		registry.models,
		async (id, credential) => {
			bus.publish(null, "provider_updated", { id, configured: true });
			if (credential.type === "oauth") await accountEmails.backfill(id, credential);
		},
		{ agentName: "Pipaya", deviceId: () => deviceId(db) },
	);

	app.get("/providers", {
		schema: { response: { 200: S.ProviderList, ...S.errors(401) } },
		handler: async (req) => {
			const showAccount = !extensionCallerOf.has(req.raw);
			const stored = new Map((await credentials.list()).map((c) => [c.providerId, c.type]));
			const custom = new Set(configuration.list().map((c) => c.id));
			const logos = new Map<string, string>([
				...ACP_AGENT_KINDS.map((a) => [acpProviderId(a), AGENT_SPECS[a].logo] as [string, string]),
				...configuration.list().flatMap((c) => (c.icon ? [[c.id, c.icon] as [string, string]] : [])),
			]);
			// CLI providers are listed for picker group names; their credentials live in their own settings tabs.
			const providers = await Promise.all(registry.models.getProviders().map(async (p) => {
				const acp = isAcpProvider(p.id);
				const configured = acp || Boolean(await registry.models.checkAuth(p.id).catch(() => undefined));
				if (showAccount && !acp && stored.get(p.id) === "oauth") await accountEmails.backfill(p.id);
				return {
					id: p.id,
					name: p.name ?? p.id,
					configured,
					storedCredential: acp ? null : (stored.get(p.id) ?? null),
					loginMethods: acp ? [] : [...(p.auth.apiKey?.login ? ["api_key" as const] : []), ...(p.auth.oauth ? ["oauth" as const] : [])],
					...(!acp && p.auth.oauth ? { oauthLabel: p.auth.oauth.loginLabel ?? p.auth.oauth.name } : {}),
					apiKey: !acp && Boolean(p.auth.apiKey),
					builtin: !acp && !custom.has(p.id) && builtinProvider(p.id) !== undefined,
					...(logos.has(p.id) ? { icon: logos.get(p.id)! } : {}),
				};
			}));
			// A different provider may have kept the list waiting after this account finished. Do not send stale identity.
			return { providers: showAccount ? providers.map((p) => {
				const email = p.storedCredential === "oauth" ? accountEmails.current(p.id) : undefined;
				return email ? { ...p, accountEmail: email } : p;
			}) : providers };
		},
	});

	/**
	 * How much of each pi SDK subscription's plan limit is left (Claude Pro/Max, ChatGPT Plus/Pro signed in with OAuth):
	 * the last chat's response headers, else the provider's usage endpoint (cached, see provider-limits.ts). `refresh=1`
	 * asks again now. Same shape as GET /acp/usage, `agent` being the provider id.
	 */
	if (providerLimits) app.get("/providers/usage", {
		schema: {
			querystring: Type.Object({ refresh: Type.Optional(Type.Union([Type.Literal("1"), Type.Literal("0")])) }),
			response: { 200: Type.Object({ quotas: Type.Array(ProviderUsageView) }), ...S.errors(401) },
		},
		handler: async (req, reply) => {
			reply.header("cache-control", "no-store");
			providerLimits.noteInterest();
			// like GET /providers: the owner's apps (paired phones too) see the account, an extension does not
			const extension = extensionCallerOf.has(req.raw);
			const showAccount = !extension;
			const providers = await providerLimits.signedIn();
			await Promise.all(providers.map(async (p) => {
				await (extension ? providerLimits.readStale(p.id) : providerLimits.read(p.id, req.query.refresh === "1"));
				if (showAccount) await accountEmails.backfill(p.id).catch(() => undefined);
			}));
			// Read one current snapshot after all awaits; a chat or login change may have replaced a sibling.
			const list = [];
			for (const p of providers) {
				const q = providerLimits.cached(p.id);
				if (!q) continue;
				const email = showAccount ? accountEmails.current(p.id) : undefined;
				// an error text can name the account: only the owner's apps see it
				const { error, ...rest } = q;
				list.push({ ...rest, ...(showAccount && error ? { error } : {}), profileId: p.id, agent: p.id, provider: p.name, label: email ?? p.name });
			}
			return { quotas: list };
		},
	});

	app.post("/providers/:id/login", {
		schema: { params: S.IdParams, body: S.LoginStartBody, response: { 200: S.LoginState, ...S.errors(400, 401, 404, 409) } },
		handler: async (req) => logins.start(req.params.id, req.body.type),
	});
	app.get("/logins/:id", {
		schema: { params: S.IdParams, response: { 200: S.LoginState, ...S.errors(401, 404) } },
		handler: async (req) => logins.get(req.params.id),
	});
	app.post("/logins/:id/answer", {
		schema: { params: S.IdParams, body: S.LoginAnswerBody, response: { 200: S.LoginState, ...S.errors(401, 404, 409) } },
		handler: async (req) => logins.answer(req.params.id, req.body.promptId, req.body.value),
	});
	app.post("/logins/:id/cancel", {
		schema: { params: S.IdParams, response: { 200: S.LoginState, ...S.errors(401, 404) } },
		handler: async (req) => logins.cancel(req.params.id),
	});

	app.put("/providers/:id/credential", {
		schema: { params: S.IdParams, body: S.CredentialBody, response: { 200: S.Ok, ...S.errors(400, 401, 404) } },
		handler: async (req) => {
			const { id } = req.params;
			if (RESERVED_CREDENTIAL_IDS.has(id) || isAcpProvider(id) || !registry.models.getProvider(id)) throw notFound("provider");
			const origin = configuration.providerOrigin(id);
			if (configuration.list().some((c) => c.id === id) && !origin) throw new HttpError(400, "invalid_request", "provider baseUrl has no valid origin");
			await logins.whileChanging(id, async () => {
				await credentials.modify(id, async () => ({
					type: "api_key",
					key: req.body.key,
					...(origin ? { origin } : {}),
				} as import("@earendil-works/pi-ai").Credential));
				configuration.keys.cooldowns.clear(id, PRIMARY_KEY_ID);
				configuration.keys.capacity.wake(id);
				accountEmails.clear(id);
				bus.publish(null, "provider_updated", { id, configured: true });
			});
			return { ok: true };
		},
	});
	app.delete("/providers/:id/credential", {
		schema: { params: S.IdParams, response: { 200: S.Ok, ...S.errors(400, 401, 404) } },
		handler: async (req) => {
			const { id } = req.params;
			if (RESERVED_CREDENTIAL_IDS.has(id)) throw notFound("provider");
			await logins.whileChanging(id, async () => {
				await credentials.deleteWithCleanup(id, () => accountEmails.clear(id));
				configuration.keys.cooldowns.clear(id, PRIMARY_KEY_ID);
				configuration.keys.capacity.wake(id);
				bus.publish(null, "provider_updated", { id, configured: Boolean(await registry.models.checkAuth(id).catch(() => undefined)) });
			});
			return { ok: true };
		},
	});
	return logins;
}
