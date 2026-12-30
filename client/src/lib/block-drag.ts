/**
 * Reordering or merging sidebar blocks (a directory, a project, a group, a server) by dragging their header, for mouse and touch
 * alike: mouse drags after a few pixels, touch after a long press (so a swipe still scrolls the list); Esc cancels.
 * The host can supply `resolve` to decide the drop target and placement (`before` / `after` / `over`, e.g. merging
 * folders into a project); otherwise it picks the same-kind block under the pointer (`before` / `after` by half).
 * Near the list's edges the list scrolls. The component draws the state it is given through `set` and applies the
 * result in `move`. With a `menu`, a right click opens it, and so does a touch hold once the finger lifts (moving on
 * from the hold drags the block instead).
 */
import { createDragGhost, type DragGhost } from "./drag-ghost";
import type { BlockDrop } from "./drag-marks.svelte";
import { released } from "./pointer";
import { buzz, contextAt, swallowClick, type MenuOpener } from "./press-menu";

export interface DirSrc {
	kind: "dir" | "project" | "group" | "server";
	serverId: string;
	path: string;
	paths: string[];
	disabled: boolean;
	/** Context menu (right click, long press); works even when the block cannot be dragged */
	menu?: MenuOpener;
}
export interface BlockDragHost {
	/** what is being carried (`kind:key`) and where it would land; both null when nothing is */
	set(drag: string | null, drop: BlockDrop | null, serverId?: string | null): void;
	get(): BlockDrop | null;
	key(kind: DirSrc["kind"], key: string): string;
	/** Optional custom hit-test & drop-zone resolver; returning `undefined` falls back to same-kind 50/50 before/after. */
	resolve?(o: DirSrc, x: number, y: number): BlockDrop | null | undefined;
	/** Called synchronously when drag activates (after creating the ghost, before the first hit-test). */
	onStart?(o: DirSrc, node: HTMLElement): void;
	/** Called synchronously when an active drag finishes (dropped, cancelled, or destroyed); `drop` is non-null when committed. */
	onEnd?(o: DirSrc, node: HTMLElement, drop: BlockDrop | null): void;
	move(o: DirSrc, drop: BlockDrop): void;
}

export function blockDrag(h: BlockDragHost) {
	return function dirSource(node: HTMLElement, initial: DirSrc) {
		let o = initial;
		let st: { pid: number; touch: boolean; x: number; y: number; timer: number; held: boolean; rearm: { x: number; y: number } | null } | null = null;
		let active = false;
		let ghost: DragGhost | null = null;
		const at = (x: number, y: number): BlockDrop | null => {
			if (h.resolve) {
				const resolved = h.resolve(o, x, y);
				if (resolved !== undefined) return resolved;
			}
			const el = document.elementFromPoint(x, y)?.closest<HTMLElement>(`[data-block^="${o.kind}:"]`);
			if (!el || el.dataset.server !== o.serverId) return null; // a server block carries no server of its own: serverId is ""
			const r = el.getBoundingClientRect();
			return { id: el.dataset.block!, place: y > r.top + r.height / 2 ? "after" : "before" };
		};
		const activate = (x: number, y: number) => {
			if (!st || active) return;
			const nextGhost = createDragGhost(node, x, y, st.touch, { x: st.x, y: st.y });
			active = true;
			clearTimeout(st.timer);
			if (!st.held) buzz();
			ghost = nextGhost;
			h.set(h.key(o.kind, o.path), null, o.serverId || null);
			document.documentElement.classList.add("dnd");
			const beforeTop = node.getBoundingClientRect().top;
			try {
				h.onStart?.(o, node);
			} catch (err) {
				cleanup();
				throw err;
			}
			const afterTop = node.getBoundingClientRect().top;
			// If onStart collapsed layout and the row shifted away from under the pointer (e.g. scrollTop=0), wait for an
			// intentional move before accepting a drop target so a neighbor sliding under the cursor cannot merge by accident.
			if (st && Math.abs(afterTop - beforeTop) > 4) st.rearm = { x, y };
		};
		const hold = () => {
			if (!st) return;
			if (!o.menu) return activate(st.x, st.y);
			st.held = true;
			buzz();
		};
		// An inline checkout is a distinct drag/menu target within the repository header.
		const skip = (e: MouseEvent) => (e.target as Element).closest("[data-drag-source], .dirnew, .more, input") !== node;
		node.dataset.dragSource = "";
		function down(e: PointerEvent) {
			if (skip(e) || (o.disabled && !o.menu) || st || !e.isPrimary || (e.pointerType === "mouse" && e.button !== 0)) return;
			st = { pid: e.pointerId, touch: e.pointerType === "touch", x: e.clientX, y: e.clientY, timer: 0, held: false, rearm: null };
			if (st.touch) st.timer = window.setTimeout(hold, 380);
			window.addEventListener("pointermove", move);
			window.addEventListener("pointerup", up);
			window.addEventListener("pointercancel", cancel);
			window.addEventListener("touchmove", block, { passive: false });
			window.addEventListener("contextmenu", nomenu);
			window.addEventListener("keydown", key, true);
		}
		function move(e: PointerEvent) {
			if (!st || e.pointerId !== st.pid) return;
			if (released(e)) return cleanup(); // let go where no pointerup reached us
			if (!active) {
				if (Math.hypot(e.clientX - st.x, e.clientY - st.y) <= (st.touch ? 10 : 5)) return;
				if ((st.touch && !st.held) || o.disabled) return cleanup(); // scrolling, not dragging (or nothing to drag)
				activate(e.clientX, e.clientY);
			}
			ghost?.move(e.clientX, e.clientY);
			if (st.rearm) {
				if (Math.hypot(e.clientX - st.rearm.x, e.clientY - st.rearm.y) < 8) return;
				st.rearm = null;
			}
			h.set(h.key(o.kind, o.path), at(e.clientX, e.clientY), o.serverId || null);
			// near the edge of the list: scroll it
			const list = node.closest<HTMLElement>(".list");
			if (list) {
				const r = list.getBoundingClientRect();
				if (e.clientY < r.top + 40) list.scrollTop -= 12;
				else if (e.clientY > r.bottom - 40) list.scrollTop += 12;
			}
		}
		function up(e: PointerEvent) {
			if (!st || e.pointerId !== st.pid) return;
			let committed: BlockDrop | null = null;
			if (active) {
				const d = h.get();
				if (d) {
					committed = d;
					h.move(o, d);
				}
			}
			if (active || st.held) swallowClick();
			// held and let go in place: the menu opens now, where the finger was
			const menuAt = !active && st.held && o.menu ? { x: st.x, y: st.y, touch: true } : null;
			cleanup(committed);
			if (menuAt) o.menu?.(menuAt);
		}
		function cancel(e: PointerEvent) {
			if (st && e.pointerId === st.pid) cleanup();
		}
		function block(e: TouchEvent) {
			if ((active || (st?.held && !o.disabled)) && e.cancelable) e.preventDefault();
		}
		/** A long press must not also raise the browser's own menu. */
		function nomenu(e: Event) {
			if (st?.touch) e.preventDefault();
		}
		function key(e: KeyboardEvent) {
			if (e.key !== "Escape" || !active || e.defaultPrevented) return;
			e.preventDefault();
			e.stopPropagation();
			cleanup();
		}
		function cleanup(committed: BlockDrop | null = null) {
			if (st) clearTimeout(st.timer);
			const wasActive = active;
			if (wasActive) document.documentElement.classList.remove("dnd");
			ghost?.remove();
			ghost = null;
			st = null;
			active = false;
			window.removeEventListener("pointermove", move);
			window.removeEventListener("pointerup", up);
			window.removeEventListener("pointercancel", cancel);
			window.removeEventListener("touchmove", block);
			window.removeEventListener("contextmenu", nomenu);
			window.removeEventListener("keydown", key, true);
			h.set(null, null, null);
			if (wasActive) h.onEnd?.(o, node, committed);
		}
		const ctx = (e: MouseEvent) => !skip(e) && contextAt(e, node, o.menu);
		node.addEventListener("pointerdown", down);
		node.addEventListener("contextmenu", ctx);
		return {
			update: (next: DirSrc) => (o = next),
			destroy() {
				delete node.dataset.dragSource;
				node.removeEventListener("pointerdown", down);
				node.removeEventListener("contextmenu", ctx);
				cleanup();
			},
		};
	};
}
