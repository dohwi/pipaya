import type { Attachment as DraftAttachment } from "../images";
import type { FileDraft } from "../files";

export interface ComposerMemoryDraft {
	revision?: string;
	text: string;
	attachments: DraftAttachment[];
	files: FileDraft[];
	reply: { text: string; who?: string } | null;
}

const MAX_FORGOTTEN = 200;
export const MAX_MEMORY_DRAFTS = 100;
const forgottenDrafts = new Set<string>();
/** Ref-counted keys currently mounted in a live Composer pane so LRU eviction never revokes active preview blob URLs. */
const mountedDrafts = new Map<string, number>();

const listeners = new Set<(key: string) => void>();
/** Called with the changed key whenever a memory draft is stored or dropped. Returns an unsubscribe. */
export function onMemoryDraftChange(fn: (key: string) => void): () => void {
	listeners.add(fn);
	return () => void listeners.delete(fn);
}
const notify = (key: string): void => {
	for (const fn of [...listeners]) {
		try {
			fn(key);
		} catch {
			/* a broken listener must not break drafts */
		}
	}
};

/** Does the draft hold anything worth keeping (text, a reply quote, pictures or files)? */
export const isMemoryDraftNonEmpty = (d: ComposerMemoryDraft | undefined): boolean =>
	!!d && (d.text.trim() !== "" || d.reply !== null || d.attachments.length > 0 || d.files.length > 0);

function releasePreviews(files: readonly FileDraft[]): void {
	for (const f of files) if (f.preview) URL.revokeObjectURL(f.preview);
}

/** Mark a session draft key as actively shown by a mounted Composer pane. Returns a release function. */
export function claimMemoryDraft(sessionId: string): () => void {
	mountedDrafts.set(sessionId, (mountedDrafts.get(sessionId) ?? 0) + 1);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		const next = (mountedDrafts.get(sessionId) ?? 0) - 1;
		if (next <= 0) mountedDrafts.delete(sessionId);
		else mountedDrafts.set(sessionId, next);
	};
}

/**
 * Unsent input per session ("" = new chat); outlives the Composer component so switching sessions keeps what was typed,
 * including in-memory attachments and files. Deleted sessions drop their entry via `forgetMemoryDraft`.
 */
export const memoryDrafts = new Map<string, ComposerMemoryDraft>();

/** Store a session's unsent draft, refreshing LRU order and revoking thumbnail blob URLs of any evicted older draft. */
export function setMemoryDraft(sessionId: string, draft: ComposerMemoryDraft): void {
	memoryDrafts.delete(sessionId);
	memoryDrafts.set(sessionId, draft);
	notify(sessionId);
	if (memoryDrafts.size <= MAX_MEMORY_DRAFTS) return;
	for (const key of [...memoryDrafts.keys()]) {
		if (memoryDrafts.size <= MAX_MEMORY_DRAFTS) break;
		if (key === sessionId || mountedDrafts.has(key)) continue;
		const oldest = memoryDrafts.get(key);
		memoryDrafts.delete(key);
		if (oldest) releasePreviews(oldest.files);
		notify(key);
	}
}

/** Drop a stored memory draft without touching its previews (the composer still shows them). */
export function deleteMemoryDraft(sessionId: string): void {
	if (memoryDrafts.delete(sessionId)) notify(sessionId);
}

/** Drop a stored memory draft and revoke any thumbnail blob URLs it owned (without marking the session deleted). */
export function releaseMemoryDraft(sessionId: string): void {
	const existing = memoryDrafts.get(sessionId);
	if (!existing) return;
	memoryDrafts.delete(sessionId);
	releasePreviews(existing.files);
	notify(sessionId);
}

export function isDraftForgotten(sessionId: string): boolean {
	return !!sessionId && forgottenDrafts.has(sessionId);
}

export function forgetMemoryDraft(sessionId: string): void {
	if (!sessionId) return;
	releaseMemoryDraft(sessionId);
	forgottenDrafts.add(sessionId);
	notify(sessionId);
	if (forgottenDrafts.size > MAX_FORGOTTEN) {
		const oldest = forgottenDrafts.values().next().value;
		if (oldest !== undefined) forgottenDrafts.delete(oldest);
	}
}
