import type { PeerNetworkRequest, PeerRejection } from "./extensions/types.ts";
import { badRequest, conflict, notFound } from "./errors.ts";
import { branchOf } from "./git-info.ts";
import { workDirOf } from "./work-tree.ts";
import { groupHandle, mentioned, nameKey, nextMemberName, sameName, SESSION_NAME_RE } from "./member-names.ts";
import { INBOX_OPEN } from "./peer-inbox.ts";
import { groupTag, isLocalGroupTag, untagGroup } from "./shared/peer-handles.ts";
import type { QuestionAnswer, QuestionRequest } from "./questions.ts";
import type { RunOrigin } from "./session-types.ts";
import type { PeerEventData, PeerEventKind } from "./shared/events.ts";
import type { SessionPatch, SessionRecord, SessionStore, ThinkingLevel } from "./store.ts";

/**
 * Sessions talking to each other: every active session has an `@name`, an agent can message (`peer(action=send)`) and read
 * (`peer(action=read)`) another session or a whole tagged group, and `@name` / `@group` in a user message hands the agent a short
 * index of those sessions (never transcripts).
 */

// Tag only errors we create before dispatch, never arbitrary 404/409s from the host.
function rejected(peerRejection: PeerRejection, message: string) {
	return Object.assign(peerRejection === "missing" ? notFound(message) : conflict(message), { peerRejection });
}

export const HINT_OPEN = "<pipaya-hint>";
/** How many messages one run may send to other sessions; limits fan-out. */
export const MAX_SENDS_PER_RUN = 10;
const MAX_PEER_HOPS = 6;
export type PeerSendOptions = { mode?: "steer" | "follow_up"; notify?: boolean; wake?: boolean };
const MESSAGE_CHARS = 600;
const TOTAL_CHARS = 6000;
const MAX_LISTED = 12;
const MAX_HINT_CHARS = 3000;
const SNIPPET_CHARS = 100;
export const READ_NOTE =
	"This is only an index. Do not guess what they did: read a session with peer(action=read) (a few messages) only when you need its words, and prefer git (branch, log, diff in its directory) for the work itself. Use peer(action=send) to give a session work (to a whole tagged group, pass the displayed group tag as `to` once).";

/** Wording of what a peer message looks like to the receiving session (`peer(action=send)`). */
export const PEER_MESSAGE_TEMPLATE = "[from @${sender}, another session on this server; answer with peer(action=send) to @${sender} only if a reply is needed]\n${message}";
/** Fills the template in one pass, so a `${sender}` or `${message}` typed inside the message itself is never expanded. */
export const peerMessage = (self: string | undefined, message: string): string =>
	PEER_MESSAGE_TEMPLATE.replace(/\$\{(sender|message)\}/g, (_, key: string) => (key === "sender" ? String(self) : message));

export interface Brief { name: string; purpose: string; cwd: string; branch: string | null; running: boolean; last: string }
export interface GroupRef { name: string; sessionIds: string[] }

/** Group changes a session may make (the app wires them to the group manager). Each returns a one-line result. */
export interface GroupOps {
	create(name: string | undefined, sessionIds: string[]): string;
	add(group: string, sessionIds: string[]): string;
	remove(group: string, sessionIds: string[]): string;
	dissolve(group: string): string;
}

export interface PeerCreateInput {
	message: string;
	title?: string;
	cwd?: string;
	provider?: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	purpose?: string;
	notify?: boolean;
}

export type ManageAction = "close" | "resume" | "delete" | "cancel_queued" | "rename" | "set";
export interface ManageArgs { mode?: "steer" | "follow_up"; text?: string; newName?: string; purpose?: string; provider?: string; model?: string; thinkingLevel?: ThinkingLevel }

const oneLine = (s: string, max: number) => {
	const flat = s.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** Newest lines first until the total cap; long lines are cut. */
export function capLines(lines: string[]): string {
	const kept: string[] = [];
	let size = 0;
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]!.length > MESSAGE_CHARS ? `${lines[i]!.slice(0, MESSAGE_CHARS)}…` : lines[i]!;
		if (size + line.length > TOTAL_CHARS && kept.length) break;
		kept.unshift(line);
		size += line.length + 1;
	}
	const dropped = lines.length - kept.length;
	return `${dropped > 0 ? `[${dropped} older message(s) left out; ask for fewer/more with count]\n` : ""}${kept.join("\n")}`;
}

export function briefLine(b: Brief): string {
	const parts = [`@${b.name}${b.purpose ? ` (${oneLine(b.purpose, 60)})` : ""}`, b.running ? "working" : "idle"];
	if (b.branch) parts.push(`branch ${b.branch}`);
	parts.push(b.cwd);
	if (b.last) parts.push(`last: "${oneLine(b.last, SNIPPET_CHARS)}"`);
	return parts.join(" · ");
}

export function groupHint(groups: readonly { handle: string; members: readonly Brief[] }[]): string {
	const blocks = groups.map((g) => {
		const shown = g.members.slice(0, MAX_LISTED);
		const more = g.members.length - shown.length;
		const lines = shown.map((m) => `- ${briefLine(m)}`);
		if (more > 0) lines.push(`- (+${more} more; peer(action=read) by name if needed)`);
		return `Group @${g.handle} (${g.members.length} sessions):\n${lines.join("\n")}`;
	});
	let body = blocks.join("\n");
	if (body.length > MAX_HINT_CHARS) body = `${body.slice(0, MAX_HINT_CHARS)}\n[index cut]`;
	return `${HINT_OPEN}The user tagged ${groups.length === 1 ? "a group" : "groups"} of sessions on this server (they run independently).\n${body}\n${READ_NOTE}</pipaya-hint>`;
}

export function memberBriefHint(members: readonly Brief[]): string {
	return `${HINT_OPEN}The user mentioned other sessions (agents) on this server:\n${members.slice(0, MAX_LISTED).map((m) => `- ${briefLine(m)}`).join("\n")}\n${READ_NOTE}</pipaya-hint>`;
}

/** What `PeerService` needs from the session layer. */
export interface PeerHost {
	store: SessionStore;
	groups(): GroupRef[];
	isRunning(id: string): boolean;
	/** Queue a user message: `auto` picks `follow_up` (or `busyMode`) if running at delivery time, otherwise `prompt`. */
	deliver(
		id: string,
		text: string,
		mode: "prompt" | "steer" | "follow_up" | "auto",
		busyMode?: "steer" | "follow_up",
		onAccepted?: () => void,
		questionNotice?: QuestionRequest,
		hops?: number,
	): Promise<{ accepted: "prompt" | "steer" | "follow_up"; deferred?: boolean } | void>;
	post?(id: string, text: string): void;
	/** Change a session's name and tell the clients. */
	rename(id: string, name: string): void;
	/** Stop a session's current run; false when there was nothing to stop. */
	abort(id: string): boolean | Promise<boolean>;
	/** Calls `fn` whenever any session's run ends. */
	onRunFinished(fn: (id: string, result: { status?: string; error?: string | null }) => void): void;
	/** Calls `fn` whenever a session asks its user (ask_user) and waits. */
	onQuestion(fn: (id: string, q: QuestionRequest) => void): void;
	/** Optional: calls `fn` whenever a pending question is resolved, so `reported` can be pruned immediately. */
	onQuestionResolved?(fn: (id: string, toolCallId: string) => void): void;
	/** Retract queued question notices, optionally only for the resolved tool call. */
	retractQuestions?(id: string, toolCallId?: string): void;
	/** Questions a session is waiting on. */
	questions(id: string): QuestionRequest[];
	/** Answer a waiting question; false when nothing matched or the answer is invalid. */
	answer(id: string, toolCallId: string, a: QuestionAnswer): "ok" | "not_found" | "invalid";
	/** A new session; `send` starts its first run. */
	create(input: { title?: string; cwd?: string; provider?: string; model?: string; thinkingLevel?: ThinkingLevel }, parentId: string | null): Promise<SessionRecord>;
	/** Close (stops its work) / resume / delete a session. */
	update(id: string, patch: SessionPatch): void;
	remove(id: string): void;
	/** Drop one not-yet-delivered steer/follow_up message. */
	cancelQueued(id: string, mode: "steer" | "follow_up", text: string): boolean;
	/** Texts still waiting in a session's queues, optionally filtered by the target's effective queue mode. */
	queued(id: string, mode?: "steer" | "follow_up"): { mode: "steer" | "follow_up"; text: string }[];
	groupOps: GroupOps;
	/** Optional: live ephemeral signal emitted after a peer handoff succeeds. */
	onPeerEvent?(ev: PeerEventData): void;
}

export class PeerService {
	/** `peer(action=send)` calls in each session's current run. */
	private sends = new Map<string, number>();
	private passive = new Map<string, number>();
	private hops = new Map<string, number>();

	/** Advance on consumption, not enqueue: busy sessions may still be doing unrelated work. */
	received(id: string, hops: number): void {
		this.hops.set(id, hops);
	}

	private post(id: string, text: string): void {
		if (!this.host.post) throw conflict("peer inbox unavailable");
		this.host.post(id, text);
	}

	/** Sessions that `id` directly messaged via `peer(action=send)` during its current run; avoids duplicate normal-completion reports. */
	private repliedTo = new Map<string, Set<string>>();

	/** Questions already reported to a watcher (`sessionId:toolCallId`), so a restart or replay cannot report one twice. */
	private reported = new Map<string, QuestionRequest>();

	/** Backoff delays (ms) when a watcher transiently rejects delivery with 409 (e.g. mid-rewind). */
	private readonly tellRetryDelays = [50, 100, 200, 400, 800];

	/** Per-session async locks serializing `create` mutations for the same caller without blocking other sessions. */
	private createLocks = new Map<string, Promise<void>>();

	private withCreateLock<T>(selfId: string, fn: () => Promise<T> | T): Promise<T> {
		const prev = this.createLocks.get(selfId) ?? Promise.resolve();
		let release!: () => void;
		const next = new Promise<void>((resolve) => { release = resolve; });
		this.createLocks.set(selfId, next);
		return prev.then(fn).finally(() => {
			if (this.createLocks.get(selfId) === next) this.createLocks.delete(selfId);
			release();
		});
	}

	/** Watchers (who asked for `notify`) live in the database, so a restart does not lose them. They get one report per ended run. */
	constructor(private host: PeerHost) {
		host.onRunFinished((id, result) => this.finished(id, result));
		host.onQuestion((id, q) => this.asked(id, q));
		host.onQuestionResolved?.((id, toolCallId) => this.onQuestionResolved(id, toolCallId));
	}

	/** Removes a resolved question from `reported` so long-running servers do not accumulate stale keys. */
	onQuestionResolved(id: string, toolCallId: string): void {
		this.reported.delete(`${id}:${toolCallId}`);
		this.host.retractQuestions?.(id, toolCallId);
	}

	isQuestionNoticePending(q: QuestionRequest): boolean {
		const asker = this.host.store.get(q.sessionId);
		return !!asker && !asker.closed && this.reported.get(`${q.sessionId}:${q.toolCallId}`) === q
			&& this.host.questions(q.sessionId).includes(q);
	}

	private emitPeerEvent(ev: PeerEventData): void {
		try {
			this.host.onPeerEvent?.(ev);
		} catch {
			// A broken listener must never break peer delivery.
		}
	}

	private isTransientTellError(e: unknown): boolean {
		const err = e as { status?: number; message?: string } | null;
		if (err?.status !== 409) return false;
		return !String(err.message ?? "").toLowerCase().includes("closed");
	}

	private async tell(watcher: string, body: string, ev?: { from: string; kind: "report" | "question" }, questionNotice?: QuestionRequest): Promise<boolean> {
		const hops = (ev ? this.hops.get(ev.from) ?? 0 : 0) + 1;
		for (let attempt = 0; ; attempt++) {
			if (questionNotice && this.reported.get(`${questionNotice.sessionId}:${questionNotice.toolCallId}`) !== questionNotice) return false;
			let r: SessionRecord | undefined;
			try {
				r = this.host.store.get(watcher);
			} catch {
				return false;
			}
			if (!r || r.closed) return false;
			try {
				if (!questionNotice && hops > MAX_PEER_HOPS) {
					this.post(watcher, body);
					return true;
				}
				await this.host.deliver(watcher, body, "auto", undefined, undefined, questionNotice, hops);
				if (ev) this.emitPeerEvent({ from: ev.from, to: watcher, kind: ev.kind });
				return true;
			} catch (e) {
				if (!this.isTransientTellError(e) || attempt >= this.tellRetryDelays.length) return false;
				const delay = this.tellRetryDelays[attempt]!;
				await new Promise<void>((res) => {
					const t = setTimeout(res, delay);
					t.unref?.();
				});
			}
		}
	}

	/** A watched session asks its user something and waits: nobody would notice, so the watchers hear it now (and may answer with peer(action=answer)). */
	private asked(id: string, q: QuestionRequest): void {
		if (q.sessionChange) return; // no peer can approve this
		// Prune any stale reported keys for this session that are no longer waiting.
		const activeIds = new Set(this.host.questions(id).map((x) => `${id}:${x.toolCallId}`));
		const prefix = `${id}:`;
		for (const k of this.reported.keys()) {
			if (k.startsWith(prefix) && !activeIds.has(k) && k !== `${id}:${q.toolCallId}`) this.reported.delete(k);
		}
		const target = this.host.store.get(id);
		if (!target || target.closed) return;
		const watching = this.host.store.watchers(id);
		if (!watching.length) return;
		const key = `${id}:${q.toolCallId}`;
		if (this.reported.has(key)) return;
		this.reported.set(key, q);
		const name = target.name ?? "session";
		const items = q.items?.length ? q.items : [{ question: q.question, options: q.options, recommended: q.recommended, multiple: q.multiple, allowFreeText: q.allowFreeText }];
		const lines = items.map((it, i) => `${items.length > 1 ? `${i + 1}. ` : ""}${oneLine(it.question, 500)}${it.options?.length ? ` [options: ${it.options.join(" | ")}]` : ""}${it.recommended ? ` (recommended: ${it.recommended})` : ""}${it.multiple ? " (several may be picked: one per line)" : it.allowFreeText ? "" : " (pick one option)"}`);
		const body = `[from the server: @${name} is waiting for an answer and does nothing until it gets one. No reply to this message needed.]\n${lines.join("\n")}\nAnswer it with peer(action=answer) (name: ${name}) if you can decide with what you know; if it needs the user's judgment, ask the user instead.`;
		void Promise.all(watching.map((w) => this.tell(w, body, { from: id, kind: "question" }, q))).then((results) => {
			if (this.reported.get(key) === q && results.every((ok) => !ok)) this.reported.delete(key);
		});
	}

	/** A watched session ended its run: tell each watcher once. The report asks for no reply, so it cannot start a loop. */
	private finished(id: string, result: { status?: string; error?: string | null }): void {
		const watching = this.host.store.watchers(id);
		const replied = this.repliedTo.get(id);
		this.repliedTo.delete(id);
		if (!watching.length) return;
		this.host.store.unwatch(id);
		const target = this.host.store.get(id);
		if (!target || target.closed) return;
		const b = this.brief(id);
		const name = b?.name ?? target.name ?? "session";
		const ok = result.status === "ok" || !result.status;
		const state = ok ? "finished its run" : `ended its run (${result.status}${result.error ? `: ${oneLine(result.error, 200)}` : ""})`;
		const body = `[from the server: @${name} ${state}. This is a report you asked for; no reply needed.]${b?.branch ? `\nbranch: ${b.branch}` : ""}${b?.last ? `\nlast words: "${oneLine(b.last, 400)}"` : ""}\nUse peer(action=read) for more, peer(action=send) for follow-up work, peer(action=close) when it is done.`;
		for (const w of watching) {
			if (ok && replied?.has(w)) continue;
			void this.tell(w, body, { from: id, kind: "report" });
		}
	}

	/** True while `watcherId` still watches at least one open session that has not already sent a final direct reply to it this run. */
	private hasPendingWatches(watcherId: string): boolean {
		const targets = this.host.store.watching(watcherId);
		for (const targetId of targets) {
			if (!this.repliedTo.get(targetId)?.has(watcherId)) return true;
		}
		return false;
	}

	/** Called when a session runs a non-peer tool: any earlier peer(send) was a progress update, not its final reply. */
	noteWork(id: string): void {
		this.repliedTo.delete(id);
	}

	/**
	 * Sessions that passed work on to other sessions from a run the person asked for (or a scheduled one), and have not
	 * yet ended a run without passing more on. Kept in memory: a restart only costs one notification.
	 */
	private chains = new Set<string>();

	/**
	 * A run of `id` ends; returns the origin its `run_finished` should carry. A user run that passes work on (A → B)
	 * opens a chain; the peer runs that follow (B → A → B …) stay "peer" while they pass work on or still have watched
	 * workers running; the first peer run of that session which passes nothing on and has no pending watches left is the
	 * chain's result, which the person waits for, so it ends as "user" and notifies. Sessions whose user run passed
	 * nothing on (B) stay quiet. Call before the next run resets `sends`.
	 */
	settleRun(id: string, origin: RunOrigin, status: string): RunOrigin {
		if (status === "aborted") return origin; // a stopped run is silent anyway and decides nothing about the chain
		const sent = (this.sends.get(id) ?? 0) > (this.passive.get(id) ?? 0);
		const pending = this.hasPendingWatches(id);
		if (origin !== "peer") {
			if (sent || pending) this.chains.add(id);
			else this.chains.delete(id);
			return origin;
		}
		if (sent || pending || !this.chains.has(id)) return origin;
		this.chains.delete(id);
		return "user";
	}

	/** Starts a new run of this session: its send allowance and direct-reply tracking reset. */
	resetRun(id: string): void {
		this.sends.delete(id);
		this.passive.delete(id);
		// A retry or continuation is not new user input. received() resets depth on a real user message.
		this.repliedTo.delete(id);
	}

	/** Clears watch rows, per-run state, and stale watcher chains when a session is closed. */
	onClosed(id: string): void {
		const watchers = this.host.store.watchers(id);
		this.host.store.unwatch(id);
		this.sends.delete(id);
		this.passive.delete(id);
		this.hops.delete(id);
		this.chains.delete(id);
		this.repliedTo.delete(id);
		const prefix = `${id}:`;
		for (const k of this.reported.keys()) if (k.startsWith(prefix)) this.reported.delete(k);
		this.host.retractQuestions?.(id);
		for (const w of watchers) {
			if (this.chains.has(w) && !this.hasPendingWatches(w) && !this.host.isRunning(w)) {
				this.chains.delete(w);
			}
		}
	}

	/** Drops per-session in-memory bookkeeping when a session is permanently deleted. */
	forget(id: string): void {
		this.onClosed(id);
		this.createLocks.delete(id);
	}

	// ── names ───────────────────────────────────────────────────────────────

	/** Lower-cased names a session must not take: every session's (a closed one keeps its name) and the tags of the groups. */
	taken(): Set<string> {
		const taken = this.host.store.allNames();
		for (const g of this.host.groups()) taken.add(nameKey(groupHandle(g.name)));
		return taken;
	}

	validateName(to: string, current: string): void {
		if (!SESSION_NAME_RE.test(to)) throw conflict("the new name must be 1-30 letters, digits, - or _", { reason: "invalid_name" });
		if (!sameName(to, current) && this.taken().has(nameKey(to))) throw conflict(`@${to} is already taken by a session or a group`, { reason: "name_taken" });
	}

	/** A free codename for a new session (fresh prefix for top-level, parent's prefix for derived sessions). */
	newName(parentId?: string | null): string {
		const parentName = parentId ? this.host.store.get(parentId)?.name : undefined;
		return nextMemberName(this.taken(), parentName);
	}

	/**
	 * The name a session has when reopened: its own, which nobody could take while it was closed (the last migration split
	 * the names shared before that). Only a session that never had one gets a new one; the check stays as a safety net.
	 */
	resumedName(r: SessionRecord): string {
		return r.name && !this.host.store.activeNames().has(nameKey(r.name)) ? r.name : this.newName(r.parentId);
	}

	// ── addressing ──────────────────────────────────────────────────────────

	/** The other active sessions, read fresh on every call. */
	private others(selfId: string): SessionRecord[] {
		return this.host.store.list({ limit: 1000, closed: false }).filter((r) => r.id !== selfId && r.name);
	}

	localGroup(handle: string): GroupRef | undefined {
		const key = groupHandle(handle);
		return this.host.groups().find(g => sameName(groupHandle(g.name), key));
	}

	private find(selfId: string, name: string, remote = false): SessionRecord {
		const all = this.others(selfId);
		const peer = all.find((p) => sameName(p.name, name));
		if (!peer && remote) throw rejected("missing", "remote peer session");
		if (!peer) throw notFound(`session @${name} (sessions: ${all.map((p) => `@${p.name}`).join(", ") || "none"})`);
		return peer;
	}

	/** A one-line picture of a session for a tag: role, state, branch, directory and its last words. Never the transcript. */
	private brief(id: string): Brief | null {
		const r = this.host.store.get(id);
		if (!r || r.closed || !r.name) return null;
		const lastAssistant = this.host.store.lastMessages(id, 6).reverse().find((x) => x.message.role === "assistant");
		const parts = (Array.isArray(lastAssistant?.message.content) ? lastAssistant!.message.content : []) as { type: string; text?: string }[];
		const last = parts.filter((c) => c.type === "text").map((c) => c.text ?? "").join(" ");
		return { name: r.name, purpose: r.purpose, cwd: workDirOf(r), branch: branchOf(workDirOf(r)), running: this.host.isRunning(id), last };
	}

	// ── tools ───────────────────────────────────────────────────────────────

	private reserveSend(selfId: string): void {
		const count = (this.sends.get(selfId) ?? 0) + 1;
		if (count > MAX_SENDS_PER_RUN) throw conflict(`at most ${MAX_SENDS_PER_RUN} peer messages per run; stop and report to the user instead`);
		this.sends.set(selfId, count);
	}

	outbound(selfId: string, request: Omit<PeerNetworkRequest, "sender">): PeerNetworkRequest {
		const self = this.host.store.get(selfId);
		if (!self?.name || self.closed) throw conflict("no active peer sender");
		if (request.action === "send" || request.action === "create") this.reserveSend(selfId);
		return { ...request, sender: self.name };
	}

	// Bound cross-run ping-pong, even across changing senders, sessions and extension reloads.
	private inboundWrites: number[] = [];

	/** Terminal dispatch only. The bridge authenticates the source server, not the remote agent. */
	async localPeer(r: PeerNetworkRequest): Promise<string> {
		if (typeof r?.server !== "string" || !/^[\p{L}\p{N}._ -]{1,100}$/u.test(r.server) || !r.server.trim()
			|| typeof r.sender !== "string" || !SESSION_NAME_RE.test(r.sender)) throw rejected("invalid", "invalid remote peer source");
		if (r.action === "list") {
			const rows = this.others("").map((peer) => `@${peer.name} · ${this.host.isRunning(peer.id) ? "working" : "idle"}`);
			return rows.join("\n").slice(0, 24000) || "No open sessions.";
		}
		if (r.action !== "send" && r.action !== "read" && r.action !== "create") throw rejected("invalid", "unsupported inbound peer action");
		if (r.action !== "create" && (typeof r.name !== "string" || !SESSION_NAME_RE.test(r.name))) throw rejected("invalid", "invalid remote peer target");
		if (r.action === "read") {
			const count = r.count ?? 10;
			if (!Number.isInteger(count) || count < 1 || count > 40) throw rejected("invalid", "invalid remote peer count");
			return this.read("", r.name!, count, false, true);
		}
		if (typeof r.message !== "string" || !r.message.trim() || r.message.length > 8000) throw rejected("invalid", "invalid remote peer message");
		const now = Date.now();
		this.inboundWrites = this.inboundWrites.filter((at) => now - at < 60000);
		if (this.inboundWrites.length >= MAX_SENDS_PER_RUN) throw rejected("limited", "remote peer message limit reached; stop and report to the user");
		this.inboundWrites.push(now);
		const sender = `@${r.server}/${r.sender}`;
		const body = `[from ${sender}, another session via peer network; answer with peer(action=send) to ${sender} only if a reply is needed]\n${r.message}`;
		if (r.action === "send") {
			const target = this.find("", r.name!, true);
			try { await this.host.deliver(target.id, body, "auto"); }
			catch { throw conflict("remote peer delivery uncertain"); }
			return `Sent to @${target.name}.`;
		}
		// Remote creates have no local parent, watches, working directory or model overrides.
		try {
			const created = await this.host.create({}, null);
			try { await this.host.deliver(created.id, body, "prompt"); }
			catch (e) { this.host.remove(created.id); throw e; }
			return `Created @${created.name}.`;
		} catch { throw conflict("remote peer delivery uncertain"); }
	}

	/** `peer(action=send)`: to one session by name, or to every other session of a group by its handle. */
	async send(selfId: string, to: string, message: string, opts: PeerSendOptions = {}): Promise<string> {
		const name = untagGroup(to.replace(/^@/, ""));
		const all = this.others(selfId);
		const isSession = all.some((p) => sameName(p.name, name));
		const group = isSession ? undefined : this.localGroup(name);
		const targets = group ? all.filter((p) => group.sessionIds.includes(p.id)) : [this.find(selfId, name)];
		if (group && !targets.length) throw notFound(`active sessions in group @${name} other than yourself`);
		this.reserveSend(selfId);
		const self = this.host.store.get(selfId)?.name;
		const body = peerMessage(self, message);
		const hops = (this.hops.get(selfId) ?? 0) + 1;
		if (opts.wake === false && (opts.notify || opts.mode === "steer")) throw badRequest("wake:false cannot be combined with notify:true or steer");
		if (opts.wake === false || hops > MAX_PEER_HOPS) {
			this.passive.set(selfId, (this.passive.get(selfId) ?? 0) + 1);
			for (const t of targets) this.post(t.id, body);
			return `Saved to ${targets.map(t => `@${t.name}`).join(", ")} inbox for the next prompt; no wake or notification.${hops > MAX_PEER_HOPS ? " Automatic peer hop limit reached. Stop and report to the user." : ""}`;
		}
		const done = await Promise.all(targets.map(async (t) => {
			const busy = this.host.isRunning(t.id);
			let inserted = false;
			let watchRegistered = false;
			const registerWatch = () => {
				if (watchRegistered || !opts.notify) return;
				watchRegistered = true;
				inserted = this.host.store.watch(t.id, selfId);
				this.repliedTo.get(t.id)?.delete(selfId);
			};
			let replied = this.repliedTo.get(selfId);
			const hadReplied = replied?.has(t.id) ?? false;
			if (!replied) { replied = new Set(); this.repliedTo.set(selfId, replied); }
			replied.add(t.id);
			let res: { accepted: "prompt" | "steer" | "follow_up"; deferred?: boolean } | void;
			try {
				res = await this.host.deliver(t.id, body, "auto", opts.mode, opts.notify ? registerWatch : undefined, undefined, hops);
				// A queued delivery owns the callback until consumption; cancelled items never register.
				if (!res || res.accepted === "prompt") registerWatch();
			} catch (e) {
				if (inserted) this.host.store.unwatch(t.id, selfId);
				if (!hadReplied) this.repliedTo.get(selfId)?.delete(t.id);
				throw e;
			}
			const accepted = res?.accepted ?? (busy ? (opts.mode ?? "follow_up") : "prompt");
			const kind: PeerEventKind = accepted === "steer" ? "steer" : accepted === "follow_up" ? "follow_up" : "send";
			this.emitPeerEvent({ from: selfId, to: t.id, kind, ...(group ? { group: group.name } : {}) });
			return `@${t.name}${accepted === "steer" ? " (busy; steered into its current run)" : accepted === "follow_up" ? " (busy; waits for its turn to end)" : ""}`;
		}));
		return `Sent to ${group ? `group @${groupTag(group.name)}: ` : ""}${done.join(", ")}. They work on their own; ${opts.notify ? "you get one report when each ends its run" : "use peer(action=read) to check on them later"}.`;
	}

	/** `peer(action=list)`: every other open session with its state, so an orchestrator sees who is working or idle. */
	list(selfId: string): string {
		const rows = this.others(selfId);
		if (!rows.length) return "No other sessions.";
		return rows.map((r) => {
			const parts = [`@${r.name}`, this.host.isRunning(r.id) ? "working" : "idle"];
			if (r.title) parts.push(`"${oneLine(r.title, 60)}"`);
			const branch = branchOf(r.activeDir ?? r.cwd);
			if (branch) parts.push(`branch ${branch}`);
			parts.push(r.activeDir ?? r.cwd);
			return `- ${parts.join(" · ")}`;
		}).join("\n");
	}

	/** `peer(action=abort)`: stop the current run of another session. */
	async abort(selfId: string, name: string): Promise<string> {
		const peer = this.find(selfId, name.replace(/^@/, ""));
		if (this.host.isRunning(peer.id)) this.host.store.unwatch(peer.id, selfId);
		return await this.host.abort(peer.id) ? `Stopped @${peer.name}.` : `@${peer.name} was not working.`;
	}

	/** `peer(action=answer)`: answer the question another session is waiting on (what the user would do in the app). Supports `null` ("leave to agent"). */
	answer(selfId: string, name: string, a: { answer?: string | null; answers?: (string | null)[]; toolCallId?: string }): string {
		const peer = this.find(selfId, name.replace(/^@/, ""));
		const waiting = this.host.questions(peer.id);
		if (!waiting.length) return `@${peer.name} is not waiting for an answer.`;
		const q = a.toolCallId ? waiting.find((x) => x.toolCallId === a.toolCallId) : waiting[0];
		if (!q) throw notFound(`question ${a.toolCallId} of @${peer.name}`);
		const r = this.host.answer(peer.id, q.toolCallId, { answer: a.answer, answers: a.answers });
		if (r === "invalid") throw conflict(q.items?.length ? `answer every question: pass \`answers\` with ${q.items.length} entries, each one of its options when free text is not allowed` : q.options?.length && !q.allowFreeText ? `the answer must be one of: ${q.options.join(" | ")}` : "the answer must not be empty");
		this.onQuestionResolved(peer.id, q.toolCallId);
		if (r === "not_found") return `@${peer.name} is not waiting any more.`;
		this.emitPeerEvent({ from: selfId, to: peer.id, kind: "answer" });
		return `Answered @${peer.name}.${waiting.length > 1 ? ` ${waiting.length - 1} more question(s) still wait.` : ""}`;
	}

	/** `peer(action=create)`: a new session that starts on `message`. The caller hears when it ends or asks something, unless `notify` is false. */
	async create(selfId: string, input: PeerCreateInput): Promise<string> {
		const hops = (this.hops.get(selfId) ?? 0) + 1;
		if (hops > MAX_PEER_HOPS) throw conflict("automatic peer hop limit reached; stop and report to the user");
		const notify = input.notify ?? true;
		const { r, ownName } = await this.withCreateLock(selfId, async () => {
			this.reserveSend(selfId);
			const own = this.host.store.get(selfId);
			const created = await this.host.create({ title: input.title, cwd: input.cwd ?? (own ? workDirOf(own) : undefined), provider: input.provider, model: input.model, thinkingLevel: input.thinkingLevel }, selfId);
			if (input.purpose) this.host.update(created.id, { purpose: input.purpose.slice(0, 200) });
			if (notify) this.host.store.watch(created.id, selfId);
			return { r: created, ownName: own?.name };
		});
		try {
			await this.host.deliver(r.id, peerMessage(ownName, input.message), "prompt", undefined, undefined, undefined, hops);
		} catch (e) {
			this.host.store.unwatch(r.id);
			this.host.remove(r.id); // a session that never got its task is of no use
			throw e;
		}
		this.emitPeerEvent({ from: selfId, to: r.id, kind: "create" });
		return `Created @${r.name} (${r.provider}/${r.model}, ${r.cwd}) and gave it the task. ${notify ? "You get a report when it ends its run or asks a question." : "Use peer(action=read) to check on it."}`;
	}

	/** A session of this server by name, closed ones too (`peer(action=close|resume|delete|rename|set)` resume). */
	private findAny(selfId: string, name: string): SessionRecord {
		const n = name.replace(/^@/, "").toLowerCase();
		const active = this.others(selfId).find((p) => sameName(p.name, n));
		if (active) return active;
		const closed = this.host.store.list({ limit: 1000, closed: true }).filter((r) => r.id !== selfId && sameName(r.name, n)).sort((a, b) => b.updatedAt - a.updatedAt)[0];
		if (!closed) throw notFound(`session @${n}`);
		return closed;
	}

	/** `peer(action=close|resume|delete|rename|set)`: close, resume, delete, rename, change the model, or take back a queued message. */
	manage(selfId: string, name: string, action: ManageAction, a: ManageArgs = {}): string {
		const peer = action === "resume" ? this.findAny(selfId, name) : this.find(selfId, name.replace(/^@/, ""));
		switch (action) {
			case "close":
				if (this.host.isRunning(peer.id)) throw conflict(`@${peer.name} is still working; stop it with peer(action=abort) first`);
				this.host.update(peer.id, { closed: true });
				return `Closed @${peer.name} (resume it later with action resume, it keeps its name).`;
			case "resume":
				if (!peer.closed) return `@${peer.name} is already open.`;
				this.host.update(peer.id, { closed: false });
				return `Resumed @${this.host.store.get(peer.id)?.name ?? peer.name}.`;
			case "delete": {
				// Deleting loses the transcript for good: only what this session started itself, and only when it is not working.
				if (peer.parentId !== selfId) throw conflict(`only sessions you created with peer(action=create) can be deleted; close @${peer.name} instead`);
				if (this.host.isRunning(peer.id)) throw conflict(`@${peer.name} is still working; stop it with peer(action=abort) first`);
				this.host.remove(peer.id);
				return `Deleted @${peer.name}.`;
			}
			case "cancel_queued": {
				const queue = this.host.queued(peer.id, a.mode);
				if (!a.text) return queue.length ? `Queued for @${peer.name}:\n${queue.map((q) => `- ${q.mode}: ${oneLine(q.text, 200)}`).join("\n")}\nPass \`text\` (a piece of the message) to take one back.` : `Nothing is queued for @${peer.name}.`;
				const hit = queue.find((q) => q.text.includes(a.text!));
				if (!hit) throw notFound(`queued message containing "${oneLine(a.text, 60)}" for @${peer.name}`);
				return this.host.cancelQueued(peer.id, hit.mode, hit.text) ? `Took back the queued ${hit.mode} message of @${peer.name}.` : "That message was already delivered.";
			}
			case "rename": {
				const to = (a.newName ?? "").replace(/^@/, "");
				this.validateName(to, peer.name);
				this.host.rename(peer.id, to);
				return `Renamed @${peer.name} to @${to}.`;
			}
			case "set": {
				const patch: SessionPatch = {};
				if (a.purpose !== undefined) patch.purpose = a.purpose.slice(0, 200);
				if (a.provider !== undefined) patch.provider = a.provider;
				if (a.model !== undefined) patch.model = a.model;
				if (a.thinkingLevel !== undefined) patch.thinkingLevel = a.thinkingLevel;
				if (!Object.keys(patch).length) throw conflict("nothing to change: pass purpose, provider/model or thinkingLevel");
				this.host.update(peer.id, patch);
				return `Updated @${peer.name}: ${Object.entries(patch).map(([k, v]) => `${k}=${oneLine(String(v), 60)}`).join(", ")}.`;
			}
		}
	}

	/** `peer(action=group_*)`: arrange sessions into a tagged group, the way the user does in the app. */
	group(selfId: string, action: "create" | "add" | "remove" | "dissolve", a: { group?: string; members?: string[]; name?: string }): string {
		const own = this.host.store.get(selfId);
		const ids = [...new Set((a.members ?? []).map((m) => {
			const n = m.replace(/^@/, "").toLowerCase();
			return own && sameName(own.name, n) ? own.id : this.find(selfId, n).id;
		}))];
		const need = (): string => {
			if (!a.group) throw conflict("pass `group` (the group name)");
			return a.group.replace(/^@/, "");
		};
		switch (action) {
			case "create":
				if (ids.length < 2) throw conflict("a group needs at least 2 members");
				return this.host.groupOps.create(a.name, ids);
			case "add":
				if (!ids.length) throw conflict("pass `members`");
				return this.host.groupOps.add(need(), ids);
			case "remove":
				if (!ids.length) throw conflict("pass `members`");
				return this.host.groupOps.remove(need(), ids);
			case "dissolve":
				return this.host.groupOps.dissolve(need());
		}
	}

	/** `peer(action=read)`: the latest messages of another session, text only. */
	read(selfId: string, from: string, count: number, detail = false, remote = false): string {
		const peer = this.find(selfId, from.replace(/^@/, ""), remote);
		const rows = this.host.store.lastMessages(peer.id, Math.min(40, Math.max(1, count)));
		const waiting = remote ? [] : this.host.questions(peer.id);
		const status = [
			this.host.isRunning(peer.id) ? `@${peer.name} is still working.` : "",
			waiting.length ? `@${peer.name} waits for an answer (peer(action=answer)): ${waiting.map((q) => oneLine(q.question, 200)).join(" / ")}` : "",
		].filter(Boolean).join("\n");
		if (!rows.length) return `${status ? `${status}\n` : ""}@${peer.name} has no messages yet.`;
		const lines = rows.filter(({ message }) => !remote || message.role === "assistant" || message.role === "user").map(({ message: m }) => {
			const parts = (typeof m.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m.content) ? m.content : []) as { type: string; text?: string; name?: string; arguments?: unknown }[];
			const body = parts.map((c, index) => {
				// User metadata (notes with the original call/data, hints, file paths, etc.) is not transcript text.
				if (c.type === "text") {
					if (c.text?.startsWith(HINT_OPEN)) return "";
					// The first block is the prompt. Keep literal tags there, but fail closed for
					// extension metadata appended after it, even for unknown block types.
					if (m.role === "user" && c.text?.startsWith("<pipaya-") && !c.text.startsWith("<pipaya-switch>")) {
						if (index > 0 || /^<pipaya-(?:note|files|schedule|goal)>/.test(c.text)) return "";
					}
					if (remote && c.text?.startsWith(INBOX_OPEN)) return "";
					return c.text;
				}
				if (c.type !== "toolCall" || remote) return "";
				return detail ? `[tool ${c.name} ${oneLine(JSON.stringify(c.arguments ?? {}), 200)}]` : `[tool ${c.name}]`;
			}).filter(Boolean).join(" ");
			// With details a tool result shows the tool's name, whether it failed, and its output cut to a line or two.
			if (detail && m.role === "toolResult") {
				const r = m as unknown as { isError?: boolean; toolName?: string };
				return `${r.isError ? "tool ERROR" : "tool result"} ${r.toolName ?? ""}: ${oneLine(body, 400)}`;
			}
			if (!body.trim()) return "";
			return `${m.role === "user" ? "user" : m.role === "assistant" ? `@${peer.name}` : m.role}: ${body}`;
		}).filter(Boolean);
		return `${status ? `${status}\n` : ""}${capLines(lines) || `@${peer.name} has no visible messages in this range.`}`;
	}

	// ── mentions ────────────────────────────────────────────────────────────

	/** `@name` / `@group` in a user message: the hint blocks to add for the model. */
	hints(selfId: string, text: string): string[] {
		if (!text.includes("@")) return [];
		const peers = this.others(selfId);
		if (!peers.length) return [];
		const names = peers.map((p) => p.name);
		const groups = this.host.groups();
		const out: string[] = [];
		const handles = groups.map((g) => groupTag(g.name)).filter(Boolean);
		const ambiguous = mentioned(text, groups.map(g => groupHandle(g.name)).filter(h => h.includes("/") && !isLocalGroupTag(h))).slice(0, MAX_LISTED);
		if (ambiguous.length) out.push(`${HINT_OPEN}Ambiguous peer address: ${ambiguous.map(h => `@${h}`).join(", ")}. Confirm the destination. Use ${ambiguous.map(h => `@${groupTag(h)}`).join(", ")} for local groups. Never redirect a qualified address to a local session.</pipaya-hint>`);
		// A token that is both a session name and a group handle belongs to the session.
		const asked = mentioned(text, names);
		const tagged = mentioned(text, handles).filter((h) => !asked.some((n) => sameName(n, h)));
		const found = tagged.map((h) => {
			const g = groups.find((x) => groupTag(x.name) === h)!;
			return { handle: h, members: g.sessionIds.filter((sid) => sid !== selfId).flatMap((sid) => { const b = this.brief(sid); return b ? [b] : []; }) };
		}).filter((g) => g.members.length);
		if (found.length) out.push(groupHint(found));
		if (asked.length) {
			const briefs = asked.flatMap((n) => { const p = peers.find((x) => x.name === n); const b = p && this.brief(p.id); return b ? [b] : []; });
			out.push(briefs.length ? memberBriefHint(briefs) : `${HINT_OPEN}The user mentioned ${asked.map((n) => `@${n}`).join(", ")}: other sessions (agents) on this server. Use peer(action=send) to give them work or ask them something, and peer(action=read) to look at what they said or did. Do not guess what they did.</pipaya-hint>`);
		}
		return out;
	}
}
