import { sniffImage } from "@shared/image-header";

/** Personal display overrides only. Never modify the skill, role, MCP config or extension package. */
export type ItemKind = "skill" | "role" | "mcp" | "client" | "server";
export const presets = ["🌐", "🔍", "🎨", "🤖", "🛡️", "⚡", "📁", "📝", "📚", "🔗", "📦", "🧩", "💻", "📱", "🧠", "🔧", "🚀", "⭐"];
export const pngPrefix = "data:image/png;base64,";

export function itemInitial(name: string): string {
	return Array.from(name.trim())[0]?.toUpperCase() || "?";
}

export function itemTone(name: string): string {
	const tones = ["info", "ok", "peer", "warn", "danger"];
	let hash = 0;
	for (const c of name) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
	return tones[hash % tones.length];
}

/** Compressed size alone does not bound the bitmap allocated by the decoder. */
export async function checkIconFile(file: File): Promise<"invalid" | "large" | null> {
	if (file.size > 5 * 1024 * 1024) return "large";
	const info = sniffImage(new Uint8Array(await file.arrayBuffer()));
	if (!info?.width || !info.height || info.mimeType === "image/gif" || info.mimeType !== file.type) return "invalid";
	return info.width > 4096 || info.height > 4096 ? "large" : null;
}

export function validIcon(value: unknown): string | null {
	if (typeof value !== "string") return null;
	if (presets.includes(value)) return value;
	return value.length <= 32768 && /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]+=*$/.test(value) ? value : null;
}

// Keep images out of localStorage (space shared with connection settings). Array keys
// isolate servers and kinds; project items use their source path, not their display name.
export type IconKey = [string, ItemKind, string];
const store = "icons";
let opening: Promise<IDBDatabase> | undefined;
function database() {
	return opening ??= new Promise<IDBDatabase>((resolve, reject) => {
		const req = indexedDB.open("pipaya_item_icons", 1);
		req.onupgradeneeded = () => req.result.createObjectStore(store);
		req.onerror = () => { opening = undefined; reject(req.error); };
		req.onsuccess = () => {
			const db = req.result;
			db.onclose = () => { opening = undefined; };
			db.onversionchange = () => { db.close(); opening = undefined; };
			resolve(db);
		};
	});
}

export async function loadItemIcon(key: IconKey): Promise<string | null> {
	const db = await database();
	return new Promise((resolve, reject) => {
		const req = db.transaction(store).objectStore(store).get(key);
		req.onerror = () => reject(req.error);
		req.onsuccess = () => resolve(validIcon(req.result));
	});
}

async function update(change: (s: IDBObjectStore) => void) {
	const db = await database();
	return new Promise<void>((resolve, reject) => {
		const tx = db.transaction(store, "readwrite");
		tx.oncomplete = () => resolve();
		tx.onabort = () => reject(tx.error);
		change(tx.objectStore(store));
	});
}

// The marketplace and installed list can both be mounted, as can two views of one skill.
const changes = new EventTarget();
export function watchItemIcon(key: IconKey, show: (value: string | null) => void) {
	const id = JSON.stringify(key);
	let pending = true;
	const changed = (event: Event) => {
		pending = false;
		show((event as CustomEvent<string | null>).detail);
	};
	changes.addEventListener(id, changed);
	void loadItemIcon(key).then((value) => { if (pending) show(value); }, () => {});
	return () => {
		pending = false;
		changes.removeEventListener(id, changed);
	};
}

export async function saveItemIcon(key: IconKey, value: string | null) {
	if (value !== null && !validIcon(value)) throw new TypeError("Invalid icon");
	await update((s) => value === null ? s.delete(key) : s.put(value, key));
	changes.dispatchEvent(new CustomEvent(JSON.stringify(key), { detail: value }));
}

/** Only after a successful edit. Move both keys in one transaction and notify any mounted rows. */
export async function renameMcpIcon(serverId: string, from: string, to: string) {
	if (from === to) return;
	const oldKey: IconKey = [serverId, "mcp", from];
	const newKey: IconKey = [serverId, "mcp", to];
	let value: string | null = null;
	await update((s) => {
		const read = s.get(oldKey);
		read.onsuccess = () => {
			value = validIcon(read.result);
			if (value) s.put(value, newKey);
			else s.delete(newKey);
			s.delete(oldKey);
		};
	});
	changes.dispatchEvent(new CustomEvent(JSON.stringify(oldKey), { detail: null }));
	changes.dispatchEvent(new CustomEvent(JSON.stringify(newKey), { detail: value }));
}

export function forgetServerIcons(serverId: string) {
	// The second component is always a string. An array sorts after every string.
	void update((s) => s.delete(IDBKeyRange.bound([serverId], [serverId, []]))).catch(() => {});
}
