import type { FastifyInstance } from "fastify";
import Type from "typebox";
import type { Configuration } from "../configuration.ts";
import type { DeviceTokens } from "../device-tokens.ts";
import { HttpError } from "../errors.ts";
import type { EventBus } from "../events.ts";
import type { ExtensionHost } from "../extensions/host.ts";
import type { HttpAuthContext } from "../http-hooks.ts";
import { describeModels, type ModelRegistry } from "../models.ts";
import * as S from "../schemas.ts";
import type { CorsPolicy } from "../security.ts";
import type { SelfUpdater } from "../self-update.ts";
import type { SessionManager } from "../sessions.ts";
import { streamEvents, StreamProbes } from "../sse.ts";
import type { StreamTickets } from "../stream-tickets.ts";
import type { UnreadTracker } from "../unread.ts";
import type { TypeBoxProvider } from "../typebox-provider.ts";
import { MIN_CLIENT_PROTOCOL, PROTOCOL_VERSION, SERVER_VERSION } from "../version.ts";

export interface MetaRoutesDeps {
	startedAt: number;
	auth: HttpAuthContext;
	deviceTokens: DeviceTokens;
	streamTickets: StreamTickets;
	updater: SelfUpdater;
	hasTerminals: () => boolean;
	sessions: SessionManager;
	bus: EventBus;
	unread: UnreadTracker;
	extensions: ExtensionHost;
	configuration: Configuration;
	registry: ModelRegistry;
	corsPolicy: CorsPolicy;
	/** Agent CLI model names with each account's own name (its email), `provider/id` keyed: only for the owner's token. */
	acpOwnerNames?: () => ReadonlyMap<string, string>;
}

const parseTypes = (raw?: string) => (raw ? new Set(raw.split(",").map((s) => s.trim()).filter(Boolean)) : undefined);

/** Meta, stream ticket, self-update, catalog, and event stream routes. */
export function registerMetaRoutes(server: FastifyInstance, deps: MetaRoutesDeps): void {
	const { startedAt, auth, streamTickets, updater, sessions, bus, extensions, configuration, registry, corsPolicy } = deps;
	const app = server.withTypeProvider<TypeBoxProvider>();

	app.get("/health", {
		schema: { response: { 200: S.Health } },
		handler: async (req) =>
			auth.publicAuthed.has(req.raw)
				? { ok: true, version: SERVER_VERSION, protocol: PROTOCOL_VERSION, minClientProtocol: MIN_CLIENT_PROTOCOL, uptimeMs: Date.now() - startedAt, runningSessions: sessions.runningCount, subscribers: bus.subscriberCount }
				: { ok: true, version: SERVER_VERSION, protocol: PROTOCOL_VERSION, minClientProtocol: MIN_CLIENT_PROTOCOL },
	});

	// A browser cannot send the Authorization header on EventSource/WebSocket: it asks for a one-time ticket here and
	// puts that in the URL instead of the token.
	app.post("/stream-tickets", {
		schema: { response: { 200: Type.Object({ ticket: Type.String(), expiresAt: Type.Integer() }), ...S.errors(401, 403) } },
		handler: async (req) => {
			// Stream tickets identify a browser or paired device, never an automated caller.
			if (req.headers["x-pipaya-automated"] || auth.extensionCallerOf.has(req.raw)) throw new HttpError(403, "forbidden", "interactive client required");
			return streamTickets.issue({ device: auth.deviceOf.get(req.raw) ?? null });
		},
	});

	app.get("/server/update", {
		schema: { response: { 200: S.UpdateStatus, ...S.errors(401, 403) } },
		handler: async () => ({
			...await updater.status(),
			// Never cache live restart safety with the release metadata.
			restartBlocker: sessions.restartBlocker() ?? (deps.hasTerminals() ? "terminal" as const : null),
		}),
	});
	app.post("/server/update", {
		schema: { body: S.UpdateBody, response: { 200: S.UpdateResult, ...S.errors(400, 401, 403, 409, 502) } },
		handler: async (req) => {
			const done = await updater.apply({ force: req.body?.force === true, queue: req.body?.queue === true });
			return { ok: true, from: done.from, to: done.to, fromVersion: done.fromVersion, toVersion: done.toVersion, restarting: !done.pending, pending: done.pending, runningSessions: done.runningSessions };
		},
	});
	app.delete("/server/update", {
		schema: { response: { 200: S.UpdateCancelResult, ...S.errors(401, 403) } },
		handler: async () => ({ ok: true, cancelled: updater.cancelPending() }),
	});

	app.get("/tools", {
		schema: { response: { 200: S.ToolList, ...S.errors(401) } },
		handler: async () => ({
			tools: Object.values(sessions.toolDefs()).map((t) => ({ name: t.name, description: t.description })),
			defaults: extensions.defaultTools(),
		}),
	});
	app.get("/models", {
		schema: { querystring: S.ModelsQuery, response: { 200: S.ModelList, ...S.errors(400, 401) } },
		handler: async (req, reply) => {
			const all = await describeModels(registry, req.query.provider, (p, id) => configuration.isUnavailable(p, id), configuration.icons());
			// the owner's apps name an account by its email, like its settings; extensions and paired devices keep the public names
			const owner = !auth.extensionCallerOf.has(req.raw) && !auth.deviceOf.has(req.raw) ? deps.acpOwnerNames?.() : undefined;
			// the body differs per caller (the owner's carries account names): never reuse it from a cache
			reply.header("cache-control", "no-store");
			const named = owner?.size ? all.map((m) => { const n = owner.get(`${m.provider}/${m.id}`); return n ? { ...m, name: n } : m; }) : all;
			return { models: req.query.configured ? named.filter((m) => m.configured) : named };
		},
	});

	const streams = new StreamProbes();
	app.get("/events", {
		schema: { querystring: S.StreamQuery, response: S.errors(400, 401) },
		handler: async (req, reply) => streamEvents(req, reply, bus, {
			types: parseTypes(req.query.types), corsPolicy,
			probe: req.query.probe === "1" ? { streams, device: auth.deviceOf.get(req.raw) ?? null } : undefined,
		}),
	});
	app.post("/events/probe", {
		schema: {
			body: Type.Object({ stream: Type.String({ maxLength: 36 }), nonce: Type.String({ pattern: "^[a-zA-Z0-9_-]{1,64}$" }) }, { additionalProperties: false }),
			response: { 200: Type.Object({ sent: Type.Boolean() }), ...S.errors(400, 401, 403) },
		},
		handler: async (req) => ({ sent: streams.ping(auth.deviceOf.get(req.raw) ?? null, req.body.stream, req.body.nonce) }),
	});
	app.get("/sessions/:id/events", {
		schema: { params: S.IdParams, querystring: S.StreamQuery, response: S.errors(400, 401, 404) },
		handler: async (req, reply) => {
			sessions.get(req.params.id);
			streamEvents(req, reply, bus, { sessionId: req.params.id, types: parseTypes(req.query.types), corsPolicy });
		},
	});
	app.get("/events/history", {
		schema: { querystring: S.HistoryQuery, response: { 200: S.HistoryResult, ...S.errors(400, 401) } },
		handler: async (req) => {
			// Capture the cursor first. A client can now subscribe after it without a second round-trip
			// to /activity, or reading and decoding an arbitrary (possibly large) first history row.
			const latestId = bus.latestId();
			if (req.query.view === "activity") {
				return { latestId, ...(req.query.recovery === "1" ? { prunedThrough: bus.prunedThrough() } : {}), events: [], activity: { sessions: sessions.activity(), unread: deps.unread.list() } };
			}
			return { latestId, events: bus.history({ sessionId: req.query.sessionId, after: req.query.after ?? 0, limit: req.query.limit ?? 200 }) };
		},
	});
	app.get("/events/types", {
		schema: { response: { 200: S.EventTypeList, ...S.errors(401) } },
		handler: async () => ({
			events: S.EVENTS.map((e) => ({ type: e.type, persisted: e.persisted, description: e.description, data: e.data })),
		}),
	});
}
