/** Sessions that address each other by `@name`: the label, the `@` completions and the sender of a message. Free of components so it can be unit-tested. */
import { groupHandle, groupTag, isLocalGroupTag } from "@shared/peer-handles";
import { t } from "./i18n";
import { workDir } from "./nav";
import { sessionTitle } from "./session-title";
import { panesOf } from "./layout";
import type { Group, Session } from "./types";
import { matchRank, NO_MATCH, rankBy } from "./text-match";

export { groupHandle };

export type MentionTarget =
	| { kind: "session"; id: string; closed?: boolean; server?: string }
	| { kind: "group"; id: string };

export interface PeekTarget {
	server: string;
	session: string;
}

export type MentionAction =
	| { type: "noop" }
	| { type: "openGroup"; id: string }
	| { type: "openSession"; id: string; server?: string; leaveGraph: boolean }
	| { type: "graphPeek"; server: string; id: string }
	| { type: "closeChatPeek"; focusId?: string }
	| { type: "chatPeek"; server: string; id: string };

/**
 * Decide what clicking a `@mention` chip should do given the current view state:
 *  - group mentions open their group tab
 *  - `direct` (`Ctrl`/`⌘`+click) navigates straight to the session (leaving graph/peek; resumes closed sessions)
 *  - in graph view, normal clicks switch the graph quick-look modal without closing the graph
 *  - in chat/group view, clicking an open session on the current server that is already visible behind the modal closes
 *    peek and focuses it (never mounting a duplicate live Pane); clicking any other session (including closed or remote
 *    server sessions) opens/switches the chat quick-look modal.
 */
export function planMentionAction(
	target: MentionTarget,
	state: {
		direct?: boolean;
		graphOpen: boolean;
		serverId: string | null;
		graphPeek: PeekTarget | null;
		chatPeek: PeekTarget | null;
		activeId: string | null;
		baseVisibleIds: readonly string[];
		hasSession: boolean;
		hasGroup: boolean;
	},
): MentionAction {
	if (target.kind === "group") {
		return state.hasGroup ? { type: "openGroup", id: target.id } : { type: "noop" };
	}
	if (!state.hasSession) return { type: "noop" };
	const targetServer = target.server ?? state.serverId;
	if (!targetServer) return { type: "noop" };
	const isSameServer = targetServer === state.serverId;
	if (state.direct) {
		return {
			type: "openSession",
			id: target.id,
			...(!isSameServer ? { server: targetServer } : {}),
			leaveGraph: state.graphOpen,
		};
	}
	if (state.graphOpen) {
		if (state.graphPeek?.server === targetServer && state.graphPeek.session === target.id) return { type: "noop" };
		return { type: "graphPeek", server: targetServer, id: target.id };
	}
	if (state.chatPeek?.server === targetServer && state.chatPeek.session === target.id) return { type: "noop" };
	if (isSameServer && !target.closed && state.baseVisibleIds.includes(target.id)) {
		if (!state.chatPeek && target.id === state.activeId) return { type: "noop" };
		return { type: "closeChatPeek", ...(target.id !== state.activeId ? { focusId: target.id } : {}) };
	}
	return { type: "chatPeek", server: targetServer, id: target.id };
}

export interface MentionIndex {
	/** All known lowercase handle forms (session handles, group handles, and `@server/name`). */
	names: string[];
	/** Resolve a handle (with or without leading `@`) to the session or group it names. */
	resolve: (name: string) => MentionTarget | undefined;
}

export interface RemoteMentionSource {
	serverId: string;
	/** Display handle for the server (whitespace normalized via `groupHandle`), e.g. `desktop` or `맥북`. */
	handle: string;
	sessions: readonly Pick<Session, "id" | "name" | "closed">[];
	closedSessions?: readonly Pick<Session, "id" | "name" | "closed">[];
}

/**
 * Lookup table from every known `@name` (active session, group, closed session, or `@server/session`) to the target it
 * opens. Precedence on name clashes: active sessions > groups > closed sessions.
 */
export function buildMentionIndex(
	sessions: readonly Pick<Session, "id" | "name" | "closed">[],
	groups: readonly Pick<Group, "id" | "name">[],
	opts?: {
		closedSessions?: readonly Pick<Session, "id" | "name" | "closed">[];
		remotes?: readonly RemoteMentionSource[];
	},
): MentionIndex {
	const map = new Map<string, MentionTarget>();
	for (const s of sessions) {
		if (s.closed || !s.name) continue;
		map.set(s.name.toLowerCase(), { kind: "session", id: s.id });
	}
	const ambiguous = new Set<string>();
	for (const g of groups) {
		if (g.name.includes("/")) ambiguous.add(groupHandle(g.name).toLowerCase());
		const handle = groupTag(g.name);
		if (!handle) continue;
		const key = handle.toLowerCase();
		if (!map.has(key)) map.set(key, { kind: "group", id: g.id });
	}
	for (const s of opts?.closedSessions ?? []) {
		if (!s.name) continue;
		const key = s.name.toLowerCase();
		if (!map.has(key)) map.set(key, { kind: "session", id: s.id, closed: true });
	}
	// Never link an ambiguous shorthand to a remote (or pick one of two identically labelled servers by array order).
	const servers = new Map<string, string>();
	for (const remote of opts?.remotes ?? []) {
		const prefix = groupHandle(remote.handle).toLowerCase();
		const prior = servers.get(prefix);
		servers.set(prefix, prior === undefined || prior === remote.serverId ? remote.serverId : "");
	}
	for (const remote of opts?.remotes ?? []) {
		const prefix = groupHandle(remote.handle).toLowerCase();
		if (!prefix || isLocalGroupTag(`${prefix}/`) || servers.get(prefix) !== remote.serverId) continue;
		for (const s of remote.sessions) {
			if (s.closed || !s.name) continue;
			const key = `${prefix}/${s.name.toLowerCase()}`;
			if (!ambiguous.has(key) && !map.has(key)) map.set(key, { kind: "session", id: s.id, server: remote.serverId });
		}
		for (const s of remote.closedSessions ?? []) {
			if (!s.name) continue;
			const key = `${prefix}/${s.name.toLowerCase()}`;
			if (!ambiguous.has(key) && !map.has(key)) map.set(key, { kind: "session", id: s.id, server: remote.serverId, closed: true });
		}
	}
	return {
		names: [...map.keys()],
		resolve: (name: string) => map.get(name.replace(/^@/, "").toLowerCase()),
	};
}

/** The label shown before a session's title in the sidebar and the pane header. */
export function peerLabel(s: Pick<Session, "name" | "purpose"> | undefined, extra?: { text: string; title?: string }): { text: string; title: string } | undefined {
	const label = extra?.text.trim();
	if (!s?.name) return label ? { text: label, title: extra?.title || label } : undefined;
	const shown = `@${s.name}`;
	const title = s.purpose ? `${shown} · ${s.purpose}` : shown;
	if (!label || label === shown) return { text: shown, title };
	return { text: `${shown} · ${label}`, title: `${title} · ${extra?.title || label}` };
}

/**
 * Who made a session, when it is another active session (an agent's `peer create`, or a fork): the parent mark on its tab
 * and sidebar row (a `fork` icon, then this text). Undefined for one the user started, or whose parent is gone or closed.
 */
export function parentLabel(s: Pick<Session, "parentId"> | undefined, byId: (id: string) => Pick<Session, "name" | "title"> | undefined): { text: string; title: string } | undefined {
	const p = s?.parentId ? byId(s.parentId) : undefined;
	if (!p) return undefined;
	const who = p.name ? `@${p.name}` : sessionTitle(p.title);
	return { text: who, title: t("{who}가 만든 대화", { who }) };
}

export interface PeerMention { sessionId?: string; insert: string; desc: string; group: string; keywords: string; except: string }

/** The `@` completions: every group with sessions in it, then every other active session. */
export function peerMentions(sessions: readonly Session[], groups: readonly Group[], self: string | null | undefined): PeerMention[] {
	const live = sessions.filter((s) => !s.closed && s.name);
	const known = new Set(live.map((s) => s.id));
	const items: PeerMention[] = [];
	for (const g of groups) {
		const n = panesOf(g.layout).filter((id) => id !== self && known.has(id)).length;
		const handle = groupTag(g.name);
		if (!n || !handle) continue;
		items.push({ insert: `@${handle}`, desc: t("대화 {n}개", { n }), group: t("그룹"), keywords: g.name, except: "" });
	}
	for (const s of live) {
		if (s.id === self) continue;
		const dir = workDir(s).split(/[\\/]/).slice(-2).join("/");
		items.push({ sessionId: s.id, insert: `@${s.name}`, desc: [s.purpose || sessionTitle(s.title), dir].filter(Boolean).join(" · "), group: t("대화"), keywords: `${s.title} ${s.purpose}`, except: "" });
	}
	return items;
}

/**
 * `@` completions for what is typed after `@`, best first: the handle (exact, prefix, a word inside like `lead` →
 * `@team-lead`, then anywhere inside), then hits only in the keywords (title, role, group name). Ties keep the list order.
 */
export function matchMentions<T extends { insert: string; keywords: string }>(items: readonly T[], query: string): T[] {
	return rankBy(items, query, (m, q) => {
		const name = matchRank(m.insert.slice(1), q);
		if (name < NO_MATCH) return name;
		return m.keywords.toLowerCase().includes(q) ? 4 : NO_MATCH;
	});
}

/** A message another session sent with peer(action=send): `[from @name, another session on this server; ...]\nbody`. */
export function parsePeer(text: string): { from: string; body: string; server?: boolean } | null {
	const m = /^\[from (@[^,\]\n]+), another session (?:on this server|via peer network);[^\]\n]*\]\n?([\s\S]*)$/.exec(text);
	if (m) return { from: m[1]!.trim(), body: m[2]! };
	// a report from the server itself (`[from the server: @name finished its run. ...]\nmore`): the first line stays in the body
	const s = /^\[from the server: ([^\n]*)\]\n?([\s\S]*)$/.exec(text);
	return s ? { from: t("서버 알림"), body: s[2] ? `${s[1]}\n${s[2]}` : s[1]!, server: true } : null;
}
