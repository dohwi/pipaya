/**
 * Keeps the agent-CLI accounts' readings fresh without anyone asking: plan limits (quota.ts) and model lists (catalog.ts).
 *
 *  - Limits of an account in use (a run started or ended in the last half hour) are read every few minutes, and once more
 *    shortly after each run ends, so the picker opens on the number the last message left. Other accounts are read
 *    every half hour. Limits are read only while some app or extension asked for them in the last day: a server whose
 *    users never look at limits starts no CLI for them.
 *  - Model lists are read again every few hours (one account per tick), and the API connections' lists with them.
 *  - The CLIs the server installed itself are updated (Antigravity's own updater is off, see tools.ts).
 *
 * Each read starts a CLI process, so every interval here is minutes, never seconds.
 */
import type { AcpQuotaReading } from "./quota.ts";

export const TICK_MS = 60_000;
/** An account counts as in use this long after its last run started or ended. */
export const IN_USE_MS = 30 * 60_000;
export const IN_USE_QUOTA_MS = 2 * 60_000;
export const IDLE_QUOTA_MS = 30 * 60_000;
/** Background limit reads stop when nobody asked for limits this long. */
export const INTEREST_MS = 24 * 3600_000;
/** After a run ends, its account's limits are read this much later (the plan's counter settles first). */
export const AFTER_RUN_MS = 5_000;
export const MODELS_MS = 3 * 3600_000;
export const CONNECTIONS_MS = 30 * 60_000;

export interface AcpRefreshProfile {
	id: string;
	enabled: boolean;
	loggedIn: boolean | null;
	fault: boolean;
	modelsFetchedAt: number | null;
	modelsLoading: boolean;
}

export interface AcpRefreshDeps {
	profiles(): Promise<AcpRefreshProfile[]>;
	refreshModels(id: string): void;
	quotas: { cached(id: string): AcpQuotaReading | undefined; read(id: string, force?: boolean): Promise<AcpQuotaReading> };
	/** The API connections' model lists (refreshes only the stale ones itself). */
	refreshConnections(): void;
	/** Updates the agent CLIs the server installed itself (throttled by the callee; see AcpTools.updateAgy). */
	updateTools?: () => void;
	now?: () => number;
}

export class AcpRefresher {
	private used = new Map<string, number>();
	private running = new Set<string>();
	private interest = Number.NEGATIVE_INFINITY;
	private connectionsAt: number;
	private timer: ReturnType<typeof setInterval> | undefined;
	private afterRun = new Map<string, ReturnType<typeof setTimeout>>();
	private ticking: Promise<void> | null = null;
	private stopped = false;
	private now: () => number;

	constructor(private deps: AcpRefreshDeps) {
		this.now = deps.now ?? Date.now;
		// startup already reads the connections' lists (app.ts), so the first background pass waits a full interval
		this.connectionsAt = this.now();
	}

	start(): void {
		if (this.timer || this.stopped) return;
		this.timer = setInterval(() => { void this.tick(); }, TICK_MS);
		this.timer.unref?.();
	}

	stop(): void {
		this.stopped = true;
		clearInterval(this.timer);
		this.timer = undefined;
		for (const t of this.afterRun.values()) clearTimeout(t);
		this.afterRun.clear();
	}

	/** An app or extension asked for limits: background limit reads are worth their CLI runs for a day. */
	noteInterest(): void { this.interest = this.now(); }

	private interested(): boolean { return this.now() - this.interest < INTEREST_MS; }

	/** A run of this account started (`finished` false) or ended. */
	noteRun(profileId: string, finished: boolean): void {
		if (this.stopped || !profileId) return;
		this.used.set(profileId, this.now());
		if (!finished) { this.running.add(profileId); return; }
		this.running.delete(profileId);
		if (!this.interested()) return;
		clearTimeout(this.afterRun.get(profileId));
		const t = setTimeout(() => {
			this.afterRun.delete(profileId);
			if (!this.stopped) void this.deps.quotas.read(profileId, true).catch(() => {});
		}, AFTER_RUN_MS);
		t.unref?.();
		this.afterRun.set(profileId, t);
	}

	/** Forget an account (deleted): no more reads are planned for it. */
	forget(profileId: string): void {
		this.used.delete(profileId);
		this.running.delete(profileId);
		clearTimeout(this.afterRun.get(profileId));
		this.afterRun.delete(profileId);
	}

	inUse(profileId: string): boolean {
		return this.running.has(profileId) || this.now() - (this.used.get(profileId) ?? Number.NEGATIVE_INFINITY) < IN_USE_MS;
	}

	/** One pass: due limit reads, at most one model list, and the API connections. Overlapping calls share one pass. */
	tick(): Promise<void> {
		if (this.stopped) return Promise.resolve();
		this.ticking ??= this.pass().catch(() => {}).finally(() => { this.ticking = null; });
		return this.ticking;
	}

	private async pass(): Promise<void> {
		const now = this.now();
		if (now - this.connectionsAt >= CONNECTIONS_MS) {
			this.connectionsAt = now;
			try { this.deps.refreshConnections(); } catch { /* the next pass tries again */ }
		}
		try { this.deps.updateTools?.(); } catch { /* the next pass tries again */ }
		const list = (await this.deps.profiles()).filter((p) => p.enabled);
		if (this.stopped) return;
		if (this.interested()) {
			for (const p of list) {
				if (p.loggedIn === false) continue;
				const age = now - (this.deps.quotas.cached(p.id)?.checkedAt ?? Number.NEGATIVE_INFINITY);
				if (age >= (this.inUse(p.id) ? IN_USE_QUOTA_MS : IDLE_QUOTA_MS)) void this.deps.quotas.read(p.id, true).catch(() => {});
			}
		}
		// A broken CLI is not probed again on its own (its "다시 시도" does that); one probe per pass, the oldest first.
		const stale = list
			.filter((p) => p.loggedIn === true && !p.fault && !p.modelsLoading && p.modelsFetchedAt !== null && now - p.modelsFetchedAt >= MODELS_MS)
			.sort((a, b) => (a.modelsFetchedAt ?? 0) - (b.modelsFetchedAt ?? 0));
		if (stale[0]) this.deps.refreshModels(stale[0].id);
	}
}
