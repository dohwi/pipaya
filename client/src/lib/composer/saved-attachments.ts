import type { AnnotationDraft, Attachment } from "../images";
import { uploadFileToDraft, type FileDraft } from "../files";

/**
 * Pictures and files attached to the composer's unsent message, kept on this device so they survive a restart. They are
 * too big for localStorage (megabytes of base64), so they live in IndexedDB, per server and session like the text
 * in saved-drafts.ts. Previews are not stored: they are rebuilt from the data (a data: URL for a picture, a blob: URL for
 * a file's thumbnail).
 */
export interface StoredAttachments {
	images: { id: string; name: string; data: string; mimeType: string; editVersion?: number; annotation?: AnnotationDraft }[];
	files: { id: string; name: string; data: string; size: number; mimeType: string }[];
	/** Last change, ms since epoch: old entries are dropped. */
	at: number;
}

/** Where the entries are kept: IndexedDB in the app, a Map in tests. */
export interface AttachmentStore {
	get(key: string): Promise<unknown>;
	put(key: string, value: StoredAttachments): Promise<void>;
	delete(key: string): Promise<void>;
	entries(): Promise<[string, unknown][]>;
}

/** Same limits as the text drafts. */
export const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_ENTRIES = 50;

/** A short fingerprint of what is attached: saving is skipped while it does not change. */
export const attachmentsSignature = (images: readonly Pick<Attachment, "id" | "editVersion">[], files: readonly { id: string }[]): string =>
	[...images.map((x) => x.editVersion ? `${x.id}:${x.editVersion}` : x.id), "|", ...files.map((x) => x.id)].join(",");

export function toStored(images: readonly Attachment[], files: readonly FileDraft[], at: number): StoredAttachments {
	return {
		images: images.map(({ id, name, data, mimeType, editVersion, annotation }) => ({ id, name, data, mimeType, ...(editVersion && { editVersion }), ...(annotation && { annotation: plainAnnotation(annotation) }) })),
		files: files.map(({ id, name, data, size, mimeType }) => ({ id, name, data, size, mimeType })),
		at,
	};
}

// IndexedDB cannot clone a Svelte proxy. Store only the current drawing (no undo history or preview URLs).
function plainAnnotation({original, marks}: AnnotationDraft): AnnotationDraft {
	return { original: { data: original.data, mimeType: original.mimeType }, marks: marks.map(m => {
		if (m.kind === "pen") return { ...m, points: m.points.map(p => ({ ...p })) };
		if (m.kind === "text") return { ...m, at: { ...m.at } };
		return { ...m, from: { ...m.from }, to: { ...m.to } };
	}) };
}
function validAnnotation(v: AnnotationDraft | undefined): boolean {
	if (!v || !v.original || typeof v.original.data !== "string" || !v.original.data || !["image/png", "image/jpeg"].includes(v.original.mimeType) || !Array.isArray(v.marks) || !v.marks.length) return false;
	const point = (p: { x: number; y: number }) => p && Number.isFinite(p.x) && Number.isFinite(p.y);
	return v.marks.every(m => m && Number.isFinite(m.width) && m.width > 0 && typeof m.color === "string" && (
		m.kind === "pen" ? Array.isArray(m.points) && m.points.every(point) : m.kind === "text" ? typeof m.text === "string" && point(m.at) : (m.kind === "box" || m.kind === "arrow" || m.kind === "line") && point(m.from) && point(m.to)));
}

const isStored = (v: unknown): v is StoredAttachments => {
	if (!v || typeof v !== "object") return false;
	const s = v as Partial<StoredAttachments>;
	const ok = (x: unknown) => !!x && typeof x === "object" && typeof (x as { data?: unknown }).data === "string" && typeof (x as { mimeType?: unknown }).mimeType === "string";
	return typeof s.at === "number" && Array.isArray(s.images) && Array.isArray(s.files) && s.images.every(ok) && s.files.every(ok);
};

/** Back to what the composer holds, previews rebuilt. Null for a broken or empty entry. */
export function fromStored(v: unknown): { images: Attachment[]; files: FileDraft[] } | null {
	if (!isStored(v) || (!v.images.length && !v.files.length)) return null;
	return {
		images: v.images.map(({ annotation, ...x }) => ({ ...x, ...(validAnnotation(annotation) && { annotation }), preview: `data:${x.mimeType};base64,${x.data}` })),
		files: v.files.map((f) => uploadFileToDraft(f, f.id)),
	};
}

/** The keys to delete: broken, stale, and all but the most recent `MAX_ENTRIES`. */
export function staleKeys(entries: [string, unknown][], now: number): string[] {
	const good = entries.filter((e): e is [string, StoredAttachments] => isStored(e[1]) && now - e[1].at < MAX_AGE_MS).sort((a, b) => b[1].at - a[1].at);
	const keep = new Set(good.slice(0, MAX_ENTRIES).map(([k]) => k));
	return entries.map(([k]) => k).filter((k) => !keep.has(k));
}

/* ---------- IndexedDB ---------- */

const DB_NAME = "pipaya_composer_drafts";
const STORE = "attachments";

let dbPromise: Promise<IDBDatabase | null> | null = null;
function db(): Promise<IDBDatabase | null> {
	if (typeof indexedDB === "undefined") return Promise.resolve(null);
	return (dbPromise ??= new Promise((resolve) => {
		try {
			const req = indexedDB.open(DB_NAME, 1);
			req.onupgradeneeded = () => {
				if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
			};
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => resolve(null);
		} catch {
			resolve(null);
		}
	}));
}

/** A missing key is not a failed transaction: migration must never confuse the two. */
async function run<T>(mode: IDBTransactionMode, fallback: T, make: (s: IDBObjectStore) => IDBRequest): Promise<T> {
	const d = await db();
	if (!d) throw new Error("Draft storage unavailable");
	return new Promise((resolve, reject) => {
		try {
			const tx = d.transaction(STORE, mode);
			const req = make(tx.objectStore(STORE));
			tx.oncomplete = () => resolve((req.result as T) ?? fallback);
			tx.onabort = () => reject(tx.error);
		} catch (error) {
			reject(error);
		}
	});
}

const idb: AttachmentStore = {
	get: (key) => run<unknown>("readonly", null, (s) => s.get(key)),
	put: async (key, value) => {
		if (await run<IDBValidKey | null>("readwrite", null, (s) => s.put(value, key)) !== key) throw new Error("Draft storage unavailable");
	},
	delete: async (key) => {
		const d = await db();
		if (!d) throw new Error("Draft storage unavailable");
		await new Promise<void>((resolve, reject) => {
			const tx = d.transaction(STORE, "readwrite");
			tx.oncomplete = () => resolve();
			tx.onabort = () => reject(tx.error);
			tx.objectStore(STORE).delete(key);
		});
	},
	entries: async () => {
		const keys = await run<IDBValidKey[]>("readonly", [], (s) => s.getAllKeys());
		const values = await run<unknown[]>("readonly", [], (s) => s.getAll());
		return keys.length === values.length ? keys.map((k, i) => [String(k), values[i]] as [string, unknown]) : [];
	},
};

let store: AttachmentStore = idb;
let pruned: Promise<void> | null = null;

/** Tests only: use another store. */
export function useAttachmentStore(s: AttachmentStore): void {
	store = s;
	pruned = null;
}

/** Old entries go once per app start, before the first read. */
function prune(): Promise<void> {
	return (pruned ??= store
		.entries()
		.then((all) => Promise.all(staleKeys(all, Date.now()).map((k) => store.delete(k))))
		.then(
			() => undefined,
			() => undefined,
		));
}

const listeners = new Set<(key: string, has: boolean) => void>();
/** Called after attachments of `key` were stored (`has` true) or dropped. */
export function onSavedAttachmentChange(fn: (key: string, has: boolean) => void): () => void {
	listeners.add(fn);
	return () => void listeners.delete(fn);
}
const notify = (key: string, has: boolean): void => {
	for (const fn of [...listeners]) {
		try {
			fn(key, has);
		} catch {
			/* a broken listener must not break saving */
		}
	}
};

/** Keys that hold a usable (non-empty, well-formed) attachment entry. IndexedDB errors give []. */
export async function listAttachmentKeys(): Promise<string[]> {
	try {
		await prune();
		return (await store.entries()).filter(([, v]) => fromStored(v) !== null).map(([k]) => k);
	} catch {
		return [];
	}
}

/** Strict read for migration and handoff. A missing row is the only successful empty read. */
export async function storedAttachments(key: string): Promise<StoredAttachments | null> {
	await prune();
	const value = await store.get(key);
	if (value == null) return null;
	if (!isStored(value)) throw new Error("Invalid draft attachments");
	return value;
}

export async function loadAttachments(key: string, expected?: string): Promise<{ images: Attachment[]; files: FileDraft[] } | null> {
	try {
		const value = await storedAttachments(key);
		if (!value || (expected !== undefined && attachmentsSignature(value.images, value.files) !== expected)) return null;
		return fromStored(value);
	} catch {
		return null;
	}
}

/** Save what is attached under `key`; nothing attached deletes the entry. */
export async function saveAttachments(key: string, images: readonly Attachment[], files: readonly FileDraft[]): Promise<boolean> {
	try {
		if (!images.length && !files.length) await store.delete(key);
		else await store.put(key, toStored(images, files, Date.now()));
		notify(key, images.length > 0 || files.length > 0);
		return true;
	} catch {
		return false;
	}
}

export function forgetAttachments(key: string): void {
	notify(key, false);
	void store.delete(key).then(
		() => undefined,
		() => undefined,
	);
}
