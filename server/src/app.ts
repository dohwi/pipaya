import { settingsOps } from "./server-settings.ts";
import cors from "@fastify/cors";
import Fastify, { type FastifyInstance } from "fastify";
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { askQuestion, QuestionManager } from "./questions.ts";
import type { Config } from "./config.ts";
import { Configuration } from "./configuration.ts";
import { registerConfigurationRoutes } from "./routes/configuration-routes.ts";
import { ModelRoles } from "./model-roles.ts";
import { Llm } from "./llm.ts";
import { registerLlmRoutes } from "./routes/llm-routes.ts";
import { CompactionSettings } from "./compaction.ts";
import { registerCompactionRoutes } from "./routes/compaction-routes.ts";
import { Retention } from "./retention.ts";
import { registerRetentionRoutes } from "./routes/retention-routes.ts";
import { Scheduler } from "./scheduler.ts";
import { registerSchedulerRoutes } from "./routes/scheduler-routes.ts";
import { nonCacheTokens } from "./shared/token-budget.ts";
import { GoalManager } from "./goals.ts";
import { registerGoalRoutes } from "./routes/goals-routes.ts";
import { SystemModelSettings } from "./system-model.ts";
import { autoNameGroup, groupInfo, parseThinkingLevel, sessionInfo, TeardownStack } from "./app-helpers.ts";
import { registerSystemModelRoutes } from "./routes/system-model-routes.ts";
import { FallbackModelSettings } from "./fallback-model.ts";
import { registerFallbackModelRoutes } from "./routes/fallback-model-routes.ts";
import { registerAcpRoutes } from "./routes/acp-routes.ts";
import { AcpQuotas } from "./acp/quota.ts";
import { AcpFailover } from "./acp/failover.ts";
import { AcpRefresher, reportsQuotaWindows } from "./acp/refresh.ts";
import { acpProfileOf } from "./agent-family.ts";
import { AcpLogins } from "./acp/login.ts";
import { AcpProfiles, isAcpProvider } from "./acp/profiles.ts";
import { reapAgyDelegateDirs } from "./acp/delegate-agy.ts";
import { AcpTools } from "./acp/tools.ts";
import { AcpBridge, acpBridgeBaseUrl } from "./acp/bridge.ts";
import { registerAcpBridgeRoutes } from "./routes/acp-bridge-routes.ts";
import { registerAcpLegacyTtyRoutes } from "./routes/acp-legacy-routes.ts";
import { AcpLegacyTty } from "./acp/legacy-tty.ts";
import { AcpSessionIds } from "./acp/session-ids.ts";
import { assertProfileAgentsKept } from "./agent-family.ts";
import { TOGGLEABLE_TOOLS } from "./tools.ts";
import { MCP_SKILL_TOOL } from "./mcp-skills.ts";
import { IMAGE_TOOL, ImageModelSettings } from "./image-generation.ts";
import { registerImageModelRoutes } from "./routes/image-model-routes.ts";
import { VoiceSettings, realtimeSocketOf, VOICE_REALTIME_CREDENTIAL_ID, voiceOriginOf, type RealtimeSettingsValue } from "./voice-input.ts";
import { registerVoiceRoutes } from "./routes/voice-routes.ts";
import { probeRealtime, registerRealtimeVoice, type RealtimeTarget } from "./voice-realtime.ts";
import { ExtensionSettings } from "./extension-settings.ts";
import { registerExtensionSettingsRoutes } from "./routes/extension-settings-routes.ts";
import { ClientSettings } from "./client-settings.ts";
import type { SidebarValue } from "./sidebar-tool.ts";
import { isInside } from "./tools.ts";
import { SidebarIcons } from "./sidebar-icons.ts";
import { registerSidebarIconRoutes } from "./routes/sidebar-icons-routes.ts";
import { registerClientSettingsRoutes } from "./routes/client-settings-routes.ts";
import { registerDevicePrefsRoutes } from "./routes/device-prefs-routes.ts";
import { DevicePrefsStore } from "./device-prefs.ts";
import { setSelfAddress } from "./self-address.ts";
import { DeviceTokens } from "./device-tokens.ts";
import { Pairing } from "./pairing.ts";
import { registerPairingRoutes } from "./routes/pairing-routes.ts";
import { registerFsRoutes } from "./routes/fs-routes.ts";
import { registerFileRoutes } from "./routes/file-routes.ts";
import { registerWorkspaceViewerRoutes } from "./routes/workspace-viewer-routes.ts";
import { assistantMessageText, SessionMedia } from "./session-media.ts";
import { workDirOf } from "./work-tree.ts";
import { GroupManager, panesOf, peerGroupOps } from "./groups.ts";
import { registerGroupRoutes } from "./routes/groups-routes.ts";
import { isTerminalId, TerminalManager } from "./terminals.ts";
import { registerTerminalRoutes } from "./routes/terminal-routes.ts";
import { LocaleStore } from "./locales.ts";
import { registerLocaleRoutes } from "./routes/locales-routes.ts";
import { convertToIncrementalAutoVacuum, maintainDb, needsPageReclaim, openDb } from "./db.ts";
import { badRequest, HttpError, notFound } from "./errors.ts";
import { EventBus } from "./events.ts";
import { createModelRegistry, describeModels } from "./models.ts";
import { ProviderLimits } from "./provider-limits.ts";
import { ownerScheduledKey, SessionManager } from "./sessions.ts";
import { McpManager } from "./mcp.ts";
import { registerMcpRoutes } from "./routes/mcp-routes.ts";
import { GuardSettings } from "./guard.ts";
import { registerGuardRoutes } from "./routes/guard-routes.ts";
import { registerTemplateRoutes } from "./routes/templates-routes.ts";
import { SkillService } from "./skills.ts";
import { ItemIcons } from "./item-icons.ts";
import { registerToolIconRoutes } from "./routes/tool-icons-routes.ts";
import { registerSkillRoutes } from "./routes/skills-routes.ts";
import { AgentsWatcher } from "./agents-watch.ts";
import { SessionStore, SqliteCredentialStore } from "./store.ts";
import { makeSerializerCompiler, validatorCompiler } from "./typebox-provider.ts";
import { registerWebSocket, type WebSocketOptions } from "./ws.ts";
import { NotificationService, type PushTransports } from "./notifications.ts";
import { UnreadTracker } from "./unread.ts";
import { registerNotificationRoutes } from "./routes/notification-routes.ts";
import { createCorsPolicy, redactUrl } from "./security.ts";
import { registerCompression } from "./compression.ts";
import { StreamTickets } from "./stream-tickets.ts";
import { AuthThrottle } from "./auth-throttle.ts";
import { createPushTransports } from "./push.ts";
import { reachableUrls } from "./server-address.ts";
import { ExtensionPolicies } from "./extensions/policy.ts";
import { ExtensionHost } from "./extensions/host.ts";
import { registerExtensionHttpRoutes, registerServerExtensionRoutes } from "./extensions/routes.ts";
import { REPO_ROOT } from "./version.ts";
import { restartSoon, SelfUpdater, type SelfUpdateOptions } from "./self-update.ts";
import { IdleSockets } from "./idle-sockets.ts";
import { EXTENSION_CALLER_HEADER, isStreamPath } from "./auth-policy.ts";
import { registerHttpHooks } from "./http-hooks.ts";
import { registerMetaRoutes } from "./routes/meta-routes.ts";
import { registerSeedRoutes } from "./routes/seed-routes.ts";
import { registerProviderRoutes } from "./routes/providers-routes.ts";
import { registerSessionRoutes } from "./routes/sessions-routes.ts";

/** How long persisted events are kept for a client that reconnects with a cursor. */
export const EVENT_RETENTION_MS = 24 * 3600_000;
/** How long inline base64 toolResult images are kept in closed sessions before being stripped (text & user images stay). */
export const CLOSED_TOOL_IMAGE_RETENTION_MS = 7 * 24 * 3600_000;

const DEFAULT_BODY_LIMIT = 2 * 1024 * 1024;
// A message may carry images and files (up to 100 MB of files, as base64: x1.34) alongside each other.
export const IMAGE_BODY_LIMIT = 192 * 1024 * 1024;

export interface App {
	server: FastifyInstance;
	sessions: SessionManager;
	bus: EventBus;
	close(): Promise<void>;
}

export interface BuildOptions {
	/** Validate response contracts in tests; production uses plain JSON serialization. */
	strictResponses?: boolean;
	/** Home directory used to find global skills (tests); defaults to the OS user home. */
	home?: string;
	/** Directory of built-in skills (tests); defaults to the bundled `builtin-skills/`, `false` turns them off. */
	builtinSkills?: string | false;
	/** Inject FCM/APNs transports for deployments or tests. */
	pushTransports?: PushTransports;
	/** How long a live device has to show a notification before the phone is pushed instead (tests shorten it) */
	mobileDelayMs?: number;
	/** WebSocket heartbeat and slow-client limits (tests shorten them) */
	websocket?: WebSocketOptions;
	/** Tests: how the realtime voice relay opens its upstream socket. */
	realtimeConnect?: (url: string, key: string) => WebSocket;
	/** Directories scanned for server extensions (tests); defaults to `<dataDir>/extensions` and `~/.agents/extensions`. */
	extensionDirs?: string[];
	/** Extra extension files or folders to load. */
	extensionPaths?: string[];
	/** Shorten the deadline for one-off subagents in tests. */
	delegateTimeoutMs?: number;
	/** Shorten the silence after which a subagent counts as stuck in tests. */
	delegateStallMs?: number;
	/** Shorten the deadline for active runs during `close()` in tests. */
	shutdownStopMs?: number;
	/** Self-update wiring (tests replace git, the installer and the restart); defaults to this checkout and a SIGTERM restart. */
	selfUpdate?: Partial<SelfUpdateOptions>;
	/** Where agent CLIs (claude-agent-acp, codex-acp, agy) are looked up first (tests put a fake agent here); PATH and node_modules/.bin follow. */
	acpBinDirs?: string[];
	/** Override the local ACP MCP endpoint origin (e.g. HTTP test harnesses). */
	acpBridgeBaseUrl?: string;
	/** Downloads of the Antigravity CLI (tests stub the release server). */
	acpFetch?: typeof fetch;
	/** How often accounts added in the apps and never signed in are looked at for removal (tests shorten it). */
	acpPendingSweepMs?: number;
}

/** The closing text of the latest assistant message: what a person wants to see in a notification. */
function lastAnswer(store: SessionStore, id: string): string | undefined {
	const row = store.latestAssistantText(id);
	return row || undefined;
}

/** How long a browser may reuse a CORS preflight answer (seconds; Chromium caps it at 7200). */
export const CORS_MAX_AGE_S = 7200;

export async function buildApp(cfg: Config, opts: BuildOptions = {}): Promise<App> {
	const startedAt = Date.now();
	const teardown = new TeardownStack();
	const db = openDb(cfg.dbPath);
	teardown.onClose(() => {
		try { maintainDb(db, { maxIncrementalPages: 0 }); } catch { /* closing */ }
		db.close();
	});
	const server = Fastify({
		logger: cfg.logLevel === "silent" ? false : {
			level: cfg.logLevel,
			// SSE/WebSocket clients pass ?ticket= (or ?token=, older ones); keep both out of request logs.
			serializers: {
				req: (req) => ({
					method: req.method,
					url: redactUrl(req.url),
					host: req.host,
					remoteAddress: req.ip,
					remotePort: req.socket?.remotePort,
				}),
			},
		},
		// Small by default; only a message with pasted images (below) may be large.
		bodyLimit: DEFAULT_BODY_LIMIT,
		// Close every socket on shutdown, open SSE streams and upgraded WebSockets included: under Bun an upgraded socket
		// still counts as an HTTP connection, and without this `close()` (restart, tests) waits on it forever.
		forceCloseConnections: true,
	});
	teardown.onClose(() => server.close());
	const bus = new EventBus(db);
	const store = new SessionStore(db);
	const push = await createPushTransports(opts.pushTransports === undefined && cfg.pushEnabled === true);
	teardown.onClose(() => push.close());
	const clientSettings = new ClientSettings(db);
	let goalActive = (_id: string) => false;
	const notifications = new NotificationService(db, bus, opts.pushTransports ?? push.transports, Date.now, opts.mobileDelayMs, () => clientSettings.escalateMs(), {
		title: (id) => store.get(id)?.title ?? "",
		lastAnswer: (id) => lastAnswer(store, id),
		quietPeers: () => clientSettings.quietPeers(),
		isGoalActive: (id) => goalActive(id),
	});
	// Bind ownership before any startup await can yield to an overdue notification timer.
	const deviceTokens = new DeviceTokens(db, Date.now, cfg.deviceTokenIdleDays);
	notifications.isTokenActive = (id) => deviceTokens.has(id);
	const streamTickets = new StreamTickets();
	deviceTokens.onRevoke((id) => {
		streamTickets.revokeDevice(id);
		notifications.forgetByTokenId(id);
	});
	teardown.onClose(() => notifications.close());
	const unread = new UnreadTracker(db, bus, (id) => notifications.watching(id), () => clientSettings.quietPeers(), (id) => goalActive(id));
	teardown.onClose(() => unread.dispose());
	notifications.onLook = (ids) => unread.read(ids);
	const credentials = new SqliteCredentialStore(db);
	// assigned right below: the registry's observer and the reader need each other
	let providerLimits: ProviderLimits | undefined;
	const registry = createModelRegistry(credentials, () => providerLimits);
	providerLimits = new ProviderLimits({ models: () => registry.models, credential: (id) => credentials.read(id) });
	providerLimits.listen((id) => bus.publish(null, "acp_usage_updated", { profileId: `pi:${id}` }, { ephemeral: true }));
	// a new login (or a sign-out, or an API key in its place) starts over: the old account's numbers must not stay
	bus.subscribe((e) => { if (e.type === "provider_updated") providerLimits?.forget(String((e.data as { id?: unknown })?.id ?? "")); });
	providerLimits.start();
	teardown.onClose(() => providerLimits?.stop());
	const questions = new QuestionManager(bus);
	const skills = new SkillService(db, { home: opts.home, builtin: opts.builtinSkills, defaultWorkdir: () => configuration.defaultWorkdir() });
	const modelRoles = new ModelRoles(db, registry);
	const compactionSettings = new CompactionSettings(db, registry);
	const systemModel = new SystemModelSettings(db, registry);
	const fallbackModel = new FallbackModelSettings(db, registry);
	const imageModel = new ImageModelSettings(db, registry);
	const voice = new VoiceSettings(db);
	// Above the Configuration that asks them: a provider delete says what still uses it instead of a bare conflict.
	const configuration = new Configuration(db, cfg, registry, credentials, () => {
		// Role ids the client translates; a delete refuses while any of these still points here.
		const used: { role: string; provider: string; model: string }[] = [];
		for (const [role, m] of [
			["compaction", compactionSettings.get().model],
			["system", systemModel.get().model],
			["fallback", fallbackModel.get().model],
			["image", imageModel.get().model],
		] as const) if (m?.provider) used.push({ role, provider: m.provider, model: m.model });
		return used;
	}, () => modelRoles.list());
	const extensionSettings = new ExtensionSettings(cfg.dataDir);
	const extensions = new ExtensionHost({
		db, bus, registry, dataDir: cfg.dataDir, settings: extensionSettings, policies: new ExtensionPolicies(db),
		dirs: opts.extensionDirs ?? ExtensionHost.defaultDirs(cfg.dataDir, opts.home),
		paths: opts.extensionPaths,
		home: opts.home,
		log: (m) => server.log.warn(m),
	});
	teardown.onClose(() => extensions.shutdown());
	let onMcpChanged = () => {};
	const mcp = new McpManager(db, () => {
		bus.publish(null, "mcp_updated", {});
		onMcpChanged();
	});
	teardown.onClose(() => mcp.close());
	// Seed once from an older copy's saved settings when the built-in setting is not yet in SQLite.
	const guard = new GuardSettings(db, join(cfg.dataDir, "extensions", "guard", "settings.json"));
	const sessions = new SessionManager(cfg, store, bus, registry, () => configuration.defaultWorkdir(), skills, questions, compactionSettings, extensions, configuration, systemModel, imageModel, mcp, opts.home, () => configuration.delegatePolicy(), () => configuration.disabledSubagents(), opts.delegateTimeoutMs, guard, opts.shutdownStopMs, fallbackModel, () => configuration.defaultSystemPrompt(), opts.delegateStallMs);
	onMcpChanged = () => sessions.notifyMcpToolsChanged();
	bus.subscribe((e) => {
		if (e.type === "configuration_updated" && (e.data as { scope?: string }).scope === "tools") sessions.notifyToolDefaultsChanged();
	});
	// Official agent CLIs (Claude Code, Codex, Antigravity) over ACP: one model `acp/<profile>` per enabled profile.
	const acpProfiles = new AcpProfiles(db, cfg.dataDir, opts.acpBinDirs, new AcpTools(join(cfg.dataDir, "acp-tools"), { fetch: opts.acpFetch }));
	// a crash leaves CLI subagent folders (with a copy of a login) behind: sweep them at start and every hour after,
	// so a leftover that was still fresh at a quick restart does not wait for the next subagent call
	void reapAgyDelegateDirs(acpProfiles.delegateRoot);
	const delegateSweep = setInterval(() => void reapAgyDelegateDirs(acpProfiles.delegateRoot), 3_600_000);
	delegateSweep.unref?.();
	const acpQuotas = new AcpQuotas({ command: (id) => acpProfiles.quotaCommand(id) });
	// Automatic account switching per CLI (acp/failover.ts): which accounts spent their limit, shown in the settings.
	const acpFailover = new AcpFailover(db);
	teardown.onClose(() => acpQuotas.close());
	acpProfiles.spentOf = (id) => {
		const s = acpFailover.spentUntil(id);
		return s ? { until: s.until, reason: s.why } : undefined;
	};
	const acpLogins = new AcpLogins((id, status, ownerHandle) => {
		// a CLI that runs keeps the login it started with: after a new one, open chats start theirs again
		if (status === "done") sessions.restartAcpProfile(id);
		else sessions.clearAcpStandby(id);
		if (status === "done") {
			acpRefresher.forget(id);
			acpProfiles.catalogs.delete(id); // never reuse a probe or model list from the previous login
			acpProfiles.forgetStatus(id);
			acpQuotas.forget(id);
			acpProfiles.clearFault(id);
			acpProfiles.settle(id);
			if (ownerHandle) {
				const p = acpProfiles.get(id);
				if (p?.agent === "copilot" && p.enabled && p.autoLabel && p.pendingSince === undefined) acpQuotas.rememberCopilot(id, ownerHandle);
			}
			acpFailover.clear(id); // signed in anew: maybe another account, with its own limit
		}
		bus.publish(null, "configuration_updated", { scope: "acp" });
		// a new login can see other models (another plan): read what the account offers now
		if (status === "done") acpProfiles.refreshModels(id, () => bus.publish(null, "configuration_updated", { scope: "acp" }));
	});
	teardown.onClose(() => acpLogins.close());
	teardown.onClose(() => acpProfiles.close());
	// "계정 추가" left unsigned for five minutes goes away again (acp/profiles.ts addPending), also after a restart.
	let sweeping = false;
	const expirePending = async () => {
		if (sweeping) return;
		sweeping = true;
		try {
			// not while it signs in, nor while the server is still installing its CLI (the sign-in starts after that)
			const gone = await acpProfiles.expirePending((p) => acpLogins.active(p.id) !== undefined || acpProfiles.tools.installing(p.agent));
			if (!gone.length) return;
			for (const id of gone) {
				acpLogins.invalidate(id);
				acpRefresher.forget(id);
				acpQuotas.forget(id);
			}
			bus.publish(null, "configuration_updated", { scope: "acp" });
		} catch (e) {
			server.log.warn(`could not remove accounts left unsigned: ${e instanceof Error ? e.message : String(e)}`);
		} finally {
			sweeping = false;
		}
	};
	const pendingSweep = setInterval(() => void expirePending(), opts.acpPendingSweepMs ?? 20_000);
	pendingSweep.unref?.();
	teardown.onClose(() => clearInterval(pendingSweep));
	teardown.onClose(() => clearInterval(delegateSweep));
	const registerAcp = () => {
		const hidden = acpProfiles.hiddenModelKeys();
		registry.isModelHidden = (provider, model) => hidden.has(`${provider}/${model}`);
		// a CLI with no account switched on is not a provider at all (nothing to list, nothing to name in the picker)
		for (const p of acpProfiles.providers()) {
			if (p.getModels().length) registry.models.setProvider(p);
			else if (registry.models.getProvider(p.id)) registry.models.deleteProvider(p.id);
		}
		bus.publish(null, "configuration_updated", { scope: "acp" });
	};
	registerAcp();
	configuration.extraIcons = () => acpProfiles.icons();
	configuration.canLaunchProfile = (provider, profile) => acpProfiles.canLaunch(provider, profile);
	setSelfAddress(() => acpBridgeBaseUrl(server.server.address(), cfg.host, cfg.port), process.env.PIPAYA_TOKEN ? null : join(resolve(cfg.dataDir), "token"));
	const acpBridge = new AcpBridge(() => opts.acpBridgeBaseUrl ?? acpBridgeBaseUrl(server.server.address(), cfg.host, cfg.port), join(resolve(cfg.dataDir), "tmp", "acp-bridge"));
	// agent CLI sessions once shown in the retired terminal mode go on as chats, in the CLI's same conversation
	const acpLegacy = new AcpLegacyTty(db);
	acpLegacy.migrate({
		agentOf: (pid) => acpProfiles.get(pid)?.agent,
		configDir: (pid) => { const p = acpProfiles.get(pid); return p ? acpProfiles.configDir(p) : undefined; },
		cwdsOf: (sid) => { const r = store.get(sid); return r ? [...new Set([workDirOf(r), r.cwd])] : []; },
		log: (m) => server.log.info(m),
	});
	sessions.attachAcp({
		onTurnTiming: timing => server.log.info(timing, "ACP first output"),
		bridge: acpBridge,
		profiles: acpProfiles,
		ids: new AcpSessionIds(db),
		questions,
		skills: (cwd, id) => skills.active(cwd, id),
		home: opts.home,
		mcpServers: () => mcp.acpServers(),
		onCatalogChange: registerAcp,
		legacy: acpLegacy,
		failover: acpFailover,
		quotaReading: (id) => acpQuotas.cached(id),
		log: (m) => server.log.warn(m),
	});
	// A conversation is bound to its profile's CLI and folder: changing either under one is refused (agent-family.ts).
	acpProfiles.guardChanges((before, after) =>
		assertProfileAgentsKept(
			before,
			after,
			(pid) => (db.query("SELECT COUNT(*) AS n FROM acp_sessions WHERE profile_id = $pid").get({ pid }) as { n: number }).n + acpLegacy.count(pid),
			(pid) => {
				const n = db.query("DELETE FROM acp_sessions WHERE profile_id = $pid").run({ pid }).changes + acpLegacy.forgetProfile(pid);
				server.log.warn(`agent profile ${pid} was added again: ${n} conversation(s) under it start a fresh CLI session`);
			},
		),
	);
	// a CLI breaking or mending is news for the settings only (the model list does not change)
	acpProfiles.listenHealth(() => bus.publish(null, "configuration_updated", { scope: "acp" }));
	acpProfiles.listen(() => registerAcp());
	bus.subscribe((e) => {
		if (e.type === "session_deleted") acpLegacy.done((e.data as { id: string }).id);
	});
	teardown.onClose(async () => {
		sessions.shutdown();
		try { await sessions.idle(); }
		finally { acpBridge.close(); }
	});
	const busy = (id: string) => sessions.isRunning(id) || questions.list(id).length > 0;
	const info = (r: NonNullable<ReturnType<typeof store.get>>) => sessionInfo(r, { running: sessions.isRunning(r.id), busy: busy(r.id) });
	const llm = new Llm(registry, modelRoles);
	extensions.attach({
		toolsChanged: () => sessions.notifyExtensionToolsChanged(),
		localPeer: (request, source) => sessions.peers.localPeer(request, source),
		cwd: (id) => { const r = store.get(id); return r ? workDirOf(r) : undefined; },
		defaultCwd: () => configuration.defaultWorkdir(),
		groups: {
			list: () => groups.list().map(groupInfo),
			get: (id) => { try { return groupInfo(groups.get(id)); } catch { return undefined; } },
			create: (o) => groupInfo(groups.create({ name: o.name, layout: o.layout })),
			update: (id, c) => groupInfo(groups.update(id, c)),
			delete: (id) => { try { groups.delete(id); return true; } catch { return false; } },
		},
		models: {
			list: async (o) => (await describeModels(registry, o?.provider, (p, id) => configuration.isUnavailable(p, id)))
				.filter(m => m.available)
				.map(({ provider, id, name, reasoning, thinkingLevels, contextWindow, maxTokens, vision, configured }) => ({ provider, id, name, reasoning, thinkingLevels, contextWindow, maxTokens, vision, configured })),
			complete: async ({ signal, ...input }) => {
				const r = await llm.complete(input, signal);
				return { text: r.text, provider: r.provider, model: r.model, usage: { input: r.usage.input, output: r.usage.output, totalTokens: r.usage.totalTokens, cost: r.usage.cost } };
			},
		},
		// `terminals` is made below; extensions only reach it once loaded, after construction.
		terminals: {
			list: () => terminals.list(),
			get: (id) => (terminals.has(id) ? terminals.get(id) : undefined),
			create: (o = {}) => terminals.create(o),
			rename: (id, title) => {
				if (typeof title !== "string" || !title.trim() || title.length > 100) throw badRequest("title must be 1-100 characters");
				return terminals.rename(id, title);
			},
			write: (id, data) => {
				if (!terminals.has(id)) throw notFound("terminal");
				if (typeof data !== "string" || data.length > 64 * 1024) throw badRequest("data must be a string of at most 64 KB");
				terminals.write(id, data);
			},
			resize: (id, cols, rows) => {
				if (!terminals.has(id)) throw notFound("terminal");
				if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 1 || cols > 1000 || rows > 500) throw badRequest("cols 2-1000 and rows 1-500");
				terminals.resize(id, cols, rows);
			},
			close: (id) => {
				if (!terminals.has(id)) return false;
				terminals.kill(id);
				return true;
			},
		},
		notify: (source, n) => { notifications.send(source, { title: n.title.slice(0, 183), ...(n.body ? { body: n.body.slice(0, 300) } : {}), ...(n.kind ? { kind: n.kind } : {}), ...(n.sessionId ? { sessionId: n.sessionId } : {}), ...(n.key ? { key: n.key.slice(0, 160) } : {}) }); },
		sessions: {
			list: (o) => store.list({ limit: Math.min(o?.limit ?? 1000, 5000), before: o?.before, closed: o?.closed }).map(info),
			get: (id) => { const r = store.get(id); return r ? info(r) : undefined; },
			messages: (id, count = 10, o) => (o?.after !== undefined
				? store.messages(id, { after: o.after, limit: Math.min(200, Math.max(1, count)) })
				: store.lastMessages(id, Math.min(200, Math.max(1, count)))),
			send: async (id, text, mode) => {
				await sessions.send(id, { text, mode: mode ?? (sessions.isRunning(id) ? "follow_up" : "prompt") });
			},
			create: async (o = {}) => {
				const r = await sessions.create({ title: o.title, cwd: o.cwd, provider: o.provider, model: o.model, thinkingLevel: parseThinkingLevel(o.thinkingLevel), systemPrompt: o.systemPrompt, tools: o.tools }, o.parentId && store.get(o.parentId) ? o.parentId : null);
				return info(r);
			},
			update: (id, c) => info(sessions.update(id, { ...c, thinkingLevel: parseThinkingLevel(c.thinkingLevel) })),
			fork: async (id, o) => info(await sessions.fork(id, o?.atSeq, o?.title)),
			abort: (id) => sessions.abort(id),
			compact: async (id, instructions) => {
				const r = await sessions.compact(id, instructions);
				return { tokensBefore: r.tokensBefore, tokensAfter: r.context.tokens };
			},
			questions: (id) => questions.list(id).map((q) => ({ toolCallId: q.toolCallId, question: q.question, ...(q.options ? { options: q.options } : {}), requestedAt: q.requestedAt })),
			answer: (id, toolCallId, a) => questions.answer(id, toolCallId, Array.isArray(a) ? { answers: a } : { answer: a }) === "ok",
			delete: (id) => {
				if (!store.get(id) || busy(id)) return false;
				sessions.delete(id);
				return true;
			},
		},
		send: (id, text, mode) => sessions.send(id, { text, mode }),
		abort: (id) => sessions.abort(id),
		isRunning: (id) => sessions.isRunning(id),
		ask: (id, toolCallId, req, signal) => askQuestion(questions, id, toolCallId, req, signal),
	});
	const terminals = new TerminalManager(bus, {
		enabled: cfg.terminals !== false,
		defaultWorkdir: () => configuration.defaultWorkdir(),
		confineTo: cfg.restrictWorkspace ? cfg.workspaceRoot : undefined,
	});
	teardown.onClose(() => terminals.shutdown());
	teardown.onClose(() => configuration.close());
	// A group pane shows a session or a terminal; terminal ids carry their own prefix so the two never clash.
	// generate_image can be switched off like an extension tool, while an image model makes it exist at all.
	configuration.setSwitchableSource(() => [...TOGGLEABLE_TOOLS, MCP_SKILL_TOOL, ...extensions.switchableTools(), ...(imageModel.resolve() ? [IMAGE_TOOL] : [])]);
	const groups = new GroupManager(
		db,
		bus,
		(id) => (isTerminalId(id) ? terminals.has(id) : store.get(id) !== undefined),
		() => store.allNames(),
		(id) => !isTerminalId(id) && Boolean(store.get(id)?.scheduled),
		(id) => !isTerminalId(id) && Boolean(store.get(id)?.closed),
	);
	groups.evictWhere(isTerminalId);
	sessions.setGroupSource(() => groups.list().map((g) => ({ name: g.name, sessionIds: panesOf(g.layout).filter((id) => !isTerminalId(id)) })));
	sessions.setGroupOps(peerGroupOps(groups));
	// Voice input uploads the browser's own recording as multipart; the runtime's FormData parser reads it (no plugin).
	// Bun ignores keepAliveTimeout: sockets left by sleeping or vanished devices are closed here instead.
	const idleSockets = new IdleSockets();
	idleSockets.attach(server.server);
	server.addContentTypeParser("multipart/form-data", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
	server.setValidatorCompiler(validatorCompiler);
	server.setSerializerCompiler(makeSerializerCompiler(opts.strictResponses ?? false));
	const corsPolicy = createCorsPolicy(cfg.corsOrigins);
	if (corsPolicy.allowsAll) server.log.warn("PIPAYA_CORS_ORIGINS=* lets every web page call this server from a browser that holds a token; list exact origins instead");
	// Every request carries a bearer token, so a browser client asks first (OPTIONS) for each new URL: a whole extra round
	// trip on a slow link. `maxAge` lets it reuse the answer (Chromium caps it at 2h).
	await server.register(cors, { origin: (origin, cb) => cb(null, !origin || corsPolicy.allows(origin)), methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"], exposedHeaders: ["etag", "content-range", "x-pipaya-file-path"], maxAge: CORS_MAX_AGE_S });
	registerCompression(server);

	const authThrottle = new AuthThrottle();
	const delegatedDevices = new Map<string, string>();
	const internalCalls = new WeakSet<object>();

	const internalToken = `internal_${randomBytes(24).toString("hex")}`;
	server.addHook("onRequest", async (req) => {
		if (req.headers["x-pipaya-internal"] === internalToken) internalCalls.add(req.raw);
	});
	const auth = registerHttpHooks(server, {
		token: cfg.token,
		corsPolicy,
		idleSockets,
		deviceTokens,
		streamTickets,
		authThrottle,
		extensions,
		delegatedDevices,
	});
	const { deviceOf, publicAuthed, extensionCallerOf } = auth;
	const owner = (raw: object) => !deviceOf.has(raw) && !extensionCallerOf.has(raw);

	// `pi.api.request`: an extension calls the REST API in-process with the admin token (or delegated device/extension rights via `as`),
	// through the same hooks, schemas, body limits and handlers as a client's request. Streams never end, so they are refused.
	extensions.attachServer({
		request: async ({ extension, method, url, body, signal, asDevice, asExtension }) => {
			const rawPath = url.split("?")[0] ?? "";
			let decodedPath: string;
			let segDecodedPath: string;
			try {
				decodedPath = new URL(decodeURIComponent(rawPath), "http://pipaya.internal").pathname;
				segDecodedPath = rawPath
					.split("/")
					.map((s) => s.replace(/(?:%(?!2f|5c)[0-9a-f]{2})+/gi, (m) => decodeURIComponent(m)))
					.join("/");
			} catch {
				throw new Error(`invalid path "${rawPath}"`);
			}
			if (isStreamPath(rawPath) || isStreamPath(decodedPath) || isStreamPath(segDecodedPath)) {
				throw new Error(`${rawPath} is a stream; use pi.subscribe for events`);
			}
			server.log.info({ extension, method, url: redactUrl(url) }, "extension api request");
			let bearer = cfg.token;
			if (asDevice !== undefined) {
				bearer = `delegated_${randomBytes(24).toString("hex")}`;
				delegatedDevices.set(bearer, asDevice);
			}
			try {
				const res = await server.inject({
					method, url, signal: signal ?? AbortSignal.timeout(30_000),
					headers: {
						authorization: `Bearer ${bearer}`,
						"x-pipaya-automated": "1",
						...(asDevice === undefined && asExtension === undefined ? { "x-pipaya-internal": internalToken } : {}),
						...(asExtension !== undefined ? { [EXTENSION_CALLER_HEADER]: asExtension } : {}),
						...(body !== undefined ? { "content-type": "application/json" } : {}),
					},
					...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
				});
				const type = res.headers["content-type"];
				return { status: res.statusCode, contentType: typeof type === "string" ? type : undefined, body: res.body };
			} finally {
				if (asDevice !== undefined) delegatedDevices.delete(bearer);
			}
		},
		info: () => {
			// Before `listen` (tests, startup) the configured port; after, the one actually bound (port 0 picks a free one).
			const bound = server.server.address();
			const port = bound && typeof bound === "object" ? bound.port : cfg.port;
			return { port, host: cfg.host, urls: reachableUrls(cfg.host, port) };
		},
	});

	// ── core routes (meta, providers, sessions, events) ──
	const updater = new SelfUpdater({
		root: REPO_ROOT,
		serverDir: join(REPO_ROOT, "server"),
		running: () => sessions.runningCount,
		restart: restartSoon,
		onChange: (ev) => bus.publish(null, "server_update_changed", ev, { ephemeral: true }),
		log: (m) => server.log.warn(m),
		...opts.selfUpdate,
	});
	teardown.onClose(() => { updater.cancelPending(); });
	// Trigger a queued self-update as soon as the last running turn settles (microtask lets synchronous follow-up drain start first).
	bus.subscribe((e) => {
		if (e.type === "run_started") updater.onActivityChange();
		else if (e.type === "run_finished") queueMicrotask(() => updater.onActivityChange());
	});
	registerMetaRoutes(server, {
		hasTerminals: () => terminals.list().length > 0,
		startedAt,
		auth,
		deviceTokens,
		streamTickets,
		updater,
		sessions,
		bus,
		unread,
		extensions,
		configuration,
		registry,
		corsPolicy,
		acpOwnerNames: () => acpProfiles.ownerModelNames(),
	});
	registerSeedRoutes(server, { dataDir: cfg.dataDir, db, bus });
	const providerLogins = registerProviderRoutes(server, { db, registry, credentials, configuration, bus, extensionCallerOf, providerLimits });
	teardown.onClose(() => providerLogins.close());
	const sessionMedia = new SessionMedia(join(cfg.dataDir, "session-media"), (id) => store.get(id) !== undefined);
	registerSessionRoutes(server, {
		sessionMedia,
		sessions,
		store,
		unread,
		questions,
		credentials,
		configuration,
		compactionSettings,
		busy,
		corsPolicy,
		imageBodyLimit: IMAGE_BODY_LIMIT,
		deviceOf,
		extensionCallerOf,
		owner,
	});
	await registerExtensionHttpRoutes(server, extensions, (raw) => ({ device: deviceOf.get(raw) ?? null, authenticated: publicAuthed.has(raw) }));
	registerServerExtensionRoutes(
		server,
		extensions,
		(id) => store.get(id) !== undefined,
		join(cfg.dataDir, "extensions"),
		(cwd) => resolve(configuration.defaultWorkdir(), cwd?.trim() || "."),
		(raw) => {
			const dev = deviceOf.get(raw) ?? null;
			const extId = extensionCallerOf.get(raw);
			return { role: dev !== null ? "device" : "admin", device: dev, ...(extId ? { extension: extId } : {}) };
		},
		(raw) => internalCalls.has(raw),
	);
	registerNotificationRoutes(server, notifications, id => store.get(id) !== undefined, (raw) => deviceOf.get(raw) ?? null);
	registerConfigurationRoutes(server, configuration, bus, opts.home, providerLogins, owner);
	registerLlmRoutes(server, modelRoles, llm, bus);
	registerCompactionRoutes(server, compactionSettings, bus);
	const retention = new Retention(
		db,
		store,
		busy,
		(id) => sessions.delete(id),
		(m) => server.log.info(m),
		() => {
			try { maintainDb(db); } catch (e) { server.log.warn({ err: e }, "db maintenance after retention failed"); }
		},
	);
	registerRetentionRoutes(server, retention, bus);
	let bootWarmupDone = false;
	const scheduler = new Scheduler(db, { session: (id) => store.get(id), isRunning: (id) => sessions.isRunning(id), send: (id, { ownerTask, ...input }) => sessions.send(id, { ...input, ...(ownerTask ? { [ownerScheduledKey]: true as const } : {}) }) }, {
		deferRun: () => updater.isPending || !bootWarmupDone,
		onChange: (c) => bus.publish(null, "schedules_updated", c, { ephemeral: true }),
		log: (m) => server.log.info(m),
	});
	bus.subscribe((e) => { if (e.type === "session_deleted") scheduler.onSessionDeleted((e.data as { id: string }).id); });
	// the owner's own token, not a paired device's nor a sandboxed extension's (see the route's note)
	registerSchedulerRoutes(server, scheduler, owner);
	sessions.setScheduler(scheduler);
	const goals = new GoalManager(
		db,
		{
			session: (id) => store.get(id),
			isRunning: (id) => sessions.isRunning(id),
			tokens: (id) => nonCacheTokens(store.usage(id)),
			send: (id, input) => sessions.send(id, input),
			steer: (id, text) => {
				if (!sessions.isRunning(id)) return false;
				void sessions.send(id, { text, mode: "steer", origin: "goal" }).catch(() => {});
				return true;
			},
		},
		{
			deferContinue: () => updater.isPending,
			onChange: (c) => bus.publish(null, "goals_updated", c, { ephemeral: true }),
			log: (m) => server.log.info(m),
		},
	);
	goalActive = (id) => goals.isActive(id);
	bus.subscribe((e) => { if (e.type === "session_deleted") goals.onSessionDeleted((e.data as { id: string }).id); });
	registerGoalRoutes(server, goals);
	sessions.setGoals(goals);
	const readSidebar = (): SidebarValue => {
		const v = clientSettings.get("sidebar")?.value;
		return v && typeof v === "object" && !Array.isArray(v) ? (v as SidebarValue) : {};
	};
	const sidebarIcons = new SidebarIcons(db, configuration.images, {
		allowedDir: (d) => !cfg.restrictWorkspace || isInside(cfg.workspaceRoot, d),
		allowedFile: (real) => {
			if (!cfg.restrictWorkspace || isInside(cfg.workspaceRoot, real)) return true;
			try {
				return isInside(realpathSync(cfg.workspaceRoot), real);
			} catch {
				return false;
			}
		},
		projects: () => (readSidebar().projects ?? []).map((p) => p.id),
		onChange: () => {
			configuration.pruneIcons();
			bus.publish(null, "sidebar_icons_updated", {});
		},
	});
	configuration.otherImages = () => sidebarIcons.pictures();
	bus.subscribe((e) => { if (e.type === "client_settings_updated" && (e.data as { key?: string }).key === "sidebar") sidebarIcons.projectsChanged(); });
	registerSidebarIconRoutes(server, sidebarIcons);
	sessions.setSidebar({
		icons: sidebarIcons,
		read: readSidebar,
		write: (value) => {
			const res = clientSettings.put("sidebar", value, undefined);
			if (res.applied) bus.publish(null, "client_settings_updated", { key: "sidebar", updatedAt: res.updatedAt, origin: "agent" });
		},
	});
	const applySystem = registerSystemModelRoutes(
		server,
		systemModel,
		bus,
		() => sessions.describeAll(),
		(enabled) => sessions.syncFollowUpSuggestions(enabled),
	);
	registerFallbackModelRoutes(server, fallbackModel, bus);
	const itemIconSources = { dataDir: cfg.dataDir, home: opts.home, confineTo: cfg.restrictWorkspace ? cfg.workspaceRoot : undefined, config: configuration, skills, mcp };
	const itemIcons = new ItemIcons(itemIconSources, bus);
	sessions.serverSettings = settingsOps({ itemIcons, configuration, acpProfiles, systemModel, applySystem, fallbackModel, imageModel, modelRoles, compactionSettings, bus, guard, retention, scheduler, voice, failover: acpFailover, clientSettings, skills, home: opts.home });
	// Preferences each device keeps (theme, shortcuts, language, ...): an agent queues a change, the device applies it.
	const devicePrefs = new DevicePrefsStore(Date.now, (id) => notifications.liveness(id));
	registerDevicePrefsRoutes(server, devicePrefs, bus, (raw) => deviceOf.get(raw) ?? null,
		(id, caller) => notifications.canManageDevice(id, caller));
	sessions.setDevicePrefs({
		list: () => devicePrefs.list(),
		get: (id) => devicePrefs.get(id),
		request: (id, change, sessionId) => {
			const entry = devicePrefs.request(id, change, "agent", false, sessionId ? changes => {
				// The tool may have stopped waiting, or the session may already have been deleted.
				if (!store.get(sessionId)) return;
				bus.commit(() => {
					bus.publish(sessionId, "app_settings_changed", store.recordSettingsChange(sessionId, changes));
				});
			} : undefined);
			bus.publish(null, "device_prefs_requested", { deviceId: entry.deviceId, id: entry.id }, { ephemeral: true });
			return entry;
		},
		waitFor: (id, ms, signal) => devicePrefs.waitFor(id, ms, signal),
		describe: (id) => {
			const d = notifications.devices().find((x) => x.id === id);
			return d ? [d.name, d.os, d.app].filter(Boolean).join(" · ") || undefined : undefined;
		},
	});
	// Agent-CLI limits and model lists kept fresh in the background (acp/refresh.ts); apps hear of a changed limit live.
	const acpRefresher = new AcpRefresher({
		profiles: async () => {
			await Promise.race([acpProfiles.refreshStatus(), Bun.sleep(5_000)]);
			return acpProfiles.list().map((p) => {
				const v = acpProfiles.view(p, undefined, false);
				return { id: p.id, agent: p.agent, enabled: p.enabled, loggedIn: v.setup.loggedIn, fault: !!v.setup.fault, modelsFetchedAt: v.models.fetchedAt, modelsLoading: v.models.loading };
			});
		},
		refreshModels: (id) => { acpProfiles.refreshModels(id); },
		quotas: acpQuotas,
		updateTools: () => { void acpProfiles.tools.updateAgy(); },
	});
	acpQuotas.listen((profileId) => {
		// a reading with room again on every window brings a spent account back into automatic switching
		acpFailover.noteReading(profileId, acpQuotas.cached(profileId));
		bus.publish(null, "acp_usage_updated", { profileId }, { ephemeral: true });
	});
	acpFailover.listen(() => bus.publish(null, "configuration_updated", { scope: "acp" }));
	const runningAccounts = new Map<string, string>();
	bus.subscribe((e) => {
		if (!e.sessionId || (e.type !== "run_started" && e.type !== "run_finished" && e.type !== "session_updated")) return;
		const prev = runningAccounts.get(e.sessionId);
		if (!prev && e.type !== "run_started") return;
		const r = e.type === "run_finished" ? undefined : store.get(e.sessionId);
		const next = r && isAcpProvider(r.provider) && reportsQuotaWindows(r.provider) ? acpProfileOf(r.model) : undefined;
		if (next === prev) return;
		if (next) runningAccounts.set(e.sessionId, next); else runningAccounts.delete(e.sessionId);
		if (prev && ![...runningAccounts.values()].includes(prev)) acpRefresher.noteRun(prev, true);
		if (next) acpRefresher.noteRun(next, false);
	});
	acpRefresher.start();
	teardown.onClose(() => acpRefresher.stop());
	registerAcpRoutes(server, acpProfiles, acpLogins, bus, { extensionCallerOf, deviceOf }, acpQuotas, acpRefresher, acpFailover, (id) => sessions.restartAcpProfile(id));
	registerImageModelRoutes(server, imageModel, bus);
	// Realtime voice input: its own address and key (Settings > Voice), so any OpenAI-compatible Realtime server works.
	const realtimeTarget = async (rt: RealtimeSettingsValue): Promise<RealtimeTarget | { error: string }> => {
		const url = realtimeSocketOf(rt);
		if (!url) return { error: "set the Realtime API address" };
		const targetOrigin = voiceOriginOf(url);
		if (!targetOrigin) return { error: "set the Realtime API address" };
		let credential = (await credentials.read(VOICE_REALTIME_CREDENTIAL_ID)) as (import("@earendil-works/pi-ai").Credential & { origin?: string }) | undefined;
		if (credential?.type === "api_key" && credential.key && !credential.origin) {
			const savedOrigin = voiceOriginOf(realtimeSocketOf(voice.get().realtime));
			if (savedOrigin) {
				await credentials.modify(VOICE_REALTIME_CREDENTIAL_ID, async (cur) => {
					const c = cur as (import("@earendil-works/pi-ai").Credential & { origin?: string }) | undefined;
					if (c?.type !== "api_key" || !c.key || c.origin) return cur;
					return { ...c, origin: savedOrigin } as import("@earendil-works/pi-ai").Credential;
				});
				credential = (await credentials.read(VOICE_REALTIME_CREDENTIAL_ID)) as (import("@earendil-works/pi-ai").Credential & { origin?: string }) | undefined;
			} else {
				await credentials.deleteIf(VOICE_REALTIME_CREDENTIAL_ID, (c) => c?.type === "api_key" && !(c as { origin?: string }).origin);
				credential = (await credentials.read(VOICE_REALTIME_CREDENTIAL_ID)) as (import("@earendil-works/pi-ai").Credential & { origin?: string }) | undefined;
			}
		}
		const key = credential?.type === "api_key" && credential.key && credential.origin === targetOrigin ? credential.key : "";
		return { url, key };
	};
	registerVoiceRoutes(server, voice, credentials, bus, async (current, _key, signal) => {
		const target = await realtimeTarget(current.realtime);
		if ("error" in target) throw new HttpError(400, "not_configured", target.error);
		await probeRealtime(target, current.realtime, current.language, opts.realtimeConnect, signal);
	});
	registerFsRoutes(server, () => configuration.defaultWorkdir(), cfg.restrictWorkspace ? cfg.workspaceRoot : undefined);
	const sessionDirs = (id: string) => { const r = store.get(id); return r ? [...new Set([workDirOf(r), r.cwd])] : undefined; };
	void sessionMedia.sweepOrphans().catch(() => {});
	bus.subscribe((e) => {
		if (e.type === "message_end" && e.sessionId) {
			const { seq, message } = e.data as { seq: number; message?: { timestamp?: number } };
			const text = assistantMessageText(message);
			const dirs = text ? sessionDirs(e.sessionId) : undefined;
			if (text && dirs?.length) void sessionMedia.captureFromText(e.sessionId, dirs, text, `${seq}-${message?.timestamp ?? 0}`);
		} else if (e.type === "session_forked" && e.sessionId) {
			const from = (e.data as { from?: unknown })?.from;
			if (typeof from === "string" && from) void sessionMedia.fork(from, e.sessionId);
		} else if (e.type === "session_deleted") {
			const id = (e.data as { id?: unknown })?.id;
			if (typeof id === "string" && id) void sessionMedia.delete(id);
		}
	});
	registerFileRoutes(server, sessionDirs, (id, path, snapshot, dirs) => sessionMedia.resolve(id, path, snapshot, dirs));
	registerWorkspaceViewerRoutes(server, { dataDir: cfg.dataDir, store, isRewinding: (id) => sessions.isRewinding(id) });
	// A group the client named by default gets a better name from the system model, unless someone renamed it meanwhile.
	const groupNameAbort = new AbortController();
	const pendingGroupNames = new Set<Promise<void>>();
	teardown.onClose(async () => {
		groupNameAbort.abort();
		await Promise.allSettled([...pendingGroupNames]);
	});
	registerGroupRoutes(server, groups, (rec) => {
		autoNameGroup(rec, {
			systemModel,
			store,
			groups,
			signal: groupNameAbort.signal,
			track: (p) => {
				pendingGroupNames.add(p);
				void p.finally(() => pendingGroupNames.delete(p));
			},
		});
	});
	registerSkillRoutes(server, skills, bus);
	registerToolIconRoutes(server, { ...itemIconSources, extensions }, itemIcons);
	registerTemplateRoutes(server, () => configuration.defaultWorkdir(), bus, opts.home);
	registerGuardRoutes(server, guard, bus);
	registerMcpRoutes(server, mcp);
	registerAcpBridgeRoutes(server, acpBridge, sessions);
	registerExtensionSettingsRoutes(
		server,
		extensionSettings,
		bus,
		extensions,
		(raw) => internalCalls.has(raw),
		(raw) => deviceOf.get(raw) ?? null,
	);
	registerClientSettingsRoutes(server, clientSettings, bus);
	registerPairingRoutes(server, new Pairing((label) => deviceTokens.issue(label).token), deviceTokens);
	registerLocaleRoutes(server, new LocaleStore(cfg.dataDir), bus);
	/** Whoever opened a socket does something over it: a use of a paired device's access, or false when that has ended. */
	const touch = (raw: object) => { const device = deviceOf.get(raw); return !device || deviceTokens.touch(device); };
	await registerWebSocket(server, { bus, sessions, questions, owner, touch }, opts.websocket);
	registerTerminalRoutes(server, terminals, touch);
	registerAcpLegacyTtyRoutes(server, sessions);
	// Realtime voice input borrows a chat connection's address and key (the Realtime API lives next to its chat API).
	registerRealtimeVoice(server, voice, realtimeTarget, touch, opts.realtimeConnect);

	await extensions.load();
	mcp.start();
	// Skills, AGENTS.md and whatever extensions read from those folders live in plain files: tell open clients when they change on disk.
	const agentsWatch = new AgentsWatcher(bus, { home: opts.home, iconDir: join(cfg.dataDir, "icons"), workdirs: () => [configuration.defaultWorkdir(), ...store.workdirs().filter((w) => w.active > 0).map((w) => w.cwd), ...(readSidebar().pinnedDirs ?? []).filter((d) => typeof d === "string" && isAbsolute(d))] });
	agentsWatch.start();
	teardown.onClose(() => agentsWatch.stop());
	// The events table holds replay payloads, and closed sessions accumulate bulky inline toolResult images; prune both
	// and incrementally reclaim SQLite pages / truncate the WAL. Also at startup: a server restarted more often than the
	// 6 hour timer would otherwise never prune.
	let continuation: ReturnType<typeof setTimeout> | undefined;
	const drainStorage = (cutoff: number | undefined, reclaim: boolean) => {
		let moreImages = false;
		let morePages = false;
		if (cutoff !== undefined) {
			try {
				const slice = store.pruneClosedToolImages(cutoff);
				moreImages = slice.more;
				reclaim ||= slice.updated > 0;
			} catch (e) { server.log.warn({ err: e }, "pruning old closed tool images failed"); }
		}
		if (reclaim) {
			try {
				const result = maintainDb(db, { maxIncrementalPages: 4096, budgetMs: 40 });
				morePages = result.reclaimedPages > 0 && result.remainingPages > 0;
			} catch (e) { server.log.warn({ err: e }, "sqlite maintenance failed"); }
		}
		// Keep the cutoff fixed until the scan finishes; vacuum-only retries must not restart it.
		if (moreImages || morePages) {
			continuation = setTimeout(() => {
				continuation = undefined;
				drainStorage(moreImages ? cutoff : undefined, morePages);
			}, sessions.runningCount > 0 ? 2000 : 500);
			continuation.unref?.();
		}
	};
	const runMaintenance = () => {
		try { bus.prune(EVENT_RETENTION_MS); } catch (e) { server.log.warn({ err: e }, "pruning old events failed"); }
		try { deviceTokens.expireIdle(); } catch (e) { server.log.warn({ err: e }, "expiring idle devices failed"); }
		if (!continuation) drainStorage(Date.now() - CLOSED_TOOL_IMAGE_RETENTION_MS, true);
	};
	runMaintenance();
	const prune = setInterval(runMaintenance, 6 * 3600_000);
	prune.unref?.();
	// Manual deletes, rewinds and retention can free gigabytes between the six-hour sweeps.
	const reclaim = setInterval(() => {
		if (continuation) return;
		try {
			if (needsPageReclaim(db)) drainStorage(undefined, true);
		} catch (e) { server.log.warn({ err: e }, "checking sqlite free pages failed"); }
	}, 60_000);
	reclaim.unref?.();
	teardown.onClose(() => {
		clearInterval(reclaim);
		clearInterval(prune);
		if (continuation) clearTimeout(continuation);
	});

	// Schedule one-time conversion of legacy `auto_vacuum = NONE` DBs AFTER startup pruning and AFTER listen(),
	// only while idle, so large DBs never block startup or trip the desktop sidecar's 20 s connect timeout.
	if (cfg.dbPath !== ":memory:") {
		const vacuumTimer = setTimeout(() => {
			if (sessions.runningCount > 0) return;
			try {
				convertToIncrementalAutoVacuum(db, cfg.dbPath, {
					force: process.env.PIPAYA_DB_VACUUM === "1",
					onLog: (m) => server.log.info(m),
				});
			} catch (e) {
				server.log.warn({ err: e }, "incremental auto_vacuum conversion failed");
			}
		}, 2000);
		vacuumTimer.unref?.();
		teardown.onClose(() => clearTimeout(vacuumTimer));
	}
	// Pause any goals left `active` across a restart, self-update or crash before finalizing interrupted runs:
	// no continuation loop survives process restart, so pause explicitly (requiring manual resume) instead of
	// leaving a stalled `active` badge or suppressing unread/failed marks.
	goals.recoverOnBoot();
	// Finalize any runs left active by a previous crash / SIGKILL / sudden reboot before scheduled tasks or clients act on them.
	sessions.recoverInterruptedRuns();
	teardown.onClose(() => goals.stop());
	// The shared catalog is independent of the user-curated API connection lists.
	void configuration.refreshCatalog();
	// Wait briefly (up to 5 s) for initial MCP connections before firing overdue scheduled tasks at boot.
	let warmupTimer: ReturnType<typeof setTimeout> | undefined;
	const finishWarmup = () => {
		if (bootWarmupDone) return;
		bootWarmupDone = true;
		if (warmupTimer) { clearTimeout(warmupTimer); warmupTimer = undefined; }
		scheduler.nudge();
	};
	warmupTimer = setTimeout(finishWarmup, 5_000);
	warmupTimer.unref?.();
	teardown.onClose(() => { if (warmupTimer) { clearTimeout(warmupTimer); warmupTimer = undefined; } });
	void mcp.waitInitial().then(finishWarmup, finishWarmup);
	scheduler.start();
	teardown.onClose(() => scheduler.stop());
	retention.start();
	teardown.onClose(() => retention.stop());
	idleSockets.start();
	teardown.onClose(() => idleSockets.stop());
	return { server, sessions, bus, close: () => teardown.close() };
}
