import { createHash, randomUUID } from "node:crypto";
import { copyFile, link, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { previewImage } from "./image-resize.ts";
import type { PreviewResult } from "./image-resize-core.ts";
import { targetsOf } from "./shared/result-links.ts";
import { safePath } from "./tools.ts";

/** Max dimension (px) when shrinking large assistant images so session logs stay light on disk. */
export const SNAPSHOT_MAX_DIM = 2048;
/** Largest source image file we will read into RAM to snapshot. */
const MAX_SNAPSHOT_SOURCE_BYTES = 25 * 1024 * 1024;
/** Largest archived file we will keep on disk if it cannot be shrunk (e.g. GIF/SVG/unshrinkable PNG). */
const MAX_SNAPSHOT_STORED_BYTES = 8 * 1024 * 1024;

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|avif|svg)$/i;
const RESIZABLE_EXT = new Set(["png", "jpg", "jpeg", "webp", "bmp"]);
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Cap retained delete-generation counters so long-running servers do not accumulate dead session IDs. */
const MAX_GEN_ENTRIES = 2000;

const EXT_FOR_MIME: Record<string, string> = {
	"image/jpeg": "jpg",
	"image/png": "png",
	"image/webp": "webp",
	"image/gif": "gif",
	"image/bmp": "bmp",
	"image/avif": "avif",
	"image/svg+xml": "svg",
};

/** Normalize a markdown href or `/files?path=` query into a canonical lookup key. */
export function normalizeMediaPath(raw: string): string {
	let s = raw.trim();
	if (!s) return "";
	s = s.replace(/^file:\/\//i, "");
	if (/^\/[a-z]:[\\/]/i.test(s)) s = s.slice(1);
	s = s.replace(/[?#].*$/, "");
	try {
		s = decodeURIComponent(s);
	} catch {
		/* keep undecoded string */
	}
	s = s.replace(/\\/g, "/").replace(/^\.\//, "");
	return s;
}

function isLocalCandidate(href: string): boolean {
	if (!href) return false;
	if (/^file:\/\/\//i.test(href)) return true;
	if (/^[a-z]:[\\/]/i.test(href)) return true;
	if (href.startsWith("/") && !href.startsWith("//")) return true;
	if (href.startsWith("#") || href.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(href)) return false;
	return !href.split(/[\\/]/).includes("..");
}

/**
 * Extract unique local image paths referenced in assistant markdown (`![alt](path)` and `[label](path.png)`).
 * Mirrors the client's inline-image rules in `client/src/lib/markdown.ts` and `files.ts`.
 */
export function extractAssistantImagePaths(text: string): string[] {
	if (!text) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const dest of targetsOf(text)) {
		if (!dest || !isLocalCandidate(dest)) continue;
		const norm = normalizeMediaPath(dest);
		if (!norm || !IMAGE_EXT_RE.test(norm) || seen.has(norm)) continue;
		seen.add(norm);
		out.push(norm);
	}
	return out;
}

/** Extract all text blocks from a persisted assistant message. */
export function assistantMessageText(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const m = message as { role?: unknown; content?: unknown };
	if (m.role !== "assistant") return "";
	if (typeof m.content === "string") return m.content;
	if (!Array.isArray(m.content)) return "";
	const parts: string[] = [];
	for (const block of m.content) {
		if (block && typeof block === "object" && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string") {
			parts.push((block as { text: string }).text);
		}
	}
	return parts.join("\n");
}

const pathHash = (normalizedPath: string) => createHash("sha256").update(normalizedPath).digest("hex").slice(0, 32);

export interface SessionMediaOptions {
	preview?: (bytes: Uint8Array, maxDim: number, jpegQuality?: number) => Promise<PreviewResult | null>;
	maxDim?: number;
	maxSourceBytes?: number;
	maxStoredBytes?: number;
	maxGenEntries?: number;
}

/**
 * Stores bounded snapshots of assistant-referenced images per session under `<dataDir>/session-media/<sessionId>/`.
 * Message refs and the latest-file fallback point to immutable content. Hard links let sessions
 * share bytes without a global reference count: normal deletion and orphan cleanup release them.
 */
export class SessionMedia {
	private readonly previewFn: (bytes: Uint8Array, maxDim: number, jpegQuality?: number) => Promise<PreviewResult | null>;
	private readonly maxDim: number;
	private readonly maxSourceBytes: number;
	private readonly maxStoredBytes: number;
	private readonly maxGenEntries: number;
	/** Monotonic counter per session; incremented on delete so in-flight captures never resurrect a deleted folder. */
	private readonly gen = new Map<string, number>();
	private readonly forkChecks = new Map<string, symbol>();
	private readonly forks = new Map<string, Promise<void>>();
	// Best-effort cross-session deduplication. No global scan, persistent index or image buffers.
	private readonly recent = new Map<string, string>();
	private readonly lanes = [Promise.resolve(), Promise.resolve()];
	private lane = 0;
	private readonly inflight = new Map<string, Promise<void>>();

	constructor(
		private readonly root: string,
		private readonly isAlive: (sessionId: string) => boolean,
		opts: SessionMediaOptions = {},
	) {
		this.previewFn = opts.preview ?? previewImage;
		this.maxDim = opts.maxDim ?? SNAPSHOT_MAX_DIM;
		this.maxSourceBytes = opts.maxSourceBytes ?? MAX_SNAPSHOT_SOURCE_BYTES;
		this.maxStoredBytes = opts.maxStoredBytes ?? MAX_SNAPSHOT_STORED_BYTES;
		this.maxGenEntries = opts.maxGenEntries ?? MAX_GEN_ENTRIES;
	}

	private sessionDir(sessionId: string): string | null {
		if (!SAFE_SESSION_ID.test(sessionId)) return null;
		return join(this.root, sessionId);
	}

	/** Archive any existing local images referenced in `text` for `sessionId`. Never throws. */
	async captureFromText(sessionId: string, dirs: readonly string[], text: string, snapshot: string): Promise<void> {
		const dir = this.sessionDir(sessionId);
		if (!dir || !dirs.length || !text) return;
		const paths = extractAssistantImagePaths(text);
		if (!paths.length) return;
		const startGen = this.gen.get(sessionId) ?? 0;
		this.forkChecks.delete(sessionId);
		const jobs = paths.map((p) => this.captureOne(sessionId, dir, dirs, p, startGen, snapshot));
		await Promise.allSettled(jobs);
	}

	private captureOne(sessionId: string, dir: string, dirs: readonly string[], normPath: string, startGen: number, snapshot: string): Promise<void> {
		const hash = pathHash(normPath);
		const key = `${sessionId}\0${hash}`;
		const prev = this.inflight.get(key) ?? this.forks.get(sessionId);
		// Bound concurrent reads and codec jobs even for a large gallery.
		const lane = this.lane++ % this.lanes.length;
		const next = Promise.allSettled([prev, this.lanes[lane]]).then(async () => {
			if (!this.stillLive(sessionId, startGen)) return;
			let abs = "";
			let info;
			for (const base of dirs) {
				try {
					abs = safePath(base, normPath);
				} catch {
					continue;
				}
				try {
					info = await stat(abs);
				} catch {
					continue;
				}
				if (info.isFile()) break;
				info = undefined;
			}
			if (!info || info.size <= 0 || info.size > this.maxSourceBytes) return;

			let raw: Buffer;
			try {
				raw = await readFile(abs);
			} catch {
				return;
			}
			if (!this.stillLive(sessionId, startGen)) return;

			const origExt = extname(abs).slice(1).toLowerCase() || "png";
			let outBytes: Uint8Array = raw;
			let outExt = origExt === "jpeg" ? "jpg" : origExt;

			if (RESIZABLE_EXT.has(origExt) && raw.byteLength > this.maxStoredBytes) {
				try {
					const shrunk = await this.previewFn(raw, this.maxDim, 82);
					if (shrunk && shrunk.bytes.byteLength > 0 && shrunk.bytes.byteLength < raw.byteLength) {
						outBytes = shrunk.bytes;
						outExt = EXT_FOR_MIME[shrunk.mimeType] ?? outExt;
					}
				} catch {
					/* fall back to original bytes if within stored limit */
				}
			}

			if (outBytes.byteLength > this.maxStoredBytes) return;
			if (!this.stillLive(sessionId, startGen)) return;

			await mkdir(dir, { recursive: true });
			if (!this.stillLive(sessionId, startGen)) {
				await rm(dir, { recursive: true, force: true }).catch(() => {});
				return;
			}

			const name = `${createHash("sha256").update(outBytes).digest("hex")}.${outExt}`;
			const target = join(dir, name);
			const tmp = join(dir, `.${randomUUID()}.tmp`);
			try {
				const prior = this.recent.get(name);
				if (!await stat(target).catch(() => null)) {
					const linked = prior && await link(prior, target).then(() => true, () => false);
					if (!linked) {
						await writeFile(tmp, outBytes);
						await rename(tmp, target);
					}
				}
				this.recent.set(name, target);
				if (this.recent.size > 512) this.recent.delete(this.recent.keys().next().value!);
				if (!this.stillLive(sessionId, startGen)) return;
				// Publish only after the complete blob is readable. A legacy path-only image
				// stays untouched for older messages, even after new captures at that path.
				for (const ref of [pathHash(`${snapshot}\0${normPath}`), hash]) {
					await writeFile(tmp, name);
					await rename(tmp, join(dir, `ref-${ref}`));
				}
			} catch {
				await unlink(tmp).catch(() => {});
			} finally {
				if (!this.stillLive(sessionId, startGen)) await rm(dir, { recursive: true, force: true }).catch(() => {});
			}
		});
		this.lanes[lane] = next.catch(() => {});
		const tracked = next.finally(() => {
			if (this.inflight.get(key) === tracked) this.inflight.delete(key);
		});
		this.inflight.set(key, tracked);
		return tracked;
	}

	private stillLive(sessionId: string, startGen: number): boolean {
		return (this.gen.get(sessionId) ?? 0) === startGen && this.isAlive(sessionId);
	}

	/** Snapshot lookups never substitute another message's latest-file ref. */
	async resolve(sessionId: string, queryPath: string, snapshot?: string, dirs: readonly string[] = []): Promise<string | null> {
		const dir = this.sessionDir(sessionId);
		if (!dir) return null;
		// The client already stripped the fragment and decoded the path once.
		const norm = queryPath.replace(/\\/g, "/").replace(/^\.\//, "");
		if (!norm || !IMAGE_EXT_RE.test(norm)) return null;
		const hash = pathHash(norm);
		const ref = snapshot ? pathHash(`${snapshot}\0${norm}`) : hash;
		const readRef = () => readFile(join(dir, `ref-${ref}`), "utf8").catch(() => "");
		const pending = this.inflight.get(`${sessionId}\0${hash}`) ?? this.forks.get(sessionId);
		let name = await readRef();
		if (!name && pending) {
			await pending.catch(() => {});
			name = await readRef();
		}
		if (/^[a-f0-9]{64}\.(png|jpg|gif|webp|bmp|avif|svg)$/.test(name)) return join(dir, name);
		// Old archives used the path hash and either the original or a preview extension.
		for (const ext of new Set([extname(norm).slice(1).toLowerCase().replace(/^jpeg$/, "jpg"), "jpg", "png"])) {
			const file = join(dir, `${hash}.${ext}`);
			const legacy = await stat(file).catch(() => null);
			if (!legacy?.isFile()) continue;
			if (snapshot) {
				// A pre-versioning preview cannot belong to a newer reply. Prefer an
				// untouched full-size original, but not a later workspace replacement.
				if (legacy.mtimeMs < Number(snapshot.split("-")[1])) return null;
				for (const base of dirs) {
					const live = await stat(safePath(base, queryPath)).catch(() => null);
					if (live?.isFile()) return live.mtimeMs <= legacy.mtimeMs ? null : file;
				}
			}
			return file;
		}
		return null;
	}

	/** The event-driven copy can still be running when the branch opens. Never discard the only archived copy. */
	async forkReady(fromId: string, toId: string, onReady?: () => void): Promise<boolean> {
		const src = this.sessionDir(fromId), dst = this.sessionDir(toId);
		if (!src || !dst || fromId === toId) return false;
		const pending = () => this.forks.has(fromId) || this.forks.has(toId) || [...this.inflight.keys()].some(key => key.startsWith(`${fromId}\0`) || key.startsWith(`${toId}\0`));
		if (pending()) return false;
		const check = Symbol();
		this.forkChecks.set(fromId, check);
		this.forkChecks.set(toId, check);
		try {
			let files: string[] = [];
			try { files = await readdir(src); }
			catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") return false; }
			for (const name of files) {
				if (name.startsWith(".") || name.endsWith(".tmp")) continue;
				const a = join(src, name), b = join(dst, name);
				try {
					const [left, right] = await Promise.all([stat(a), stat(b)]);
					if (!left.isFile() || !right.isFile() || left.size !== right.size) return false;
					if (left.ino && left.dev === right.dev && left.ino === right.ino) continue;
					if (left.size > this.maxStoredBytes || !(await readFile(a)).equals(await readFile(b))) return false;
				} catch { return false; }
			}
			// Replacing a snapshot while reading invalidates the check, even if the capture already finished.
			if (pending() || this.forkChecks.get(fromId) !== check || this.forkChecks.get(toId) !== check) return false;
			onReady?.();
			return true;
		} finally {
			for (const id of [fromId, toId]) if (this.forkChecks.get(id) === check) this.forkChecks.delete(id);
		}
	}

	/** Copy (hardlink when possible) a session's snapshots to a forked session. */
	async fork(fromId: string, toId: string): Promise<void> {
		const copy = this.copyFork(fromId, toId);
		this.forks.set(toId, copy);
		try { await copy; } catch { /* best effort; forkReady still checks every file */ } finally { this.forks.delete(toId); }
	}

	private async copyFork(fromId: string, toId: string): Promise<void> {
		const srcDir = this.sessionDir(fromId);
		const dstDir = this.sessionDir(toId);
		if (!srcDir || !dstDir) return;
		const startGen = this.gen.get(toId) ?? 0;
		const pending = [...this.inflight].filter(([key]) => key.startsWith(`${fromId}\0`)).map(([, job]) => job);
		await Promise.allSettled([this.forks.get(fromId), ...pending]);
		let entries: string[];
		try {
			entries = await readdir(srcDir);
		} catch {
			return;
		}
		const files = entries.filter((name) => !name.startsWith(".") && !name.endsWith(".tmp"));
		if (!files.length || !this.stillLive(toId, startGen)) return;
		await mkdir(dstDir, { recursive: true });
		for (const name of files) {
			if (!this.stillLive(toId, startGen)) break;
			const src = join(srcDir, name);
			const dst = join(dstDir, name);
			try {
				await link(src, dst);
			} catch {
				// forkReady must not mistake a partially written fallback copy for a finished snapshot.
				const tmp = join(dstDir, `.${randomUUID()}.tmp`);
				try {
					await copyFile(src, tmp);
					await rename(tmp, dst);
				} catch {
					await unlink(tmp).catch(() => {});
				}
			}
		}
		if (!this.stillLive(toId, startGen)) {
			await rm(dstDir, { recursive: true, force: true }).catch(() => {});
		}
	}

	/** Delete all archived snapshots for a deleted session. */
	async delete(sessionId: string): Promise<void> {
		this.forkChecks.delete(sessionId);
		this.gen.set(sessionId, (this.gen.get(sessionId) ?? 0) + 1);
		if (this.gen.size > this.maxGenEntries) {
			for (const id of this.gen.keys()) {
				if (this.gen.size <= this.maxGenEntries) break;
				if (id !== sessionId && !this.isAlive(id)) this.gen.delete(id);
			}
		}
		const dir = this.sessionDir(sessionId);
		if (!dir) return;
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}

	/**
	 * Remove archived snapshot folders whose session no longer exists (e.g. after an ungraceful shutdown
	 * mid-delete). Non-directory files and unsafe names are ignored. Returns the number of folders removed.
	 */
	async sweepOrphans(): Promise<number> {
		let entries;
		try {
			entries = await readdir(this.root, { withFileTypes: true });
		} catch {
			return 0;
		}
		let removed = 0;
		for (const entry of entries) {
			if (!entry.isDirectory() || !SAFE_SESSION_ID.test(entry.name)) continue;
			if (this.isAlive(entry.name)) continue;
			try {
				await rm(join(this.root, entry.name), { recursive: true, force: true });
				removed++;
			} catch { /* best effort */ }
		}
		return removed;
	}
}
