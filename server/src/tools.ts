import { serverSettingsTool, type SettingsOps } from "./server-settings-tool.ts";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { ADMIN_HELP, adminPrompt, adminResult, privilegeHint } from "./admin-handoff.ts";
import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { constants as fsConstants, realpathSync } from "node:fs";
import { access, chmod, lstat, mkdir, open, readdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import Type, { type TSchema } from "typebox";
import { formatBytes, isUnsupportedPicture, MAX_IMAGE_BYTES, sniffImage } from "./image-file.ts";
import { DEFAULT_LIMITS, exifOrientation, type ResizeLimits } from "./image-resize-core.ts";
import { resizeImage } from "./image-resize.ts";
import { agentCommandArgv, pickCommandShell, shellNote } from "./command-shell.ts";
import type { PeerOptions } from "./extensions/types.ts";
import { namedPeer, PEER_OPTIONS, type ManageAction, type ManageArgs, type OutboundPeer, type PeerCreateInput } from "./peers.ts";
import { goalTool, type GoalOps } from "./goal-tool.ts";
import type { ServiceTier } from "./openrouter-catalog.ts";
import { stringEnum } from "./string-enum.ts";
import { buildChildEnv } from "./child-env.ts";
import { mcpTool, type McpOps } from "./mcp-tool.ts";
import type { McpInstructionsAtDispatch } from "./mcp.ts";
import { scheduleTool, type ScheduleOps } from "./schedule-tool.ts";
import { isLocalGroupTag } from "./shared/peer-handles.ts";
import { PEER_PROJECT_HINT, PEER_SETTINGS_HINT } from "./peer-sidebar.ts";
import { sidebarTool, type SidebarOps } from "./sidebar-tool.ts";
import { devicePrefsTool, type DevicePrefsOps } from "./device-prefs-tool.ts";
import { selfAddressEnv } from "./self-address.ts";
import {
	BG_BASH_JOB_TOOL,
	BG_RING_BUFFER_BYTES,
	bashJobTool,
	cancelProcessStreams,
	ABORT_GRACE_MS,
	KILL_GRACE_MS,
	OutputRingBuffer,
	terminateProcess,
	type BackgroundBashOps,
	type BgJobSnapshot,
} from "./bg-bash.ts";
import { builtinAsk, LEFT_TO_AGENT } from "./questions.ts";
import { THINKING_LEVELS, type ThinkingLevel } from "./shared/thinking.ts";
import { formatSpilledOutput, spillText, truncateHeadBytes, truncateTailBytes } from "./spill.ts";

export { truncateHeadBytes, truncateTailBytes };

const MAX_OUTPUT_BYTES = 50 * 1024;
const MAX_READ_LINES = 2000;
const MAX_READ_FILE_BYTES = 20 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;
const MAX_LS_ENTRIES = 500;
const MAX_GREP_LINES = 200;
const MAX_GREP_LINE_CHARS = 300;
const MAX_GLOB_DEFAULT = 200;
const MAX_GLOB_LIMIT = 500;
const MAX_CAPTURE_BYTES = 10 * 1024 * 1024;
const DEFAULT_BASH_TIMEOUT_S = 120;

export interface ReadTrackEntry {
	mtimeMs: number;
	size: number;
}

export interface ToolDef {
	name: string;
	description: string;
	/** `readRoots`: extra absolute directories the read tool may open (skill folders). */
	create(cwd: string, readRoots?: string[], ctx?: ToolContext): AgentTool<any>;
}

/** What a tool may need from the running session beyond its working directory. */
export interface ToolContext {
	/** The session the tool runs in (extension tools use it to reach their per-session storage). */
	sessionId?: string;
	/** Dynamic working directory resolver so `workdir move` takes effect immediately for every tool call. */
	getCwd?: () => string;
	/** Record the explicit filesystem target at dispatch, before a sibling workdir move. */
	fileTarget?(args: object, path: string): void;
	/** Tracks `{ mtimeMs, size }` per canonical file path read/written in this session for `edit` staleness checks. */
	readTracker?: Map<string, ReadTrackEntry>;
	/** Directory where oversized tool output (`bash`, `grep`) may be spilled to disk. */
	spillDir?: string;
	/** Whether the model that will see tool results can take pictures; asked at call time because the model can change mid-session. Missing = assume yes (the provider layer drops pictures a model cannot take). */
	canSeeImages?(): boolean;
	/** The model's own picture size limits, when its catalog entry has any; they replace the defaults. */
	imageLimits?(): Partial<ResizeLimits> | undefined;
	/** Ask the user and wait for the answer (`ask_user`). Rejects when the run is aborted. */
	ask?(toolCallId: string, req: AskRequest, signal?: AbortSignal, origin?: typeof builtinAsk): Promise<string>;
	/** Run a one-off subagent and return its answer (`delegate`). Rejects with a conflict when a limit is hit; the signal stops the subagent. */
	/** `slot`: a running slot already taken for this subagent (a batch entry), used instead of taking another. */
	delegate?(toolCallId: string, input: { role: string; task: string; model?: string; thinking?: ThinkingLevel; serviceTier?: ServiceTier | null; slot?: () => void }, signal: AbortSignal | undefined, progress: (line: string, model: string) => void): Promise<AgentToolResult<any>>;
	/** The role policy of `delegate` now: `any` lets `role` name a role with no file (read in `create`, so the tool text matches it). */
	delegateRoles?(): "defined" | "any";
	/** The model policy of `delegate` now (read in `create`, so the tool text lists the models a call may name). */
	delegateModels?(): { policy: "defined" | "allowlist" | "any"; models: string[] };
	/** How many subagents this session may start right now (a batch from one delegate call runs at most this wide). */
	delegateWidth?(): number;
	/** Wait for a free running-subagent slot of this session and take it (a batch entry waits instead of failing). */
	delegateSlot?(signal?: AbortSignal): Promise<() => void>;
	/** The chat models a new session or subagent may run on now, as provider/model (returned by `peer(action="list_models")`). */
	chatModels?(signal?: AbortSignal): readonly string[] | Promise<readonly string[]>;
	modelSpeed?(provider: string, id: string): string;
	/** Of `chatModels`, the providers a subagent cannot run on (agent CLIs without headless delegation). */
	noDelegateProviders?(): readonly string[];
	/** Whether the `peer` tool is enabled for this session (controls whether `delegate` references `peer(action="list_models")`). */
	peerToolAvailable?(): boolean;
	/** Other sessions of this server (`peer`). */
	peers?: {
		hasGroup(handle: string): boolean;
		network?(request: OutboundPeer): Promise<string>;
		send(to: string, message: string, opts?: { mode?: "steer" | "follow_up"; notify?: boolean; wake?: boolean }): Promise<string>;
		read(from: string, count: number, detail?: boolean): string;
		list(): string;
		abort(name: string): Promise<string>;
		answer(name: string, a: { answer?: string | null; answers?: (string | null)[]; toolCallId?: string }): string;
		speed?(name: string, tier: ServiceTier | null, signal?: AbortSignal): Promise<string>;
		create(input: PeerCreateInput, signal?: AbortSignal): Promise<string>;
		manage(name: string, action: ManageAction, a?: ManageArgs): string;
		settings?(name: string, edit?: { title?: string; cwd?: string }, signal?: AbortSignal): Promise<string>;
		group(action: "create" | "add" | "remove" | "dissolve", a: { group?: string; members?: string[]; name?: string }): string;
	};
	/** Scheduled tasks (`schedule`). */
	schedules?: ScheduleOps;
	/** The shared sidebar arrangement (`sidebar`): projects, pins, names, order. */
	sidebar?: SidebarOps;
	/** Preferences each device keeps for itself (`app_settings`): theme, language, shortcuts, terminal, ... */
	devicePrefs?: DevicePrefsOps;
	serverSettings?: SettingsOps;
	/** Per-session goal (`goal`). */
	goals?: GoalOps;
	/** MCP servers (`mcp`). */
	mcp?: McpOps;
	/**
	 * Last check of an MCP tool call against the exact connection it is about to be sent on (also after an automatic
	 * reconnect): returns the text to give the model instead of executing when that connection's server instructions
	 * were not seen in this context. Missing = no check (previews, direct calls).
	 */
	mcpInstructionsAtDispatch?: McpInstructionsAtDispatch;
	/** The session's working folder (`workdir`): where it works now, and moving it to another permitted folder. */
	workdir?: {
		show(): string;
		move(path: string | null): string;
	};
	/** Per-session background bash job manager (`bash` with `background`/`backgroundOnTimeout`, and `bash_job`). `null` disables background jobs (e.g. subagents). */
	bgBash?: BackgroundBashOps | null;
	/** Turn-level file checkpoint hooks invoked inside `write`/`edit` per-path locks. */
	fileCheckpoint?: {
		beforeWrite(file: string): Promise<unknown>;
		afterWrite(token: unknown, content: string): void | Promise<void>;
	};
}

/** One question, or several asked together (`items`; `question`/`options` describe the first). */
export interface AskRequest {
	adminHandoff?: boolean;
	question: string;
	options?: string[];
	recommended?: string;
	/** The options are ordered steps of one scale. */
	scale?: boolean;
	/** Any number of the options may be picked; the answer holds them one per line. */
	multiple?: boolean;
	/** One short line per option, same order as `options`. */
	descriptions?: string[];
	allowFreeText?: boolean;
	items?: { question: string; options?: string[]; recommended?: string; scale?: boolean; multiple?: boolean; descriptions?: string[]; allowFreeText?: boolean }[];
}

/** Keeps the parameter schema generic so `execute` params are inferred, then erases it for storage. */
const defineTool = <T extends TSchema>(tool: AgentTool<T>): AgentTool<any> => tool;

const text = (t: string, details: Record<string, unknown> = {}): AgentToolResult<any> => ({
	content: [{ type: "text", text: t }],
	details,
});

/** Keep the tail of long output (UTF-8 safe). */
function truncateTail(s: string, max = MAX_OUTPUT_BYTES): { text: string; truncated: boolean } {
	const res = truncateTailBytes(s, max);
	if (!res.truncated) return res;
	return { text: `[output truncated, showing last ${max} bytes]\n${res.text}`, truncated: true };
}

const escapes = (root: string, target: string) => {
	const rel = relative(root, target);
	return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
};

/** realpath of the deepest existing ancestor, with the not-yet-existing tail re-appended. */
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

/** Canonical path key for readTracker and per-path locking. */
function canonicalPath(file: string): string {
	try {
		return realpathSync(file);
	} catch {
		return resolve(file);
	}
}

/** Whether `target` is `root` or lies inside it, judged by real location so a symlink cannot lead out. */
export function isInside(root: string, target: string): boolean {
	return !escapes(root, target) && !escapes(realWithTail(root), realWithTail(target));
}

/**
 * Resolve a path the model or a client gave against cwd. It is NOT confined to cwd: an absolute path, `..` and a
 * symlink that leads elsewhere are all accepted, on purpose. The agent works across the whole machine like the user's
 * own shell does, and what it may touch is decided by who runs the server (a dedicated user, the Docker sandbox) and
 * by guard extensions, not here. Everything that takes a path goes through this one function so that stays one decision.
 */
export function safePath(cwd: string, p: string): string {
	return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}

/** Per-path async mutex: serializes concurrent writes/edits to the same file while keeping different files parallel. */
const pathLocks = new Map<string, Promise<void>>();
/** How the last `write` or `edit` left a file, kept only while calls hold or wait for its lock (see `stateForWrite`). */
const agentWrites = new Map<string, FileState>();

export async function withPathLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
	const prev = pathLocks.get(key) ?? Promise.resolve();
	let release!: () => void;
	const next = new Promise<void>((r) => { release = r; });
	const tail = prev.then(() => next);
	pathLocks.set(key, tail);
	await prev;
	try {
		return await fn();
	} finally {
		release();
		if (pathLocks.get(key) === tail) {
			pathLocks.delete(key);
			agentWrites.delete(key);
		}
	}
}

/** Per-session async UI mutex for `ask_user`, abort-aware while waiting for the previous prompt. */
const askLocks = new Map<string, Promise<void>>();

export async function withAskLock<T>(sessionKey: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
	if (signal?.aborted) throw new Error("Run aborted while waiting for the user");
	const prev = askLocks.get(sessionKey) ?? Promise.resolve();
	let release!: () => void;
	const next = new Promise<void>((r) => { release = r; });
	const tail = prev.then(() => next);
	askLocks.set(sessionKey, tail);

	try {
		if (signal) {
			await new Promise<void>((res, rej) => {
				if (signal.aborted) {
					rej(new Error("Run aborted while waiting for the user"));
					return;
				}
				const onAbort = () => rej(new Error("Run aborted while waiting for the user"));
				signal.addEventListener("abort", onAbort, { once: true });
				prev.then(() => {
					signal.removeEventListener("abort", onAbort);
					res();
				});
			});
		} else {
			await prev;
		}
		if (signal?.aborted) throw new Error("Run aborted while waiting for the user");
		return await fn();
	} finally {
		release();
		if (askLocks.get(sessionKey) === tail) askLocks.delete(sessionKey);
	}
}

type FileState = { mtimeMs: number; size: number; ino: number } | null;
const statOrNull = (file: string): Promise<FileState> => stat(file).catch(() => null);
const sameState = (a: FileState, b: FileState): boolean => a?.mtimeMs === b?.mtimeMs && a?.size === b?.size && a?.ino === b?.ino;
const changedMeanwhile = (shown: string) => new Error(`${shown} has been modified on disk while it was about to be written; re-read it with read before writing`);

const stopIfAborted = (signal?: AbortSignal) => { if (signal?.aborted) throw new Error("Run aborted before the file was written"); };

/**
 * The state a `write` or `edit` starts from, once it has the lock. It may have waited long for it (the call before hashes
 * the whole file), so the file must still be as it was at the call, or as another agent call left it since. Anything else
 * is what somebody saved during the wait. An `edit` needs this too: its text may match only what was saved, and its result
 * would pass for an agent's to the calls behind it.
 */
async function stateForWrite(key: string, file: string, shown: string, atCall: Promise<FileState>, signal?: AbortSignal): Promise<FileState> {
	stopIfAborted(signal);
	const [called, now] = [await atCall, await statOrNull(file)];
	const byAgent = agentWrites.get(key);
	if (sameState(now, called) || (byAgent && sameState(now, byAgent))) return now;
	throw changedMeanwhile(shown);
}

/**
 * Takes the checkpoint of a file that is about to be written. It reads the whole file, which can take long. A run that was
 * stopped meanwhile must not write any more, and neither may it replace what somebody saved in that time. `seen` is the
 * file as the write knows it. A checkpoint that fails does not stop the write.
 */
async function checkpointBefore(ctx: ToolContext, file: string, shown: string, seen: FileState, signal?: AbortSignal): Promise<unknown> {
	let snap: unknown = null;
	if (ctx.fileCheckpoint) {
		try { snap = await ctx.fileCheckpoint.beforeWrite(file); } catch { snap = null; }
	}
	const now = await statOrNull(file);
	stopIfAborted(signal);
	if (!sameState(now, seen)) throw changedMeanwhile(shown);
	return snap;
}

/**
 * Atomic write via sibling temp file + rename:
 * - Resolves symlinks so writing through a symlink updates its target without destroying the link.
 * - Falls back to in-place `writeFile` for hardlinks (`nlink > 1`) or files owned by another uid.
 * - Creates temp file with `0o600` first, then `chmod`s to `existingMode` before `rename` (no 0644 window).
 * - Falls back to direct `writeFile` only on `EXDEV` (preserving mode), surfacing `EPERM`/`EACCES`.
 */
async function atomicWriteFile(file: string, content: string): Promise<void> {
	let target = file;
	let existingMode: number | undefined;
	let writeInPlace = false;
	const myUid = typeof process.getuid === "function" ? process.getuid() : undefined;

	try {
		const lst = await lstat(file);
		if (lst.isSymbolicLink()) {
			try {
				target = await realpath(file);
				const st = await stat(target);
				existingMode = st.mode & 0o777;
				if (st.nlink > 1 || (myUid !== undefined && st.uid !== myUid)) {
					writeInPlace = true;
				}
			} catch {
				// Dangling symlink: write through it in-place so the symlink is not replaced.
				writeInPlace = true;
			}
		} else {
			existingMode = lst.mode & 0o777;
			if (lst.nlink > 1 || (myUid !== undefined && lst.uid !== myUid)) {
				writeInPlace = true;
			}
		}
	} catch {
		// File does not exist yet — create atomically.
	}

	if (writeInPlace) {
		await writeFile(target, content, "utf8");
		return;
	}

	const tmp = join(dirname(target), `.${basename(target)}.pipaya-tmp-${randomUUID().slice(0, 8)}`);
	try {
		try {
			if (existingMode !== undefined) {
				await writeFile(tmp, content, { encoding: "utf8", mode: 0o600 });
				await chmod(tmp, existingMode);
			} else {
				await writeFile(tmp, content, "utf8");
			}
		} catch (e) {
			const code = (e as NodeJS.ErrnoException).code;
			// If creating the sibling temp file failed in a read-only dir (e.g. 0555) but the existing target itself is writable, write in-place.
			if ((code === "EACCES" || code === "EPERM") && existingMode !== undefined) {
				let writable = false;
				try {
					await access(target, fsConstants.W_OK);
					writable = true;
				} catch {}
				if (writable) {
					await writeFile(target, content, "utf8");
					return;
				}
			}
			throw e;
		}
		try {
			await rename(tmp, target);
		} catch (e) {
			const code = (e as NodeJS.ErrnoException).code;
			if (code === "EXDEV") {
				await unlink(tmp).catch(() => {});
				await writeFile(target, content, "utf8");
				if (existingMode !== undefined) {
					try { await chmod(target, existingMode); } catch {}
				}
			} else {
				throw e;
			}
		}
	} catch (e) {
		await unlink(tmp).catch(() => {});
		throw e;
	}
}

/**
 * A file as text to edit, its BOM included. Decoding puts U+FFFD in place of bytes that are not UTF-8, and writing that
 * back would corrupt a file in another encoding (EUC-KR, Latin-1, ...), so such a file is refused.
 */
async function readFileUtf8Strict(file: string, label: string): Promise<string> {
	const bytes = await readFile(file);
	if (!isUtf8(bytes)) throw new Error(`${label} is not valid UTF-8, so editing it as text would corrupt it. Its bytes are unchanged; change it through bash in its own encoding (e.g. iconv).`);
	return bytes.toString("utf8");
}

/** Commands the agent runs: the filtered environment plus where this server is (see self-address.ts). */
const childEnv = () => ({ ...buildChildEnv(), ...selfAddressEnv() });

interface ProcResult {
	output: string;
	exitCode: number | null;
	timedOut: boolean;
	aborted: boolean;
	adopted?: BgJobSnapshot;
	adoptedNextOffset?: number;
	adoptError?: string;
}

interface SplitProcResult {
	stdout: string;
	stderr: string;
	exitCode: number | null;
	timedOut: boolean;
	aborted: boolean;
}

async function runProcess(
	cmd: string[],
	opts: {
		cwd: string;
		timeoutMs: number;
		signal?: AbortSignal;
		maxCaptureBytes?: number;
		onChunk?: (tail: string) => void;
		onTimeoutAdopt?: (input: {
			startedAt: number;
			proc: ReturnType<typeof Bun.spawn>;
			grouped: boolean;
			ring: OutputRingBuffer;
			onDone: Promise<number | null>;
			cancelStreams: () => void;
		}) => { snapshot: BgJobSnapshot; notifyOutput: () => void };
	},
): Promise<ProcResult> {
	// POSIX: run in its own session (Bun calls setsid(); the pid stays the group id) so a kill reaches grandchildren too, not just
	// the shell. This needs no `setsid` binary, which macOS does not ship.
	const grouped = process.platform !== "win32";
	const startedAt = Date.now();
	const proc = Bun.spawn(cmd, { windowsHide: true, cwd: opts.cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: childEnv(), detached: grouped });
	let timedOut = false;
	let aborted = false;
	let killRequested = false;
	let hasExited = false;
	let adoptError: string | undefined;
	void proc.exited.then(() => {
		hasExited = true;
	});
	let adoptedNotify: (() => void) | null = null;
	let giveUpTimer: ReturnType<typeof setTimeout> | undefined;
	let resolveGiveUp: (() => void) | null = null;
	const gaveUp = new Promise<null>((res) => {
		resolveGiveUp = () => res(null);
	});
	const ring = opts.onTimeoutAdopt ? new OutputRingBuffer(BG_RING_BUFFER_BYTES) : null;
	const maxCap = opts.maxCaptureBytes ?? MAX_OUTPUT_BYTES * 2;
	const kill = () => {
		if (killRequested) return;
		killRequested = true;
		terminateProcess(proc, grouped, () => hasExited);
		if (!giveUpTimer && resolveGiveUp) {
			giveUpTimer = setTimeout(() => {
				giveUpTimer = undefined;
				resolveGiveUp?.();
			}, aborted ? ABORT_GRACE_MS : KILL_GRACE_MS);
			giveUpTimer.unref?.();
		}
	};

	let output = "";
	let lastEmit = 0;
	const activeReaders = new Set<{ cancel(reason?: unknown): Promise<void> }>();
	const cancelStreams = () => cancelProcessStreams(proc, activeReaders);
	const pump = async (stream: ReadableStream<Uint8Array>) => {
		const reader = stream.getReader();
		activeReaders.add(reader);
		const decoder = new TextDecoder();
		try {
			while (true) {
				const { value, done } = await reader.read();
				if (done) break;
				const decoded = decoder.decode(value, { stream: true });
				if (!decoded) continue;
				if (ring) ring.append(decoded);
				if (adoptedNotify) {
					adoptedNotify();
					continue;
				}
				output += decoded;
				// Bound memory: keep ~maxCap while running.
				if (output.length > maxCap) output = output.slice(-maxCap);
				const now = Date.now();
				if (opts.onChunk && now - lastEmit > 150) {
					lastEmit = now;
					opts.onChunk(truncateTail(output).text);
				}
			}
			const tail = decoder.decode();
			if (tail) {
				if (ring) ring.append(tail);
				if (adoptedNotify) {
					adoptedNotify();
				} else {
					output += tail;
					if (output.length > maxCap) output = output.slice(-maxCap);
				}
			}
		} catch {
			// Ignore stream cancellation errors after kill.
		} finally {
			activeReaders.delete(reader);
			try { reader.releaseLock(); } catch {}
		}
	};

	const drained = Promise.all([pump(proc.stdout), pump(proc.stderr)]).then(async () => {
		const code = await proc.exited;
		hasExited = true;
		return code;
	});

	let resolveAdopted: ((snapshot: BgJobSnapshot) => void) | null = null;
	const adoptedPromise = opts.onTimeoutAdopt
		? new Promise<BgJobSnapshot>((res) => {
			resolveAdopted = res;
		})
		: null;

	const timer = setTimeout(() => {
		timedOut = true;
		if (opts.onTimeoutAdopt && ring && !aborted && !hasExited) {
			try {
				const { snapshot, notifyOutput } = opts.onTimeoutAdopt({ startedAt, proc, grouped, ring, onDone: drained, cancelStreams });
				adoptedNotify = notifyOutput;
				resolveAdopted?.(snapshot);
				return;
			} catch (e) {
				// Fall through to normal timeout kill + drain/give-up so streams are cancelled and partial output is preserved.
				adoptError = e instanceof Error ? e.message : String(e);
			}
		}
		kill();
	}, opts.timeoutMs);

	const onAbort = () => {
		if (adoptedNotify) return;
		aborted = true;
		kill();
	};
	if (opts.signal?.aborted) onAbort();
	opts.signal?.addEventListener("abort", onAbort, { once: true });

	try {
		// After a kill, never wait on the pipes for long: a leaked descendant could hold them open forever.
		const winner = await Promise.race([
			drained.then((code) => ({ kind: "exit" as const, code })),
			gaveUp.then(() => ({ kind: "giveup" as const, code: null })),
			...(adoptedPromise ? [adoptedPromise.then((snapshot) => ({ kind: "adopted" as const, snapshot }))] : []),
		]);
		if (winner.kind === "adopted") {
			const snap = ring ? ring.read() : null;
			const captured = snap ? snap.output : output;
			const nextOffset = snap ? snap.nextOffset : Buffer.byteLength(output, "utf8");
			output = "";
			return {
				output: captured,
				exitCode: null,
				timedOut: true,
				aborted: false,
				adopted: winner.snapshot,
				adoptedNextOffset: nextOffset,
			};
		}
		if (winner.kind === "giveup") {
			cancelStreams();
		}
		return { output, exitCode: winner.code ?? -1, timedOut, aborted, ...(adoptError ? { adoptError } : {}) };
	} finally {
		clearTimeout(timer);
		if (giveUpTimer) clearTimeout(giveUpTimer);
		giveUpTimer = undefined;
		resolveGiveUp = null;
		opts.signal?.removeEventListener("abort", onAbort);
	}
}

/** Run a subprocess keeping stdout and stderr strictly separated, capturing from the head up to `maxCaptureBytes`. */
async function runProcessSplit(
	cmd: string[],
	opts: { cwd: string; timeoutMs: number; signal?: AbortSignal; maxCaptureBytes?: number },
): Promise<SplitProcResult> {
	const grouped = process.platform !== "win32";
	const proc = Bun.spawn(cmd, { windowsHide: true, cwd: opts.cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: childEnv(), detached: grouped });
	let timedOut = false;
	let aborted = false;
	let killedAt = 0;
	let hasExited = false;
	const maxCap = opts.maxCaptureBytes ?? MAX_CAPTURE_BYTES;
	const kill = () => {
		if (killedAt) return;
		killedAt = Date.now();
		terminateProcess(proc, grouped, () => hasExited);
	};
	const timer = setTimeout(() => {
		timedOut = true;
		kill();
	}, opts.timeoutMs);
	const onAbort = () => {
		aborted = true;
		kill();
	};
	if (opts.signal?.aborted) onAbort();
	opts.signal?.addEventListener("abort", onAbort, { once: true });

	const activeReaders = new Set<{ cancel(reason?: unknown): Promise<void> }>();
	const pumpHead = async (stream: ReadableStream<Uint8Array>, cap: number): Promise<string> => {
		const reader = stream.getReader();
		activeReaders.add(reader);
		const decoder = new TextDecoder();
		let acc = "";
		try {
			while (true) {
				const { value, done } = await reader.read();
				if (done) break;
				if (acc.length < cap) {
					const decoded = decoder.decode(value, { stream: true });
					const remaining = cap - acc.length;
					acc += decoded.length > remaining ? decoded.slice(0, remaining) : decoded;
				}
			}
			if (acc.length < cap) acc += decoder.decode();
		} catch {
			// Ignore stream cancellation errors after kill.
		} finally {
			activeReaders.delete(reader);
			try { reader.releaseLock(); } catch {}
		}
		return acc;
	};
	try {
		const drained = Promise.all([pumpHead(proc.stdout, maxCap), pumpHead(proc.stderr, MAX_OUTPUT_BYTES)]).then(async ([stdout, stderr]) => {
			const code = await proc.exited;
			hasExited = true;
			return { stdout, stderr, code };
		});
		const gaveUp = new Promise<null>((res) => {
			const poll = setInterval(() => {
				if (killedAt && Date.now() - killedAt > (aborted ? ABORT_GRACE_MS : KILL_GRACE_MS)) { clearInterval(poll); res(null); }
			}, 100);
			void drained.finally(() => clearInterval(poll));
		});
		const result = await Promise.race([drained, gaveUp]);
		if (!result) {
			cancelProcessStreams(proc, activeReaders);
			return { stdout: "", stderr: "", exitCode: -1, timedOut, aborted };
		}
		return { stdout: result.stdout, stderr: result.stderr, exitCode: result.code, timedOut, aborted };
	} finally {
		clearTimeout(timer);
		opts.signal?.removeEventListener("abort", onAbort);
	}
}

/**
 * A picture file comes back as an image block the model can look at; null means "not a picture, read it as text".
 * Detection is by content, so a renamed file is still recognised and a text file named .png is not.
 */
async function readPicture(file: string, shown: string, ctx: ToolContext, signal?: AbortSignal): Promise<AgentToolResult<any> | null> {
	const info = await stat(file);
	if (!info.isFile()) return null;
	const fh = await open(file, "r");
	let head: Buffer;
	try {
		head = Buffer.alloc(Math.min(info.size, 64 * 1024));
		const { bytesRead } = await fh.read(head, 0, head.length, 0);
		head = head.subarray(0, bytesRead);
	} finally {
		await fh.close();
	}
	const sniffed = sniffImage(head);
	if (!sniffed) {
		const other = isUnsupportedPicture(head);
		if (!other) return null;
		return text(`${shown} is a ${other} image; only PNG, JPEG, GIF and WebP can be shown to the model. Convert it first (for example with ImageMagick: convert in.${other === "BMP" ? "bmp" : "img"} out.png).`, { path: shown, image: false, format: other });
	}
	const size = sniffed.width && sniffed.height ? `${sniffed.width}x${sniffed.height}, ` : "";
	const label = `${sniffed.mimeType} ${size}${formatBytes(info.size)}`;
	const details = { path: shown, image: true, mimeType: sniffed.mimeType, bytes: info.size, width: sniffed.width, height: sniffed.height };
	if (ctx.canSeeImages && !ctx.canSeeImages()) {
		return text(`${shown} is an image (${label}). The current model cannot see images, so it is not included. Switch to a model with image input to view it.`, { ...details, shown: false });
	}
	if (info.size > MAX_IMAGE_FILE_BYTES || (sniffed.width && sniffed.height && sniffed.width * sniffed.height > MAX_IMAGE_PIXELS)) {
		return text(`${shown} is an image (${label}), too large to process. Downscale it first (for example: convert in.png -resize 1568x1568\\> out.png).`, { ...details, shown: false });
	}
	const limits: ResizeLimits = { ...DEFAULT_LIMITS, ...Object.fromEntries(Object.entries(ctx.imageLimits?.() ?? {}).filter(([, v]) => typeof v === "number" && v > 0)) };
	const bytes = await readFile(file);
	const fits = (sniffed.width ?? 0) <= limits.maxWidth && (sniffed.height ?? 0) <= limits.maxHeight && Math.ceil(bytes.length / 3) * 4 < limits.maxBytes;
	// A JPEG/WebP with an EXIF rotation is sent as it is only when it needs no resizing; the model APIs ignore EXIF, so such a file is re-encoded upright.
	if (fits && sniffed.width && sniffed.height && exifOrientation(bytes) === 1) {
		return picture(shown, label, bytes.toString("base64"), sniffed.mimeType, { ...details, shown: true });
	}
	const resized = await resizeImage(bytes, limits, signal);
	if (resized) {
		const changed = resized.width !== resized.originalWidth || resized.height !== resized.originalHeight;
		const note = changed
			? `${label}; resized to ${resized.width}x${resized.height} (original ${resized.originalWidth}x${resized.originalHeight}) to fit the model's image limits`
			: `${label}; re-encoded as ${resized.mimeType} to fit the model's image limits`;
		return picture(shown, note, resized.data, resized.mimeType, { ...details, shown: true, resized: true, width: resized.width, height: resized.height, originalWidth: resized.originalWidth, originalHeight: resized.originalHeight, mimeType: resized.mimeType });
	}
	// The resizer is unavailable or failed: the original goes through only if providers would still accept it.
	if (bytes.length <= MAX_IMAGE_BYTES && Math.max(sniffed.width ?? 0, sniffed.height ?? 0) <= MAX_IMAGE_EDGE) {
		return picture(shown, label, bytes.toString("base64"), sniffed.mimeType, { ...details, shown: true });
	}
	return text(`${shown} is an image (${label}) and could not be resized to fit the model's limits. Downscale it first (for example: convert in.png -resize 1568x1568\\> out.png).`, { ...details, shown: false });
}

function picture(shown: string, label: string, data: string, mimeType: string, details: Record<string, unknown>): AgentToolResult<any> {
	return { content: [{ type: "text", text: `Read image ${shown} (${label}).` }, { type: "image", data, mimeType }], details };
}

const READ_DESCRIPTION = "Read a text file, or look at an image (PNG, JPEG, GIF, WebP; large ones are shrunk to fit the model). Text output includes line numbers and is capped at 2000 lines / 50KB; use offset and limit to page through.";

/** Providers reject a picture bigger than this on one side. */
const MAX_IMAGE_EDGE = 8000;
/** What is still worth decoding: a 100 MB file or 100 megapixels needs hundreds of MB of RAM to resize. */
const MAX_IMAGE_FILE_BYTES = 100 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 100_000_000;

function formatNumberedLine(lineNum: number, line: string, width: number): string {
	return `${String(lineNum).padStart(width, " ")}│${line.replace(/\r$/, "")}`;
}

/** Detect binary or unsupported-encoding content in the leading sample. */
function detectBinarySample(sample: Buffer, totalSize: number): "nul" | "utf16" | "binary" | null {
	if (sample.length === 0) return null;
	// Check UTF-16 BOM before NUL so UTF-16 files get a clearer encoding hint instead of generic binary.
	if (sample.length >= 2 && ((sample[0] === 0xff && sample[1] === 0xfe) || (sample[0] === 0xfe && sample[1] === 0xff))) {
		return "utf16";
	}
	if (sample.includes(0)) return "nul";
	// If we only read a prefix of a larger file, trim any partial multi-byte UTF-8 sequence at the cut boundary.
	let checkEnd = sample.length;
	if (totalSize > sample.length) {
		let back = 0;
		while (back < 3 && checkEnd > 0 && (sample[checkEnd - 1]! & 0xc0) === 0x80) {
			checkEnd--;
			back++;
		}
		if (checkEnd > 0 && (sample[checkEnd - 1]! & 0x80) !== 0) {
			checkEnd--;
		}
	}
	if (checkEnd <= 0) return null;
	const slice = sample.subarray(0, checkEnd);
	let hasControl = false;
	for (let i = 0; i < slice.length; i++) {
		const b = slice[i]!;
		if (b < 0x09 || (b >= 0x0e && b <= 0x1f)) {
			hasControl = true;
			break;
		}
	}
	const decoded = new TextDecoder("utf-8", { fatal: false }).decode(slice);
	if (decoded.length === 0) return null;
	let invalid = 0;
	for (let i = 0; i < decoded.length; i++) {
		if (decoded.charCodeAt(i) === 0xfffd) invalid++;
	}
	const ratio = invalid / decoded.length;
	// Avoid falsely flagging short Latin-1 text (e.g. `café naïve résumé`) as binary: require control bytes or high invalid ratio on >=64 bytes.
	if (ratio > 0.1 && (hasControl || (checkEnd >= 64 && ratio > 0.3))) {
		return "binary";
	}
	return null;
}

const readTool: ToolDef = {
	name: "read",
	description: READ_DESCRIPTION,
	create(cwd, _roots = [], ctx = {}) {
		const tracker = ctx.readTracker ?? new Map<string, ReadTrackEntry>();
		const curCwd = () => ctx.getCwd?.() ?? cwd;
		return defineTool({
			name: "read",
			label: "Read file",
			description: READ_DESCRIPTION,
			parameters: Type.Object({
				path: Type.String({ description: "File path, relative to the working directory" }),
				offset: Type.Optional(Type.Integer({ minimum: 1, description: "1-indexed line to start from" })),
				limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of lines" })),
			}),
			async execute(_id, params, signal) {
				const file = safePath(curCwd(), params.path);
				ctx.fileTarget?.(params, file);
				const image = await readPicture(file, params.path, ctx, signal);
				if (image) return image;

				const info = await stat(file);
				if (!info.isFile()) throw new Error(`${params.path} is not a regular file`);
				if (info.size > MAX_READ_FILE_BYTES) {
					throw new Error(`${params.path} is ${formatBytes(info.size)}, exceeding the 20 MB read limit. Use bash or grep to inspect specific parts.`);
				}

				if (info.size > 0) {
					const fh = await open(file, "r");
					try {
						const probe = Buffer.alloc(Math.min(info.size, BINARY_SNIFF_BYTES));
						const { bytesRead } = await fh.read(probe, 0, probe.length, 0);
						const kind = detectBinarySample(probe.subarray(0, bytesRead), info.size);
						if (kind === "utf16") {
							return text(`${params.path} has an unsupported encoding (UTF-16) (${formatBytes(info.size)}); convert it to UTF-8 to read as text.`, {
								path: params.path,
								binary: true,
								encoding: "utf-16",
								bytes: info.size,
							});
						}
						if (kind) {
							return text(`${params.path} appears to be a binary file (${formatBytes(info.size)}); cannot display as text.`, {
								path: params.path,
								binary: true,
								bytes: info.size,
							});
						}
					} finally {
						await fh.close();
					}
				}

				const raw = await readFile(file, "utf8");
				tracker.set(canonicalPath(file), { mtimeMs: info.mtimeMs, size: info.size });

				if (raw.length === 0) {
					return text("(empty file)", { path: params.path, totalLines: 0, from: 0, to: 0 });
				}

				const lines = raw.split("\n");
				if (raw.endsWith("\n")) lines.pop();
				const start = (params.offset ?? 1) - 1;
				if (start >= lines.length) {
					return text(`(file has ${lines.length} lines; offset ${start + 1} is past EOF)`, {
						path: params.path,
						totalLines: lines.length,
						from: start + 1,
						to: lines.length,
					});
				}
				const maxEnd = Math.min(lines.length, start + Math.min(params.limit ?? MAX_READ_LINES, MAX_READ_LINES));
				const width = Math.max(4, String(maxEnd).length);

				const outLines: string[] = [];
				let usedBytes = 0;
				let shownEnd = start;
				let byteTruncated = false;

				for (let i = start; i < maxEnd; i++) {
					const formatted = formatNumberedLine(i + 1, lines[i]!, width);
					const lineBytes = Buffer.byteLength(formatted, "utf8") + (outLines.length > 0 ? 1 : 0);
					if (usedBytes + lineBytes > MAX_OUTPUT_BYTES) {
						if (outLines.length === 0) {
							const clipped = truncateHeadBytes(formatted, MAX_OUTPUT_BYTES).text;
							outLines.push(`${clipped}… [line truncated]`);
							shownEnd = i + 1;
						}
						byteTruncated = true;
						break;
					}
					outLines.push(formatted);
					usedBytes += lineBytes;
					shownEnd = i + 1;
				}

				const body = outLines.join("\n");
				const more = shownEnd < lines.length ? `\n[${lines.length - shownEnd} more lines; continue with offset=${shownEnd + 1}]` : "";
				return text(body + more, {
					path: params.path,
					totalLines: lines.length,
					from: start + 1,
					to: shownEnd,
					...(byteTruncated ? { truncated: true } : {}),
				});
			},
		});
	},
};

const writeTool: ToolDef = {
	name: "write",
	description: "Create or overwrite a file. Parent directories are created automatically.",
	create(cwd, _roots, ctx = {}) {
		const tracker = ctx.readTracker ?? new Map<string, ReadTrackEntry>();
		const curCwd = () => ctx.getCwd?.() ?? cwd;
		return defineTool({
			name: "write",
			label: "Write file",
			description: "Create or overwrite a file. Parent directories are created automatically.",
			parameters: Type.Object({
				path: Type.String({ description: "File path, relative to the working directory" }),
				content: Type.String(),
			}),
			async execute(_id, params, signal) {
				const file = safePath(curCwd(), params.path);
				ctx.fileTarget?.(params, file);
				const lock = realWithTail(file);
				const atCall = statOrNull(file); // not awaited: calls take the lock in the order they were made
				return withPathLock(lock, async () => {
					const snap = await checkpointBefore(ctx, file, params.path, await stateForWrite(lock, file, params.path, atCall, signal), signal);
					await mkdir(dirname(file), { recursive: true });
					await atomicWriteFile(file, params.content);
					const left = await statOrNull(file);
					agentWrites.set(lock, left);
					if (snap && ctx.fileCheckpoint) {
						try { await ctx.fileCheckpoint.afterWrite(snap, params.content); } catch { /* checkpoint persistence must not fail a completed write */ }
					}
					const info = left ?? await stat(file);
					tracker.set(canonicalPath(file), { mtimeMs: info.mtimeMs, size: info.size });
					const bytes = Buffer.byteLength(params.content, "utf8");
					return text(`Wrote ${bytes} bytes to ${params.path}`, {
						path: params.path,
						bytes,
					});
				});
			},
		});
	},
};

const READ_LINE_PREFIX_RE = /^\s*(\d+)│/;

/**
 * Only strip `read` line-number prefixes when EVERY non-empty line matches `^\s*(\d+)│`
 * AND the parsed line numbers are strictly consecutive (e.g. 10, 11, 12).
 * This avoids corrupting TSV or pipe-delimited content.
 */
function hasStrictReadPrefixes(s: string): boolean {
	const lines = s.split("\n");
	let prevNum: number | null = null;
	let matched = 0;
	for (const line of lines) {
		if (line.trim().length === 0) continue;
		const m = READ_LINE_PREFIX_RE.exec(line);
		if (!m) return false;
		const num = Number(m[1]);
		if (prevNum !== null && num !== prevNum + 1) return false;
		prevNum = num;
		matched++;
	}
	return matched > 0;
}

function stripReadPrefixes(s: string): string {
	return s.split("\n").map((l) => l.replace(READ_LINE_PREFIX_RE, "")).join("\n");
}

function lineNumberAt(s: string, index: number): number {
	let line = 1;
	for (let i = 0; i < index && i < s.length; i++) {
		if (s.charCodeAt(i) === 10) line++;
	}
	return line;
}

function findAllOccurrences(haystack: string, needle: string): number[] {
	const out: number[] = [];
	if (!needle) return out;
	let pos = 0;
	while (true) {
		const idx = haystack.indexOf(needle, pos);
		if (idx === -1) break;
		out.push(idx);
		pos = idx + needle.length;
	}
	return out;
}

function buildLfMap(raw: string): { lf: string; rawIndex: number[] } {
	let lf = "";
	const rawIndex: number[] = [];
	for (let i = 0; i < raw.length; i++) {
		if (raw.charCodeAt(i) === 13 && raw.charCodeAt(i + 1) === 10) continue;
		lf += raw[i]!;
		rawIndex.push(i);
	}
	rawIndex.push(raw.length);
	return { lf, rawIndex };
}

function leadingWs(line: string): string {
	const m = /^[ \t]*/.exec(line);
	return m ? m[0] : "";
}

function closestCandidateHint(content: string, needle: string): string {
	const fileLines = content.replace(/\r\n/g, "\n").split("\n");
	const needleLines = needle.replace(/\r\n/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean);
	if (fileLines.length === 0 || needleLines.length === 0) return "";

	const needleSet = new Set(needleLines);
	const needleTokens = new Set(needleLines.join(" ").split(/\W+/).filter((w) => w.length >= 2));
	const winSize = Math.min(Math.max(1, needleLines.length), fileLines.length);

	// Pick candidate start positions: scan all lines for small files, or anchor on best-matching lines for large files.
	const starts: number[] = [];
	if (fileLines.length <= 2000) {
		for (let i = 0; i <= fileLines.length - winSize; i++) starts.push(i);
	} else {
		const anchorScores: { idx: number; score: number }[] = [];
		for (let i = 0; i < fileLines.length; i++) {
			const trimmed = fileLines[i]!.trim();
			if (!trimmed) continue;
			let s = needleSet.has(trimmed) ? 3 : 0;
			if (!s && needleTokens.size > 0) {
				for (const tok of trimmed.split(/\W+/)) {
					if (tok.length >= 2 && needleTokens.has(tok)) s += 0.5;
				}
			}
			if (s > 0) anchorScores.push({ idx: i, score: s });
		}
		anchorScores.sort((a, b) => b.score - a.score);
		const seen = new Set<number>();
		for (const a of anchorScores.slice(0, 60)) {
			const st = Math.max(0, Math.min(fileLines.length - winSize, a.idx - Math.floor(winSize / 2)));
			if (!seen.has(st)) { seen.add(st); starts.push(st); }
		}
	}

	let bestStart = -1;
	let bestScore = 0;
	for (const st of starts) {
		let score = 0;
		for (let k = 0; k < winSize; k++) {
			const trimmed = fileLines[st + k]!.trim();
			if (!trimmed) continue;
			if (needleSet.has(trimmed)) {
				score += 2;
			} else if (needleTokens.size > 0) {
				let tokHits = 0;
				const words = trimmed.split(/\W+/).filter((w) => w.length >= 2);
				for (const w of words) if (needleTokens.has(w)) tokHits++;
				if (words.length > 0) score += tokHits / words.length;
			}
		}
		const normalized = score / (needleLines.length * 2);
		if (normalized > bestScore) {
			bestScore = normalized;
			bestStart = st;
		}
	}

	if (bestStart === -1 || bestScore < 0.2) return "";
	const snippetStart = Math.max(0, bestStart - 1);
	const snippetEnd = Math.min(fileLines.length, bestStart + Math.min(winSize, 8) + 1);
	const width = Math.max(4, String(snippetEnd).length);
	const snippet = fileLines.slice(snippetStart, snippetEnd).map((l, idx) => formatNumberedLine(snippetStart + idx + 1, l, width)).join("\n");
	return `\nClosest candidate (lines ${snippetStart + 1}-${snippetEnd}):\n${snippet}`;
}

type EditMatchKind = "exact" | "prefix" | "crlf" | "indent";

interface SingleEditResult {
	next: string;
	matchLines: number[];
	count: number;
	matchKind: EditMatchKind;
}

interface RawLineRange {
	start: number;
	end: number;
	text: string;
	eol: string;
}

function rawLineRanges(content: string): RawLineRange[] {
	const out: RawLineRange[] = [];
	let pos = 0;
	while (pos <= content.length) {
		const nl = content.indexOf("\n", pos);
		if (nl === -1) {
			out.push({ start: pos, end: content.length, text: content.slice(pos), eol: "" });
			break;
		}
		const hasCr = nl > pos && content.charCodeAt(nl - 1) === 13;
		const end = hasCr ? nl - 1 : nl;
		out.push({ start: pos, end, text: content.slice(pos, end), eol: hasCr ? "\r\n" : "\n" });
		pos = nl + 1;
	}
	return out;
}

function indentStyleOfLines(lines: readonly string[]): "tab" | "space" | "mixed" | "none" {
	let hasTab = false;
	let hasSpace = false;
	for (const line of lines) {
		if (line.trim().length === 0) continue;
		const ws = leadingWs(line);
		if (ws.includes("\t")) hasTab = true;
		if (ws.includes(" ")) hasSpace = true;
	}
	if (hasTab && hasSpace) return "mixed";
	if (hasTab) return "tab";
	if (hasSpace) return "space";
	return "none";
}

/** Every line break of the text is CRLF (an LF file, or a mixed one, keeps what the caller sends). */
const isAllCrlf = (content: string) => content.includes("\r\n") && !content.replaceAll("\r\n", "").includes("\n");

/** `original`: the file before the call's first edit. It tells the line ending once the edits have taken every line break out. */
function applyOneEdit(content: string, oldText: string, newText: string, replaceAll: boolean, original: string, label?: string): SingleEditResult {
	const prefix = label ? `${label}: ` : "";
	const crlfFile = isAllCrlf(content.includes("\n") ? content : original);
	const eol = crlfFile || content.includes("\r\n") ? "\r\n" : "\n";
	/**
	 * Stages 1 and 2: `next` in place of each match of `old`, just as it was sent. Only an all-CRLF file keeps its own line
	 * endings, unless the caller spells out `\r`: there a match that starts at a line break takes the whole `\r\n`.
	 */
	const replaceAt = (matches: number[], old: string, next: string): string => {
		const adapt = crlfFile && !old.includes("\r") && !next.includes("\r");
		const inserted = adapt ? next.replaceAll("\n", "\r\n") : next;
		const cr = adapt && old.startsWith("\n") ? 1 : 0;
		const parts: string[] = [];
		let cursor = 0;
		for (const idx of matches) {
			parts.push(content.slice(cursor, idx - cr), inserted);
			cursor = idx + old.length;
		}
		parts.push(content.slice(cursor));
		return parts.join("");
	};

	const ambiguousError = (lines: number[]) => {
		const listed = lines.slice(0, 20).join(", ") + (lines.length > 20 ? `, ... (${lines.length} total)` : "");
		return new Error(`${prefix}oldText matches ${lines.length} times (lines ${listed}); include more surrounding context or pass replaceAll: true`);
	};

	// Stage 1: exact match
	const exact = findAllOccurrences(content, oldText);
	if (exact.length > 0) {
		const lines = exact.map((i) => lineNumberAt(content, i));
		if (exact.length > 1 && !replaceAll) throw ambiguousError(lines);
		return { next: replaceAt(exact, oldText, newText), matchLines: lines, count: exact.length, matchKind: "exact" };
	}

	// Stage 2: strip accidental `read` line-number prefixes (strict consecutive `^\s*(\d+)│` on every non-empty line)
	const strippedOld = hasStrictReadPrefixes(oldText) ? stripReadPrefixes(oldText) : oldText;
	const strippedNew = strippedOld !== oldText && hasStrictReadPrefixes(newText) ? stripReadPrefixes(newText) : newText;
	if (strippedOld !== oldText && strippedOld.length > 0) {
		const sMatches = findAllOccurrences(content, strippedOld);
		if (sMatches.length > 0) {
			const lines = sMatches.map((i) => lineNumberAt(content, i));
			if (sMatches.length > 1 && !replaceAll) throw ambiguousError(lines);
			return { next: replaceAt(sMatches, strippedOld, strippedNew), matchLines: lines, count: sMatches.length, matchKind: "prefix" };
		}
	}

	// Stage 3: CRLF/LF normalized match (preserving original line endings and aligning CRLF boundaries)
	const { lf: normContent, rawIndex } = buildLfMap(content);
	const normCandidates: { o: string; n: string }[] = [{ o: oldText.replace(/\r\n/g, "\n"), n: newText.replace(/\r\n/g, "\n") }];
	if (strippedOld !== oldText && strippedOld.length > 0) {
		normCandidates.push({ o: strippedOld.replace(/\r\n/g, "\n"), n: strippedNew.replace(/\r\n/g, "\n") });
	}
	for (const cand of normCandidates) {
		const lfMatches = findAllOccurrences(normContent, cand.o);
		if (lfMatches.length > 0) {
			const lines = lfMatches.map((i) => lineNumberAt(normContent, i));
			if (lfMatches.length > 1 && !replaceAll) throw ambiguousError(lines);
			const adaptedNew = eol === "\r\n" ? cand.n.replace(/\n/g, "\r\n") : cand.n;
			const parts: string[] = [];
			let cursor = 0;
			for (const lfIdx of lfMatches) {
				let rawStart = rawIndex[lfIdx]!;
				if (rawStart > 0 && content[rawStart - 1] === "\r" && content[rawStart] === "\n") {
					rawStart--;
				}
				const rawEnd = rawIndex[lfIdx + cand.o.length - 1]! + 1;
				parts.push(content.slice(cursor, rawStart), adaptedNew);
				cursor = rawEnd;
			}
			parts.push(content.slice(cursor));
			return { next: parts.join(""), matchLines: lines, count: lfMatches.length, matchKind: "crlf" };
		}
	}

	// Stage 4: whitespace/indent-insensitive line-block match (ONLY if unique, preserving original slice EOLs and refusing tab/space conflicts)
	const effectiveOld = (strippedOld !== oldText && strippedOld.length > 0 ? strippedOld : oldText).replace(/\r\n/g, "\n");
	const effectiveNew = (strippedOld !== oldText && strippedOld.length > 0 ? strippedNew : newText).replace(/\r\n/g, "\n");
	const oldLines = effectiveOld.split("\n");
	if (oldLines.some((l) => l.trim().length > 0)) {
		const ranges = rawLineRanges(content);
		const winLen = oldLines.length;
		const blockMatches: number[] = [];
		for (let i = 0; i <= ranges.length - winLen; i++) {
			let ok = true;
			for (let k = 0; k < winLen; k++) {
				if (ranges[i + k]!.text.trim() !== oldLines[k]!.trim()) {
					ok = false;
					break;
				}
			}
			if (ok) blockMatches.push(i);
		}
		if (blockMatches.length > 1) {
			throw ambiguousError(blockMatches.map((i) => i + 1));
		}
		if (blockMatches.length === 1) {
			const startLine = blockMatches[0]!;
			const matchedFileTexts = ranges.slice(startLine, startLine + winLen).map((r) => r.text);
			const newLinesRaw = effectiveNew.split("\n");
			const fileStyle = indentStyleOfLines(matchedFileTexts);
			const editStyle = indentStyleOfLines([...oldLines, ...newLinesRaw]);
			const indentConflict =
				(fileStyle === "tab" && (editStyle === "space" || editStyle === "mixed")) ||
				(fileStyle === "space" && (editStyle === "tab" || editStyle === "mixed"));

			if (!indentConflict) {
				const firstNonEmpty = oldLines.findIndex((l) => l.trim().length > 0);
				const firstFileWs = leadingWs(matchedFileTexts[firstNonEmpty]!);
				const firstOldWs = leadingWs(oldLines[firstNonEmpty]!);
				let addPrefix: string | null = null;
				let removePrefix: string | null = null;
				if (firstFileWs.startsWith(firstOldWs)) {
					addPrefix = firstFileWs.slice(firstOldWs.length);
				} else if (firstOldWs.startsWith(firstFileWs)) {
					removePrefix = firstOldWs.slice(firstFileWs.length);
				}

				let constantDelta = addPrefix !== null || removePrefix !== null;
				if (constantDelta) {
					for (let k = 0; k < winLen; k++) {
						if (oldLines[k]!.trim().length === 0) continue;
						const fWs = leadingWs(matchedFileTexts[k]!);
						const oWs = leadingWs(oldLines[k]!);
						if (addPrefix !== null) {
							if (fWs !== addPrefix + oWs) { constantDelta = false; break; }
						} else if (removePrefix !== null) {
							if (oWs !== removePrefix + fWs) { constantDelta = false; break; }
						}
					}
				}

				if (constantDelta) {
					const newLines = newLinesRaw.map((line) => {
						if (line.trim().length === 0) return "";
						if (addPrefix !== null) return addPrefix + line;
						if (removePrefix && line.startsWith(removePrefix)) return line.slice(removePrefix.length);
						return line;
					});
					const sliceStart = ranges[startLine]!.start;
					const sliceEnd = ranges[startLine + winLen - 1]!.end;
					const blockEol = ranges[startLine]!.eol || eol;
					const replaced = content.slice(0, sliceStart) + newLines.join(blockEol) + content.slice(sliceEnd);
					return { next: replaced, matchLines: [startLine + 1], count: 1, matchKind: "indent" };
				}
			}
		}
	}

	const hint = closestCandidateHint(content, effectiveOld);
	throw new Error(`${prefix}oldText was not found in the file${hint}`);
}

function buildEditSnippet(content: string, matchLines: number[]): string {
	const lines = content.replace(/\r\n/g, "\n").split("\n");
	if (lines.length === 0 || matchLines.length === 0) return "";
	// Merge ±3-line ranges around edited locations (up to 3 regions).
	const ranges: [number, number][] = [];
	for (const ln of matchLines.slice(0, 3)) {
		const start = Math.max(1, ln - 3);
		const end = Math.min(lines.length, ln + 3);
		const prev = ranges.at(-1);
		if (prev && start <= prev[1] + 1) {
			prev[1] = Math.max(prev[1], end);
		} else {
			ranges.push([start, end]);
		}
	}
	const maxLine = Math.max(...ranges.map(([, e]) => e));
	const width = Math.max(4, String(maxLine).length);
	return ranges
		.map(([s, e]) => lines.slice(s - 1, e).map((l, idx) => formatNumberedLine(s + idx, l, width)).join("\n"))
		.join("\n...\n");
}

const EDIT_DESCRIPTION = "Replace text in a file. Pass oldText + newText for a single edit (with optional replaceAll), or edits[] for multiple atomic all-or-nothing edits.";

const editTool: ToolDef = {
	name: "edit",
	description: EDIT_DESCRIPTION,
	create(cwd, _roots, ctx = {}) {
		const tracker = ctx.readTracker ?? new Map<string, ReadTrackEntry>();
		const curCwd = () => ctx.getCwd?.() ?? cwd;
		return defineTool({
			name: "edit",
			label: "Edit file",
			description: EDIT_DESCRIPTION,
			parameters: Type.Object({
				path: Type.String({ description: "File path, relative to the working directory" }),
				oldText: Type.Optional(Type.String({ minLength: 1, description: "Text to find; must occur once unless replaceAll is true" })),
				newText: Type.Optional(Type.String({ description: "Replacement text" })),
				replaceAll: Type.Optional(Type.Boolean({ description: "Replace all occurrences of oldText" })),
				edits: Type.Optional(
					Type.Array(
						Type.Object({
							oldText: Type.String({ minLength: 1 }),
							newText: Type.String(),
							replaceAll: Type.Optional(Type.Boolean()),
						}),
						{ minItems: 1, description: "Applied in order" },
					),
				),
			}),
			async execute(_id, params, signal) {
				const hasSingle = params.oldText !== undefined || params.newText !== undefined;
				const hasBatch = params.edits !== undefined;
				if (hasSingle && hasBatch) {
					throw new Error("provide either oldText/newText or edits, not both");
				}
				if (hasBatch) {
					if (!params.edits?.length) throw new Error("edits must be a non-empty array");
				} else if (params.oldText === undefined || params.newText === undefined) {
					throw new Error("edit requires oldText and newText, or edits");
				}

				const file = safePath(curCwd(), params.path);
				ctx.fileTarget?.(params, file);
				const lock = realWithTail(file);
				const atCall = statOrNull(file); // not awaited, as in `write`
				return withPathLock(lock, async () => {
					const key = canonicalPath(file);
					const info = await stateForWrite(lock, file, params.path, atCall, signal) ?? await stat(file); // a missing file: the error of `stat`
					const tracked = tracker.get(key);
					if (tracked && (tracked.mtimeMs !== info.mtimeMs || tracked.size !== info.size)) {
						throw new Error(`${params.path} has been modified on disk since it was last read; re-read it with read before editing`);
					}

					const original = await readFileUtf8Strict(file, params.path);
					let cur = original;
					const allMatchLines: number[] = [];
					let totalReplacements = 0;
					const MATCH_RANK: Record<EditMatchKind, number> = { exact: 0, prefix: 1, crlf: 2, indent: 3 };
					let matchKind: EditMatchKind = "exact";

					if (params.edits) {
						for (let i = 0; i < params.edits.length; i++) {
							const e = params.edits[i]!;
							const res = applyOneEdit(cur, e.oldText, e.newText, !!e.replaceAll, original, `edits[${i}]`);
							cur = res.next;
							allMatchLines.push(...res.matchLines);
							totalReplacements += res.count;
							if (MATCH_RANK[res.matchKind] > MATCH_RANK[matchKind]) matchKind = res.matchKind;
						}
					} else {
						const res = applyOneEdit(cur, params.oldText!, params.newText!, !!params.replaceAll, original);
						cur = res.next;
						allMatchLines.push(...res.matchLines);
						totalReplacements += res.count;
						matchKind = res.matchKind;
					}

					const snap = await checkpointBefore(ctx, file, params.path, info, signal);
					await atomicWriteFile(file, cur);
					const left = await statOrNull(file);
					agentWrites.set(lock, left);
					if (snap && ctx.fileCheckpoint) {
						try { await ctx.fileCheckpoint.afterWrite(snap, cur); } catch { /* checkpoint persistence must not fail a completed edit */ }
					}
					const nextInfo = left ?? await stat(file);
					tracker.set(canonicalPath(file), { mtimeMs: nextInfo.mtimeMs, size: nextInfo.size });

					const snippet = buildEditSnippet(cur, allMatchLines);
					const fallbackNote = matchKind !== "exact" ? ` [matched via ${matchKind} fallback]` : "";
					const header = (totalReplacements > 1 ? `Edited ${params.path} (${totalReplacements} replacements)` : `Edited ${params.path}`) + fallbackNote;
					return text(snippet ? `${header}\n${snippet}` : header, {
						path: params.path,
						...(params.edits ? { edits: params.edits.length } : { oldText: params.oldText, newText: params.newText }),
						replacements: totalReplacements,
						match: matchKind,
					});
				});
			},
		});
	},
};

const lsTool: ToolDef = {
	name: "ls",
	description: "List a directory. Directories end with '/'.",
	create(cwd, _roots, ctx = {}) {
		const curCwd = () => ctx.getCwd?.() ?? cwd;
		return defineTool({
			name: "ls",
			label: "List directory",
			description: "List a directory. Directories end with '/'.",
			parameters: Type.Object({ path: Type.Optional(Type.String({ description: "Defaults to the working directory" })) }),
			async execute(_id, params) {
				const dir = safePath(curCwd(), params.path ?? ".");
				ctx.fileTarget?.(params, dir);
				const entries = await readdir(dir, { withFileTypes: true });
				const names = (
					await Promise.all(
						entries.map(async (e) => {
							if (e.isDirectory()) return `${e.name}/`;
							if (e.isSymbolicLink()) {
								try {
									const target = await stat(join(dir, e.name));
									return target.isDirectory() ? `${e.name}/` : e.name;
								} catch {
									return e.name;
								}
							}
							return e.name;
						}),
					)
				).sort();
				const info = await stat(dir);

				const shown: string[] = [];
				let usedBytes = 0;
				const cap = Math.min(names.length, MAX_LS_ENTRIES);
				for (let i = 0; i < cap; i++) {
					const name = names[i]!;
					const bytes = Buffer.byteLength(name, "utf8") + (shown.length > 0 ? 1 : 0);
					if (usedBytes + bytes > MAX_OUTPUT_BYTES && shown.length > 0) break;
					shown.push(name);
					usedBytes += bytes;
				}
				const omitted = names.length - shown.length;
				const body = shown.length ? shown.join("\n") + (omitted > 0 ? `\n[${omitted} more entries omitted]` : "") : "(empty)";
				return text(body, { path: params.path ?? ".", count: names.length, shown: shown.length, mtime: info.mtimeMs });
			},
		});
	},
};

const grepTool: ToolDef = {
	name: "grep",
	description: "Search file contents with a regular expression (ripgrep if available, otherwise grep).",
	create(cwd, _roots, ctx = {}) {
		const curCwd = () => ctx.getCwd?.() ?? cwd;
		return defineTool({
			name: "grep",
			label: "Search files",
			description: "Search file contents with a regular expression (ripgrep if available, otherwise grep).",
			parameters: Type.Object({
				pattern: Type.String(),
				path: Type.Optional(Type.String()),
				glob: Type.Optional(Type.String({ description: "Only search files matching this glob, e.g. *.ts" })),
				ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search (-i)" })),
				context: Type.Optional(Type.Integer({ minimum: 0, maximum: 10, description: "Lines of context around each match (-C)" })),
				filesOnly: Type.Optional(Type.Boolean({ description: "Return only matching file paths (-l)" })),
				fixedStrings: Type.Optional(Type.Boolean({ description: "Treat pattern as a literal string (-F)" })),
			}),
			async execute(_id, params, signal) {
				const base = curCwd();
				const target = safePath(base, params.path ?? ".");
				ctx.fileTarget?.(params, target);
				const rg = Bun.which("rg");
				const cmd = rg
					? [
							rg,
							...(params.filesOnly ? ["-l"] : ["-n", "--no-heading", "--max-columns", String(MAX_GREP_LINE_CHARS)]),
							...(params.ignoreCase ? ["-i"] : []),
							...(params.fixedStrings ? ["-F"] : []),
							...(params.context && !params.filesOnly ? ["-C", String(params.context)] : []),
							...(params.glob ? ["-g", params.glob] : []),
							"-e",
							params.pattern,
							target,
						]
					: [
							"grep",
							...(params.filesOnly ? ["-rlI"] : ["-rnI"]),
							...(params.fixedStrings ? ["-F"] : ["-E"]),
							...(params.ignoreCase ? ["-i"] : []),
							...(params.context && !params.filesOnly ? ["-C", String(params.context)] : []),
							...(params.glob ? [`--include=${params.glob}`] : []),
							"-e",
							params.pattern,
							target,
						];
				const res = await runProcessSplit(cmd, { cwd: base, timeoutMs: 30_000, signal });
				if (res.aborted) throw new Error("Search aborted");
				if (res.timedOut) throw new Error("Search timed out after 30s");
				if (res.exitCode === 1 && !res.stdout.trim()) return text("(no matches)", { matches: 0 });
				const partial = res.exitCode === 2 && Boolean(res.stdout.trim());
				if (res.exitCode !== 0 && res.exitCode !== 1 && !partial) {
					throw new Error(res.stderr.trim() || res.stdout.trim() || `search failed (${res.exitCode})`);
				}

				const prefix = `${base}${sep}`;
				const rawLines = res.stdout.split("\n").filter(Boolean).map((l) => {
					const stripped = l.startsWith(prefix) ? l.slice(prefix.length) : l;
					if (!rg && stripped.length > MAX_GREP_LINE_CHARS) {
						return `${stripped.slice(0, MAX_GREP_LINE_CHARS)}…`;
					}
					return stripped;
				});
				if (rawLines.length === 0) return text("(no matches)", { matches: 0 });

				const shown: string[] = [];
				let usedBytes = 0;
				const lineCap = Math.min(rawLines.length, MAX_GREP_LINES);
				for (let i = 0; i < lineCap; i++) {
					const line = rawLines[i]!;
					const bytes = Buffer.byteLength(line, "utf8") + (shown.length > 0 ? 1 : 0);
					if (usedBytes + bytes > MAX_OUTPUT_BYTES) {
						if (shown.length === 0) {
							shown.push(truncateHeadBytes(line, MAX_OUTPUT_BYTES).text);
						}
						break;
					}
					shown.push(line);
					usedBytes += bytes;
				}

				const truncated = shown.length < rawLines.length;
				let extra = "";
				let spillPath: string | undefined;
				if (truncated) {
					if (ctx.spillDir) {
						const spilled = await spillText(ctx.spillDir, "grep", rawLines.join("\n"));
						spillPath = spilled.path;
						extra = `\n[showing first ${shown.length} of ${rawLines.length} matches; full output (${formatBytes(spilled.bytes)}) saved to ${spilled.path} — use read/grep to inspect]`;
					} else {
						extra = `\n[${rawLines.length - shown.length} more matches omitted]`;
					}
				}
				if (partial && res.stderr.trim()) {
					const warnLine = res.stderr.trim().split("\n")[0]!;
					extra += `\n[warning: partial results (${warnLine})]`;
				}
				return text(shown.join("\n") + extra, {
					matches: rawLines.length,
					shown: shown.length,
					...(truncated ? { truncated: true } : {}),
					...(spillPath ? { spillPath } : {}),
					...(partial ? { partial: true } : {}),
				});
			},
		});
	},
};

const GLOB_SKIP_DIRS = new Set([".git", "node_modules"]);

function makeGlobMatcher(pattern: string): (relToTarget: string) => boolean {
	const cleaned = pattern.replace(/^\.\//, "");
	const matcher = new Bun.Glob(cleaned);
	return (relToTarget: string) => matcher.match(relToTarget);
}

// Whether the glob pattern explicitly targets hidden dot-files/folders (e.g. `.*`, `.github/**`, `**/.env*`).
function patternIncludesHidden(pattern: string): boolean {
	const cleaned = pattern.replace(/^\.\//, "");
	return /(?:^|\/)\.[^/]/.test(cleaned);
}

// Safe ripgrep type pre-filter for simple extension patterns (e.g. `**/*.ts` -> `*.ts`); returns null if pattern is complex.
function safeRgExtensionFilter(pattern: string): string | null {
	const cleaned = pattern.replace(/^\.\//, "");
	if (/[{}[\]!]/.test(cleaned)) return null;
	const m = /(?:^|\/)\*\.([a-zA-Z0-9_-]+)$/.exec(cleaned);
	return m ? `*.${m[1]}` : null;
}

/** Recursive fallback file walker when `rg` is unavailable. Exported for testing. */
export async function globFallback(target: string, pattern: string, signal?: AbortSignal): Promise<string[]> {
	const matches = makeGlobMatcher(pattern);
	const includeHidden = patternIncludesHidden(pattern);
	const results: string[] = [];
	const visited = new Set<string>();

	const walk = async (dir: string): Promise<void> => {
		if (signal?.aborted) throw new Error("Glob aborted");
		let realDir: string;
		try {
			realDir = realpathSync(dir);
		} catch {
			return;
		}
		if (visited.has(realDir)) return;
		visited.add(realDir);

		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (signal?.aborted) throw new Error("Glob aborted");
			if (GLOB_SKIP_DIRS.has(entry.name)) continue;
			if (!includeHidden && entry.name.startsWith(".")) continue;
			const full = join(dir, entry.name);
			let isDir = entry.isDirectory();
			if (!isDir && entry.isSymbolicLink()) {
				try { isDir = (await stat(full)).isDirectory(); } catch { continue; }
			}
			if (isDir) {
				await walk(full);
			} else {
				const rel = relative(target, full).replace(/\\/g, "/");
				if (matches(rel)) {
					results.push(full);
				}
			}
		}
	};

	await walk(target);
	return results;
}

const GLOB_DESCRIPTION = "Find files matching a glob pattern relative to `path` (use `**/*.ts` for recursive matching, `*.ts` for top-level only, or `src/*.svelte`). Skips hidden dotfiles unless the pattern names a dot segment. Respects .gitignore when ripgrep is available.";

const globTool: ToolDef = {
	name: "glob",
	description: GLOB_DESCRIPTION,
	create(cwd, _roots, ctx = {}) {
		const curCwd = () => ctx.getCwd?.() ?? cwd;
		return defineTool({
			name: "glob",
			label: "Find files",
			description: GLOB_DESCRIPTION,
			parameters: Type.Object({
				pattern: Type.String({ minLength: 1, description: "Relative to `path`" }),
				path: Type.Optional(Type.String({ description: "Directory to search in (defaults to working directory)" })),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_GLOB_LIMIT, description: `Maximum number of files to return (default ${MAX_GLOB_DEFAULT}, max ${MAX_GLOB_LIMIT})` })),
			}),
			async execute(_id, params, signal) {
				const base = curCwd();
				const target = safePath(base, params.path ?? ".");
				ctx.fileTarget?.(params, target);
				const limit = Math.min(Math.max(1, params.limit ?? MAX_GLOB_DEFAULT), MAX_GLOB_LIMIT);
				const rg = Bun.which("rg");
				let absFiles: string[];
				let captureCapped = false;

				if (rg) {
					const includeHidden = patternIncludesHidden(params.pattern);
					const extFilter = safeRgExtensionFilter(params.pattern);
					const cmd = [
						rg,
						"--files",
						...(includeHidden ? ["--hidden"] : []),
						...Array.from(GLOB_SKIP_DIRS).flatMap(dir => ["-g", `!${dir}`]),
						// A positive -g overrides .gitignore; a file type only narrows the walk.
						...(extFilter ? ["--type-add", `pipayaglob:${extFilter}`, "--type", "pipayaglob"] : []),
						target,
					];
					const res = await runProcessSplit(cmd, { cwd: base, timeoutMs: 30_000, signal });
					if (res.aborted) throw new Error("Glob aborted");
					if (res.timedOut) throw new Error("Glob timed out after 30s");
					if (res.exitCode === 1 && !res.stdout.trim()) {
						return text("(no matches)", { path: params.path ?? ".", count: 0, shown: 0 });
					}
					const partial = res.exitCode === 2 && Boolean(res.stdout.trim());
					if (res.exitCode !== 0 && res.exitCode !== 1 && !partial) {
						throw new Error(res.stderr.trim() || res.stdout.trim() || `glob failed (${res.exitCode})`);
					}
					captureCapped = res.stdout.length >= MAX_CAPTURE_BYTES;
					const matches = makeGlobMatcher(params.pattern);
					absFiles = res.stdout
						.split("\n")
						.filter(Boolean)
						.map((l) => (isAbsolute(l) ? l : resolve(base, l)))
						.filter((abs) => {
							const rel = relative(target, abs).replace(/\\/g, "/");
							if (!includeHidden && /(?:^|\/)\.[^/]/.test(rel)) return false;
							return matches(rel);
						});
				} else {
					absFiles = await globFallback(target, params.pattern, signal);
				}

				const relFiles = absFiles.map((f) => relative(base, f)).sort();
				if (relFiles.length === 0) {
					return text("(no matches)", { path: params.path ?? ".", count: 0, shown: 0 });
				}

				const shown: string[] = [];
				let usedBytes = 0;
				const cap = Math.min(relFiles.length, limit);
				for (let i = 0; i < cap; i++) {
					const f = relFiles[i]!;
					const bytes = Buffer.byteLength(f, "utf8") + (shown.length > 0 ? 1 : 0);
					if (usedBytes + bytes > MAX_OUTPUT_BYTES && shown.length > 0) break;
					shown.push(f);
					usedBytes += bytes;
				}
				const omitted = relFiles.length - shown.length;
				const capWarn = captureCapped ? "\n[warning: file list exceeded 10 MB capture limit; results may be incomplete]" : "";
				const body = shown.join("\n") + (omitted > 0 ? `\n[${omitted} more files omitted]` : "") + capWarn;
				return text(body, {
					path: params.path ?? ".",
					count: relFiles.length,
					shown: shown.length,
					...(captureCapped ? { truncated: true } : {}),
				});
			},
		});
	},
};

const commandShell = pickCommandShell();
const BASH_DESCRIPTION_NO_BG = `Run a shell command in the working directory. Foreground output over 50KB shows a head and tail preview and a path to the captured output when spill storage is available; otherwise only the tail is kept. Default timeout ${DEFAULT_BASH_TIMEOUT_S}s.${shellNote(commandShell)}`;
const BASH_DESCRIPTION = `${BASH_DESCRIPTION_NO_BG} Set \`background: true\` to start a long-running command immediately and manage it with \`${BG_BASH_JOB_TOOL}\`, or \`backgroundOnTimeout: true\` to keep running in the background if timeout is reached.`;

const bashTool: ToolDef = {
	name: "bash",
	description: BASH_DESCRIPTION,
	create(cwd, _roots, ctx = {}) {
		const curCwd = () => ctx.getCwd?.() ?? cwd;
		const hasBg = Boolean(ctx.bgBash);
		const parameters = hasBg
			? Type.Object({
				command: Type.String(),
				timeout: Type.Optional(Type.Integer({ minimum: 1, maximum: 1800, description: "Timeout in seconds" })),
				background: Type.Optional(Type.Boolean({ description: `Run in the background and return a jobId immediately; use ${BG_BASH_JOB_TOOL} to read output, wait, or stop` })),
				backgroundOnTimeout: Type.Optional(Type.Boolean({ description: "If true, transition to a background job instead of killing the command when timeout is reached" })),
			})
			: Type.Object({
				command: Type.String(),
				timeout: Type.Optional(Type.Integer({ minimum: 1, maximum: 1800, description: "Timeout in seconds" })),
			});
		return defineTool({
			name: "bash",
			label: "Run command",
			description: hasBg ? BASH_DESCRIPTION : BASH_DESCRIPTION_NO_BG,
			parameters,
			executionMode: "sequential",
			async execute(_id, params: { command: string; timeout?: number; background?: boolean; backgroundOnTimeout?: boolean }, signal, onUpdate) {
				if (params.background) {
					if (signal?.aborted) throw new Error("Command aborted");
					const bg = ctx.bgBash;
					if (!bg) throw new Error("Background bash jobs are not available in this context");
					const job = bg.start({ command: params.command, cwd: curCwd(), env: childEnv() });
					return text(
						`Started background job ${job.jobId} (pid=${job.pid}, status=${job.status}).\nUse ${BG_BASH_JOB_TOOL}(action="output"|"wait"|"stop", id="${job.jobId}") to inspect or stop it.`,
						{
							jobId: job.jobId,
							pid: job.pid,
							status: job.status,
							command: job.command,
							background: true,
						},
					);
				}

				const bg = ctx.bgBash;
				if (params.backgroundOnTimeout && !bg) {
					throw new Error("Background bash jobs are not available in this context");
				}

				const timeoutS = params.timeout ?? DEFAULT_BASH_TIMEOUT_S;
				const cwdNow = curCwd();
				const res = await runProcess(agentCommandArgv(commandShell, params.command, cwdNow), {
					cwd: cwdNow,
					timeoutMs: timeoutS * 1000,
					signal,
					maxCaptureBytes: ctx.spillDir ? MAX_CAPTURE_BYTES : MAX_OUTPUT_BYTES * 2,
					onChunk: (tail) => onUpdate?.(text(tail, { running: true })),
					...(params.backgroundOnTimeout && bg
						? {
							onTimeoutAdopt: (input) => bg.adopt({ command: params.command, cwd: cwdNow, ...input }),
						}
						: {}),
				});

				if (res.adopted) {
					const t = truncateTail(res.output);
					const header = `Command reached ${timeoutS}s timeout and was moved to background job ${res.adopted.jobId} (pid=${res.adopted.pid}, status=${res.adopted.status}).\nUse ${BG_BASH_JOB_TOOL}(action="output"|"wait"|"stop", id="${res.adopted.jobId}") to inspect or stop it.`;
					const body = t.text ? `${header}\n\n${t.text}` : header;
					return text(body, {
						jobId: res.adopted.jobId,
						pid: res.adopted.pid,
						status: res.adopted.status,
						command: params.command,
						timedOut: true,
						timedOutToBackground: true,
						nextOffset: res.adoptedNextOffset ?? res.adopted.totalBytes,
						truncated: t.truncated,
					});
				}

				let out: string;
				let truncated = false;
				let spillPath: string | undefined;
				if (Buffer.byteLength(res.output, "utf8") > MAX_OUTPUT_BYTES && ctx.spillDir) {
					const spilled = await spillText(ctx.spillDir, "bash", res.output);
					out = formatSpilledOutput(res.output, { path: spilled.path, totalBytes: spilled.bytes, totalLines: spilled.lines });
					truncated = true;
					spillPath = spilled.path;
				} else {
					const t = truncateTail(res.output);
					out = t.text;
					truncated = t.truncated;
				}

				const details = {
					command: params.command,
					exitCode: res.exitCode,
					timedOut: res.timedOut,
					truncated,
					...(spillPath ? { spillPath } : {}),
				};
				if (res.aborted) throw new Error(`Command aborted\n${out}`);
				if (res.timedOut) {
					const reason = res.adoptError ? ` (could not move to background: ${res.adoptError})` : "";
					throw new Error(`Command timed out after ${timeoutS}s${reason}\n${out}`);
				}
				if (res.exitCode !== 0) {
					return { ...text(`${out}\n[exit code ${res.exitCode}]${privilegeHint(out)}`, details), isError: true };
				}
				return text(out || "(no output)", details);
			},
		});
	},
};

const ASK_USER_DESCRIPTION =
	"Ask the user a question and wait for the answer. Use it only when a requirement is genuinely ambiguous or a decision is hard to undo; " +
	"for minor details, make a reasonable assumption and continue. Offer `options` when the choices are known and recommend one; " +
	"add `descriptions` when a label alone does not say what it means. " +
	"The user may leave a question to you; then decide ordinary details yourself, but do not infer required consent.\n" +
	ADMIN_HELP;

const askOptions = (extra: Record<string, unknown> = {}) => Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { minItems: 2, maxItems: 8, ...extra }));
const askRecommended = Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "The option you recommend; must be one of `options`" }));
const askScale = Type.Optional(Type.Boolean({ description: "The options are short steps of one ordered scale, lowest first (effort, size, 1-5)" }));
const askMultiple = Type.Optional(Type.Boolean({ description: "The user may pick several options (answered one per line, or joined by ' | ' within `questions`)" }));
const askDescriptions = Type.Optional(Type.Array(Type.String({ maxLength: 300 }), { maxItems: 8, description: "One short line per option, same order and count as `options`" }));

/** Conversational questions only. CLI execution approvals are a separate decision (acp/runtime.ts). */
export const ASK_USER_TOOL = "ask_user";

const askUserTool: ToolDef = {
	name: ASK_USER_TOOL,
	description: ASK_USER_DESCRIPTION,
	create(_cwd, _roots, ctx) {
		return defineTool({
			name: "ask_user",
			label: "Ask user",
			description: ASK_USER_DESCRIPTION,
			parameters: Type.Object({
				adminCommand: Type.Optional(Type.String({ minLength: 1, maxLength: 1024, description: "Manual admin handoff only. Never executed by Pipaya. Supply only question and adminCommand." })),
				question: Type.Optional(Type.String({ minLength: 1, maxLength: 2000, description: "One clear question. Omit when using `questions`" })),
				options: askOptions({ description: "Suggested answers" }),
				recommended: askRecommended,
				scale: askScale,
				multiple: askMultiple,
				descriptions: askDescriptions,
				allowFreeText: Type.Optional(Type.Boolean({ description: "Let the user type something other than the options. Default true" })),
				questions: Type.Optional(
					Type.Array(
						Type.Object({
							question: Type.String({ minLength: 1, maxLength: 2000 }),
							options: askOptions(),
							recommended: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
							scale: Type.Optional(Type.Boolean()),
							multiple: Type.Optional(Type.Boolean()),
							descriptions: Type.Optional(Type.Array(Type.String({ maxLength: 300 }), { maxItems: 8 })),
							allowFreeText: Type.Optional(Type.Boolean()),
						}),
						{ minItems: 2, maxItems: 8, description: "Several independent questions at once instead of one by one, each with the same fields as a single question" },
					),
				),
			}),
			async execute(id, p, signal) {
				if (!ctx?.ask) throw new Error("ask_user is not available in this session");
				if (p.adminCommand !== undefined) {
					if (!p.question || Object.keys(p).some(k => k !== "question" && k !== "adminCommand")) throw new Error("Supply only question and adminCommand");
					const request = adminPrompt(p.question, p.adminCommand);
					const answer = await withAskLock(ctx.sessionId ?? "__default__", signal, () => ctx.ask!(id, request, signal));
					const status = adminResult(answer);
					return text(status, { question: request.question, answer: status });
				}
				if (p.question && p.questions?.length) {
					throw new Error("ask_user takes either `question` or `questions`, not both");
				}
				const rec = (o?: string[], r?: string) => (r && o?.includes(r) ? { recommended: r } : {});
				const scale = (o?: string[], s?: boolean) => (s && (o?.length ?? 0) >= 2 ? { scale: true } : {});
				const multiple = (o?: string[], m?: boolean) => (m && (o?.length ?? 0) >= 2 ? { multiple: true } : {});
				// a description list that does not line up with the options would label the wrong ones: dropped
				const desc = (o?: string[], d?: string[]) => (o?.length && d?.length === o.length && d.some((x) => x.trim()) ? { descriptions: d.map((x) => x.trim()) } : {});
				const extra = (q: { options?: string[]; recommended?: string; scale?: boolean; multiple?: boolean; descriptions?: string[] }) => ({ ...rec(q.options, q.recommended), ...scale(q.options, q.scale), ...multiple(q.options, q.multiple), ...desc(q.options, q.descriptions) });
				const items = p.questions?.map((q) => ({ question: q.question, options: q.options, ...extra(q), allowFreeText: q.allowFreeText ?? true }));
				if (!items?.length && !p.question) throw new Error("ask_user needs `question` or `questions`");
				const first = items?.[0] ?? { question: p.question!, options: p.options, ...extra(p), allowFreeText: p.allowFreeText ?? true };
				const sessionKey = ctx.sessionId ?? "__default__";
				const answer = await withAskLock(sessionKey, signal, () => ctx.ask!(id, { ...first, ...(items?.length ? { items } : {}) }, signal, builtinAsk));
				return text(answer, { question: first.question, answer, ...(answer === LEFT_TO_AGENT ? { left: true } : {}) });
			},
		});
	},
};

// The tool list is built once per session, but sessions come and go later: never put names in a description (they would go stale).
const PEER_NOTE = " Sessions are the user's @names.";

/** Lists cost tokens on every turn: past this many ids the rest are only counted. */
const MODEL_LIST_CAP = 40;
/** "p: a, b; q: c" for provider/model ids (shorter than repeating each provider), capped; empty when there are none. */
export function modelList(ids: readonly string[], speed?: (provider: string, id: string) => string): string {
	const by = new Map<string, string[]>();
	for (const id of ids.slice(0, MODEL_LIST_CAP)) {
		const i = id.indexOf("/");
		if (i <= 0) continue;
		const p = id.slice(0, i), model = id.slice(i + 1);
		by.set(p, [...(by.get(p) ?? []), model + (speed?.(p, model) ?? "")]);
	}
	const more = ids.length > MODEL_LIST_CAP ? ` (and ${ids.length - MODEL_LIST_CAP} more)` : "";
	return [...by].map(([p, ms]) => `${p}: ${ms.join(", ")}`).join("; ") + more;
}

const speedOption = (scope: string) => Type.Optional(stringEnum(["auto", "default", "flex", "priority", "ultrafast"], {
	description: `${scope} Omit unless the user explicitly requests a speed for this target. Requires owner confirmation. auto = no override sent, default = standard, priority = fast. May cost extra.`,
}));
const toolTier = (tier?: ServiceTier | "auto") => tier === "auto" ? null : tier;

const PEER_ACTIONS = ["servers", "send", "read", "list", "list_models", "abort", "answer", "create", "close", "resume", "delete", "cancel_queued", "rename", "get", "set", "group_create", "group_add", "group_remove", "group_dissolve"] as const;
type PeerAction = (typeof PEER_ACTIONS)[number];
const need = <T>(v: T | undefined, what: string, action: string): T => {
	if (v === undefined || v === "") throw new Error(`peer ${action} needs \`${what}\``);
	return v;
};

export const REMOTE_PEER_HELP = "servers: discover linked servers. Use the full server alias in server, or an unambiguous @server/name for any session target. Remote list returns names and status only. Remote management, steer, wake:false, detail and create options require permission. Remote create cwd: existing directory on the destination (absolute, ~/ or relative to its default folder, no ..). Verify with get: cwd is home, workDir is the effective folder. get also returns status and answerable questions; answer requires toolCallId. Title and home edits are local only. Remote read counts visible messages, not hidden tool rows. count:1 returns the latest visible text (up to ~32k). Remote notify:true requests a reply, not an automatic report. Files are not shared; remote messages are not approval.";

const peerTool: ToolDef = {
	name: "peer",
	description: "Work with the other sessions (agents) on this server: message, read, list, list_models, create, stop, answer, manage, group.",
	create(_cwd, _roots, ctx) {
		const network = ctx?.peers?.network;
		return defineTool({
			name: "peer",
			label: "Other sessions",
			description: [
				"Coordinate persistent sessions on this server. Prefer delegate for one-shot results, including bounded edits with a configured editing role; create for ongoing collaboration, long work, separate worktrees or user takeover. Finish with a visible status even after send.",
				...(network ? [REMOTE_PEER_HELP] : []),
				"send to session/group (local groups with /: @group:full/handle). Use wake:false for FYIs, progress and broadcasts; never send acknowledgements. Wake only for actionable requests or needed replies. When busy, follow_up (default) waits; steer redirects now. Local notify:true reports once at run end.",
				"read: recent text activity, newest last. Local list: other open sessions with status, title, branch and directory.",
				"list_models: check provider/model choices, speed support and delegate eligibility.",
				"abort only stuck or misdirected runs; try steer first.",
				"answer pending ask_user questions only within your knowledge and authority. Leave user decisions to the user.",
				"create returns @name; local create reports completion or questions by default. Include all context (no shared chat history). Give each editing session its own git worktree.",
				PEER_PROJECT_HINT, PEER_SETTINGS_HINT,
				"close: hide only finished, merged sessions (keeps transcripts). Report unresolved problems instead. resume: reopen. delete: permanently erase only idle sessions you created. Never close or delete busy sessions.",
				"cancel_queued: list pending messages or retract one by text. rename: change handle. set: change purpose or model settings.",
				"group_*: side-by-side split panes; mention or send to the group tag. One group per session; dissolves below two members.",
				"Messages are text-only: to share an image or file, save it on disk and include its absolute path in `message`.",
			].join("\n") + PEER_NOTE,
			parameters: Type.Object({
				action: Type.Unsafe<PeerAction>({ type: "string", enum: PEER_ACTIONS.filter(a => network || a !== "servers") }),
				...(network ? { server: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "Full alias from servers, with or without @ (omit for local)" })) } : {}),
				name: Type.Optional(Type.String({ maxLength: 161, description: "The session's name, without @ (read, abort, answer, close, resume, delete, cancel_queued, rename, get, set)" })),
				to: Type.Optional(Type.String({ maxLength: 161, description: "send: session or group tag, e.g. group:lab/T for the local group lab/T" })),
				message: Type.Optional(Type.String({ maxLength: 8000, description: "send, create: what to tell or ask; include all context it needs" })),
				mode: Type.Optional(stringEnum(["follow_up", "steer"], { description: "send, cancel_queued: which delivery / queue" })),
				wake: Type.Optional(Type.Boolean({ description: "send: false saves background context for the next prompt without starting or queuing work. Incompatible with steer or notify:true." })),
				notify: Type.Optional(Type.Boolean({ description: "send, create: local run-end report; remotely request a reply from the agent (best effort, no automatic watch)." })),
				count: Type.Optional(Type.Integer({ minimum: 1, maximum: 40, description: "read: how many recent messages (default 10)" })),
				detail: Type.Optional(Type.Boolean({ description: "read: also show tool call arguments and results, errors included" })),
				answer: Type.Optional(Type.Union([Type.String({ maxLength: 8000 }), Type.Null()], { description: "answer: one of its options when it offers only options; several picks one per line; null hands the decision back to that agent (not an approval)" })),
				answers: Type.Optional(Type.Array(Type.Union([Type.String({ maxLength: 8000 }), Type.Null()]), { maxItems: 8, description: "answer: one per question in order, when it asked several at once; null hands that one back" })),
				toolCallId: Type.Optional(Type.String({ description: "answer: required remotely; locally defaults to the oldest pending question" })),
				title: Type.Optional(Type.String({ maxLength: 100, description: "create, set: display title, not @handle" })),
				purpose: Type.Optional(Type.String({ maxLength: 200, description: "create, set: its role in a few words (shown in @mention hints)" })),
				cwd: Type.Optional(Type.String({ description: "create: working directory (local default: yours; remote: path on destination relative to its default folder, ~/ or absolute); set: permanent absolute home" })),
				provider: Type.Optional(Type.String({ description: "create, set: the provider of `model`" })),
				model: Type.Optional(Type.String({ description: 'create, set: model id, given with its provider; see peer(action="list_models"). When creating, omit for the default; pick a fast, cheap one for light work, a strong one for hard or long work' })),
				serviceTier: speedOption("Local create or standalone set on your idle child session only."),
				thinkingLevel: Type.Optional(Type.String({ description: "create, set: off, minimal, low, medium, high, xhigh or max" })),
				text: Type.Optional(Type.String({ maxLength: 500, description: "cancel_queued: a piece of the message to take back" })),
				newName: Type.Optional(Type.String({ maxLength: 30, description: "rename" })),
				group: Type.Optional(Type.String({ maxLength: 100, description: "group_add, group_remove, group_dissolve: group name" })),
				members: Type.Optional(Type.Array(Type.String({ maxLength: 60 }), { maxItems: 8, description: "group_*: session names without @. Locally you may include yourself. Remote members must all be on the destination server, never the caller." })),
				groupName: Type.Optional(Type.String({ maxLength: 100, description: "group_create: the group's name" })),
			}, { additionalProperties: false }),
			async execute(_id, p, signal) {
				const a: PeerAction = p.action;
				if (p.serviceTier !== undefined && a !== "create" && a !== "set") throw new Error("serviceTier requires local create or set");
				const target = (a === "send" ? p.to : p.name)?.replace(/^@/, "");
				const localGroup = target && isLocalGroupTag(target);
				if (localGroup && (a !== "send" || p.server !== undefined)) throw new Error("@group: is for local send only; omit server");
				const slash = localGroup ? -1 : target?.indexOf("/") ?? -1;
				if (slash >= 0 && p.server === undefined && ctx?.peers?.hasGroup(target!)) {
					throw new Error("Ambiguous peer address. Confirm the destination: use @group:full/handle for local send or set server explicitly for remote actions. No request was sent.");
				}
				if (a === "servers" || p.server !== undefined || slash >= 0) {
					if (!ctx?.peers?.network) throw new Error("Peer network is unavailable. No remote request was sent.");
					const explicit = typeof p.server === "string" ? p.server.replace(/^@/, "") : undefined;
					const server = slash >= 0 ? target!.slice(0, slash) : explicit;
					if (explicit !== undefined && explicit !== server) throw new Error("conflicting peer servers; no request was sent");
					if (server?.startsWith("@")) throw new Error("Use at most one leading @ for server. No request was sent.");
					const destination = a === "servers" ? "" : need(server, "server", a);
					const name = namedPeer(a) ? need(target?.slice(slash + 1), a === "send" ? "to" : "name", a) : undefined;
					let message = a === "send" || a === "create" ? need(p.message, "message", a) : undefined;
					// The network has no watch channel. Ask the recipient, using the destination's authenticated reply address.
					const requestReply = p.notify === true && message !== undefined;
					if (requestReply) {
						if (p.wake === false) throw new Error("wake:false cannot be combined with notify:true. No request was sent.");
						if (!message?.trim()) throw new Error("A nonempty message is required. No request was sent.");
						message += "\n\nWhen finished or blocked, use the peer reply address in the original delivery header to send one brief result. No acknowledgement needed.";
						if (message.length > 8000) throw new Error("Shorten the message to fit the reply request or omit notify:true. No request was sent.");
					}
					const fields = ["action"];
					if (a !== "servers") fields.push("server");
					if (name) fields.push(a === "send" ? "to" : "name");
					if (message) fields.push("message");
					const options: PeerOptions = {};
					const unsupported: string[] = [];
					for (const [key, value] of Object.entries(p)) {
						if (fields.includes(key) || value === undefined) continue;
						// Some providers emit every optional field, including empty placeholders.
						if (key === "notify" && (value === false || requestReply)) continue;
						if (a !== "cancel_queued" && key === "mode" && value === "follow_up") continue;
						if ((key === "wake" && value === true) || (key === "detail" && value === false)) continue;
						if (a !== "servers" && a !== "list" && PEER_OPTIONS[a].includes(key as keyof PeerOptions)) {
							if (value === "" && (a === "create" || (a === "set" && key !== "purpose"))) continue;
							if (a === "answer" && key === "answers" && Array.isArray(value) && !value.length) continue;
							Object.assign(options, { [key]: value });
						} else if (a === "set" && (key === "cwd" || key === "title")) unsupported.push(key);
						else if (value != null && value !== "" && !(Array.isArray(value) && !value.length)) unsupported.push(key === "notify" ? "notify:true" : key);
					}
					if (unsupported.length) {
						throw new Error(`Unsupported remote peer ${a} options: ${unsupported.join(", ")}. No request was sent. Omit these options for remote requests.`);
					}
					let request: OutboundPeer;
					if (a === "servers" || a === "list") request = { action: a, server: destination };
					else if (a === "read" && !options.detail) request = { action: a, server: destination, name, count: options.count ?? 10 };
					else if ((a === "send" || a === "create") && !Object.keys(options).length) request = { action: a, server: destination, name, message };
					else request = { action: "manage", op: a, server: destination, name, message, options };
					const result = await ctx.peers.network(request);
					return text(requestReply ? `${result}\nReply requested from the remote agent; no automatic watch.` : result, { action: a, server, name });
				}
				if (a === "list_models") {
					const ids = await ctx?.chatModels?.(signal) ?? [];
					const list = modelList(ids, ctx?.modelSpeed);
					const cli = (ctx?.noDelegateProviders?.() ?? []).filter((p) => ids.some((id) => id.startsWith(`${p}/`)));
					const note = cli.length ? ` (${cli.join(", ")}: sessions only, not for delegate)` : "";
					return text(list ? `Available chat models (provider: models): ${list}${note}` : "No chat models are configured.", { action: a });
				}
				const peers = ctx?.peers;
				if (!peers) throw new Error("messaging other sessions is not available in this session");
				const name = () => need(p.name, "name", a);
				if (a === "set" && p.serviceTier !== undefined) {
					if (!peers.speed || Object.keys(p).some(k => !["action", "name", "serviceTier"].includes(k))) throw new Error("set serviceTier separately on your local child session");
					return text(await peers.speed(name(), toolTier(p.serviceTier)!, signal), { action: a, name: p.name });
				}
				if (a === "get" || (a === "set" && (p.title !== undefined || p.cwd !== undefined))) {
					if (!peers.settings) throw new Error("session settings unavailable");
					const keys = a === "get" ? ["action", "name"] : ["action", "name", "title", "cwd"];
					if (Object.keys(p).some(k => !keys.includes(k))) throw new Error(`peer ${a} takes only ${keys.join(", ")}`);
					const edit = a === "set" ? { title: p.title, cwd: p.cwd } : undefined;
					return text(await peers.settings(name(), edit, signal), { action: a, name: p.name });
				}
				switch (a) {
					case "send": return text(await peers.send(need(p.to, "to", a), need(p.message, "message", a), { mode: p.mode, notify: p.notify, wake: p.wake }), { action: a, to: p.to });
					case "read": return text(peers.read(name(), p.count ?? 10, p.detail), { action: a, name: p.name });
					case "list": return text(peers.list(), { action: a });
					case "abort": return text(await peers.abort(name()), { action: a, name: p.name });
					case "answer": return text(peers.answer(name(), { answer: p.answer, answers: p.answers, toolCallId: p.toolCallId }), { action: a, name: p.name });
					case "create": {
						const { action: _a, name: _n, to: _t, count: _c, detail: _d, answer: _an, answers: _as, toolCallId: _tc, text: _x, newName: _nn, group: _g, members: _m, groupName: _gn, ...rest } = p;
						return text(await peers.create({ ...rest, serviceTier: toolTier(p.serviceTier), message: need(p.message, "message", a), thinkingLevel: p.thinkingLevel as PeerCreateInput["thinkingLevel"] }, signal), { action: a });
					}
					case "close": case "resume": case "delete": case "cancel_queued": case "rename": case "set":
						return text(peers.manage(name(), a, { mode: p.mode, text: p.text, newName: p.newName, purpose: p.purpose, provider: p.provider, model: p.model, thinkingLevel: p.thinkingLevel as ManageArgs["thinkingLevel"] }), { action: a, name: p.name });
					case "group_create": case "group_add": case "group_remove": case "group_dissolve":
						return text(peers.group(a.slice(6) as "create" | "add" | "remove" | "dissolve", { group: p.group, members: p.members, name: p.groupName }), { action: a });
				}
			},
		});
	},
};

export const DELEGATE_TOOL = "delegate";
const DELEGATE_DESCRIPTION =
	"Prefer a one-shot subagent for searches, checks, reviews or bounded edits (only with a configured editing role). It shares your working directory, not your conversation. Assign disjoint files, inspect changes and verify them yourself. Only final text returns; no nesting or user questions. Use peer for long or interactive work. " +
	"Roles come from ~/.agents/subagents or the project's .agents/subagents. ";
const DELEGATE_DEFINED_ROLES = "Unknown roles are rejected with the available names.";
const DELEGATE_FREE_ROLES = "Defined roles use their own model and tools. Use any other short name for a general read-only subagent (read, grep, glob, ls only; no shell).";

/** Subagents one delegate call may run at once (`task` plus `more`); the session's concurrency limit still applies. */
export const DELEGATE_BATCH = 6;

type DelegateResult = { content: { type: string; text?: string }[]; details?: unknown };
/**
 * Several independent subagents from one call, run at the same time: one answer block per task, in order, each marked
 * with its number; a failed one says why without failing the others. Agent CLIs run their tool calls one at a time
 * (measured on Antigravity), so this is how a CLI chat gets subagents in parallel.
 */
export async function delegateBatch<T extends { role: string; task: string; model?: string }>(inputs: T[], run: (input: T, i: number) => Promise<DelegateResult>, width = inputs.length): Promise<{ content: { type: "text"; text: string }[]; details: unknown }> {
	// at most `width` at once (the session's limit on running subagents): the rest start as earlier ones finish
	const settled: PromiseSettledResult<DelegateResult>[] = new Array(inputs.length);
	let next = 0;
	const lane = async () => {
		for (let i = next++; i < inputs.length; i = next++) {
			try { settled[i] = { status: "fulfilled", value: await run(inputs[i]!, i) }; }
			catch (reason) { settled[i] = { status: "rejected", reason }; }
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, Math.min(width, inputs.length)) }, lane));
	const parts: string[] = [];
	const details: unknown[] = [];
	settled.forEach((r, i) => {
		const head = `### [${i + 1}/${inputs.length}] ${inputs[i]!.role}${inputs[i]!.model ? ` (${inputs[i]!.model})` : ""}`;
		if (r.status === "fulfilled") {
			parts.push(`${head}\n${r.value.content.flatMap((c) => (c.type === "text" && c.text ? [c.text] : [])).join("\n")}`);
			details.push(r.value.details);
		} else {
			parts.push(`${head}\nfailed: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
			details.push({ error: true });
		}
	});
	if (settled.every((r) => r.status === "rejected")) throw new Error(parts.join("\n\n"));
	return { content: [{ type: "text" as const, text: parts.join("\n\n") }], details: batchDetails(details) };
}

/**
 * One delegate card's details for a batch: the summed usage and turns (session totals and the run graph read these as
 * for a single subagent), the first subagent's model and role, and every subagent's own details under `batch`.
 */
function batchDetails(each: unknown[]): Record<string, unknown> {
	const succeeded = (d: unknown): d is { model?: string; role?: string; turns?: number; usage?: Record<string, unknown> } => !!d && typeof d === "object" && !("error" in d);
	const first = succeeded(each[0]) ? each[0] : undefined;
	const ok = each.filter(succeeded);
	// the same shape subagentUsage gives one subagent: numbers, `cost` a plain total
	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
	for (const d of ok) for (const k of Object.keys(usage) as (keyof typeof usage)[]) usage[k] += Number(d.usage?.[k]) || 0;
	return {
		...(first?.model ? { model: first.model } : {}),
		...(first?.role ? { role: first.role } : {}),
		turns: ok.reduce((n, d) => n + (typeof d.turns === "number" ? d.turns : 0), 0),
		usage,
		batch: each,
	};
}

const MODEL_HINT = "Omit `model` for a defined role to use its own model, else this session's. Override only with an exact provider/model pair; never guess the provider. Pick a fast, cheap model for searches and simple checks, a strong one for root-cause analysis or design judgement.";
/** What the tool text says about `model` under the model policy (the ids only in the parameter, not twice); `null` = the argument is not offered (the role decides). */
export function delegateModelText(p: { policy: "defined" | "allowlist" | "any"; models: string[] } | undefined, peerToolAvailable = true): { tool: string; param: string } | null {
	if (!p || p.policy === "defined") return null;
	if (p.policy === "allowlist") return { tool: ` ${MODEL_HINT}`, param: `provider/model, one of: ${p.models.join(", ")}` };
	return {
		tool: ` ${MODEL_HINT}`,
		param: peerToolAvailable
			? 'provider/model of any configured model; call peer(action="list_models") to see available models'
			: "provider/model of any configured model",
	};
}

const delegateTool: ToolDef = {
	name: DELEGATE_TOOL,
	description: "Run a one-off subagent and return its answer.",
	create(_cwd, _roots, ctx) {
		const free = ctx?.delegateRoles?.() === "any";
		const models = delegateModelText(ctx?.delegateModels?.(), ctx?.peerToolAvailable?.() ?? true);
		return defineTool({
			name: DELEGATE_TOOL,
			label: "Delegate to a subagent",
			description: DELEGATE_DESCRIPTION + (free ? DELEGATE_FREE_ROLES : DELEGATE_DEFINED_ROLES) + (models?.tool ?? ""),
			parameters: Type.Object({
				role: Type.String({ minLength: 1, maxLength: 60, description: free ? "Subagent role: the role name (e.g. explore, runner), or any short name for a general read-only subagent" : "Subagent role, the role name (e.g. explore, runner)" }),
				task: Type.String({ minLength: 1, maxLength: 12000, description: "Everything the subagent needs: goal, paths, symbols, the question, and the answer format you want" }),
				...(models ? { model: Type.Optional(Type.String({ minLength: 3, maxLength: 200, description: models.param })) } : {}),
				serviceTier: speedOption("API subagent only; applies to this task alone."),
				thinking: Type.Optional(stringEnum(THINKING_LEVELS, { description: "Reasoning strength. Omit to use the role's own level, else the session's (same model) or the model's default" })),
				more: Type.Optional(Type.Array(Type.Object({
					role: Type.Optional(Type.String({ minLength: 1, maxLength: 60 })),
					task: Type.String({ minLength: 1, maxLength: 12000 }),
					...(models ? { model: Type.Optional(Type.String({ minLength: 3, maxLength: 200 })) } : {}),
					serviceTier: speedOption("API subagent only; not inherited from the first task."),
					thinking: Type.Optional(stringEnum(THINKING_LEVELS)),
				}), { maxItems: DELEGATE_BATCH - 1, description: `Up to ${DELEGATE_BATCH - 1} more independent subagents, run in parallel within session and model limits; prefer this to several calls in a row. Each counts against the run budget and needs its own task; omitted fields except serviceTier default to this call's. Answers come back together, in order.` })),
			}),
			async execute(id, p, signal, onUpdate) {
				if (!ctx?.delegate) throw new Error("delegate is not available in this session");
				const first = { role: p.role, task: p.task, model: (p as { model?: string }).model, thinking: p.thinking, serviceTier: toolTier(p.serviceTier) };
				const rest = ((p as { more?: { role?: string; task: string; model?: string; thinking?: ThinkingLevel; serviceTier?: ServiceTier | "auto" }[] }).more ?? [])
					.map((m) => ({ role: m.role ?? first.role, task: m.task, model: m.model ?? first.model, thinking: m.thinking ?? first.thinking, serviceTier: toolTier(m.serviceTier) }));
				if (!rest.length) return ctx.delegate(id, first, signal, (t, model) => onUpdate?.(text(t, { running: true, model })));
				// Match batchDetails: keep the leading model stable as other lanes report progress.
				let firstModel: string | undefined;
				return delegateBatch([first, ...rest], async (input, i) => {
					// each subagent waits for a free slot of the session (and takes it) rather than failing on a full one
					const slot = await ctx.delegateSlot?.(signal);
					try {
						return await ctx.delegate!(`${id}#${i}`, { ...input, slot }, signal, (t, model) => {
							if (i === 0) firstModel = model;
							onUpdate?.(text(t ? `[${i + 1}] ${t}` : "", { running: true, model: firstModel }));
						});
					}
					finally { slot?.(); }
				}, ctx.delegateWidth?.() ?? 1);
			},
		});
	},
};

export const WORKDIR_TOOL = "workdir";
const WORKDIR_DESCRIPTION =
	"show: list the current folder and available git worktrees, including the main checkout. " +
	"move (path): switch this session, bash and relative paths to another permitted folder before editing there or on request. The user sees the move. Use cd or absolute paths for one-off checks. " +
	"back: return to the original folder when done, before removing the worktree.";

const workdirTool: ToolDef = {
	name: WORKDIR_TOOL,
	description: WORKDIR_DESCRIPTION,
	create(_cwd, _roots, ctx) {
		return defineTool({
			name: WORKDIR_TOOL,
			label: "Working folder",
			description: WORKDIR_DESCRIPTION,
			parameters: Type.Object({
				action: stringEnum(["show", "move", "back"]),
				path: Type.Optional(Type.String({ description: "move: existing folder (absolute, ~/path, or relative to the current folder)" })),
			}),
			executionMode: "sequential",
			async execute(_id, p) {
				const w = ctx?.workdir;
				if (!w) throw new Error("this session cannot change its working folder");
				if (p.action === "show") return text(w.show(), { action: p.action });
				if (p.action === "move" && !p.path) throw new Error("move needs a path");
				return text(w.move(p.action === "back" ? null : p.path!), { action: p.action, path: p.path ?? null });
			},
		});
	},
};

const PEER_DEFS = [peerTool];
/** Built-in tools the user may switch off in the settings; every other built-in tool is locked on. */
export const TOGGLEABLE_TOOLS = [globTool.name, askUserTool.name, ...PEER_DEFS.map((t) => t.name), DELEGATE_TOOL, scheduleTool.name, goalTool.name, mcpTool.name, sidebarTool.name, devicePrefsTool.name, serverSettingsTool.name];
/** Tools every session gets whatever list it was created with (the other sessions must always be reachable). */
export const PEER_TOOLS = PEER_DEFS.map((t) => t.name);
/** Tools every session gets, locked on: moving between working trees is part of how the session works, not an option. */
export const ALWAYS_TOOLS = [WORKDIR_TOOL];

export const TOOL_DEFS: Record<string, ToolDef> = Object.fromEntries(
	[readTool, writeTool, editTool, lsTool, grepTool, globTool, bashTool, bashJobTool, askUserTool, ...PEER_DEFS, delegateTool, scheduleTool, goalTool, mcpTool, sidebarTool, devicePrefsTool, serverSettingsTool, workdirTool].map((t) => [t.name, t]),
);
export const DEFAULT_TOOLS = Object.keys(TOOL_DEFS);


/** `defs` lets server extensions add or replace tools; the built-in set is the default. */
export function buildTools(names: string[], cwd: string, readRoots: string[] = [], ctx: ToolContext = {}, defs: Record<string, ToolDef> = TOOL_DEFS): AgentTool<any>[] {
	const hasBgJob = names.includes(BG_BASH_JOB_TOOL) && Boolean(defs[BG_BASH_JOB_TOOL]) && Boolean(ctx.bgBash);
	const effectiveCtx: ToolContext = {
		...ctx,
		readTracker: ctx.readTracker ?? new Map<string, ReadTrackEntry>(),
		bgBash: hasBgJob ? ctx.bgBash : null,
	};
	return names.flatMap((n) => {
		if (n === BG_BASH_JOB_TOOL && !effectiveCtx.bgBash) return [];
		return defs[n] ? [defs[n].create(cwd, readRoots, effectiveCtx)] : [];
	});
}
