import { searchTranscript } from "../transcript-search.ts";
import { transcriptImage, transcriptMedia, transcriptResults } from "../transcript-media.ts";
import { createHash } from "node:crypto";
import { etagMatches, previewCache, PREVIEW_MIN_BYTES } from "../preview-cache.ts";
import { homedir } from "node:os";
import { isAbsolute, relative } from "node:path";
import type { FastifyInstance } from "fastify";
import Type from "typebox";
import type { CompactionSettings } from "../compaction.ts";
import type { Configuration } from "../configuration.ts";
import type { SqliteCredentialStore } from "../credential-store.ts";
import { badRequest, conflict, HttpError, notFound } from "../errors.ts";
import type { QuestionManager } from "../questions.ts";
import * as S from "../schemas.ts";
import type { CorsPolicy } from "../security.ts";
import { clientPromptKey, ownerPromptKey, type SessionManager } from "../sessions.ts";
import type { SessionMedia } from "../session-media.ts";
import { SessionRequests } from "../session-requests.ts";
import type { SessionStore } from "../store.ts";
import { stripOversizedToolResultImages, stripToolMessageImages } from "../tool-images.ts";
import type { TypeBoxProvider } from "../typebox-provider.ts";
import type { UnreadTracker } from "../unread.ts";

export interface SessionRoutesDeps {
	sessions: SessionManager;
	sessionMedia: SessionMedia;
	store: SessionStore;
	unread: UnreadTracker;
	questions: QuestionManager;
	credentials: SqliteCredentialStore;
	configuration: Configuration;
	compactionSettings: CompactionSettings;
	busy: (id: string) => boolean;
	corsPolicy: CorsPolicy;
	imageBodyLimit: number;
	deviceOf: WeakMap<object, string>;
	extensionCallerOf?: WeakMap<object, string>;
	owner: (raw: object) => boolean;
}

/** Workspace, session lifecycle, messaging, compaction, context, and ask_user question routes. */
export function registerSessionRoutes(server: FastifyInstance, deps: SessionRoutesDeps): void {
	const { sessions, store, unread, questions, credentials, configuration, compactionSettings, busy, corsPolicy, imageBodyLimit, extensionCallerOf } = deps;
	const app = server.withTypeProvider<TypeBoxProvider>();
	const requests = new SessionRequests(id => sessions.get(id));
	const scope = (raw: object, source?: string) => [deps.deviceOf.get(raw), extensionCallerOf?.get(raw), source];

	app.get("/workspace", {
		schema: { response: { 200: S.WorkspaceInfo, ...S.errors(401) } },
		handler: async () => {
			const root = configuration.defaultWorkdir();
			const label = (cwd: string) => {
				const r = relative(root, cwd);
				return r === "" ? "." : r === ".." || r.startsWith("../") || r.startsWith("..\\") || isAbsolute(r) ? cwd : r.replaceAll("\\", "/");
			};
			return { root, home: homedir(), workdirs: store.workdirs().map((w) => ({ ...w, path: label(w.cwd) })) };
		},
	});
	app.get("/activity", {
		schema: { response: { 200: S.ActivityInfo, ...S.errors(401) } },
		handler: async () => ({ sessions: sessions.activity(), unread: unread.list() }),
	});
	app.get("/delegates", {
		schema: { querystring: Type.Object({ since: Type.Optional(Type.String({ maxLength: 64 })) }), response: { 200: S.DelegateRuns, ...S.errors(401) } },
		handler: async req => sessions.delegateRuns(req.query.since),
	});
	app.post("/sessions/:id/read", {
		schema: { params: S.IdParams, response: { 200: Type.Object({ ok: Type.Boolean() }), ...S.errors(401) } },
		handler: async (req) => {
			unread.read([req.params.id]);
			return { ok: true };
		},
	});
	app.post("/acp/prepare", {
		schema: {
			body: Type.Object({ provider: Type.String({ maxLength: 64 }), model: Type.String({ maxLength: 1024 }), cwd: Type.Optional(Type.String({ maxLength: 4096 })) }),
			response: { 200: Type.Object({ warm: Type.Boolean() }), ...S.errors(400, 401, 403) },
		},
		handler: async ({ body }) => ({ warm: sessions.prepareAcp(body.provider, body.model, body.cwd) }),
	});
	// Separate from /sessions/:id/acp/warm: old servers must not open a chat on hover.
	app.post("/acp/prepare-resume", {
		schema: { body: Type.Object({ id: Type.String({ minLength: 1, maxLength: 128 }) }, { additionalProperties: false }),
			response: { 200: Type.Object({ warm: Type.Boolean() }), ...S.errors(400, 401, 403) } },
		handler: async ({ body }) => ({ warm: sessions.prepareAcpResume(body.id) }),
	});
	const detail = (record: ReturnType<SessionManager["get"]>, chat: boolean) => {
		const pending = questions.list(record.id);
		const changes = store.workdirChanges(record.id);
		const settingsChanges = store.settingsChanges(record.id);
		return {
			status: sessions.statusFor(record, pending.length),
			...(changes.length ? { workdirChanges: changes } : {}),
			...(settingsChanges.length ? { settingsChanges } : {}),
			...(chat ? { chat: { questions: pending, ...store.chatExtras(record.id) } } : {}),
			...sessions.detailMetrics(record),
			compaction: { supported: true, autoEnabled: compactionSettings.forModel(record).auto },
		};
	};
	const chatView = Type.Object({ view: Type.Optional(Type.Literal("chat")) });
	app.post("/sessions", {
		schema: { body: S.CreateSessionBody, querystring: chatView, response: { 201: S.CreatedSession, ...S.errors(400, 401, 403, 404, 409, 502) } },
		handler: async (req, reply) => {
			const extensionCaller = Boolean(extensionCallerOf?.has(req.raw));
			let createdHere = false;
			const session = await requests.run(scope(req.raw), req.body, () => {
				createdHere = true;
				return sessions.create(req.body, null, { extensionCaller, warm: !extensionCaller });
			});
			// Only the creating request can certify an empty transcript. A manual retry, start
			// hook or other device may already have put input into the chat. Never retry a write
			// just because the optional view could not be assembled.
			if (createdHere && req.query.view === "chat" && !extensionCaller) {
				try {
					const current = sessions.get(session.id);
					if (!current.closed && !current.scheduled && store.nextSeq(current.id) === 0) {
						const bootstrap = detail(current, true);
						const s = bootstrap.status;
						if (!s.running && !s.compacting && !s.pendingQuestions && !s.queued && !s.pendingToolCalls.length && !s.streamingMessage) {
							return reply.status(201).send({ ...current, bootstrap });
						}
					}
				} catch { /* the client will read the transcript normally */ }
			}
			return reply.status(201).send(session);
		},
	});
	app.get("/sessions", {
		schema: { querystring: S.ListSessionsQuery, response: { 200: S.SessionList, ...S.errors(400, 401) } },
		handler: async (req) => {
			const limit = req.query.limit ?? 50;
			const list = store.list({ limit: limit + 1, before: req.query.before, beforeId: req.query.beforeId, closed: req.query.closed });
			const cursor = list.length > limit ? list[limit - 1] : null;
			return { sessions: list.slice(0, limit).map((record) => sessions.view(record)), nextBefore: cursor?.updatedAt ?? null, nextBeforeId: cursor?.id ?? null };
		},
	});
	app.post("/sessions/delete", {
		schema: { body: S.DeleteSessionsBody, response: { 200: S.DeleteSessionsResult, ...S.errors(400, 401) } },
		handler: async (req) => {
			const deleted: string[] = [];
			const skipped: string[] = [];
			for (const id of new Set(req.body.ids)) {
				if (!store.get(id) || busy(id)) skipped.push(id);
				else {
					sessions.delete(id);
					deleted.push(id);
				}
			}
			return { deleted, skipped };
		},
	});
	app.get("/sessions/:id", {
		schema: {
			params: S.IdParams,
			querystring: chatView,
			response: { 200: S.SessionDetail, ...S.errors(400, 401, 404) },
		},
		handler: async (req) => {
			const record = sessions.get(req.params.id);
			return { ...record, ...detail(record, req.query.view === "chat"),
				...(req.query.view ? {} : { forkSource: { revision: store.historyRevision(record.id), tail: store.nextSeq(record.id) - 1 } }),
			};
		},
	});
	app.post("/sessions/:id/compact", {
		schema: { params: S.IdParams, body: S.CompactBody, response: { 200: S.CompactResult, ...S.errors(400, 401, 404, 409, 501, 502) } },
		handler: async (req) => {
			const r = await sessions.compact(req.params.id, req.body?.customInstructions);
			return { tokensBefore: r.tokensBefore, context: r.context, model: r.model };
		},
	});
	// The status line only needs the instruction paths. Older servers ignore the view and
	// return the full context, which has the same instructions[].path fields.
	const view = Type.Optional(Type.Literal("paths"));
	const contextResponse = Type.Union([S.SessionContext, Type.Object({ instructions: Type.Array(Type.Object({ path: Type.String() })) })]);
	app.get("/sessions/:id/context", {
		schema: {
			params: S.IdParams,
			querystring: Type.Object({
				breakdown: Type.Optional(Type.Union([Type.Literal("0"), Type.Literal("1")])), view,
			}),
			response: { 200: contextResponse, ...S.errors(401, 404) },
		},
		handler: async (req) => {
			if (req.query.view === "paths") return sessions.instructionPaths({ id: req.params.id });
			// The Claude Code identity line is only added for a subscription (OAuth) sign-in, not an API key.
			const provider = sessions.get(req.params.id).provider;
			const credential = await credentials.read(provider).catch(() => undefined);
			await sessions.refreshChatModels();
			return sessions.context(req.params.id, {
				anthropicOAuth: credential?.type === "oauth",
				includeBreakdown: req.query.breakdown !== "0",
			});
		},
	});
	app.get("/context", {
		schema: { querystring: Type.Object({ cwd: Type.Optional(Type.String({ maxLength: 4096 })), provider: Type.Optional(Type.String({ maxLength: 256 })), model: Type.Optional(Type.String({ maxLength: 1024 })), view }), response: { 200: contextResponse, ...S.errors(400, 401) } },
		handler: async (req) => {
			if (req.query.view === "paths") return sessions.instructionPaths(req.query);
			await sessions.refreshChatModels();
			return sessions.previewContext(req.query.cwd, req.query);
		},
	});
	app.patch("/sessions/:id", {
		schema: {
			params: S.IdParams,
			querystring: S.PatchSessionQuery,
			body: S.PatchSessionBody,
			response: { 200: S.Session, 204: Type.Null(), ...S.errors(400, 401, 403, 404, 409, 502) },
		},
		handler: async (req, reply) => {
			const { workDir, ...rest } = req.body;
			if (rest.tokenBudget !== undefined && extensionCallerOf?.has(req.raw)) {
				throw new HttpError(403, "extension_forbidden", "extensions may not change session token budgets");
			}
			if ((rest.toolOverrides !== undefined || rest.name !== undefined) && extensionCallerOf?.has(req.raw)) {
				throw new HttpError(403, "extension_forbidden", "extensions may not override session tools or handles");
			}
			if (workDir !== undefined && extensionCallerOf?.has(req.raw)) {
				throw new HttpError(403, "extension_forbidden", "extensions may not move session working directories");
			}
			if (rest.closed && req.query.deleteIfEmpty && sessions.isEmpty(req.params.id)) {
				sessions.delete(req.params.id);
				return reply.status(204).send();
			}
			if (workDir !== undefined) sessions.moveWorkdir(req.params.id, workDir === null || workDir === "" ? null : workDir, req.headers["x-pipaya-automated"] === undefined ? "user" : "system");
			return Object.keys(rest).length || workDir === undefined ? sessions.configureSession(req.params.id, rest, deps.owner(req.raw) && req.headers["x-pipaya-automated"] === undefined) : sessions.get(req.params.id);
		},
	});
	app.post("/sessions/:id/home", {
		schema: {
			description: "Make the current or selected folder the permanent chat home (idle session, owner only)",
			params: S.IdParams,
			body: Type.Object({
				cwd: Type.String({ maxLength: 4096 }), activeDir: Type.Union([Type.String({ maxLength: 4096 }), Type.Null()]),
				destination: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
			}, { additionalProperties: false }),
			response: { 200: S.Session, ...S.errors(400, 401, 403, 404, 409) },
		},
		handler: (req) => {
			if (!deps.owner(req.raw) || req.headers["x-pipaya-automated"] !== undefined) {
				throw new HttpError(403, "owner_required", "only the server owner can change a chat home");
			}
			return sessions.adoptWorkdir(req.params.id, req.body);
		},
	});
	app.get("/sessions/:id/workdirs", {
		schema: {
			description: "Suggested working folders (original folder, git worktrees and current folder), original first",
			params: S.IdParams,
			response: {
				200: Type.Object({
					canMoveHome: Type.Boolean(),
					workdirs: Type.Array(
						Type.Object({
							path: Type.String(),
							branch: Type.Union([Type.String(), Type.Null()]),
							home: Type.Boolean({ description: "The working tree of the session's own cwd" }),
							current: Type.Boolean({ description: "Where the session works now" }),
						}),
					),
				}),
				...S.errors(401, 404),
			},
		},
		handler: async (req) => ({ workdirs: sessions.workdirs(req.params.id), canMoveHome: deps.owner(req.raw) && req.headers["x-pipaya-automated"] === undefined }),
	});
	app.delete("/sessions/:id", {
		schema: { params: S.IdParams, response: { 204: Type.Null(), ...S.errors(401, 404) } },
		handler: async (req, reply) => {
			sessions.delete(req.params.id);
			return reply.status(204).send();
		},
	});
	app.post("/sessions/:id/acp/mode", {
		schema: { params: S.IdParams, body: Type.Object({ modeId: Type.String({ minLength: 1 }) }), response: { 200: Type.Object({ ok: Type.Literal(true) }), ...S.errors(400, 401, 403, 404, 409) } },
		handler: async (req) => {
			await sessions.setAcpMode(req.params.id, req.body.modeId);
			req.log.info({ modeId: req.body.modeId }, "ACP mode changed");
			return { ok: true as const };
		},
	});
	// the app calls this when a CLI chat is opened or typed in: its CLI starts before the prompt instead of after it
	app.post("/sessions/:id/acp/warm", {
		schema: { params: S.IdParams, response: { 200: Type.Object({ warm: Type.Boolean() }), ...S.errors(401, 404) } },
		handler: async (req) => {
			sessions.get(req.params.id);
			return { warm: sessions.warmAcp(req.params.id) };
		},
	});
	app.get("/sessions/:id/status", {
		schema: { params: S.IdParams, response: { 200: S.SessionStatus, ...S.errors(401, 404) } },
		handler: async (req) => sessions.status(req.params.id),
	});
	app.get("/sessions/:id/usage", {
		schema: { params: S.IdParams, response: { 200: S.Usage, ...S.errors(401, 404) } },
		handler: async (req) => {
			sessions.get(req.params.id);
			return store.usage(req.params.id);
		},
	});
	app.post("/sessions/:id/abort", {
		schema: { params: S.IdParams, response: { 200: Type.Object({ aborted: Type.Boolean() }), ...S.errors(401, 404) } },
		handler: async (req) => ({ aborted: await sessions.abortAndWait(req.params.id) }),
	});
	const draftParams = Type.Object({ id: Type.String(), draft: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }) });
	app.get("/sessions/:id/queue/drafts/:draft", {
		schema: { params: draftParams, response: { 200: Type.Object({
			text: Type.String(), images: Type.Array(Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String() })),
			files: Type.Array(Type.Object({ name: Type.String(), data: Type.String(), size: Type.Integer(), mimeType: Type.String() })),
		}), ...S.errors(400, 401, 403, 404) } },
		handler: async ({ params }, reply) => {
			reply.header("Cache-Control", "no-store");
			return sessions.queueDrafts.read(params.id, params.draft);
		},
	});
	app.delete("/sessions/:id/queue/drafts/:draft", {
		schema: { params: draftParams, response: { 200: Type.Object({ head: S.Nullable(S.RecoveryHead) }), ...S.errors(400, 401, 403) } },
		handler: async ({ params }) => sessions.queueDrafts.ack(params.id, params.draft),
	});
	app.post("/sessions/:id/queue/change", {
		schema: { params: S.IdParams, body: Type.Object({
			mode: Type.Union([Type.Literal("steer"), Type.Literal("follow_up")]), text: Type.String({ maxLength: 1_000_000 }),
			replacement: Type.Optional(Type.String({ minLength: 1, maxLength: 1_000_000 })), swap: Type.Optional(Type.String({ maxLength: 1_000_000 })),
			target: Type.Optional(Type.Union([Type.Literal("steer"), Type.Literal("follow_up")])),
		}), response: { 200: Type.Object({ changed: Type.Boolean() }), ...S.errors(400, 401, 404) } },
		handler: async ({ params, body, headers, raw }) => ({
			// In-place replacement must not transfer the original sender's approval to another device.
			changed: headers["x-pipaya-automated"] === undefined && (body.replacement === undefined || deps.owner(raw))
				&& sessions.changeQueued(params.id, body.mode, body.text, body.replacement, body.swap, body.target),
		}),
	});
	app.post("/sessions/:id/queue/cancel", {
		schema: { params: S.IdParams, body: S.CancelQueuedBody, response: { 200: Type.Object({ cancelled: Type.Boolean() }), ...S.errors(400, 401, 404) } },
		handler: async (req) => ({ cancelled: sessions.cancelQueued(req.params.id, req.body.mode, req.body.text, req.body.deferred, req.body.clientRequestId) }),
	});
	app.get("/continuations", {
		schema: { response: { 200: Type.Array(Type.Object({ id: Type.String(), revision: Type.Integer(), reason: Type.Union([Type.Literal("limit"), Type.Literal("transient")]) })), ...S.errors(401) } },
		handler: async () => sessions.continuations(),
	});
	app.post("/sessions/:id/continue", {
		schema: { params: S.IdParams, body: Type.Object({ revision: Type.Integer({ minimum: 0 }) }), response: { 202: Type.Object({ accepted: Type.Boolean() }), ...S.errors(400, 401, 404, 409) } },
		handler: async (req, reply) => {
			await sessions.continueWork(req.params.id, req.body.revision);
			return reply.status(202).send({ accepted: true });
		},
	});
	app.post("/sessions/:id/retry", {
		schema: { params: S.IdParams, response: { 202: Type.Object({ accepted: Type.Literal("retry") }), ...S.errors(400, 401, 404, 409) } },
		handler: async (req, reply) => {
			await sessions.retry(req.params.id);
			return reply.status(202).send({ accepted: "retry" });
		},
	});
	app.post("/sessions/:id/copy-settings", {
		schema: { params: S.IdParams, response: { 201: S.Session, ...S.errors(400, 401, 403, 404, 409, 502) } },
		handler: async (req, reply) => reply.status(201).send(await sessions.copySettings(req.params.id)),
	});
	app.post("/sessions/:id/clear", {
		schema: { params: S.IdParams, response: { 201: S.Session, ...S.errors(400, 401, 403, 404, 409, 502) } },
		handler: async (req, reply) => reply.status(201).send(await sessions.clearedSession(req.params.id)),
	});
	// A separate endpoint is intentional: old servers must never interpret this as unrestricted deletion.
	app.post("/sessions/:id/delete-after-fork", {
		schema: {
			params: S.IdParams,
			body: Type.Object({ forkId: Type.String({ minLength: 1, maxLength: 128 }), atSeq: Type.Integer({ minimum: 0 }), revision: Type.Integer({ minimum: 0 }) }),
			response: { 204: Type.Null(), ...S.errors(400, 401, 403, 404, 409) },
		},
		handler: async ({ params, body }, reply) => {
			if (!await deps.sessionMedia.forkReady(params.id, body.forkId, () => sessions.deleteForkSource(params.id, body))) throw conflict("fork snapshots not ready");
			return reply.status(204).send();
		},
	});
	app.post("/sessions/:id/fork", {
		schema: { params: S.IdParams, body: S.ForkBody, response: { 201: S.Session, ...S.errors(400, 401, 403, 404, 409, 502) } },
		handler: async (req, reply) => reply.status(201).send(await requests.run(scope(req.raw, req.params.id), req.body,
			() => sessions.fork(req.params.id, req.body.atSeq, req.body.title))),
	});
	/** Continue in another agent family: a new session seeded with a summary (a model switch across families is refused). */
	app.post("/sessions/:id/handoff", {
		schema: { params: S.IdParams, body: S.HandoffBody, response: { 201: S.Session, ...S.errors(400, 401, 404, 409) } },
		handler: async (req, reply) => reply.status(201).send(await sessions.handoff(req.params.id, req.body)),
	});
	app.get("/sessions/:id/checkpoints", {
		schema: { params: S.IdParams, response: { 200: S.CheckpointList, ...S.errors(401, 404) } },
		handler: async (req) => ({ turns: sessions.listCheckpoints(req.params.id) }),
	});
	app.post("/sessions/:id/rewind", {
		schema: { params: S.IdParams, body: S.RewindBody, response: { 200: S.RewindResult, ...S.errors(400, 401, 404, 409) } },
		handler: async (req) => sessions.rewind(req.params.id, req.body),
	});

	app.post("/sessions/:id/messages", {
		bodyLimit: imageBodyLimit, // a route option, not part of `schema`
		schema: { params: S.IdParams, body: S.SendBody, response: { 202: S.SendResult, ...S.errors(400, 401, 404, 409, 413) } },
		// only the fields the schema names: who a message is from (a peer, a goal, a scheduled task) is the server's to say
		handler: async (req, reply) => {
			const { text, mode, command, images, files, clientRequestId } = req.body;
			const client = !extensionCallerOf?.has(req.raw) && req.headers["x-pipaya-automated"] === undefined;
			return reply.status(202).send(await sessions.send(req.params.id, {
				text, mode, command, images, files, clientRequestId,
				[ownerPromptKey]: client && req.body.interactive === true && deps.owner(req.raw),
				[clientPromptKey]: client,
				expectedRunId: req.body.expectedRunId,
			}));
		},
	});
	app.post("/sessions/:id/btw", {
		schema: { params: S.IdParams, body: S.BtwBody, response: { ...S.errors(400, 401, 404, 409, 502) } },
		handler: async (req, reply) => {
			const controller = new AbortController();
			const res = reply.raw;
			const socket = req.raw.socket;
			const onReqClose = () => {
				if (!req.raw.complete) controller.abort();
			};
			const onDisconnect = () => {
				if (!res.writableEnded) controller.abort();
			};
			const detach = () => {
				req.raw.off("aborted", onDisconnect);
				req.raw.off("close", onReqClose);
				socket?.off("close", onDisconnect);
				res.off("close", onDisconnect);
				res.off("error", onDisconnect);
			};
			req.raw.on("aborted", onDisconnect);
			req.raw.on("close", onReqClose);
			socket?.on("close", onDisconnect);
			res.on("close", onDisconnect);
			res.on("error", onDisconnect);

			let started: Awaited<ReturnType<SessionManager["btw"]>>;
			try {
				started = await sessions.btw(req.params.id, req.body.question, controller.signal, req.body.system);
			} catch (e) {
				detach();
				if (controller.signal.aborted) {
					reply.hijack();
					if (!res.writableEnded && !res.destroyed) res.end();
					return;
				}
				throw e;
			}

			reply.hijack();
			const origin = req.headers.origin as string | undefined;
			const baseHeaders: Record<string, string | number | string[]> = {};
			for (const [k, v] of Object.entries(reply.getHeaders())) {
				if (v !== undefined) baseHeaders[k] = v as string | number | string[];
			}
			res.writeHead(200, {
				...baseHeaders,
				...(origin && corsPolicy.allows(origin) ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {}),
				"Content-Type": "text/event-stream; charset=utf-8",
				"Cache-Control": "no-cache, no-transform",
				Connection: "keep-alive",
				"X-Accel-Buffering": "no",
			});

			const writeFrame = (event: string, data: unknown) => {
				if (controller.signal.aborted || res.destroyed || res.writableEnded) return false;
				res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
				return true;
			};

			const heartbeat = setInterval(() => {
				if (!controller.signal.aborted && !res.destroyed && !res.writableEnded && res.writableLength === 0) {
					res.write(`: ping ${Date.now()}\n\n`);
				}
			}, 15_000);

			try {
				writeFrame("start", { provider: started.provider, model: started.model });
				for await (const ev of started.stream) {
					if (controller.signal.aborted || res.destroyed || res.writableEnded) break;
					if (ev.type === "text_delta" && ev.delta) {
						writeFrame("delta", { text: ev.delta });
					} else if (ev.type === "done") {
						const text = ev.message.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");
						writeFrame("done", { text, stopReason: ev.reason, provider: started.provider, model: started.model });
					} else if (ev.type === "error") {
						if (ev.reason !== "aborted" && !controller.signal.aborted) {
							writeFrame("error", { message: ev.error.errorMessage || "upstream error" });
						}
					}
				}
			} catch (e) {
				if (!controller.signal.aborted) {
					writeFrame("error", { message: e instanceof Error ? e.message : String(e) });
				}
			} finally {
				clearInterval(heartbeat);
				started.release();
				detach();
				if (!res.writableEnded && !res.destroyed) res.end();
			}
		},
	});
	const searchRole = Type.Union([Type.Literal("user"), Type.Literal("assistant"), Type.Literal("toolResult")]);
	app.post("/sessions/:id/search", {
		schema: {
			params: S.IdParams,
			body: Type.Object({ query: Type.String({ minLength: 1, maxLength: 512 }), role: Type.Optional(searchRole), before: Type.Optional(Type.Integer({ minimum: 0 })) }),
			response: { 200: Type.Object({ hits: Type.Array(Type.Object({ seq: Type.Integer(), role: searchRole, snippet: Type.String() })), before: Type.Union([Type.Integer(), Type.Null()]) }), ...S.errors(400, 401, 404) },
		},
		handler: async (req, reply) => {
			sessions.get(req.params.id);
			const { query, role, before } = req.body;
			return searchTranscript(store, req.params.id, query, role, before, () => reply.raw.destroyed);
		},
	});
	app.get("/sessions/:id/media", {
		schema: {
			params: S.IdParams,
			querystring: Type.Object({ before: Type.Optional(Type.Integer({ minimum: 0 })) }),
			response: {
				200: Type.Object({
					items: Type.Array(Type.Object({
						seq: Type.Integer(), role: Type.Union([Type.Literal("user"), Type.Literal("assistant")]),
						kind: Type.Union([Type.Literal("image"), Type.Literal("video")]), mimeType: Type.String(), name: Type.String(), ts: Type.Number(),
						path: Type.Optional(Type.String()), image: Type.Optional(Type.Integer()),
					})),
					before: Type.Union([Type.Integer(), Type.Null()]),
				}),
				...S.errors(400, 401, 404),
			},
		},
		handler: async (req, reply) => {
			sessions.get(req.params.id);
			return transcriptMedia(store, req.params.id, req.query.before, () => reply.raw.destroyed);
		},
	});
	app.get("/sessions/:id/results", {
		schema: {
			params: S.IdParams,
			querystring: Type.Object({ before: Type.Optional(Type.Integer({ minimum: 0 })) }),
			response: {
				200: Type.Object({
					items: Type.Array(Type.Object({ seq: Type.Integer(), ts: Type.Number(), href: Type.String() })),
					before: Type.Union([Type.Integer(), Type.Null()]),
				}),
				...S.errors(400, 401, 404),
			},
		},
		handler: async (req, reply) => {
			sessions.get(req.params.id);
			return transcriptResults(store, req.params.id, req.query.before, () => reply.raw.destroyed);
		},
	});
	app.get("/sessions/:id/messages/:seq/images/:index", {
		schema: {
			params: Type.Object({ id: Type.String(), seq: Type.Integer({ minimum: 0 }), index: Type.Integer({ minimum: 0 }) }),
			querystring: Type.Object({ max: Type.Optional(Type.Integer({ minimum: 64, maximum: 4096 })) }),
			response: { ...S.errors(400, 401, 404) },
		},
		handler: async (req, reply) => {
			const { id, seq, index } = req.params;
			sessions.get(id);
			const img = transcriptImage(store, id, seq, index);
			if (!img) throw notFound("image");
			// Rewinds can reuse the same seq/index. Only identical bytes and representation can share a preview.
			const max = img.bytes.length > PREVIEW_MIN_BYTES ? req.query.max : undefined;
			const digest = createHash("sha256").update(img.mimeType).update("\0").update(img.bytes).digest("hex");
			const etag = `"${digest}${max ? `-m${max}` : ""}"`;
			reply.header("etag", etag).header("cache-control", "private, no-cache");
			if (etagMatches(req.headers["if-none-match"], etag)) return reply.code(304).send();
			const body = max ? await previewCache.getOrBuild(`inline\0${digest}`, () => img.bytes, img.mimeType, max) : img;
			return reply
				.header("content-type", body.mimeType)
				.header("x-content-type-options", "nosniff")
				.header("content-security-policy", "sandbox; default-src 'none'")
				.send(body.bytes);
		},
	});
	app.get("/sessions/:id/messages", {
		schema: { params: S.IdParams, querystring: S.MessagesQuery, response: { 200: S.MessageList, ...S.errors(400, 401, 404) } },
		handler: async (req) => {
			sessions.get(req.params.id);
			const { after, limit, tail, before, turn, omitToolImages, deferToolText } = req.query;
			const rows = store.messages(req.params.id, { after, limit: limit ?? 1000, tail, before, wholeTurn: turn === true, deferToolText });
			return { messages: omitToolImages ? rows.map((r) => {
				const msg = r.message;
				// ACP can return in-memory images without a corresponding workspace file.
				const acp = msg.role === "toolResult" && msg.details && typeof msg.details === "object" && "acp" in msg.details;
				return { ...r, message: acp ? stripOversizedToolResultImages(msg) : stripToolMessageImages(msg) };
			}) : rows };
		},
	});
	app.get("/questions", {
		schema: { querystring: S.QuestionsQuery, response: { 200: S.QuestionList, ...S.errors(400, 401) } },
		handler: async (req) => ({ questions: questions.list(req.query.sessionId) }),
	});
	app.post("/sessions/:id/questions/:toolCallId", {
		schema: { params: S.DecisionParams, body: S.QuestionAnswerBody, response: { 200: S.Ok, ...S.errors(400, 401, 404) } },
		handler: async (req) => {
			const { id, toolCallId } = req.params;
			sessions.get(id);
			const automated = extensionCallerOf?.has(req.raw) || req.headers["x-pipaya-automated"];
			const r = questions.answer(id, toolCallId, req.body, automated ? "automation" : deps.owner(req.raw) ? "owner" : "client");
			if (r === "not_found") throw notFound("pending question");
			if (r === "invalid") throw badRequest("the answer is empty or not one of the options");
			return { ok: true };
		},
	});
}