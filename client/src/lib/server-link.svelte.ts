import { untrack } from "svelte";
import { Api, ApiError, errorText, type EventSubscription, isUnsupportedRoute } from "./api";
import type { RepoInfo } from "./projects";
import type { SidebarIcon, SidebarIconMap } from "@shared/sidebar-icons";
import { workDir } from "./nav";
import { compat, isClientTooOld, type ServerVersions } from "./protocol";
import { t } from "./i18n";
import { cliFaults, settingsProblems, type CliFault, type SettingsProblem } from "./settings-problems";
import { emptyLinkData, reportedRunStart, type LinkData } from "./server-link-model";
import { LONG_AWAY_MS, nativeBackground } from "./store/wake";
import { fingerprint, readListCache, readShape, toCache, writeListCache } from "./list-cache";
import type { Server } from "./store-model";
import { accountNamedModels, launchChoices, launchProfileOf, type LaunchProfile } from "./session-launch";
import type { TerminalInfo, TerminalSupport } from "./terminal";
import type {
	ActivityInfo, CompactionSettings, CustomProvider, EndpointDefault, DefaultModelSelection, FallbackModelSettings, SystemModelSettings, Group, ModelInfo, PipayaEvent, ProviderInfo, Session, ToolInfo, ToolsInfo, WorkdirInfo, WorkspaceInfo,
} from "./types";

export type NetState = "idle" | "connecting" | "online" | "offline" | "unauthorized" | "incompatible";

export interface LinkHooks {
	/** Mobile WebViews can freeze both sockets and their deadlines while hidden. */
	mobile?: boolean;
	/** Fetch live-only state for visible chats before filling the connection pool with background reads. */
	catchUpChats?(link: ServerLink): void;
	/** A verified catalog arrived independently of the session snapshot. */
	catalog?(link: ServerLink): void;
	/** An event arrived on this server's stream. */
	event(link: ServerLink, e: PipayaEvent, silent: boolean): void;
	/**
	 * Sessions are loaded and the stream is open. The catalog may still be loading. `warm` is true for a reconnect that only had to catch up: the
	 * lists were already there and the events since the last cursor were replayed, so nothing has to be reloaded.
	 */
	ready(link: ServerLink, warm: boolean, reset?: boolean): void;
	/** Rows per top-level entry as the sidebar draws this server (the app owns that order), kept with the cached lists. */
	shape?(link: ServerLink): number[];
	/** Extra folder paths kept visible in the sidebar (e.g. pinned folders with no open sessions or terminals). */
	extraPaths?(link: ServerLink): readonly string[];
}

/** How long a change to the lists waits before they are written to the cache. */
const SAVE_DELAY_MS = 2000;

/** How long the initial sidebar lists may take before the attempt counts as a network failure (and is retried). */
const LISTS_TIMEOUT_MS = 25_000;

/** How long the model/provider catalog may take after the sidebar lists have loaded. */
const CATALOG_TIMEOUT_MS = 25_000;

/** How long `/health` may take during sync before counting as unreachable (allows high-latency / relayed links). */
const HEALTH_SYNC_TIMEOUT_MS = 8_000;

/** How long `/health` may take after a failed user action. */
const HEALTH_PROBE_TIMEOUT_MS = 6_000;

/** Allow a CORS preflight and a slow relay. This check never gates user actions. */
const STREAM_PROBE_TIMEOUT_MS = 2_500;

/** On a phone, give a live stream a quick round trip before replacing it on wake. */
const WAKE_PROBE_MS = 400;
const OPEN_GRACE_MS = 1_500;
const WAKE_RETRY_MS = 200;

/** How long reading one unlisted session may take: a notice about it waits for this. */
const SESSION_LOOKUP_MS = 4_000;

/**
 * Longest wait between two tries at a server that does not answer. A tailnet that comes back (VPN reconnected, phone off
 * the lift) fires no browser event, so this is how long the app may stay offline after the server is reachable again.
 * Offline retries check `/health` alone before fanning out, so waiting up to 10 s stays responsive without flooding.
 */
const MAX_RETRY_MS = 10_000;

/**
 * How long a reopened stream must stay up before backoff resets. Without this, a stream that opens (200) and drops
 * immediately during replay resets `retryDelay` to 1 s every time and flickers online/offline once per second forever.
 */
const STABLE_STREAM_MS = 5_000;

/** Consecutive reopen failures before falling back to a full sync (which advances the cursor past a broken replay). */
const MAX_REOPEN_FAILS = 2;

function optionalConfiguration(e: unknown): null {
	if (isUnsupportedRoute(e)) return null;
	throw e;
}

function withDeadline<T>(p: Promise<T>, ms: number, fail: () => Error): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(fail()), ms);
		p.then(
			(v) => (clearTimeout(timer), resolve(v)),
			(e) => (clearTimeout(timer), reject(e)),
		);
	});
}

/**
 * One server, kept live for as long as the app runs: its lists, models and what each session is doing, read first-hand
 * and updated by its own event stream. Every saved server has one, so none of them is "the" open server: the app only
 * decides which link its conversation view is on.
 */
export class ServerLink {
	readonly api: Api;
	net = $state<NetState>("connecting");
	netError = $state("");
	itemIconsTick = $state(0);
	/** What the server said about its version on connect (`/health`), or null before that. */
	versions = $state<ServerVersions | null>(null);
	/** Session snapshot available, independently of the model catalog. */
	loaded = $state(false);
	/** The sidebar lists are no longer just cached placeholders. */
	listed = $state(false);
	/** True when the last `listSessions` response returned every active session (`!hasMore`). */
	sessionsComplete = false;
	/**
	 * The lists on screen are the ones this device kept from its last visit (see list-cache), not read from the server yet:
	 * the sidebar draws them at once and marks them as waiting, and nothing that acts on a session trusts them.
	 */
	cached = $state(false);
	/** Rows per top-level entry at the last visit, for a skeleton of the right height when the copy itself cannot be shown. */
	readonly shape: number[] | null;
	data = $state<LinkData>(emptyLinkData());
	/**
	 * The listed sessions by id, rebuilt only when the list changes. Every badge in the sidebar, rail and tab bar looks its
	 * session up, and a `find` per badge turned each list change into (rows x rows) comparisons.
	 */
	sessionById: Map<string, Session> = $derived(new Map(this.data.sessions.map((x) => [x.id, x] as const)));
	/** Recently closed sessions by id, for read-only `@mention` quick-look and hover previews. */
	closedSessionById: Map<string, Session> = $derived(new Map(this.data.closedSessions.map((x) => [x.id, x] as const)));
	/**
	 * The git repository of each listed folder (null: not in one), so the sidebar can put a repository's worktrees under one
	 * project. Asked for folders not seen yet; empty on a server from before projects (every folder then stands alone).
	 */
	repos = $state<Record<string, RepoInfo | null>>({});
	private launchProfiles = $state<LaunchProfile[]>([]);
	/** The catalog as the server sent it. */
	private rawModels = $state<ModelInfo[]>([]);
	/** The catalog with each agent CLI account named after its account ("<CLI> - me@x.com"), never its internal id. */
	get models(): ModelInfo[] { return this.namedModels; }
	set models(models: ModelInfo[]) { this.publishModels(++this.modelRead, models); }
	private modelRead = 0;
	private publishedRead = 0;
	private publishedCatalog = 0;
	/** Keep cached labels on failure, but don't use an unverified catalog to validate a saved choice. */
	catalogStale = $state(false);
	private catalogRetry?: ReturnType<typeof setTimeout>;
	private catalogAttempt?: AbortController;
	private catalogStatusRead = 0;
	// A settings refresh omits tools, so it cannot finish the first full read after a snapshot.
	private needsFullCatalog = false;
	get catalogReady(): boolean { return this.loaded && !this.catalogStale && !this.stopped && this.net !== "unauthorized" && this.net !== "incompatible"; }

	async waitForCatalog(ms = 4_000, signal?: AbortSignal): Promise<boolean> {
		const end = Date.now() + ms;
		while (!signal?.aborted && !this.catalogReady && !this.stopped && this.net !== "unauthorized" && this.net !== "incompatible" && Date.now() < end) {
			await new Promise(resolve => setTimeout(resolve, 50));
		}
		return !signal?.aborted && this.catalogReady;
	}

	private catalogStatus(read: number, stale: boolean) {
		if (read < this.catalogStatusRead) return;
		this.catalogStatusRead = read;
		this.catalogStale = stale;
	}
	// Newest successful request wins, regardless of completion order or which picker started it.
	private publishModels(read: number, models: ModelInfo[]) {
		if (read <= this.publishedRead) return;
		this.publishedRead = read;
		this.rawModels = models;
	}
	private namedModels = $derived(accountNamedModels(this.rawModels, this.launchProfiles));
	/** Models indexed by `provider\0id` so badges and the graph view do not scan the catalog per session. */
	modelByKey: Map<string, ModelInfo> = $derived(new Map(this.models.map((m) => [`${m.provider}\u0000${m.id}`, m] as const)));
	providers = $state<ProviderInfo[]>([]);
	private launchProfilesRequest: Promise<void> | undefined;
	// Keep the labels visible while refreshing, but don't launch on an account settings just invalidated.
	private invalidatedProfiles = false;
	get launchProfilesInvalidated(): boolean { return this.invalidatedProfiles; }
	launchChoices = $derived(launchChoices(this.models, this.providers, this.launchProfiles));
	/** Each agent CLI's display name by its model-list provider (`acp-<agent>`), as the server names it. */
	agentNames: Map<string, string> = $derived(new Map(this.launchProfiles.map((p) => [p.provider, p.agentName] as const)));

	/** Only keep the display name, id and launch status; never cache other account or login metadata here. */
	refreshLaunchProfiles(replace = false): Promise<void> {
		if (this.launchProfilesRequest && !replace) return this.launchProfilesRequest;
		if (!this.rawModels.some((m) => m.api === "acp") && !replace) return Promise.resolve();
		this.invalidatedProfiles = replace;
		const req = this.boundedApi(6_000).acpProfiles().then(({ profiles }) => {
			if (this.launchProfilesRequest !== req || this.stopped) return;
			this.launchProfiles = profiles.map(launchProfileOf);
		}).catch(() => {
			if (this.launchProfilesRequest === req && !this.stopped) this.launchProfiles = [];
		}).finally(() => {
			if (this.launchProfilesRequest === req) {
				this.launchProfilesRequest = undefined;
				this.invalidatedProfiles = false;
			}
		});
		return this.launchProfilesRequest = req;
	}

	/** Switched-on agent CLI accounts whose CLI failed to start or died when last used (the settings flag them). */
	cliFaults: CliFault[] = $derived(cliFaults(this.launchProfiles));

	get loadingLaunchProfiles(): boolean { return !!this.launchProfilesRequest; }

	/** Follow refreshes superseded by ACP changes, without letting an event storm block launching indefinitely. */
	async waitForLaunchProfiles(): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), 6_000); });
		try {
			while (this.launchProfilesRequest && !this.stopped) {
				if (!(await Promise.race([this.launchProfilesRequest.then(() => true), deadline]))) break;
			}
		} finally { clearTimeout(timer); }
	}

	/** Bound the wait for the first session list, independently of model availability. */
	async waitForLoaded(ms = 4_000): Promise<boolean> {
		const end = Date.now() + ms;
		while (!this.loaded && !this.stopped && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 50));
		return this.loaded;
	}

	/** Providers indexed by id for O(1) name and endpoint lookups. */
	providerById: Map<string, ProviderInfo> = $derived(new Map(this.providers.map((p) => [p.id, p] as const)));
	tools = $state<ToolInfo[]>([]);
	workspace = $state<WorkspaceInfo | null>(null);
	workdirInfo = $state<WorkdirInfo | null>(null);
	toolsInfo = $state<ToolsInfo | null>(null);
	endpointDefaults = $state<EndpointDefault[] | undefined>(undefined);
	serverDefault = $state<DefaultModelSelection | null>(null);
	/** The connections the owner added (address, API format, key), from `/configuration`; empty on a server without it. */
	customProviders = $state<CustomProvider[]>([]);
	/** Custom connections indexed by id for O(1) endpoint lookups. */
	customProviderById: Map<string, CustomProvider> = $derived(new Map(this.customProviders.map((p) => [p.id, p] as const)));
	terminalSupport = $state<TerminalSupport | null>(null);
	/** Icons chosen for this server's projects and folders; null until read, and on a server without them. */
	sidebarIcons = $state.raw<SidebarIconMap | null>(null);
	private iconsRead = 0;
	/** Moves when folders' own icon files may have changed: files under `.agents` did, or the stream reconnected. */
	folderIconsTick = $state(0);
	/** The compaction, system and fallback models, kept to flag the ones that stopped working (see settings-problems). */
	compaction = $state<CompactionSettings | null>(null);
	systemModel = $state<SystemModelSettings | null>(null);
	fallbackModel = $state<FallbackModelSettings | null>(null);
	/** Settings of this server that no longer work. Empty until the lists were read. */
	problems: SettingsProblem[] = $derived(
		this.catalogReady ? settingsProblems({ defaults: this.serverDefault, compaction: this.compaction, system: this.systemModel, fallback: this.fallbackModel, models: this.models, providers: this.providers }) : [],
	);

	private unsubscribe: EventSubscription | null = null;
	private retryTimer: ReturnType<typeof setTimeout> | undefined;
	private stableTimer: ReturnType<typeof setTimeout> | undefined;
	private retryDelay = 1000;
	private reopenFails = 0;
	/** Cancels the requests of the sync in progress. */
	private attempt: AbortController | null = null;
	private initialSync?: { started: number; ready: Promise<void> };
	private token = 0;
	private stopped = false;
	private probing = false;
	private verifying?: { stream: EventSubscription; signal: AbortSignal };
	/** A transport handshake in progress, or a dropped stream waiting for a warm retry. */
	private openingAt?: number;
	private warmRetry = false;
	private offlineTimer?: ReturnType<typeof setTimeout>;
	/** The newest event id that reached `hooks.event`: where a reopened stream resumes from. */
	private cursor = 0;
	private lastContact = Date.now();
	private resetting = false;

	private resetReplay(token: number): void {
		if (token !== this.token || this.stopped) return;
		this.resetting = true;
		void this.sync();
	}

	/** Bound this link's API to a deadline (falls back cleanly for test doubles without `scoped`). */
	private boundedApi(ms: number): Api {
		return typeof this.api.scoped === "function" ? this.api.scoped(AbortSignal.timeout(ms)) : this.api;
	}

	constructor(
		readonly server: Server,
		private readonly hooks: LinkHooks,
	) {
		this.api = new Api({ baseUrl: server.baseUrl, token: server.token });
		this.shape = readShape(server.id);
		const c = readListCache(server.id, this.fp);
		if (c) {
			this.data = { ...emptyLinkData(), sessions: c.sessions, groups: c.groups, terminals: c.terminals };
			if (c.workspace) this.workspace = { ...c.workspace, workdirs: [] };
			if (c.repos) this.repos = c.repos;
			this.cached = true;
		}
	}

	private get fp(): string {
		return fingerprint(this.server.baseUrl, this.server.token);
	}

	private saveTimer: ReturnType<typeof setTimeout> | undefined;
	/** Follows the lists (whoever writes them: a read, an event, an action of this device) and keeps them for next time. */
	private stopSaving: (() => void) | null = null;
	private followLists(): void {
		if (this.stopSaving) return;
		this.stopSaving = $effect.root(() => {
			$effect(() => {
				// read what is stored, so any change to it (not to activity) schedules a write
				void this.data.sessions.length, this.data.sessions.map((s) => s.title + workDir(s) + s.updatedAt), this.data.groups.map((g) => g.updatedAt), this.data.terminals.length, this.hooks.extraPaths?.(this)?.join("\0"), this.repos;
				this.saveLists();
			});
			$effect(() => {
				// A full sync refreshes every path on stream open; don't compete with the handshake.
				if (!this.online) return;
				const paths = this.listedPaths();
				untrack(() => void this.lookUpRepos(paths));
			});
		});
	}

	/** True once `sync()` moved `this.cursor` ahead and no stream `onOpen` has yet delivered `ready(this, false)` for that snapshot. */
	private needsFullReady = false;
	/** Set once the server said it cannot tell repositories apart (an older build): reset on full reconnect so upgrades recover. */
	private reposUnsupported = false;
	/** Incremented on each full reconnect/stop so stale responses from an earlier generation cannot clobber capability flags. */
	private reposGen = 0;
	/** Folders asked about and not answered yet, so a burst of list changes asks once per folder. */
	private reposAsked = new Set<string>();
	/** Paths for which a forced `refreshRepos` arrived while a lookup was already in flight. */
	private reposPendingRefresh = new Set<string>();
	private listedPaths(): string[] {
		const paths: string[] = [];
		for (const s of this.data.sessions) {
			const wd = workDir(s);
			if (wd) paths.push(wd);
			// Resolve the sidebar home independently of the working folder badge.
			if (s.cwd && s.cwd !== wd) paths.push(s.cwd);
		}
		for (const t of this.data.terminals) if (t.cwd) paths.push(t.cwd);
		for (const p of this.hooks.extraPaths?.(this) ?? []) if (p) paths.push(p);
		return [...new Set(paths)];
	}

	/** Re-read git repo/branch metadata for specific paths (or every listed folder). */
	refreshRepos(paths?: string[]): void {
		const target = (paths && paths.length > 0 ? paths : this.listedPaths()).filter(Boolean);
		if (target.length > 0) void this.lookUpRepos(target, true);
	}

	/**
	 * Look up the repository of the folders not known yet (`all`: every listed folder again, as after a (re)connect, since
	 * a branch may have been switched meanwhile). Batches to <=500 paths to stay within `/fs/repos`'s schema cap.
	 */
	private async lookUpRepos(paths: string[], all = false): Promise<void> {
		if (this.reposUnsupported || this.stopped) return;
		const gen = this.reposGen;
		const known = this.repos;
		const uniq = [...new Set(paths)].filter(Boolean);
		if (all) {
			for (const p of uniq) if (this.reposAsked.has(p)) this.reposPendingRefresh.add(p);
		}
		const ask = uniq.filter((p) => (all || !(p in known)) && !this.reposAsked.has(p));
		if (!ask.length) return;
		for (const p of ask) this.reposAsked.add(p);
		try {
			const MAX_BATCH = 500;
			for (let i = 0; i < ask.length; i += MAX_BATCH) {
				if (this.reposUnsupported || this.stopped || this.reposGen !== gen) return;
				const batch = ask.slice(i, i + MAX_BATCH);
				const r = await this.boundedApi(10_000).repos(batch);
				if (this.stopped || this.reposGen !== gen) return;
				const next = { ...this.repos };
				let changed = false;
				for (const p of batch) {
					const val = r.repos[p] ?? null;
					const prev = next[p];
					if (
						!(p in next) ||
						prev?.root !== val?.root ||
						prev?.top !== val?.top ||
						prev?.branch !== val?.branch ||
						prev?.main !== val?.main ||
						prev?.bare !== val?.bare ||
						(prev === null) !== (val === null)
					) {
						next[p] = val;
						changed = true;
					}
				}
				if (changed) this.repos = next;
			}
		} catch (e) {
			if (this.reposGen === gen && isUnsupportedRoute(e)) this.reposUnsupported = true;
		} finally {
			if (this.reposGen === gen) {
				const retry: string[] = [];
				for (const p of ask) {
					this.reposAsked.delete(p);
					if (this.reposPendingRefresh.delete(p)) retry.push(p);
				}
				if (retry.length && !this.stopped && !this.reposUnsupported) void this.lookUpRepos(retry, true);
			}
		}
	}

	/** Keep the lists for the next cold start; a burst of events (a run renaming, a group forming) is written once. */
	private saveLists(): void {
		if (!this.listed || this.stopped) return;
		clearTimeout(this.saveTimer);
		this.saveTimer = setTimeout(() => {
			if (this.listed && !this.stopped) writeListCache(this.id, toCache(this.fp, this.data, this.workspace, Date.now(), this.hooks.shape?.(this), this.repos, this.hooks.extraPaths?.(this)));
		}, SAVE_DELAY_MS);
	}

	get id(): string {
		return this.server.id;
	}

	get conn(): { baseUrl: string; token: string } {
		return { baseUrl: this.server.baseUrl, token: this.server.token };
	}

	/** Can its lists be trusted to be current (the stream is open)? */
	get online(): boolean {
		return this.net === "online";
	}

	start(): void {
		this.stopped = false;
		void this.sync();
	}

	// start(), selecting the saved server and the first pageshow can all request the same snapshot.
	// Share it through the first SSE handshake. Manual sync() and a stale wake still replace it.
	ensureConnected(): Promise<void> {
		const initial = this.initialSync;
		if (initial && this.net === "connecting" && Date.now() - initial.started < LONG_AWAY_MS) return initial.ready;
		return this.sync();
	}

	stop(): void {
		this.stopped = true;
		this.cancelCatalog();
		this.iconsRead++;
		this.initialSync = undefined;
		this.reposGen++;
		this.reposAsked.clear();
		this.reposPendingRefresh.clear();
		this.probing = false;
		this.verifying = undefined;
		clearTimeout(this.offlineTimer);
		this.openingAt = undefined;
		this.warmRetry = false;
		this.token++;
		this.attempt?.abort();
		this.disarmStable();
		clearTimeout(this.retryTimer);
		clearTimeout(this.saveTimer);
		this.stopSaving?.();
		this.stopSaving = null;
		this.unsubscribe?.();
		this.unsubscribe = null;
	}

	/**
	 * A user action failed with a network error while this link still claimed to be online (half-open socket / dropped
	 * tailnet): verify quickly with `/health` and kick off a reconnect if the server is no longer answering.
	 */
	async probe(): Promise<void> {
		if (this.stopped || !this.online || this.probing) return;
		this.probing = true;
		const token = this.token;
		try {
			await this.api.health(AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS));
		} catch {
			if (token === this.token && !this.stopped && this.online) {
				this.net = "offline";
				void this.sync();
			}
		} finally {
			this.probing = false;
		}
	}

	private armStable(token: number, onStable?: () => void): void {
		clearTimeout(this.stableTimer);
		this.stableTimer = setTimeout(() => {
			this.stableTimer = undefined;
			if (token !== this.token || this.stopped || this.net !== "online") return;
			this.retryDelay = 1000;
			this.reopenFails = 0;
			onStable?.();
		}, STABLE_STREAM_MS);
	}

	private disarmStable(): void {
		clearTimeout(this.stableTimer);
		this.stableTimer = undefined;
	}

	/**
	 * Try again after a failure. A stream that dropped only needs its stream back (the replay covers the gap), so once the
	 * lists are loaded a retry reopens the stream instead of reading everything again and rebuilding the open transcript.
	 * If reopening fails repeatedly or dies right after opening, fall back to a full sync so the cursor moves past the gap.
	 */
	private scheduleRetry(quick = false): void {
		clearTimeout(this.retryTimer);
		if (this.stopped) return;
		const useSync = this.resetting || !this.loaded || this.reopenFails >= MAX_REOPEN_FAILS;
		this.warmRetry = !useSync;
		if (useSync) this.reopenFails = 0;
		// Don't exhaust warm retries on a suspended radio and turn a simple return into a full catalog reload.
		// watchWake restarts the pending retry immediately when the WebView becomes visible.
		if (this.mobileHidden()) return;
		const delay = quick && !useSync ? WAKE_RETRY_MS : this.retryDelay;
		// Spread concurrent retries across saved servers / clients with ±20% jitter (keep short test delays exact).
		const wait = delay >= 500 ? Math.round(delay * (0.8 + Math.random() * 0.4)) : delay;
		this.retryTimer = setTimeout(() => {
			if (!this.mobileHidden()) void (useSync ? this.sync(true) : this.reopen());
		}, wait);
		this.retryDelay = Math.min(this.retryDelay * 2, MAX_RETRY_MS);
	}

	private mobileHidden(): boolean {
		return !!this.hooks.mobile && (nativeBackground() || (typeof document !== "undefined" && document.hidden === true));
	}

	private streamDropped(stable: boolean, reopening?: { opened: boolean; fastRetry: boolean }): void {
		this.disarmStable();
		clearTimeout(this.offlineTimer);
		this.openingAt = undefined;
		// A WebView can deliver a suspended socket's error just after the wake probe started,
		// before even the five-second stability timer has been allowed to fire.
		const droppedOnWake = this.hooks.mobile && this.verifying?.stream === this.unsubscribe;
		this.unsubscribe = null; // Api already closed the failed transport
		if (!this.mobileHidden()) {
			if (stable || droppedOnWake) {
				this.reopen(this.hooks.mobile);
				return;
			}
			// An immediate replay cutoff needs a new snapshot, but a background socket loss isn't a bad replay.
			if (reopening?.opened) this.reopenFails = MAX_REOPEN_FAILS;
			else if (reopening) this.reopenFails++;
		}
		this.net = "offline";
		this.scheduleRetry(reopening?.fastRetry && !reopening.opened);
	}

	/** Verify the existing SSE path without closing it. A long mobile suspension can lose
	 * live-only unread marks even if the transport still answers; no new ticket is needed. */
	async resume(longAway: boolean, networkRestored = false, returning = false): Promise<void> {
		if (this.stopped || this.mobileHidden()) return;
		const mobile = !!this.hooks.mobile;
		const foreground = mobile && returning;
		// Share a new ticket across focus/pageshow, but never wait for a request frozen on a previous trip.
		if (!networkRestored && !foreground && this.openingAt !== undefined &&
			Date.now() - this.openingAt < (mobile ? OPEN_GRACE_MS : LONG_AWAY_MS)) return;
		// The snapshot may already be complete, with just its first EventSource still pending.
		if (mobile && (returning || networkRestored) && this.needsFullReady && this.unsubscribe && this.openingAt === undefined) {
			this.reopen(true);
			return;
		}
		if (!this.online && !this.warmRetry && this.openingAt === undefined) {
			return networkRestored || foreground ? this.sync() : this.ensureConnected();
		}
		if (this.online && !networkRestored && this.openingAt === undefined) {
			const stream = this.unsubscribe;
			if (!stream) return foreground ? this.sync() : undefined; // manual snapshot in progress
			if (stream.verify) {
				if (!foreground && this.verifying?.stream === stream) return;
				const probe = { stream, signal: AbortSignal.timeout(mobile ? WAKE_PROBE_MS : STREAM_PROBE_TIMEOUT_MS) };
				this.verifying = probe;
				const live = await stream.verify(probe.signal).catch(() => false);
				if (this.verifying !== probe) return;
				this.verifying = undefined;
				if (this.stopped || this.mobileHidden() || !this.online || this.unsubscribe !== stream) return;
				if (live) {
					this.lastContact = Date.now();
					if (foreground && longAway) await this.refreshActivity();
					return;
				}
			} else if (!foreground && !longAway && this.stableTimer !== undefined) {
				// The initial stream_id can land just after onopen, including on the first pageshow.
				return;
			}
		}
		// Changed network, failed probe, or a server too old to verify the socket: replay from the last delivered id.
		this.retryDelay = 1000;
		this.reopenFails = 0;
		this.reopen(mobile);
	}

	private applyActivity(activity: ActivityInfo, changed: Set<string>, raced: boolean): void {
		const { running, runStartedAt, awaiting, unread, failed } = activityMaps(activity);
		const d = this.data;
		for (const id of changed) {
			if (d.unread[id]) unread[id] = true;
			else delete unread[id];
			if (d.failed[id]) failed[id] = true;
			else delete failed[id];
		}
		if (!sameMap(d.unread, unread)) d.unread = unread;
		if (!sameMap(d.failed, failed)) d.failed = failed;
		if (raced) return;
		// Written one field at a time: a whole new object re-renders every badge that reads the lists.
		if (!sameMap(d.running, running)) d.running = running;
		for (const id of Object.keys(d.compacting)) if (!running[id]) delete d.compacting[id];
		// A gap in the stream may cover a new run or a standalone compaction. Never carry a stale clock across it.
		for (const id of Object.keys(d.tool)) {
			// A start event's publication time can be slightly later than its run's snapshot timestamp.
			if (!running[id] || (runStartedAt[id] ?? 0) > (d.runStartedAt[id] ?? 0)) delete d.tool[id];
		}
		if (!sameMap(d.runStartedAt, runStartedAt)) d.runStartedAt = runStartedAt;
		if (!sameMap(d.awaiting, awaiting)) d.awaiting = awaiting;
	}

	// Only live session_unread (or removal) changes marks. Replay of runs and questions
	// must not invalidate the marks of every other session in a recovery snapshot.
	private readonly markReads = new Set<Set<string>>();
	private activityRevision = 0;
	/** Invalidates the on-demand work-status list, even when a watched failure has no unread mark. */
	continuationRevision = $state(0);
	private terminalRevision = 0;

	/** Reads of sessions the lists do not hold, by id; a deletion drops its entry so a late reply cannot bring the row back. */
	private lookups = new Map<string, Promise<"found" | "gone" | "unknown">>();

	private knows(id: string): boolean {
		return this.sessionById.has(id) || this.closedSessionById.has(id);
	}

	/**
	 * Make sure the lists hold session `id`, reading it when they do not: only the newest open sessions are listed, and one
	 * created between the list read and the event cursor is in neither. "gone" = deleted, "unknown" = could not be read.
	 */
	findSession(id: string): Promise<"found" | "gone" | "unknown"> {
		if (this.knows(id)) return Promise.resolve("found");
		const pending = this.lookups.get(id);
		if (pending) return pending;
		const lookup: Promise<"found" | "gone" | "unknown"> = this.boundedApi(SESSION_LOOKUP_MS).getSession(id).then((detail) => {
			if (this.stopped) return "unknown";
			if (this.knows(id)) return "found"; // an event or a sync brought it meanwhile, and is newer
			if (this.lookups.get(id) !== lookup) return "gone";
			const { status: _status, usage: _usage, context: _context, compaction: _compaction, chat: _chat, ...session } = detail;
			if (session.closed) this.data.closedSessions.unshift(session);
			else this.data.sessions.unshift(session);
			return "found";
		}).catch((e) => (e instanceof ApiError && e.status === 404 ? "gone" as const : "unknown" as const)).finally(() => {
			if (this.lookups.get(id) === lookup) this.lookups.delete(id);
		});
		this.lookups.set(id, lookup);
		return lookup;
	}

	/** A create response may carry the first snapshot, but the stream can beat it. Remember
	 * affected ids, never event bodies. A reconnect or an unusually busy link falls back to GET. */
	private readonly creating = new Set<Map<string, boolean>>();
	watchCreation() {
		const stream = this.unsubscribe;
		if (!stream || !this.online || this.openingAt !== undefined || this.stopped) return;
		const touched = new Map<string, boolean>();
		this.creating.add(touched);
		return (id?: string) => {
			if (!this.creating.delete(touched) || !id) return false;
			if (touched.get(id)) throw new ApiError(404, "not_found", t("대화를 찾을 수 없습니다."));
			return this.online && stream === this.unsubscribe && this.openingAt === undefined && !touched.has(id);
		};
	}

	private receive(e: PipayaEvent, backlogged = false): void {
		if (e.id && e.id <= this.cursor) return;
		if (this.creating.size && e.type !== "session_created") {
			const removed = e.type === "session_deleted";
			const id = removed ? e.data.id : e.sessionId;
			if (id) for (const ids of this.creating) {
				ids.set(id, removed || !!ids.get(id));
				if (ids.size > 128) this.creating.delete(ids);
			}
		}
		this.lastContact = Date.now();
		if (e.type === "session_deleted") this.lookups.delete((e.data as { id: string }).id);
		// A chat missing from the lists started working: list it now, so its row and its notice have a title.
		else if (e.type === "run_started" && e.sessionId && this.listed) void this.findSession(e.sessionId);
		if (e.id > this.cursor) this.cursor = e.id;
		// A live transition can race a snapshot even when it is not persisted (id = 0).
		if (e.type.startsWith("terminal_")) this.terminalRevision++;
		if (e.type === "run_finished" || e.type === "session_rewound" || e.type === "goals_updated" ||
			e.type === "question_resolved" || e.type === "compaction_finished" || e.type === "session_updated") this.continuationRevision++;
		const removed = e.type === "session_deleted" || (e.type === "session_updated" && e.data.closed);
		if (e.type === "run_started" || e.type === "run_finished" || e.type.startsWith("question_") ||
			e.type.startsWith("compaction_") || e.type === "session_unread" || removed) this.activityRevision++;
		if (this.markReads.size && (removed || e.type === "session_unread")) {
			const id = removed ? e.data.id : e.data.sessionId;
			for (const changed of this.markReads) changed.add(id);
		}
		if (e.sessionId === null && e.type === "tool_icons_updated") this.itemIconsTick++;
		if (e.sessionId === null && e.type === "skills_updated") this.folderIconsTick++;
		// Fresh OS notifications can still reach a hidden phone. Don't play in-app cues there.
		const silent = !!this.hooks.mobile && (backlogged || (e.type !== "notification" && this.mobileHidden()));
		this.hooks.event(this, e, silent);
	}

	/** Never overwrite a newer live transition with a delayed snapshot. Retry a raced read
	 * once to recover unrelated changes from the gap, without polling during an event burst. */
	private async readLive<T>(read: () => Promise<T>, revision: () => number, apply: (value: T) => void): Promise<void> {
		const token = this.token;
		for (let attempt = 0; attempt < 2; attempt++) {
			const before = revision();
			const value = await read().catch(() => null);
			if (token !== this.token || value === null) return;
			if (before === revision()) return apply(value);
		}
	}

	private async readActivity(read: () => Promise<ActivityInfo | null>): Promise<void> {
		const token = this.token;
		for (let attempt = 0; attempt < 2; attempt++) {
			const before = this.activityRevision;
			const changed = new Set<string>();
			this.markReads.add(changed);
			try {
				const activity = await read().catch(() => null);
				if (token !== this.token || !activity) return;
				const raced = before !== this.activityRevision;
				this.applyActivity(activity, changed, raced);
				if (!raced) return;
			} finally {
				this.markReads.delete(changed);
			}
		}
	}

	/** Re-read live activity when an event arrives without enough context to infer whether the session is still busy. */
	refreshActivity(): Promise<void> {
		const api = this.boundedApi(10_000);
		return this.readActivity(() => api.activity());
	}

	/**
	 * Replay cannot restore ephemeral changes such as read marks and terminal openings.
	 * Read live state separately and write only what changed, without rebuilding the screen.
	 */
	private async catchUp(): Promise<void> {
		const token = this.token;
		// A new chat can advance the live cursor while the snapshot is in flight.
		// Only a rewind relative to the cursor at request time indicates a reset database.
		const cursor = this.cursor;
		// Before explicit retention boundaries the server kept one day of events.
		const legacyRisk = Date.now() - this.lastContact >= 24 * 3600_000;
		const api = this.boundedApi(8_000);
		try {
			let checked = false;
			const [, , support] = await Promise.all([
				this.readActivity(async () => {
					// The revision guard retries only activity, not the independent cursor check.
					if (checked) return api.activity();
					const head = await api.eventHead().catch(() => null);
					checked = true;
					if (token !== this.token) return null;
					if ((head && head.latestId < cursor) || (head?.prunedThrough === undefined ? legacyRisk : cursor < head.prunedThrough)) {
						this.resetReplay(token);
						return null;
					}
					this.lastContact = Date.now();
					return head?.activity ?? api.activity();
				}),
				this.readLive(() => api.terminals(), () => this.terminalRevision, (rows) => {
					if (!sameTerminals(this.data.terminals, rows)) this.data.terminals = rows;
				}),
				api.terminalSupport().catch(() => null),
			]);
			if (token !== this.token || this.net !== "online") return;
			if (support) this.terminalSupport = support;
			void this.lookUpRepos(this.listedPaths(), true);
		} catch {
			/* the lists stay as they were; the next wake tries again */
		}
	}

	/** Fetch recently closed sessions in the background so `@mention` chips can still preview and resume them. */
	async refreshClosedSessions(): Promise<void> {
		const token = this.token;
		try {
			const res = await this.api.listSessions(200, true);
			if (token !== this.token) return;
			this.data.closedSessions = res.sessions.filter((s) => s.closed);
		} catch {
			/* optional background metadata: keep any cached closed list */
		}
	}

	/**
	 * Reopen the event stream from the last id seen, keeping everything already loaded. On open, both a foreground wake
	 * and a retry after a dropped stream catch up live-only state (activity, failed/unread marks, terminals, open chats)
	 * without rebuilding the lists or transcripts when nothing changed.
	 */
	private reopen(fastRetry = false): void {
		if (this.stopped || this.resetting || !this.loaded) {
			void this.sync();
			return;
		}
		const token = ++this.token;
		this.cancelCatalog();
		this.disarmStable();
		clearTimeout(this.offlineTimer);
		this.warmRetry = false;
		this.openingAt = Date.now();
		// A phone may still route the first request over a dead connection. Give it one fresh
		// try at the end of the grace period, then allow the normal timeout for a slow relay.
		if (this.online || fastRetry) this.offlineTimer = setTimeout(() => {
			if (token !== this.token || this.openingAt === undefined) return;
			this.net = "offline";
			if (fastRetry && !this.mobileHidden()) this.reopen();
		}, OPEN_GRACE_MS);
		clearTimeout(this.retryTimer);
		this.unsubscribe?.();
		this.unsubscribe = null;
		let opened = false;
		let stable = false;
		this.unsubscribe = this.api.subscribe(
			{
				onReset: () => this.resetReplay(token),
				onEvent: (e, backlogged) => {
					if (token !== this.token) return;
					this.receive(e, backlogged);
				},
				onOpen: () => {
					if (token !== this.token) return;
					clearTimeout(this.offlineTimer);
					this.openingAt = undefined;
					this.initialSync = undefined;
					opened = true;
					stable = false;
					this.net = "online";
					this.netError = "";
					this.armStable(token, () => { stable = true; });
					if (this.catalogStale) void this.loadCatalog(token);
					if (this.needsFullReady) {
						// A prior full `sync()` advanced `this.cursor` past missed events but its initial stream open failed;
						// refresh non-persisted live state (`catchUp`) AND deliver a full `ready(this, false)` so settings/repos pull completely.
						this.fullReady(true);
						return;
					}
					this.hooks.catchUpChats?.(this);
					void this.catchUp();
					// A warm reconnect can skip the offline state and miss ephemeral sync events.
					this.itemIconsTick++;
					// A failed icon read has no new event to replay, even if the cursor is current.
					void this.refreshSidebarIcons();
					this.folderIconsTick++;
					this.hooks.ready(this, true);
				},
				onError: () => {
					if (token === this.token) this.streamDropped(stable, { opened, fastRetry });
				},
			},
			this.cursor,
		);
	}

	/** (Re)load everything and (re)open the event stream. Safe to call repeatedly. */
	sync(fromRetry = false): Promise<void> {
		if (this.stopped) return Promise.resolve();
		const ready = this.loadSnapshot(fromRetry);
		this.initialSync = this.net === "connecting" ? { started: Date.now(), ready } : undefined;
		return ready;
	}

	/** Opened a new snapshot, possibly after a failed handshake. Give the restored transcript the first sockets. */
	private fullReady(recovered: boolean) {
		this.needsFullReady = false;
		this.reposGen++;
		this.reposUnsupported = false;
		this.reposAsked.clear();
		this.reposPendingRefresh.clear();
		const reset = this.resetting;
		this.resetting = false;
		this.hooks.ready(this, false, reset);
		if (this.stopped) return;
		if (recovered) void this.catchUp(); // also refreshes repos
		else void this.lookUpRepos(this.listedPaths(), true);
		void this.refreshModelSettings();
		void this.refreshSidebarIcons();
		this.folderIconsTick++;
		void this.refreshClosedSessions();
	}

	private async loadSnapshot(fromRetry: boolean): Promise<void> {
		const token = ++this.token;
		this.cancelCatalog();
		this.disarmStable();
		clearTimeout(this.offlineTimer);
		this.warmRetry = false;
		this.openingAt = undefined;
		clearTimeout(this.retryTimer);
		this.unsubscribe?.();
		this.unsubscribe = null;
		if (!fromRetry) {
			this.retryDelay = 1000;
			this.reopenFails = 0;
		}
		// "connecting" only before the first attempt settles; a retry keeps showing online/offline instead of flickering
		if (this.net === "idle") this.net = "connecting";
		// This attempt's requests end with it: a deadline, a newer attempt or stop() cancels the ones still out, so a server
		// that went silent does not keep the browser's connections to it busy for the retry (see Api.scoped).
		this.attempt?.abort();
		const attempt = (this.attempt = new AbortController());
		const api = this.api.scoped(attempt.signal);
		this.needsFullCatalog = true;
		this.catalogStatus(++this.modelRead, true);
		try {
			const startListed = () => {
				// Older servers return only a cursor. Read activity *after* it, never before the replay boundary.
				const head = api.eventHead();
				// Sidebar batch stays within HTTP/1.1's 6-connection-per-host budget; the heavier model/provider catalog waits
				// for Wave 2 so it never blocks the conversation list or `/health` on slow or relayed links.
				// Do not let a list captured before the cursor swallow a concurrent session change.
				const req = head.then(({ latestId, activity }) => Promise.all([
					api.listSessions(200, false),
					api.workspace().catch(() => null), // servers from before workspaces existed
					api.groups().catch(() => [] as Group[]), // servers from before session groups existed
					api.terminals().catch(() => [] as TerminalInfo[]), // servers from before terminals existed
					api.terminalSupport().catch(() => null),
					Promise.resolve(activity ?? api.activity().catch(() => null)).then(activity => ({ cursor: latestId, activity })),
				]));
				req.catch(() => {});
				const bounded = withDeadline(req, LISTS_TIMEOUT_MS, () => new ApiError(0, "network", t("서버에 연결할 수 없습니다")));
				bounded.catch(() => {});
				return bounded;
			};

			// Offline retries probe `/health` alone first. Initial boot overlaps it with the replay boundary.
			const gateOnHealth = fromRetry && !this.listed;
			const healthReq = api.health(AbortSignal.timeout(HEALTH_SYNC_TIMEOUT_MS));
			const listed = gateOnHealth ? null : startListed();
			const health = await healthReq;
			if (token !== this.token) return;
			this.versions = { version: health.version, canary: health.canary, protocol: health.protocol, minClientProtocol: health.minClientProtocol };
			if (compat(this.versions) === "update-app") {
				// Every other call would be refused (426) or answered in a shape this app cannot read: say why instead.
				attempt.abort();
				this.net = "incompatible";
				this.netError = t("이 서버는 더 새로운 앱이 필요합니다. 앱을 업데이트하세요");
				return;
			}
			const [list, workspace, groups, terminals, terminalSupport, { activity, cursor }] = await (listed ?? startListed());
			if (token !== this.token) return;
			this.data = {
				sessions: list.sessions.filter((s: Session) => !s.closed),
				closedSessions: this.data.closedSessions,
				groups,
				terminals,
				...activityMaps(activity),
				compacting: {},
				queued: {},
				tool: {},
			};
			this.workspace = workspace;
			this.terminalSupport = terminalSupport;
			this.sessionsComplete = list.nextBefore == null;
			this.listed = true;
			this.cached = false;
			this.followLists();

			this.loaded = true;
			// Where a reopened stream resumes from: the newest event id the server has, so a wake does not replay the
			// whole history (it did: 1.7s of re-rendering in one frame).
			this.cursor = cursor;
			this.lastContact = Date.now();
			this.needsFullReady = true;

			let opened = false;
			let stable = false;
			this.unsubscribe = this.api.subscribe(
				{
					onReset: () => this.resetReplay(token),
					onEvent: (e, backlogged) => {
						if (token !== this.token) return;
						this.receive(e, backlogged);
					},
					onOpen: () => {
						if (token !== this.token) return;
						const first = !opened;
						opened = true;
						stable = false;
						this.initialSync = undefined;
						this.net = "online";
						this.netError = "";
						if (first && !fromRetry) {
							this.retryDelay = 1000;
							this.reopenFails = 0;
						}
						this.armStable(token, () => { stable = true; });
						if (first) this.fullReady(false);
						if (this.catalogStale && !this.catalogAttempt && !this.catalogRetry) this.retryCatalog(token);
					},
					onError: () => {
						if (token === this.token) this.streamDropped(stable);
					},
				},
				cursor,
			);
			// Reserve the stream socket before starting the independent catalog batch.
			if (token === this.token) void this.loadCatalog(token);
		} catch (e) {
			if (token !== this.token) return;
			attempt.abort();
			if (this.blockConnection(e)) return;
			this.net = "offline";
			this.netError = errorText(e);
			this.scheduleRetry();
		}
	}

	private blockConnection(e: unknown): boolean {
		if (!(e instanceof ApiError)) return false;
		if (isClientTooOld(e.status, e.code)) {
			this.net = "incompatible";
			this.netError = t("이 서버는 더 새로운 앱이 필요합니다. 앱을 업데이트하세요");
		} else if (e.status === 401 || e.status === 403) {
			this.net = "unauthorized";
			this.netError = t("토큰이 거부되었습니다");
		} else return false;
		// A background read can be denied after the socket opened. Invalidate even queued callbacks.
		this.token++;
		this.cancelCatalog();
		this.disarmStable();
		clearTimeout(this.retryTimer);
		clearTimeout(this.offlineTimer);
		this.unsubscribe?.();
		this.unsubscribe = null;
		return true;
	}

	private cancelCatalog() {
		clearTimeout(this.catalogRetry);
		this.catalogRetry = undefined;
		this.catalogAttempt?.abort();
		this.catalogAttempt = undefined;
	}

	private retryCatalog(token: number, delay = 2000) {
		clearTimeout(this.catalogRetry);
		this.catalogRetry = setTimeout(() => {
			this.catalogRetry = undefined;
			if (token === this.token && this.catalogStale && this.online) void this.loadCatalog(token, Math.min(30_000, delay * 2));
		}, delay);
	}

	private async loadCatalog(token: number, delay = 2000): Promise<void> {
		this.cancelCatalog();
		const attempt = this.catalogAttempt = new AbortController();
		const read = ++this.modelRead;
		try {
			const api = this.api.scoped(attempt.signal);
			const [models, providers, tools, config] = await withDeadline(Promise.all([
				api.models(), api.providers(), api.tools(), api.configuration().catch(optionalConfiguration),
			]), CATALOG_TIMEOUT_MS, () => new ApiError(0, "network", t("서버에 연결할 수 없습니다")));
			if (token !== this.token || attempt.signal.aborted) return;
			this.tools = tools.tools;
			this.needsFullCatalog = false;
			if (read >= this.catalogStatusRead) {
				this.publishModels(read, models);
				this.publishedCatalog = read;
				this.providers = providers;
				this.serverDefault = config?.effectiveDefaults ?? null;
				this.endpointDefaults = config?.endpointDefaults;
				this.customProviders = config?.providers ?? [];
				this.workdirInfo = config?.workdir ?? null;
				this.toolsInfo = config?.tools ?? null;
				this.catalogStatus(read, false);
			} else {
				// A newer refresh owns the settings. Only its success can complete this pair.
				if (this.publishedCatalog !== this.catalogStatusRead) return;
				this.catalogStale = false;
			}
			this.hooks.catalog?.(this);
		} catch (e) {
			if (token !== this.token || attempt.signal.aborted || this.blockConnection(e)) return;
			if (!this.needsFullCatalog && read < this.catalogStatusRead) return;
			this.catalogStatus(read, true);
			this.retryCatalog(token, delay);
		} finally {
			attempt.abort();
			if (this.catalogAttempt === attempt) this.catalogAttempt = undefined;
		}
	}

	/** Keep the open picker usable while fetching. Never replace a newer catalog or a reconnected link. */
	async refreshPickerModels(): Promise<void> {
		const token = this.token, read = ++this.modelRead;
		try {
			const models = await this.boundedApi(10_000).models();
			if (token === this.token) this.publishModels(read, models);
		} catch {
			// Keep the last successful list; retry on the next open.
		}
	}

	/** True if the refreshed settings won. Sends must separately check catalogReady (tools may still be loading). */
	async refreshCatalog(): Promise<boolean> {
		const token = this.token, read = ++this.modelRead;
		const api = this.boundedApi(10_000);
		try {
			const [providers, models, config] = await Promise.all([api.providers(), api.models(), api.configuration().catch(optionalConfiguration)]);
			if (token !== this.token || read <= this.publishedCatalog) return false;
			this.publishedCatalog = read;
			this.catalogStatus(read, this.needsFullCatalog);
			this.providers = providers;
			this.publishModels(read, models);
			this.serverDefault = config?.effectiveDefaults ?? null;
			this.endpointDefaults = config?.endpointDefaults;
			if (config) this.customProviders = config.providers;
			if (config?.workdir) this.workdirInfo = config.workdir;
			if (config?.tools) this.toolsInfo = config.tools;
			void this.refreshModelSettings();
			return read === this.catalogStatusRead;
		} catch (e) {
			if (token === this.token && read >= this.catalogStatusRead) {
				this.catalogStatus(read, true);
				if (!this.blockConnection(e) && this.online) this.retryCatalog(token);
			}
			return false;
		}
	}

	/** Reread which models compaction, system jobs and fallback use. A server without them keeps null (no problem to flag). */
	async refreshModelSettings(): Promise<void> {
		const token = this.token;
		const api = this.boundedApi(10_000);
		const [c, s, f] = await Promise.all([
			api.compactionSettings().catch(() => null),
			api.systemModelSettings().catch(() => null),
			api.fallbackModelSettings?.().catch(() => null) ?? null,
		]);
		if (token !== this.token) return;
		this.compaction = c?.settings ?? null;
		this.systemModel = s?.settings ?? null;
		this.fallbackModel = f?.settings ?? null;
	}

	async refreshSidebarIcons(): Promise<void> {
		const read = ++this.iconsRead;
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				const { icons } = await this.boundedApi(10_000).sidebarIcons();
				if (read === this.iconsRead) this.sidebarIcons = icons;
				return;
			} catch (e) {
				if (read !== this.iconsRead) return;
				if (isUnsupportedRoute(e)) this.sidebarIcons = null;
				// Preserve the last map on failure. Only a successful empty map means reset.
				if (attempt || !this.online || (e instanceof ApiError && e.status >= 400 && e.status < 500)) return;
				await new Promise(resolve => setTimeout(resolve, 500));
				if (read !== this.iconsRead || !this.online) return;
			}
		}
	}

	/** Choose the icon stored under `key`; null goes back to the automatic one. */
	async setSidebarIcon(key: string, icon: SidebarIcon | null): Promise<void> {
		const { icons } = await this.api.setSidebarIcon(key, icon);
		this.iconsRead++; // a read that started before this write is out of date
		this.sidebarIcons = icons;
	}

	async refreshWorkspace(): Promise<void> {
		try {
			this.workspace = await this.boundedApi(10_000).workspace();
		} catch {
			/* offline: keep what we have */
		}
	}
}

function activityMaps(activity: ActivityInfo | null) {
	const running: Record<string, boolean> = {};
	const runStartedAt: Record<string, number> = {};
	const awaiting: Record<string, number> = {};
	const unread: Record<string, boolean> = {};
	const failed: Record<string, boolean> = {};
	for (const a of activity?.sessions ?? []) {
		if (a.running) running[a.sessionId] = true;
		if (a.pendingQuestions) awaiting[a.sessionId] = a.pendingQuestions;
		// Absent on a server from before the field: the elapsed time of that run then stays unknown.
		const at = reportedRunStart(a);
		if (at !== undefined && a.running) runStartedAt[a.sessionId] = at;
	}
	for (const u of activity?.unread ?? []) (u.kind === "failed" ? failed : unread)[u.sessionId] = true;
	return { running, runStartedAt, awaiting, unread, failed };
}

/** Two of these maps say the same thing (so writing one over the other would only re-render what reads it). */
function sameMap(a: Record<string, boolean | number>, b: Record<string, boolean | number>): boolean {
	const keys = Object.keys(a);
	if (keys.length !== Object.keys(b).length) return false;
	return keys.every((k) => a[k] === b[k]);
}

/** The same terminals, in the same order, with the same titles (a renamed shell must still show through). */
function sameTerminals(a: readonly TerminalInfo[], b: readonly TerminalInfo[]): boolean {
	return a.length === b.length && a.every((x, i) => x.id === b[i]!.id && x.title === b[i]!.title && x.pid === b[i]!.pid);
}
