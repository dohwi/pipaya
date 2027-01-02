import type { SettingsChange, WorkdirChange } from "./shared/events.ts";
import type { ServiceTier } from "./openrouter-catalog.ts";
import { parseJson } from "./json-column.ts";
import type { Database, Statement } from "bun:sqlite";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { aggregateReadFiles, measureHistoryBytes, type ContextSnapshot, type ReadFileTrace } from "./context.ts";
import { BUILTIN_LOAD, collectBuiltinReceipt } from "./builtin-receipts.ts";
import { summaryMessage } from "./compaction.ts";
import type { RunOrigin } from "./session-types.ts";
import { THINKING_LEVELS, type ThinkingLevel } from "./shared/thinking.ts";

export { SqliteCredentialStore } from "./credential-store.ts";
export { THINKING_LEVELS, type ThinkingLevel };

import { nameKey } from "./member-names.ts";
import { saveToolPreview, toolPreview } from "./history-preview.ts";
import { replaceToolMessageImages, stripToolMessageImages } from "./tool-images.ts";

export interface PeerOrigin { sourceId: string; senderId: string }

export interface SessionRecord {
	id: string;
	title: string;
	titlePinned?: boolean;
	/** How other sessions address this one (`@name`); unique among all sessions, closed ones included (a closed one keeps its name for when it is reopened); "" for a closed one that never had one. */
	name: string;
	/** A handle set by the user or carried across /clear, even if it looks like a codename. */
	namePinned?: boolean;
	/** What this session's agent works on, written by the system model; "" until then. */
	purpose: string;
	cwd: string;
	/** Working folder override for tools. The sidebar and project instructions follow the home `cwd`. */
	activeDir?: string | null;
	provider: string;
	/** Derived on read, not stored: the current agent CLI display mode. */
	runtime?: "acp";
	model: string;
	thinkingLevel: ThinkingLevel;
	serviceTier?: ServiceTier | null;
	/**
	 * An agent CLI chat kept on the account its model names (chosen by account in the picker), so automatic account
	 * switching leaves it there; false/absent = the account was picked automatically and switching may move it.
	 */
	accountPinned?: boolean;
	tokenBudget?: number | null;
	systemPrompt: string;
	tools: string[];
	/** Missing keys inherit the server default, even after the transcript has started. */
	toolOverrides?: Record<string, boolean>;
	parentId: string | null;
	/** Closed sessions are hidden from the active list until resumed. */
	closed: boolean;
	/** Dedicated to scheduled tasks: kept active for the scheduler while separated from regular working-directory folders in the sidebar. */
	scheduled?: boolean;
	/** The session this one is listed under (set by `peer create`); absent = in its own folder. Display only: grants nothing. */
	listedUnder?: string | null;
	createdAt: number;
	updatedAt: number;
}

interface SessionRow {
	id: string;
	title: string;
	title_pinned: number;
	name: string;
	name_pinned: number;
	purpose: string;
	cwd: string;
	active_dir: string | null;
	provider: string;
	model: string;
	thinking_level: string;
	service_tier: ServiceTier | null;
	account_pinned: number | null;
	token_budget: number | null;
	system_prompt: string;
	tools: string;
	tool_overrides: string;
	parent_id: string | null;
	closed: number;
	scheduled: number;
	listed_under: string | null;
	created_at: number;
	updated_at: number;
}

const toRecord = (r: SessionRow): SessionRecord => ({
	id: r.id,
	title: r.title,
	...(r.title_pinned ? { titlePinned: true } : {}),
	name: r.name ?? "",
	...(r.name_pinned ? { namePinned: true } : {}),
	purpose: r.purpose ?? "",
	cwd: r.cwd,
	activeDir: r.active_dir ?? null,
	provider: r.provider,
	model: r.model,
	thinkingLevel: r.thinking_level as ThinkingLevel,
	serviceTier: r.service_tier,
	...(r.account_pinned ? { accountPinned: true } : {}),
	...(r.token_budget != null ? { tokenBudget: r.token_budget } : {}),
	systemPrompt: r.system_prompt,
	tools: parseJson<string[]>(r.tools, []), // a damaged list reads as no tools rather than hiding the session
	toolOverrides: parseJson<Record<string, boolean>>(r.tool_overrides, {}),
	parentId: r.parent_id,
	closed: r.closed === 1,
	scheduled: r.scheduled === 1,
	...(r.listed_under ? { listedUnder: r.listed_under } : {}),
	createdAt: r.created_at,
	updatedAt: r.updated_at,
});

export type SessionPatch = Partial<
	Pick<SessionRecord, "title" | "name" | "namePinned" | "purpose" | "provider" | "model" | "thinkingLevel" | "serviceTier" | "accountPinned" | "tokenBudget" | "systemPrompt" | "tools" | "toolOverrides" | "closed" | "scheduled" | "listedUnder">
>;

const PATCH_COLUMNS: Record<keyof SessionPatch, string> = {
	title: "title",
	name: "name",
	namePinned: "name_pinned",
	purpose: "purpose",
	provider: "provider",
	model: "model",
	thinkingLevel: "thinking_level",
	serviceTier: "service_tier",
	accountPinned: "account_pinned",
	tokenBudget: "token_budget",
	systemPrompt: "system_prompt",
	tools: "tools",
	toolOverrides: "tool_overrides",
	closed: "closed",
	scheduled: "scheduled",
	listedUnder: "listed_under",
};

interface MessageRow { seq: number; role: string; data: string; created_at: number; bytes?: number | null }
const toStored = (r: MessageRow): StoredMessage => ({ seq: r.seq, role: r.role, createdAt: r.created_at, message: JSON.parse(r.data) });
/** How far a `wholeTurn` page reaches back for the prompt of a reply it starts inside (long agent runs stay well below). */
const TURN_REACH_MAX = 1000;

export interface StoredMessage {
	deferredTextBytes?: number;
	seq: number;
	role: string;
	createdAt: number;
	message: AgentMessage;
}

export interface SessionDescribeState {
	titleAuto: boolean;
	purposeAuto: boolean;
	lastUserCount: number;
}

export interface UsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: number;
	turns: number;
}

// Preview rows preserve the tool name, call id and details. COALESCE short-circuits
// before SQLite reads any overflow pages of m.data. Never use this for full output.
const previewJoin = `LEFT JOIN tool_previews p ON m.role = 'toolResult' AND p.session_id = m.session_id AND p.seq = m.seq`;
const previewRows = `SELECT m.seq, m.role, COALESCE(p.data, m.data) AS data, m.created_at, p.bytes
	FROM messages m ${previewJoin} WHERE m.session_id = $sid`;

const usageSums = (col: string, base: string, cost: string, main = false) => {
	const n = (path: string) => `COALESCE(SUM(COALESCE(json_extract(${col}, '${path}'), 0)), 0)`;
	// Old ACP messages put a context gauge in totalTokens with all usage components zero.
	// Preserve real usage (including delegates) and the context anchor, without rewriting history.
	const total = main ? `COALESCE(SUM(CASE WHEN json_extract(data, '$.api') = 'acp'
		AND COALESCE(json_extract(data, '$.usage.input'), 0) = 0 AND COALESCE(json_extract(data, '$.usage.output'), 0) = 0
		AND COALESCE(json_extract(data, '$.usage.cacheRead'), 0) = 0 AND COALESCE(json_extract(data, '$.usage.cacheWrite'), 0) = 0
		THEN 0 ELSE json_extract(data, '$.usage.totalTokens') END), 0)` : n(`${base}.totalTokens`);
	return `${n(`${base}.input`)} AS input, ${n(`${base}.output`)} AS output, ${n(`${base}.cacheRead`)} AS cacheRead, ` +
		`${n(`${base}.cacheWrite`)} AS cacheWrite, ${total} AS totalTokens, ${n(cost)} AS cost`;
};

type GraphCall = DelegateCall & { cwd: string; provider: string; sessionModel: string };

// The live agent keeps the preview. History and forks can refer to the saved originals instead.
function historyMessage(message: AgentMessage): AgentMessage {
	if (message.role !== "toolResult" || message.isError) return message;
	const details = message.details as { paths?: unknown; path?: unknown; image?: unknown; shown?: unknown } | undefined;
	if (message.toolName === "read") {
		if (details?.image !== true || details.shown !== true || typeof details.path !== "string" || !details.path.trim()) return message;
		if (!message.content.some(c => c.type === "text" && c.text.startsWith(`Read image ${details.path} (`))) return message;
	} else if (message.toolName === "generate_image") {
		const paths = details?.paths;
		if (!Array.isArray(paths) || !paths.length || !paths.every(p => typeof p === "string" && p.startsWith(".pipaya/generated/"))) return message;
	} else return message;
	let chars = 0;
	for (const block of message.content) {
		if (block.type === "image") chars += block.data.length;
	}
	if (chars <= 1024 || !message.content.some(c => c.type === "text" && c.text.trim())) return message;
	const compact = stripToolMessageImages(message);
	if (message.toolName !== "read") return compact;
	return { ...compact, content: [...compact.content, { type: "text", text: "Preview not stored. Read the file again for its current contents." }] };
}

export class SessionStore {
	private stmtGet: Statement;
	private stmtTouch: Statement;
	private stmtHistoryRevision: Statement;
	private stmtBumpHistoryRevision: Statement;
	private stmtContext: Statement;
	private stmtAppendMessage: Statement;
	private stmtReplaceMessage: Statement;
	private stmtDeleteLastMessage: Statement;
	private stmtDeleteMessagesFrom: Statement;
	private stmtDeleteCompactionsFrom: Statement;
	private stmtLastUserSeq: Statement;
	private stmtMessageRoleAt: Statement;
	private stmtNextSeq: Statement;
	private stmtMessagesTail: Statement;
	private stmtMessagesPrevUser: Statement;
	private stmtMessagesLead: Statement;
	private stmtPreviewTail: Statement;
	private stmtPreviewLead: Statement;
	private stmtMessagesAll: Statement;
	private stmtLastMessages: Statement;
	private stmtUserMessageCount: Statement;
	private stmtFirstUserMessage: Statement;
	private stmtRecentUserMessages: Statement;
	private stmtChatRows: Statement;
	private stmtDescribeStateGet: Statement;
	private stmtDescribeStateSet: Statement;
	private stmtLatestCompaction: Statement;
	private stmtLatestAssistantText: Statement;
	// Only retain scalar totals for a committed prefix, never the messages or tool outputs.
	private readonly usageCache = new Map<string, { revision: number; version: number; through: number; totals: UsageTotals }>();
	private readonly detailCache = new Map<string, { revision: number; version: number; usage: UsageTotals; tokens?: number | null }>();
	// At most 32 x 64 KiB of serialized read paths/ranges, not transcript text, file contents or prompts.
	private readonly historyCache = new Map<string, { revision: number; version: number; through: number; cwd: string; files: string; builtins: string[]; bytes?: number }>();
	private stmtUsageMain: Statement;
	private stmtUsageSummaries: Statement;
	private stmtUsageSubagents: Statement;
	private appendMessageTx: (sessionId: string, seq: number, message: AgentMessage) => void;
	private replaceMessageTx: (sessionId: string, seq: number, message: AgentMessage) => boolean;

	constructor(private db: Database) {
		this.stmtGet = db.query("SELECT * FROM sessions WHERE id = $id");
		this.stmtTouch = db.query("UPDATE sessions SET updated_at = $t WHERE id = $id");
		this.stmtHistoryRevision = db.query("SELECT history_revision AS r FROM sessions WHERE id = $id");
		this.stmtBumpHistoryRevision = db.query("UPDATE sessions SET history_revision = history_revision + 1 WHERE id = $id");
		this.stmtContext = db.query("SELECT data FROM session_contexts WHERE session_id = $id");
		this.stmtAppendMessage = db.query("INSERT INTO messages (session_id, seq, role, data, created_at) VALUES ($sid, $seq, $role, $data, $t)");
		this.stmtReplaceMessage = db.query("UPDATE messages SET role = $role, data = $data WHERE session_id = $sid AND seq = $seq");
		this.stmtDeleteLastMessage = db.query("DELETE FROM messages WHERE session_id = $sid AND seq = (SELECT MAX(seq) FROM messages WHERE session_id = $sid)");
		this.stmtDeleteMessagesFrom = db.query("DELETE FROM messages WHERE session_id = $sid AND seq >= $fromSeq");
		this.stmtDeleteCompactionsFrom = db.query("DELETE FROM session_compactions WHERE session_id = $sid AND upto_seq >= $fromSeq");
		this.stmtLastUserSeq = db.query("SELECT MAX(seq) AS s FROM messages WHERE session_id = $sid AND role = 'user'");
		this.stmtMessageRoleAt = db.query("SELECT role FROM messages WHERE session_id = $sid AND seq = $seq LIMIT 1");
		this.stmtNextSeq = db.query("SELECT COALESCE(MAX(seq), -1) + 1 AS n FROM messages WHERE session_id = $sid");
		this.stmtMessagesTail = db.query("SELECT seq, role, data, created_at FROM messages WHERE session_id = $sid AND seq > $after AND seq < $before ORDER BY seq DESC LIMIT $n");
		this.stmtPreviewTail = db.query(`${previewRows} AND m.seq > $after AND m.seq < $before ORDER BY m.seq DESC LIMIT $n`);
		this.stmtPreviewLead = db.query(`${previewRows} AND m.seq >= $from AND m.seq < $first ORDER BY m.seq`);
		this.stmtMessagesPrevUser = db.query("SELECT MAX(seq) AS s FROM messages WHERE session_id = $sid AND role = 'user' AND seq > $after AND seq < $first");
		this.stmtMessagesLead = db.query("SELECT seq, role, data, created_at FROM messages WHERE session_id = $sid AND seq >= $from AND seq < $first ORDER BY seq");
		this.stmtMessagesAll = db.query("SELECT seq, role, data, created_at FROM messages WHERE session_id = $sid AND seq > $after ORDER BY seq LIMIT $limit");
		this.stmtLastMessages = db.query("SELECT seq, role, data, created_at FROM messages WHERE session_id = $sid ORDER BY seq DESC LIMIT $n");
		this.stmtUserMessageCount = db.query("SELECT COUNT(*) AS n FROM messages WHERE session_id = $sid AND role = 'user'");
		this.stmtFirstUserMessage = db.query("SELECT seq, role, data, created_at FROM messages WHERE session_id = $sid AND role = 'user' ORDER BY seq ASC LIMIT 1");
		this.stmtRecentUserMessages = db.query("SELECT seq, role, data, created_at FROM messages WHERE session_id = $sid AND role = 'user' ORDER BY seq DESC LIMIT $n");
		// Merge two ordered idx_messages_session_role_seq ranges. A single role IN (...) can instead
		// require sorting the whole session or walking through every tool result to find the next reply.
		this.stmtChatRows = db.query(`SELECT seq, role, data, created_at FROM messages
			WHERE session_id = $sid AND role = 'assistant' AND seq < $before
			UNION ALL SELECT seq, role, data, created_at FROM messages
			WHERE $users AND session_id = $sid AND role = 'user' AND seq < $before
			ORDER BY seq DESC LIMIT $n`);
		this.stmtDescribeStateGet = db.query("SELECT title_auto, purpose_auto, last_user_count FROM session_describe_state WHERE session_id = $sid");
		this.stmtDescribeStateSet = db.query(
			`INSERT INTO session_describe_state (session_id, title_auto, purpose_auto, last_user_count)
			 VALUES ($sid, $titleAuto, $purposeAuto, $lastUserCount)
			 ON CONFLICT(session_id) DO UPDATE SET
			   title_auto = excluded.title_auto,
			   purpose_auto = excluded.purpose_auto,
			   last_user_count = excluded.last_user_count`,
		);
		this.stmtLatestCompaction = db.query("SELECT upto_seq, summary, tokens_before, created_at FROM session_compactions WHERE session_id = $sid AND upto_seq >= 0 ORDER BY id DESC LIMIT 1");
		this.stmtLatestAssistantText = db.query("SELECT data FROM messages WHERE session_id = $sid AND role = 'assistant' ORDER BY seq DESC LIMIT 6");
		this.stmtUsageMain = db.query(
			`SELECT COUNT(*) AS turns, ${usageSums("data", "$.usage", "$.usage.cost.total", true)}
			 FROM messages WHERE session_id = $sid AND role = 'assistant' AND seq > $after AND json_type(data, '$.usage') = 'object'`,
		);
		this.stmtUsageSummaries = db.query(
			`SELECT ${usageSums("usage", "$", "$.cost")}
			 FROM session_compactions WHERE session_id = $sid AND usage IS NOT NULL`,
		);
		this.stmtUsageSubagents = db.query(
			`SELECT ${usageSums("data", "$.details.usage", "$.details.usage.cost")}
			 FROM (${previewRows} AND m.role = 'toolResult' AND m.seq > $after)
			 WHERE instr(data, '"delegate"') > 0 AND json_extract(data, '$.toolName') = 'delegate' AND json_type(data, '$.details.usage') = 'object'`,
		);
		const touchHistory = db.query("UPDATE sessions SET updated_at = $t, history_revision = history_revision + 1 WHERE id = $id");
		this.appendMessageTx = db.transaction((sessionId: string, seq: number, message: AgentMessage) => {
			const t = Date.now();
			this.stmtAppendMessage.run({ sid: sessionId, seq, role: message.role, data: JSON.stringify(message), t });
			// The pending prompt (including a promoted follow-up) must survive until this append commits.
			if (message.role === "user") db.query("UPDATE active_runs SET pending_prompt=NULL WHERE session_id=? AND pending_prompt IS NOT NULL").run(sessionId);
			if (message.role === "toolResult") saveToolPreview(db, sessionId, seq, message);
			touchHistory.run({ id: sessionId, t });
		});
		// Compare the values SQLite actually sums, not mutable agent objects. The ACP API
		// distinguishes legacy context gauges from billable usage with the same numbers.
		const sameBilling = db.query(`SELECT 1 FROM messages
			WHERE session_id = $sid AND seq = $seq AND role = 'assistant'
			AND json_extract(data, '$.api') IS json_extract($data, '$.api')
			AND json_extract(data, '$.usage') IS json_extract($data, '$.usage')
			AND json_type(data, '$.usage') = 'object' AND json_type($data, '$.usage') = 'object'`);
		this.replaceMessageTx = db.transaction((sessionId: string, seq: number, message: AgentMessage) => {
			const data = JSON.stringify(message);
			const unchanged = message.role === "assistant" && this.usageCache.has(sessionId) && !!sameBilling.get({ sid: sessionId, seq, data });
			const changed = this.stmtReplaceMessage.run({ sid: sessionId, seq, role: message.role, data }).changes;
			if (changed && message.role === "toolResult") saveToolPreview(db, sessionId, seq, message);
			touchHistory.run({ id: sessionId, t: Date.now() });
			return unchanged;
		});
	}

	create(r: SessionRecord, origin?: PeerOrigin): void {
		if (origin) {
			this.db.transaction(() => {
				this.create(r);
				this.db.query("INSERT INTO peer_origin (session_id, source_id, sender_id) VALUES (?, ?, ?)").run(r.id, origin.sourceId, origin.senderId);
			})();
			return;
		}
		this.usageCache.delete(r.id);
		this.detailCache.delete(r.id);
		this.historyCache.delete(r.id);
		this.db
			.query(
				`INSERT INTO sessions (id, title, title_pinned, name, name_pinned, purpose, cwd, active_dir, provider, model, thinking_level, service_tier, account_pinned, token_budget, system_prompt, tools, tool_overrides, parent_id, scheduled, listed_under, created_at, updated_at)
				 VALUES ($id, $title, $titlePinned, $name, $namePinned, $purpose, $cwd, $active, $provider, $model, $thinking, $tier, $pinned, $budget, $system, $tools, $overrides, $parent, $scheduled, $under, $created, $updated)`,
			)
			.run({
				id: r.id,
				title: r.title,
				titlePinned: r.titlePinned ? 1 : 0,
				name: r.name,
				namePinned: r.namePinned ? 1 : 0,
				purpose: r.purpose,
				cwd: r.cwd,
				active: r.activeDir ?? null,
				provider: r.provider,
				model: r.model,
				thinking: r.thinkingLevel,
				tier: r.serviceTier ?? null,
				pinned: r.accountPinned ? 1 : 0,
				budget: r.tokenBudget ?? null,
				system: r.systemPrompt,
				tools: JSON.stringify(r.tools),
				overrides: JSON.stringify(r.toolOverrides ?? {}),
				parent: r.parentId,
				scheduled: r.scheduled ? 1 : 0,
				under: r.listedUnder ?? null,
				created: r.createdAt,
				updated: r.updatedAt,
			});
	}

	createdByPeer(id: string, origin: PeerOrigin): boolean {
		return !!this.db.query("SELECT 1 FROM peer_origin WHERE session_id = ? AND source_id = ? AND sender_id = ?").get(id, origin.sourceId, origin.senderId);
	}

	clearPending(id: string): boolean {
		return !!this.db.query("SELECT 1 FROM pending_clears WHERE source = ? OR replacement = ?").get(id, id);
	}

	clearReplacement(id: string): SessionRecord | undefined {
		const row = this.db.query("SELECT replacement FROM pending_clears WHERE source = ?").get(id) as { replacement: string } | null;
		return row ? this.get(row.replacement) : undefined;
	}

	/**
	 * Both histories must always have unique handles, even if the client disconnects before it closes the source.
	 * `archiveName`: the source's new handle when the replacement takes over its own; omitted, the source keeps it.
	 */
	createReplacement(sourceId: string, replacement: SessionRecord, archiveName?: string): SessionRecord {
		return this.db.transaction(() => {
			const previous = archiveName ? this.update(sourceId, { name: archiveName, namePinned: true })! : this.get(sourceId)!;
			this.create(replacement);
			this.db.query("UPDATE sessions SET listed_under = ? WHERE listed_under = ?").run(replacement.id, sourceId);
			this.db.query("INSERT INTO pending_clears (source, replacement) VALUES (?, ?)").run(sourceId, replacement.id);
			return previous;
		})();
	}

	/** Open sessions listed directly under `id`. */
	listedUnder(id: string): SessionRecord[] {
		return (this.db.query("SELECT * FROM sessions WHERE listed_under = ? AND closed = 0").all(id) as SessionRow[]).map(toRecord);
	}

	/** Hot path for tool dispatch: don't deserialize the full session and prompt. */
	toolOverrides(id: string): Record<string, boolean> {
		const row = this.db.query("SELECT tool_overrides FROM sessions WHERE id = ?").get(id) as { tool_overrides: string } | null;
		return row && row.tool_overrides !== "{}" ? parseJson(row.tool_overrides, {}) : {};
	}

	get(id: string): SessionRecord | undefined {
		const row = this.stmtGet.get({ id }) as SessionRow | null;
		return row ? toRecord(row) : undefined;
	}

	/** Indexed existence probes: a chat with no display records need not request two empty lists. */
	chatExtras(id: string) {
		const row = this.db.query(`SELECT
			EXISTS(SELECT 1 FROM extension_entries WHERE session_id = $id) AS entries,
			EXISTS(SELECT 1 FROM file_checkpoints WHERE session_id = $id) AS checkpoints`).get({ id }) as { entries: number; checkpoints: number };
		return { hasEntries: !!row.entries, hasCheckpoints: !!row.checkpoints };
	}

	/** `closed`: true = only closed, false = only active, undefined = both. */
	list(opts: { limit: number; before?: number; beforeId?: string; closed?: boolean }): SessionRecord[] {
		const rows = this.db
			.query(
				`SELECT * FROM sessions WHERE (updated_at, id) < ($before, $beforeId)${opts.closed === undefined ? "" : " AND closed = $closed"}
				 ORDER BY updated_at DESC, id DESC LIMIT $limit`,
			)
			.all({
				before: opts.before ?? Number.MAX_SAFE_INTEGER,
				limit: opts.limit,
				beforeId: opts.beforeId ?? null, // a legacy timestamp alone excludes every row at that time
				...(opts.closed === undefined ? {} : { closed: Number(opts.closed) }),
			}) as SessionRow[];
		return rows.map(toRecord);
	}

	/** `nameKey`s of the open sessions' names (only these answer to them), lower-cased. */
	activeNames(): Set<string> {
		return new Set((this.db.query("SELECT name FROM sessions WHERE closed = 0 AND name != ''").all() as { name: string }[]).map((r) => nameKey(r.name)));
	}

	/** `nameKey`s of every session's name, closed ones included: a closed session keeps its name, so nobody else may take it. */
	allNames(): Set<string> {
		return new Set((this.db.query("SELECT DISTINCT name FROM sessions WHERE name != ''").all() as { name: string }[]).map((r) => nameKey(r.name)));
	}

	/** `watcher` wants a report about `target` (its end, its questions). No-op if either session was deleted or closed. */
	watch(target: string, watcher: string): boolean {
		const res = this.db
			.query(
				`INSERT OR IGNORE INTO peer_watch (target_id, watcher_id)
				 SELECT $target, $watcher
				 WHERE EXISTS (SELECT 1 FROM sessions WHERE id = $target AND closed = 0)
				   AND EXISTS (SELECT 1 FROM sessions WHERE id = $watcher AND closed = 0)`,
			)
			.run({ target, watcher });
		return res.changes > 0;
	}

	unwatch(target: string, watcher?: string): void {
		if (watcher) this.db.query("DELETE FROM peer_watch WHERE target_id = $target AND watcher_id = $watcher").run({ target, watcher });
		else this.db.query("DELETE FROM peer_watch WHERE target_id = $target").run({ target });
	}

	watchers(target: string): string[] {
		return (this.db.query("SELECT watcher_id FROM peer_watch WHERE target_id = $target").all({ target }) as { watcher_id: string }[]).map((r) => r.watcher_id);
	}

	/** Open sessions that `watcher` is currently watching for end/question reports. */
	watching(watcher: string): string[] {
		return (
			this.db
				.query(
					`SELECT w.target_id FROM peer_watch w
					 JOIN sessions s ON s.id = w.target_id AND s.closed = 0
					 WHERE w.watcher_id = $watcher`,
				)
				.all({ watcher }) as { target_id: string }[]
		).map((r) => r.target_id);
	}

	activeCount(): number {
		return (this.db.query("SELECT COUNT(*) AS n FROM sessions WHERE closed = 0").get() as { n: number }).n;
	}

	/** Working directories that have sessions, with how many are active / closed. */
	workdirs(): { cwd: string; active: number; closed: number; updatedAt: number }[] {
		return this.db
			.query(
				`SELECT cwd, SUM(closed = 0) AS active, SUM(closed = 1) AS closed, MAX(updated_at) AS updatedAt
				 FROM sessions GROUP BY cwd ORDER BY updatedAt DESC`,
			)
			.all() as { cwd: string; active: number; closed: number; updatedAt: number }[];
	}

	private graphCache?: { version: number; revision: number; calls: readonly GraphCall[] };
	private graphRevision?: Statement;

	/** Only track graph writes once the first graph is opened. These connection-local triggers
	 * participate in rollback and cover direct SQL, cascades, forks and rewinds. Other connections
	 * invalidate via data_version. No table, trigger or counter is added to the database file. */
	private watchGraph(): number {
		if (!this.graphRevision) {
			const delegate = (row: "old" | "new") => `(${row}.role IN ('assistant','toolResult') AND instr(${row}.data, '"delegate"') > 0)`;
			const bump = "BEGIN UPDATE graph_version SET n = n + 1; END;";
			this.db.exec(`CREATE TEMP TABLE IF NOT EXISTS graph_version (n INTEGER NOT NULL);
				INSERT INTO graph_version SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM graph_version);
				CREATE TEMP TRIGGER IF NOT EXISTS graph_add AFTER INSERT ON main.messages WHEN ${delegate("new")} ${bump}
				CREATE TEMP TRIGGER IF NOT EXISTS graph_edit AFTER UPDATE ON main.messages WHEN ${delegate("old")} OR ${delegate("new")} ${bump}
				CREATE TEMP TRIGGER IF NOT EXISTS graph_delete AFTER DELETE ON main.messages WHEN ${delegate("old")} ${bump}
				CREATE TEMP TRIGGER IF NOT EXISTS graph_session AFTER UPDATE OF closed, cwd, model, provider ON main.sessions ${bump}`);
			this.graphRevision = this.db.query("SELECT n FROM temp.graph_version");
		}
		return (this.graphRevision.get() as { n: number }).n;
	}

	/** Stable, read-only identity for unchanged graph polls. Never publish an uncommitted snapshot. */
	delegateCalls(): readonly GraphCall[] {
		if (this.db.inTransaction) return this.readDelegateCalls();
		const revision = this.watchGraph(), version = this.dataVersion();
		const cached = this.graphCache;
		if (cached && cached.revision === revision && cached.version === version) return cached.calls;
		const calls = this.db.transaction(() => this.readDelegateCalls())();
		this.graphCache = { version, revision, calls };
		return calls;
	}

	/** Project calls and results of active sessions only, never the task or output text. */
	private readDelegateCalls(): GraphCall[] {
		const calls = this.db
			.query(
				`SELECT m.session_id AS sessionId, s.cwd, s.provider, s.model AS sessionModel, m.created_at AS at, json_extract(c.value, '$.id') AS callId,
				        json_extract(c.value, '$.arguments.role') AS role, json_extract(c.value, '$.arguments.model') AS asked,
				        json_extract(c.value, '$.arguments.more') AS more
				 FROM messages m JOIN sessions s ON s.id = m.session_id AND s.closed = 0, json_each(m.data, '$.content') c
				 WHERE m.role = 'assistant' AND instr(m.data, '"delegate"') > 0
				   AND json_extract(c.value, '$.type') = 'toolCall' AND json_extract(c.value, '$.name') = 'delegate'
				 ORDER BY m.created_at, m.seq`,
			)
			.all() as { sessionId: string; cwd: string; provider: string; sessionModel: string; at: number; callId: unknown; role: unknown; asked: unknown; more: unknown }[];
		if (!calls.length) return [];
		// Keep the original instr predicate here: cross-session queries use the messages_delegate partial index.
		type Result = { sessionId: string; callId: string; at: number; isError: number | null; model: unknown; turns: unknown; tokens: unknown; batch: unknown };
		const results = new Map(
			(
				this.db
					.query(
						`SELECT m.session_id AS sessionId, json_extract(m.data, '$.toolCallId') AS callId, m.created_at AS at, json_extract(m.data, '$.isError') AS isError,
						        json_extract(m.data, '$.details.model') AS model, json_extract(m.data, '$.details.turns') AS turns,
						        json_extract(m.data, '$.details.usage.totalTokens') AS tokens, json_extract(m.data, '$.details.batch') AS batch
						 FROM messages m JOIN sessions s ON s.id = m.session_id AND s.closed = 0
						 WHERE m.role = 'toolResult' AND instr(m.data, '"delegate"') > 0 AND json_extract(m.data, '$.toolName') = 'delegate'`,
					)
					.all() as Result[]
			).map((r) => [`${r.sessionId}\0${r.callId}`, r] as const),
		);
		const str = (v: unknown) => (typeof v === "string" && v ? v : null);
		const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
		return calls.flatMap((c) => {
			const callId = str(c.callId);
			const role = str(c.role)?.replace(/\.md$/, "");
			if (!callId || !role) return []; // a call written without a role is refused before anything runs
			const done = results.get(`${c.sessionId}\0${callId}`);
			const base = { sessionId: c.sessionId, cwd: c.cwd, provider: c.provider, sessionModel: c.sessionModel, at: c.at, doneAt: done?.at ?? null };
			// one call that ran several subagents (`more`): one record per subagent, each with its own model and tokens
			const more = jsonColumn(c.more);
			if (Array.isArray(more) && more.length) {
				const batch = jsonColumn(done?.batch);
				const asks = [{ role, model: c.asked }, ...more.map((m: { role?: unknown; model?: unknown }) => ({ role: str(m?.role)?.replace(/\.md$/, "") ?? role, model: m?.model ?? c.asked }))];
				return asks.map((a, i) => {
					const d = Array.isArray(batch) ? (batch[i] as { error?: boolean; model?: unknown; turns?: unknown; usage?: { totalTokens?: unknown } } | null | undefined) : undefined;
					return {
						...base, callId: i ? `${callId}#${i}` : callId, role: a.role, asked: str(a.model),
						error: done ? (Array.isArray(batch) ? !d || !!d.error : !!done.isError) : false,
						model: str(d?.model), turns: num(d?.turns), tokens: num(d?.usage?.totalTokens),
					};
				});
			}
			return [{
				...base, callId, role, asked: str(c.asked), error: !!done?.isError,
				model: str(done?.model), turns: num(done?.turns), tokens: num(done?.tokens),
			}];
		});
	}

	update(id: string, patch: SessionPatch): SessionRecord | undefined {
		const sets: string[] = ["updated_at = $updated"];
		const params: Record<string, string | number | null> = { id, updated: Date.now() };
		for (const key of Object.keys(patch) as (keyof SessionPatch)[]) {
			const value = patch[key];
			// a field this server does not know (an older client, a newer extension): leave the row alone rather than build bad SQL
			if (value === undefined || !(key in PATCH_COLUMNS)) continue;
			sets.push(`${PATCH_COLUMNS[key]} = $${key}`);
			params[key] = key === "tools" || key === "toolOverrides" ? JSON.stringify(value) : key === "closed" || key === "scheduled" || key === "accountPinned" || key === "namePinned" ? (value ? 1 : 0) : (value as string);
		}
		this.db.query(`UPDATE sessions SET ${sets.join(", ")} WHERE id = $id`).run(params);
		if (patch.closed) this.db.query("DELETE FROM pending_clears WHERE source = ? OR replacement = ?").run(id, id);
		return this.get(id);
	}

	/** Not a SessionPatch: neither extensions nor PATCH may retarget an existing chat. */
	setHome(id: string, cwd: string, context?: ContextSnapshot): void {
		this.db.query("UPDATE sessions SET cwd = ?, active_dir = NULL, updated_at = ? WHERE id = ?").run(cwd, Date.now(), id);
		if (context) this.db.query("UPDATE session_contexts SET data = ? WHERE session_id = ?").run(JSON.stringify(context), id);
	}

	pinTitle(id: string): void {
		this.db.query("UPDATE sessions SET title_pinned = 1 WHERE id = ?").run(id);
		this.db.query("UPDATE session_describe_state SET title_auto = 0 WHERE session_id = ?").run(id);
	}

	/** Where the agent works now (see `SessionRecord.activeDir`); not a settings change, so the list order is left alone. */
	setActiveDir(id: string, dir: string | null): SessionRecord | undefined {
		this.db.query("UPDATE sessions SET active_dir = $dir WHERE id = $id").run({ id, dir });
		return this.get(id);
	}

	recordSettingsChange(sessionId: string, changes: SettingsChange["changes"]): SettingsChange {
		const seq = this.nextSeq(sessionId), at = Date.now();
		const result = this.db.query(`INSERT INTO session_settings_changes (session_id, seq, changes, created_at)
			VALUES (?, ?, ?, ?)`).run(sessionId, seq, JSON.stringify(changes), at);
		return { id: Number(result.lastInsertRowid), seq, at, changes };
	}

	settingsChanges(sessionId: string): SettingsChange[] {
		const rows = this.db.query(`SELECT id, seq, created_at AS "at", changes FROM session_settings_changes
			WHERE session_id = ? ORDER BY id`).all(sessionId) as (Omit<SettingsChange, "changes"> & { changes: string })[];
		return rows.flatMap(row => {
			const changes = parseJson<SettingsChange["changes"]>(row.changes, []);
			return Array.isArray(changes) && changes.length ? [{ ...row, changes }] : [];
		});
	}

	/** Called inside the same commit as active_dir and the two replay events. `meta` is optional: a caller that has nothing
	 * to say about the move stores no actor, which reads back the same way as a record written before that column existed. */
	recordWorkdirChange(
		sessionId: string,
		from: string,
		to: string,
		back: boolean,
		meta: Pick<WorkdirChange, "actor" | "peerId" | "peerName" | "home"> = {},
	): WorkdirChange {
		const seq = this.nextSeq(sessionId), at = Date.now();
		const result = this.db.query(`INSERT INTO session_workdir_changes (session_id, seq, from_dir, to_dir, back, created_at, actor, peer_id, peer_name, home)
			VALUES ($sid, $seq, $from, $to, $back, $at, $actor, $peerId, $peerName, $home)`).run({
			sid: sessionId, seq, from, to, back: Number(back), at,
			actor: meta.actor ?? null, peerId: meta.peerId ?? null, peerName: meta.peerName ?? null,
			home: meta.home === undefined ? null : Number(meta.home),
		});
		return { id: Number(result.lastInsertRowid), seq, from, to, back, at, ...meta };
	}

	workdirChanges(sessionId: string): WorkdirChange[] {
		const rows = this.db.query(`SELECT id, seq, from_dir AS "from", to_dir AS "to", back, created_at AS "at", actor, peer_id AS "peerId", peer_name AS "peerName", home
			FROM session_workdir_changes WHERE session_id = ? ORDER BY id`).all(sessionId) as {
			id: number; seq: number; from: string; to: string; back: number; at: number;
			actor: string | null; peerId: string | null; peerName: string | null; home: number | null;
		}[];
		return rows.map(({ back, actor, peerId, peerName, home, ...row }) => ({ ...row, back: !!back, ...this.workdirMeta(actor, peerId, peerName, home) }));
	}

	/** Only the metadata a row actually has: a legacy row (NULL columns) and an actor this build does not know read as absent. */
	private workdirMeta(actor: string | null, peerId: string | null, peerName: string | null, home: number | null): Pick<WorkdirChange, "actor" | "peerId" | "peerName" | "home"> {
		return {
			...(actor === "user" || actor === "agent" || actor === "system" || actor === "peer" ? { actor } : {}),
			...(peerId ? { peerId } : {}),
			...(peerName ? { peerName } : {}),
			...(home === null ? {} : { home: home === 1 }),
		};
	}

	touch(id: string): void {
		this.stmtTouch.run({ id, t: Date.now() });
	}

	/** Older builds saved only restrictive choices. Never turn those into grants on upgrade. */
	cliRestriction(id: string): "ask" | "deny" | undefined {
		const row = this.db.query("SELECT data FROM settings WHERE key = ?").get(`cli_restriction:${id}`) as { data: string } | null;
		if (!row) return undefined;
		return row.data === '"ask"' ? "ask" : "deny";
	}

	/** Enabling questions supersedes a legacy veto without granting execution. Commit both changes together. */
	enableQuestions(id: string, patch: SessionPatch): SessionRecord | undefined {
		return this.db.transaction(() => {
			const updated = this.update(id, patch);
			if (updated?.toolOverrides?.ask_user === true) this.db.query("DELETE FROM settings WHERE key = ?").run(`cli_restriction:${id}`);
			return updated;
		})();
	}

	/** Cascade-deletes messages, contexts, compactions, events, and all other per-session rows via foreign keys. */
	delete(id: string): boolean {
		this.usageCache.delete(id);
		this.detailCache.delete(id);
		this.historyCache.delete(id);
		return this.db.transaction(() => {
			this.db.query("DELETE FROM settings WHERE key = ?").run(`cli_restriction:${id}`);
			return this.db.query("DELETE FROM sessions WHERE id = $id").run({ id }).changes > 0;
		})();
	}

	context(id: string): ContextSnapshot | undefined {
		const row = this.stmtContext.get({ id }) as { data: string } | null;
		return row ? JSON.parse(row.data) : undefined;
	}

	/** First writer wins: only an explicit home change can replace the snapshot; the base prompt and tools stay frozen (AGENTS.md and skills are re-read live). */
	captureContext(id: string, snapshot: ContextSnapshot): ContextSnapshot {
		this.db.query("INSERT OR IGNORE INTO session_contexts (session_id, data) VALUES ($id, $data)")
			.run({ id, data: JSON.stringify(snapshot) });
		return this.context(id)!;
	}

	// ── active runs (crash / reboot recovery) ───────────────────────────────

	markRunActive(sessionId: string, run: { origin: RunOrigin; startedAt: number; pendingPrompt?: AgentMessage }): void {
		this.db
			.query(
				`INSERT INTO active_runs (session_id, origin, started_at, pending_prompt)
				 VALUES ($sid, $origin, $at, $prompt)
				 ON CONFLICT(session_id) DO UPDATE SET origin = excluded.origin, started_at = excluded.started_at, pending_prompt = excluded.pending_prompt`,
			)
			.run({ sid: sessionId, origin: run.origin, at: run.startedAt, prompt: run.pendingPrompt ? JSON.stringify(run.pendingPrompt) : null });
	}

	clearActiveRun(sessionId: string): void {
		this.db.query("DELETE FROM active_runs WHERE session_id = $sid").run({ sid: sessionId });
	}

	activeRuns(): ActiveRunRecord[] {
		const rows = this.db
			.query("SELECT session_id, origin, started_at, pending_prompt FROM active_runs ORDER BY started_at, session_id")
			.all() as { session_id: string; origin: string; started_at: number; pending_prompt: string | null }[];
		return rows.map((r) => ({
			sessionId: r.session_id,
			origin: r.origin === "peer" || r.origin === "schedule" || r.origin === "goal" ? r.origin : "user",
			startedAt: r.started_at,
			pendingPrompt: r.pending_prompt ? parseJson<AgentMessage | null>(r.pending_prompt, null) : null,
		}));
	}

	// ── messages ────────────────────────────────────────────────────────────

	appendMessage(sessionId: string, seq: number, message: AgentMessage): void {
		this.appendMessageTx(sessionId, seq, historyMessage(message));
		// Expect exactly one revision bump per committed append. Any other edit (including
		// a replacement at the same seq) will miss the revision check on the next read.
		for (const cache of [this.usageCache, this.historyCache]) {
			const prefix = cache.get(sessionId);
			if (!prefix) continue;
			if (this.db.inTransaction || seq <= prefix.through) cache.delete(sessionId);
			else prefix.revision++;
		}
	}

	replaceMessage(sessionId: string, seq: number, message: AgentMessage): void {
		const unchanged = this.replaceMessageTx(sessionId, seq, historyMessage(message));
		const cached = this.usageCache.get(sessionId);
		// Advance one revision only, after commit. A skipped revision or a different connection's
		// write still invalidates the prefix on the next read. Context and bytes always change.
		if (cached && unchanged && !this.db.inTransaction) cached.revision++;
		else this.usageCache.delete(sessionId);
	}

	/** Only committed, per-session scalars: no messages, live state, model metadata or whole responses.
	 * history_revision covers our writes; data_version also catches commits by another SQLite connection. */
	detailMetrics(id: string, measure?: () => number | null): { usage: UsageTotals; tokens?: number | null } {
		if (this.db.inTransaction) return { usage: this.usage(id), tokens: measure?.() };
		const version = this.dataVersion();
		const revision = this.historyRevision(id);
		let cached = this.detailCache.get(id);
		if (!cached || cached.revision !== revision || cached.version !== version) {
			cached = { revision, version, usage: this.usage(id) };
			this.detailCache.delete(id);
			if (this.detailCache.size >= 128) this.detailCache.delete(this.detailCache.keys().next().value!);
			this.detailCache.set(id, cached);
		}
		if (measure && cached.tokens === undefined) cached.tokens = measure();
		return { usage: { ...cached.usage }, tokens: cached.tokens };
	}

	private dataVersion(): number {
		return (this.db.query("PRAGMA data_version").get() as { data_version: number }).data_version;
	}

	historyRevision(sessionId: string): number {
		const row = this.stmtHistoryRevision.get({ id: sessionId }) as { r: number } | null;
		return row && typeof row.r === "number" ? row.r : 0;
	}

	bumpHistoryRevision(sessionId: string): void {
		this.stmtBumpHistoryRevision.run({ id: sessionId });
	}

	/** Retrying or recalling reuses message numbers. Keep transcript markers before the replacement. */
	private replacedTail(sessionId: string): void {
		const seq = this.nextSeq(sessionId);
		this.db.query("UPDATE session_settings_changes SET seq = ? WHERE session_id = ? AND seq > ?").run(seq, sessionId, seq);
		this.db.query("UPDATE session_workdir_changes SET seq = ? WHERE session_id = ? AND seq > ?").run(seq, sessionId, seq);
		this.stmtBumpHistoryRevision.run({ id: sessionId });
	}

	deleteLastMessage(sessionId: string): void {
		this.db.transaction(() => {
			const res = this.stmtDeleteLastMessage.run({ sid: sessionId });
			if (res.changes > 0) this.replacedTail(sessionId);
		})();
	}

	get database(): Database {
		return this.db;
	}

	deleteMessagesFrom(sessionId: string, fromSeq: number): void {
		this.db.transaction(() => {
			const res = this.stmtDeleteMessagesFrom.run({ sid: sessionId, fromSeq });
			if (res.changes > 0) this.replacedTail(sessionId);
		})();
	}

	/** Transactionally truncate messages and compactions from `fromSeq` onwards (used by `files_and_chat` rewind). */
	truncateFrom(sessionId: string, fromSeq: number): void {
		const tx = this.db.transaction(() => {
			this.stmtDeleteMessagesFrom.run({ sid: sessionId, fromSeq });
			this.stmtDeleteCompactionsFrom.run({ sid: sessionId, fromSeq });
			// A change exactly at the boundary happened before the first removed prompt.
			this.db.query("DELETE FROM session_settings_changes WHERE session_id = ? AND seq > ?").run(sessionId, fromSeq);
			this.db.query("DELETE FROM session_workdir_changes WHERE session_id = ? AND seq > ?").run(sessionId, fromSeq);
			this.stmtTouch.run({ id: sessionId, t: Date.now() });
			this.stmtBumpHistoryRevision.run({ id: sessionId });
		});
		tx();
	}

	lastUserSeq(sessionId: string): number | undefined {
		const row = this.stmtLastUserSeq.get({ sid: sessionId }) as { s: number | null } | null;
		return row && typeof row.s === "number" ? row.s : undefined;
	}

	matchesFork(source: string, fork: string, through: number): boolean {
		// parent_id alone also describes peers and handoffs; require the actual copied prefix.
		return !!this.messageRoleAt(source, through) && !this.db.query(`SELECT 1 FROM messages m
			LEFT JOIN messages f ON f.session_id = ? AND f.seq = m.seq
			WHERE m.session_id = ? AND m.seq <= ? AND (f.seq IS NULL OR f.data != m.data) LIMIT 1`).get(fork, source, through);
	}

	messageRoleAt(sessionId: string, seq: number): string | null {
		const row = this.stmtMessageRoleAt.get({ sid: sessionId, seq }) as { role: string } | null;
		return row ? row.role : null;
	}

	nextSeq(sessionId: string): number {
		const row = this.stmtNextSeq.get({ sid: sessionId }) as { n: number };
		return row.n;
	}

	userMessageCount(sessionId: string): number {
		const row = this.stmtUserMessageCount.get({ sid: sessionId }) as { n: number };
		return row.n;
	}

	firstUserMessage(sessionId: string): StoredMessage | undefined {
		const row = this.stmtFirstUserMessage.get({ sid: sessionId }) as MessageRow | null;
		return row ? toStored(row) : undefined;
	}

	/** Up to `limit` newest user messages, returned oldest-first. */
	recentUserMessages(sessionId: string, limit: number): StoredMessage[] {
		const rows = this.stmtRecentUserMessages.all({ sid: sessionId, n: limit }) as MessageRow[];
		return rows.reverse().map(toStored);
	}

	describeState(sessionId: string): SessionDescribeState {
		const row = this.stmtDescribeStateGet.get({ sid: sessionId }) as { title_auto: number; purpose_auto: number; last_user_count: number } | null;
		if (!row) return { titleAuto: false, purposeAuto: false, lastUserCount: 0 };
		return { titleAuto: row.title_auto === 1, purposeAuto: row.purpose_auto === 1, lastUserCount: row.last_user_count };
	}

	setDescribeState(sessionId: string, state: SessionDescribeState): void {
		this.stmtDescribeStateSet.run({
			sid: sessionId,
			titleAuto: state.titleAuto ? 1 : 0,
			purposeAuto: state.purposeAuto ? 1 : 0,
			lastUserCount: Math.max(0, Math.floor(state.lastUserCount)),
		});
	}

	/** Newest first, for transcript indexes that never display tool output. */
	chatRows(sid: string, before: number | undefined, n: number, users: boolean): StoredMessage[] {
		const rows = this.stmtChatRows.all({ sid, before: before ?? Number.MAX_SAFE_INTEGER, n, users: users ? 1 : 0 }) as MessageRow[];
		return rows.map(toStored);
	}

	messages(sessionId: string, opts: { after?: number; limit?: number; tail?: number; before?: number; wholeTurn?: boolean; deferToolText?: boolean } = {}): StoredMessage[] {
		const decode = (row: MessageRow): StoredMessage => {
			const stored = toStored(row);
			if (!opts.deferToolText || row.role !== "toolResult") return stored;
			if (row.bytes) return { ...stored, deferredTextBytes: row.bytes };
			const preview = toolPreview(stored.message);
			return preview ? { ...stored, deferredTextBytes: preview.bytes, message: preview.message } : stored;
		};
		// `tail`: only the newest N (with seq below `before`), oldest first. Opening a long conversation needs just the end of it.
		if (opts.tail) {
			const after = opts.after ?? -1;
			const rows = (opts.deferToolText ? this.stmtPreviewTail : this.stmtMessagesTail)
				.all({ sid: sessionId, after, before: opts.before ?? Number.MAX_SAFE_INTEGER, n: opts.tail })
				.reverse() as MessageRow[];
			// `wholeTurn`: a page that starts inside a reply reaches back to the prompt it answers, so the client never
			// shows (and totals) half a reply that grows once the next page arrives. Capped for runaway agent loops.
			const first = rows[0];
			if (opts.wholeTurn && first && first.role !== "user" && first.seq > after + 1) {
				const prompt = this.stmtMessagesPrevUser.get({ sid: sessionId, after, first: first.seq }) as { s: number | null };
				const from = Math.max(prompt.s ?? after + 1, first.seq - TURN_REACH_MAX);
				const lead = (opts.deferToolText ? this.stmtPreviewLead : this.stmtMessagesLead).all({ sid: sessionId, from, first: first.seq }) as MessageRow[];
				rows.unshift(...lead);
			}
			return rows.map(decode);
		}
		return this.stmtMessagesAll
			.all({ sid: sessionId, after: opts.after ?? -1, limit: opts.limit ?? -1 })
			.map((r) => decode(r as MessageRow));
	}

	/** Original native tool cards hidden by compaction, without loading unrelated archived outputs. */
	archivedCalls(sessionId: string, ids: string[]): StoredMessage[] {
		const compacted = this.latestCompaction(sessionId);
		if (!compacted || !ids.length) return [];
		return this.db.query(`WITH ids(id) AS (SELECT value FROM json_each($ids))
			SELECT m.seq, m.role, m.data, m.created_at FROM messages m ${previewJoin} WHERE m.session_id = $sid AND m.seq <= $upto AND (
				(m.role = 'toolResult' AND json_extract(COALESCE(p.data, m.data), '$.toolCallId') IN ids) OR
				(m.role = 'assistant' AND EXISTS (SELECT 1 FROM json_each(m.data, '$.content') b
					WHERE b.type = 'object' AND json_extract(b.value, '$.type') = 'toolCall' AND json_extract(b.value, '$.id') IN ids)))
			ORDER BY m.seq`).all({ sid: sessionId, upto: compacted.uptoSeq, ids: JSON.stringify(ids) }).map(r => toStored(r as MessageRow));
	}

	/** Replay only load receipts since the last reset. Never materialize search output or guide bodies in JS. */
	loadedToolNames(sessionId: string, toolName: string): string[] {
		// Walk backwards so even a reset with no names stops replay before older rows.
		const rows = this.db.query(`SELECT json_type(data, '$.details.reset') = 'true' AS reset,
			CASE WHEN json_type(data, '$.details.loaded') = 'array' THEN json_extract(data, '$.details.loaded') END AS loaded
			FROM (${previewRows} AND m.role = 'toolResult') WHERE json_extract(data, '$.toolName') = $tool ORDER BY seq DESC`)
			.iterate({ sid: sessionId, tool: toolName }) as Iterable<{ reset: number | null; loaded: string | null }>;
		const names: string[] = [];
		for (const row of rows) {
			if (row.loaded) {
				const loaded: unknown[] = JSON.parse(row.loaded);
				for (const name of loaded.reverse()) if (typeof name === "string" && name) names.push(name);
			}
			if (row.reset) break;
		}
		return names.reverse();
	}

	/** Only the toolResult messages of one tool, filtered in SQL so other messages are never parsed. */
	toolResults(sessionId: string, toolName: string, afterSeq = -1): StoredMessage[] {
		return this.db
			.query(`SELECT m.seq, m.role, m.data, m.created_at FROM messages m ${previewJoin}
				WHERE m.session_id = $sid AND m.seq > $after AND m.role = 'toolResult'
				AND json_extract(COALESCE(p.data, m.data), '$.toolName') = $tool ORDER BY m.seq`)
			.all({ sid: sessionId, after: afterSeq, tool: toolName })
			.map((r) => toStored(r as MessageRow));
	}

	/**
	 * String entries of `details.<field>` arrays of the toolResults of the given tools after `afterSeq`, read in SQL so
	 * result bodies are never loaded (delivery receipts of MCP guides and instructions).
	 */
	toolResultDetailStrings(sessionId: string, toolNames: readonly string[], fields: readonly string[], afterSeq: number): string[] {
		const keys = fields.filter(field => /^[a-z]+$/i.test(field));
		if (!keys.length || !toolNames.length) return [];
		// Expand fields only after matching the tool. Preserve the caller's field order,
		// including repeated keys, without rescanning the transcript for each key.
		const rows = this.db.query(`SELECT j.value AS v FROM (${previewRows} AND m.seq > $after AND m.role = 'toolResult') r
			CROSS JOIN json_each($fields) f CROSS JOIN json_each(r.data, '$.details.' || f.value) j
			WHERE json_extract(r.data, '$.toolName') IN (SELECT value FROM json_each($tools))
			AND json_type(r.data, '$.details.' || f.value) = 'array' AND j.type = 'text' AND j.value <> ''
			ORDER BY f.key, r.seq, j.key`)
			.all({ sid: sessionId, after: afterSeq, tools: JSON.stringify(toolNames), fields: JSON.stringify(keys) }) as { v: string }[];
		return rows.map(r => r.v);
	}

	/** The newest `n` messages, oldest first (reads only those rows, not the whole transcript). */
	/** Indexed tail probes only. A read/unread acknowledgement is not a run outcome. */
	failedTails(id?: string): string[] {
		const rows = this.db.query(`SELECT s.id FROM sessions s
			WHERE s.closed = 0 ${id === undefined ? "" : "AND s.id = ?"}
			AND (SELECT CASE WHEN m.role = 'assistant' THEN json_extract(m.data, '$.stopReason') END
				FROM messages m WHERE m.session_id = s.id ORDER BY m.seq DESC LIMIT 1) = 'error'
			AND (SELECT e.type = 'run_finished' AND json_extract(e.data, '$.status') = 'error'
				AND coalesce(json_extract(e.data, '$.cause'), '') IN ('', 'shutdown', 'restart')
				AND json_extract(e.data, '$.origin') IN ('user', 'goal')
				FROM events e WHERE e.session_id = s.id AND e.type IN ('run_started','run_finished','session_rewound')
				ORDER BY e.id DESC LIMIT 1)`).all(...(id === undefined ? [] : [id])) as { id: string }[];
		return rows.map(row => row.id);
	}

	/** A context-only CLI cannot safely run another budgeted prompt, even after eviction. */
	lastCliTurnUnmetered(sessionId: string): boolean {
		const row = this.db.query(`SELECT json_extract(data, '$.usage.input') AS input, json_extract(data, '$.usage.output') AS output,
			json_extract(data, '$.usage.cacheRead') AS reads, json_extract(data, '$.usage.cacheWrite') AS writes
			FROM messages WHERE session_id = ? AND role = 'assistant' AND json_extract(data, '$.api') = 'acp'
			AND json_extract(data, '$.stopReason') <> 'toolUse' ORDER BY seq DESC LIMIT 1`).get(sessionId) as Record<string, number> | null;
		return !!row && !Object.values(row).some(n => n > 0);
	}

	lastMessages(sessionId: string, n: number): StoredMessage[] {
		return this.stmtLastMessages
			.all({ sid: sessionId, n })
			.reverse()
			.map((r) => toStored(r as MessageRow));
	}

	/** Skip tool results in SQL. A tool-only assistant turn may still need to be skipped by the reader. */
	*recentDialogue(id: string): Generator<StoredMessage> {
		// A caller normally returns after the first row. Breaking out of iterate() can leave
		// a read transaction open on this connection and prevent WAL checkpoints.
		const latest = this.db.query("SELECT seq, role, data, created_at FROM messages WHERE session_id = ? AND seq < ? AND role IN ('user', 'assistant') ORDER BY seq DESC LIMIT 1");
		let before = Number.MAX_SAFE_INTEGER;
		while (true) {
			const row = latest.get(id, before) as MessageRow | null;
			if (!row) return;
			before = row.seq;
			yield toStored(row);
		}
	}

	// ── compaction ──────────────────────────────────────────────────────────

	latestCompaction(sessionId: string): CompactionRecord | undefined {
		const row = this.stmtLatestCompaction.get({ sid: sessionId }) as
			{ upto_seq: number; summary: string; tokens_before: number; created_at: number } | null;
		return row ? { uptoSeq: row.upto_seq, summary: row.summary, tokensBefore: row.tokens_before, createdAt: row.created_at } : undefined;
	}

	/** `usageRows`: rows of `addCompactionUsage()` that were spent on this very summary. Their usage moves to it. */
	addCompaction(sessionId: string, c: { uptoSeq: number; summary: string; tokensBefore: number; usage: Record<string, number> | null; usageRows?: number[] }): void {
		this.db.transaction(() => {
			let usage = c.usage;
			for (const id of c.usageRows ?? []) {
				const row = this.db.query("DELETE FROM session_compactions WHERE id = $id AND session_id = $sid RETURNING usage").get({ id, sid: sessionId }) as { usage: string } | null;
				if (!row) continue;
				const spent = parseJson<Record<string, number>>(row.usage, {});
				usage = Object.fromEntries(Object.entries(spent).map(([k, n]) => [k, n + (usage?.[k] ?? 0)]));
			}
			this.db.query("INSERT INTO session_compactions (session_id, upto_seq, summary, tokens_before, usage, created_at) VALUES ($sid, $upto, $summary, $before, $usage, $t)")
				.run({ sid: sessionId, upto: c.uptoSeq, summary: c.summary, before: c.tokensBefore, usage: usage ? JSON.stringify(usage) : null, t: Date.now() });
			// Messages at or before uptoSeq are never sent back to the model and UI fetches with omitToolImages=true;
			// strip bulky inline base64 toolResult images now while keeping text and user images intact.
			this.stripToolImages(sessionId, c.uptoSeq);
			this.stmtBumpHistoryRevision.run({ id: sessionId });
		})();
	}

	/**
	 * Counts tokens spent on a summary apart from the compaction it was for (it may never be applied). The row repeats the
	 * latest compaction, so every reader, older servers included, still sees that one as the latest and a rewind removes
	 * both together. With no compaction yet it holds nothing (`upto_seq` -1) and `latestCompaction()` skips it.
	 * The history is unchanged, so its revision is too; the cached totals are dropped instead. Returns the row's id.
	 */
	addCompactionUsage(sessionId: string, usage: Record<string, number>): number | undefined {
		const row = this.db.transaction(() => {
			if (!this.get(sessionId)) return; // deleted while the summary was being written
			const last = this.latestCompaction(sessionId);
			return Number(this.db.query("INSERT INTO session_compactions (session_id, upto_seq, summary, tokens_before, usage, created_at) VALUES ($sid, $upto, $summary, $before, $usage, $t)")
				.run({ sid: sessionId, upto: last?.uptoSeq ?? -1, summary: last?.summary ?? "", before: last?.tokensBefore ?? 0, usage: JSON.stringify(usage), t: last?.createdAt ?? 0 }).lastInsertRowid);
		})();
		this.usageCache.delete(sessionId);
		this.detailCache.delete(sessionId);
		return row;
	}

	/**
	 * Replaces inline base64 image blocks in `toolResult` messages up to `upToSeq` (inclusive) with a short
	 * text placeholder. Text blocks, tool metadata, and `user` images are left untouched. Returns rows updated.
	 */
	stripToolImages(sessionId: string, upToSeq: number): number {
		if (upToSeq < 0) return 0;
		const rows = this.db.query(
			`SELECT seq, data FROM messages
			 WHERE session_id = $sid AND role = 'toolResult' AND seq <= $upto AND instr(data, '"type":"image"') > 0
			 ORDER BY seq`,
		).all({ sid: sessionId, upto: upToSeq }) as { seq: number; data: string }[];
		if (!rows.length) return 0;
		const update = this.db.query("UPDATE messages SET data = $data WHERE session_id = $sid AND seq = $seq");
		let updated = 0;
		for (const row of rows) {
			let parsed: unknown;
			try { parsed = JSON.parse(row.data); } catch { continue; }
			const stripped = replaceToolMessageImages(parsed);
			if (stripped === parsed) continue;
			update.run({ sid: sessionId, seq: row.seq, data: JSON.stringify(stripped) });
			this.detailCache.delete(sessionId);
			this.historyCache.delete(sessionId);
			updated++;
		}
		return updated;
	}

	private imageCursor?: { cutoff: number; sid: string; seq: number };

	/** Only expired closed tool outputs lose inline images. Resume after the last committed row,
	 * rechecking session eligibility each slice so reopening a chat stops cleanup immediately. */
	pruneClosedToolImages(cutoff: number, { limit = 100, budgetMs = 40, maxRows = 512 } = {}) {
		if (limit <= 0 || maxRows <= 0) return { updated: 0, more: false };
		const start = Date.now();
		const cursor = this.imageCursor?.cutoff === cutoff ? this.imageCursor : { cutoff, sid: "", seq: -1 };
		// Page keys only: even a handful of screenshots can be tens of MiB. Avoid scanning
		// every payload in SQL before the time budget can be checked.
		const keys = this.db.query(`SELECT m.session_id AS sid, m.seq FROM messages m INDEXED BY idx_messages_session_role_seq
			CROSS JOIN sessions s ON s.id = m.session_id
			WHERE (m.session_id, m.role, m.seq) > ($sid, 'toolResult', $seq) AND m.role = 'toolResult'
			AND s.closed = 1 AND s.updated_at < $cutoff ORDER BY m.session_id, m.role, m.seq LIMIT $page`);
		const read = this.db.query(`SELECT data FROM messages WHERE session_id = $sid AND seq = $seq
			AND instr(data, '"type":"image"') > 0`);
		const update = this.db.query("UPDATE messages SET data = $data WHERE session_id = $sid AND seq = $seq");
		let next: typeof this.imageCursor;
		let updated = 0;
		this.db.transaction(() => {
			const rows = keys.all({ ...cursor, page: maxRows + 1 }) as { sid: string; seq: number }[];
			for (const [i, row] of rows.entries()) {
				if (i >= maxRows || updated >= limit || (i > 0 && budgetMs > 0 && Date.now() - start >= budgetMs)) {
					next = { cutoff, ...rows[i - 1]! };
					break;
				}
				const hit = read.get(row) as { data: string } | null;
				if (!hit) continue;
				let parsed: unknown;
				try { parsed = JSON.parse(hit.data); } catch { continue; }
				const stripped = replaceToolMessageImages(parsed);
				if (stripped === parsed) continue;
				update.run({ ...row, data: JSON.stringify(stripped) });
				this.detailCache.delete(row.sid);
				this.historyCache.delete(row.sid);
				updated++;
			}
		})();
		this.imageCursor = next;
		return { updated, more: next !== undefined };
	}

	/** One pass: reads are historical, loader receipts are active only after the cut, and bytes include the summary.
	 * Keep only bounded metadata. A cache hit never reuses a mutable array exposed to the caller. */
	contextHistory(id: string, cwd: string, breakdown: boolean): { readFiles: ReadFileTrace[]; historyBytes?: number; builtins: Set<string> } {
		const committed = !this.db.inTransaction;
		return this.db.transaction(() => {
			const version = this.dataVersion(), revision = this.historyRevision(id);
			const cached = committed ? this.historyCache.get(id) : undefined;
			const prefix = cached?.revision === revision && cached.version === version && cached.cwd === cwd && (!breakdown || cached.bytes !== undefined) ? cached : undefined;
			const through = this.nextSeq(id) - 1;
			const files: ReadFileTrace[] = prefix ? JSON.parse(prefix.files) : [];
			const builtins = new Set(prefix?.builtins);
			if (prefix?.through === through) return { readFiles: files, historyBytes: breakdown ? prefix.bytes : undefined, builtins };

			const measure = breakdown || prefix?.bytes !== undefined;
			const compacted = this.latestCompaction(id);
			const boundary = compacted?.uptoSeq ?? -1;
			const upto = measure ? boundary : through;
			let bytes = prefix?.bytes ?? (measure && compacted?.summary ? measureHistoryBytes([summaryMessage(compacted.summary)]) : 0);
			const rows = this.db.query(`${previewRows} AND m.seq > $after
				AND (m.seq > $upto OR (m.role = 'toolResult' AND json_extract(COALESCE(p.data, m.data), '$.toolName') IN ('read', $loader))) ORDER BY m.seq`)
				.iterate({ sid: id, after: prefix?.through ?? -1, upto, loader: BUILTIN_LOAD });
			function* reads() {
				for (const row of rows as Iterable<MessageRow>) {
					// A preview represents exactly one text block. Its stored UTF-8 size
					// counts toward the active suffix, never toward the compacted prefix.
					const stored = toStored(row);
					if (stored.seq > upto) bytes += row.bytes ?? measureHistoryBytes([stored.message]);
					if (stored.seq > boundary) collectBuiltinReceipt(builtins, stored.message);
					if (stored.role === "toolResult") yield stored;
				}
			}
			const readFiles = aggregateReadFiles(cwd, reads(), files);
			if (committed) {
				this.historyCache.delete(id);
				const encoded = JSON.stringify(readFiles);
				if (Buffer.byteLength(encoded) <= 64 * 1024) {
					if (this.historyCache.size >= 32) this.historyCache.delete(this.historyCache.keys().next().value!);
					this.historyCache.set(id, { revision, version, through, cwd, files: encoded, builtins: [...builtins], bytes: measure ? bytes : undefined });
				}
			}
			return { readFiles, historyBytes: breakdown ? bytes : undefined, builtins };
		})();
	}

	/** What the model sees: the latest summary (if any) followed by the messages after it. */
	projection(sessionId: string): { summary: string | null; messages: StoredMessage[] } {
		const c = this.latestCompaction(sessionId);
		return { summary: c?.summary ?? null, messages: this.messages(sessionId, { after: c?.uptoSeq ?? -1 }) };
	}

	/** Text of the newest assistant message that has any (a turn that ends in a tool call has none). */
	latestAssistantText(sessionId: string): string {
		const rows = this.stmtLatestAssistantText.all({ sid: sessionId }) as { data: string }[];
		for (const r of rows) {
			try {
				const m = JSON.parse(r.data) as { content?: { type: string; text?: string }[] };
				const text = (m.content ?? []).filter((c) => c.type === "text" && c.text).map((c) => c.text).join(" ").trim();
				if (text) return text;
			} catch { /* a damaged row is skipped, not fatal */ }
		}
		return "";
	}

	/**
	 * Copy messages with seq <= upToSeq (all when omitted) into another session. A copy of a part leaves out what was
	 * spent on summaries apart from a compaction (the later rows that repeat one): it may be for the part left behind.
	 */
	copyMessages(fromId: string, toId: string, upToSeq?: number): number {
		this.usageCache.delete(toId);
		return this.db.transaction(() => {
			this.db.query(`INSERT INTO session_contexts (session_id, data)
				SELECT $to, data FROM session_contexts WHERE session_id = $from`)
				.run({ from: fromId, to: toId });
			this.db.query(`INSERT INTO session_compactions (session_id, upto_seq, summary, tokens_before, usage, created_at)
				SELECT $to, upto_seq, summary, tokens_before, usage, created_at FROM session_compactions WHERE session_id = $from AND upto_seq <= $upTo
				${upToSeq === undefined ? "" : "AND upto_seq >= 0 AND id IN (SELECT MIN(id) FROM session_compactions WHERE session_id = $from GROUP BY upto_seq, created_at, summary)"} ORDER BY id`)
				.run({ from: fromId, to: toId, upTo: upToSeq ?? Number.MAX_SAFE_INTEGER });
			this.db.query(`INSERT INTO session_settings_changes (session_id, seq, changes, created_at)
				SELECT ?, seq, changes, created_at FROM session_settings_changes WHERE session_id = ? AND seq <= ? ORDER BY id`)
				.run(toId, fromId, upToSeq ?? Number.MAX_SAFE_INTEGER);
			this.db.query(`INSERT INTO session_workdir_changes (session_id, seq, from_dir, to_dir, back, created_at, actor, peer_id, peer_name, home)
				SELECT ?, seq, from_dir, to_dir, back, created_at, actor, peer_id, peer_name, home FROM session_workdir_changes WHERE session_id = ? AND seq <= ? ORDER BY id`)
				.run(toId, fromId, upToSeq ?? Number.MAX_SAFE_INTEGER);
			const count = this.db
				.query(
					`INSERT INTO messages (session_id, seq, role, data, created_at)
					 SELECT $to, seq, role, data, created_at FROM messages WHERE session_id = $from AND seq <= $upTo`,
				)
				.run({ from: fromId, to: toId, upTo: upToSeq ?? Number.MAX_SAFE_INTEGER }).changes;
			this.bumpHistoryRevision(toId);
			return count;
		})();
	}

	/** Goals read this after every assistant message. Sum only the appended suffix on the normal path. */
	usage(sessionId: string): UsageTotals {
		// Never cache an uncommitted snapshot, which could survive an outer rollback.
		if (this.db.inTransaction) return this.sumUsage(sessionId, -1);
		const version = this.dataVersion();
		const revision = this.historyRevision(sessionId);
		const cached = this.usageCache.get(sessionId);
		const prefix = cached?.revision === revision && cached.version === version ? cached : undefined;
		const through = this.nextSeq(sessionId) - 1;
		if (prefix?.through === through) return { ...prefix.totals };
		const totals = this.sumUsage(sessionId, prefix?.through ?? -1, prefix?.totals);
		if (cached) this.usageCache.delete(sessionId);
		if (this.usageCache.size >= 128) this.usageCache.delete(this.usageCache.keys().next().value!);
		this.usageCache.set(sessionId, { revision, version, through, totals });
		return { ...totals };
	}

	private sumUsage(sessionId: string, after: number, prefix?: UsageTotals): UsageTotals {
		const params = { sid: sessionId, after };
		const main = this.stmtUsageMain.get(params) as UsageTotals;
		// A new or removed summary bumps the revision without an append, forcing a full read.
		const base = prefix ?? this.stmtUsageSummaries.get({ sid: sessionId }) as UsageTotals;
		const subagents = this.stmtUsageSubagents.get(params) as Omit<UsageTotals, "turns">;
		return {
			input: main.input + base.input + subagents.input,
			output: main.output + base.output + subagents.output,
			cacheRead: main.cacheRead + base.cacheRead + subagents.cacheRead,
			cacheWrite: main.cacheWrite + base.cacheWrite + subagents.cacheWrite,
			totalTokens: main.totalTokens + base.totalTokens + subagents.totalTokens,
			cost: main.cost + base.cost + subagents.cost,
			turns: main.turns + (prefix?.turns ?? 0),
		};
	}
}

/** A JSON column (SQLite's json_extract gives arrays and objects back as text). */
function jsonColumn(v: unknown): unknown {
	if (typeof v !== "string") return v;
	try { return JSON.parse(v); } catch { return undefined; }
}

/** One `delegate` call (see `SessionStore.delegateCalls`). `doneAt` null = no result yet: running, or cut off by a restart. */
export interface DelegateCall {
	sessionId: string;
	callId: string;
	role: string;
	/** The `model` argument the agent passed, if any (the policy may have refused it). */
	asked: string | null;
	at: number;
	doneAt: number | null;
	error: boolean;
	/** provider/model it ran on, from the result; null while running or when it failed before starting. */
	model: string | null;
	turns: number | null;
	tokens: number | null;
}

export interface CompactionRecord { uptoSeq: number; summary: string; tokensBefore: number; createdAt: number }

export interface ActiveRunRecord {
	sessionId: string;
	origin: RunOrigin;
	startedAt: number;
	pendingPrompt: AgentMessage | null;
}
