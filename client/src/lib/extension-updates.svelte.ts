import type { Api } from "./api";
import { hasMarketUpdate, previewKey, selectCatalog, type MarketEntry, fetchCatalog, DEFAULT_MARKETPLACE_URL, type MarketCatalog } from "./extensions/marketplace";

import { read, write } from "./persist";

export const OFFICIAL_MARKET_AUTO_CHECK_KEY = "pipaya.extensions.official-market-auto-check";
const PREVIEW_KEY = "pipaya.marketplace.previews";
function readOptIns(): Set<string> {
	try {
		const keys: unknown = JSON.parse(localStorage.getItem(PREVIEW_KEY) ?? "[]");
		if (Array.isArray(keys)) return new Set(keys.filter(key => typeof key === "string"));
	} catch { /* unavailable storage */ }
	return new Set();
}

const RECHECK_MS = 30 * 60 * 1000;

/**
 * Which installed extensions have a newer marketplace version. Read quietly in the background so the sidebar and the
 * settings window can point at "서버 확장" / "확장" without the extension pane being open.
 */
export class ExtensionUpdates {
	private auto = $state(read<boolean>(OFFICIAL_MARKET_AUTO_CHECK_KEY, true) !== false);
	private controller?: AbortController;
	private viewers = 0;

	/** An open official catalog is an explicit read, not a background update check. */
	viewCatalog(): () => void {
		this.viewers++;
		return () => {
			this.viewers--;
			if (!this.viewers && !this.autoCheck) this.clearCatalog();
		};
	}

	get autoCheck(): boolean { return this.auto; }

	setAutoCheck = (enabled: boolean): void => {
		write(OFFICIAL_MARKET_AUTO_CHECK_KEY, enabled);
		this.applyAutoCheck(enabled);
	};

	applyStoredAutoCheck(): void {
		this.applyAutoCheck(read<boolean>(OFFICIAL_MARKET_AUTO_CHECK_KEY, true) !== false);
	}

	private applyAutoCheck(enabled: boolean): void {
		if (this.auto === enabled) return;
		this.auto = enabled;
		this.serverRead++;
		if (enabled) return;
		this.servers = {};
		if (!this.viewers) this.clearCatalog();
	}

	private clearCatalog(): void {
		this.controller?.abort();
		this.controller = undefined;
		this.request = undefined;
		this.raw = null;
		this.checkedAt = 0;
	}

	private raw = $state.raw<MarketCatalog | null>(null);
	private opted = $state.raw(readOptIns());
	catalog = $derived(this.raw && selectCatalog(this.raw, this.opted));
	private request?: Promise<void>;
	private serverRead = 0;

	constructor() {
		// Other windows on this device share the choice, not a server-side setting.
		if (typeof window !== "undefined") window.addEventListener("storage", event => {
			if (event.key === OFFICIAL_MARKET_AUTO_CHECK_KEY || event.key === null) this.applyStoredAutoCheck();
			if (event.key === PREVIEW_KEY || event.key === null) this.opted = readOptIns();
		});
	}

	isOpted(kind: MarketEntry["kind"], id: string): boolean {
		return this.opted.has(previewKey(kind, id));
	}
	setPreview(kind: MarketEntry["kind"], id: string, on: boolean) {
		const next = new Set(this.opted);
		const key = previewKey(kind, id);
		if (on) next.add(key);
		else next.delete(key);
		this.opted = next;
		try { localStorage.setItem(PREVIEW_KEY, JSON.stringify([...next])); } catch { /* session only */ }
	}

	/** Share background reads. A manual refresh supersedes even a still-running CDN request. */
	loadCatalog(manual = false): Promise<void> {
		if (!manual && this.request) return this.request;
		this.controller?.abort();
		const controller = this.controller = new AbortController();
		const request: Promise<void> = fetchCatalog(DEFAULT_MARKETPLACE_URL, controller.signal, manual).then(catalog => {
			if (request !== this.request) return this.request;
			this.raw = catalog;
			this.checkedAt = Date.now();
		}, error => {
			if (request !== this.request) return this.request;
			throw error;
		}).finally(() => {
			if (request === this.request) { this.request = undefined; this.controller = undefined; }
		});
		this.request = request;
		return request;
	}
	/** Each saved server's extensions, by server id; a server that did not answer is absent. */
	private servers = $state<Record<string, { name: string; version?: string }[]>>({});
	private checkedAt = 0;

	/** Names of one server's extensions with a newer git entry in the catalog. */
	serverNames = (serverId: string | null | undefined): Set<string> => {
		const out = new Set<string>();
		for (const e of (serverId && this.servers[serverId]) || []) {
			const m = this.catalog?.extensions.find((x) => x.id === e.name && x.kind === "server");
			if (m && hasMarketUpdate(m, e.version)) out.add(e.name);
		}
		return out;
	};
	/** Display name of a client extension from the catalog, so an id is never shown where a name exists. */
	clientName = (id: string): string | undefined => this.catalog?.extensions.find((x) => x.id === id && x.kind === "client")?.name;
	/** The marketplace server extension that carries this client extension as its client half, when that server lacks it. */
	missingServerFor = (clientId: string, serverId: string | null | undefined): { id: string; name: string } | undefined => {
		const have = serverId ? this.servers[serverId] : undefined;
		if (!have) return undefined;
		const m = this.catalog?.extensions.find((x) => x.kind === "server" && x.companion === clientId);
		if (!m || have.some((s) => s.name === m.id)) return undefined;
		return { id: m.id, name: m.name };
	};
	/** Ids, among `have`, of client extensions with a newer catalog entry. */
	newerClients = (have: readonly { id: string; version: string }[]): Set<string> => {
		const out = new Set<string>();
		for (const e of have) {
			const m = this.catalog?.extensions.find((x) => x.id === e.id && x.kind === "client");
			if (m && hasMarketUpdate(m, e.version)) out.add(e.id);
		}
		return out;
	};
	/** Ids of a server's client extensions with a newer entry. */
	clientIds = (serverId?: string | null): Set<string> => this.newerClients(this.clientsOf(serverId));
	/** The client extensions of a server, set by whoever owns the stores (the app store): the open server's host, or an idle editor. */
	clientsOf: (serverId: string | null | undefined) => readonly { id: string; version: string }[] = () => [];
	serverCount(serverId: string | null | undefined): number {
		return this.serverNames(serverId).size + this.clientIds(serverId).size;
	}
	/** Anything to update on any saved server. */
	get any(): boolean {
		return Object.keys(this.servers).some((id) => this.serverCount(id) > 0);
	}

	/** Reads every saved server's extensions each time (`apis`: server id to its connection); the catalog at most every 30 minutes. */
	async refresh(apis: Record<string, Api | null | undefined>, force = false): Promise<void> {
		if (!this.autoCheck) return;
		const read = ++this.serverRead;
		const next: Record<string, { name: string; version?: string }[]> = {};
		await Promise.all(Object.entries(apis).map(async ([id, api]) => {
			if (!api) return;
			try { next[id] = (await api.serverExtensions()).extensions.map((e) => ({ name: e.name, version: e.version })); } catch { /* unreachable: nothing known */ }
		}));
		if (read !== this.serverRead) return;
		this.servers = next;
		if (!force && this.catalog && Date.now() - this.checkedAt < RECHECK_MS) return;
		try {
			await this.loadCatalog();
		} catch { /* offline: no update hints */ }
	}
}

export const extensionUpdates = new ExtensionUpdates();
