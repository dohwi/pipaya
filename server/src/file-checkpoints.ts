import type { Database, Statement } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, lstatSync, realpathSync } from "node:fs";
import { chmod, lstat, mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { withPathLock } from "./tools.ts";

/** Maximum file size (2 MiB) snapshotted into SQLite; larger files are recorded as skipped. */
export const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
/** Maximum checkpoint rows retained per session before oldest turns are pruned. */
export const DEFAULT_MAX_CHECKPOINTS_PER_SESSION = 200;
/** Maximum total snapshot content bytes retained per session before oldest turns are pruned. */
export const DEFAULT_MAX_BYTES_PER_SESSION = 32 * 1024 * 1024;
/** Maximum total snapshot content bytes retained globally across all sessions (LRU by turn created_at). */
export const DEFAULT_MAX_GLOBAL_BYTES = 128 * 1024 * 1024;

export type SkippedReason =
	| "too_large"
	| "binary"
	| "outside_workspace"
	| "symlink_escape"
	| "sensitive_path"
	| "not_a_file"
	| "limit_exceeded"
	| "write_error"
	| "read_error";

export type ConflictReason = "modified" | "deleted";
export type RewindMode = "files_only" | "files_and_chat";

export interface CheckpointTurnFile {
	relPath: string;
	action: "restore" | "delete" | "skip";
	skippedReason?: string | null;
}

export interface CheckpointTurnSummary {
	turnSeq: number;
	fileCount: number;
	createdAt: number;
	files: CheckpointTurnFile[];
}

export interface RewindFileItem {
	id: number;
	path: string;
	action: "restore" | "delete" | "skip";
	conflict: boolean;
	conflictReason?: ConflictReason | null;
	skippedReason?: string | null;
}

export interface RewindExecutionResult {
	applied: boolean;
	partial: boolean;
	dryRun: boolean;
	mode: RewindMode;
	turnSeq: number;
	files: RewindFileItem[];
	conflicts: string[];
	restored: string[];
	deleted: string[];
	skipped: { path: string; reason: string }[];
	failed: { path: string; reason: string }[];
	/** Canonical paths touched on disk so callers can invalidate read trackers. */
	touchedPaths: string[];
	/** Canonical paths whose disk restore/delete succeeded (used for selective DB cleanup on partial failure). */
	succeededPaths: string[];
}

export interface CheckpointLimits {
	maxFileBytes?: number;
	maxCheckpointsPerSession?: number;
	maxBytesPerSession?: number;
	maxGlobalBytes?: number;
}

interface CheckpointRow {
	id: number;
	session_id: string;
	turn_seq: number;
	path: string;
	rel_path: string;
	existed: number;
	before_content: Uint8Array | null;
	before_hash: string | null;
	before_mode: number | null;
	after_hash: string | null;
	size_bytes: number;
	skipped_reason: string | null;
	/** Set when a later write to the same file in the same turn found something the agent's earlier write did not leave. */
	mid_turn_change: string | null;
	created_at: number;
}

export interface PendingCapture {
	kind: "existing_row" | "new_row";
	sessionId: string;
	turnSeq: number;
	path: string;
	relPath: string;
	existed: boolean;
	beforeContent: Uint8Array | null;
	beforeHash: string | null;
	beforeMode: number | null;
	sizeBytes: number;
	skippedReason: SkippedReason | null;
	/** An external change seen right before this write, when the turn already wrote the same file. */
	midTurnChange: ConflictReason | null;
}

function sha256(data: Buffer | Uint8Array | string): string {
	return createHash("sha256").update(data).digest("hex");
}

function isBinaryBuffer(buf: Uint8Array): boolean {
	// NUL byte in the file strongly indicates binary content.
	return buf.includes(0);
}

const NOFOLLOW_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

/**
 * Safely read a regular file without following leaf symlinks (`O_NOFOLLOW`) and without buffering
 * files larger than `maxBytes` into RAM.
 */
async function readBoundedNoFollow(
	filePath: string,
	maxBytes: number,
): Promise<
	| { status: "ok"; buf: Buffer; mode: number; size: number }
	| { status: "enoent" }
	| { status: "symlink" }
	| { status: "not_a_file" }
	| { status: "too_large"; size: number; mode: number }
	| { status: "error" }
> {
	let fh: Awaited<ReturnType<typeof open>> | null = null;
	try {
		fh = await open(filePath, NOFOLLOW_FLAGS);
		const st = await fh.stat();
		if (!st.isFile()) return { status: "not_a_file" };
		const mode = st.mode & 0o777;
		if (st.size > maxBytes) return { status: "too_large", size: st.size, mode };
		const buf = await fh.readFile();
		if (buf.length > maxBytes) return { status: "too_large", size: buf.length, mode };
		return { status: "ok", buf, mode, size: buf.length };
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT") return { status: "enoent" };
		if (code === "ELOOP") return { status: "symlink" };
		if (code === "ENXIO") return { status: "not_a_file" };
		return { status: "error" };
	} finally {
		await fh?.close().catch(() => {});
	}
}

/**
 * Stream-hash a regular file via `O_NOFOLLOW` so multi-GB disk files cannot OOM the server during
 * rewind conflict detection.
 */
async function hashFileNoFollow(
	filePath: string,
): Promise<
	| { status: "ok"; hash: string }
	| { status: "enoent" }
	| { status: "symlink" }
	| { status: "not_a_file" }
	| { status: "error" }
> {
	let fh: Awaited<ReturnType<typeof open>> | null = null;
	try {
		fh = await open(filePath, NOFOLLOW_FLAGS);
		const st = await fh.stat();
		if (!st.isFile()) return { status: "not_a_file" };
		const hasher = createHash("sha256");
		const chunk = Buffer.allocUnsafe(64 * 1024);
		let pos = 0;
		for (;;) {
			const { bytesRead } = await fh.read(chunk, 0, chunk.length, pos);
			if (bytesRead === 0) break;
			hasher.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
			pos += bytesRead;
		}
		return { status: "ok", hash: hasher.digest("hex") };
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT") return { status: "enoent" };
		if (code === "ELOOP") return { status: "symlink" };
		if (code === "ENXIO") return { status: "not_a_file" };
		return { status: "error" };
	} finally {
		await fh?.close().catch(() => {});
	}
}

function normalizeRelPath(rel: string): string {
	return sep === "\\" ? rel.replaceAll("\\", "/") : rel;
}

function escapesRoot(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/**
 * Resolve `abs` using `realpathSync` on the deepest existing ancestor, then re-append any
 * non-existent trailing segments.
 */
function realWithTail(abs: string): string {
	const tail: string[] = [];
	for (let cur = abs; ; cur = dirname(cur)) {
		try {
			return resolve(realpathSync(cur), ...tail.reverse());
		} catch {
			if (dirname(cur) === cur) return abs;
			tail.push(cur.slice(dirname(cur).length + 1));
		}
	}
}

const SENSITIVE_DIRS = new Set([".git", ".ssh", ".gnupg", ".aws", ".kube", ".docker"]);
const SENSITIVE_EXACT_NAMES = new Set([
	".env",
	".npmrc",
	".yarnrc",
	".yarnrc.yml",
	".pypirc",
	".netrc",
	"_netrc",
	".git-credentials",
	".htpasswd",
	".pgpass",
	".my.cnf",
	"credentials",
	"credentials.json",
	"service-account.json",
	"service_account.json",
	"token",
	".token",
	"token.json",
	"token.txt",
	"secrets",
	".secrets",
	"master.key",
	"vault.json",
	"vault.yml",
	"vault.yaml",
	"id_rsa",
	"id_ed25519",
	"id_ecdsa",
	"id_dsa",
]);
const SENSITIVE_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx"];
const SECRET_DATA_EXTENSIONS = [".json", ".yml", ".yaml", ".env", ".txt", ".toml", ".ini", ".conf", ".cfg", ".pem", ".key"];

function normalizePathSegment(seg: string): string {
	// Strip NTFS Alternate Data Streams (`file:$DATA`) and trailing dots/spaces that Windows normalizes away.
	return seg.split(":")[0]!.replace(/[. ]+$/, "").toLowerCase();
}

/**
 * Return true if `normRel` (forward-slash normalized workspace-relative path) matches a sensitive
 * secret/credential/key path that must never be read or snapshotted into SQLite.
 */
export function isSensitiveRelPath(normRel: string): boolean {
	const segments = normRel.split("/").filter(Boolean);
	if (segments.length === 0) return false;
	for (const seg of segments) {
		if (SENSITIVE_DIRS.has(normalizePathSegment(seg))) return true;
	}
	const base = normalizePathSegment(segments[segments.length - 1]!);
	if (!base) return false;
	if (SENSITIVE_EXACT_NAMES.has(base)) return true;
	if (base.startsWith(".env.")) return true;
	if (
		(base.startsWith("secrets.") || base.startsWith(".secrets.") || base.startsWith("secret.")) &&
		SECRET_DATA_EXTENSIONS.some((ext) => base.endsWith(ext))
	) {
		return true;
	}
	if (base.endsWith("-credentials.json") || base.endsWith("_credentials.json")) return true;
	if (!base.endsWith(".pub") && /^(id_rsa|id_ed25519|id_ecdsa|id_dsa)\./.test(base)) return true;
	for (const ext of SENSITIVE_EXTENSIONS) {
		if (base.endsWith(ext)) return true;
	}
	return false;
}

/**
 * Inspect whether `rawFile` is safely contained within `workspaceRoot` without traversing or
 * targeting a symlink, and is not inside `.git/` or a sensitive credential/key path.
 */
export function validateWorkspacePath(
	workspaceRoot: string,
	rawFile: string,
): { ok: true; canonicalPath: string; relPath: string } | { ok: false; reason: SkippedReason; relPath: string; canonicalPath: string } {
	let rootReal: string;
	try {
		rootReal = realpathSync(workspaceRoot);
	} catch {
		rootReal = resolve(workspaceRoot);
	}
	const abs = resolve(rawFile);
	const rawRel = normalizeRelPath(relative(rootReal, abs));

	// Fast lexical check against both workspaceRoot and its realpath.
	const lexOutside = escapesRoot(resolve(workspaceRoot), abs) && escapesRoot(rootReal, abs);
	if (lexOutside) {
		return { ok: false, reason: "outside_workspace", relPath: rawRel || abs, canonicalPath: abs };
	}

	// Check every existing path component from rootReal down to abs for symlinks.
	// First derive the lexical path rooted at rootReal.
	const rootedAbs = escapesRoot(rootReal, abs) ? resolve(rootReal, relative(resolve(workspaceRoot), abs)) : abs;
	const relFromRoot = relative(rootReal, rootedAbs);
	if (!relFromRoot || relFromRoot === "." || escapesRoot(rootReal, rootedAbs)) {
		return { ok: false, reason: "outside_workspace", relPath: rawRel || abs, canonicalPath: rootedAbs };
	}

	const normRel = normalizeRelPath(relFromRoot);
	if (isSensitiveRelPath(normRel)) {
		return { ok: false, reason: "sensitive_path", relPath: normRel, canonicalPath: rootedAbs };
	}

	// Walk segments from rootReal to detect any symlink along the path or at the leaf.
	const segments = relFromRoot.split(sep).filter(Boolean);
	let cur = rootReal;
	for (const seg of segments) {
		cur = join(cur, seg);
		try {
			const st = lstatSync(cur);
			if (st.isSymbolicLink()) {
				return { ok: false, reason: "symlink_escape", relPath: normRel, canonicalPath: rootedAbs };
			}
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code === "ENOENT") {
				// Remaining segments don't exist yet; safe because all existing ancestors were non-symlinks inside rootReal.
				break;
			}
			return { ok: false, reason: "read_error", relPath: normRel, canonicalPath: rootedAbs };
		}
	}

	// Final realpath boundary check.
	const resolvedReal = realWithTail(rootedAbs);
	if (escapesRoot(rootReal, resolvedReal)) {
		return { ok: false, reason: "symlink_escape", relPath: normRel, canonicalPath: resolvedReal };
	}
	const resolvedNormRel = normalizeRelPath(relative(rootReal, resolvedReal));
	if (!resolvedNormRel || resolvedNormRel === ".") {
		return { ok: false, reason: "outside_workspace", relPath: normRel, canonicalPath: resolvedReal };
	}
	if (isSensitiveRelPath(resolvedNormRel)) {
		return { ok: false, reason: "sensitive_path", relPath: resolvedNormRel, canonicalPath: resolvedReal };
	}

	return { ok: true, canonicalPath: resolvedReal, relPath: resolvedNormRel };
}

async function safeRestoreFile(workspaceRoot: string, targetPath: string, content: Uint8Array, mode: number | null): Promise<void> {
	const preCheck = validateWorkspacePath(workspaceRoot, targetPath);
	if (!preCheck.ok) {
		throw new Error(`refusing to restore unsafe path (${preCheck.reason})`);
	}
	await mkdir(dirname(preCheck.canonicalPath), { recursive: true });
	// Re-validate parent directory and leaf right before writing so a concurrent symlink swap cannot be followed.
	const postDirCheck = validateWorkspacePath(workspaceRoot, preCheck.canonicalPath);
	if (!postDirCheck.ok) {
		throw new Error(`refusing to restore unsafe path (${postDirCheck.reason})`);
	}
	let existingStat: Awaited<ReturnType<typeof lstat>> | null = null;
	try {
		const st = await lstat(postDirCheck.canonicalPath);
		if (st.isSymbolicLink() || !st.isFile()) {
			throw new Error("refusing to overwrite non-regular file or symlink");
		}
		existingStat = st;
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
	}

	const myUid = typeof process.getuid === "function" ? process.getuid() : undefined;
	const writeInPlace = existingStat !== null && (existingStat.nlink > 1 || (myUid !== undefined && existingStat.uid !== myUid));
	if (writeInPlace) {
		// Preserve hardlink inode and file ownership (mirrors tools.ts atomicWriteFile).
		const flags = fsConstants.O_WRONLY | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
		let fh: Awaited<ReturnType<typeof open>> | null = null;
		try {
			fh = await open(postDirCheck.canonicalPath, flags);
			const st = await fh.stat();
			if (!st.isFile()) throw new Error("refusing to overwrite non-regular file");
			await fh.writeFile(content);
			if (mode !== null && Number.isInteger(mode) && (myUid === undefined || st.uid === myUid)) {
				await fh.chmod(mode & 0o777).catch(() => {});
			}
		} finally {
			await fh?.close().catch(() => {});
		}
		return;
	}

	const tmp = join(dirname(postDirCheck.canonicalPath), `.pipaya-rewind-${process.pid}-${randomBytes(6).toString("hex")}`);
	try {
		await writeFile(tmp, content, { mode: 0o600, flag: "wx" });
		if (mode !== null && Number.isInteger(mode)) {
			await chmod(tmp, mode & 0o777).catch(() => {});
		}
		await rename(tmp, postDirCheck.canonicalPath);
	} catch (err) {
		await unlink(tmp).catch(() => {});
		throw err;
	}
}

export class FileCheckpoints {
	private readonly maxFileBytes: number;
	private readonly maxCheckpointsPerSession: number;
	private readonly maxBytesPerSession: number;
	private readonly maxGlobalBytes: number;

	private readonly stmtHasRow: Statement;
	private readonly stmtInsert: Statement;
	private readonly stmtUpdateAfter: Statement;
	private readonly stmtListSession: Statement;
	private readonly stmtListFromTurn: Statement;
	private readonly stmtDeleteFromTurn: Statement;
	private readonly stmtDeletePathFromTurn: Statement;
	private readonly stmtSessionStats: Statement;
	private readonly stmtOldestTurns: Statement;
	private readonly stmtDeleteTurn: Statement;
	private readonly stmtGlobalBytes: Statement;
	private readonly stmtOldestGlobalTurns: Statement;
	private readonly stmtBumpHistoryRevision: Statement;

	constructor(private readonly db: Database, limits: CheckpointLimits = {}) {
		this.maxFileBytes = limits.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
		this.maxCheckpointsPerSession = limits.maxCheckpointsPerSession ?? DEFAULT_MAX_CHECKPOINTS_PER_SESSION;
		this.maxBytesPerSession = limits.maxBytesPerSession ?? DEFAULT_MAX_BYTES_PER_SESSION;
		this.maxGlobalBytes = limits.maxGlobalBytes ?? DEFAULT_MAX_GLOBAL_BYTES;

		this.stmtHasRow = db.query("SELECT id, after_hash FROM file_checkpoints WHERE session_id = $sid AND turn_seq = $turn AND path = $path LIMIT 1");
		this.stmtInsert = db.query(`
			INSERT OR IGNORE INTO file_checkpoints
				(session_id, turn_seq, path, rel_path, existed, before_content, before_hash, before_mode, after_hash, size_bytes, skipped_reason, created_at)
			VALUES
				($sid, $turn, $path, $rel, $existed, $content, $bhash, $bmode, $ahash, $size, $skipped, $t)
		`);
		this.stmtUpdateAfter = db.query(`
			UPDATE file_checkpoints
			SET after_hash = $ahash, mid_turn_change = COALESCE($mchange, mid_turn_change)
			WHERE session_id = $sid AND turn_seq = $turn AND path = $path
		`);
		this.stmtListSession = db.query(`
			SELECT id, session_id, turn_seq, path, rel_path, existed, before_hash, after_hash, size_bytes, skipped_reason, created_at
			FROM file_checkpoints
			WHERE session_id = $sid
			ORDER BY turn_seq ASC, id ASC
		`);
		this.stmtListFromTurn = db.query(`
			SELECT id, session_id, turn_seq, path, rel_path, existed, before_content, before_hash, before_mode, after_hash, size_bytes, skipped_reason, mid_turn_change, created_at
			FROM file_checkpoints
			WHERE session_id = $sid AND turn_seq >= $turn
			ORDER BY turn_seq ASC, id ASC
		`);
		this.stmtDeleteFromTurn = db.query("DELETE FROM file_checkpoints WHERE session_id = $sid AND turn_seq >= $turn");
		this.stmtDeletePathFromTurn = db.query("DELETE FROM file_checkpoints WHERE session_id = $sid AND turn_seq >= $turn AND path = $path");
		this.stmtSessionStats = db.query("SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(before_content)), 0) AS bytes FROM file_checkpoints WHERE session_id = $sid");
		this.stmtOldestTurns = db.query("SELECT DISTINCT turn_seq FROM file_checkpoints WHERE session_id = $sid ORDER BY turn_seq ASC");
		this.stmtDeleteTurn = db.query("DELETE FROM file_checkpoints WHERE session_id = $sid AND turn_seq = $turn");
		this.stmtGlobalBytes = db.query("SELECT COALESCE(SUM(LENGTH(before_content)), 0) AS bytes FROM file_checkpoints");
		this.stmtOldestGlobalTurns = db.query(
			"SELECT session_id, turn_seq, MIN(created_at) AS oldest FROM file_checkpoints GROUP BY session_id, turn_seq ORDER BY oldest ASC",
		);
		this.stmtBumpHistoryRevision = db.query("UPDATE sessions SET history_revision = history_revision + 1 WHERE id = $sid");
	}

	/**
	 * Capture the pre-mutation state of `rawFile` before `write` or `edit` modifies it.
	 * Must be called inside the tool's per-path lock. Does not write to SQLite until `afterWrite`
	 * confirms the file mutation succeeded.
	 */
	async beforeWrite(sessionId: string, turnSeq: number | undefined, workspaceRoot: string, rawFile: string): Promise<PendingCapture | null> {
		if (turnSeq === undefined || !Number.isInteger(turnSeq) || turnSeq < 0) return null;

		const check = validateWorkspacePath(workspaceRoot, rawFile);
		const existing = this.stmtHasRow.get({ sid: sessionId, turn: turnSeq, path: check.canonicalPath }) as { id: number; after_hash: string | null } | null;
		if (existing) {
			// A later write to the same file in this turn reuses the turn's first snapshot, so the disk is no
			// longer compared with anything afterwards. Compare it here, also when the session has moved to another
			// folder since: a rewind would otherwise overwrite an edit (or deletion) someone made in between without
			// reporting it. A file that cannot be read may hold such an edit, so it counts as one.
			let midTurnChange: ConflictReason | null = null;
			if (existing.after_hash !== null) {
				const disk = await hashFileNoFollow(check.canonicalPath);
				if (disk.status === "enoent") midTurnChange = "deleted";
				else if (disk.status !== "ok" || disk.hash !== existing.after_hash) midTurnChange = "modified";
			}
			return {
				kind: "existing_row",
				sessionId,
				turnSeq,
				path: check.canonicalPath,
				relPath: check.relPath,
				existed: true,
				beforeContent: null,
				beforeHash: null,
				beforeMode: null,
				sizeBytes: 0,
				// Seen from the folder the session moved to, the path may count as sensitive. The row was captured as an
				// ordinary file, so its hash goes on being kept: without one a rewind could not tell a later user's edit.
				skippedReason: check.ok || existing.after_hash !== null ? null : check.reason,
				midTurnChange,
			};
		}

		if (!check.ok) {
			// Skip recording paths outside the workspace; keep in-workspace symlink/sensitive entries as skipped markers.
			if (check.reason === "outside_workspace") return null;
			return {
				kind: "new_row",
				sessionId,
				turnSeq,
				path: check.canonicalPath,
				relPath: check.relPath,
				existed: true,
				beforeContent: null,
				beforeHash: null,
				beforeMode: null,
				sizeBytes: 0,
				skippedReason: check.reason,
				midTurnChange: null,
			};
		}

		const readRes = await readBoundedNoFollow(check.canonicalPath, this.maxFileBytes);
		if (readRes.status === "enoent") {
			return {
				kind: "new_row",
				sessionId,
				turnSeq,
				path: check.canonicalPath,
				relPath: check.relPath,
				existed: false,
				beforeContent: null,
				beforeHash: null,
				beforeMode: null,
				sizeBytes: 0,
				skippedReason: null,
				midTurnChange: null,
			};
		}
		if (readRes.status === "symlink") {
			return {
				kind: "new_row",
				sessionId,
				turnSeq,
				path: check.canonicalPath,
				relPath: check.relPath,
				existed: true,
				beforeContent: null,
				beforeHash: null,
				beforeMode: null,
				sizeBytes: 0,
				skippedReason: "symlink_escape",
				midTurnChange: null,
			};
		}
		if (readRes.status === "not_a_file") {
			return {
				kind: "new_row",
				sessionId,
				turnSeq,
				path: check.canonicalPath,
				relPath: check.relPath,
				existed: true,
				beforeContent: null,
				beforeHash: null,
				beforeMode: null,
				sizeBytes: 0,
				skippedReason: "not_a_file",
				midTurnChange: null,
			};
		}
		if (readRes.status === "too_large") {
			// The content is not stored, but the bytes are readable: keep its hash so a later row can still be
			// checked against this one (see `rewind`'s chain check).
			const hashed = await hashFileNoFollow(check.canonicalPath);
			return {
				kind: "new_row",
				sessionId,
				turnSeq,
				path: check.canonicalPath,
				relPath: check.relPath,
				existed: true,
				beforeContent: null,
				beforeHash: hashed.status === "ok" ? hashed.hash : null,
				beforeMode: readRes.mode,
				sizeBytes: readRes.size,
				skippedReason: "too_large",
				midTurnChange: null,
			};
		}
		if (readRes.status === "error") {
			return {
				kind: "new_row",
				sessionId,
				turnSeq,
				path: check.canonicalPath,
				relPath: check.relPath,
				existed: true,
				beforeContent: null,
				beforeHash: null,
				beforeMode: null,
				sizeBytes: 0,
				skippedReason: "read_error",
				midTurnChange: null,
			};
		}

		if (isBinaryBuffer(readRes.buf)) {
			// Content is not stored, but the bytes are readable: keep the hash so the chain stays checkable.
			return {
				kind: "new_row",
				sessionId,
				turnSeq,
				path: check.canonicalPath,
				relPath: check.relPath,
				existed: true,
				beforeContent: null,
				beforeHash: sha256(readRes.buf),
				beforeMode: readRes.mode,
				sizeBytes: readRes.size,
				skippedReason: "binary",
				midTurnChange: null,
			};
		}

		return {
			kind: "new_row",
			sessionId,
			turnSeq,
			path: check.canonicalPath,
			relPath: check.relPath,
			existed: true,
			beforeContent: new Uint8Array(readRes.buf.buffer, readRes.buf.byteOffset, readRes.buf.byteLength),
			beforeHash: sha256(readRes.buf),
			beforeMode: readRes.mode,
			sizeBytes: readRes.size,
			skippedReason: null,
			midTurnChange: null,
		};
	}

	/**
	 * Persist the captured snapshot (or update `after_hash` if the file was already snapshotted in this turn)
	 * after `write`/`edit` succeeds.
	 */
	afterWrite(capture: PendingCapture, newContent: string): void {
		const afterHash = capture.skippedReason === "sensitive_path" ? null : sha256(Buffer.from(newContent, "utf8"));
		if (capture.kind === "existing_row") {
			this.db.transaction(() => {
				this.stmtUpdateAfter.run({
					sid: capture.sessionId,
					turn: capture.turnSeq,
					path: capture.path,
					ahash: afterHash,
					mchange: capture.midTurnChange,
				});
				this.stmtBumpHistoryRevision.run({ sid: capture.sessionId });
			})();
			return;
		}

		const now = Date.now();
		const tx = this.db.transaction(() => {
			const incomingBytes = capture.beforeContent ? capture.beforeContent.byteLength : 0;
			// Prune older turns first (per-session, then global LRU) so room is made for this incoming snapshot.
			this.pruneSession(capture.sessionId, capture.turnSeq, 1, incomingBytes);
			this.pruneGlobal(capture.sessionId, capture.turnSeq, incomingBytes);
			const stats = this.stmtSessionStats.get({ sid: capture.sessionId }) as { cnt: number; bytes: number };
			const globalStats = this.stmtGlobalBytes.get() as { bytes: number };
			let beforeContent = capture.beforeContent;
			const beforeHash = capture.beforeHash;
			let skippedReason = capture.skippedReason;
			// Enforce per-session and global caps even when the current turn alone exceeds the budget.
			if (
				!skippedReason &&
				(stats.cnt + 1 > this.maxCheckpointsPerSession ||
					stats.bytes + incomingBytes > this.maxBytesPerSession ||
					globalStats.bytes + incomingBytes > this.maxGlobalBytes)
			) {
				// The bytes were readable and `beforeHash` is known: keep it so the chain stays checkable.
				beforeContent = null;
				skippedReason = "limit_exceeded";
			}

			this.stmtInsert.run({
				sid: capture.sessionId,
				turn: capture.turnSeq,
				path: capture.path,
				rel: capture.relPath,
				existed: capture.existed ? 1 : 0,
				content: beforeContent,
				bhash: beforeHash,
				bmode: capture.beforeMode,
				ahash: afterHash,
				size: capture.sizeBytes,
				skipped: skippedReason,
				t: now,
			});
			// If a concurrent insert won the UNIQUE race, still update after_hash to latest.
			this.stmtUpdateAfter.run({
				sid: capture.sessionId,
				turn: capture.turnSeq,
				path: capture.path,
				ahash: afterHash,
				mchange: capture.midTurnChange,
			});
			this.stmtBumpHistoryRevision.run({ sid: capture.sessionId });
		});
		tx();
	}

	private pruneSession(sessionId: string, keepTurnSeq: number, reserveRows = 0, reserveBytes = 0): void {
		const stats = this.stmtSessionStats.get({ sid: sessionId }) as { cnt: number; bytes: number };
		if (stats.cnt + reserveRows <= this.maxCheckpointsPerSession && stats.bytes + reserveBytes <= this.maxBytesPerSession) return;

		const turns = this.stmtOldestTurns.all({ sid: sessionId }) as { turn_seq: number }[];
		for (const { turn_seq } of turns) {
			if (turn_seq === keepTurnSeq) break;
			this.stmtDeleteTurn.run({ sid: sessionId, turn: turn_seq });
			const next = this.stmtSessionStats.get({ sid: sessionId }) as { cnt: number; bytes: number };
			if (next.cnt + reserveRows <= this.maxCheckpointsPerSession && next.bytes + reserveBytes <= this.maxBytesPerSession) break;
		}
	}

	private pruneGlobal(keepSessionId: string, keepTurnSeq: number, reserveBytes = 0): void {
		const stats = this.stmtGlobalBytes.get() as { bytes: number };
		if (stats.bytes + reserveBytes <= this.maxGlobalBytes) return;

		const turns = this.stmtOldestGlobalTurns.all() as { session_id: string; turn_seq: number }[];
		for (const { session_id, turn_seq } of turns) {
			if (session_id === keepSessionId && turn_seq === keepTurnSeq) continue;
			const res = this.stmtDeleteTurn.run({ sid: session_id, turn: turn_seq });
			if (res.changes > 0 && session_id !== keepSessionId) {
				this.stmtBumpHistoryRevision.run({ sid: session_id });
			}
			const next = this.stmtGlobalBytes.get() as { bytes: number };
			if (next.bytes + reserveBytes <= this.maxGlobalBytes) break;
		}
	}

	/** List turns that have checkpoints for `sessionId`, ordered oldest-first. */
	listTurns(sessionId: string): CheckpointTurnSummary[] {
		const rows = this.stmtListSession.all({ sid: sessionId }) as Omit<CheckpointRow, "before_content" | "before_mode" | "mid_turn_change">[];
		const byTurn = new Map<number, CheckpointTurnSummary>();
		for (const row of rows) {
			let entry = byTurn.get(row.turn_seq);
			if (!entry) {
				entry = { turnSeq: row.turn_seq, fileCount: 0, createdAt: row.created_at, files: [] };
				byTurn.set(row.turn_seq, entry);
			}
			const action: "restore" | "delete" | "skip" = row.skipped_reason
				? "skip"
				: row.existed === 1
					? "restore"
					: "delete";
			entry.files.push({
				relPath: row.rel_path,
				action,
				skippedReason: row.skipped_reason,
			});
			entry.fileCount = entry.files.length;
		}
		return [...byTurn.values()];
	}

	/** Delete checkpoints at or after `turnSeq` (used after a full rewind or chat truncation). */
	deleteFromTurn(sessionId: string, turnSeq: number): void {
		this.db.transaction(() => {
			const res = this.stmtDeleteFromTurn.run({ sid: sessionId, turn: turnSeq });
			if (res.changes > 0) this.stmtBumpHistoryRevision.run({ sid: sessionId });
		})();
	}

	/** Delete checkpoints at or after `turnSeq` only for specific canonical paths (used after a partial rewind). */
	deletePathsFromTurn(sessionId: string, turnSeq: number, paths: string[]): void {
		this.db.transaction(() => {
			let changed = false;
			for (const path of paths) {
				const res = this.stmtDeletePathFromTurn.run({ sid: sessionId, turn: turnSeq, path });
				if (res.changes > 0) changed = true;
			}
			if (changed) this.stmtBumpHistoryRevision.run({ sid: sessionId });
		})();
	}

	/**
	 * Preview or execute a rewind to the state immediately before `turnSeq`.
	 * When `dryRun` is true, no files or DB rows are modified.
	 * When `dryRun` is false and `force` is false, any external modification conflict aborts
	 * the entire rewind before touching any file on disk.
	 */
	async rewind(
		sessionId: string,
		turnSeq: number,
		workspaceRoot: string,
		opts: { mode?: RewindMode; dryRun?: boolean; force?: boolean; deferCleanup?: boolean } = {},
	): Promise<RewindExecutionResult> {
		const mode: RewindMode = opts.mode ?? "files_only";
		const dryRun = opts.dryRun === true;
		const force = opts.force === true;

		const rows = this.stmtListFromTurn.all({ sid: sessionId, turn: turnSeq }) as CheckpointRow[];
		if (rows.length === 0) {
			return {
				applied: !dryRun && mode === "files_and_chat",
				partial: false,
				dryRun,
				mode,
				turnSeq,
				files: [],
				conflicts: [],
				restored: [],
				deleted: [],
				skipped: [],
				failed: [],
				touchedPaths: [],
				succeededPaths: [],
			};
		}

		// Group checkpoints by canonical path: earliest row gives target `before` state,
		// latest row gives expected `after_hash` for external conflict detection, and the whole
		// chain of rows shows external changes made between the agent's own writes.
		const grouped = new Map<string, CheckpointRow[]>();
		for (const row of rows) {
			const cur = grouped.get(row.path);
			if (cur) cur.push(row);
			else grouped.set(row.path, [row]);
		}

		interface PlanEntry {
			first: CheckpointRow;
			last: CheckpointRow;
			targetPath: string;
			item: RewindFileItem;
			alreadyClean: boolean;
			/** True when the checkpoint was skipped at capture time (binary/too_large/sensitive/etc.), so no snapshot exists. */
			captureSkipped: boolean;
			/** Non-null when a real snapshot exists in DB but cannot be restored in the current workspace/state. */
			planBlockedReason: string | null;
			plannedDiskExists: boolean;
			plannedDiskHash: string | null;
		}

		const plan: PlanEntry[] = [];
		const conflicts: string[] = [];

		for (const pathRows of grouped.values()) {
			const first = pathRows[0]!;
			const last = pathRows[pathRows.length - 1]!;
			if (first.skipped_reason) {
				plan.push({
					first,
					last,
					targetPath: first.path,
					item: {
						id: first.id,
						path: first.rel_path,
						action: "skip",
						conflict: false,
						conflictReason: null,
						skippedReason: first.skipped_reason,
					},
					alreadyClean: false,
					captureSkipped: true,
					planBlockedReason: null,
					plannedDiskExists: false,
					plannedDiskHash: null,
				});
				continue;
			}

			// Re-validate path against current workspace root to prevent symlink escape / path traversal
			// and to detect snapshots captured in a different worktree root.
			const check = validateWorkspacePath(workspaceRoot, first.path);
			if (!check.ok) {
				plan.push({
					first,
					last,
					targetPath: first.path,
					item: {
						id: first.id,
						path: first.rel_path,
						action: "skip",
						conflict: false,
						conflictReason: null,
						skippedReason: check.reason,
					},
					alreadyClean: false,
					captureSkipped: false,
					planBlockedReason: check.reason,
					plannedDiskExists: false,
					plannedDiskHash: null,
				});
				continue;
			}

			const action: "restore" | "delete" = first.existed === 1 ? "restore" : "delete";
			let diskExists = false;
			let diskHash: string | null = null;

			const hashRes = await hashFileNoFollow(check.canonicalPath);
			if (hashRes.status === "symlink" || hashRes.status === "not_a_file" || hashRes.status === "error") {
				const reason = hashRes.status === "symlink" ? "symlink_escape" : hashRes.status === "not_a_file" ? "not_a_file" : "read_error";
				plan.push({
					first,
					last,
					targetPath: check.canonicalPath,
					item: {
						id: first.id,
						path: first.rel_path,
						action: "skip",
						conflict: false,
						conflictReason: null,
						skippedReason: reason,
					},
					alreadyClean: false,
					captureSkipped: false,
					planBlockedReason: reason,
					plannedDiskExists: false,
					plannedDiskHash: null,
				});
				continue;
			}
			if (hashRes.status === "ok") {
				diskExists = true;
				diskHash = hashRes.hash;
			}

			// Determine if already in the desired pre-turn state.
			const alreadyClean =
				(action === "restore" && diskExists && diskHash === first.before_hash) ||
				(action === "delete" && !diskExists);

			// External changes made between the agent's own writes: every row's `before` state must be what the
			// previous row of the same path left behind, and a second write in one turn must still find what the
			// turn's first write left (mid_turn_change). An unknown `before` state counts as a change; a missing
			// `after_hash` on the previous row does not.
			let chainConflict: ConflictReason | null = null;
			for (let i = 0; i < pathRows.length && chainConflict === null; i++) {
				const row = pathRows[i]!;
				if (row.mid_turn_change === "modified" || row.mid_turn_change === "deleted") {
					chainConflict = row.mid_turn_change;
					continue;
				}
				const prev = pathRows[i - 1];
				if (!prev || prev.after_hash === null) continue;
				if (row.existed === 0) chainConflict = "deleted";
				else if (row.before_hash === null) chainConflict = diskExists ? "modified" : "deleted";
				else if (row.before_hash !== prev.after_hash) chainConflict = "modified";
			}

			// Detect external modifications since the agent's latest write.
			let hasConflict = false;
			let conflictReason: ConflictReason | null = null;
			if (!alreadyClean) {
				if (chainConflict) {
					hasConflict = true;
					conflictReason = chainConflict;
				} else if (last.after_hash !== null) {
					if (!diskExists) {
						hasConflict = true;
						conflictReason = "deleted";
					} else if (diskHash !== last.after_hash) {
						hasConflict = true;
						conflictReason = "modified";
					}
				}
			}

			if (hasConflict) conflicts.push(first.rel_path);

			plan.push({
				first,
				last,
				targetPath: check.canonicalPath,
				item: {
					id: first.id,
					path: first.rel_path,
					action,
					conflict: hasConflict,
					conflictReason,
					skippedReason: null,
				},
				alreadyClean,
				captureSkipped: false,
				planBlockedReason: null,
				plannedDiskExists: diskExists,
				plannedDiskHash: diskHash,
			});
		}

		const files = plan.map((p) => p.item);

		if (dryRun || (conflicts.length > 0 && !force)) {
			return {
				applied: false,
				partial: false,
				dryRun,
				mode,
				turnSeq,
				files,
				conflicts,
				restored: [],
				deleted: [],
				skipped: plan
					.filter((p) => p.item.action === "skip")
					.map((p) => ({ path: p.item.path, reason: p.item.skippedReason ?? "skipped" })),
				failed: [],
				touchedPaths: [],
				succeededPaths: [],
			};
		}

		const restored: string[] = [];
		const deleted: string[] = [];
		const skipped: { path: string; reason: string }[] = [];
		const failed: { path: string; reason: string }[] = [];
		const touchedPaths: string[] = [];
		const succeededPaths: string[] = [];
		let abortedOnConflict = false;

		const verifyNoToctouConflict = async (entry: PlanEntry, canonicalPath: string): Promise<"ok" | "clean" | "conflict" | { failed: string }> => {
			const cur = await hashFileNoFollow(canonicalPath);
			if (cur.status === "symlink") return { failed: "symlink_escape" };
			if (cur.status === "not_a_file") return { failed: "not_a_file" };
			if (cur.status === "error") return { failed: "read_error" };
			const curExists = cur.status === "ok";
			const curHash = cur.status === "ok" ? cur.hash : null;
			const nowClean =
				(entry.item.action === "restore" && curExists && curHash === entry.first.before_hash) ||
				(entry.item.action === "delete" && !curExists);
			if (nowClean) return "clean";
			if (force) return "ok";
			if (curExists !== entry.plannedDiskExists || curHash !== entry.plannedDiskHash) {
				entry.item.conflict = true;
				entry.item.conflictReason = !curExists ? "deleted" : "modified";
				if (!conflicts.includes(entry.item.path)) conflicts.push(entry.item.path);
				return "conflict";
			}
			return "ok";
		};

		for (const entry of plan) {
			if (entry.captureSkipped) {
				skipped.push({ path: entry.item.path, reason: entry.item.skippedReason ?? "skipped" });
				continue;
			}
			if (entry.planBlockedReason) {
				failed.push({ path: entry.item.path, reason: entry.planBlockedReason });
				continue;
			}

			if (entry.item.action === "restore") {
				const content = entry.first.before_content ?? new Uint8Array(0);
				const status = await withPathLock<"ok" | "conflict" | "failed">(entry.targetPath, async () => {
					const recheck = validateWorkspacePath(workspaceRoot, entry.targetPath);
					if (!recheck.ok) {
						failed.push({ path: entry.item.path, reason: recheck.reason });
						return "failed";
					}
					const toctou = await verifyNoToctouConflict(entry, recheck.canonicalPath);
					if (toctou === "conflict") return "conflict";
					if (typeof toctou === "object") {
						failed.push({ path: entry.item.path, reason: toctou.failed });
						return "failed";
					}
					if (toctou === "clean") return "ok";
					try {
						await safeRestoreFile(workspaceRoot, recheck.canonicalPath, content, entry.first.before_mode);
						touchedPaths.push(recheck.canonicalPath);
						return "ok";
					} catch {
						failed.push({ path: entry.item.path, reason: "write_error" });
						return "failed";
					}
				});
				if (status === "conflict") {
					abortedOnConflict = true;
					if (restored.length > 0 || deleted.length > 0 || failed.length > 0) {
						failed.push({ path: entry.item.path, reason: "conflict" });
					}
					break;
				}
				if (status === "failed") continue;
				restored.push(entry.item.path);
				succeededPaths.push(entry.first.path);
			} else if (entry.item.action === "delete") {
				const status = await withPathLock<"ok" | "conflict" | "failed">(entry.targetPath, async () => {
					const recheck = validateWorkspacePath(workspaceRoot, entry.targetPath);
					if (!recheck.ok) {
						failed.push({ path: entry.item.path, reason: recheck.reason });
						return "failed";
					}
					const toctou = await verifyNoToctouConflict(entry, recheck.canonicalPath);
					if (toctou === "conflict") return "conflict";
					if (typeof toctou === "object") {
						failed.push({ path: entry.item.path, reason: toctou.failed });
						return "failed";
					}
					if (toctou === "clean") return "ok";
					try {
						const st = await lstat(recheck.canonicalPath);
						if (st.isSymbolicLink() || !st.isFile()) {
							failed.push({ path: entry.item.path, reason: st.isSymbolicLink() ? "symlink_escape" : "not_a_file" });
							return "failed";
						}
						await unlink(recheck.canonicalPath);
						touchedPaths.push(recheck.canonicalPath);
						return "ok";
					} catch (err) {
						if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return "ok";
						failed.push({ path: entry.item.path, reason: "write_error" });
						return "failed";
					}
				});
				if (status === "conflict") {
					abortedOnConflict = true;
					if (restored.length > 0 || deleted.length > 0 || failed.length > 0) {
						failed.push({ path: entry.item.path, reason: "conflict" });
					}
					break;
				}
				if (status === "failed") continue;
				deleted.push(entry.item.path);
				succeededPaths.push(entry.first.path);
			}
		}

		if (abortedOnConflict && restored.length === 0 && deleted.length === 0 && failed.length === 0) {
			return {
				applied: false,
				partial: false,
				dryRun: false,
				mode,
				turnSeq,
				files,
				conflicts,
				restored,
				deleted,
				skipped,
				failed,
				touchedPaths,
				succeededPaths,
			};
		}

		const partial = failed.length > 0;
		const applied = !partial ? true : (restored.length > 0 || deleted.length > 0);

		if (!opts.deferCleanup) {
			// `files_and_chat` truncates the turns and reuses their seq numbers, so every row from `turnSeq` must go.
			// `files_only` keeps the rows of paths it could not restore (skipped captures included): a later turn's
			// snapshot may be the only usable copy of that file.
			if (partial || mode === "files_only") {
				this.deletePathsFromTurn(sessionId, turnSeq, succeededPaths);
			} else {
				this.deleteFromTurn(sessionId, turnSeq);
			}
		}

		return {
			applied,
			partial,
			dryRun: false,
			mode,
			turnSeq,
			files,
			conflicts,
			restored,
			deleted,
			skipped,
			failed,
			touchedPaths,
			succeededPaths,
		};
	}
}
