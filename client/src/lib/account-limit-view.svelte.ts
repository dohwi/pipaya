import { ApiError, type Api } from "./api";
import type { AccountLimits } from "./account-limits";
import { t } from "./i18n";

export function usageRequestProblem(e: unknown): string {
	if (e instanceof ApiError) {
		if (e.status === 404) return t("서버 업데이트 필요");
		if (e.status === 401 || e.status === 403) return t("잔량 조회 권한 없음");
		if (e.status === 0) return t("서버 연결 확인");
	}
	return t("잔량 조회 실패");
}

/** Which readings a feed holds: the agent CLIs' (GET /acp/usage) or the pi SDK subscriptions' (GET /providers/usage). */
export type UsageKind = "acp" | "pi";

/**
 * One server's account limits, kept in memory for as long as the app runs (never persisted), so the picker opens on the
 * last numbers at once and refreshes them behind. The server reads the CLIs on its own (server/src/acp/refresh.ts) and
 * says `acp_usage_updated` when a number moved; `changed()` then fetches the new list.
 */

export class UsageFeed {
	readings = $state.raw(new Map<string, AccountLimits>());
	/** The first read, with nothing to show yet. */
	loading = $state(false);
	/** A read the user asked for ("다시 조회"): the CLIs are asked again now. */
	refreshing = $state(false);
	problem = $state("");
	private running: Promise<void> | null = null;
	private queued: "plain" | "force" | null = null;

	constructor(public api: Api, readonly kind: UsageKind = "acp") {}

	fetch(force = false): Promise<void> {
		if (this.running) {
			// one read at a time; a later ask runs once after it (a forced one wins)
			if (force) this.refreshing = true;
			if (force || !this.queued) this.queued = force ? "force" : "plain";
			return this.running;
		}
		if (!this.readings.size) this.loading = true;
		if (force) this.refreshing = true;
		const read = this.kind === "pi" ? this.api.providerUsage(force) : this.api.acpUsage(force);
		this.running = read.then(rows => {
			this.readings = new Map(rows.map(q => [`${this.kind}-${q.agent}\0${q.profileId}`, q]));
			this.problem = "";
		}).catch(e => {
			// a server from before pi SDK limits has no such route: it simply has none to show
			if (this.kind === "pi" && e instanceof ApiError && e.status === 404) {
				this.readings = new Map();
				this.problem = "";
				return;
			}
			// keep the last numbers on screen; a failed read never turns them into nothing
			this.problem = usageRequestProblem(e);
		}).finally(() => {
			this.loading = false;
			this.refreshing = false;
			this.running = null;
			const next = this.queued;
			this.queued = null;
			if (next) return this.fetch(next === "force");
		});
		return this.running;
	}
}

const feeds = new Map<string, UsageFeed>();
const feedKey = (api: Api, kind: UsageKind) => (kind === "acp" ? api.baseUrl : `${kind}\0${api.baseUrl}`);
/** The feed of the server behind `api` (one per address and kind; the newest Api instance is used for requests). */
export function usageFeedOf(api: Api, kind: UsageKind = "acp"): UsageFeed {
	const key = feedKey(api, kind);
	let feed = feeds.get(key);
	if (!feed) feeds.set(key, (feed = new UsageFeed(api, kind)));
	else feed.api = api;
	return feed;
}

/**
 * The server said a limit changed: refresh its feed when someone already looks at limits there. A `pi:<provider>` id is
 * a pi SDK subscription's; any other is an agent-CLI profile's.
 */
export function usageChanged(api: Api, profileId?: string): void {
	const kind: UsageKind = profileId?.startsWith("pi:") ? "pi" : "acp";
	if (feeds.has(feedKey(api, kind))) void usageFeedOf(api, kind).fetch();
}

const NONE = new Map<string, AccountLimits>();

/**
 * Limits for a component: read when it shows up, when the app comes back to the front, and when the server says so.
 * Always on where there are CLI accounts (`source` gives null where there are none, so nothing is asked).
 */
export function accountUsage(source: () => Api | null, kind: UsageKind = "acp") {
	const feed = $derived.by(() => {
		const api = source();
		return api ? usageFeedOf(api, kind) : null;
	});
	$effect(() => {
		const f = feed;
		if (!f) return;
		void f.fetch();
		const resume = () => { if (document.visibilityState === "visible") void f.fetch(); };
		const online = () => { void f.fetch(); };
		document.addEventListener("visibilitychange", resume); window.addEventListener("online", online);
		return () => { document.removeEventListener("visibilitychange", resume); window.removeEventListener("online", online); };
	});
	return {
		get readings() { return feed?.readings ?? NONE; },
		get loading() { return feed?.loading ?? false; },
		get refreshing() { return feed?.refreshing ?? false; },
		get problem() { return feed?.problem ?? ""; },
		retry: () => feed?.fetch(true) ?? Promise.resolve(),
	};
}
