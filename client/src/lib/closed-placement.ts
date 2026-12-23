import { tabOf, type DirBlock } from "./nav";

/** Only immediate neighbours matter: never replay an old ordering over subsequent user edits. */
export interface ClosedPlacement {
	folder: string;
	previous?: string;
	next?: string;
	group?: string;
	groupPinned?: true;
	/** The close response identifies a particular eviction, not just a session id. */
	closedAt?: number;
	dissolved?: true;
}

export function capturePlacement(dirs: readonly DirBlock[], session: string, pinned: (id: string) => boolean): ClosedPlacement | undefined {
	const current = tabOf(dirs, session);
	if (!current) return;
	const { dir, tab } = current;
	const peers = dir.tabs.filter((x) => pinned(x.id) === pinned(tab.id));
	const at = peers.findIndex((x) => x.id === tab.id);
	return {
		folder: dir.path,
		previous: peers[at - 1]?.id,
		next: peers[at + 1]?.id,
		...(tab.kind === "group" ? { group: tab.id, ...(tab.members.length === 2 ? { dissolved: true } : {}), ...(pinned(tab.id) ? { groupPinned: true } : {}) } : {}),
	};
}

export function readPlacement(raw: unknown): ClosedPlacement | undefined {
	if (!raw || typeof raw !== "object") return;
	const { folder, previous, next, group, groupPinned, closedAt, dissolved } = raw as Partial<ClosedPlacement>;
	if (typeof folder !== "string" || !folder) return;
	return {
		folder,
		...(typeof previous === "string" && previous ? { previous } : {}),
		...(typeof next === "string" && next ? { next } : {}),
		...(typeof group === "string" && group ? {
			group,
			...(groupPinned === true ? { groupPinned: true } : {}),
			...(dissolved === true ? { dissolved: true } : {}),
			...(typeof closedAt === "number" && Number.isSafeInteger(closedAt) ? { closedAt } : {}),
		} : {}),
	};
}

/** Relocate just the restored tab, retaining the relative order of every other tab. */
export function restoredOrder(visible: string[], id: string, place: ClosedPlacement): string[] | undefined {
	if (!visible.includes(id)) return;
	const others = visible.filter((x) => x !== id);
	const before = place.previous ? others.indexOf(place.previous) : -1;
	const after = place.next ? others.indexOf(place.next) : -1;
	if (before < 0 && after < 0 || before >= 0 && after >= 0 && before >= after) return;
	others.splice(after >= 0 ? after : before + 1, 0, id);
	return others.some((x, i) => x !== visible[i]) ? others : undefined;
}
