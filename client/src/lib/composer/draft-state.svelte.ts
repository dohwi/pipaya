/**
 * Which conversations hold unsent composer input (non-whitespace text, a reply quote, pictures or files), as a reactive
 * flag per key: `hasDraft(id)` re-runs only when that one conversation flips. It never touches agent `Activity`.
 *
 * Four sources are tracked separately and merged per key, so none clobbers another:
 * - saved text/reply (localStorage, `saved-drafts.ts`), loaded synchronously;
 * - saved attachments (IndexedDB), hydrated asynchronously;
 * - the in-memory draft of a conversation that is not on screen (`memory-drafts.ts`);
 * - the mounted Composer, which reports its input at once (no 300 ms save wait) and wins for its own key.
 */
import { SvelteSet } from "svelte/reactivity";
import { isDraftForgotten, isMemoryDraftNonEmpty, memoryDrafts, onMemoryDraftChange } from "./memory-drafts";
import { listAttachmentKeys, onSavedAttachmentChange } from "./saved-attachments";
import { draftStorageKey, listDraftKeys, loadDraft, onSavedDraftChange } from "./saved-drafts";

interface Live {
	text: boolean;
	/** null: not known yet (stored attachments are still being read): keep the stored state. */
	att: boolean | null;
}

const shown = new SvelteSet<string>();
const savedText = new Set<string>();
const savedAtt = new Set<string>();
/** Keys whose attachments changed since the running scan started: the scan's view of them is stale. */
const touched = new Set<string>();
const live = new Map<string, Map<string, Live>>();
let scanGen = 0;
let stops: (() => void)[] = [];

function compute(key: string): boolean {
	if (isDraftForgotten(key)) return false;
	const mem = memoryDrafts.get(key);
	const owners = live.get(key);
	if (owners && owners.size > 0) {
		let anyText = false;
		let anyKnownAtt = false;
		let anyAttTrue = false;
		for (const l of owners.values()) {
			if (l.text) anyText = true;
			if (l.att !== null) {
				anyKnownAtt = true;
				if (l.att) anyAttTrue = true;
			}
		}
		if (anyText || anyAttTrue) return true;
		if (anyKnownAtt) return false;
		return savedAtt.has(key) || (mem?.attachments.length ?? 0) + (mem?.files.length ?? 0) > 0;
	}
	return savedText.has(key) || savedAtt.has(key) || isMemoryDraftNonEmpty(mem);
}

function recompute(key: string): void {
	if (!key) return;
	const on = compute(key);
	if (on) shown.add(key);
	else shown.delete(key);
}

function recomputeAll(): void {
	const keys = new Set<string>([...shown, ...savedText, ...savedAtt, ...live.keys(), ...memoryDrafts.keys()]);
	for (const k of keys) recompute(k);
}

function loadSavedText(): void {
	savedText.clear();
	for (const k of listDraftKeys()) savedText.add(k);
}

async function hydrateAttachments(): Promise<void> {
	const gen = ++scanGen;
	touched.clear();
	const keys = await listAttachmentKeys();
	if (gen !== scanGen) return;
	const scanned = new Set(keys);
	const prev = [...savedAtt];
	for (const k of prev) if (!touched.has(k) && !scanned.has(k)) savedAtt.delete(k);
	for (const k of scanned) if (!touched.has(k)) savedAtt.add(k);
	for (const k of new Set([...prev, ...scanned])) recompute(k);
}

/** Start tracking (idempotent): load saved text now, read stored attachments in the background. Call once at app start. */
export function initDraftState(): void {
	if (stops.length) return;
	loadSavedText();
	stops = [
		onSavedDraftChange((key) => {
			if (key === null) {
				loadSavedText();
				recomputeAll();
				return;
			}
			if (loadDraft(key) !== null) savedText.add(key);
			else savedText.delete(key);
			recompute(key);
		}),
		onSavedAttachmentChange((key, has) => {
			touched.add(key);
			if (has) savedAtt.add(key);
			else savedAtt.delete(key);
			recompute(key);
		}),
		onMemoryDraftChange((key) => recompute(key)),
	];
	recomputeAll();
	void hydrateAttachments();
}

/** Reactive: does conversation `id` hold unsent input? Subscribes to that key only. */
export function hasDraft(id: string, server?: string | null): boolean {
	return shown.has(server === undefined ? id : draftStorageKey(server, id));
}

/** A mounted Composer's input, reported as it changes. `owner` isolates multiple Composers for the same id (e.g. quick modal). */
export function setLiveDraft(id: string, hasTextOrReply: boolean, hasAttachments: boolean | null, owner = "default"): void {
	if (!id) return;
	let owners = live.get(id);
	if (!owners) {
		owners = new Map();
		live.set(id, owners);
	}
	owners.set(owner, { text: hasTextOrReply, att: hasAttachments });
	recompute(id);
}

/** A Composer left `id` (unmount or switch): call after its input was stashed, so any other live owner or stored source takes over. */
export function clearLiveDraft(id: string, owner = "default"): void {
	if (!id) return;
	const owners = live.get(id);
	if (!owners || !owners.delete(owner)) return;
	if (owners.size === 0) live.delete(id);
	recompute(id);
}

/** Saved drafts were replaced underneath us (durable settings restored): read everything again. */
export function refreshDraftState(): void {
	if (!stops.length) {
		initDraftState();
		return;
	}
	loadSavedText();
	recomputeAll();
	void hydrateAttachments();
}

/** Tests only: forget everything and stop listening. */
export function resetDraftState(): void {
	for (const stop of stops) stop();
	stops = [];
	scanGen++;
	savedText.clear();
	savedAtt.clear();
	touched.clear();
	live.clear();
	shown.clear();
}
