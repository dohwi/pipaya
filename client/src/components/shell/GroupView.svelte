<script lang="ts">
	import { untrack } from "svelte";
	import { isDocking } from "../../lib/session-windows.svelte";
	import { formatCombo } from "../../lib/keys";
	import { t } from "../../lib/i18n";
	import Pane from "./Pane.svelte";
	import { app } from "../../lib/store.svelte";
	import { alignPosition, isolate, linkedDividers, measure, moveDividers, panesOf, positionOf, restoreSplits, snapPosition, type Divider, type Layout, type Path } from "../../lib/layout";
	import type { Group } from "../../lib/types";
	import { scheduleWrite, unscheduleWrite } from "../../lib/frame";
	import { released } from "../../lib/pointer";

	let { group }: { group: Group } = $props();

	// px kept between panes. A zoomed pane keeps it too: flush with the group's edges its frame would sit on the window
	// edge, where a fractional display scale rounds the last pixel away (the right/bottom line vanished).
	const GAP = 3;
	let box: HTMLDivElement | undefined = $state();
	let active = $state<string | null>(null);
	/** Local layout override while dragging a divider so moving it never mutates global `app.groups` on every frame. */
	let live = $state<Layout | null>(null);
	const layout = $derived(app.splitLayout(group));
	const filtered = $derived(layout !== group.layout);
	const geo = $derived(measure(live ?? layout));
	function save(next: Layout) {
		void app.saveLayout(group.id, filtered ? restoreSplits(group.layout, next) : next);
	}

	// Focus stays in the main window's grid. Closing a popup restores its cell without stealing focus.
	$effect.pre(() => {
		const id = app.activeId;
		if (!filtered || !id || !app.serverId || isDocking(app.serverId, id)) return;
		const ids = panesOf(layout);
		if (ids.includes(id)) return;
		const order = panesOf(group.layout);
		const index = order.indexOf(id);
		if (index < 0) return;
		const available = (x: string) => ids.includes(x) && app.shows(x);
		const next = order.slice(index + 1).find(available) ?? order.slice(0, index).reverse().find(available);
		if (next) untrack(() => { void app.openSession(next, false, false); });
	});
	// Cells are absolutely placed, so their DOM order means nothing on screen. Keep it stable (by session id) instead of
	// following the layout tree: when a split/drop reorders the tree, a keyed each would move the nodes, and moving a node
	// resets its scroll position and focus (the pane flashes and the input loses the caret).
	const cells = $derived([...geo.panes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));

	let dragPath: Path = [];
	let moved = false;
	let dragRect: DOMRect | null = null;
	let pendingDrag: { clientX: number; clientY: number; snap: boolean } | null = null;
	const dragKey = {};

	const key = (d: Divider) => d.path.join("") || "root";
	const find = (l: Layout, path: Path) => measure(l).dividers.find((x) => x.path.join("") === path.join(""));

	/** Where the pointer is along the divider's axis, as a 0..1 fraction of the whole group. */
	function posAt(pt: { clientX: number; clientY: number }, d: Divider): number {
		const r = dragRect ?? box!.getBoundingClientRect();
		return d.dir === "row" ? (pt.clientX - r.left) / r.width : (pt.clientY - r.top) / r.height;
	}
	/** Shift moves every divider that continues the same line. */
	const linkedKey = (e: { shiftKey: boolean }) => e.shiftKey;
	/** Linked dividers being dragged together (just the grabbed one when empty). */
	let linked = $state<Path[]>([]);
	/** Shift held and the divider under the pointer: its whole continuing line lights up as one long line. */
	let linkKeyDown = $state(false);
	let hover = $state<Path | null>(null);
	/** Where the pointer is along the hovered divider's line (fraction of the group): picks the piece a plain drag grabs. */
	let hoverAt = $state(0);
	/** Where a point is along the divider's own line, as a fraction of the whole group. */
	function alongOf(e: { clientX: number; clientY: number }, d: Divider): number {
		if (!box) return 0;
		const r = box.getBoundingClientRect();
		return d.dir === "row" ? (e.clientY - r.top) / r.height : (e.clientX - r.left) / r.width;
	}
	/**
	 * A line crossed by other lines (grids of any size) moves only the piece under the pointer when dragged plainly;
	 * preview just that piece, as insets from the divider's ends.
	 */
	const pieceOf = (d: Divider): { from: string; to: string } | null => {
		if (filtered || active || linkKeyDown || !hover || key(d) !== (hover.join("") || "root")) return null;
		const r = isolate(layout, d.path, hoverAt);
		if (!r) return null;
		const [s, n] = d.dir === "row" ? [d.area.y, d.area.h] : [d.area.x, d.area.w];
		return { from: pct((r.span[0] - s) / n), to: pct((s + n - r.span[1]) / n) };
	};
	const lit = $derived.by(() => {
		if (active) return new Set(linked.map((p) => p.join("") || "root"));
		if (!linkKeyDown || !hover) return new Set<string>();
		return new Set(linkedDividers(layout, hover).map((p) => p.join("") || "root"));
	});
	function modKeys(e: KeyboardEvent) {
		linkKeyDown = e.shiftKey;
	}
	/**
	 * One node of the tree can draw a line that other lines cross (2x2, 3x2, ...), so all its pieces would move
	 * together. Grabbing one piece turns the tree so that piece stands alone; panes and other lines stay put.
	 * Shift instead drags every aligned segment of the line together; Ctrl (Cmd) snaps to guides
	 * (centre, thirds, quarters, other dividers).
	 */
	let grab: { path: Path; at: number | null } | null = null;
	function applyDrag(pt: { clientX: number; clientY: number; snap: boolean }) {
		if (!active || !live) return;
		// The tree is only turned once the pointer really drags, so a click or double click changes nothing.
		if (grab) {
			const split = grab.at === null ? null : isolate(live, grab.path, grab.at);
			if (split) {
				live = split.layout;
				dragPath = split.path;
				active = split.path.join("") || "root";
			}
			grab = null;
			moved = true;
		}
		const d = find(live, dragPath);
		if (!d) return;
		const paths = linked.length ? linked : [dragPath];
		let pos = posAt(pt, d);
		if (pt.snap) pos = snapPosition(live, paths, pos);
		live = moveDividers(live, paths, pos);
	}
	function down(e: PointerEvent, d: Divider) {
		if (e.pointerType === "mouse" && e.button !== 0) return;
		const together = linkedKey(e);
		grab = { path: d.path, at: together || filtered ? null : alongOf(e, d) };
		linked = together ? linkedDividers(layout, d.path) : [];
		live = layout;
		dragPath = d.path;
		dragRect = box?.getBoundingClientRect() ?? null;
		pendingDrag = null;
		unscheduleWrite(dragKey);
		active = key(d);
		document.body.style.userSelect = "none";
		window.addEventListener("pointermove", move);
		window.addEventListener("pointerup", up);
		window.addEventListener("pointercancel", up);
	}
	function move(e: PointerEvent) {
		if (!active || !live) return;
		if (released(e)) return up(e); // let go where no pointerup reached us: the divider stays where it was left
		const pt = { clientX: e.clientX, clientY: e.clientY, snap: e.ctrlKey || e.metaKey };
		if (typeof requestAnimationFrame !== "function") {
			applyDrag(pt);
			return;
		}
		pendingDrag = pt;
		scheduleWrite(dragKey, () => {
			if (!active || !pendingDrag) return;
			const next = pendingDrag;
			pendingDrag = null;
			applyDrag(next);
		});
	}
	/** The divider under the pointer, if any (enter/leave can't be trusted while a drag moves the divider). */
	function dividerAt(e: PointerEvent): Path | null {
		const el = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("[data-divider]");
		const k = el?.dataset.divider;
		return k ? (geo.dividers.find((d) => key(d) === k)?.path ?? null) : null;
	}
	function up(e: PointerEvent) {
		window.removeEventListener("pointermove", move);
		window.removeEventListener("pointerup", up);
		window.removeEventListener("pointercancel", up);
		unscheduleWrite(dragKey);
		if (pendingDrag) {
			const next = pendingDrag;
			pendingDrag = null;
			applyDrag(next);
		}
		if (!active) return;
		active = null;
		grab = null;
		dragRect = null;
		document.body.style.userSelect = "";
		if (live && moved) {
			// Line it up with a divider it nearly meets, so the pieces of that line stay separate.
			const paths = linked.length ? linked : [dragPath];
			const d = find(live, dragPath);
			if (d) live = moveDividers(live, paths, alignPosition(live, paths, positionOf(d)));
			save(live);
		}
		moved = false;
		live = null;
		linked = [];
		// The pointer may have left the divider mid-drag, and no pointerenter follows the drop.
		hover = dividerAt(e);
		linkKeyDown = e.shiftKey;
	}
	// Divider paths become stale on detach, return or an external layout change.
	$effect.pre(() => {
		void layout;
		void group.id;
		return cancelDrag;
	});
	function cancelDrag() {
		if (!active) return;
		unscheduleWrite(dragKey);
		pendingDrag = null;
		dragRect = null;
		active = null;
		grab = null;
		moved = false;
		live = null;
		linked = [];
		window.removeEventListener("pointermove", move);
		window.removeEventListener("pointerup", up);
		window.removeEventListener("pointercancel", up);
		document.body.style.userSelect = "";
	}
	function nudge(e: KeyboardEvent, d: Divider) {
		const back = d.dir === "row" ? "ArrowLeft" : "ArrowUp";
		const fwd = d.dir === "row" ? "ArrowRight" : "ArrowDown";
		if (e.key !== back && e.key !== fwd) return;
		e.preventDefault();
		const step = 0.03 * (e.key === fwd ? 1 : -1);
		const paths = e.shiftKey ? linkedDividers(layout, d.path) : [d.path];
		save(moveDividers(layout, paths, positionOf(d) + step * d.area[d.dir === "row" ? "w" : "h"]));
	}
	/** Double click: back to the middle of the divided area. Shift does it for the whole line. */
	function centre(e: MouseEvent, d: Divider) {
		const paths = linkedKey(e) ? linkedDividers(layout, d.path) : [d.path];
		const mid = d.dir === "row" ? d.area.x + d.area.w / 2 : d.area.y + d.area.h / 2;
		save(moveDividers(layout, paths, mid));
	}

	const pct = (n: number) => `${(n * 100).toFixed(4)}%`;

	// Zoom: the chosen cell grows from where it is to fill the group; Esc (handled in lib/actions) shrinks it back.
	// Full mode: the focused pane is always the zoomed one (the strip under the header picks it).
	const full = $derived(app.isFull(group.id));
	const zoomId = $derived.by(() => {
		const want = full ? app.activeId : app.zoomId;
		return want && geo.panes.some((p) => p.id === want) ? want : null;
	});
	// Animate entering or leaving zoom, never switching panes at full size (even mid-transition).
	let animating = $state(false);
	let animTimer: ReturnType<typeof setTimeout> | undefined;
	let prevZoom: string | null = null;
	$effect.pre(() => {
		const z = zoomId;
		if (z === prevZoom) return;
		const resizing = prevZoom === null || z === null;
		prevZoom = z;
		clearTimeout(animTimer);
		animating = resizing;
		if (resizing) animTimer = setTimeout(() => (animating = false), 500);
	});
	// A zoom never outlives its group or session.
	$effect(() => {
		if (!full && app.zoomId && !zoomId) app.zoomId = null;
	});
	$effect(() => () => {
		clearTimeout(animTimer);
		app.zoomId = null;
	});
</script>

<svelte:window onkeydown={modKeys} onkeyup={modKeys} onblur={() => (linkKeyDown = false)} />

<div class="group" bind:this={box} aria-label={t("{name} 그룹", { name: group.name })}>
	{#each cells as p (p.id)}
		{@const z = zoomId === p.id}
		<div
			class="cell"
			class:animating
			class:zoomed={z}
			class:behind={!!zoomId && !z}
			inert={!!zoomId && !z}
			style:left={z ? "0%" : pct(p.x)}
			style:top={z ? "0%" : pct(p.y)}
			style:width={z ? "100%" : pct(p.w)}
			style:height={z ? "100%" : pct(p.h)}
			style:--gap="{GAP}px"
		>
			<Pane id={p.id} grouped />
		</div>
	{/each}

	<!-- While a pane is zoomed it covers the group, so the dividers (z-index above it) must not be grabbable. -->
	{#each zoomId ? [] : geo.dividers as d (key(d))}
		<!-- A window splitter (WAI-ARIA): focusable, with value attributes and arrow-key handling; the rule does not know the role is interactive. -->
		<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
		<div
			class="div {d.dir}"
			class:on={active === key(d) || lit.has(key(d))}
			class:hot={hover !== null && !active && key(d) === (hover.join("") || "root")}
			style:--from={pieceOf(d)?.from ?? "0%"}
			style:--to={pieceOf(d)?.to ?? "0%"}
			data-divider={key(d)}
			onpointerenter={(e) => {
				hover = d.path;
				hoverAt = alongOf(e, d);
				// Only ever turn Shift on here: the enter the browser fires after a layout change carries no modifiers.
				if (e.shiftKey) linkKeyDown = true;
			}}
			onpointermove={(e) => {
				if (active) return;
				hover = d.path;
				hoverAt = alongOf(e, d);
				// A real pointer move carries the real modifiers, so a missed Shift release can't leave the long line lit.
				linkKeyDown = e.shiftKey;
			}}
			onpointerleave={() => {
				if (!active) hover = null;
			}}
			role="separator"
			aria-label={d.dir === "row" ? t("분할 창 너비 조절 (← →)") : t("분할 창 높이 조절 (↑ ↓)")}
			aria-valuetext="{Math.round(d.ratio * 100)}%"
			aria-orientation={d.dir === "row" ? "vertical" : "horizontal"}
			aria-valuenow={Math.round(d.ratio * 100)}
			aria-valuemin="10"
			aria-valuemax="90"
			tabindex="0"
			data-tip={t("끌어서 크기 조절 · Shift: 이어진 선 함께 · {mod}: 가이드에 맞춤 · 더블 클릭으로 반반", { mod: formatCombo("Mod") })}
			style:left={d.dir === "row" ? pct(d.area.x + d.area.w * d.ratio) : pct(d.area.x)}
			style:top={d.dir === "row" ? pct(d.area.y) : pct(d.area.y + d.area.h * d.ratio)}
			style:width={d.dir === "row" ? undefined : pct(d.area.w)}
			style:height={d.dir === "row" ? pct(d.area.h) : undefined}
			onpointerdown={(e) => down(e, d)}
			ondblclick={(e) => centre(e, d)}
			onkeydown={(e) => nudge(e, d)}
		></div>
	{/each}
</div>

<style>
	.group {
		flex: 1;
		min-height: 0;
		position: relative;
		background: var(--bg-side);
	}
	.cell {
		position: absolute;
		display: flex;
		padding: var(--gap);
		box-sizing: border-box;
		min-width: 0;
		min-height: 0;
	}
	.cell.animating {
		transition:
			left var(--motion-normal) var(--ease-std),
			top var(--motion-normal) var(--ease-std),
			width var(--motion-normal) var(--ease-std),
			height var(--motion-normal) var(--ease-std);
	}
	.cell.zoomed {
		z-index: 10; /* local to the group: above its other cells */
		background: var(--bg-side); /* the gutter round the zoomed pane hides the panes behind it */
	}
	.cell.behind {
		z-index: 0;
	}
	@media (prefers-reduced-motion: reduce) {
		.cell.animating {
			transition: none;
		}
	}
	.div {
		position: absolute;
		z-index: 20; /* local to the group: dividers above every cell, the zoomed one too */
		touch-action: none;
	}
	/* The ends stop half a hit target short: the centre of a T belongs to the continuous line, not the branch. */
	.div.row {
		width: 12px;
		margin-left: -6px; /* half of the 12px hit target */
		clip-path: inset(6px 0); /* half of the crossing target */
		cursor: col-resize;
	}
	.div.col {
		height: 12px;
		margin-top: -6px; /* half of the 12px hit target */
		clip-path: inset(0 6px); /* half of the crossing target */
		cursor: row-resize;
	}
	.div::before,
	.div::after {
		content: "";
		position: absolute;
		inset: 0;
		margin: auto;
		border-radius: var(--radius-pill);
	}
	/* Keep the grip inside the 6px gutter. The longer preview still tracks only the segment being moved. */
	.div::before {
		background: var(--text-faint);
	}
	.div.row::before {
		width: 4px;
		height: var(--split-grip-length);
	}
	.div.col::before {
		width: var(--split-grip-length);
		height: 4px;
	}
	.div::after {
		background: var(--accent);
		opacity: 0;
		transition: opacity var(--motion-fast) var(--ease-std);
	}
	.div.row::after {
		top: var(--from, 0%);
		bottom: var(--to, 0%);
		width: 2px;
	}
	.div.col::after {
		left: var(--from, 0%);
		right: var(--to, 0%);
		height: 2px;
	}
	.div:is(.hot, .on, :focus-visible)::after {
		opacity: 1;
	}
	.div:is(.hot, .on, :focus-visible)::before {
		background: var(--accent);
	}
	.div:focus-visible {
		outline: none;
	}
	.div:focus-visible::before {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
</style>
