import { isDraftForgotten, isMemoryDraftNonEmpty, memoryDrafts } from "./memory-drafts";
import { attachmentsSignature, storedAttachments } from "./saved-attachments";
import { freshDraft, type SavedDraft } from "./saved-drafts";

/** A successful write alone isn't enough: the receiving window must be able to read
 * this exact body and attachment set, including an edit made during the transaction. */
export async function draftReadable(key: string, revision: string | undefined, text: string, reply: SavedDraft["reply"], signature: string): Promise<boolean> {
	const saved = freshDraft(key);
	if (saved?.revision !== revision || (saved?.attachments ?? "|") !== signature ||
		(saved?.text ?? "") !== (text.trim() || reply || signature !== "|" ? text : "") ||
		saved?.reply?.text !== reply?.text || saved?.reply?.who !== reply?.who) return false;
	if (!saved?.attachments) return true; // unreferenced IDB rows are never restored
	const files = await storedAttachments(saved.legacyFiles ?? key);
	return !!files && attachmentsSignature(files.images, files.files) === signature && freshDraft(key)?.revision === revision;
}

interface PendingDraft {
	key: string;
	revision: string | undefined;
	text: string;
	reply: SavedDraft["reply"];
	signature: string;
	files: Promise<boolean>;
}

/** The editor can change both while IndexedDB writes and while we verify the write.
 * Never hand off a stale body or a file set belonging to a different conversation. */
export async function verifyDraftWrite(draft: PendingDraft, unchanged: () => boolean): Promise<boolean> {
	if (!await draft.files || !unchanged()) return false;
	return await draftReadable(draft.key, draft.revision, draft.text, draft.reply, draft.signature) && unchanged();
}

const writers = new Map<() => Promise<boolean>, () => string>();

export function registerDraftWriter(key: () => string, writer: () => Promise<boolean>) {
	writers.set(writer, key);
	return () => { writers.delete(writer); };
}

export async function flushDrafts(key?: string): Promise<boolean> {
	try {
		const active = [...writers].filter(([, current]) => !key || current() === key);
		if (active.length || !key) return (await Promise.all(active.map(([write]) => write()))).every(Boolean);
		// An inactive tab can still own the only copy of an oversized draft or a failed IDB write.
		const kept = memoryDrafts.get(key);
		const saved = freshDraft(key);
		if (kept && kept.revision === saved?.revision) {
			return await draftReadable(key, kept.revision, kept.text, kept.reply, attachmentsSignature(kept.attachments, kept.files));
		}
		return !saved?.attachments || await draftReadable(key, saved.revision, saved.text, saved.reply, saved.attachments);
	} catch {
		return false;
	}
}

/** An update loses inactive editors too. Verify their stashed copies without writing over another window. */
export async function flushUpdateDrafts(): Promise<boolean> {
	if (!await flushDrafts()) return false;
	const mounted = new Set([...writers.values()].map(current => current()));
	for (const [key, draft] of memoryDrafts) {
		if (mounted.has(key) || isDraftForgotten(key) || !isMemoryDraftNonEmpty(draft)) continue;
		if (freshDraft(key)?.revision !== draft.revision) continue; // sent, deleted or superseded
		if (!await flushDrafts(key)) return false;
	}
	return true;
}
