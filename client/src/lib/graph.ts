/**
 * The graph view's model: every saved server's open chats, as columns of cards joined by lines.
 *
 *   servers (clustered on the left) → shared endpoints / providers → shared models → chats (→ branched chats) → subagents
 *
 * Servers are placed together as one block on the left; identical endpoints (custom connections with the same normalized
 * baseUrl and API format, or built-in providers with the same id) and their models merge across servers so the graph
 * compacts around shared infrastructure while keeping each server's sessions and subagents distinct.
 *
 * Pure (no Svelte, no DOM): `buildGraph` turns what the client already keeps per server into cards with a column and a
 * centre; `GraphView.svelte` only draws and moves them.
 */
import type { Activity } from "./activity";
import { brandOf, type Brand } from "./brand";
import { bareModelId, providerDisplayName } from "./model-name";
import { sessionTitle } from "./session-title";
import type { Session } from "./types";

/** One `delegate` call, as `GET /delegates` lists it. */
export interface DelegateRun {
	sessionId: string;
	callId: string;
	role: string;
	free: boolean;
	asked: string | null;
	model: string;
	at: number;
	doneAt: number | null;
	running: boolean;
	error: boolean;
	turns: number | null;
	tokens: number | null;
}

/** Provider / custom endpoint metadata for one server's provider id, used to merge shared endpoints across servers. */
export interface GraphEndpoint {
	id: string;
	name?: string;
	baseUrl?: string;
	api?: string;
	builtin?: boolean;
}

/** What the graph reads of one server. `runs` null = the server has no `GET /delegates` (older) or it failed. */
export interface GraphServer {
	id: string;
	name: string;
	host: string;
	online: boolean;
	sessions: Session[];
	activity: (id: string) => Activity;
	queued: (id: string) => number;
	runs: DelegateRun[] | null;
	/** What the app calls a model (its display name from the connection settings) and a connection; the id when left out. */
	modelName?: (provider: string, id: string) => string;
	providerName?: (id: string) => string;
	/** The agent CLI account a model runs on, by its name ("me@x.com"); none for an API model. */
	accountName?: (provider: string, id: string) => string | undefined;
	/** Endpoint details for a provider id on this server, so matching endpoints merge across servers. */
	endpoint?: (id: string) => GraphEndpoint | undefined;
	/** Optional peer groups on this server (`name` and member session ids), shown on cards and focus highlights. */
	groups?: { name: string; members: string[] }[];
}

export type CardKind = "server" | "provider" | "model" | "session" | "subagent";

/** One call of a role still running: who made it (a running subagent card says it on its live line). */
export interface RoleCall {
	sessionId: string;
	/** The caller as the app names it: `@name`, else its title. */
	who: string;
	at: number;
}

/** The model a subagent card runs on: `provider/model` as the calls recorded it, and what the app calls it. */
export interface RoleModel {
	model: string;
	/** Its display name, else the bare id. */
	name: string;
	brand: Brand | null;
}

/** Shared endpoint metadata attached to a merged provider card. */
export interface CardEndpoint {
	baseUrl?: string;
	api?: string;
	host?: string;
	/** Provider id used on each server (`serverId -> providerId`). */
	byServer: Record<string, string>;
}

/** Normalize an endpoint URL for comparison: lowercase scheme+host, strip trailing slashes on path. */
export function normalizeEndpointUrl(raw: string): string {
	const trimmed = raw.trim();
	try {
		const u = new URL(trimmed);
		return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
	} catch {
		return trimmed.replace(/\/+$/, "").toLowerCase();
	}
}

/** Canonical endpoint key: custom connections match by `(api, normalized baseUrl)`; built-in providers match by `id`. */
export function endpointKey(providerId: string, ep?: GraphEndpoint): string {
	if (ep?.baseUrl) return `url:${ep.api ?? ""}:${normalizeEndpointUrl(ep.baseUrl)}`;
	return `id:${ep?.id ?? providerId}`;
}

export const providerCardId = (epKey: string) => `p:${epKey}`;
export const modelCardId = (epKey: string, model: string) => `m:${epKey}/${model}`;

/** A subagent card's id: one per server, role and model. */
export const roleCardId = (server: string, role: string, model: string) => `r:${server}/${role}@${model}`;

export interface Card {
	id: string;
	kind: CardKind;
	/** Primary server id (for merged provider/model cards, an online server if any, else the first server). */
	server: string;
	/** All servers sharing this card (set on merged provider and model cards). */
	servers?: string[];
	/** What identifies it on its server: the server's name, the provider or model id, the role's name. */
	label: string;
	/** What it reads as: a provider's or model's display name (the label when it has none). */
	name: string;
	/** Chats under this card (a server, provider or model), or calls of this role (a subagent). */
	count: number;
	parent: string | null;
	/** Open parent session card id when this session was spawned/branched from another open session. */
	spawnParent?: string;
	children: string[];
	col: number;
	/** Centre, in graph units (px at 100%). */
	x: number;
	y: number;
	w: number;
	h: number;
	/** Something under it is working, or (a subagent) one of its calls is running. */
	live: boolean;
	// per kind
	host?: string;
	online?: boolean;
	provider?: string;
	/** A model card of an agent CLI: the account it runs on, by its name (its id is never shown). */
	account?: string;
	brand?: Brand | null;
	ep?: CardEndpoint;
	session?: Session;
	activity?: Activity;
	/** Working chats only, excluding those waiting for input. */
	workingCount?: number;
	queued?: number;
	/** Peer group name when this session belongs to a group on its server. */
	group?: string;
	/** The model a subagent card's calls ran on. */
	model?: RoleModel;
	running?: number;
	/** A role's running calls, the newest first. */
	calls?: RoleCall[];
	/** Calls where the agent named the model itself. */
	asked?: number;
	/** A subagent card's latest call (unix ms): of one role's cards the model used last sits on top. */
	last?: number;
	/** No role file: a name the agent made up (role policy "any"). */
	free?: boolean;
	/** A chat in a wrapped block (many chats under one card): which of its columns, 0 the first. */
	lane?: number;
	/**
	 * How the line reaches a chat in a block's second or later column: along a bus above the block, then down a spine
	 * in the gap left of its column. Offsets from the card's centre, so the route moves with the card.
	 */
	bus?: { dy: number; gx: number; sx: number };
}

export interface Edge {
	id: string;
	kind: "tree" | "spawn" | "delegate";
	from: string;
	to: string;
	/** Calls along a delegate edge. */
	weight: number;
	/** Compute work actively flows along it now (`working` or a running delegate). */
	live: boolean;
	/** Waiting on the user (`asking`) without active compute flowing along this tree path. */
	held?: boolean;
}

/** Kept on `Graph` for callers; servers now cluster together without horizontal divider bands. */
export interface Band {
	server: string;
	y0: number;
	y1: number;
	online: boolean;
}

export interface Graph {
	cards: Map<string, Card>;
	edges: Edge[];
	bands: Band[];
	/** Wrapped layouts use a smaller frame around the same two text lines. */
	compact?: boolean;
	/** The natural reading order before any hand-positioned cards move; reused while this view stays open. */
	order?: Map<string, number>;
	lanes?: number;
	/** Left edge and width of each column. */
	cols: { x: number; w: number }[];
	width: number;
	height: number;
}

/** Card sizes. Every card is two 20px lines in a 16px frame (72); a working chat or a running role adds a 20px line after a 4px gap. */
export const CARD_W: Record<CardKind, number> = { server: 208, provider: 184, model: 232, session: 272, subagent: 248 };
export const CARD_H = 72;
/**
 * The widest a column grows for a long name, facts line or chat title: past it an id loses its middle and a name or
 * title its end (the whole of it in the tooltip). Wider would shrink the whole graph to fit the view.
 */
export const CARD_W_MAX = 400;
export const CARD_H_LIVE = CARD_H + 24;
export const COL_GAP = 64;
export const ROW_GAP = 12;
/** Short graphs keep the ordinary one-column layout. */
export const WRAP_MIN = 6;
const COMPACT_GAP = 32;
/** Room above a wrapped block for its bus line: the line runs 18px from the cards above and below it. */
const BUS_GAP = 24;

/** The app's urgency order for chats in one column: the ones that want the user first, then by last activity. */
const RANK: Record<Activity, number> = { asking: 0, failed: 1, working: 2, done: 3, idle: 4 };
export const isWorking = (a: Activity | undefined) => a === "working";
export const isLive = (a: Activity | undefined) => a === "working" || a === "asking";

/** `provider/model` → model id (what a card shows; the provider is the column to its left). */
export const modelName = (m: string) => (m.includes("/") ? m.slice(m.indexOf("/") + 1) : m);

function hostOfUrl(raw: string): string {
	try {
		return new URL(raw).host;
	} catch {
		return raw;
	}
}

/**
 * Builds the cards and lays them out in columns. `widths` measures a card that needs more than its kind's width (a long
 * model id); `pins` are cards moved by hand, kept where they were put.
 */
export interface LayoutOpts {
	/** Preserve the current reading order on a live update, not across separate visits. */
	previous?: Graph;
	widths?: (c: Card) => number;
	pins?: Record<string, { x: number; y: number }>;
	/** Up to how many columns many chats under one card may wrap into (1 = never). */
	lanes?: number;
	/** The widest a measured card may make its column (default `CARD_W_MAX`; `fitGraph` lowers it so the graph fits the view). */
	maxW?: number;
	/** When true, keep only active (`working`/`asking`/unread `done`/running-delegate) sessions plus their open spawn parents and ancestors. */
	activeOnly?: boolean;
	/**
	 * When true, also show finished subagent cards on the canvas.
	 * Default `false`: show only currently running subagents (`activeOnly` always forces running-only).
	 */
	showPastRoles?: boolean;
}

/** Whether one delegate run should put its subagent card and edge on the canvas. */
export function isVisibleDelegateRun(
	r: DelegateRun,
	opts: { activeOnly?: boolean; showPastRoles?: boolean },
): boolean {
	if (r.running) return true;
	if (opts.activeOnly) return false;
	return Boolean(opts.showPastRoles);
}

/** Collects one subagent card per `(server, role, model)` across `openById` sessions (without layout coordinates). */
function collectServerRoles(v: GraphServer, openById: Map<string, Session>): Map<string, Card> {
	const out = new Map<string, Card>();
	const nameOf = (provider: string, id: string) => v.modelName?.(provider, id) || bareModelId(provider, id);
	for (const r of v.runs ?? []) {
		if (!openById.has(r.sessionId)) continue;
		const rid = roleCardId(v.id, r.role, r.model);
		const provider = r.model.includes("/") ? r.model.slice(0, r.model.indexOf("/")) : "";
		const model = { model: r.model, name: nameOf(provider, modelName(r.model)), brand: brandOf(provider, modelName(r.model)) };
		let role = out.get(rid);
		if (!role) {
			role = {
				id: rid,
				kind: "subagent",
				server: v.id,
				label: r.role,
				name: r.role,
				count: 0,
				parent: null,
				children: [],
				col: 0,
				x: 0,
				y: 0,
				w: CARD_W.subagent,
				h: CARD_H,
				live: false,
				model,
				running: 0,
				calls: [],
				asked: 0,
				free: true,
				last: 0,
			};
			out.set(rid, role);
		}
		role.count++;
		role.last = Math.max(role.last!, r.at);
		if (r.running) {
			role.running!++;
			const s = openById.get(r.sessionId)!;
			role.calls!.push({ sessionId: r.sessionId, who: s.name ? `@${s.name}` : sessionTitle(s.title), at: r.at });
		}
		if (r.asked) role.asked!++;
		role.free = role.free! && r.free;
	}
	for (const c of out.values()) {
		c.calls!.sort((a, b) => b.at - a.at);
		c.live = c.running! > 0;
		if (c.running) c.h = CARD_H_LIVE;
	}
	return out;
}

/**
 * Every subagent card across all open sessions of `servers`, regardless of canvas filtering (`activeOnly`, `showPastRoles`).
 * Used by detail dialogs so server/model role lists and role stats remain inspectable when hidden on canvas.
 */
export function allRoleCards(servers: GraphServer[]): Map<string, Card> {
	const out = new Map<string, Card>();
	for (const v of servers) {
		const openById = new Map(v.sessions.filter((s) => !s.closed).map((s) => [s.id, s]));
		for (const [id, card] of collectServerRoles(v, openById)) out.set(id, card);
	}
	return out;
}

export function buildGraph(servers: GraphServer[], opts: LayoutOpts = {}): Graph {
	const runVis = { activeOnly: opts.activeOnly, showPastRoles: opts.showPastRoles };
	const cards = new Map<string, Card>();
	const add = (c: Omit<Card, "children" | "col" | "x" | "y" | "live" | "name"> & Partial<Card>) => {
		const card: Card = { children: [], col: 0, x: 0, y: 0, live: false, name: c.label, ...c };
		cards.set(card.id, card);
		return card;
	};
	const link = (parent: string, child: string) => cards.get(parent)!.children.push(child);
	const delegateEdges = new Map<string, Edge>();
	const spawnEdges: Edge[] = [];
	/** Unique `(server card id, provider card id)` pairs plus whether that server has a live session under that provider. */
	const serverProviderPairs = new Map<string, { server: string; provider: string; serverId: string; epKey: string }>();
	const serverOpenCounts = new Map<string, number>();
	const serverOnline = new Map(servers.map((v) => [v.id, v.online]));

	const activeServers: GraphServer[] = [];
	for (const v of servers) {
		const vid = `v:${v.id}`;
		const nameOf = (provider: string, id: string) => v.modelName?.(provider, id) || bareModelId(provider, id);
		const allOpen = v.sessions.filter((s) => !s.closed);
		let open = allOpen;
		if (opts.activeOnly) {
			const openById = new Map(allOpen.map((s) => [s.id, s]));
			const keep = new Set<string>();
			for (const s of allOpen) {
				const activity = v.activity(s.id);
				if (isLive(activity) || activity === "done") keep.add(s.id);
			}
			for (const r of v.runs ?? []) {
				if (r.running && openById.has(r.sessionId)) keep.add(r.sessionId);
			}
			for (const id of [...keep]) {
				let cur = openById.get(id)?.parentId;
				// Stop once `cur` is already in `keep`: its ancestors are either already added or queued in `[...keep]`,
				// keeping the total walk O(N) and cycle-safe even on deep parent chains.
				while (cur && openById.has(cur) && !keep.has(cur)) {
					keep.add(cur);
					cur = openById.get(cur)?.parentId;
				}
			}
			open = allOpen.filter((s) => keep.has(s.id));
			if (!open.length) continue;
		}
		activeServers.push(v);
		add({ id: vid, kind: "server", server: v.id, label: v.name, count: 0, parent: null, w: CARD_W.server, h: CARD_H, host: v.host, online: v.online });
		serverOpenCounts.set(vid, open.length);
		const ids = new Set(open.map((s) => s.id));
		const byId = new Map(open.map((s) => [s.id, s]));
		const sessionEpKey = new Map<string, string>();
		const groupBySession = new Map<string, string>();
		for (const g of v.groups ?? []) {
			if (!g.name) continue;
			for (const m of g.members) {
				if (!groupBySession.has(m)) groupBySession.set(m, g.name);
			}
		}

		for (const s of open) {
			const ep = v.endpoint?.(s.provider);
			const ek = endpointKey(s.provider, ep);
			sessionEpKey.set(s.id, ek);
			const pid = providerCardId(ek);
			const mid = modelCardId(ek, s.model);
			const pName = ep?.name?.trim() || v.providerName?.(s.provider) || providerDisplayName([], s.provider);

			const existingP = cards.get(pid);
			if (!existingP) {
				add({
					id: pid,
					kind: "provider",
					server: v.id,
					servers: [v.id],
					label: s.provider,
					name: pName,
					count: 0,
					parent: null,
					w: CARD_W.provider,
					h: CARD_H,
					ep: {
						baseUrl: ep?.baseUrl,
						api: ep?.api,
						host: ep?.baseUrl ? hostOfUrl(ep.baseUrl) : undefined,
						byServer: { [v.id]: s.provider },
					},
				});
			} else {
				if (!existingP.servers!.includes(v.id)) existingP.servers!.push(v.id);
				existingP.ep!.byServer[v.id] = s.provider;
				// prefer an online server's display name / primary reference over an offline one
				if (!serverOnline.get(existingP.server) && v.online) {
					existingP.server = v.id;
					existingP.label = s.provider;
					existingP.name = pName;
				}
			}
			const pairKey = `${vid}->${pid}`;
			if (!serverProviderPairs.has(pairKey)) serverProviderPairs.set(pairKey, { server: vid, provider: pid, serverId: v.id, epKey: ek });

			const existingM = cards.get(mid);
			if (!existingM) {
				add({
					id: mid,
					kind: "model",
					server: v.id,
					servers: [v.id],
					label: s.model,
					name: nameOf(s.provider, s.model),
					count: 0,
					parent: pid,
					w: CARD_W.model,
					h: CARD_H,
					provider: s.provider,
					account: v.accountName?.(s.provider, s.model),
					brand: brandOf(s.provider, s.model),
				});
				link(pid, mid);
			} else {
				if (!existingM.servers!.includes(v.id)) existingM.servers!.push(v.id);
				if (!serverOnline.get(existingM.server) && v.online) {
					existingM.server = v.id;
					existingM.provider = s.provider;
					existingM.name = nameOf(s.provider, s.model);
					existingM.account = v.accountName?.(s.provider, s.model);
					existingM.brand = brandOf(s.provider, s.model);
				}
			}

			const activity = v.activity(s.id);
			const group = groupBySession.get(s.id);
			add({
				id: `s:${v.id}/${s.id}`,
				kind: "session",
				server: v.id,
				label: s.name ? `@${s.name}` : sessionTitle(s.title),
				count: 1,
				parent: null,
				w: CARD_W.session,
				h: isLive(activity) ? CARD_H_LIVE : CARD_H,
				session: s,
				activity,
				queued: v.queued(s.id),
				...(group ? { group } : {}),
			});
		}
		// every open session hangs under its own model card (so model counts, live paths and detail lists stay accurate);
		// when spawned/branched from another open session on the same server, also keep a non-cyclic spawn edge A → B
		const hasSpawnCycle = (sid: string, parentSid: string): boolean => {
			let cur: string | undefined = parentSid;
			const seen = new Set<string>([sid]);
			while (cur) {
				if (seen.has(cur)) return true;
				seen.add(cur);
				cur = cards.get(cur)?.spawnParent;
			}
			return false;
		};
		for (const s of open) {
			const sid = `s:${v.id}/${s.id}`;
			const ek = sessionEpKey.get(s.id)!;
			const mid = modelCardId(ek, s.model);
			const card = cards.get(sid)!;
			card.parent = mid;
			link(mid, sid);
			if (s.parentId && ids.has(s.parentId) && s.parentId !== s.id) {
				const parentSid = `s:${v.id}/${s.parentId}`;
				if (!hasSpawnCycle(sid, parentSid)) {
					card.spawnParent = parentSid;
					spawnEdges.push({ id: `sp:${parentSid}|${sid}`, kind: "spawn", from: parentSid, to: sid, weight: 1, live: false });
				}
			}
		}
		const roleCards = collectServerRoles(v, byId);
		const visibleRoles = new Set<string>();
		for (const r of v.runs ?? []) {
			const from = `s:${v.id}/${r.sessionId}`;
			if (!cards.has(from)) continue; // a closed chat's calls are not on the map
			if (!isVisibleDelegateRun(r, runVis)) continue;
			// one card per role and model per server (role files and the delegate policy belong to a server), so the line from
			// a chat says which model its subagent ran on
			const rid = roleCardId(v.id, r.role, r.model);
			visibleRoles.add(rid);
			const k = `${from}|${rid}`;
			const e = delegateEdges.get(k) ?? { id: `d:${k}`, kind: "delegate" as const, from, to: rid, weight: 0, live: false };
			e.weight++;
			if (r.running) e.live = true;
			delegateEdges.set(k, e);
		}
		for (const rid of visibleRoles) {
			const role = roleCards.get(rid);
			if (role) cards.set(rid, role);
		}
	}
	return layout(cards, activeServers, [...serverProviderPairs.values()], serverOpenCounts, spawnEdges, [...delegateEdges.values()], opts);
}

/**
 * Build one model's rows. A branch keeps its depth column, but its first child can sit beside it
 * instead of consuming another full row. A branch calling a subagent needs clear space to its right.
 * Fill the remaining cells column-first, in urgency order, with standalone callers nearest the roles.
 */
function chatGrid(branches: Card[], leaves: Card[], lanes: number, calls: Set<string>, depth: (id: string) => number) {
	const rows: Card[][] = [];
	const reserved = new Set<number>();
	// Depth-first order keeps siblings together. Only a direct child can join the preceding branch row.
	let previous: Card | undefined;
	for (const c of branches) {
		const caller = calls.has(c.id);
		if (!previous || previous.id !== c.spawnParent || calls.has(previous.id) || caller) rows.push([]);
		rows[rows.length - 1]![depth(c.id)] = c;
		if (caller) reserved.add(rows.length - 1);
		previous = c;
	}
	// Reserve the rightmost cell of a row for each standalone caller before filling the gaps.
	const callers = leaves.filter((c) => calls.has(c.id));
	let index = 0;
	for (const c of callers) {
		while (index < rows.length && (reserved.has(index) || rows[index]!.length >= lanes)) index++;
		(rows[index++] ??= [])[lanes - 1] = c;
	}
	const grid = leaves.filter((c) => !calls.has(c.id));
	let free = 0;
	for (const [r, row] of rows.entries()) {
		if (reserved.has(r)) continue;
		for (let i = 0; i < lanes; i++) if (!row[i]) free++;
	}
	while (free < grid.length) { rows.push([]); free += lanes; }
	let i = 0;
	for (let lane = 0; lane < lanes && i < grid.length; lane++) {
		for (const [r, row] of rows.entries()) {
			if (i === grid.length) break;
			if (!reserved.has(r) && !row[lane]) row[lane] = grid[i++]!;
		}
	}
	return rows;
}

function busRoute(c: Card, cols: Graph["cols"], dy: number) {
	// An all-caller block can start in a later column. The bus always leaves through the model gap.
	const model = cols[c.col - c.lane! - 1]!;
	return { dy, gx: model.x + model.w + COMPACT_GAP - c.x, sx: cols[c.col]!.x - COMPACT_GAP / 2 - c.x };
}

function layout(
	cards: Map<string, Card>,
	servers: GraphServer[],
	serverLinks: { server: string; provider: string; serverId: string; epKey: string }[],
	serverOpenCounts: Map<string, number>,
	spawns: Edge[],
	delegates: Edge[],
	opts: LayoutOpts,
): Graph {
	const get = (id: string) => cards.get(id)!;
	const spawnChildren = new Map<string, string[]>();
	for (const e of spawns) {
		let list = spawnChildren.get(e.from);
		if (!list) spawnChildren.set(e.from, (list = []));
		list.push(e.to);
	}
	const depthCache = new Map<string, number>();
	const spawnDepth = (id: string): number => {
		const hit = depthCache.get(id);
		if (hit !== undefined) return hit;
		const p = get(id).spawnParent;
		const d = p && cards.has(p) ? spawnDepth(p) + 1 : 0;
		depthCache.set(id, d);
		return d;
	};
	const count = (id: string): number => {
		const c = get(id);
		if (c.kind === "session") return 1;
		c.count = c.children.reduce((a, k) => a + count(k), 0);
		if (c.kind === "model") c.workingCount = c.children.filter(k => isWorking(get(k).activity)).length;
		return c.count;
	};
	/** Best (lowest) urgency rank in a card's own tree subtree (provider → model → sessions on that model). */
	const rankCache = new Map<string, number>();
	const subtreeRank = (id: string): number => {
		const hit = rankCache.get(id);
		if (hit !== undefined) return hit;
		const c = get(id);
		let best = c.kind === "session" ? RANK[c.activity!] : 5;
		for (const k of c.children) best = Math.min(best, subtreeRank(k));
		rankCache.set(id, best);
		return best;
	};
	/** Best urgency rank across a session and all sessions spawned from it (including across models). */
	const spawnRankCache = new Map<string, number>();
	const spawnSubtreeRank = (id: string): number => {
		const hit = spawnRankCache.get(id);
		if (hit !== undefined) return hit;
		let best = RANK[get(id).activity!];
		for (const k of spawnChildren.get(id) ?? []) best = Math.min(best, spawnSubtreeRank(k));
		spawnRankCache.set(id, best);
		return best;
	};
	/** Best urgency rank across a session and its spawned descendants on the same model. */
	const sameModelRankCache = new Map<string, number>();
	const sameModelClusterRank = (id: string): number => {
		const hit = sameModelRankCache.get(id);
		if (hit !== undefined) return hit;
		const c = get(id);
		let best = RANK[c.activity!];
		for (const k of spawnChildren.get(id) ?? []) {
			if (get(k).parent === c.parent) best = Math.min(best, sameModelClusterRank(k));
		}
		sameModelRankCache.set(id, best);
		return best;
	};
	// Initial placement prioritises urgent work. Live updates retain a reader's place; new siblings follow in urgency order.
	const prior = opts.previous?.order;
	const readingOrder = (a: string, b: string) => (prior?.get(a) ?? Number.MAX_SAFE_INTEGER) - (prior?.get(b) ?? Number.MAX_SAFE_INTEGER);
	const compareCluster = (a: string, b: string) =>
		readingOrder(a, b) || sameModelClusterRank(a) - sameModelClusterRank(b)
		|| spawnSubtreeRank(a) - spawnSubtreeRank(b)
		|| RANK[get(a).activity!] - RANK[get(b).activity!]
		|| get(b).session!.updatedAt - get(a).session!.updatedAt;
	const order = (a: string, b: string) => {
		const fixed = readingOrder(a, b);
		if (fixed) return fixed;
		const x = get(a), y = get(b);
		if (x.kind === "session" && y.kind === "session") return subtreeRank(a) - subtreeRank(b) || RANK[x.activity!] - RANK[y.activity!] || y.session!.updatedAt - x.session!.updatedAt;
		return subtreeRank(a) - subtreeRank(b) || y.count - x.count || x.name.localeCompare(y.name);
	};
	let cursor = 0, maxCol = 0;
	const maxLanes = Math.max(1, Math.floor(opts.lanes ?? 1));
	const compact = maxLanes > 1 && [...serverOpenCounts.values()].reduce((sum, n) => sum + n, 0) >= WRAP_MIN;
	const gap = compact ? COMPACT_GAP : COL_GAP;
	// Two 20px lines in an 8px frame, plus the same 24px activity row (GraphView .compact).
	if (compact) for (const c of cards.values()) c.h -= 16;
	const calls = new Set(delegates.map((e) => e.from));
	/** The bus line's height for each wrapped chat, set once the columns have their x. */
	const busY = new Map<string, number>();
	/**
	 * Leaves take the next row; a card with children aligns horizontally with its first (topmost, highest-urgency) child
	 * so the active flow runs along a straight top spine while idle/older items deepen downward.
	 * An unwrapped chat gets its own row. In a grid, lines to later columns share a bus above the model's rows.
	 */
	const place = (id: string, col: number) => {
		const c = get(id);
		c.col = col;
		maxCol = Math.max(maxCol, col);
		if (!c.children.length) { c.y = cursor + c.h / 2; cursor += c.h + ROW_GAP; return; }
		const top = cursor;
		if (c.kind === "model") {
			const leaves: string[] = [], heads: string[] = [], branches: string[] = [];
			for (const k of c.children) {
				const sp = get(k).spawnParent;
				if (compact && !sp && !spawnChildren.has(k)) leaves.push(k);
				else if (!sp || get(sp).parent !== id) heads.push(k);
			}
			const emit = (k: string) => {
				branches.push(k);
				const kids = (spawnChildren.get(k) ?? []).filter((x) => get(x).parent === id).sort(compareCluster);
				for (const kid of kids) emit(kid);
			};
			for (const head of heads.sort(compareCluster)) emit(head);
			c.children = [...branches, ...leaves.sort(order)];
			if (!compact) {
				for (const k of c.children) {
					const kc = get(k);
					kc.col = col + 1 + spawnDepth(k);
					maxCol = Math.max(maxCol, kc.col);
					kc.y = cursor + kc.h / 2;
					cursor += kc.h + ROW_GAP;
				}
			} else {
				const rows = chatGrid(branches.map(get), leaves.map(get), Math.min(maxLanes, c.children.length), calls, spawnDepth);
				const bus = cursor + BUS_GAP / 4;
				if (rows.some((row) => row.length > 1)) cursor += BUS_GAP;
				for (const row of rows) {
					const h = row.reduce((h, chat) => Math.max(h, chat.h), 0);
					row.forEach((chat, lane) => {
						chat.col = col + 1 + lane;
						if (lane) {
							chat.lane = lane;
							busY.set(chat.id, bus);
						}
						chat.y = cursor + h / 2;
						maxCol = Math.max(maxCol, chat.col);
					});
					cursor += h + ROW_GAP;
				}
			}
		} else {
			c.children.sort(order);
			for (const k of c.children) place(k, col + 1);
		}
		c.y = Math.min(...c.children.map((k) => get(k).y));
		// a card taller than its first child would reach into the rows above:
		// move what is under it down so it stays level with its top child without overlapping the row above or below
		const lift = top + c.h / 2 - c.y;
		if (lift > 0) {
			const down = (id: string) => {
				for (const k of get(id).children) {
					get(k).y += lift;
					const b = busY.get(k);
					if (b !== undefined) busY.set(k, b + lift);
					down(k);
				}
			};
			down(id);
			c.y += lift;
			cursor = Math.max(cursor + lift, top + c.h + ROW_GAP);
		}
	};

	// count sessions per server directly (shared provider/model trees can span multiple servers)
	const serverBestRank = new Map<string, number>();
	for (const c of cards.values()) {
		if (c.kind !== "session") continue;
		const prev = serverBestRank.get(c.server) ?? 5;
		serverBestRank.set(c.server, Math.min(prev, RANK[c.activity!]));
	}
	for (const v of servers) {
		const root = get(`v:${v.id}`);
		root.col = 0;
		root.count = serverOpenCounts.get(root.id) ?? 0;
	}
	// active servers rise to the top of column 0 so the working path runs straight across; ties keep the user's server order
	const origServerIndex = new Map(servers.map((v, i) => [v.id, i]));
	const sortedServers = [...servers].sort((a, b) => {
		const ra = serverBestRank.get(a.id) ?? (a.online ? 5 : 6);
		const rb = serverBestRank.get(b.id) ?? (b.online ? 5 : 6);
		return readingOrder(`v:${a.id}`, `v:${b.id}`) || ra - rb || (origServerIndex.get(a.id) ?? 0) - (origServerIndex.get(b.id) ?? 0);
	});

	// order shared providers: active ones first (aligned with the top spine), then by server barycenter to minimize crossings
	const serverIndex = new Map(sortedServers.map((v, i) => [v.id, i]));
	const bary = (c: Card) => {
		const list = c.servers ?? [c.server];
		return list.reduce((sum, sid) => sum + (serverIndex.get(sid) ?? 0), 0) / list.length;
	};
	const providers = [...cards.values()].filter((c) => c.kind === "provider");
	for (const p of providers) count(p.id);
	providers.sort((a, b) => readingOrder(a.id, b.id) || subtreeRank(a.id) - subtreeRank(b.id) || bary(a) - bary(b) || b.count - a.count || a.name.localeCompare(b.name));
	for (const p of providers) place(p.id, 1);

	// subagent cards sit in the rightmost column beside their calling chats, grouped per (server, role);
	// running roles and roles called by the top (active) chats sit at the top horizontal spine
	const roles = [...cards.values()].filter((c) => c.kind === "subagent");
	const roleGroups = new Map<string, Card[]>();
	for (const r of roles) {
		const gk = `${r.server}\u0000${r.label}`;
		let list = roleGroups.get(gk);
		if (!list) roleGroups.set(gk, (list = []));
		list.push(r);
	}
	const delegatesByTo = new Map<string, Edge[]>();
	for (const e of delegates) {
		let list = delegatesByTo.get(e.to);
		if (!list) delegatesByTo.set(e.to, (list = []));
		list.push(e);
	}
	const runs = [...roleGroups.values()].map((g) => {
		const edges = g.flatMap((r) => delegatesByTo.get(r.id) ?? []);
		const ys = edges.map((e) => get(e.from).y);
		const liveYs = edges.filter((e) => e.live).map((e) => get(e.from).y);
		const live = g.some((r) => r.running! > 0);
		const cardMeanY = new Map<string, number>();
		for (const r of g) {
			const cys = (delegatesByTo.get(r.id) ?? []).map((e) => get(e.from).y);
			cardMeanY.set(r.id, cys.length ? cys.reduce((a, b) => a + b, 0) / cys.length : 0);
		}
		const sortedCards = g.sort((a, b) => {
			const aRun = Number((a.running ?? 0) > 0);
			const bRun = Number((b.running ?? 0) > 0);
			if (aRun !== bRun) return bRun - aRun;
			if (live && aRun) return b.last! - a.last! || a.id.localeCompare(b.id);
			return cardMeanY.get(a.id)! - cardMeanY.get(b.id)! || b.last! - a.last! || a.id.localeCompare(b.id);
		});
		return {
			cards: sortedCards,
			live,
			topY: Math.min(...(liveYs.length ? liveYs : ys)),
			meanY: ys.reduce((a, b) => a + b, 0) / ys.length,
		};
	});
	// Live role groups stay at the top spine by earliest caller (`topY`); idle groups sort by barycenter (`meanY`) to reduce crossings.
	runs.sort((a, b) => {
		if (a.live !== b.live) return Number(b.live) - Number(a.live);
		return (a.live ? a.topY - b.topY || a.meanY - b.meanY : a.meanY - b.meanY || a.topY - b.topY)
			|| a.cards[0]!.server.localeCompare(b.cards[0]!.server)
			|| a.cards[0]!.label.localeCompare(b.cards[0]!.label);
	});
	let below = 0;
	for (const g of runs) {
		const groupH = g.cards.reduce((sum, r) => sum + r.h, 0) + ROW_GAP * Math.max(0, g.cards.length - 1);
		let y = g.live ? Math.max(below, g.topY - g.cards[0]!.h / 2) : Math.max(0, below, g.meanY - groupH / 2);
		for (const r of g.cards) { r.y = y + r.h / 2; y += r.h + ROW_GAP; }
		below = y;
	}
	if (runs.length) cursor = Math.max(cursor, below);
	for (const r of roles) r.col = maxCol + 1;

	// place servers stacked tightly on the left, with the top (active) server level with the top provider
	const rightBottom = Math.max(0, cursor - ROW_GAP);
	const rightCards = [...cards.values()].filter((c) => c.kind !== "server");
	let sy = sortedServers.length && providers.length ? providers[0]!.y - get(`v:${sortedServers[0]!.id}`).h / 2 : 0;
	if (sy < 0 && rightCards.length) {
		const shift = -sy;
		for (const c of rightCards) c.y += shift;
		for (const [k, b] of busY) busY.set(k, b + shift);
		cursor += shift;
		sy = 0;
	} else if (sy < 0) {
		sy = 0;
	}
	for (const v of sortedServers) {
		const sv = get(`v:${v.id}`);
		sv.y = sy + sv.h / 2;
		sy += sv.h + ROW_GAP;
	}
	const totalH = Math.max(rightBottom, sy - ROW_GAP, Math.max(0, cursor - ROW_GAP));

	// Preserve the model's column-first child order, not the order of the wrapped rows or manual pins.
	const natural = new Map<string, number>();
	sortedServers.forEach((v, i) => natural.set(`v:${v.id}`, i));
	providers.forEach((p, i) => {
		natural.set(p.id, i);
		p.children.forEach((id, j) => {
			natural.set(id, j);
			get(id).children.forEach((chat, k) => natural.set(chat, k));
		});
	});

	// one width per column, the widest card's (a long model id widens its column, up to `maxW`; never below its kind's width)
	const cols: { x: number; w: number }[] = [];
	for (const c of cards.values()) {
		const w = Math.max(c.w, Math.min(opts.maxW ?? CARD_W_MAX, opts.widths?.(c) ?? 0));
		cols[c.col] = { x: 0, w: Math.max(cols[c.col]?.w ?? 0, w) };
	}
	let x = 0;
	for (const col of cols) if (col) { col.x = x; x += col.w + gap; }
	for (const c of cards.values()) {
		c.w = cols[c.col]!.w;
		c.x = cols[c.col]!.x + c.w / 2;
		const by = busY.get(c.id);
		// the bus enters over the block's first column; the spine runs down the middle of the gap left of this column
		if (by !== undefined && c.lane) c.bus = busRoute(c, cols, by - c.y);
		const pin = opts.pins?.[c.id];
		if (pin) { c.x = pin.x; c.y = pin.y; c.bus = undefined; } // moved by hand: a plain line to wherever it is
	}

	// live: actively computing (`working`) chats, their ancestor models/providers/servers;
	// held: paths leading only to `asking` chats (waiting for user input — calm solid line, no green sparks).
	const liveTree = (id: string): boolean => {
		const c = get(id);
		let on = c.kind === "session" && isWorking(c.activity);
		for (const k of c.children) on = liveTree(k) || on;
		c.live = on;
		return on;
	};
	const heldSet = new Set<string>();
	const heldTree = (id: string): boolean => {
		const c = get(id);
		let on = c.kind === "session" && c.activity === "asking";
		for (const k of c.children) on = heldTree(k) || on;
		if (on && !c.live) heldSet.add(id);
		return on;
	};
	for (const p of providers) {
		liveTree(p.id);
		heldTree(p.id);
	}
	const serverLive = new Set<string>();
	const serverProviderLive = new Set<string>();
	const serverProviderHeld = new Set<string>();
	for (const c of cards.values()) {
		if (c.kind !== "session" || !isLive(c.activity)) continue;
		const working = isWorking(c.activity);
		if (working) serverLive.add(c.server);
		// find its ancestor provider card so only that server's own server→provider edge lights up
		let p = c.parent;
		while (p && get(p).kind === "session") p = get(p).parent;
		if (p && get(p).kind === "model") p = get(p).parent;
		if (p && get(p).kind === "provider") {
			const pair = `v:${c.server}->${p}`;
			if (working) serverProviderLive.add(pair);
			else serverProviderHeld.add(pair);
		}
	}
	for (const v of servers) get(`v:${v.id}`).live = serverLive.has(v.id);
	for (const r of roles) r.live = r.running! > 0;

	const edges: Edge[] = [];
	for (const sp of serverLinks) {
		const pair = `${sp.server}->${sp.provider}`;
		const live = serverProviderLive.has(pair);
		const held = !live && serverProviderHeld.has(pair);
		edges.push({
			id: `t:${pair}`,
			kind: "tree",
			from: sp.server,
			to: sp.provider,
			weight: 1,
			live,
			...(held ? { held: true } : {}),
		});
	}
	for (const c of cards.values())
		for (const k of c.children) {
			const live = get(k).live;
			const held = !live && heldSet.has(k);
			edges.push({ id: `t:${k}`, kind: "tree", from: c.id, to: k, weight: 1, live, ...(held ? { held: true } : {}) });
		}
	// Spawn edges are structural lineage only (always quiet dashed at rest; active handoffs pulse in the overlay).
	for (const e of spawns) edges.push({ ...e, live: false });
	edges.push(...delegates);
	return { cards, edges, bands: [], compact, order: natural, lanes: maxLanes, cols, width: Math.max(0, x - gap), height: Math.max(0, totalH) };
}

/** A drawn line: cubic curves and straight runs, each from where the last one ended. */
type Seg = { c: true; p: number[] } | { c: false; p: number[] };
const KAPPA = 0.5523; // a quarter circle as a cubic
/** Corner radius where a routed line turns (bus → spine → card). */
const TURN = 8;

type EdgeRoute = "direct" | "elbow";

/** Orthogonal runs with small rounded corners. Direct links stop at the arrow tip;
 * tree elbows meet the border and follow the shared column spines and wrapped bus.
 * `p` < 1 draws only the first part of the route as it grows from `a` toward `b`.
 */
export function edgePath(a: Card, b: Card, p = 1, style: EdgeRoute = "direct"): string {
	let segs = edgeSegs(a, b, style);
	if (p < 1) segs = cut(segs, Math.max(0, p));
	const r = (n: number) => Math.round(n * 100) / 100;
	let d = `M${r(segs[0]!.p[0]!)} ${r(segs[0]!.p[1]!)}`;
	for (const s of segs) d += s.c ? `C${r(s.p[2]!)} ${r(s.p[3]!)} ${r(s.p[4]!)} ${r(s.p[5]!)} ${r(s.p[6]!)} ${r(s.p[7]!)}` : `L${r(s.p[2]!)} ${r(s.p[3]!)}`;
	return d;
}

/** How long a line is, in graph px: what the work running along it takes to cross it. */
export function edgeLength(a: Card, b: Card, style: EdgeRoute = "direct"): number {
	return edgeSegs(a, b, style).reduce((n, s) => n + segLen(s), 0);
}

/** Point at arc-length fraction `t` (`0..1`) along the line from `a` to `b`, for rAF-driven peer handoff packets. */
export function edgePoint(a: Card, b: Card, t: number, style: EdgeRoute = "direct"): { x: number; y: number } {
	const segs = edgeSegs(a, b, style);
	const clamped = Math.max(0, Math.min(1, t));
	if (clamped <= 0) return { x: segs[0]!.p[0]!, y: segs[0]!.p[1]! };
	const partial = clamped < 1 ? cut(segs, clamped) : segs;
	const last = partial[partial.length - 1]!;
	return last.c ? { x: last.p[6]!, y: last.p[7]! } : { x: last.p[2]!, y: last.p[3]! };
}

function edgeSegs(a: Card, b: Card, style: EdgeRoute): Seg[] {
	const ax = a.x + a.w / 2;
	if (style === "elbow" && b.x - b.w / 2 > ax + 8) {
		const bx = b.x - b.w / 2;
		const first = b.bus ? b.x + b.bus.gx : bx; // the block's first column: the spine sits in the gap before it
		// when a model line skips across empty column(s) to a deeper child session, keep its spine in the gap right after `a`
		const gap = b.lane ? COMPACT_GAP : COL_GAP; // a pinned chat keeps its lane but not its bus
		const mx = !b.bus && a.col !== undefined && b.col !== undefined && b.col > a.col + 1 && bx - ax > gap
			? ax + gap / 2
			: (ax + first) / 2;
		const pts = b.bus
			? [[ax, a.y], [mx, a.y], [mx, b.y + b.bus.dy], [b.x + b.bus.sx, b.y + b.bus.dy], [b.x + b.bus.sx, b.y], [bx, b.y]]
			: [[ax, a.y], [mx, a.y], [mx, b.y], [bx, b.y]];
		return squared(pts as [number, number][]);
	}

	const { x: bx, dir } = edgeTip(a, b);
	const reverse = b.x + b.w / 2 < a.x - a.w / 2 - 8;
	const start = reverse ? a.x - a.w / 2 : ax;
	// Same-column links return through the right gutter. Packed branches turn early to avoid neighbours.
	const spine = dir < 0 && !reverse ? Math.max(start, bx) + COMPACT_GAP / 2
		: b.bus && b.spawnParent === a.id && !reverse ? start + (bx - start) / 3
		// A delegate spanning several columns should turn in the gutter before the subagent, not behind a chat.
		: dir > 0 && b.kind === "subagent" && b.col > a.col + 1 && bx - start > COL_GAP ? bx - COMPACT_GAP / 2
		: (start + bx) / 2;
	return squared([[start, a.y], [spine, a.y], [spine, b.y], [bx, b.y]]);
}

/** Where a line ends and which way it points there (1 right, -1 left): for the chevron on a delegate call. */
export function edgeTip(a: Card, b: Card): { x: number; y: number; dir: 1 | -1 } {
	if (b.x - b.w / 2 > a.x + a.w / 2 + 8) return { x: b.x - b.w / 2 - 2, y: b.y, dir: 1 };
	return { x: b.x + b.w / 2 + 2, y: b.y, dir: -1 };
}

/**
 * Straight runs through `pts` (each one level or upright), the corners rounded: a quarter circle of `TURN`, smaller where
 * a run is too short for it (two cards almost level get a soft step, not a hook).
 */
function squared(input: [number, number][]): Seg[] {
	// drop repeated points and the middle of three in a line: no zero-length runs, no corner that does not turn
	const pts: [number, number][] = [];
	for (const q of input) {
		const l = pts[pts.length - 1];
		if (l && Math.abs(l[0] - q[0]) < 0.01 && Math.abs(l[1] - q[1]) < 0.01) continue;
		const m = pts[pts.length - 2];
		if (m && l && ((Math.abs(m[0] - l[0]) < 0.01 && Math.abs(l[0] - q[0]) < 0.01) || (Math.abs(m[1] - l[1]) < 0.01 && Math.abs(l[1] - q[1]) < 0.01))) pts.pop();
		pts.push(q);
	}
	if (pts.length < 2) return [{ c: false, p: [...input[0]!, ...input[input.length - 1]!] }];
	const segs: Seg[] = [];
	let [cx, cy] = pts[0]!;
	for (let i = 1; i < pts.length - 1; i++) {
		const [px, py] = pts[i - 1]!, [x, y] = pts[i]!, [nx, ny] = pts[i + 1]!;
		const lin = Math.hypot(x - px, y - py), lout = Math.hypot(nx - x, ny - y);
		const r = Math.min(TURN, lin / 2, lout / 2);
		const [ix, iy] = [(x - px) / lin, (y - py) / lin], [ox, oy] = [(nx - x) / lout, (ny - y) / lout];
		const [sx, sy] = [x - ix * r, y - iy * r], [ex, ey] = [x + ox * r, y + oy * r];
		segs.push({ c: false, p: [cx, cy, sx, sy] });
		const k = r * (1 - KAPPA);
		segs.push({ c: true, p: [sx, sy, x - ix * k, y - iy * k, x + ox * k, y + oy * k, ex, ey] });
		[cx, cy] = [ex, ey];
	}
	const [lx, ly] = pts[pts.length - 1]!;
	segs.push({ c: false, p: [cx, cy, lx, ly] });
	const runs = segs.filter((s) => s.c || Math.hypot(s.p[2]! - s.p[0]!, s.p[3]! - s.p[1]!) > 0.01);
	// Dragging cards together can collapse a whole return route to a single point.
	return runs.length ? runs : segs;
}

/** The first `p` of a line, by length: whole segments, then the one it stops in, cut short. */
function segLen(s: Seg): number {
	if (!s.c) return Math.hypot(s.p[2]! - s.p[0]!, s.p[3]! - s.p[1]!);
	let l = 0, [px, py] = [s.p[0]!, s.p[1]!];
	for (let i = 1; i <= 8; i++) {
		const [x, y] = splitCubic(s.p, i / 8).slice(6);
		l += Math.hypot(x! - px, y! - py);
		[px, py] = [x!, y!];
	}
	return l;
}
function cut(segs: Seg[], p: number): Seg[] {
	const lens = segs.map(segLen);
	let left = p * lens.reduce((a, b) => a + b, 0);
	const out: Seg[] = [];
	for (const [i, s] of segs.entries()) {
		const l = lens[i]!;
		if (left >= l && i < segs.length - 1) { out.push(s); left -= l; continue; }
		const t = l ? Math.min(1, left / l) : 0;
		out.push(s.c ? { c: true, p: splitCubic(s.p, t) } : { c: false, p: [s.p[0]!, s.p[1]!, s.p[0]! + (s.p[2]! - s.p[0]!) * t, s.p[1]! + (s.p[3]! - s.p[1]!) * t] });
		break;
	}
	return out;
}

/** The first part of a cubic Bézier, up to `t` (de Casteljau): the same curve, cut short. */
export function splitCubic([x0, y0, x1, y1, x2, y2, x3, y3]: number[], t: number): number[] {
	const l = (a: number, b: number) => a + (b - a) * t;
	const [ax, ay, bx, by, cx, cy] = [l(x0!, x1!), l(y0!, y1!), l(x1!, x2!), l(y1!, y2!), l(x2!, x3!), l(y2!, y3!)];
	const [dx, dy, ex, ey] = [l(ax, bx), l(ay, by), l(bx, cx), l(by, cy)];
	const r = (n: number) => Math.round(n * 100) / 100;
	return [x0!, y0!, r(ax), r(ay), r(dx), r(dy), r(l(dx, ex)), r(l(dy, ey))];
}

/**
 * When each new card and line shows, so a branch grows from left to right: a line starts drawing once the card it leaves
 * has appeared, and the card at its end appears when the line reaches it. `known` holds the cards already on screen (and
 * when they appear, which may still be ahead); a card with no line into it (a new server) appears at `now`.
 * Returns when each fresh card appears and each fresh line starts, in ms on the same clock as `now`.
 */
export function growthPlan(
	g: Pick<Graph, "cards" | "edges">,
	known: (id: string) => number | undefined,
	knownEdge: (id: string) => boolean,
	now: number,
	{ lead, draw }: { lead: number; draw: number },
): { cards: Map<string, number>; edges: Map<string, number> } {
	const cards = new Map<string, number>();
	const edges = new Map<string, number>();
	const into = new Map<string, Edge[]>();
	for (const e of g.edges) {
		if (!g.cards.has(e.from) || e.from === e.to) continue;
		let list = into.get(e.to);
		if (!list) into.set(e.to, (list = []));
		list.push(e);
	}
	const visiting = new Set<string>();
	/** A line leaves its card a moment after the card starts to show (at once from a card already there). */
	const start = (from: string) => Math.max(now, appear(from) + lead);
	const appear = (id: string): number => {
		const k = known(id);
		if (k !== undefined) return k;
		const hit = cards.get(id);
		if (hit !== undefined) return hit;
		if (visiting.has(id)) return now; // never a loop in this graph; if one came, it stops here
		visiting.add(id);
		// the structural tree line (from its model/provider/server) leads; a subagent has only delegate lines
		const ins = into.get(id) ?? [];
		const first = ins.find((e) => e.kind === "tree") ?? ins.find((e) => e.kind !== "delegate") ?? ins[0];
		const at = first ? start(first.from) + draw : now;
		visiting.delete(id);
		cards.set(id, at);
		return at;
	};
	for (const id of g.cards.keys()) appear(id);
	for (const e of g.edges) if (!knownEdge(e.id) && g.cards.has(e.from)) edges.set(e.id, start(e.from));
	return { cards, edges };
}

/**
 * The way out, growth in reverse: the rightmost goes first. A line pulls back into the card it leaves, and a card fades
 * once every line out of it has pulled back; the line into it follows. `gone` are the cards that left the layout,
 * `edges` the lines that did (their ends may stay). Returns when each card starts to fade and each line to pull back.
 */
export function leavePlan(
	gone: ReadonlySet<string>,
	edges: Edge[],
	now: number,
	{ fade, retract }: { fade: number; retract: number },
): { cards: Map<string, number>; edges: Map<string, number> } {
	const cards = new Map<string, number>();
	const lines = new Map<string, number>();
	const out = new Map<string, Edge[]>();
	for (const e of edges) {
		let list = out.get(e.from);
		if (!list) out.set(e.from, (list = []));
		list.push(e);
	}
	const visiting = new Set<string>();
	const leave = (id: string): number => {
		const hit = cards.get(id);
		if (hit !== undefined) return hit;
		if (visiting.has(id)) return now;
		visiting.add(id);
		const at = Math.max(now, ...(out.get(id) ?? []).map((e) => line(e) + retract));
		visiting.delete(id);
		cards.set(id, at);
		return at;
	};
	const line = (e: Edge): number => {
		const hit = lines.get(e.id);
		if (hit !== undefined) return hit;
		const at = gone.has(e.to) ? leave(e.to) + fade : now;
		lines.set(e.id, at);
		return at;
	};
	for (const id of gone) leave(id);
	for (const e of edges) line(e);
	return { cards, edges: lines };
}

/** How long a role's card on a model it no longer uses stays at full strength after its last call. */
export const ROLE_STALE_MS = 60 * 60_000;

/**
 * The subagent cards that step back: a role's card on a model it has moved off. Not running, last called over
 * `ROLE_STALE_MS` ago, and the same role has a card used more recently. A role's newest card never fades, so a role
 * that is simply idle keeps its card as it is.
 */
export function staleRoles(g: Graph, now: number): Set<string> {
	const newest = new Map<string, number>();
	const key = (c: Card) => `${c.server}\u0000${c.label}`;
	for (const c of g.cards.values()) if (c.kind === "subagent") newest.set(key(c), Math.max(newest.get(key(c)) ?? 0, c.last ?? 0));
	const out = new Set<string>();
	for (const c of g.cards.values()) {
		if (c.kind !== "subagent" || c.running) continue;
		const last = c.last ?? 0;
		if (last < newest.get(key(c))! && now - last > ROLE_STALE_MS) out.add(c.id);
	}
	return out;
}

/**
 * The cards that step back, so what is at work (or wants the user) reads first. One rule for every kind:
 *  - a chat at rest (idle: not working, not asking, nothing new to look at)
 *  - a provider or model whose chats are all at rest (or whose connected servers are all offline)
 *  - a role's card with no call running and only resting chats calling it, or on a model it moved off (`staleRoles`)
 *  - everything of a server that is offline, the server card too
 * A server that is online stays (it is the root its lines hang from).
 */
export function quietCards(g: Graph, now: number): Set<string> {
	const out = staleRoles(g, now);
	const down = new Set([...g.cards.values()].filter((c) => c.kind === "server" && !c.online).map((c) => c.server));
	const cardDown = (c: Card) => (c.servers?.length ? c.servers.every((s) => down.has(s)) : down.has(c.server));
	const restCache = new Map<string, boolean>();
	const resting = (c: Card): boolean => {
		const hit = restCache.get(c.id);
		if (hit !== undefined) return hit;
		const res =
			c.kind === "session"
				? c.activity === "idle"
				: c.children.length > 0 && c.children.every((k) => resting(g.cards.get(k)!));
		restCache.set(c.id, res);
		return res;
	};
	for (const c of g.cards.values()) {
		if (cardDown(c)) out.add(c.id);
		else if (c.kind === "session" ? c.activity === "idle" : (c.kind === "provider" || c.kind === "model") && resting(c)) out.add(c.id);
	}
	const callersByTo = new Map<string, string[]>();
	for (const e of g.edges) {
		if (e.kind !== "delegate") continue;
		let list = callersByTo.get(e.to);
		if (!list) callersByTo.set(e.to, (list = []));
		list.push(e.from);
	}
	for (const c of g.cards.values()) {
		if (c.kind !== "subagent" || c.running) continue;
		const callers = callersByTo.get(c.id) ?? [];
		if (callers.every((id) => out.has(id))) out.add(c.id);
	}
	return out;
}

/**
 * The cards a pointer on `id` is about:
 *  - on a server: the providers/models it uses, and only that server's own chats
 *  - on a chat: its branch subtree, its delegate targets, and its path up to its own server only
 *  - on a subagent: its callers and their paths up to its own server only
 *  - on a merged provider or model: all servers connected to it, and all models/chats beneath it
 */
export function related(g: Graph, id: string): Set<string> {
	const out = new Set<string>([id]);
	const target = g.cards.get(id);
	if (!target) return out;
	const treeParents = new Map<string, string[]>();
	const spawnParents = new Map<string, string[]>();
	const spawnChildren = new Map<string, string[]>();
	for (const e of g.edges) {
		if (e.kind === "tree") {
			let list = treeParents.get(e.to);
			if (!list) treeParents.set(e.to, (list = []));
			list.push(e.from);
		} else if (e.kind === "spawn") {
			let ps = spawnParents.get(e.to);
			if (!ps) spawnParents.set(e.to, (ps = []));
			ps.push(e.from);
			let cs = spawnChildren.get(e.from);
			if (!cs) spawnChildren.set(e.from, (cs = []));
			cs.push(e.to);
		}
	}
	const belongsTo = (c: Card, serverId: string) => (c.servers ? c.servers.includes(serverId) : c.server === serverId);
	const upTree = (x: string, serverFilter?: string) => {
		for (const p of treeParents.get(x) ?? []) {
			const pc = g.cards.get(p);
			if (!pc) continue;
			if (serverFilter && pc.kind === "server" && pc.server !== serverFilter) continue;
			if (!out.has(p)) {
				out.add(p);
				upTree(p, serverFilter);
			}
		}
	};
	const upSpawn = (x: string) => {
		for (const p of spawnParents.get(x) ?? []) {
			if (!g.cards.has(p) || out.has(p)) continue;
			out.add(p);
			upSpawn(p);
		}
	};
	const downTree = (x: string, serverFilter?: string) => {
		for (const k of g.cards.get(x)?.children ?? []) {
			const kc = g.cards.get(k);
			if (!kc) continue;
			if (serverFilter && !belongsTo(kc, serverFilter)) continue;
			if (!out.has(k)) {
				out.add(k);
				downTree(k, serverFilter);
			}
		}
	};
	const downSpawn = (x: string) => {
		for (const k of spawnChildren.get(x) ?? []) {
			if (!g.cards.has(k) || out.has(k)) continue;
			out.add(k);
			downSpawn(k);
		}
	};
	if (target.kind === "server") {
		for (const e of g.edges) {
			if (e.from !== id || e.kind !== "tree") continue;
			out.add(e.to);
			downTree(e.to, target.server);
		}
		return out;
	}
	if (target.kind === "session") {
		upTree(id, target.server);
		upSpawn(id);
		downSpawn(id);
		if (target.group) {
			for (const c of g.cards.values()) {
				if (c.kind === "session" && c.server === target.server && c.group === target.group) out.add(c.id);
			}
		}
		for (const e of g.edges) if (e.kind === "delegate" && e.from === id) out.add(e.to);
		return out;
	}
	if (target.kind === "subagent") {
		for (const e of g.edges) {
			if (e.kind === "delegate" && e.to === id) {
				out.add(e.from);
				upTree(e.from, target.server);
				upSpawn(e.from);
			}
		}
		return out;
	}
	upTree(id);
	downTree(id);
	return out;
}

/** Room kept around the graph when it is fitted: the same on every side. */
export const FIT_PAD = { x: 32, y: 32 };
const COMPACT_PAD = { x: 16, y: 16 };
const fitPad = (g: Graph) => g.compact ? COMPACT_PAD : FIT_PAD;
/** Automatic zoom never goes below 50%. An explicit overview can go lower. */
export const FIT_MIN = 0.5;
/** Normal lower bound for manual zoom; only an explicit overview can go below it. */
export const MIN_ZOOM = 0.3;

/** Include the bus above the top row, not just the cards. */
function bounds(g: Graph) {
	let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
	for (const c of g.cards.values()) {
		x0 = Math.min(x0, c.x - c.w / 2); x1 = Math.max(x1, c.x + c.w / 2);
		y0 = Math.min(y0, c.y - c.h / 2, c.y + (c.bus?.dy ?? 0)); y1 = Math.max(y1, c.y + c.h / 2);
	}
	return { x0, y0, w: x1 - x0, h: y1 - y0 };
}
/** How much of 100% the whole graph fits a `w` × `h` view at, across and down (above 1: room to spare). */
function fitScales(g: Graph, w: number, h: number, pad = fitPad(g)) {
	const b = bounds(g);
	return { across: (w - pad.x * 2) / b.w, down: (h - pad.y * 2) / b.h };
}
/** The box around some of the cards, or null when none of them is on the graph. */
function boxOf(g: Graph, ids: Iterable<string>) {
	let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
	for (const id of ids) {
		const c = g.cards.get(id);
		if (!c) continue;
		x0 = Math.min(x0, c.x - c.w / 2); x1 = Math.max(x1, c.x + c.w / 2);
		y0 = Math.min(y0, c.y - c.h / 2); y1 = Math.max(y1, c.y + c.h / 2);
	}
	return x0 === Infinity ? null : { x0, y0, w: x1 - x0, h: y1 - y0 };
}

/** The cards the view is fitted around when the whole graph does not fit: the chats at work or waiting for an answer. */
export const focusCards = (g: Graph): string[] => [...g.cards.values()].filter((c) => c.kind === "session" && isLive(c.activity)).map((c) => c.id);

/**
 * The zoom and offset that show the whole graph in a `w` × `h` view, centred. A way it does not fit even at the floor
 * pans: there the `focus` cards (the chats at work) come into view, centred (their start first when they do not fit
 * either), without pulling an end of the graph past its pad. With nothing to focus, too wide starts at the left (the
 * servers) and too tall stays centred on the middle; too much of both comes to the servers, as the middle of the left
 * edge may hold no card at all.
 */
export function fitView(g: Graph, w: number, h: number, pad = fitPad(g), focus: Iterable<string> = [], minZoom = FIT_MIN): { k: number; x: number; y: number } {
	if (!g.cards.size) return { k: 1, x: pad.x, y: pad.y };
	const b = bounds(g);
	const k = Math.max(minZoom, Math.min(1, (w - pad.x * 2) / b.w, (h - pad.y * 2) / b.h));
	const f = boxOf(g, focus);
	const fy = f ?? (b.w * k > w - pad.x * 2 ? boxOf(g, [...g.cards.values()].filter((c) => c.kind === "server").map((c) => c.id)) : null);
	/** One axis: the view's size, the graph's start and length, the focus box's (if any), the pad. */
	const axis = (size: number, b0: number, bl: number, f0: number | undefined, fl: number | undefined, p: number, plain: number) => {
		if (bl * k <= size - p * 2) return size / 2 - (b0 + bl / 2) * k; // the whole graph fits this way: centred
		if (f0 === undefined || fl === undefined) return plain;
		const want = fl * k <= size - p * 2 ? size / 2 - (f0 + fl / 2) * k : p - f0 * k;
		// the graph's far end stays at the pad or past it, its near end too
		return Math.min(p - b0 * k, Math.max(size - p - (b0 + bl) * k, want));
	};
	return {
		k,
		x: axis(w, b.x0, b.w, f?.x0, f?.w, pad.x, pad.x - b.x0 * k),
		y: axis(h, b.y0, b.h, fy?.y0, fy?.h, pad.y, h / 2 - (b.y0 + b.h / 2) * k),
	};
}

/**
 * Limit long names for each candidate, not just the single column layout. Keep as much room as the
 * height-limited zoom allows; a screen too narrow even at the minimum widths keeps the full names.
 * Search over columns + pins only, then move cards and their bus routes once.
 */
function fitColumns(g: Graph, pins: LayoutOpts["pins"], w: number, h: number) {
	const { across, down } = fitScales(g, w, h);
	const target = g.compact ? Math.max(FIT_MIN, Math.min(1, down)) : FIT_MIN;
	if (across >= target) return;
	const gap = g.compact ? COMPACT_GAP : COL_GAP;
	const fixed: Card[] = [];
	const free = new Set<number>();
	const minimum: number[] = [];
	for (const c of g.cards.values()) {
		minimum[c.col] = Math.max(minimum[c.col] ?? 0, CARD_W[c.kind]);
		if (pins?.[c.id]) fixed.push(c);
		else free.add(c.col);
	}
	const width = (i: number, cap: number) => Math.max(minimum[i]!, Math.min(cap, g.cols[i]!.w));
	const scale = (cap: number) => {
		let x = 0, left = Infinity, right = -Infinity;
		g.cols.forEach((_, i) => {
			const cw = width(i, cap);
			if (free.has(i)) {
				left = Math.min(left, x);
				right = Math.max(right, x + cw);
			}
			x += cw + gap;
		});
		for (const c of fixed) {
			const half = width(c.col, cap) / 2;
			left = Math.min(left, c.x - half);
			right = Math.max(right, c.x + half);
		}
		return (w - fitPad(g).x * 2) / (right - left);
	};
	let lo = g.compact ? 0 : Math.max(...Object.values(CARD_W)), hi = CARD_W_MAX;
	const goal = Math.min(target, scale(lo));
	if (goal < FIT_MIN || goal <= across) return;
	while (hi - lo > 1) {
		const mid = Math.floor((lo + hi) / 2);
		if (scale(mid) >= goal) lo = mid;
		else hi = mid;
	}
	let x = 0;
	g.cols.forEach((col, i) => {
		col.w = width(i, lo);
		col.x = x;
		x += col.w + gap;
	});
	g.width = x - gap;
	for (const c of g.cards.values()) {
		const col = g.cols[c.col]!;
		c.w = col.w;
		if (pins?.[c.id]) continue;
		c.x = col.x + c.w / 2;
		if (c.bus) c.bus = busRoute(c, g.cols, c.bus.dy);
	}
}

/**
 * Compare the original tree with compact grids of up to four chat columns. Keep the simpler layout
 * on a tie, and never push the subagent column out of view to save height.
 */
export function fitGraph(servers: GraphServer[], opts: Omit<LayoutOpts, "lanes" | "maxW">, w: number, h: number): Graph {
	// Measure each card's raw width once across all candidate layouts (text width does not depend on lanes or maxW).
	const rawW = new Map<string, number>();
	const widths = opts.widths
		? (c: Card) => {
				const hit = rawW.get(c.id);
				if (hit !== undefined) return hit;
				const v = opts.widths!(c);
				rawW.set(c.id, v);
				return v;
			}
		: undefined;
	const baseOpts = { ...opts, widths };
	let best = buildGraph(servers, { ...baseOpts, lanes: 1 });
	if (w <= 0 || h <= 0 || !best.cards.size) return best;
	// A taller live row alone must not reshuffle the whole grid. Resize and structural edits choose lanes afresh.
	const prev = opts.previous;
	if (prev?.lanes && prev.cards.size === best.cards.size && [...best.cards].every(([id, c]) => {
		const old = prev.cards.get(id);
		return old && old.parent === c.parent && old.spawnParent === c.spawnParent;
	})) {
		if (prev.lanes > 1) best = buildGraph(servers, { ...baseOpts, lanes: prev.lanes });
		fitColumns(best, opts.pins, w, h);
		return best;
	}
	fitColumns(best, opts.pins, w, h);
	const initial = fitScales(best, w, h);
	// A deep fork can already be wider than the view at 50%. Reuse those columns if the grid
	// does not make it wider, but keep the original phone layout when even manual zoom cannot fit it.
	const minAcross = Math.min(FIT_MIN, Math.max(MIN_ZOOM, initial.across));
	let score = Math.min(1, initial.across, initial.down);
	for (let lanes = 2; lanes <= 4 && score < 1; lanes++) {
		const g = buildGraph(servers, { ...baseOpts, lanes });
		if (!g.compact) break;
		fitColumns(g, opts.pins, w, h);
		const f = fitScales(g, w, h);
		if (f.across < minAcross) break;
		const s = Math.min(1, f.across, f.down);
		if (s > score * 1.03 || (score < FIT_MIN && s >= FIT_MIN)) [best, score] = [g, s];
	}
	return best;
}

/**
 * Whether a wheel event came from a mouse wheel (zoom) rather than two fingers on a trackpad (scroll). Browsers do not
 * say, so this reads the signs a wheel leaves: Firefox counts it in lines, Chrome and Safari report the old
 * `wheelDeltaY` in steps of 120 that is not -3× the pixel delta (a trackpad's always is), and a trackpad scrolls
 * sideways too. With no legacy delta, a whole step of 50 px or more is taken to be a wheel.
 */
export function isMouseWheel(e: Pick<WheelEvent, "deltaMode" | "deltaX" | "deltaY"> & { wheelDeltaY?: number }): boolean {
	if (e.deltaMode !== 0) return true;
	if (e.deltaX !== 0 || e.deltaY === 0) return false;
	const legacy = e.wheelDeltaY;
	if (typeof legacy === "number" && legacy !== 0) return legacy % 120 === 0 && legacy !== -3 * e.deltaY;
	return Number.isInteger(e.deltaY) && Math.abs(e.deltaY) >= 50;
}

/**
 * How briskly a card or the view settles on a new place: a critically damped spring (it never overshoots), about half a
 * second to come to rest. A spring rather than a timed curve so a target that moves again mid-way (a second chat starts,
 * the column re-sorts) bends the path instead of restarting it.
 */
export const SPRING_OMEGA = 12;

/** One exact step of that spring: from `x` moving at `v`, `dt` seconds toward `to`. Returns the new place and speed. */
export function springStep(x: number, v: number, to: number, dt: number, omega = SPRING_OMEGA): [number, number] {
	const d = x - to;
	const c = v + omega * d;
	const e = Math.exp(-omega * dt);
	return [to + (d + c * dt) * e, (c - omega * (d + c * dt)) * e];
}

export const COAST_TAU = 0.22;

/** One exact step of a coast: as velocity decays exponentially over `dt` seconds, return the distance and new velocity. */
export function coastStep(v: number, dt: number): [number, number] {
	const next = v * Math.exp(-dt / COAST_TAU);
	return [(v - next) * COAST_TAU, next];
}

/**
 * The work running along a live line: how many sparks and how long each takes to cross. A constant speed rather than a
 * constant time, so a long line does not rush and a short one does not crawl; sparks spaced evenly, more on a longer line.
 * Durations are rounded so a card easing into place does not restart them every frame.
 */
export function sparkPlan(length: number, call: boolean): { n: number; dur: number } {
	const speed = call ? 187 : 110; // px per second: a call is quick, work on the structure flows calmly
	const dur = Math.round(Math.min(call ? 3.1 : 5.0, Math.max(call ? 1.1 : 1.9, length / speed)) * 10) / 10;
	const n = Math.max(call ? 2 : 1, Math.min(4, Math.round(length / (call ? 110 : 170))));
	return { n, dur };
}

/**
 * Arrow-key navigation between cards in the graph:
 *  - `up` / `down`: steps along the same column by `y` (stays put at the ends).
 *  - `left` / `right`: jumps to the nearest populated column in that direction, preferring a directly connected card
 *    (tree/spawn/delegate) and otherwise the card closest in `y`.
 * When `fromId` is null or absent, picks the topmost leftmost (or focus) card.
 */
export function neighborCard(g: Graph, fromId: string | null, dir: "up" | "down" | "left" | "right"): string | null {
	if (!g.cards.size) return null;
	const cur = fromId ? g.cards.get(fromId) : undefined;
	if (!cur) {
		const focused = focusCards(g);
		if (focused.length) return focused[0]!;
		const sorted = [...g.cards.values()].sort((a, b) => a.col - b.col || a.y - b.y || a.id.localeCompare(b.id));
		return sorted[0]?.id ?? null;
	}
	if (dir === "up" || dir === "down") {
		const sameCol = [...g.cards.values()]
			.filter((c) => c.col === cur.col)
			.sort((a, b) => a.y - b.y || a.id.localeCompare(b.id));
		const idx = sameCol.findIndex((c) => c.id === cur.id);
		const next = sameCol[idx + (dir === "down" ? 1 : -1)];
		return next ? next.id : cur.id;
	}
	const step = dir === "right" ? 1 : -1;
	const linked = new Set<string>();
	for (const e of g.edges) {
		if (e.from === cur.id) linked.add(e.to);
		else if (e.to === cur.id) linked.add(e.from);
	}
	// Try nearest column in `step` direction; if a directly connected card exists in a further column (e.g. model → col 4 child),
	// still prefer the closest connected card in that direction before falling back to any card in the adjacent column.
	const linkedInDir = [...linked]
		.map((id) => g.cards.get(id))
		.filter((c): c is Card => !!c && (step > 0 ? c.col > cur.col : c.col < cur.col));
	if (linkedInDir.length) {
		linkedInDir.sort((a, b) => Math.abs(a.col - cur.col) - Math.abs(b.col - cur.col) || Math.abs(a.y - cur.y) - Math.abs(b.y - cur.y) || a.id.localeCompare(b.id));
		return linkedInDir[0]!.id;
	}
	const inDir = [...g.cards.values()].filter((c) => (step > 0 ? c.col > cur.col : c.col < cur.col));
	if (!inDir.length) return cur.id;
	const targetCol = step > 0 ? Math.min(...inDir.map((c) => c.col)) : Math.max(...inDir.map((c) => c.col));
	const candidates = inDir.filter((c) => c.col === targetCol);
	candidates.sort((a, b) => Math.abs(a.y - cur.y) - Math.abs(b.y - cur.y) || a.id.localeCompare(b.id));
	return candidates[0]!.id;
}
