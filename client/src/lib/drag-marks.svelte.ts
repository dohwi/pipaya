/** Where a carried thing would land relative to a row or block: its id and which side. */
export interface Slot {
	id: string;
	after: boolean;
}

/** Where a carried block (folder or server) would land: before/after a target block, or merged onto it. */
export type BlockPlace = "before" | "after" | "over";

export interface BlockDrop {
	id: string;
	place: BlockPlace;
}

/**
 * What the sidebar draws while something is being dragged: which row is pulled onto (`over`), the line where a tab
 * would land among its siblings (`tab`), and the block being carried with where it would land (`block`).
 * The template used to compare these three-to-five fields by hand on every row; it now asks `over / tabLine /
 * blockMark`. A `.svelte.ts` module: the fields are runes, so a template reading them updates.
 */
export class DragMarks {
	/** The row a dragged tab is hovering over: dropping joins it (group / pair) */
	listing = $state.raw<{ action: "nest" | "detach"; split: boolean } | null>(null);
	dropOn = $state<string | null>(null);
	/** The tab row a carried tab would land before / after */
	tab = $state<Slot | null>(null);
	/** The block (`dir:path`, `server:id`) being carried, its server id (for per-server scoping), and where it would land (`dir:…`, `project:…`, `server:…`) */
	carried = $state<string | null>(null);
	carriedServer = $state<string | null>(null);
	block = $state<BlockDrop | null>(null);

	/** `hover(key)` target: the highlight follows the pointer and clears only if it is still this row's */
	hover(key: string, inside: boolean) {
		if (inside) this.dropOn = key;
		else if (this.dropOn === key) this.dropOn = null;
	}

	over = (key: string) => this.dropOn === key;

	/** A tab row's drop line: `before` / `after` / none */
	tabLine(id: string): "before" | "after" | null {
		return this.tab?.id === id ? (this.tab.after ? "after" : "before") : null;
	}

	/** Set the tab line to row `id` (a reorder edge) or clear it if it was this row's */
	setTab(id: string, edge: "before" | "after" | null) {
		if (edge) this.tab = { id, after: edge === "after" };
		else if (this.tab?.id === id) this.tab = null;
	}

	/** A block's state: carried (faded), a reorder line before/after it, or highlighted to merge (`over`). The carried block itself never shows a drop target mark, and server-scoped marks never light up an identical path on another server. */
	blockMark(key: string, serverId?: string): { carried: boolean; before: boolean; after: boolean; over: boolean } {
		if (serverId && this.carriedServer && this.carriedServer !== serverId) {
			return { carried: false, before: false, after: false, over: false };
		}
		const mine = this.block?.id === key && this.carried !== key;
		return {
			carried: this.carried === key,
			before: mine && this.block!.place === "before",
			after: mine && this.block!.place === "after",
			over: mine && this.block!.place === "over",
		};
	}

	/**
	 * True while a carried folder would land inside this project (merged onto its header/member, or inserted beside one of
	 * its members). Stays false when dropping before/after the project itself (top-level placement outside it).
	 */
	projectDropIn(root: string, memberPaths: readonly string[], serverId?: string): boolean {
		if (!this.carried?.startsWith("dir:") || !this.block) return false;
		if (serverId && this.carriedServer && this.carriedServer !== serverId) return false;
		if (this.block.id === this.carried) return false;
		if (this.block.id === `project:${root}`) return this.block.place === "over";
		if (!this.block.id.startsWith("dir:")) return false;
		return memberPaths.includes(this.block.id.slice("dir:".length));
	}

	/** The block-drag host's `set`: carrying `drag` (or nothing), landing at `drop`, optionally scoped to `serverId`. */
	setBlock(drag: string | null, drop: BlockDrop | null, serverId: string | null = null) {
		this.carried = drag;
		this.carriedServer = drag ? serverId : null;
		this.block = drop;
	}
}
