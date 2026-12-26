import { Transform } from "node:stream";
import type { FastifyInstance } from "fastify";
import Type from "typebox";
import { badRequest, HttpError, notFound } from "../errors.ts";
import { NewCatalogId, errors, IdParams } from "../schemas.ts";
import type { TypeBoxProvider } from "../typebox-provider.ts";
import { withRemovalStatus, ROUTE_PREFIX, type ExtensionHost } from "./host.ts";
import { installFromGit, removeInstalled } from "./install.ts";
import { parseExtensionRouteRequest } from "./route-path.ts";
import type { ExtensionCaller, RouteCallerRole } from "./types.ts";

const Kind = Type.Union([Type.Literal("tool"), Type.Literal("command")]);
const Info = Type.Object({
	removal: Type.Optional(Type.Union([Type.Literal("managed"), Type.Literal("external"), Type.Literal("missing")])),
	enabled: Type.Optional(Type.Boolean()),
	conflicts: Type.Optional(Type.Array(Type.Object({
		kind: Kind, name: Type.String(), builtin: Type.Boolean(), candidates: Type.Array(Type.String()), selected: Type.Union([Type.String(), Type.Null()]),
	}))),
	name: Type.String(),
	path: Type.String(),
	tools: Type.Array(Type.String()),
	commands: Type.Array(Type.Object({ name: Type.String(), description: Type.Optional(Type.String()), args: Type.Optional(Type.String()) })),
	commandFamilies: Type.Array(Type.Object({ prefix: Type.String(), label: Type.Optional(Type.String()) })),
	methods: Type.Array(Type.String()),
	routes: Type.Array(Type.Object({ methods: Type.Array(Type.String()), path: Type.String({ description: "Under `/x/<name>`" }), public: Type.Boolean({ description: "Reachable without a token" }) })),
	providers: Type.Array(Type.String()),
	flags: Type.Array(Type.Object({ name: Type.String(), description: Type.Optional(Type.String()), type: Type.String(), value: Type.Optional(Type.Union([Type.Boolean(), Type.String()])) })),
	events: Type.Array(Type.String()),
	companion: Type.Optional(Type.String()),
	title: Type.Optional(Type.String()),
	version: Type.Optional(Type.String()),
	description: Type.Optional(Type.String()),
	descriptions: Type.Optional(Type.Record(Type.String(), Type.String())),
	translations: Type.Optional(Type.Record(Type.String(), Type.Record(Type.String(), Type.String()), { description: "`pipaya.translations`: language tag -> { source text -> translation } for the title and the settings form" })),
	settings: Type.Optional(Type.Array(Type.Unknown(), { description: "Fields of the settings form (`pipaya.settings` in package.json), same shape as a client manifest's `settings`" })),
	settingsId: Type.String({ description: "Id of the shared settings object behind the form (`GET/PUT /extensions/:id/settings`)" }),
	panel: Type.Optional(Type.Unknown({ description: "The declarative page the extension shows above its settings form (`pi.ui.setPanel`); live changes arrive as the `extension_panel_updated` event. Text fields may be a string or { ko, en }" })),
	ui: Type.Optional(Type.Object({
		components: Type.Array(Type.String()),
		mounts: Type.Array(Type.Object({ slot: Type.String(), component: Type.String(), order: Type.Optional(Type.Integer()) })),
		replaces: Type.Record(Type.String(), Type.String()),
	}, { description: "Svelte components the extension carries for its own settings page (`pipaya.components`); sources: `GET /server-extensions/:extension/ui`. Run by the client only after the user agreed on that device" })),
	clientPackage: Type.Optional(Type.Boolean({ description: "The folder carries its client half (`pipaya.client`); `GET /server-extensions/:extension/client` serves it" })),
	error: Type.Optional(Type.String()),
});

/** Bodies of extension routes may be bigger than the API's own requests (an upload, a webhook with attachments). */
export const EXTENSION_ROUTE_BODY_LIMIT = 16 * 1024 * 1024;
/** Default cap for unauthenticated `public: true` extension routes so strangers cannot buffer 16 MiB payloads per request. */
export const PUBLIC_EXTENSION_ROUTE_BODY_LIMIT = 1024 * 1024;

/**
 * `/x/<extension>/<path>`: the HTTP endpoints extensions registered with `pi.registerRoute`. The request reaches the
 * handler as a web `Request` with the raw body (any content type); whatever it returns is sent back, a `Response` as
 * is and anything else as JSON. Authentication happened in the app's `onRequest` hook (public routes skip it there).
 */
export async function registerExtensionHttpRoutes(server: FastifyInstance, host: ExtensionHost, who: (raw: object) => { device: string | null; authenticated: boolean }): Promise<void> {
	await server.register(async (scope) => {
		scope.addHook("preParsing", async (req, _reply, payload) => {
			const caller = who(req.raw);
			if (caller.authenticated) return payload;
			const parsed = parseExtensionRouteRequest(req.url, req.host);
			const method = req.method === "HEAD" ? "GET" : req.method;
			const found = parsed ? host.findRoute(method, parsed.pathname) : undefined;
			const cap = found?.route.public ? (found.route.maxBodyBytes ?? PUBLIC_EXTENSION_ROUTE_BODY_LIMIT) : PUBLIC_EXTENSION_ROUTE_BODY_LIMIT;
			const declared = Number(req.headers["content-length"]);
			if (Number.isFinite(declared) && declared > cap) {
				throw new HttpError(413, "payload_too_large", `request body exceeds ${cap} bytes`);
			}
			let seen = 0;
			const meter = new Transform({
				transform(chunk: Buffer, _enc, cb) {
					seen += chunk.byteLength;
					if (seen > cap) cb(new HttpError(413, "payload_too_large", `request body exceeds ${cap} bytes`));
					else cb(null, chunk);
				},
			});
			return payload.pipe(meter);
		});
		// Hand the handler the bytes as they came, whatever the content type: it parses (or verifies a signature over) them itself.
		scope.removeAllContentTypeParsers();
		scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: EXTENSION_ROUTE_BODY_LIMIT }, (_req, body, done) => done(null, body));
		scope.route({
			method: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
			url: `${ROUTE_PREFIX}*`,
			bodyLimit: EXTENSION_ROUTE_BODY_LIMIT,
			handler: async (req, reply) => {
				const parsed = parseExtensionRouteRequest(req.url, req.host);
				if (!parsed) throw badRequest("invalid extension route path");
				const { url, pathname } = parsed;
				const method = req.method === "HEAD" ? "GET" : req.method;
				const found = host.findRoute(method, pathname);
				if (!found) throw notFound("extension route");
				const caller = who(req.raw);
				// Re-verify after body parsing in case extensions reloaded between `onRequest` and dispatch.
				if (!found.route.public && !caller.authenticated) {
					throw new HttpError(401, "unauthorized", "missing or invalid token");
				}
				if (!caller.authenticated) {
					const cap = found.route.maxBodyBytes ?? PUBLIC_EXTENSION_ROUTE_BODY_LIMIT;
					if (Buffer.isBuffer(req.body) && req.body.byteLength > cap) {
						throw new HttpError(413, "payload_too_large", `request body exceeds ${cap} bytes`);
					}
				}
				const headers = new Headers();
				for (const [k, v] of Object.entries(req.headers)) {
					const lower = k.toLowerCase();
					if (lower === "x-pipaya-internal") continue;
					if (lower === "authorization" && typeof v === "string" && v.startsWith("Bearer delegated_")) continue;
					if (Array.isArray(v)) for (const x of v) headers.append(k, x);
					else if (v !== undefined) headers.set(k, String(v));
				}
				const body = req.method === "GET" || req.method === "HEAD" || !Buffer.isBuffer(req.body) ? undefined : new Uint8Array(req.body);
				const request = new Request(url.href, { method: req.method, headers, body });
				const role: RouteCallerRole = !caller.authenticated ? "anonymous" : caller.device !== null ? "device" : "admin";
				const result = await host.runRoute(found.extension, found.route, request, {
					params: found.params,
					query: url.searchParams,
					device: caller.authenticated ? caller.device : null,
					authenticated: caller.authenticated,
					caller: role,
				});
				if (!reply.hasHeader("x-content-type-options")) void reply.header("x-content-type-options", "nosniff");
				if (result instanceof Response) {
					if (!result.headers.has("x-content-type-options")) {
						const clonedHeaders = new Headers(result.headers);
						clonedHeaders.set("x-content-type-options", "nosniff");
						return reply.send(new Response(result.body, { status: result.status, statusText: result.statusText, headers: clonedHeaders }));
					}
					return reply.send(result);
				}
				return reply.send(Response.json(result ?? null, { headers: { "x-content-type-options": "nosniff" } }));
			},
		});
	});
}

/** Install, remove, and reload routes require the admin token (`isAdminOnlyRoute`); read, method, and page routes also serve paired devices with caller identity attached. */
export function registerServerExtensionRoutes(
	server: FastifyInstance,
	host: ExtensionHost,
	sessionExists: (id: string) => boolean,
	installDir: string,
	resolveCwd: (cwd?: string) => string,
	callerOf: (raw: object) => ExtensionCaller = () => ({ role: "admin", device: null }),
	internalCall: (raw: object) => boolean = () => false,
): void {
	const app = server.withTypeProvider<TypeBoxProvider>();
	const canManage = (raw: object) => {
		const caller = callerOf(raw);
		return caller.role === "admin" && !caller.extension && !internalCall(raw);
	};
	app.post("/server-extensions/install", {
		schema: {
			body: Type.Object({ id: NewCatalogId("extension"), repo: Type.String(), host: Type.Optional(Type.String({ description: "Git host; default github.com. Others must be listed in PIPAYA_EXTENSION_HOSTS" })), dir: Type.Optional(Type.String()), ref: Type.String(), commit: Type.String() }),
			response: { 200: Type.Object({ extensions: Type.Array(Info) }), ...errors(400, 401, 403) },
		},
		handler: async (req) => {
			const { id, ...src } = req.body;
			try {
				await installFromGit(id, src, installDir);
			} catch (e) {
				throw badRequest(e instanceof Error ? e.message : String(e));
			}
			return { extensions: await host.reload() };
		},
	});
	app.delete("/server-extensions/:extension", {
		schema: {
			params: Type.Object({ extension: Type.String() }),
			querystring: Type.Object({ keepSettings: Type.Optional(Type.Boolean({ description: "Keep the shared settings of the extension (default: delete them too)" })) }),
			response: { 200: Type.Object({ extensions: Type.Array(Info) }), ...errors(400, 401, 403, 404) },
		},
		handler: async (req) => {
			// Only what lives in the server's own extensions folder can go; `~/.agents/extensions` and extra paths are the owner's files.
			const folder = req.params.extension.split("/")[0]!;
			const entries = host.list().filter(e => e.name.split("/")[0] === folder);
			if (!entries.length || (req.params.extension !== folder && !entries.some(e => e.name === req.params.extension))) throw notFound("extension");
			if (host.changing || withRemovalStatus(entries, installDir).some(e => e.removal !== "managed")) {
				throw new HttpError(400, "extension_not_removable", "only installed extensions can be removed; reload after manual file changes");
			}
			let found: boolean;
			try { found = removeInstalled(folder, installDir, req.query.keepSettings === true); } catch (e) { throw badRequest(e instanceof Error ? e.message : String(e)); }
			if (!found) throw badRequest("this extension is not in the server's extensions folder; delete its files by hand");
			return { extensions: await host.reload() };
		},
	});
	app.put("/server-extensions/:extension/execution", {
		schema: {
			params: Type.Object({ extension: Type.String() }),
			body: Type.Union([
				Type.Object({ enabled: Type.Boolean() }, { additionalProperties: false }),
				Type.Object({ kind: Kind, name: Type.String(), provider: Type.Union([Type.String(), Type.Null()]) }, { additionalProperties: false }),
			]),
			response: { 200: Type.Object({ extensions: Type.Array(Info) }), ...errors(400, 401, 403, 404) },
		},
		handler: async req => {
			if (!canManage(req.raw)) throw new HttpError(403, "forbidden", "only the server owner can change execution policy");
			return { extensions: await host.configure(req.params.extension, req.body) };
		},
	});
	app.get("/server-extensions", {
		schema: { response: { 200: Type.Object({ canManage: Type.Boolean(), extensions: Type.Array(Info), commands: Type.Array(Type.Object({ name: Type.String(), description: Type.Optional(Type.String()), args: Type.Optional(Type.String()), extension: Type.String() })) }), ...errors(401) } },
		handler: async req => ({ canManage: canManage(req.raw), extensions: withRemovalStatus(host.list(), installDir), commands: host.commands() }),
	});
	const Entry = Type.Object({ name: Type.String(), description: Type.Optional(Type.String()), args: Type.Optional(Type.String()) });
	app.get("/server-extensions/commands", {
		schema: {
			querystring: Type.Object({ cwd: Type.Optional(Type.String({ description: "Working directory the entries are for; default: the server's" })) }),
			response: { 200: Type.Object({ cwd: Type.String(), families: Type.Array(Type.Object({ prefix: Type.String(), label: Type.Optional(Type.String()), extension: Type.String(), entries: Type.Array(Entry) })) }), ...errors(401) },
		},
		handler: async (req) => {
			const cwd = resolveCwd(req.query.cwd);
			return { cwd, families: await host.commandEntries(cwd) };
		},
	});
	app.get("/server-extensions/:extension/ui", {
		schema: {
			params: Type.Object({ extension: Type.String() }),
			response: { 200: Type.Object({
				components: Type.Record(Type.String(), Type.String(), { description: "name -> Svelte source" }),
				mounts: Type.Array(Type.Object({ slot: Type.String(), component: Type.String(), order: Type.Optional(Type.Integer()) })),
				replaces: Type.Record(Type.String(), Type.String()),
			}), ...errors(400, 401, 404) },
		},
		handler: async (req) => {
			let ui: ReturnType<ExtensionHost["ownUi"]>;
			try { ui = host.ownUi(req.params.extension); } catch (e) { throw badRequest(e instanceof Error ? e.message : String(e)); }
			if (!ui) throw notFound("extension ui");
			return ui;
		},
	});
	app.get("/server-extensions/:extension/client", {
		schema: {
			params: Type.Object({ extension: Type.String() }),
			response: { 200: Type.Object({ package: Type.Unknown({ description: "The client extension package, as built; the client validates it" }) }), ...errors(400, 401, 404) },
		},
		handler: async (req) => {
			let pkg: unknown;
			try { pkg = host.clientPackage(req.params.extension); } catch (e) { throw badRequest(e instanceof Error ? e.message : String(e)); }
			if (pkg === undefined) throw notFound("client package");
			return { package: pkg };
		},
	});
	app.post("/server-extensions/reload", {
		schema: { response: { 200: Type.Object({ extensions: Type.Array(Info) }), ...errors(401, 403) } },
		handler: async () => ({ extensions: await host.reload() }),
	});
	app.get("/server-extensions/errors", {
		schema: {
			querystring: Type.Object({ extension: Type.Optional(Type.String({ description: "Only this extension's errors (its name, or a folder name for every entry of that folder)" })) }),
			response: { 200: Type.Object({ errors: Type.Array(Type.Object({ at: Type.Integer(), extension: Type.String(), where: Type.String(), message: Type.String() })) }), ...errors(401) },
		},
		handler: async (req) => {
			const name = req.query.extension;
			return { errors: name ? host.errors.filter((e) => e.extension === name || e.extension.startsWith(`${name}/`)) : host.errors };
		},
	});
	app.post("/server-extensions/:extension/panel/event", {
		schema: {
			params: Type.Object({ extension: Type.String() }),
			body: Type.Object({ event: Type.Unknown({ description: "What the user did on the page: { type: 'action', id } for a button, { type: 'change', id, value } for a field, { type: 'submit', id, values } for a form. It must name a node of the current page" }) }),
			response: { 200: Type.Object({ ok: Type.Boolean() }), ...errors(400, 401, 404) },
		},
		handler: async (req) => {
			try {
				const r = await host.panelEvent(req.params.extension, req.body.event, callerOf(req.raw));
				if (!r.found) throw notFound("extension page");
				return { ok: true };
			} catch (e) {
				if (e instanceof Error && "status" in e) throw e;
				throw badRequest(e instanceof Error ? e.message : String(e));
			}
		},
	});
	app.post("/server-extensions/:extension/methods/:method", {
		schema: {
			params: Type.Object({ extension: Type.String(), method: Type.String() }),
			querystring: Type.Object({ sessionId: Type.Optional(Type.String()) }),
			body: Type.Optional(Type.Unknown()),
			response: { 200: Type.Object({ result: Type.Unknown() }), ...errors(400, 401, 403, 404) },
		},
		handler: async (req) => {
			const { sessionId } = req.query;
			if (sessionId && !sessionExists(sessionId)) throw notFound("session");
			try {
				const r = await host.callMethod(req.params.extension, req.params.method, req.body ?? null, sessionId ?? null, callerOf(req.raw));
				if (!r.found) throw notFound("extension method");
				return { result: r.result ?? null };
			} catch (e) {
				if (e instanceof Error && "status" in e) throw e;
				throw badRequest(e instanceof Error ? e.message : String(e));
			}
		},
	});
	app.get("/sessions/:id/extension-entries", {
		schema: {
			params: IdParams,
			querystring: Type.Object({
				extension: Type.Optional(Type.String()),
				type: Type.Optional(Type.String()),
				after: Type.Optional(Type.Integer({ minimum: 0, description: "Only entries with a larger id (paging)" })),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000, description: "At most this many (default and max 1000)" })),
			}),
			response: { 200: Type.Object({ entries: Type.Array(Type.Object({ id: Type.Integer(), extension: Type.String(), type: Type.String(), data: Type.Unknown(), createdAt: Type.Integer() })) }), ...errors(401, 404) },
		},
		handler: async (req) => {
			if (!sessionExists(req.params.id)) throw notFound("session");
			const { extension, type, after, limit } = req.query;
			return { entries: host.allEntries(req.params.id, extension, type, { after, limit }) };
		},
	});
}
