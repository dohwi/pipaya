import { uid } from "../format";
import { K, read, write } from "../persist";

/**
 * The composer's unsent text, kept on this device so it survives a restart. Per server and session; only the text
 * and the message being replied to: pictures and files are blob URLs that do not outlive the page.
 */
export interface SavedDraft {
	text: string;
	reply: { text: string; who?: string } | null;
	/** Last change, ms since epoch: old drafts are dropped. */
	at: number;
	/** Changes with the draft, shared by all windows restoring it. */
	revision?: string;
	attachments?: string;
}

export type SavedDrafts = Record<string, SavedDraft>;

/** A draft untouched this long is dropped. */
export const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** At most this many drafts are kept, the most recent first. */
export const MAX_DRAFTS = 50;
/** Text longer than this is not saved: it would crowd out the other settings in localStorage. */
export const MAX_CHARS = 100_000;

const isDraft = (v: unknown): v is SavedDraft => {
	if (!v || typeof v !== "object") return false;
	const d = v as Partial<SavedDraft>;
	return typeof d.text === "string" && typeof d.at === "number" && (d.reply === null || (typeof d.reply === "object" && typeof d.reply?.text === "string"));
};

/** Drop broken, empty, stale and surplus entries. Pure: returns a new object. */
export function pruneDrafts(all: unknown, now: number): SavedDrafts {
	if (!all || typeof all !== "object") return {};
	const kept = Object.entries(all as Record<string, unknown>)
		.filter((e): e is [string, SavedDraft] => isDraft(e[1]))
		.filter(([, d]) => (d.text.trim() || d.reply || (typeof d.attachments === "string" && d.attachments)) && d.text.length <= MAX_CHARS && now - d.at < MAX_AGE_MS)
		.sort((a, b) => b[1].at - a[1].at)
		.slice(0, MAX_DRAFTS);
	return Object.fromEntries(kept);
}

let cache: SavedDrafts | null = null;
const all = (): SavedDrafts => (cache ??= pruneDrafts(read<unknown>(K.drafts, {}), Date.now()));

const listeners = new Set<(key: string | null) => void>();
/** Called with the changed key, or null when everything may have changed. Returns an unsubscribe. */
export function onSavedDraftChange(fn: (key: string | null) => void): () => void {
	listeners.add(fn);
	return () => void listeners.delete(fn);
}
const notify = (key: string | null): void => {
	for (const fn of [...listeners]) {
		try {
			fn(key);
		} catch {
			/* a broken listener must not break saving */
		}
	}
};

// Other conversation windows share the draft map. Invalidate snapshots before the next write.
if (typeof window !== "undefined" && window.addEventListener) window.addEventListener("storage", e => {
	if (e.key !== K.drafts && e.key !== null) return;
	cache = null;
	notify(null);
});

/** Keys that hold a saved draft (text or reply). */
export function listDraftKeys(): string[] {
	return Object.keys(all());
}

export function draftStorageKey(server: string | null | undefined, session: string | null): string {
	return JSON.stringify([server ?? "", session ?? ""]);
}

/** Claim a legacy session-only draft only if this installation has one possible server. */
export function claimLegacyDraft(key: string, legacy: string, soleServer: boolean): void {
	if (!soleServer) return;
	const map = pruneDrafts(read<unknown>(K.drafts, {}), Date.now());
	if (!Object.hasOwn(map, legacy) || Object.hasOwn(map, key)) return;
	const previous = map[legacy]!;
	map[key] = { ...previous, revision: uid() };
	delete map[legacy];
	cache = map;
	write(K.drafts, map);
	notify(null);
}

/** Read through localStorage when a window opens or docks, before its storage event arrives. */
export function freshDraft(key: string): SavedDraft | null {
	cache = null;
	return loadDraft(key);
}

export function loadDraft(key: string): SavedDraft | null {
	return Object.hasOwn(all(), key) ? all()[key]! : null;
}

/** Save (or, when there is nothing worth keeping, forget) the draft of `key`. Writes only when something changed. */
export function saveDraft(key: string, text: string, reply: SavedDraft["reply"], attachments = ""): void {
	const map = pruneDrafts(read<unknown>(K.drafts, {}), Date.now());
	const prev = map[key];
	const keep = (text.trim() !== "" || reply !== null || attachments) && text.length <= MAX_CHARS;
	if (!keep) {
		if (!prev) return;
		delete map[key];
	} else {
		if (prev && prev.text === text && prev.reply?.text === reply?.text && prev.reply?.who === reply?.who && (prev.attachments ?? "") === attachments) return;
		map[key] = { text, reply, at: Date.now(), revision: uid(), ...(attachments && { attachments }) };
	}
	const beforeCount = Object.keys(map).length;
	cache = pruneDrafts(map, Date.now());
	write(K.drafts, cache);
	notify(Object.keys(cache).length < beforeCount ? null : key);
}

export function forgetDraft(key: string): void {
	saveDraft(key, "", null);
}

/** A late acknowledgement cannot consume a later draft, even if its text is identical. */
export function consumeDraft(key: string, revision: string | undefined): boolean {
	if (freshDraft(key)?.revision !== revision) return false;
	forgetDraft(key);
	return true;
}

/** Tests only: drop the in-memory copy so the next call reads storage again. */
export function resetDraftCache(): void {
	cache = null;
	notify(null);
}
