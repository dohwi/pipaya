import { ApiError, type Api } from "./api";
import type { AccountLimits } from "./account-limits";
import { t } from "./i18n";
import { K, read, write } from "./persist";

/** Shared device preference; readings themselves belong only to the current server/view. */
let preference = $state<boolean | undefined>(undefined);
export const accountUsagePreference = {
	get enabled() { return preference ?? read<boolean>(K.pickerAccountLimits, false) === true; },
	set enabled(on: boolean) { preference = on; write(K.pickerAccountLimits, on); },
};

export function usageRequestProblem(e: unknown): string {
	if (e instanceof ApiError) {
		if (e.status === 404) return t("서버 업데이트 필요");
		if (e.status === 401 || e.status === 403) return t("잔량 조회 권한 없음");
		if (e.status === 0) return t("서버 연결 확인");
	}
	return t("잔량 조회 실패");
}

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

	constructor(public api: Api) {}

	fetch(force = false): Promise<void> {
		if (this.running) {
			// one read at a time; a later ask runs once after it (a forced one wins)
			if (force || !this.queued) this.queued = force ? "force" : "plain";
			return this.running;
		}
		if (!this.readings.size) this.loading = true;
		if (force) this.refreshing = true;
		this.running = this.api.acpUsage(force).then(rows => {
			this.readings = new Map(rows.map(q => [`acp-${q.agent}\0${q.profileId}`, q]));
			this.problem = "";
		}).catch(e => {
			// keep the last numbers on screen; a failed read never turns them into nothing
			this.problem = usageRequestProblem(e);
		}).finally(() => {
			this.loading = false;
			this.refreshing = false;
			this.running = null;
			const next = this.queued;
			this.queued = null;
			if (next) void this.fetch(next === "force");
		});
		return this.running;
	}
}

const feeds = new Map<string, UsageFeed>();
/** The feed of the server behind `api` (one per address; the newest Api instance is used for requests). */
export function usageFeedOf(api: Api): UsageFeed {
	let feed = feeds.get(api.baseUrl);
	if (!feed) feeds.set(api.baseUrl, (feed = new UsageFeed(api)));
	else feed.api = api;
	return feed;
}

/** The server said a limit changed: refresh its feed when someone already looks at limits there. */
export function usageChanged(api: Api): void {
	if (accountUsagePreference.enabled && feeds.has(api.baseUrl)) void usageFeedOf(api).fetch();
}

const NONE = new Map<string, AccountLimits>();

/** Limits for a component: read when it shows up, when the app comes back to the front, and when the server says so. */
export function accountUsage(source: () => Api | null) {
	const feed = $derived.by(() => {
		const api = accountUsagePreference.enabled ? source() : null;
		return api ? usageFeedOf(api) : null;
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
