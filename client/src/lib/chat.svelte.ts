import type { SettingsChange, WorkdirChange } from "@shared/events";
import { loopError } from "@shared/loop-error";
import { parseQueued, parseRetrying, type QueuedState, type RetryState } from "./retry-state";
import { errorText, ApiError, type Api, type StoredMessage } from "./api";
import { uid } from "./format";
import { learnTokens, SpeedMeter } from "./output-speed";
import { applyQueueEvent, deliveredIndex, type QueuedItem } from "./queue";
import { localizeError } from "./ko-error";
import { LocalizedError, msg, t } from "./i18n";
import type {
	Session,
	AcpState,
	AgentMessage,
	AssistantBlock,
	AssistantItem,
	AssistantMessage,
	ChatItem,
	CheckpointTurnSummary,
	CompactionResult,
	ContextUsage,
	EntryItem,
	PipayaEvent,
	SessionDetail,
	FileRef,
	MessageNote,
	ImageBlock,
	StreamDelta,
	ToolRun,
	Usage,
	UploadFile,
	UserItem,
} from "./types";

/**
 * A message on its way out: what was typed, with its pictures and files, and when (`at`, to give several back in the
 * order they were written; the server drops steers before follow-ups). `pending` while its send is in flight (the
 * input still holds it, so a stop then marks it `returned` instead of handing it back a second time). `byHand` when the
 * user took it back out of the queue (the input takes it without the "stopped" notice).
 */
export type Outgoing = {
	clientRequestId?: string;
	mode?: QueuedItem["mode"];
	interactive?: boolean;
	text: string;
	images: ImageBlock[];
	files: UploadFile[];
	at?: number;
	pending?: boolean;
	returned?: boolean;
	byHand?: boolean;
	reply?: { text: string; who?: string } | null;
	replyBody?: string;
};

type StoredEntry = Awaited<ReturnType<Api["serverExtensionEntries"]>>[number];
const entryItem = (en: StoredEntry): EntryItem => ({ kind: "entry", key: `e${en.id}`, id: en.id, extension: en.extension, entryType: en.type, data: en.data, ts: en.createdAt });
const beforeEntry = (prev: ChatItem, en: EntryItem) =>
	prev.ts < en.ts || (prev.ts === en.ts && (prev.kind !== "entry" || prev.id < en.id));

/** Merge into a plain array once, not a reactive splice per record. Walk backwards as for live
 * inserts: message times can be out of order and the streaming item must stay last. */
function mergeEntries(items: ChatItem[], entries: EntryItem[]): ChatItem[] {
	if (!entries.length) return items;
	entries.sort((a, b) => a.ts - b.ts || a.id - b.id);
	let at = items.length;
	const merged: ChatItem[] = [];
	const tail = items.at(-1);
	if (tail?.kind === "assistant" && tail.streaming) merged.push(items[--at]!);
	for (let i = entries.length - 1; i >= 0; i--) {
		const en = entries[i]!;
		while (at && !beforeEntry(items[at - 1]!, en)) merged.push(items[--at]!);
		merged.push(en);
	}
	while (at) merged.push(items[--at]!);
	return merged.reverse();
}

/** Concatenate the text parts of a content array (or pass a string through). */
export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((c) => (c && c.type === "text" ? String(c.text ?? "") : "")).join("");
}

/** The pictures in a tool result, kept apart from its text. */
export function imagesOf(content: unknown): ImageBlock[] {
	if (!Array.isArray(content)) return [];
	return content.filter((c): c is ImageBlock => !!c && c.type === "image" && typeof c.data === "string" && typeof c.mimeType === "string");
}

/** Provider and ACP input is JSON, but not every provider actually sends an object for a tool call. */
function toolArgs(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
	const proto = Object.getPrototypeOf(value);
	return proto === null || proto === Object.prototype ? value as Record<string, unknown> : {};
}

/** `partial`: a reply still being written. Its empty blocks stay, because the deltas that follow address blocks by index. */
function blocksOf(m: AssistantMessage, partial = false): AssistantBlock[] {
	const out: AssistantBlock[] = [];
	for (const c of m.content ?? []) {
		if (c.type === "text") {
			if (c.text || partial) out.push({ type: "text", text: c.text ?? "" });
		} else if (c.type === "thinking") {
			out.push({ type: "thinking", text: c.redacted ? "(redacted)" : c.thinking, done: true });
		} else if (c.type === "toolCall") {
			out.push({ type: "tool", id: c.id, name: c.name, args: toolArgs(c.arguments) });
		}
	}
	return out;
}

const RUN_ERROR_MESSAGES: Record<string, string> = {
	"The run was interrupted because the server shut down.": msg("서버가 종료되어 작업이 중단되었습니다."),
	"The run was interrupted because the server stopped unexpectedly.": msg("서버가 예기치 않게 멈춰 작업이 중단되었습니다."),
	"The run did not stop in time and was forced to stop.": msg("작업이 제때 끝나지 않아 강제로 중단되었습니다."),
};

/** Translates known server-side interruption messages into the active UI language, including recognized provider errors. */
export function formatRunError(error: string | undefined | null): string {
	if (!error) return "";
	const loop = loopError(error);
	if (loop?.kind === "calls") return t("같은 도구 호출이 {n}회 연속 반복돼 작업을 중단했습니다.", { n: loop.n });
	if (loop?.kind === "errors") return t("같은 도구 오류가 {n}회 연속 발생해 작업을 중단했습니다.", { n: loop.n });
	if (loop?.kind === "cycle") return t("{n}단계의 도구 호출이 3회 연속 반복돼 작업을 중단했습니다.", { n: loop.n });
	const known = RUN_ERROR_MESSAGES[error];
	return known ? t(known) : localizeError(error);
}

function assistantFields(m: AssistantMessage, partial = false) {
	return {
		blocks: blocksOf(m, partial),
		stopReason: m.stopReason,
		error: m.stopReason === "error" || m.stopReason === "aborted" ? m.errorMessage : undefined,
		limit: m.stopReason === "error" ? m.pipayaLimit : undefined,
		provider: m.provider,
		model: m.model,
		thinkingLevel: m.thinkingLevel,
		requestedTier: m.requestedTier,
		servedTier: m.servedTier,
		durationMs: m.durationMs,
		outputMs: m.outputMs,
		visibleMs: m.visibleMs,
		tokens: m.usage?.totalTokens,
		usage: m.usage,
		ts: m.timestamp,
	};
}

const SKILL_HINT = /^<pipaya-hint>The user explicitly invoked the skill "([a-z0-9]+(?:-[a-z0-9]+)*)"/;

function userFields(m: Extract<AgentMessage, { role: "user" }>): { text: string; images: ImageBlock[]; files: FileRef[]; skills?: string[]; note?: MessageNote; scheduled?: true; goal?: true; switched?: UserItem["switched"] } {
	const images = Array.isArray(m.content) ? (m.content.filter((c) => c.type === "image") as ImageBlock[]) : [];
	const files: FileRef[] = [];
	const skills: string[] = [];
	let note: MessageNote | undefined;
	let scheduled = false;
	let goal = false;
	const switched = m.pipayaAccountSwitch;
	// Blocks the server or an extension adds (`<pipaya-…>`: attached files, hints for the model, notes) are not message text.
	const shown = Array.isArray(m.content)
		? m.content.filter((c, index) => {
				if (c?.type !== "text") return true;
				const s = String(c.text ?? "");
				if (s.startsWith("<pipaya-files>")) {
					try {
						const json = s.slice("<pipaya-files>".length, s.indexOf("</pipaya-files>"));
						for (const f of JSON.parse(json) as FileRef[]) if (f && typeof f.path === "string") files.push({ path: f.path, name: String(f.name ?? f.path), size: f.size, mimeType: f.mimeType });
					} catch { /* a note we cannot read is simply not shown */ }
					return false;
				}
				if (s.startsWith("<pipaya-goal>")) {
					goal = true; // a turn the goal started by itself: labelled "목표" on the message
					return false;
				}
				if (s.startsWith("<pipaya-schedule>")) {
					scheduled = true; // sent by a scheduled task: labelled "예약" on the message
					return false;
				}
				if (s.startsWith("<pipaya-note>")) {
					try {
						const j = JSON.parse(s.slice("<pipaya-note>".length, s.indexOf("</pipaya-note>")));
						if (j && typeof j.text === "string") note = { text: j.text.slice(0, 200), call: String(j.call ?? ""), ...(j.collapse === true ? { collapse: true } : {}), ...(j.data !== undefined ? { data: j.data } : {}) };
					} catch { /* an unreadable note is simply not shown */ }
					return false;
				}
				if (s.startsWith("<pipaya-hint>")) {
					const hit = SKILL_HINT.exec(s);
					if (hit && !skills.includes(hit[1]!)) skills.push(hit[1]!);
					return false;
				}
				return index === 0 || !s.startsWith("<pipaya-") || s.startsWith("<pipaya-switch>");
			})
		: m.content;
	return { text: textOf(shown), images, files, ...(skills.length ? { skills } : {}), ...(note ? { note } : {}), ...(scheduled ? { scheduled: true as const } : {}), ...(goal ? { goal: true as const } : {}), ...(switched ? { switched } : {}) };
}

function toolRunFrom(m: Extract<AgentMessage, { role: "toolResult" }>): ToolRun {
	return {
		state: m.isError ? "error" : "done",
		output: textOf(m.content),
		images: imagesOf(m.content),
		details: m.details,
		durationMs: m.durationMs,
		endedAt: m.timestamp,
	};
}

/**
 * Messages fetched when a conversation opens, and per step when scrolling back. The first page is about two screens (a
 * cold open fetches the tail first and completes a split turn in the background): drawing 40 long replies with
 * their code blocks held the main thread for ~450ms on a slow CPU before the first frame. The older page is fetched
 * right after and put in front once the reader nears the top (or at once when the list does not fill the view).
 */
const FIRST_PAGE = 12;
const EARLIER_PAGE = 100;
/** Most messages a refresh asks for at once (the server's `tail` limit). */
const MAX_RELOAD = 5000;
/** How long a fresh read counts as current when the transcript comes on screen (a hover prefetch, then the click). */
const FRESH_MS = 10_000;
/**
 * How long a load may take before it gives up with a retry button. A server that went silent (the tailnet dropped, the
 * phone switched networks) otherwise left the skeleton up until the OS timed the socket out, minutes later.
 */
const LOAD_TIMEOUT_MS = 30_000;

/** ACP adapters may reuse an ID on the next turn. Only the latest occurrence owns the wire ID.
 * Move earlier results with their cards, including across a history page boundary. */
function archiveCall(items: ChatItem[], tools: Record<string, ToolRun>, id: string, before = items.length) {
	const previous = tools[id];
	if (!previous || (previous.state !== "done" && previous.state !== "error" && previous.state !== "skipped")) return;
	for (let i = before - 1; i >= 0; i--) {
		const item = items[i]!;
		if (item.kind !== "assistant" || item.seq === null) continue;
		const block = item.blocks.find(b => b.type === "tool" && b.id === id);
		if (block?.type !== "tool") continue;
		const key = `\0history:${item.seq}:${id}`;
		block.id = key;
		tools[key] = previous;
		previous.originalCallId = id;
		delete tools[id];
		return;
	}
}

function prependTools(earlier: ChatItem[], tools: Record<string, ToolRun>, later: ChatItem[], current: Record<string, ToolRun>) {
	const ids = new Set(Object.keys(tools));
	for (const item of later) {
		if (!ids.size) break;
		if (item.kind !== "assistant") continue;
		for (const block of item.blocks) if (block.type === "tool" && ids.delete(block.id)) archiveCall(earlier, tools, block.id);
	}
	return { ...tools, ...current };
}

/**
 * Transcript + live state for one session. Persisted messages come from REST; SSE events keep it current.
 * Events that arrive while a (re)load is in flight are buffered and replayed afterwards; `seq` de-duplicates.
 */
export class ChatState {
	/** Display-only boundaries; never splice a marker into the streaming message/tool reducer. */
	workdirChanges = $state.raw<readonly WorkdirChange[]>([]);
	settingsChanges = $state.raw<readonly SettingsChange[]>([]);

	items = $state<ChatItem[]>([]);
	// Retain the reactive proxies (not the objects passed to push). A user echo should
	// not have to walk the whole transcript, even when it came from another device.
	private optimistic: UserItem[] = [];
	private readonly optimisticKeys = new WeakMap<UserItem, string>();
	// ACP refines the same finished cards many times. Index positions at message_end and
	// validate them on use: pagination and extension entries can shift the array.
	private readonly toolPositions = new Map<string, { item: number; block: number }>();
	tools = $state<Record<string, ToolRun>>({});
	/** `deferred`: the server holds it until the run ends (a /compact and what was queued behind it), so it outlives run_finished. */
	queued = $state<QueuedItem[]>([]);
	/** Messages sent while a compaction runs: held here and sent as soon as it ends (shown as queued). */
	held = $state<Outgoing[]>([]);
	/**
	 * What this client queued (steer / follow_up) and the server has not delivered yet, with its pictures and files, so a
	 * stop that drops it (`message_dequeued` reason stopped) can hand it back instead of losing it. Matched by request ID, or by mode and text with older servers.
	 */
	mine: Outgoing[] = [];
	/**
	 * The direct user prompt this client just sent to start the active run, kept with its attachments and reply
	 * metadata until `run_finished` so an early user abort (`recalledPrompt`) can hand it back to the composer.
	 */
	activePrompt: Outgoing | null = null;
	/** Set when this client clicked Stop / pressed Esc on the active run; lets a reloaded tab still recover server-recalled text. */
	abortRequested = false;
	/** This client asked to stop the active run and it has not ended yet: the stop button shows it. */
	stopping = $state(false);
	/** Messages that were not sent because their run was stopped: the composer of this session takes them back once. */
	restored = $state<Outgoing[]>([]);
	/** Dropped by a stop while the run still winds down: handed back together when it ends (one notice, written order). */
	private dropped: Outgoing[] = [];
	private giveBack(): void {
		if (!this.dropped.length) return;
		this.restored.push(...this.dropped.splice(0).sort((a, b) => (a.at ?? 0) - (b.at ?? 0)));
	}
	/** Local input that only this transcript owns must outlive the ordinary cache. */
	get hasLocalInput(): boolean {
		return !!(this.held.length || this.restored.length || this.dropped.length);
	}
	/** Hand what waited behind a compaction back to the input: it was stopped, so it must not go out on its own. */
	restoreHeld(): void {
		if (this.held.length) this.restored.push(...this.held.splice(0));
	}
	/** The pictures of a waiting message sent from here (none for one from elsewhere: only its text is known). */
	queuedDraft(item: QueuedItem): Outgoing | undefined {
		if (item.clientRequestId) return this.mine.find(m => m.clientRequestId === item.clientRequestId);
		return this.mine.find(m => m.text === item.text && (!m.mode || m.mode === item.mode));
	}
	ownImages(item: QueuedItem): ImageBlock[] {
		const held = item.mode === "follow_up" && !item.deferred ? this.held.find(m => m.clientRequestId === item.clientRequestId && m.text === item.text) : undefined;
		return (held ?? this.queuedDraft(item))?.images ?? [];
	}
	/** Everything waiting for delivery: held messages first (they go out first), then the server's queue. */
	get waiting(): QueuedItem[] {
		return [...this.held.map((h) => ({ mode: "follow_up" as const, text: h.text, ...(h.clientRequestId ? { clientRequestId: h.clientRequestId } : {}) })), ...this.queued];
	}
	running = $state(false);
	/** True once the server confirmed this session is idle (via load/catchUp snapshot or run_finished), cleared while a run or standalone prompt is starting. */
	settled = $state(false);
	/** The last run was stopped (by anyone): a steer / queue that then finds the session idle must not start a new run. */
	stopped = false;
	/** When the current run started (ms), for the elapsed time in the status line; null while idle. */
	runStartedAt = $state<number | null>(null);
	/** Set while the server waits out a provider hiccup (502 …) before calling the model again; the chat itself stays untouched. */
	retrying = $state<RetryState | null>(null);
	/** Set while the model call waits for a free slot on a connection at its request limit (`maxConcurrent`). */
	waitingSlot = $state<QueuedState | null>(null);
	/** Ephemeral follow-up prompt suggestions generated by the system model for the latest completed reply. */
	suggestions = $state<string[]>([]);
	/** Turn-level workspace file checkpoints keyed by user message `turnSeq`. */
	checkpoints = $state<Record<number, CheckpointTurnSummary>>({});
	private checkpointsToken = 0;
	/** Bumped when the user sends something (prompt / steer / queue): the list jumps to the bottom, even if it was scrolled up. */
	bottomRequest = $state(0);
	/** Consumed once the completed conversation is on screen, including in an already mounted split pane. */
	showLatestPrompt = $state(false);
	requestBottom(): void {
		this.returnToLatest();
		this.showLatestPrompt = false;
		this.bottomRequest++;
	}
	/** The create response already identifies an empty chat, before its first snapshot arrives. */
	awaitingFirstPrompt = $state(false);
	/** True once the first load finished. */
	ready = $state(false);
	/** When the last load finished (ms). */
	private loadedAt = 0;
	/** Read from the server within the last few seconds (a hover prefetch): coming on screen needs no second read. */
	get fresh(): boolean {
		return Date.now() - this.loadedAt < FRESH_MS;
	}
	loadError = $state("");
	/** The session no longer exists on the server. */
	notFound = $state(false);
	usage = $state<Usage | null>(null);
	context = $state<ContextUsage | undefined>(undefined);
	acp = $state.raw<AcpState | undefined>(undefined);
	/** This chat's own model and options as last read, for when the session list does not hold it. */
	selection = $state.raw<Pick<Session, "provider" | "model" | "thinkingLevel" | "serviceTier" | "accountPinned"> | undefined>(undefined);
	// Shared by all ACP status reads and events; a late snapshot cannot undo either.
	private acpRevision = 0;
	compaction = $state<{ supported: boolean; autoEnabled: boolean } | null>(null);
	compactionError = $state("");
	private serverCompacting = $state(false);
	private compactRequest = $state(false);
	private contextRevision = 0;
	private contextRefreshToken = 0;
	// Billing snapshots survive the next run starting, but not a rewind, newer read or completed turn.
	private usageRevision = 0;

	get compacting(): boolean {
		return this.serverCompacting || this.compactRequest;
	}

	/** Key of the "/compact" bubble while a compaction is in progress; the result lands in the transcript under it. */
	compactKey = $state<string | null>(null);

	/** Never send /compact as a user prompt: the server must rebuild and persist model context. */
	async compact(customInstructions?: string): Promise<CompactionResult> {
		if (this.running || this.compacting) throw new LocalizedError(t("진행 중인 작업이 끝난 뒤 압축하세요"));
		const api = this.api;
		this.compactRequest = true;
		this.compactionError = "";
		const revision = ++this.contextRevision;
		try {
			const result = await api.compactSession(this.id, customInstructions);
			if (revision === this.contextRevision) {
				this.contextRevision++;
				this.context = result.context;
			}
			return result;
		} catch (e) {
			if (api !== this.api) throw e; // says nothing about the server this transcript is on now
			this.compactionError = e instanceof ApiError && (e.status === 404 || e.status === 501)
				? t("이 서버 버전은 컨텍스트 압축을 지원하지 않습니다. 서버를 업데이트하세요")
				: errorText(e);
			throw new Error(this.compactionError);
		} finally {
			// A lost HTTP response may still have committed server-side. Reconcile without retrying it.
			if (api === this.api) {
				this.compactRequest = false;
				void this.refreshContext();
			}
		}
	}

	async refreshContext(): Promise<void> {
		const refreshToken = ++this.contextRefreshToken;
		const revision = this.contextRevision;
		const usageRevision = ++this.usageRevision;
		const acpRevision = ++this.acpRevision;
		try {
			const detail = await this.api.getSession(this.id);
			if (refreshToken === this.contextRefreshToken) this.selection = detail;
			if (this.usageRevision === usageRevision && detail.usage) this.usage = detail.usage;
			if (revision !== this.contextRevision || refreshToken !== this.contextRefreshToken) return;
			this.context = detail.context;
			if (this.acpRevision === acpRevision) this.acp = detail.status.acp;
			this.compaction = detail.compaction ?? null;
			this.serverCompacting = detail.status.compacting ?? false;
		} catch {
			/* Reconnect/load will reconcile; never retry a potentially committed compaction. */
		}
	}

	private lastSeq = $state(-1);
	// A CLI can correct the contents of a persisted result without adding a row.
	historyEdits = $state(0);
	/** Persisted tail, including tool results. Loading earlier pages and token deltas never move it. */
	get historyTail(): number {
		return this.lastSeq;
	}
	/** seq of the oldest message loaded; anything below it is still on the server. */
	private firstSeq = $state(0);
	get historyStart(): number { return this.firstSeq; }
	/** Older messages exist on the server than the ones loaded (only the newest page is fetched on open). */
	hasEarlier = $state(false);
	loadingEarlier = $state(false);
	/** The last attempt to fetch the older page failed (offline): the list shows a retry button until one succeeds. */
	earlierFailed = $state(false);
	/** Bumped after older messages were put in front, so the list can keep the reader where they were. */
	earlierRevision = $state(0);

	// A distant hit has its own transcript and tool map. Only the real chat receives SSE,
	// optimistic sends and status updates. The two ranges never masquerade as adjacent.
	private window = $state.raw<ChatState | null>(null);
	private jumpRevision = 0;
	get reading(): ChatState { return this.window ?? this; }
	/** A detached history window stops at its own tail. The live window also shows moves after the last reply. */
	visibleChanges = $derived.by(() => {
		const view = this.reading;
		const markers = this.settingsChanges.length
			? [...this.workdirChanges, ...this.settingsChanges].sort((a, b) => a.seq - b.seq || a.at - b.at)
			: this.workdirChanges;
		return markers.filter(c => c.seq >= view.historyStart && (view === this || c.seq <= view.historyTail));
	});
	get historyBusy(): boolean { return this.syncing; }
	loadingNewer = $state(false);
	newerFailed = $state(false);

	returnToLatest(): void {
		this.jumpRevision++;
		this.window?.dispose();
		this.window = null;
		this.loadingNewer = this.newerFailed = false;
	}

	async readAt(seq: number, alive: () => boolean): Promise<boolean> {
		const revision = ++this.jumpRevision;
		if (!alive() || !Number.isSafeInteger(seq) || seq < 0 || seq > this.lastSeq) return false;
		if (seq >= this.firstSeq) {
			this.returnToLatest();
			return true;
		}
		if (this.window && seq >= this.window.firstSeq && seq <= this.window.lastSeq) return true;
		// before is exclusive. The server extends the head back to its prompt (including
		// the call for a tool result). Leave room on both sides for reading context.
		const before = Math.min(this.firstSeq, Math.max(EARLIER_PAGE, seq + EARLIER_PAGE / 2));
		try {
			const rows = await this.api.tailMessages(this.id, EARLIER_PAGE, before);
			if (revision !== this.jumpRevision || !alive() || !rows.some(row => row.seq === seq)) return false;
			// An older server can ignore before/turn. Only fall back if ordinary paging
			// actually moves the head; never insert a repeated tail or loop on a gap.
			const unaligned = rows.length <= EARLIER_PAGE && rows[0]!.seq > 0 && rows[0]!.message.role !== "user";
			if (rows.at(-1)!.seq >= before || unaligned) {
				while (this.firstSeq > seq) {
					const head = this.firstSeq;
					await this.loadEarlier();
					if (revision !== this.jumpRevision || !alive() || this.firstSeq >= head) return false;
				}
				this.returnToLatest();
				return true;
			}
			if (seq >= this.firstSeq) { this.returnToLatest(); return true; }
			const view = new ChatState(this.id, this.api);
			view.ready = true;
			view.firstSeq = rows[0]!.seq;
			view.hasEarlier = view.firstSeq > 0;
			this.appendWindow(view, rows, seq, before);
			return true;
		} catch { return false; }
	}

	/** Continue from the window's exclusive edge; whole-turn reads can repeat the head. */
	async loadNewer(): Promise<void> {
		const view = this.window;
		if (!view || this.loadingNewer || view.loadingEarlier) return;
		this.loadingNewer = true;
		const revision = this.jumpRevision;
		try {
			// At most one page of sequence numbers lies between the two bounds, so the
			// server cannot truncate the gap even if some seqs were deleted.
			let before = Math.min(this.firstSeq, view.lastSeq + 1 + EARLIER_PAGE);
			let rows = await this.api.tailMessages(this.id, EARLIER_PAGE, before);
			if (this.window !== view || revision !== this.jumpRevision) return;
			if (rows.length && rows.at(-1)!.seq <= view.lastSeq && before < this.firstSeq) {
				// No progress across a sparse range. Seek one row by index, then resume whole-turn paging.
				const [first] = await this.api.messagesAfter(this.id, view.lastSeq, 1, true);
				if (this.window !== view || revision !== this.jumpRevision) return;
				if (!first || first.seq < before || first.seq > this.firstSeq) throw new Error("Invalid history boundary");
				before = Math.min(this.firstSeq, first.seq + EARLIER_PAGE);
				rows = await this.api.tailMessages(this.id, EARLIER_PAGE, before);
				if (this.window !== view || revision !== this.jumpRevision) return;
				if (first.seq < before && !rows.some(row => row.seq === first.seq)) throw new Error("History changed");
			}
			const next = rows.filter(row => row.seq > view.lastSeq);
			if (!rows.length || rows.at(-1)!.seq >= before || (!next.length && before !== this.firstSeq)) {
				this.newerFailed = true;
				return;
			}
			this.newerFailed = false;
			this.appendWindow(view, next, next[0]?.seq ?? before, before);
		} catch {
			if (this.window === view && revision === this.jumpRevision) this.newerFailed = true;
		} finally {
			if (this.window === view) this.loadingNewer = false;
		}
	}

	private appendWindow(view: ChatState, rows: StoredMessage[], target: number, before: number): void {
		// turn=true aligns the left edge only. If possible leave the last, potentially
		// partial turn for the next page instead of drawing an orphaned pending call.
		let end = this.firstSeq;
		if (before < end) {
			for (let i = rows.length - 1; i >= 0 && rows[i]!.seq > target; i--) {
				if (rows[i]!.message.role === "user") { end = rows[i]!.seq; break; }
			}
		}
		for (const row of rows) {
			if (row.seq >= end) break;
			view.ingest(view.items, view.tools, row);
			view.lastSeq = row.seq;
		}
		if (before < this.firstSeq) {
			if (this.window !== view) {
				// A prepend requested by the outgoing list must not move the live boundary into this range.
				if (this.loadingEarlier) {
					this.earlierToken++;
					this.loadingEarlier = false;
					this.clearAhead();
				}
				this.returnToLatest();
				this.window = view;
			}
			return;
		}
		// The ranges meet at a whole-turn boundary. Preserve live object identity and
		// invalidate the previous head's in-flight prepend and prefetch.
		this.earlierToken++;
		this.clearAhead();
		this.loadingEarlier = this.earlierFailed = false;
		this.firstSeq = view.firstSeq;
		this.hasEarlier = view.hasEarlier;
		this.tools = prependTools(view.items, view.tools, this.items, this.tools);
		this.items = [...view.items, ...this.items];
		// Keep ownership of any in-flight deferred reads after the window disappears.
		view.joined = { chat: this, token: this.token };
		this.toolPositions.clear();
		this.returnToLatest();
	}

	/** The page before `firstSeq`, already on its way or arrived, so scrolling back never waits for the network. */
	private ahead: { before: number; token: number; req: Promise<StoredMessage[]>; controller: AbortController } | null = null;

	private clearAhead() {
		this.ahead?.controller.abort();
		this.ahead = null;
	}

	private fetchAhead(): Promise<StoredMessage[]> {
		const before = this.firstSeq, token = this.earlierToken;
		if (this.ahead && this.ahead.before === before && this.ahead.token === token) return this.ahead.req;
		this.clearAhead();
		const controller = new AbortController();
		const api = this.api.scoped?.(controller.signal) ?? this.api;
		const req = api.tailMessages(this.id, EARLIER_PAGE, before);
		const entry = { before, token, req, controller };
		this.ahead = entry;
		req.catch(() => { if (this.ahead === entry) this.ahead = null; }); // a failed prefetch is retried on demand
		return req;
	}

	/**
	 * Its server was set up again with another address or token: later requests go through the new connection, and nothing
	 * of the old one (a read still on its way, the timer behind it) is left running in this transcript.
	 */
	rebind(api: Api): void {
		this.api = api;
		this.dispose();
		// Nor waited for. Whether a compaction asked for over the old connection still runs, the first load tells.
		this.syncing = this.loadingEarlier = this.compactRequest = false;
		this.contextRevision++;
		this.usageRevision++;
	}

	/** Invalidate in-flight reads when a transcript leaves the cache or a preview unmounts. */
	dispose(): void {
		this.returnToLatest();
		this.token++;
		this.acpRevision++;
		this.contextRefreshToken++;
		this.checkpointsToken++;
		this.loading?.abort();
		this.entriesLoad?.abort();
		this.earlierToken++;
		this.clearAhead();
		this.buffer = [];
		this.supersededBuffer = [];
	}

	/** Start fetching the next older page in the background (no-op when there is none or it is already fetched). */
	prefetchEarlier(): void {
		if (this.hasEarlier && !this.syncing && !this.window) void this.fetchAhead().catch(() => {});
	}

	/** Fetch the page before the oldest loaded message and put it in front. */
	completeHead = $state(false);
	private loadingPage?: Promise<void>;
	loadEarlier(beforeInsert?: () => void): Promise<void> {
		if (this.loadingEarlier && this.loadingPage) return this.loadingPage;
		if (!this.hasEarlier || this.syncing) return Promise.resolve();
		this.completeHead = false;
		return this.loadingPage = this.insertEarlier(beforeInsert);
	}
	private async insertEarlier(beforeInsert?: () => void): Promise<void> {
		const earlierToken = this.earlierToken;
		this.loadingEarlier = true;
		try {
			const msgs = await this.fetchAhead();
			if (earlierToken !== this.earlierToken) return;
			// Deleted or rewound messages can leave sparse sequence numbers. Reject overlap, not gaps.
			if (msgs.length && msgs.at(-1)!.seq >= this.firstSeq) {
				this.ahead = null;
				this.earlierFailed = true;
				return;
			}
			const items: ChatItem[] = [];
			const tools: Record<string, ToolRun> = {};
			for (const row of msgs) this.ingest(items, tools, row);
			beforeInsert?.(); // the reader may have moved while the page was on its way: measure now, not when the request left
			this.tools = prependTools(items, tools, this.items, this.tools);
			this.items = [...items, ...this.items];
			this.toolPositions.clear();
			if (msgs.length) this.firstSeq = msgs[0]!.seq;
			this.hasEarlier = msgs.length > 0 && this.firstSeq > 0;
			this.earlierRevision++;
			this.earlierFailed = false;
			this.ahead = null;
		} catch {
			if (earlierToken !== this.earlierToken) return;
			this.earlierFailed = true; // offline: the list offers a retry button
			return;
		} finally {
			if (earlierToken === this.earlierToken) this.loadingEarlier = false;
		}
		this.prefetchEarlier(); // keep one page ahead of the reader
	}
	private syncing = false;
	private buffer: PipayaEvent[] = [];
	private token = 0;
	/** Separate generation counter for earlier-page pagination/prefetch so rollback invalidates pagination without breaking an in-flight `load()`. */
	private earlierToken = 0;
	// A queue swap is not idempotent. A snapshot may include events still buffered here or in transit.
	private queueCursor = 0;
	queueRecovery = $state.raw<SessionDetail["status"]["queueRecovery"]>();
	private queueSnapshot(st: SessionDetail["status"]) {
		this.queueCursor = st.queueCursor ?? 0;
		this.queueRecovery = st.queueRecovery;
		this.queued = (st.queuedMessages ?? []).map(q => ({ ...q }));
	}
	private queueEvent(e: PipayaEvent, type: string = e.type, data = e.data) {
		if (e.id > 0 && e.id <= this.queueCursor) return false;
		if (e.id > 0) this.queueCursor = e.id;
		this.queued = applyQueueEvent(this.queued, type, data);
		return true;
	}
	/** A run can change while disconnected without a visible idle transition. Older servers omit this. */
	runId?: string;
	private pendingLimit?: string;
	private lastCatchUpRevision = 0;
	/** Monotonic counters incremented on live SSE transitions so a slow `catchUp()` never overwrites newer live state. */
	private runRev = 0;
	get runRevision(): number { return this.runRev; }
	private streamRev = 0;
	private delegateRev = 0;
	/** Server timestamp of the current stream, absent for a role-only replay or a late first delta. */
	private streamStartedAt?: number;
	/** Estimated output speed (tokens/s) of the reply being written; null until there is enough of it. */
	liveSpeed = $state<number | null>(null);
	private meter = new SpeedMeter();
	private meterModel: { provider?: string; model?: string } = {};
	private speedAt = 0;
	private suggestionsRev = 0;
	/** Rewind IDs already applied at their true SSE stream barrier (`session_rewound`). */
	private sseAppliedRewindIds = new Set<string>();
	/** Rewind IDs already applied optimistically via HTTP `rollbackToSeq` (still allows the real SSE barrier to trim delayed pre-rewind events). */
	private httpAppliedRewindIds = new Set<string>();
	/** Events buffered during superseded overlapping `load()` attempts: on a newer snapshot install, SSE rewind IDs are promoted and prior events discarded; if the newer load fails, they replay ahead of the current buffer in exact arrival order. */
	private supersededBuffer: PipayaEvent[] = [];
	/** Cancels the requests of the load in progress (a newer load, or its deadline). */
	private loading: AbortController | null = null;
	private entriesLoad: AbortController | null = null;

	constructor(
		readonly id: string,
		private api: Api,
		private onStatus?: (chat: ChatState, kind: "load" | "catchUp") => void,
	) {}

	get streaming(): boolean {
		const last = this.items[this.items.length - 1];
		return !!last && last.kind === "assistant" && last.streaming;
	}

	get awaitingQuestion(): boolean {
		return Object.values(this.tools).some((run) => run.state === "awaiting_input");
	}

	/** MCP bridge questions have a lease-local request id, not the CLI's displayed tool id. */
	get unattachedQuestions() {
		const waiting = Object.entries(this.tools).flatMap(([id, run]) => run.state === "awaiting_input" && run.question ? [{ id, question: run.question }] : []);
		if (!waiting.length) return waiting;
		const displayed = new Set(this.items.flatMap(item => item.kind === "assistant" ? item.blocks.flatMap(b => b.type === "tool" ? [b.id] : []) : []));
		return waiting.filter(q => !displayed.has(q.id));
	}

	clearSuggestions(): void {
		this.suggestionsRev++;
		this.suggestions = [];
	}

	get lastAssistant(): AssistantItem | null {
		for (let i = this.items.length - 1; i >= 0; i--) {
			const it = this.items[i]!;
			if (it.kind === "assistant") return it;
		}
		return null;
	}

	private restoreDelegates(tools: Record<string, ToolRun>, st: SessionDetail["status"]) {
		if (!st.running || !st.pendingDelegates) return;
		for (const [id, choice] of Object.entries(st.pendingDelegates)) {
			const run = tools[id];
			if (run?.state !== "running" && run?.state !== "pending") continue;
			run.details = { ...run.details, ...choice };
		}
	}

	async load(options?: { firstPrompt?: boolean; readingDepth?: number; bootstrap?: SessionDetail }): Promise<void> {
		this.returnToLatest();
		const checkpointRevision = this.checkpointsToken;
		this.awaitingFirstPrompt = !!options?.firstPrompt && !this.ready;
		const token = ++this.token;
		const acpRevision = ++this.acpRevision;
		this.earlierToken++;
		this.clearAhead();
		this.loadingEarlier = false;
		if (this.syncing && this.buffer.length > 0) {
			this.supersededBuffer.push(...this.buffer);
		}
		this.syncing = true;
		this.buffer = [];
		this.loadError = "";
		this.notFound = false;
		let fetched = false;
		// A refresh of a transcript already on screen (coming back to its tab) covers everything the reader had loaded,
		// plus room for what arrived meanwhile. Cutting back to the first page made scrolled-in replies shrink and the
		// view jump on every return, then grow again once the older page came back.
		const loaded = this.ready && this.lastSeq >= 0 ? this.lastSeq - this.firstSeq + 1 : 0;
		const want = Math.min(MAX_RELOAD, Math.max(options?.readingDepth ?? 0, loaded + FIRST_PAGE));
		const tailFirst = !this.ready && !options?.readingDepth && !options?.firstPrompt;
		this.completeHead = false;
		this.loading?.abort();
		this.entriesLoad?.abort();
		const ctl = (this.loading = new AbortController());
		const deadline = setTimeout(() => ctl.abort(), LOAD_TIMEOUT_MS);
		const api = typeof this.api.scoped === "function" ? this.api.scoped(ctl.signal) : this.api; // test doubles have no scope
		try {
			// Consume the server-certified empty view synchronously. All subsequent SSE now
			// reaches this chat; retries, old servers and raced creations take the normal path.
			const seed = options?.firstPrompt && !this.ready ? options.bootstrap : undefined;
			const [msgs, detail]: [StoredMessage[], SessionDetail] = seed?.id === this.id && seed.chat && !seed.closed && !seed.status.running && !seed.status.compacting && !seed.status.queued
				? [[], seed] : await Promise.all([api.tailMessages(this.id, want, undefined, !tailFirst), api.getSession(this.id, "chat")]);
			if (token !== this.token) return;
			// The count and questions share a snapshot. On older servers fetch only if needed;
			// newer live requests and answers are already buffered for replay below.
			const questions = detail.chat?.questions ?? (detail.status.pendingQuestions === 0 ? [] : await api.questions(this.id));
			if (token !== this.token) return;

			const items: ChatItem[] = [];
			const tools: Record<string, ToolRun> = {};
			for (const row of msgs) this.ingest(items, tools, row);

			const st = detail.status;
			// A call still running keeps the output already streamed to this transcript: the server's list does not carry it,
			// and dropping it shrank the live preview to one line until the next update grew it back (a jump on every return).
			for (const id of st.pendingToolCalls) {
				const was = this.tools[id];
				if (tools[id]) continue;
				if (was && (was.state === "running" || was.state === "pending")) {
					// The loaded ACP call may include a refinement missed while offline. Keep its
					// streamed output, but don't shadow the newer block with old name/args overrides.
					tools[id] = detail.runtime === "acp" ? { ...was, args: undefined, toolName: undefined } : was;
				} else tools[id] = { state: "running", output: "" };
			}
			this.restoreDelegates(tools, st);
			for (const q of questions) {
				if (q.sessionId === this.id) tools[q.toolCallId] = { state: "awaiting_input", output: "", question: q };
			}
			const partial = st.streamingMessage as AssistantMessage | null;
			if (st.running && partial && partial.role === "assistant") {
				this.streamStartedAt = partial.timestamp;
				this.startMeter(partial);
				items.push({ kind: "assistant", key: `s${uid()}`, seq: null, streaming: true, ...assistantFields(partial, true) });
			}

			this.workdirChanges = detail.workdirChanges ?? [];
			this.settingsChanges = detail.settingsChanges ?? [];
			// These records are append-only. Keep visible ones in place while a reload fetches
			// additions, unless the server explicitly reports that the list is now empty.
			this.items = this.ready && detail.chat?.hasEntries !== false
				? mergeEntries(items, this.items.filter(item => item.kind === "entry"))
				: items;
			this.optimistic = [];
			this.toolPositions.clear();
			this.tools = tools;
			if (this.supersededBuffer.length > 0) {
				for (const ev of this.supersededBuffer.splice(0)) {
					if (ev.type === "session_rewound") {
						const d = ev.data as { rewindId?: unknown; __fromHttp?: unknown };
						if (!d.__fromHttp && typeof d.rewindId === "string" && d.rewindId.length > 0) {
							this.recordRewindId(this.sseAppliedRewindIds, d.rewindId);
						}
					}
				}
			}
			// Calibrate the live speed with what this model wrote before.
			for (const { message } of msgs.slice(-40)) if (message.role === "assistant") learnTokens(assistantFields(message));
			this.lastSeq = msgs.length ? msgs[msgs.length - 1]!.seq : -1;
			this.firstSeq = msgs.length ? msgs[0]!.seq : 0;
			// A page can be longer than asked: it reaches back to the prompt of the reply it starts in. A server from before
			// `tail` ignores it and sends everything from seq 0, so there is nothing earlier either way.
			this.hasEarlier = msgs.length > 0 && this.firstSeq > 0;
			this.earlierFailed = false;
			this.running = st.running;
			this.runId = st.running ? st.runId : undefined;
			if (st.running) this.stopped = false;
			else this.stopping = false;
			this.settled = !st.running;
			// Whatever ended these while the stream was down is not replayed after a full read.
			this.retrying = null;
			this.waitingSlot = null;
			// Joined mid-run: the best guess for its start is the last prompt.
			this.runStartedAt = st.running ? (this.runStartedAt ?? [...items].reverse().find((i) => i.kind === "user")?.ts ?? Date.now()) : null;
			this.selection = detail;
			this.usage = detail.usage;
			this.usageRevision++;
			this.context = detail.context;
			this.compaction = detail.compaction ?? null;
			this.serverCompacting = st.compacting ?? false;
			this.contextRevision++;
			if (this.acpRevision === acpRevision) this.acp = st.acp;
			this.queueSnapshot(st);
			this.suggestions =
				!st.running && !st.compacting && st.pendingQuestions === 0 && Array.isArray(st.followUpSuggestions)
					? st.followUpSuggestions.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
					: [];
			// Set before ready, including for a hover prefetch. A completed unread
			// conversation must wait for its question before restoring its position.
			this.completeHead = tailFirst && msgs.length === want && this.hasEarlier && msgs[0]?.message.role !== "user";
			this.ready = true;
			this.loadedAt = Date.now();
			this.clearAhead();
			fetched = true;
			// A long tool loop can extend a 12-row request by another 1,000 rows.
			// Paint the latest response first, then join the missing prompt through the
			// normal earlier-page path, with its rewind, reconnect and overlap guards.
			const start = this.firstSeq, pageToken = this.earlierToken;
			setTimeout(() => {
				if (token !== this.token || pageToken !== this.earlierToken || this.firstSeq !== start || this.window || this.earlierFailed) return;
				this.prefetchEarlier();
			}, 0);
			// A run ending during this load already started a newer checkpoint read.
			if (checkpointRevision === this.checkpointsToken) {
				if (detail.chat?.hasCheckpoints !== false) void this.loadCheckpoints();
				else {
					this.checkpointsToken++;
					this.checkpoints = {};
				}
			}
			if (detail.chat?.hasEntries !== false) void this.loadEntries(token);
		} catch (e) {
			if (token !== this.token) return;
			this.notFound = e instanceof ApiError && e.status === 404;
			// Past the deadline: the server did not answer, which is what the reader needs to hear (not "aborted").
			const why = ctl.signal.aborted ? t("서버에 연결할 수 없습니다") : errorText(e) || t("불러오지 못했습니다");
			// Already showing a transcript (a background refresh failed): keep it instead of replacing it with an error.
			if (!this.ready || this.notFound) this.loadError = why;
		} finally {
			clearTimeout(deadline);
			if (this.loading === ctl) this.loading = null;
			if (token === this.token) {
				this.awaitingFirstPrompt = false;
				this.syncing = false;
				if (!fetched && this.supersededBuffer.length > 0) {
					for (const e of this.supersededBuffer.splice(0)) this.reduce(e);
				}
				for (const e of this.buffer.splice(0)) this.reduce(e);
				if (fetched) this.onStatus?.(this, "load");
			}
		}
	}

	apply(e: PipayaEvent): void {
		if (e.type === "acp_state") this.reduce(e); // ephemeral state must survive a superseded transcript load
		else if (this.syncing) this.buffer.push(e);
		else this.reduce(e);
	}

	/**
	 * A wake reconciles two things without rebuilding the transcript:
	 *
	 *  - a run that started or finished while we were away (replay can be late or expired), which
	 *    would otherwise leave the typing indicator, the running outline and the stop button on a run that is over;
	 *  - a reply that streamed while we were away: `message_update` is live-only, so the bubble would sit at the text it
	 *    had when the window went to the background. The server keeps the partial message, so it is taken from there.
	 *
	 * Everything else (messages that ended, tool results, questions) is persisted and arrives in the replay.
	 */
	async catchUp(): Promise<void> {
		if (!this.ready || this.syncing) return;
		const token = this.token;
		const startQueue = this.queued;
		const startRunRev = this.runRev;
		const startDelegateRev = this.delegateRev;
		const startStreamRev = this.streamRev;
		const startSuggestionsRev = this.suggestionsRev;
		const changes = this.workdirChanges;
		const settings = this.settingsChanges;
		const usageRevision = ++this.usageRevision;
		const acpRevision = ++this.acpRevision;
		const api = typeof this.api.scoped === "function" ? this.api.scoped(AbortSignal.timeout(10_000)) : this.api;
		let detail: Awaited<ReturnType<Api["getSession"]>>;
		try {
			detail = await api.getSession(this.id);
		} catch {
			return; // offline again: the next wake tries
		}
		// Overlapping wakes can finish out of order. Only a successful newer read supersedes this one.
		if (token !== this.token || !this.ready || usageRevision < this.lastCatchUpRevision) return;
		this.lastCatchUpRevision = usageRevision;
		if (this.settingsChanges === settings) this.settingsChanges = detail.settingsChanges ?? [];
		if (this.workdirChanges === changes) this.workdirChanges = detail.workdirChanges ?? [];
		const st = detail.status;
		this.selection = detail;
		if (this.acpRevision === acpRevision) this.acp = st.acp;
		const wasRunning = this.running;
		// If a live run_started/run_finished arrived while getSession() was in flight, trust the newer live stream.
		if (this.runRev === startRunRev) {
			if (this.delegateRev === startDelegateRev) this.restoreDelegates(this.tools, st);
			this.runId = st.running ? st.runId : undefined;
			this.settled = !st.running;
			if (st.running !== this.running) {
				this.running = st.running;
				if (st.running) {
					this.stopped = false;
					this.runStartedAt = this.runStartedAt ?? Date.now();
				} else {
					this.stopping = false;
					this.runStartedAt = null;
					const s = this.streamItem();
					if (s) s.streaming = false;
					for (const run of Object.values(this.tools)) {
						if (run.state === "running" || run.state === "awaiting_input" || run.state === "pending") run.state = "skipped";
					}
				}
			}
		}
		this.serverCompacting = st.compacting ?? false;
		if (this.usageRevision === usageRevision && detail.usage) this.usage = detail.usage;
		this.context = detail.context;
		this.compaction = detail.compaction ?? null;
		this.loadedAt = Date.now();
		if (st.queueCursor !== undefined ? st.queueCursor >= this.queueCursor : this.queued === startQueue) this.queueSnapshot(st);
		if (this.runRev === startRunRev && this.streamRev === startStreamRev && this.suggestionsRev === startSuggestionsRev) {
			this.suggestions =
				!st.running && !st.compacting && st.pendingQuestions === 0 && Array.isArray(st.followUpSuggestions)
					? st.followUpSuggestions.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
					: [];
		}
		const partial = st.streamingMessage as AssistantMessage | null;
		// Only overwrite the streaming bubble if no live message_start/message_update/message_end arrived during getSession().
		if (this.runRev === startRunRev && this.streamRev === startStreamRev && st.running && partial && partial.role === "assistant") {
			this.catchUpStream(partial);
		}
		if (this.runRev === startRunRev && wasRunning && !st.running && typeof api.messagesAfter === "function") {
			try {
				const missed = await api.messagesAfter(this.id, this.lastSeq, 100);
				// A later idle wake has no running → idle transition, so it won't re-read these rows.
				if (token !== this.token || !this.ready) return;
				for (const row of missed) {
					this.reduce({ id: 0, sessionId: this.id, type: "message_end", ts: row.createdAt, data: { seq: row.seq, message: row.message } });
				}
			} catch { /* SSE replay or the next catchUp will fill it */ }
		}
		if (token === this.token && this.ready) this.onStatus?.(this, "catchUp");
	}

	/** Put the server's partial reply in place of the one on screen, keeping the item (and its place) when there is one. */
	private catchUpStream(partial: AssistantMessage): void {
		this.startMeter(partial);
		this.streamStartedAt = partial.timestamp;
		const blocks = blocksOf(partial, true);
		const item = this.streamItem();
		if (!item) {
			// The run began while we were away: the bubble it was writing never arrived (its `message_start` is persisted,
			// but the deltas that follow it are not), so start one where it belongs.
			this.items.push({ kind: "assistant", key: `s${uid()}`, seq: null, streaming: true, ...assistantFields(partial, true) });
			return;
		}
		// Same text already: nothing to do (the replay's own message_end may have settled it a moment ago).
		const same = blocks.length === item.blocks.length && blocks.every((b, i) => JSON.stringify(b) === JSON.stringify(item.blocks[i]));
		if (!same) item.blocks = blocks;
		item.streaming = true;
		if (partial.stopReason) item.stopReason = partial.stopReason;
	}

	addOptimisticUser(text: string, images: ImageBlock[], files: FileRef[] = [], requestId?: string): void {
		this.clearSuggestions();
		this.items.push({ kind: "user", key: `u${uid()}`, seq: null, text, images, files, ts: Date.now(), fresh: true });
		const item = this.items.at(-1) as UserItem;
		if (requestId) this.optimisticKeys.set(item, requestId);
		this.optimistic.push(item);
	}

	private takeOptimistic(requestId?: string | null) {
		// Older servers and snapshot catch-up lack this field. `null` is explicitly unkeyed.
		if (requestId === undefined) return this.optimistic.shift();
		const at = this.optimistic.findIndex(item => (this.optimisticKeys.get(item) ?? null) === requestId);
		return at >= 0 ? this.optimistic.splice(at, 1)[0] : undefined;
	}

	dropOptimisticUser(requestId?: string): void {
		const item = this.takeOptimistic(requestId);
		if (!item) return;
		const i = this.items.lastIndexOf(item);
		if (i >= 0) this.items.splice(i, 1);
	}

	private ingest(items: ChatItem[], tools: Record<string, ToolRun>, { seq, message: m, createdAt: ts, deferredTextBytes }: StoredMessage) {
		if (m.role === "user") {
			items.push({ kind: "user", key: `m${seq}`, seq, ts: m.timestamp ?? ts, ...userFields(m) });
		} else if (m.role === "assistant") {
			const fields = assistantFields(m);
			for (const block of fields.blocks) if (block.type === "tool") archiveCall(items, tools, block.id);
			items.push({ kind: "assistant", key: `m${seq}`, seq, streaming: false, ...fields });
		} else if (m.role === "toolResult") {
			const run = toolRunFrom(m);
			if (deferredTextBytes) {
				run.resultSeq = seq;
				run.toolName = m.toolName;
				run.deferredText = { bytes: deferredTextBytes, status: "idle" };
			}
			tools[m.toolCallId] = run;
		}
	}

	private joined?: { chat: ChatState; token: number };

	/** Fetch the persisted result, not the current workspace file. A missing/reused seq is not this call. */
	async loadToolText(id: string): Promise<void> {
		const run = this.tools[id], body = run?.deferredText, seq = run?.resultSeq;
		if (!run || !body || seq === undefined || body.status === "loading") return;
		body.status = "loading";
		const token = this.token;
		try {
			const [row] = await this.api.messagesAfter(this.id, seq - 1, 1);
			const owner = this.joined?.chat ?? this;
			if ((owner.tools[id] !== run && !Object.values(owner.tools).includes(run)) || (this.joined?.token ?? token) !== owner.token) return;
			const m = row?.message;
			if (row?.seq !== seq || m?.role !== "toolResult" || m.toolCallId !== (run.originalCallId ?? id) || m.toolName !== run.toolName
				|| m.timestamp !== run.endedAt || m.content.length !== 1 || m.content[0]?.type !== "text") {
				throw new Error("tool result changed");
			}
			run.output = m.content[0].text;
			delete run.deferredText;
		} finally {
			// Includes failed and superseded requests. Do not leave a surviving card stuck on loading.
			if (run.deferredText === body) body.status = "error";
		}
	}

	/** Display-only records never block the transcript or sending. Live entries win by id. */
	private async loadEntries(token: number): Promise<void> {
		const ctl = (this.entriesLoad = new AbortController());
		try {
			const api = typeof this.api.scoped === "function" ? this.api.scoped(ctl.signal) : this.api;
			const entries = await api.serverExtensionEntries(this.id);
			if (token !== this.token || !entries.length) return;
			const seen = new Set<number>();
			for (const item of this.items) if (item.kind === "entry") seen.add(item.id);
			const fresh: EntryItem[] = [];
			for (const en of entries) {
				if (seen.has(en.id)) continue;
				seen.add(en.id);
				fresh.push(entryItem(en));
			}
			if (!fresh.length) return;
			this.items = mergeEntries(this.items, fresh);
			this.toolPositions.clear();
		} catch { /* optional on older servers */ }
		finally { if (this.entriesLoad === ctl) this.entriesLoad = null; }
	}

	/** A record a server extension just stored on this conversation. */
	addEntry(data: Omit<StoredEntry, "createdAt"> & { createdAt?: number }): void {
		const items = this.items;
		const en = entryItem({ ...data, createdAt: data.createdAt ?? Date.now() });
		if (items.some((x) => x.kind === "entry" && x.id === en.id)) return;
		// The stream reducer updates the trailing assistant in place, even across a late or clock-skewed entry.
		const tail = items.at(-1);
		let at = tail?.kind === "assistant" && tail.streaming ? items.length - 1 : items.length;
		while (at && !beforeEntry(items[at - 1]!, en)) at--;
		items.splice(at, 0, en);
		this.toolPositions.clear();
	}

	private toolBlock(id: string) {
		const pending = this.streamItem()?.blocks.find(b => b.type === "tool" && b.id === id);
		if (pending?.type === "tool") return pending;
		const saved = this.toolPositions.get(id);
		if (saved) {
			const item = this.items[saved.item];
			const block = item?.kind === "assistant" ? item.blocks[saved.block] : undefined;
			if (block?.type === "tool" && block.id === id) return block;
		}
		for (let i = this.items.length - 1; i >= 0; i--) {
			const item = this.items[i]!;
			if (item.kind !== "assistant") continue;
			const j = item.blocks.findIndex(b => b.type === "tool" && b.id === id);
			const block = item.blocks[j];
			if (block?.type !== "tool") continue;
			this.toolPositions.set(id, { item: i, block: j });
			return block;
		}
	}

	private streamItem(): AssistantItem | null {
		const last = this.items[this.items.length - 1];
		return last && last.kind === "assistant" && last.streaming ? last : null;
	}

	/** Extension entries are display records, not turns or run notices. They never block tail cleanup. */
	private runTailIndex(before = this.items.length): number {
		let i = before - 1;
		while (i >= 0 && this.items[i]!.kind === "entry") i--;
		return i;
	}

	/**
	 * The server dropped a reply that was cut off mid-stream and asks the model again: forget what the failed attempt
	 * had shown, so the retried answer replaces it instead of being appended to a half-written message. Also rolls
	 * `lastSeq` back when that reply had already been persisted, because the server reuses its seq for the replacement.
	 */
	private dropPartialReply(): void {
		const i = this.runTailIndex();
		const last = this.items[i];
		if (last?.kind === "assistant") {
			this.items.splice(i, 1);
			if (last.seq !== null && last.seq === this.lastSeq) this.lastSeq = last.seq - 1;
		}
	}

	/**
	 * A manual retry (`POST /retry`) started: clear trailing ephemeral failure notices, and if the server dropped the
	 * trailing error/aborted assistant reply (`droppedSeq` present), remove it here and roll `lastSeq` back so the
	 * replacement `message_end` (reusing that seq) is not ignored as a duplicate. Guarded by exact `droppedSeq` + failed
	 * `stopReason` so a replayed `run_started` can never drop a newer finished reply or an unrelated failed reply.
	 */
	private prepareRetry(droppedSeq?: number, clearNotices = true): void {
		let i = this.runTailIndex();
		while (clearNotices && this.items[i]?.kind === "notice") {
			this.items.splice(i, 1);
			i = this.runTailIndex(i);
		}
		if (droppedSeq === undefined) return;
		const last = this.items[i];
		if (
			last?.kind === "assistant" &&
			(last.stopReason === "error" || last.stopReason === "aborted") &&
			last.seq === droppedSeq
		) {
			this.reanchorChanges(droppedSeq);
			this.items.splice(i, 1);
			if (last.seq !== null && last.seq === this.lastSeq) this.lastSeq = last.seq - 1;
		}
	}

	/** A retry replaces the tail; a change made before retry belongs before its new answer. */
	private reanchorChanges(seq: number): void {
		if ((this.settingsChanges.at(-1)?.seq ?? -1) > seq) {
			this.settingsChanges = this.settingsChanges.map(c => c.seq > seq ? { ...c, seq } : c);
		}
		if ((this.workdirChanges.at(-1)?.seq ?? -1) > seq) {
			this.workdirChanges = this.workdirChanges.map(c => c.seq > seq ? { ...c, seq } : c);
		}
	}

	/**
	 * The server rolled back the prompt that started this run because the user aborted before any assistant text
	 * or tool call. Remove the rolled-back user message (and any empty/thinking-only assistant reply or optimistic
	 * bubble) from the tail and roll `lastSeq` back so the next prompt can reuse that seq cleanly.
	 */
	private rollbackRecalledPrompt(fromSeq: number | null): void {
		if (fromSeq === null) {
			let droppedUser = false;
			for (let i = this.items.length - 1; i >= 0; i--) {
				const item = this.items[i]!;
				if (item.kind === "assistant" && item.seq === null) {
					this.items.splice(i, 1);
					continue;
				}
				if (!droppedUser && item.kind === "user" && item.seq === null) {
					this.items.splice(i, 1);
					this.optimistic = this.optimistic.filter(user => user !== item);
					droppedUser = true;
					break;
				}
				if ((item.kind === "user" || item.kind === "assistant") && item.seq !== null) break;
			}
			return;
		}
		this.reanchorChanges(fromSeq);
		for (let i = this.items.length - 1; i >= 0; i--) {
			const item = this.items[i]!;
			if (item.kind === "assistant" && (item.seq === null || item.seq >= fromSeq)) {
				this.items.splice(i, 1);
				continue;
			}
			if (item.kind === "user" && (item.seq === null || item.seq >= fromSeq)) {
				if (item.seq === null) this.optimistic = this.optimistic.filter(user => user !== item);
				this.items.splice(i, 1);
				continue;
			}
			if ((item.kind === "user" || item.kind === "assistant") && item.seq !== null && item.seq < fromSeq) break;
		}
		if (this.lastSeq >= fromSeq) this.lastSeq = fromSeq - 1;
	}

	/** Fetch the list of turns with workspace file checkpoints for this session. */
	async loadCheckpoints(): Promise<void> {
		const tok = ++this.checkpointsToken;
		try {
			const res = await this.api.sessionCheckpoints(this.id);
			if (tok !== this.checkpointsToken) return;
			const next: Record<number, CheckpointTurnSummary> = {};
			for (const turn of res.turns) next[turn.turnSeq] = turn;
			this.checkpoints = next;
		} catch {
			// Best-effort refresh; keep existing checkpoints until next successful fetch.
		}
	}

	private recordRewindId(set: Set<string>, rewindId: string): void {
		set.add(rewindId);
		if (set.size > 32) {
			const oldest = set.values().next().value;
			if (oldest !== undefined) set.delete(oldest);
		}
	}

	private applyTruncate(fromSeq: number): void {
		this.historyEdits++;
		this.settingsChanges = this.settingsChanges.filter(change => change.seq <= fromSeq);
		this.workdirChanges = this.workdirChanges.filter(change => change.seq <= fromSeq);
		this.returnToLatest();
		this.optimistic = [];
		this.toolPositions.clear();
		this.usageRevision++;
		for (const [id, run] of Object.entries(this.tools)) {
			if (run.resultSeq !== undefined && run.resultSeq >= fromSeq) delete this.tools[id];
		}
		for (let i = this.items.length - 1; i >= 0; i--) {
			const item = this.items[i]!;
			if ((item.kind === "user" || item.kind === "assistant") && (item.seq === null || item.seq >= fromSeq)) {
				this.items.splice(i, 1);
				continue;
			}
			if ((item.kind === "user" || item.kind === "assistant") && item.seq !== null && item.seq < fromSeq) break;
		}
		if (this.lastSeq >= fromSeq) this.lastSeq = fromSeq - 1;
		// Invalidate earlier-page prefetch cache & in-flight pagination generation without invalidating `load()`'s token.
		this.earlierToken++;
		this.clearAhead();
		this.loadingEarlier = this.completeHead = false;
		this.earlierFailed = false;
		let minSeq: number | null = null;
		for (const item of this.items) {
			if ((item.kind === "user" || item.kind === "assistant") && item.seq !== null) {
				minSeq = item.seq;
				break;
			}
		}
		if (minSeq !== null) {
			this.firstSeq = minSeq;
			this.hasEarlier = minSeq > 0;
		} else {
			this.firstSeq = Math.max(0, fromSeq);
			this.hasEarlier = fromSeq > 0;
		}
		this.earlierRevision++;
		this.clearSuggestions();
	}

	/**
	 * Trim transcript items from `fromSeq` onwards after a `files_and_chat` rewind (HTTP response path).
	 * Returns `false` if this `rewindId` was already applied at the SSE stream barrier or via an earlier HTTP call.
	 * Unlike the SSE barrier, an optimistic HTTP rollback does NOT suppress the subsequent SSE `session_rewound`
	 * event, so any delayed pre-rewind SSE events arriving between HTTP and SSE are still cleanly trimmed.
	 * Also invalidates any prefetched/in-flight earlier-page load so stale pages cannot resurrect truncated turns.
	 */
	rollbackToSeq(fromSeq: number, rewindId?: string | null): boolean {
		if (rewindId && (this.sseAppliedRewindIds.has(rewindId) || this.httpAppliedRewindIds.has(rewindId))) return false;
		if (this.syncing) {
			// Enqueue HTTP-triggered rollback onto the same ordered buffer as SSE events so it
			// runs strictly after `load()` installs its snapshot and deduplicates cleanly with
			// any buffered `session_rewound` SSE event via `sseAppliedRewindIds`.
			this.buffer.push({
				id: 0,
				sessionId: this.id,
				type: "session_rewound",
				ts: Date.now(),
				data: { truncatedFromSeq: fromSeq, rewindId: rewindId ?? null, __fromHttp: true },
			});
			return true;
		}
		if (rewindId) this.recordRewindId(this.httpAppliedRewindIds, rewindId);
		this.applyTruncate(fromSeq);
		return true;
	}

	private startMeter(m?: { provider?: string; model?: string }): void {
		this.meter.reset();
		this.liveSpeed = null;
		this.speedAt = 0;
		if (m?.model) this.meterModel = { provider: m.provider, model: m.model };
	}

	private measure(ts: number, ev: StreamDelta): void {
		if (!ev.delta || !ts || (ev.type !== "text_delta" && ev.type !== "thinking_delta" && ev.type !== "toolcall_delta")) return;
		this.meter.add(ts, ev.type === "thinking_delta" ? "thinking" : "visible", ev.delta);
		// Four times a second: quick enough to follow, slow enough to read.
		if (ts - this.speedAt < 250) return;
		this.speedAt = ts;
		this.liveSpeed = this.meter.rate(this.meterModel);
	}

	private ensureStream(startedAt?: number): AssistantItem {
		let item = this.streamItem();
		if (!item) {
			this.streamStartedAt = startedAt;
			this.items.push({
				kind: "assistant",
				key: `s${uid()}`,
				seq: null,
				blocks: [],
				streaming: true,
				stopReason: "pending",
				ts: Date.now(),
				fresh: true,
			});
			item = this.streamItem()!;
		}
		return item;
	}

	private applyDelta(item: AssistantItem, ev: StreamDelta) {
		const i = ev.contentIndex ?? item.blocks.length;
		// Joined after earlier blocks began: a hole in the list would throw wherever the blocks are walked.
		while (item.blocks.length < i) item.blocks.push({ type: "text", text: "" });
		const cur = item.blocks[i];
		// An in-flight batch may already be in the partial snapshot installed by load or
		// catchUp. Never dedupe by string matching: repeated words can be intentional.
		let delta = ev.delta ?? "";
		if (ev.offset !== undefined && (cur?.type === "text" || cur?.type === "thinking") && cur.text.length > ev.offset) {
			delta = delta.slice(cur.text.length - ev.offset);
		}
		switch (ev.type) {
			case "text_start":
				if (cur?.type !== "text") item.blocks[i] = { type: "text", text: "" };
				break;
			case "text_delta":
				if (cur?.type === "text") cur.text += delta;
				else item.blocks[i] = { type: "text", text: delta };
				break;
			case "text_end":
				if (cur?.type === "text") cur.text = ev.content ?? cur.text;
				break;
			case "thinking_start":
				if (cur?.type !== "thinking") item.blocks[i] = { type: "thinking", text: "", done: false };
				break;
			case "thinking_delta":
				if (cur?.type === "thinking") cur.text += delta;
				else item.blocks[i] = { type: "thinking", text: delta, done: false };
				break;
			case "thinking_end":
				if (cur?.type === "thinking") {
					cur.text = ev.content ?? cur.text;
					cur.done = true;
				}
				break;
			case "toolcall_start":
				item.blocks[i] = { type: "tool", id: "", name: "", args: {} };
				break;
			case "toolcall_end":
				if (ev.toolCall) {
					item.blocks[i] = { type: "tool", id: ev.toolCall.id, name: ev.toolCall.name, args: toolArgs(ev.toolCall.arguments) };
				}
				break;
		}
	}

	private reduce(e: PipayaEvent): void {
		const d = e.data;
		switch (e.type) {
			case "app_settings_changed":
				if (d.id > (this.settingsChanges.at(-1)?.id ?? 0)) this.settingsChanges = [...this.settingsChanges, d];
				break;

			case "workdir_changed":
				// A snapshot can include moves whose SSE frames are still buffered.
				if (d.id > (this.workdirChanges.at(-1)?.id ?? 0)) this.workdirChanges = [...this.workdirChanges, d];
				break;

			case "extension_entry":
				this.addEntry(d);
				break;

			case "acp_state":
				this.acpRevision++;
				this.acp = d.acp;
				break;

			case "context_updated":
				this.contextRevision++;
				this.context = d.context;
				break;

			case "compaction_started":
				this.contextRevision++;
				this.serverCompacting = true;
				this.compactionError = "";
				this.clearSuggestions();
				break;

			case "compaction_finished":
				this.contextRevision++;
				this.serverCompacting = false;
				this.compactionError = "";
				this.context = d.context;
				this.usageRevision++;
				if (d.usage) this.usage = d.usage;
				break;

			case "compaction_failed":
				this.contextRevision++;
				this.serverCompacting = false;
				this.compactionError = d.aborted ? t("컨텍스트 압축을 취소했습니다") : (localizeError(d.errorMessage ?? "") || t("컨텍스트 압축에 실패했습니다"));
				// Stopped, not failed: what waited for it is the user's to send again, not something to send by itself.
				if (d.aborted) this.restoreHeld();
				break;

			case "run_queued":
				this.waitingSlot = parseQueued(d);
				break;

			case "reply_dropped":
				if (d.seq === this.lastSeq) this.prepareRetry(d.seq, false);
				break;

			case "run_model_switched":
				this.retrying = null;
				break;

			case "run_retrying":
				this.retrying = parseRetrying(d, Date.now());
				if (d.restart && !d.pendingDrop) this.dropPartialReply(); // legacy server without reply_dropped
				break;

			case "run_started":
				this.pendingLimit = undefined;
				this.runId = d.runId;
				this.runRev++;
				this.retrying = null;
				this.waitingSlot = null;
				this.contextRevision++;
				this.running = true;
				this.settled = false;
				this.stopped = false;
				this.stopping = false;
				this.abortRequested = false;
				this.runStartedAt = Date.now();
				this.clearSuggestions();
				if (d.mode === "retry") this.prepareRetry(typeof d.droppedSeq === "number" ? d.droppedSeq : undefined);
				break;

			case "session_budget":
				if (d.paused) this.items.push({
					kind: "notice", key: `n${uid()}`, ts: e.ts, tone: "warn",
					text: t("토큰 예산({used} / {budget})에 도달해 일시정지했습니다. /budget으로 예산을 늘리거나 /budget off로 해제한 뒤 메시지를 보내 이어 가세요.", { used: d.used, budget: d.budget }),
				});
				break;

			case "run_limit":
				// Wait for the final status: a loop failure also has a persisted error reply.
				if (typeof d.reason === "string") this.pendingLimit = d.reason;
				break;

			case "run_finished": {
				this.runId = undefined;
				this.contextRevision++;
				this.usageRevision++;
				if (d.usage) this.usage = d.usage;
				this.runRev++;
				this.streamRev++;
				this.retrying = null;
				this.waitingSlot = null;
				this.running = false;
				this.settled = true;
				this.stopped = d.status === "aborted" || d.status === "error";
				this.stopping = false;
				this.runStartedAt = null;
				this.startMeter();
				const s = this.streamItem();
				if (s) s.streaming = false;
				for (const run of Object.values(this.tools)) {
					if (run.state === "running" || run.state === "awaiting_input" || run.state === "pending") run.state = "skipped";
				}
				this.queueEvent(e);
				const recalled = d.recalledPrompt as { text?: string; fromSeq?: number | null } | undefined;
				const ownPrompt = this.activePrompt;
				const requestedAbort = this.abortRequested;
				this.activePrompt = null;
				this.abortRequested = false;
				if (recalled && typeof recalled.text === "string") {
					this.rollbackRecalledPrompt(typeof recalled.fromSeq === "number" ? recalled.fromSeq : null);
					if (ownPrompt && ownPrompt.text === recalled.text) {
						if (ownPrompt.pending) ownPrompt.returned = true;
						else this.dropped.push(ownPrompt);
					} else {
						const mi = this.mine.findIndex((m) => m.text === recalled.text);
						if (mi >= 0) {
							const [m] = this.mine.splice(mi, 1);
							if (m!.pending) m!.returned = true;
							else this.dropped.push(m!);
						} else if (requestedAbort) {
							this.dropped.push({ text: recalled.text, images: [], files: [], at: 0 });
						}
					}
				}
				this.giveBack();
				// Only what the server still holds for after the run can be delivered later.
				this.mine = this.mine.filter((m) => m.pending || this.queued.some(q => q.clientRequestId ? q.clientRequestId === m.clientRequestId : q.text === m.text));
				const limit = this.pendingLimit;
				this.pendingLimit = undefined;
				// Legacy limit aborts discarded the provider stub. Keep a new server's retryable error instead.
				if (d.cause === "limit" && d.status === "aborted") {
					const i = this.runTailIndex();
					const tail = this.items[i];
					if (tail?.kind === "assistant" && (tail.stopReason === "error" || tail.stopReason === "aborted") && tail.blocks.length === 0) {
						this.items.splice(i, 1);
						if (tail.seq !== null && tail.seq === this.lastSeq) this.lastSeq = tail.seq - 1;
					}
				}
				if (limit && d.status === "aborted") {
					this.items.push({ kind: "notice", key: `n${uid()}`, text: formatRunError(limit), ts: e.ts, tone: loopError(limit) ? "error" : "warn", resumable: true });
				}
				if (d.status === "error" && d.error) {
					const last = this.items[this.runTailIndex()];
					// A partial CLI reply can have been upgraded in storage after its message_end.
					if (d.cause === "limit" && last?.kind === "assistant" && last.stopReason === "aborted") {
						last.stopReason = "error";
						last.error = String(d.error);
					}
					if (last?.kind !== "notice" && (last?.kind !== "assistant" || last.stopReason !== "error")) {
						const resumable =
							last?.kind === "user" ||
							(last?.kind === "assistant" && (last.stopReason === "aborted" || last.stopReason === "toolUse"));
						this.items.push({ kind: "notice", key: `n${uid()}`, text: formatRunError(String(d.error)), ts: e.ts, tone: "error", resumable });
					}
				}
				break;
			}

			case "message_start":
				this.streamRev++;
				this.retrying = null;
				this.waitingSlot = null;
				if (d.message?.role === "assistant") {
					this.startMeter(d.message);
					this.ensureStream(d.message.timestamp);
				}
				break;

			case "message_update":
				this.streamRev++;
				this.applyDelta(this.ensureStream(), d.event as StreamDelta);
				this.measure(e.ts, d.event as StreamDelta);
				break;

			case "queue_recovery":
				if (e.id > 0 && e.id <= this.queueCursor) break;
				this.queueEvent(e);
				this.queueRecovery = d.head ?? undefined;
				if (d.reset) this.mine = this.mine.filter(m => m.pending);
				break;
			case "queue_changed": {
				if (!this.queueEvent(e)) break;
				const own = this.queuedDraft(d);
				if (own && typeof d.replacement === "string") { own.text = d.replacement; own.reply = null; own.replyBody = undefined; }
				if (own && d.target) own.mode = d.target;
				break;
			}
			case "message_queued":
				this.queueEvent(e);
				break;

			case "message_dequeued": {
				if (!this.queueEvent(e)) break;
				const draft = this.queuedDraft(d);
				if (!draft) break;
				const i = this.mine.indexOf(draft);
				const [m] = this.mine.splice(i, 1);
				// Dropped by a stop (not taken back by hand, which refills the input itself): give it back.
				if (d.reason === "stopped") {
					if (m!.pending) m!.returned = true;
					else {
						this.dropped.push(m!);
						if (!this.running) this.giveBack(); // a stop with no run to end (a queued /compact running after it)
					}
				}
				break;
			}

			case "message_end": {
				this.streamRev++;
				const seq = d.seq as number;
				const m = d.message as AgentMessage;
				if (seq <= this.lastSeq) {
					// Ordered start/delta events may have replayed before an end already in
					// history. Discard their bubble even when populated. A status snapshot
					// may instead have installed a different, newer stream: keep that one.
					if (m.role === "assistant") {
						const ghost = this.streamItem();
						if (ghost && ghost.seq === null && (this.streamStartedAt === undefined || this.streamStartedAt === m.timestamp)) this.items.pop();
					}
					break;
				}
				this.lastSeq = seq;
				if (d.usage) {
					this.usageRevision++;
					this.usage = d.usage;
				}
				if (this.suggestions.length > 0) this.clearSuggestions();
				this.contextRevision++;
				// Newly appended inputs/tool results are not reflected in the previous measurement, but blanking it
				// would flash "—" in the status line while working; keep the last value until the next assistant usage.
				if (this.context !== undefined && m.role === "assistant" && m.usage?.totalTokens) {
					this.context = { ...this.context, tokens: m.usage.totalTokens };
				}
				if (m.role === "user") {
					if (!this.running) this.settled = false;
					const text = textOf(m.content);
					const fresh = this.queueEvent(e, "delivered", { text, clientRequestId: d.clientRequestId });
					const mi = fresh ? deliveredIndex(this.mine, text, d.clientRequestId) : -1;
					if (mi >= 0) {
						const [delivered] = this.mine.splice(mi, 1);
						// Promote a deferred follow-up (e.g. queued behind /compact) to activePrompt so early
						// abort-recall preserves its attachments and reply quote instead of restoring text-only.
						if (!this.activePrompt && delivered) this.activePrompt = delivered;
					}
					const opt = this.takeOptimistic(d.clientRequestId);
					if (opt) {
						opt.seq = seq;
						if (m.timestamp) opt.ts = m.timestamp;
						// A command typed short but stored expanded (with a note) or with `/skill:` hints: show what was really sent.
						const full = userFields(m);
						if (full.note) Object.assign(opt, { text: full.text, note: full.note });
						if (full.skills?.length) opt.skills = full.skills;
						// Only the confirmed upload has a workspace path for preview and download.
						if (full.files.length) opt.files = full.files;
					} else {
						const incoming: UserItem = { kind: "user", key: `m${seq}`, seq, ts: m.timestamp ?? e.ts, fresh: true, ...userFields(m) };
						const pending = this.optimistic[0];
						const before = pending ? this.items.lastIndexOf(pending) : -1;
						if (before === -1) this.items.push(incoming);
						else this.items.splice(before, 0, incoming);
					}
				} else if (m.role === "assistant") {
					const index = this.runTailIndex();
					const tail = this.items[index];
					const s = tail?.kind === "assistant" && tail.seq === null ? tail : null;
					const fields = assistantFields(m);
					learnTokens(fields);
					this.startMeter();
					const item = s ? index : this.items.length;
					for (const block of fields.blocks) if (block.type === "tool") archiveCall(this.items, this.tools, block.id, item);
					if (s) Object.assign(s, fields, { seq, streaming: false });
					else this.items.push({ kind: "assistant", key: `m${seq}`, seq, streaming: false, fresh: true, ...fields });
					// An adapter may reuse a call ID in another turn. Always prefer the newest card.
					fields.blocks.forEach((b, block) => {
						if (b.type === "tool") this.toolPositions.set(b.id, { item, block });
					});
				} else if (m.role === "toolResult") {
					const prev = this.tools[m.toolCallId];
					const next = toolRunFrom(m);
					// `message_end` strips inline base64 images to keep SSE/replay small; preserve any live preview from `tool_execution_end`.
					if (!next.images?.length && prev?.images?.length) next.images = prev.images;
					// Preserve refined arguments; a late input update can arrive after the assistant block was stored.
					if (prev?.args) next.args = prev.args;
					if (m.toolName) next.toolName = m.toolName;
					this.tools[m.toolCallId] = next;
				}
				break;
			}

			case "tool_execution_start": {
				const prev = this.tools[d.toolCallId];
				if (prev?.state !== "awaiting_input") this.tools[d.toolCallId] = { state: "running", output: "", startedAt: e.ts || Date.now() };
				break;
			}

			case "question_requested":
				if (d.requestedAt && (this.tools[d.toolCallId]?.question?.requestedAt ?? 0) > d.requestedAt) break;
				if (d.requestedAt && (this.tools[d.toolCallId]?.endedAt ?? 0) >= d.requestedAt) break;
				this.clearSuggestions();
				this.tools[d.toolCallId] = {
					...this.tools[d.toolCallId],
					output: "",
					state: "awaiting_input",
					question: { requestedAt: d.requestedAt, question: d.question, options: d.options, recommended: d.recommended, scale: d.scale, multiple: d.multiple, descriptions: d.descriptions, allowFreeText: d.allowFreeText, items: d.items, ...(d.permission ? { permission: true } : {}), ...(d.independentApproval ? { independentApproval: true } : {}) },
				};
				break;

			case "question_resolved": {
				const current = this.tools[d.toolCallId];
				if (current?.state !== "awaiting_input") break;
				if (d.requestedAt && current.question?.requestedAt !== d.requestedAt) break;
				const { question: _asked, ...prev } = current;
				this.tools[d.toolCallId] = { ...prev, state: "running" } as ToolRun;
				break;
			}

			case "tool_execution_update": {
				if (d.toolName === "delegate") this.delegateRev++;
				const prev = this.tools[d.toolCallId] ?? (this.tools[d.toolCallId] = { state: "running", output: "" });
				if (d.partialResult) {
					prev.output = textOf(d.partialResult.content);
					if (d.partialResult.details) prev.details = d.partialResult.details;
				}
				if (d.args !== undefined) prev.args = toolArgs(d.args);
				if (d.toolName) prev.toolName = d.toolName;
				// Parentage and native identity can arrive in a refinement, after the call was rendered.
				if ((d.partialResult === null && d.args !== undefined) || d.toolName === "subagent" || typeof prev.args?.acpParentId === "string") {
					const block = this.toolBlock(d.toolCallId);
					if (block && prev.args) block.args = prev.args;
					if (block && d.toolName) block.name = d.toolName;
				}
				break;
			}

			case "tool_execution_end": {
				const prev = this.tools[d.toolCallId];
				if (prev?.state === "done" || prev?.state === "error") this.historyEdits++;
				this.tools[d.toolCallId] = {
					...prev,
					// A buffered completion can arrive after its row was installed from history.
					// The full event body supersedes the deferred placeholder, not its persisted identity.
					deferredText: undefined,
					state: d.isError ? "error" : "done",
					output: textOf(d.result?.content),
					images: imagesOf(d.result?.content),
					details: d.result?.details,
					durationMs: d.durationMs ?? prev?.durationMs,
					endedAt: prev?.resultSeq !== undefined ? prev.endedAt : e.ts || Date.now(),
				};
				break;
			}

			case "follow_up_suggestions": {
				const list = Array.isArray(d.suggestions)
					? d.suggestions.filter((x: unknown): x is string => typeof x === "string" && x.trim().length > 0)
					: [];
				this.suggestionsRev++;
				if (list.length === 0) {
					this.suggestions = [];
					break;
				}
				const afterSeq = typeof d.afterSeq === "number" ? d.afterSeq : -1;
				if (!this.running && !this.compacting && !this.awaitingQuestion && (afterSeq < 0 || this.lastSeq < 0 || afterSeq === this.lastSeq)) {
					this.suggestions = list;
				}
				break;
			}

			case "session_rewound": {
				const fromSeq = typeof d.truncatedFromSeq === "number" ? d.truncatedFromSeq : null;
				const rewindId = typeof d.rewindId === "string" ? d.rewindId : null;
				if (d.__fromHttp) {
					if (fromSeq !== null) this.rollbackToSeq(fromSeq, rewindId);
					break;
				}
				if (fromSeq !== null && (!rewindId || !this.sseAppliedRewindIds.has(rewindId))) {
					if (rewindId) this.recordRewindId(this.sseAppliedRewindIds, rewindId);
					this.applyTruncate(fromSeq);
				}
				void this.loadCheckpoints();
				break;
			}
		}
	}
}
