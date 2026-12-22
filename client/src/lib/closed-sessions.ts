import { readPlacement, type ClosedPlacement } from "./closed-placement";

/**
 * LIFO stack of recently closed conversations on this device, backing the "reopen closed chat" undo shortcut
 * (like Ctrl/⌘+Shift+T in a browser).
 *
 * Persisted in `sessionStorage` so an accidental reload keeps the undo history for the current window while a fresh
 * launch starts clean instead of resurrecting old closed chats from earlier days.
 */

export interface ClosedSessionEntry {
	server: string;
	session: string;
	/** The tab was pinned immediately before this local close. The sidebar keeps its order separately. */
	pinned?: true;
	placement?: ClosedPlacement;
}

export const CLOSED_SESSIONS_STORAGE_KEY = "pipaya.closed-sessions.v1";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

const same = (a: ClosedSessionEntry, b: ClosedSessionEntry) =>
	a.server === b.server && a.session === b.session;

function defaultStorage(): StorageLike | null {
	try {
		return typeof sessionStorage !== "undefined" ? sessionStorage : null;
	} catch {
		return null;
	}
}

export interface ClosedSessionStackOptions {
	max?: number;
	/** Defaults to `sessionStorage` when available. Pass `null` to keep the stack in memory only. */
	storage?: StorageLike | null;
	key?: string;
}

export class ClosedSessionStack {
	private readonly max: number;
	private readonly storage: StorageLike | null;
	private readonly key: string;
	private items: ClosedSessionEntry[] = [];

	constructor(opts?: ClosedSessionStackOptions) {
		this.max = opts?.max === undefined ? 50 : Math.max(0, Math.floor(opts.max));
		this.storage = opts?.storage === undefined ? defaultStorage() : opts.storage;
		this.key = opts?.key ?? CLOSED_SESSIONS_STORAGE_KEY;
		this.hydrate();
	}

	get size(): number {
		return this.items.length;
	}

	entries(): readonly ClosedSessionEntry[] {
		return this.items.slice();
	}

	has(server: string, session: string): boolean {
		return this.items.some((x) => x.server === server && x.session === session);
	}

	get(server: string, session: string): ClosedSessionEntry | undefined {
		return this.items.find((x) => x.server === server && x.session === session);
	}

	/** Record a newly closed session at the top of the stack, moving any older copy of it to the top. */
	push(entry: ClosedSessionEntry): void {
		if (this.max <= 0 || !entry.server || !entry.session) return;
		const next = this.items.filter((x) => !same(x, entry));
		next.push({ ...entry });
		if (next.length > this.max) next.splice(0, next.length - this.max);
		this.items = next;
		this.persist();
	}

	/**
	 * Put a popped entry back after a transient failure so pressing the shortcut again retries it.
	 * When `at` is given (the stack size right after `pop`), the entry returns to its original LIFO position even if
	 * another session was closed while the request was in flight.
	 */
	restore(entry: ClosedSessionEntry, at?: number): void {
		if (this.max <= 0 || !entry.server || !entry.session) return;
		if (this.has(entry.server, entry.session)) return;
		const next = this.items.slice();
		const idx = at === undefined ? next.length : Math.max(0, Math.min(Math.floor(at), next.length));
		next.splice(idx, 0, { ...entry });
		if (next.length > this.max) next.splice(0, next.length - this.max);
		this.items = next;
		this.persist();
	}

	/** Pop the most recently closed usable entry, discarding unusable ones along the way. */
	pop(usable?: (entry: ClosedSessionEntry) => boolean): ClosedSessionEntry | null {
		let changed = false;
		while (this.items.length > 0) {
			const entry = this.items.pop()!;
			changed = true;
			if (!usable || usable(entry)) {
				this.persist();
				return entry;
			}
		}
		if (changed) this.persist();
		return null;
	}

	/** Forget a session that was reopened elsewhere or permanently deleted. */
	remove(server: string, session: string): boolean {
		if (!server || !session) return false;
		const before = this.items.length;
		this.items = this.items.filter((x) => !(x.server === server && x.session === session));
		if (this.items.length === before) return false;
		this.persist();
		return true;
	}

	/** Drop all entries belonging to a server that was removed from the client. */
	forgetServer(server: string): boolean {
		if (!server) return false;
		const before = this.items.length;
		this.items = this.items.filter((x) => x.server !== server);
		if (this.items.length === before) return false;
		this.persist();
		return true;
	}

	clear(): void {
		if (!this.items.length) return;
		this.items = [];
		this.persist();
	}

	private hydrate(): void {
		if (!this.storage || this.max <= 0) return;
		let raw: string | null = null;
		try {
			raw = this.storage.getItem(this.key);
		} catch {
			return;
		}
		if (!raw) return;
		try {
			const parsed = JSON.parse(raw);
			if (!Array.isArray(parsed)) return;
			const deduped: ClosedSessionEntry[] = [];
			for (const item of parsed) {
				if (
					!item ||
					typeof item !== "object" ||
					typeof (item as { server?: unknown }).server !== "string" ||
					typeof (item as { session?: unknown }).session !== "string"
				) {
					continue;
				}
				const server = (item as { server: string }).server;
				const session = (item as { session: string }).session;
				if (!server || !session) continue;
				const existing = deduped.findIndex((x) => x.server === server && x.session === session);
				if (existing >= 0) deduped.splice(existing, 1);
				const placement = readPlacement(item.placement);
				deduped.push({ server, session, ...(item.pinned === true ? { pinned: true } : {}), ...(placement ? { placement } : {}) });
			}
			if (deduped.length > this.max) deduped.splice(0, deduped.length - this.max);
			this.items = deduped;
		} catch {
			// Ignore corrupt storage data and start with an empty stack.
		}
	}

	private persist(): void {
		if (!this.storage) return;
		try {
			this.storage.setItem(this.key, JSON.stringify(this.items));
		} catch {
			// Storage unavailable or full: keep the in-memory stack working.
		}
	}
}

export interface ReopenClosedDeps<T> {
	hasServer(server: string): boolean;
	isOpen(server: string, session: string): boolean;
	reopen(entry: ClosedSessionEntry): Promise<T>;
	isNotFound(err: unknown): boolean;
	onNotFound?(entry: ClosedSessionEntry): void;
	onReopened(entry: ClosedSessionEntry, result: T): Promise<void> | void;
	onError(entry: ClosedSessionEntry, err: unknown): void;
	onEmpty(): void;
}

/**
 * Pop and reopen the most recently closed session.
 *
 * - Entries whose server is gone or that are already open are skipped silently.
 * - A 404 (session was permanently deleted on the server) is dropped and the next entry is tried.
 * - Any other failure (offline, max-sessions limit, server error) restores the entry to the stack and stops.
 */
export async function reopenLastClosedSession<T>(
	stack: ClosedSessionStack,
	deps: ReopenClosedDeps<T>,
): Promise<boolean> {
	while (true) {
		const entry = stack.pop((item) => deps.hasServer(item.server) && !deps.isOpen(item.server, item.session));
		if (!entry) {
			deps.onEmpty();
			return false;
		}
		const restoreAt = stack.size;
		let result: T;
		try {
			result = await deps.reopen(entry);
		} catch (err) {
			if (deps.isNotFound(err)) {
				deps.onNotFound?.(entry);
				continue;
			}
			if (deps.hasServer(entry.server) && !deps.isOpen(entry.server, entry.session)) {
				stack.restore(entry, restoreAt);
			}
			deps.onError(entry, err);
			return false;
		}
		if (!deps.hasServer(entry.server)) return false;
		await deps.onReopened(entry, result);
		return true;
	}
}
