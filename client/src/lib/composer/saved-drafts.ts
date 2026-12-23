import { attachmentsSignature, storedAttachments } from "./saved-attachments";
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
	/** A claimed draft can still reference its original IDB row until the attachments change. */
	legacyFiles?: string;
	/** Recovery copy / claim tombstone, never offered to the editor again. */
	archived?: boolean;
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
		.filter(([, d]) => !d.archived && (d.text.trim() || d.reply || (typeof d.attachments === "string" && d.attachments)) && d.text.length <= MAX_CHARS && now - d.at < MAX_AGE_MS)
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

export function draftStorageKey(server: string | null | undefined, session: string | null, workdir = "."): string {
	// Keep the existing key for the default folder and for every real session.
	if (!session && workdir !== ".") return JSON.stringify([server ?? "", "", workdir]);
	return JSON.stringify([server ?? "", session ?? ""]);
}

// Keep recovery copies out of the active LRU. The original legacy key and its IDB row
// stay readable by the old client, with the same 30-day lifetime as before.
function readMap(): SavedDrafts | null {
	let raw: string | null;
	try { raw = localStorage.getItem(K.drafts); } catch { return null; }
	if (!raw) return {};
	let parsed: unknown;
	try { parsed = JSON.parse(raw); } catch { return {}; }
	const now = Date.now();
	const archived = Object.entries(parsed ?? {}).filter(([, d]) => isDraft(d) && d.archived && now - d.at < MAX_AGE_MS);
	return { ...pruneDrafts(parsed, now), ...Object.fromEntries(archived) };
}

function commit(map: SavedDrafts, key: string | null): boolean {
	const active = pruneDrafts(map, Date.now());
	for (const [id, draft] of Object.entries(map)) {
		if (!draft.archived && !Object.hasOwn(active, id)) {
			delete map[id];
			key = null;
		}
	}
	write(K.drafts, map);
	cache = null;
	try {
		if (localStorage.getItem(K.drafts) !== JSON.stringify(map)) return false;
	} catch { return false; }
	cache = active;
	notify(key);
	return true;
}

/** Removing a server later must not make ambiguous legacy data eligible for import.
 * Remember the first possible owner even for sessions nobody has opened yet. */
export function observeDraftServers(servers: readonly { id: string }[]): string | null {
	if (!servers.length) return null;
	const sole = servers.length === 1 ? servers[0]!.id : null;
	const owner = read<string | null | undefined>(K.legacyDraftOwner, undefined);
	if (owner === null || owner === sole) return owner;
	const next = owner === undefined ? sole : null;
	write(K.legacyDraftOwner, next);
	return read<string | null>(K.legacyDraftOwner, null) === next ? next : null;
}

/** Publish the text and the exact attachment reference in one localStorage write. Never
 * move/delete the IDB source: a failed write is a no-op, not a partial migration. */
export async function claimLegacyDraft(server: string, legacy: string, untouched: () => boolean): Promise<boolean> {
	const key = draftStorageKey(server, legacy);
	const eligible = () => observeDraftServers(read<{ id: string }[]>(K.servers, [])) === server;
	if (!server || !eligible()) return false;
	try {
		const source = await storedAttachments(legacy);
		// Pruning is once per startup. A long-lived window can still see expired rows
		// after the corresponding claim marker has aged out of localStorage.
		if (source && Date.now() - source.at >= MAX_AGE_MS) return false;
		const files = source && (source.images.length || source.files.length) ? attachmentsSignature(source.images, source.files) : "";
		if (!files && !freshDraft(legacy)) return false;
		const scopedFiles = await storedAttachments(key);
		const map = readMap();
		if (!map || !eligible()) return false;
		const old = Object.hasOwn(map, legacy) ? map[legacy] : undefined;
		if (old?.archived || (!old && !files)) return false;
		const conflict = Object.hasOwn(map, key) || !!scopedFiles;
		// A cancelled read alone is not a claim. Keep it available for the next restore.
		if (!conflict && !untouched()) return false;
		const claim = !conflict && (!old?.attachments || old.attachments === files);
		const original = old ?? { text: "", reply: null, at: source!.at };
		// Text and files were persisted independently. Never retire the marker before
		// either source, even when the attachment was saved just before the upgrade.
		const at = Math.max(original.at, source?.at ?? 0);
		map[legacy] = { ...original, at, archived: true };
		if (claim) map[key] = { ...original, at, revision: uid(), ...(files && { attachments: files, legacyFiles: legacy }) };
		return commit(map, null) && claim;
	} catch {
		return false;
	}
}

/** Read through localStorage when a window opens or docks, before its storage event arrives. */
export function freshDraft(key: string): SavedDraft | null {
	cache = null;
	return loadDraft(key);
}

export function loadDraft(key: string): SavedDraft | null {
	return Object.hasOwn(all(), key) ? all()[key]! : null;
}

/**
 * Save (or, when there is nothing worth keeping, forget) the draft of `key`. Writes only when something changed.
 * `revision`: the draft moved here from another key and keeps its name, which a retried send is recognized by.
 */
export function saveDraft(key: string, text: string, reply: SavedDraft["reply"], attachments = "", revision?: string): boolean {
	if (text.length > MAX_CHARS) return false;
	const map = readMap();
	if (!map) return false;
	const prev = Object.hasOwn(map, key) ? map[key] : undefined;
	if (prev?.archived) return false;
	if (!text.trim() && !reply && !attachments) {
		if (!prev) return true;
		delete map[key];
	} else {
		const sameFiles = (prev?.attachments ?? "") === attachments;
		if (prev && prev.text === text && prev.reply?.text === reply?.text && prev.reply?.who === reply?.who && sameFiles) return true;
		map[key] = { text, reply, at: Date.now(), revision: revision ?? uid(), ...(attachments && { attachments }),
			...(sameFiles && prev?.legacyFiles !== undefined && { legacyFiles: prev.legacyFiles }) };
	}
	return commit(map, key);
}

export function forgetDraft(key: string): void {
	saveDraft(key, "", null);
}

/** A late acknowledgement cannot consume a later draft, even if its text is identical. */
export function consumeDraft(key: string, revision: string | undefined): boolean {
	if (freshDraft(key)?.revision !== revision) return false;
	return saveDraft(key, "", null);
}

/** Tests only: drop the in-memory copy so the next call reads storage again. */
export function resetDraftCache(): void {
	cache = null;
	notify(null);
}
