import { mapRows } from "./json-column.ts";
import { groupHandle, nameKey } from "./member-names.ts";
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import Type, { type Static } from "typebox";
import { badRequest, conflict, notFound } from "./errors.ts";
import type { EventBus } from "./events.ts";

/**
 * A group is a named, split-window arrangement of sessions.
 * The layout is a binary tree: a `pane` shows one session, a `split` divides its area in two.
 * A session lives in at most one group; putting it into another group moves it.
 * A group holds at least two sessions: when one is left alone the group dissolves by itself.
 */
export type Layout =
	| { type: "pane"; sessionId: string }
	| { type: "split"; dir: "row" | "col"; ratio: number; a: Layout; b: Layout };

export const MAX_PANES = 8;
export const MIN_PANES = 2;
const MAX_DEPTH = 8;
const MIN_RATIO = 0.1;
const MAX_RATIO = 0.9;

export interface GroupRecord {
	id: string;
	name: string;
	layout: Layout;
	createdAt: number;
	updatedAt: number;
}

interface GroupRow {
	id: string;
	name: string;
	layout: string;
	created_at: number;
	updated_at: number;
}

const toRecord = (r: GroupRow): GroupRecord => ({
	id: r.id,
	name: r.name,
	layout: JSON.parse(r.layout),
	createdAt: r.created_at,
	updatedAt: r.updated_at,
});

/* ---------- schemas ---------- */

export const LayoutSchema = Type.Unknown({
	description:
		'Binary split tree: { type: "pane", sessionId } | { type: "split", dir: "row"|"col", ratio: 0.1-0.9, a, b }. "row" puts a left of b, "col" puts a above b. Max 8 panes.',
});
export const GroupSchema = Type.Object({
	id: Type.String(),
	name: Type.String(),
	layout: LayoutSchema,
	createdAt: Type.Integer({ description: "Unix ms" }),
	updatedAt: Type.Integer({ description: "Unix ms" }),
});
export const GroupList = Type.Object({ groups: Type.Array(GroupSchema) });
export const CreateGroupBody = Type.Object({
	name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
	layout: LayoutSchema,
	autoName: Type.Optional(Type.Boolean({ description: "The name is only a placeholder: when a system model is set, the server replaces it with a suggested one" })),
});
export const RestoreGroupBody = Type.Object({
	sessionId: Type.String({ minLength: 1 }),
	closedAt: Type.Integer({ description: "Session updatedAt returned by the close request" }),
});
export const PatchGroupBody = Type.Object({
	name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
	layout: Type.Optional(LayoutSchema),
});
export type CreateGroupInput = Static<typeof CreateGroupBody>;
export type PatchGroupInput = Static<typeof PatchGroupBody>;

/* ---------- layout helpers ---------- */

export function panesOf(layout: Layout): string[] {
	return layout.type === "pane" ? [layout.sessionId] : [...panesOf(layout.a), ...panesOf(layout.b)];
}

/** Drop a session's pane; its sibling takes the freed space. null = nothing left. */
export function withoutSession(layout: Layout, sessionId: string): Layout | null {
	if (layout.type === "pane") return layout.sessionId === sessionId ? null : layout;
	const a = withoutSession(layout.a, sessionId);
	const b = withoutSession(layout.b, sessionId);
	if (a && b) return a === layout.a && b === layout.b ? layout : { ...layout, a, b };
	return a ?? b;
}

function needTwo(layout: Layout): Layout {
	if (panesOf(layout).length < MIN_PANES) throw badRequest(`a group needs at least ${MIN_PANES} sessions`);
	return layout;
}

/** Validate untrusted input into a clean layout (unknown keys dropped, ratio clamped). */
export function cleanLayout(
	input: unknown,
	sessionExists: (id: string) => boolean,
	isScheduled?: (id: string) => boolean,
): Layout {
	const seen = new Set<string>();
	const walk = (n: unknown, depth: number): Layout => {
		if (depth > MAX_DEPTH) throw badRequest("layout is nested too deeply");
		if (!n || typeof n !== "object") throw badRequest("layout node must be an object");
		const o = n as Record<string, unknown>;
		if (o.type === "pane") {
			if (typeof o.sessionId !== "string" || !o.sessionId) throw badRequest("pane needs a sessionId");
			if (seen.has(o.sessionId)) throw badRequest("a session can only appear once in a group");
			if (!sessionExists(o.sessionId)) throw notFound(`session ${o.sessionId}`);
			if (isScheduled?.(o.sessionId)) throw badRequest("scheduled sessions cannot be placed in a split group");
			seen.add(o.sessionId);
			if (seen.size > MAX_PANES) throw badRequest(`a group holds at most ${MAX_PANES} sessions`);
			return { type: "pane", sessionId: o.sessionId };
		}
		if (o.type === "split") {
			if (o.dir !== "row" && o.dir !== "col") throw badRequest('split dir must be "row" or "col"');
			const ratio = typeof o.ratio === "number" && Number.isFinite(o.ratio) ? o.ratio : 0.5;
			return {
				type: "split",
				dir: o.dir,
				ratio: Math.min(MAX_RATIO, Math.max(MIN_RATIO, ratio)),
				a: walk(o.a, depth + 1),
				b: walk(o.b, depth + 1),
			};
		}
		throw badRequest('layout node type must be "pane" or "split"');
	};
	return walk(input, 0);
}

/* ---------- manager ---------- */

export class GroupManager {
	/** Short-lived undo records, not client-provided layouts. A restart safely loses this optional hint. */
	private readonly closedPanes = new Map<string, { group: GroupRecord; closedAt: number }>();

	constructor(
		private db: Database,
		private bus: EventBus,
		private sessionExists: (id: string) => boolean,
		/** Lower-cased @names of the active sessions: a group may not take one, or the tag would be ambiguous. */
		private sessionNames: () => ReadonlySet<string> = () => new Set(),
		/** Dedicated scheduled sessions are kept separate from regular folders and may not join split groups. */
		private isScheduled: (id: string) => boolean = () => false,
		private isClosed: (id: string) => boolean = () => false,
	) {
		// A deleted or closed session leaves its group, so groups never point at sessions that are gone.
		// Deferred a tick so the session event reaches every subscriber (and gets its cursor) before the group event it causes.
		const later = (sessionId: string, closedAt?: number) =>
			queueMicrotask(() => {
				try {
					this.evict(sessionId, closedAt);
				} catch {
					/* the database is closing */
				}
			});
		bus.subscribe((e) => {
			if (e.type === "session_deleted" || e.type === "terminal_closed") {
				const id = (e.data as { id: string }).id;
				this.invalidateUndo(undefined, [id]);
				later(id);
			} else if (e.type === "session_updated" && e.sessionId) {
				const d = e.data as { closed?: boolean; scheduled?: boolean; updatedAt?: number };
				if (d.closed || d.scheduled) {
					if (d.scheduled) this.invalidateUndo(undefined, [e.sessionId]);
					later(e.sessionId, d.closed && !d.scheduled ? d.updatedAt : undefined);
				}
			}
		});
	}

	list(): GroupRecord[] {
		return mapRows(this.db.query("SELECT * FROM groups ORDER BY created_at, id").all() as GroupRow[], toRecord); // a group with a damaged layout is left out, the others stay
	}

	get(id: string): GroupRecord {
		const row = this.db.query("SELECT * FROM groups WHERE id = $id").get({ id }) as GroupRow | null;
		if (!row) throw notFound("group");
		return toRecord(row);
	}

	create(input: CreateGroupInput): GroupRecord {
		const layout = needTwo(cleanLayout(input.layout, this.sessionExists, this.isScheduled));
		const now = Date.now();
		const id = randomUUID();
		const name = this.uniqueName(input.name?.trim() || this.nextName());
		this.db.transaction(() => {
			this.claim(layout, id);
			this.db
				.query("INSERT INTO groups (id, name, layout, created_at, updated_at) VALUES ($id, $name, $layout, $now, $now)")
				.run({ id, name, layout: JSON.stringify(layout), now });
		})();
		const rec = this.get(id);
		this.invalidateUndo(id, panesOf(layout));
		this.bus.publish(null, "group_created", rec);
		return rec;
	}

	update(id: string, patch: PatchGroupInput): GroupRecord {
		const cur = this.get(id);
		const wanted = patch.name?.trim();
		const name = wanted && wanted !== cur.name ? this.uniqueName(wanted, id) : cur.name;
		const layout = patch.layout === undefined ? cur.layout : needTwo(cleanLayout(patch.layout, this.sessionExists, this.isScheduled));
		this.db.transaction(() => {
			this.claim(layout, id);
			this.db
				.query("UPDATE groups SET name = $name, layout = $layout, updated_at = $now WHERE id = $id")
				.run({ id, name, layout: JSON.stringify(layout), now: Date.now() });
		})();
		const rec = this.get(id);
		this.invalidateUndo(id, panesOf(layout));
		this.bus.publish(null, "group_updated", rec);
		return rec;
	}

	delete(id: string): void {
		this.get(id);
		this.db.query("DELETE FROM groups WHERE id = $id").run({ id });
		this.invalidateUndo(id, []);
		this.bus.publish(null, "group_deleted", { id });
	}

	/** Explicit edits invalidate even an edit followed by a change back to the same layout. */
	private invalidateUndo(groupId: string | undefined, members: string[]) {
		for (const [key, saved] of this.closedPanes) {
			if (saved.group.id === groupId || panesOf(saved.group.layout).some((id) => members.includes(id))) this.closedPanes.delete(key);
		}
	}

	/** Undo only the eviction we observed. Never claim a pane from another group. */
	restorePane(id: string, sessionId: string, closedAt: number): GroupRecord {
		const saved = this.closedPanes.get(sessionId);
		if (!saved || saved.group.id !== id || saved.closedAt !== closedAt) throw conflict("no matching closed pane");
		const group = saved.group;
		const members = panesOf(group.layout);
		const expected = withoutSession(group.layout, sessionId)!;
		const dissolved = panesOf(expected).length < MIN_PANES;
		const record = this.db.transaction(() => {
			if (members.some((sid) => !this.sessionExists(sid) || this.isClosed(sid) || this.isScheduled(sid))) throw conflict("pane unavailable");
			const groups = this.list();
			const current = groups.find((g) => g.id === id);
			if (groups.some((g) => g.id !== id && panesOf(g.layout).some((sid) => members.includes(sid)))) throw conflict("pane has moved");
			if (dissolved) {
				if (current || this.uniqueName(group.name) !== group.name) throw conflict("group has changed");
				this.db.query("INSERT INTO groups (id, name, layout, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
					.run(id, group.name, JSON.stringify(group.layout), group.createdAt, Date.now());
			} else {
				if (!current || current.name !== group.name || current.createdAt !== group.createdAt || JSON.stringify(current.layout) !== JSON.stringify(expected)) throw conflict("group has changed");
				this.db.query("UPDATE groups SET layout = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(group.layout), Date.now(), id);
			}
			return this.get(id);
		})();
		this.closedPanes.delete(sessionId);
		this.bus.publish(null, dissolved ? "group_created" : "group_updated", record);
		return record;
	}

	/** `name`, or `name 2`, `name 3`, ... when its tag (the name with dashes, any case) is already a group's or a session's @name. */
	private uniqueName(name: string, exceptId?: string): string {
		const taken = new Set(this.sessionNames());
		for (const g of this.list()) if (g.id !== exceptId) taken.add(nameKey(groupHandle(g.name)));
		for (let n = 1; ; n++) {
			const cand = n === 1 ? name : `${name} ${n}`;
			if (!taken.has(nameKey(groupHandle(cand)))) return cand;
		}
	}

	private nextName(): string {
		const taken = new Set(this.list().map((g) => g.name));
		// Stored text is language-neutral; the client passes a localized name when it creates a group.
		for (let n = 1; ; n++) if (!taken.has(`Group ${n}`)) return `Group ${n}`;
	}

	/** Pull the layout's sessions out of every other group (a session belongs to one group). */
	private claim(layout: Layout, owner: string): void {
		const mine = new Set(panesOf(layout));
		for (const g of this.list()) {
			if (g.id === owner) continue;
			let next: Layout | null = g.layout;
			for (const sid of panesOf(g.layout)) if (mine.has(sid)) next = next && withoutSession(next, sid);
			if (next === g.layout) continue;
			this.save(g, next);
		}
	}

	/** Drop every pane whose id matches (terminals do not outlive a server restart). Groups left too small dissolve. */
	evictWhere(match: (id: string) => boolean): void {
		for (const g of this.list()) {
			let next: Layout | null = g.layout;
			for (const id of panesOf(g.layout)) if (match(id)) next = next && withoutSession(next, id);
			if (next !== g.layout) this.save(g, next);
		}
	}

	private evict(sessionId: string, closedAt?: number): void {
		for (const g of this.list()) {
			if (!panesOf(g.layout).includes(sessionId)) continue;
			if (closedAt !== undefined) {
				this.closedPanes.delete(sessionId);
				this.closedPanes.set(sessionId, { group: g, closedAt });
				if (this.closedPanes.size > 256) this.closedPanes.delete(this.closedPanes.keys().next().value!);
			}
			this.save(g, withoutSession(g.layout, sessionId));
		}
	}

	/** Persist a group's shrunken layout; a group left with fewer than two sessions is removed. */
	private save(g: GroupRecord, layout: Layout | null): void {
		if (!layout || panesOf(layout).length < MIN_PANES) {
			this.db.query("DELETE FROM groups WHERE id = $id").run({ id: g.id });
			this.bus.publish(null, "group_deleted", { id: g.id });
			return;
		}
		this.db
			.query("UPDATE groups SET layout = $layout, updated_at = $now WHERE id = $id")
			.run({ id: g.id, layout: JSON.stringify(layout), now: Date.now() });
		this.bus.publish(null, "group_updated", this.get(g.id));
	}
}

/* ---------- group changes for sessions (peer(action=group_*)) ---------- */

/** Rows of panes side by side, as the app lays out a new group by default. */
export function rowLayout(ids: string[]): Layout {
	const pane = (id: string): Layout => ({ type: "pane", sessionId: id });
	return ids.slice(1).reduce<Layout>((acc, id, i) => ({ type: "split", dir: "row", ratio: (i + 1) / (i + 2), a: acc, b: pane(id) }), pane(ids[0]!));
}

/** What `peer(action=group_*)` may do, expressed with the same group manager the app uses (its checks and events apply). */
export function peerGroupOps(groups: GroupManager): import("./peers.ts").GroupOps {
	const find = (handle: string): GroupRecord => {
		const h = groupHandle(handle).toLowerCase();
		const g = groups.list().find((x) => groupHandle(x.name).toLowerCase() === h || x.name.toLowerCase() === handle.toLowerCase());
		if (!g) throw notFound(`group @${handle} (groups: ${groups.list().map((x) => `@${groupHandle(x.name)}`).join(", ") || "none"})`);
		return g;
	};
	return {
		create: (name, ids) => {
			const g = groups.create({ name, layout: rowLayout(ids) });
			return `Group @${groupHandle(g.name)} created with ${panesOf(g.layout).length} sessions.`;
		},
		add: (group, ids) => {
			const g = find(group);
			const have = panesOf(g.layout);
			const fresh = ids.filter((id) => !have.includes(id));
			let layout = g.layout;
			for (const id of fresh) layout = { type: "split", dir: "row", ratio: 0.5, a: layout, b: { type: "pane", sessionId: id } };
			const u = groups.update(g.id, { layout });
			return `Group @${groupHandle(u.name)} now has ${panesOf(u.layout).length} sessions.`;
		},
		remove: (group, ids) => {
			const g = find(group);
			let layout: Layout | null = g.layout;
			for (const id of ids) layout = layout && withoutSession(layout, id);
			if (!layout || panesOf(layout).length < MIN_PANES) {
				groups.delete(g.id);
				return `Group @${groupHandle(g.name)} had fewer than ${MIN_PANES} sessions left and was dissolved.`;
			}
			const u = groups.update(g.id, { layout });
			return `Group @${groupHandle(u.name)} now has ${panesOf(u.layout).length} sessions.`;
		},
		dissolve: (group) => {
			const g = find(group);
			groups.delete(g.id);
			return `Group @${groupHandle(g.name)} dissolved (its sessions stay open).`;
		},
	};
}
