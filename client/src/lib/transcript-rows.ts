import type { SettingsChange, WorkdirChange } from "@shared/events";
import type { AssistantItem, ChatItem, EntryItem, NoticeItem, UserItem } from "./types";

type Unit = { kind: "settings"; item: SettingsChange } | { kind: "workdir"; item: WorkdirChange } | { kind: "user"; item: UserItem } | { kind: "notice"; item: NoticeItem } | { kind: "entry"; item: EntryItem } | { kind: "turn"; items: AssistantItem[] };
const keyOf = (u: Unit) => u.kind === "turn" ? u.items[0]!.key : u.kind === "workdir" ? `wd${u.item.id}` : u.kind === "settings" ? `prefs${u.item.id}` : u.item.key;
export const timestampOf = (u: Unit) => u.kind === "turn" ? u.items[0]!.ts : u.kind === "workdir" || u.kind === "settings" ? u.item.at : u.item.ts;

interface Row {
	key: string;
	unit: Unit;
	previousTs: number;
	last: boolean;
	/** The next answer is by the same model: that one's foot names it, so this one's need not. */
	sameModel: boolean;
	/** Only ordinary prompts own a span. An unclosed span hides its duration while running. */
	span?: readonly Unit[];
	open: boolean;
}

/** One cache per mounted list; Svelte's keyed each can skip notifying a row only if its *value*, not just its key,
 * stays the same. No DOM windowing or height estimates: selection, find, and native scroll anchors stay intact. */
export function transcriptRows() {
	/** The rows returned last time: a reply that only grew keeps every key in place, so they are matched by position. */
	let last: Row[] = [];
	let repeats = new Uint8Array(0);
	return (items: readonly ChatItem[], renders: (type: string) => boolean, running = false, changes: readonly (WorkdirChange | SettingsChange)[] = []): Row[] => {
		const units: Unit[] = [];
		const seen = new Set<string>();
		// Most updates keep the same prefix. Build a lookup only if the order actually changes.
		let previous: Map<string, Row> | undefined;
		const oldAt = (key: string, index: number) => {
			if (last[index]?.key === key) return last[index];
			if (index >= last.length && !previous) return undefined;
			if (!previous) {
				previous = new Map();
				for (const row of last) previous.set(row.key, row);
			}
			return previous.get(key);
		};
		const olds: (Row | undefined)[] = [];
		const add = (unit: Unit) => {
			const key = keyOf(unit);
			if (seen.has(key)) return; // first visible unit wins on replay
			seen.add(key);
			const old = oldAt(key, units.length);
			olds.push(old);
			if (old && (unit.kind === "turn" ? old.unit.kind === "turn" && sameItems(old.unit.items, unit.items)
				: old.unit.kind !== "turn" && old.unit.item === unit.item)) units.push(old.unit);
			else units.push(unit);
		};
		let turn: AssistantItem[] = [];
		const flush = () => {
			if (!turn.length) return;
			add({ kind: "turn", items: turn });
			turn = [];
		};
		// Tool results consume seq numbers but have no row. Break a grouped answer at the
		// first visible message after each marker, including multiple changes in one gap.
		let next = 0;
		const insertChanges = (through: number) => {
			while (next < changes.length && changes[next]!.seq <= through) {
				flush();
				const item = changes[next++]!;
				add("changes" in item ? { kind: "settings", item } : { kind: "workdir", item });
			}
		};
		for (const item of items) {
			if (next < changes.length && (item.kind === "user" || item.kind === "assistant")) insertChanges(item.seq ?? Infinity);
			if (item.kind === "assistant") { turn.push(item); continue; }
			if (item.kind === "entry" && !renders(item.entryType)) continue;
			flush();
			if (item.kind === "user") add({ kind: "user", item });
			else if (item.kind === "notice") add({ kind: "notice", item });
			else add({ kind: "entry", item });
		}
		flush();
		const lastContent = units.length - 1;
		insertChanges(Infinity);

		const n = units.length;
		// from the end: is the answer after this one by the same model? One flag array instead of a Set of turns.
		if (repeats.length < n) repeats = new Uint8Array(n);
		else repeats.fill(0, 0, n);
		let namedModel: string | undefined;
		let namedProvider: string | undefined;
		let namedLevel: string | undefined;
		for (let i = n - 1; i >= 0; i--) {
			const unit = units[i]!;
			// another account went on from here: the answer above the line keeps its name
			if (unit.kind === "user" && unit.item.switched) namedModel = undefined;
			// the answer being written has no foot yet, so the one before it keeps the name until it is done
			if (unit.kind !== "turn" || (running && i === lastContent)) continue;
			const tail = unit.items[unit.items.length - 1]!;
			if (!tail.model) continue;
			if ((tail.provider ?? "") === namedProvider && tail.model === namedModel && (tail.thinkingLevel ?? "") === namedLevel) repeats[i] = 1;
			namedProvider = tail.provider ?? "";
			namedModel = tail.model;
			namedLevel = tail.thinkingLevel ?? "";
		}

		const rows: Row[] = new Array(n);
		let previousTs = 0;
		for (let i = 0; i < n; i++) {
			const unit = units[i]!;
			const key = keyOf(unit);
			const old = olds[i];
			const lastRow = i === lastContent;
			const sameModel = repeats[i] === 1;
			let span: readonly Unit[] | undefined;
			let open = false;
			if (isPrompt(unit)) {
				let end = i + 1;
				while (end < n && !isPrompt(units[end]!)) end++;
				open = end === n;
				span = old?.span && old.span.length === end - i && old.span.every((u, k) => u === units[i + k])
					? old.span : units.slice(i, end);
			}
			rows[i] = old && old.unit === unit && old.span === span && old.open === open && old.last === lastRow && old.sameModel === sameModel && old.previousTs === previousTs
				? old : { key, unit, span, open, last: lastRow, sameModel, previousTs };
			previousTs = timestampOf(unit) || previousTs;
		}

		last = rows;
		return rows;
	};
}

const isPrompt = (u: Unit) => u.kind === "user" && !u.item.goal && !u.item.switched;
const sameItems = (a: readonly AssistantItem[], b: readonly AssistantItem[]) => {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
};

/** Historical labels must not change when a checkout switches branches. Disambiguate equal leaf names. */
export function workdirNames(from: string, to: string) {
	const parts = (path: string) => path.split(/[\\/]+/).filter(Boolean);
	const a = parts(from), b = parts(to);
	let depth = 1;
	while (depth <= Math.min(a.length, b.length) && a.at(-depth) === b.at(-depth)) depth++;
	return { from: a.slice(-depth).join("/") || from, to: b.slice(-depth).join("/") || to };
}
