import type { AssistantItem, ChatItem, EntryItem, NoticeItem, UserItem } from "./types";

type Unit = { kind: "user"; item: UserItem } | { kind: "notice"; item: NoticeItem } | { kind: "entry"; item: EntryItem } | { kind: "turn"; items: AssistantItem[] };
const keyOf = (u: Unit) => u.kind === "turn" ? u.items[0]!.key : u.item.key;
export const timestampOf = (u: Unit) => u.kind === "turn" ? u.items[0]!.ts : u.item.ts;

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
	let previous = new Map<string, Row>();
	return (items: readonly ChatItem[], renders: (type: string) => boolean, running = false): Row[] => {
		const units: Unit[] = [];
		const seen = new Set<string>();
		const add = (u: Unit) => {
			const key = keyOf(u);
			if (seen.has(key)) return; // first visible unit wins on replay, after grouping assistant calls
			seen.add(key);
			units.push(u);
		};
		let turn: AssistantItem[] = [];
		const flush = () => {
			if (!turn.length) return;
			const old = previous.get(turn[0]!.key)?.unit;
			add(old?.kind === "turn" && same(old.items, turn) ? old : { kind: "turn", items: turn });
			turn = [];
		};
		for (const item of items) {
			if (item.kind === "assistant") { turn.push(item); continue; }
			if (item.kind === "entry" && !renders(item.entryType)) continue;
			flush();
			const old = previous.get(item.key)?.unit;
			if (old && old.kind !== "turn" && old.item === item) add(old);
			else if (item.kind === "user") add({ kind: "user", item });
			else if (item.kind === "notice") add({ kind: "notice", item });
			else add({ kind: "entry", item });
		}
		flush();

		const next = new Map<string, Row>();
		let previousTs = 0;
		// from the end: is the answer after this one by the same model?
		const repeats = new Set<Unit>();
		let nextModel = "";
		for (let i = units.length - 1; i >= 0; i--) {
			const unit = units[i]!;
			// another account went on from here: the answer above the line keeps its name
			if (unit.kind === "user" && unit.item.switched) nextModel = "";
			// the answer being written has no foot yet, so the one before it keeps the name until it is done
			const by = unit.kind === "turn" && !(running && i === units.length - 1) ? modelOf(unit.items) : "";
			if (!by) continue;
			if (by === nextModel) repeats.add(unit);
			nextModel = by;
		}
		for (let i = 0; i < units.length; i++) {
			const unit = units[i]!;
			const key = keyOf(unit);
			const old = previous.get(key);
			const last = i === units.length - 1;
			const sameModel = repeats.has(unit);
			let span: readonly Unit[] | undefined;
			let open = false;
			if (isPrompt(unit)) {
				let end = i + 1;
				while (end < units.length && !isPrompt(units[end]!)) end++;
				open = end === units.length;
				span = old?.span && old.span.length === end - i && old.span.every((u, n) => u === units[i + n])
					? old.span : units.slice(i, end);
			}
			next.set(key, old && old.unit === unit && old.span === span && old.open === open && old.last === last && old.sameModel === sameModel && old.previousTs === previousTs
				? old : { key, unit, span, open, last, sameModel, previousTs });
			previousTs = timestampOf(unit) || previousTs;
		}
		previous = next;
		return [...next.values()];
	};
}

/** The model and level an answer's foot names: its last message's. */
const modelOf = (items: readonly AssistantItem[]) => {
	const tail = items[items.length - 1]!;
	return tail.model ? `${tail.provider ?? ""}/${tail.model}/${tail.thinkingLevel ?? ""}` : "";
};
const isPrompt = (u: Unit) => u.kind === "user" && !u.item.goal && !u.item.switched;
const same = <T>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((v, i) => v === b[i]);
