<script lang="ts" module>
	import type { IconName } from "./Icon.svelte";
	export interface RowMenuItem {
		prepare?: () => void;
		icon: IconName;
		label: string;
		/** Tooltip; "" for none */
		title: string;
		/** Turn the icon by this many degrees (a pin shown leaning one way or the other) */
		tilt?: number;
		/** Lesser used: a long menu keeps it behind "more" (`foldMenu`) */
		extra?: boolean;
		/** Final action, separated from the main list and kept below More. */
		footer?: boolean;
		run: () => void;
	}
	type MenuItems = RowMenuItem[] | (() => RowMenuItem[]);
	// The sidebar, tab strip and composer mount separate hosts in the same window.
	let active: { close: () => void; sticky: () => boolean } | undefined;
</script>

<script lang="ts">
	import { tick } from "svelte";
	import Icon from "./Icon.svelte";
	import { popupEdge } from "../../lib/composer/popup-anchor";
	import { portal } from "../../lib/dialog";
	import { keepKeyboard, typingOnTouch } from "../../lib/focus";
	import { backSteps } from "../../lib/back-steps.svelte";
	import { surfaceIn, surfaceOut } from "../../lib/motion";
	import { t } from "../../lib/i18n";
	import { anchorShifted, foldMenu, hoverMenuZone, menuPosition, submenuPosition } from "../../lib/row-menu";
	import type { Point } from "../../lib/press-menu";

	/**
	 * The small "more" menu next to a sidebar row. Hover opens it with a mouse (and a short grace period lets the pointer
	 * travel into it); touch and keyboard open it with a click. `openAt` opens it as a context menu (right click / long
	 * press) where the pointer is. Lives on <body> because the list scrolls and clips.
	 * `open`: the id the menu is open for, so the row can highlight its button.
	 */
	let { open = $bindable(null), above = null }: {
		open?: string | null;
		/** Open above this element (the composer box) at its full width, with its corners and text line, instead of beside the button. */
		above?: HTMLElement | null;
	} = $props();

	/** `sticky`: opened as a context menu (or via touch / keyboard), so the pointer leaving it does not close it (a click elsewhere or Esc does). */
	let shown = $state<{ id: string; items: MenuItems; rect: { left: number; right: number; top: number }; sticky: boolean; touch: boolean; context: boolean; caption: string } | null>(null);
	/** Only swap pages in place when there is no room beside the parent. */
	let expanded = $state(false);
	let flyout = $state<ReturnType<typeof submenuPosition>>(null);
	let submenu = $state<HTMLElement | null>(null);
	let moreButton: HTMLElement | null = null;
	let foldTimer: ReturnType<typeof setTimeout> | undefined;
	let pinned = $state(false);
	let captionHeight = $state(0);
	const more: RowMenuItem = { icon: "more", label: t("더 보기"), title: "", run: () => turn(true) };
	const back: RowMenuItem = { icon: "chevron-left", label: t("뒤로"), title: "", run: () => turn(false) };
	const entries = $derived(typeof shown?.items === "function" ? shown.items() : shown?.items ?? []);
	const items = $derived(foldMenu(entries, expanded, more, back));
	const extras = $derived(items.includes(more) ? entries.filter((it) => it.extra) : []);
	const footerAt = $derived(items.findIndex((it) => it.footer));
	type Placement = ReturnType<typeof menuPosition> & { height?: number; radius?: string; line?: string };
	const position = $derived.by<Placement | null>(() => {
		if (!shown) return null;
		const r = shown.rect;
		if (above) {
			const edge = above.getBoundingClientRect();
			const look = getComputedStyle(above);
			// Measured px carry the UI zoom, and the menu's own px are zoomed again: divide it out.
			const scale = above.offsetWidth ? edge.width / above.offsetWidth : 1;
			// Until the input grows past its smallest size the menu keeps its place above the box; a tall input leaves from
			// the row that holds the trigger, so the menu is not cut off by the top of the pane.
			const top = popupEdge(edge.top / scale, r.top / scale, "bar");
			// 40px rows without gaps, 4px padding and a 1px border on both sides; 8px clear, like the slash menu.
			const height = Math.min(items.length * 40 + 10 + (footerAt > 0 ? 1 : 0), top - 16);
			return {
				width: edge.width / scale,
				left: edge.left / scale,
				top: top - 8 - height,
				height,
				radius: look.borderTopLeftRadius,
				line: look.getPropertyValue("--composer-line"),
			};
		}
		// Rows have 4px gaps, with 10px of padding/border and one extra gap plus a rule at the footer.
		const h = items.length * (shown.touch ? 44 : 38) + 6 + (footerAt > 0 ? 5 : 0) + (shown.caption ? captionHeight + 4 : 0);
		const zoom = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-zoom")) || 1;
		return menuPosition(r, { width: window.innerWidth, height: window.innerHeight }, zoom, h, shown.context);
	});
	let el = $state<HTMLElement | null>(null);
	let anchor: HTMLElement | null = null;
	let anchorOrigin: { top: number; left: number } | null = null;
	let leaveTimer: ReturnType<typeof setTimeout> | undefined;

	const host = { close, sticky: () => !!shown?.sticky };
	const LEAVE_MS = 160;

	function clearLeave() {
		if (leaveTimer !== undefined) {
			clearTimeout(leaveTimer);
			leaveTimer = undefined;
		}
	}
	function scheduleLeave() {
		clearLeave();
		leaveTimer = setTimeout(close, LEAVE_MS);
	}

	// Back folds "more" first, then closes the menu, before anything behind it. A menu that only follows the hover has no step.
	backSteps(() => (shown?.sticky ? (expanded || pinned ? 2 : 1) : 0), () => (flyout ? fold() : expanded ? turn(false) : close()));

	/** Beside the rectangle `r` (a button, or the point a right click / long press landed on). */
	function place(rect: { left: number; right: number; top: number }, id: string, entries: MenuItems, trigger: HTMLElement | null, { sticky = false, touch = false, context = false, caption = "" } = {}) {
		if (active && active !== host) active.close();
		active = host;
		clearLeave();
		fold();
		anchor = trigger;
		anchorOrigin = trigger ? { top: rect.top, left: rect.left } : null;
		expanded = false;
		shown = { id, items: entries, rect, sticky, touch, context, caption };
		open = id;
	}
	const show = (btn: HTMLElement, id: string, entries: MenuItems, sticky = false, touch = false) =>
		place(btn.getBoundingClientRect(), id, entries, btn, { sticky, touch });
	function focusFirst() {
		queueMicrotask(() => el?.querySelector<HTMLElement>('[role="menuitem"]')?.focus());
	}

	/**
	 * A context menu: right click or long press at `pt`. `key`: opened from the keyboard (the menu key / Shift+F10), so
	 * focus moves into it.
	 */
	export function openAt(pt: Point, id: string, items: RowMenuItem[], caption = "") {
		if (!items.length) return;
		const trigger = pt.key && document.activeElement instanceof HTMLElement ? document.activeElement : null;
		place({ left: pt.x, right: pt.x, top: pt.y }, id, items, trigger, { sticky: true, touch: pt.touch, context: true, caption });
		if (pt.key) focusFirst();
	}
	export function close() {
		if (active === host) active = undefined;
		clearLeave();
		fold();
		anchor = null;
		anchorOrigin = null;
		shown = null;
		open = null;
	}
	/** Mouse: hovering the button is enough. Touch has no hover, so it falls through to the click. */
	export function hover(e: PointerEvent, id: string, items: MenuItems, onOpen?: () => void) {
		if (e.pointerType !== "mouse" || active?.sticky()) return;
		show(e.currentTarget as HTMLElement, id, items);
		onOpen?.();
	}
	export function leave(e: PointerEvent) {
		if (!shown || e.pointerType !== "mouse" || shown.sticky) return;
		scheduleLeave();
	}
	export function click(e: MouseEvent, id: string, items: MenuItems, onOpen?: () => void) {
		const pointer = (e as PointerEvent).pointerType;
		const isMouse = pointer === "mouse" && e.detail > 0;
		const keyboard = e.detail === 0;
		if (shown?.id === id) {
			// The launch menu stays open once clicked, so its taller list can scroll and be browsed.
			if (typeof items === "function" && !shown.sticky) {
				clearLeave();
				shown.sticky = true;
				onOpen?.();
				if (keyboard) focusFirst();
				return;
			}
			if (isMouse && typeof items !== "function") return;
			return close();
		}
		show(e.currentTarget as HTMLElement, id, items, !isMouse || typeof items === "function", pointer === "touch");
		onOpen?.();
		if (keyboard) focusFirst();
	}

	/**
	 * Guard hover-opened menus against missed `pointerleave` events (e.g. pointer jumping to the main pane,
	 * a disappearing overlay or sidebar row, scroll, resize, or window blur).
	 */
	$effect(() => {
		const cur = shown;
		if (!cur || cur.sticky) return;
		const tracked = anchor;
		const origin = anchorOrigin;
		let checkRaf = 0;

		const verifyAnchor = () => {
			checkRaf = 0;
			if (!shown || shown.sticky || !tracked || !origin) return;
			if (!tracked.isConnected || anchorShifted(origin, tracked.getBoundingClientRect())) close();
		};
		const queueVerify = () => {
			if (!checkRaf && tracked) checkRaf = requestAnimationFrame(verifyAnchor);
		};
		const onMove = (e: PointerEvent) => {
			if (!shown || shown.sticky) return;
			if (e.pointerType !== "mouse") return close();
			if (tracked && (!tracked.isConnected || (origin && anchorShifted(origin, tracked.getBoundingClientRect())))) return close();
			const target = e.target as Node | null;
			if ((el && target && el.contains(target)) || (tracked && target && tracked.contains(target))) {
				clearLeave();
				return;
			}
			const aRect = tracked?.isConnected ? tracked.getBoundingClientRect() : null;
			const mRect = el?.isConnected ? el.getBoundingClientRect() : null;
			if (submenu && hoverMenuZone({ x: e.clientX, y: e.clientY }, mRect, submenu.getBoundingClientRect(), 0) !== "outside") {
				clearLeave();
				return;
			}
			const zone = hoverMenuZone({ x: e.clientX, y: e.clientY }, aRect, mRect);
			if (zone === "inside") clearLeave();
			else if (zone === "corridor") {
				if (leaveTimer === undefined) scheduleLeave();
			} else close();
		};
		const onDismiss = () => close();
		const onVis = () => {
			if (document.hidden) close();
		};

		window.addEventListener("pointermove", onMove, { capture: true, passive: true });
		window.addEventListener("blur", onDismiss);
		window.addEventListener("resize", onDismiss, { passive: true });
		window.addEventListener("scroll", queueVerify, { capture: true, passive: true });
		document.addEventListener("visibilitychange", onVis);
		document.documentElement.addEventListener("pointerleave", onDismiss);
		document.documentElement.addEventListener("mouseleave", onDismiss);

		const container = tracked?.closest(".list") ?? tracked?.parentElement ?? null;
		const mo = typeof MutationObserver === "undefined" || !container ? null : new MutationObserver(queueVerify);
		if (mo && container) mo.observe(container, { childList: true, subtree: true });

		return () => {
			if (checkRaf) cancelAnimationFrame(checkRaf);
			mo?.disconnect();
			window.removeEventListener("pointermove", onMove, { capture: true });
			window.removeEventListener("blur", onDismiss);
			window.removeEventListener("resize", onDismiss);
			window.removeEventListener("scroll", queueVerify, { capture: true });
			document.removeEventListener("visibilitychange", onVis);
			document.documentElement.removeEventListener("pointerleave", onDismiss);
			document.documentElement.removeEventListener("mouseleave", onDismiss);
		};
	});

	$effect(() => () => {
		if (active === host) active = undefined;
		clearLeave();
		clearTimeout(foldTimer);
	});

	$effect.pre(() => {
		// If a live catalog removes the focused option, keep keyboard focus in the open menu.
		const current = shown;
		if (!current || typeof current.items !== "function" || !items.length) return;
		const focus = document.activeElement;
		if (!focus || !el?.contains(focus)) return;
		void tick().then(() => {
			if (shown === current && !focus.isConnected && document.activeElement === document.body) focusFirst();
		});
	});

	/** Show the other half of a folded menu. It stays until dismissed: its new height may leave the pointer outside it. */
	function turn(on: boolean) {
		if (!shown) return;
		clearLeave();
		shown.sticky = true;
		expanded = on;
	}
	function fold() {
		clearTimeout(foldTimer);
		if (submenu?.contains(document.activeElement)) moreButton?.focus();
		flyout = null;
		moreButton = null;
		pinned = false;
	}
	function reveal(button: HTMLElement, intent: "hover" | "click" | "key") {
		if (!shown || !position || above) return false;
		const zoom = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-zoom")) || 1;
		const next = submenuPosition(position, button.getBoundingClientRect().top / zoom,
			{ width: window.innerWidth, height: window.innerHeight }, zoom, extras.length * (shown.touch ? 44 : 38) + 6);
		if (!next) return false;
		clearTimeout(foldTimer);
		clearLeave();
		moreButton = button;
		flyout = next;
		if (intent !== "hover") {
			shown.sticky = pinned = true;
			if (intent === "key") void tick().then(() => submenu?.querySelector<HTMLElement>("button")?.focus());
		}
		return true;
	}
	function enter(e: PointerEvent, it: RowMenuItem) {
		it.prepare?.();
		if (e.pointerType !== "mouse" || submenu?.contains(e.currentTarget as Node)) return;
		clearTimeout(foldTimer);
		if (it === more) reveal(e.currentTarget as HTMLElement, "hover");
		// Allow diagonal travel across another parent row into a lower submenu item.
		else if (flyout) foldTimer = setTimeout(fold, 300);
	}
	function choose(e: MouseEvent, it: RowMenuItem) {
		if (it !== more && it !== back) return pick(it.run);
		if (it === more && reveal(e.currentTarget as HTMLElement, e.detail === 0 ? "key" : "click")) return;
		it.run();
		// the pressed row is gone or now another entry: keep the focus in the menu, on a row only for the keyboard
		if (e.detail === 0) void tick().then(focusFirst);
		else if (!typingOnTouch()) el?.focus();
	}
	function pick(run: () => void) {
		const trigger = anchor;
		if (el?.contains(document.activeElement) || submenu?.contains(document.activeElement)) trigger?.focus();
		close();
		run();
	}
	/** Up/Down/Home/End move between the items (WAI-ARIA menu); moving does not run an item, Enter does. */
	function keys(e: KeyboardEvent) {
		if (e.key === "Tab") {
			const trigger = anchor;
			close();
			trigger?.focus();
			return;
		}
		const list = e.currentTarget as HTMLElement;
		const focused = document.activeElement;
		if (list === submenu && (e.key === "ArrowLeft" || e.key === "Escape")) {
			e.preventDefault();
			e.stopPropagation();
			fold();
			return;
		}
		if (e.key === "ArrowRight" && focused instanceof HTMLElement && focused.matches('[aria-haspopup="menu"]')) {
			e.preventDefault();
			if (!reveal(focused, "key")) focused.click();
			return;
		}
		const items = [...(list.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
		if (!items.length) return;
		const at = items.indexOf(document.activeElement as HTMLElement);
		const next =
			e.key === "ArrowDown" ? (at + 1) % items.length
			: e.key === "ArrowUp" ? (at <= 0 ? items.length - 1 : at - 1)
			: e.key === "Home" ? 0
			: e.key === "End" ? items.length - 1
			: -1;
		if (next < 0) return;
		e.preventDefault();
		if (list === el) fold();
		items[next]!.focus();
	}
	function outside(e: PointerEvent) {
		if (!shown || (shown.sticky && e.button > 2)) return; // the mouse Back button takes the menu's own step
		// Only our own toggle handles a second press. A keyboard context anchor is for focus return, not a toggle.
		const target = e.target as Node | null;
		if (el?.contains(target) || submenu?.contains(target) || (!shown.context && anchor?.contains(target))) return;
		close();
	}
</script>

<svelte:window onpointerdown={outside} onresize={close} onkeydown={(e) => {
	if (e.key !== "Escape" || !shown || e.defaultPrevented) return;
	e.preventDefault();
	e.stopPropagation();
	const trigger = anchor;
	if (el?.contains(document.activeElement) || submenu?.contains(document.activeElement)) trigger?.focus();
	close();
}} />

{#snippet menuItem(it: RowMenuItem)}
	<button class="mi wide" role="menuitem" tabindex="-1" data-tip={it.title || undefined} style:--tilt={it.tilt ? `${it.tilt}deg` : undefined} aria-haspopup={it === more ? "menu" : undefined}
		aria-expanded={it === more ? !!flyout : undefined}
		onpointerenter={(e) => enter(e, it)} onfocus={it.prepare} onclick={(e) => choose(e, it)}><Icon name={it.icon} /><span>{it.label}</span>
		{#if it === more}<Icon name="chevron-right" />{/if}
	</button>
{/snippet}

{#if shown && position}
	<!-- The menu container only routes keys to its items (arrows, Esc); the items are the interactive elements. -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		use:portal
		use:keepKeyboard
		bind:this={el}
		class="sbmenu"
		class:touch={shown.touch}
		class:above={!!above}
		onscroll={fold}
		in:surfaceIn={{ y: -4 }}
		out:surfaceOut={{ y: -4 }}
		role="menu"
		data-sticky={shown.sticky || undefined}
		tabindex="-1"
		style:top="{position.top}px"
		style:left="{position.left}px"
		style:width="{position.width}px"
		style:height={position.height ? `${position.height}px` : undefined}
		style:border-radius={position.radius}
		style:--line={position.line}
		onpointerenter={(e) => { if (shown && !shown.sticky && e.pointerType === "mouse") clearLeave(); }}
		onpointerleave={leave}
		onkeydown={keys}
	>
		{#if shown.caption}
			<div class="caption mono" bind:clientHeight={captionHeight}>{shown.caption}</div>
		{/if}
		<!-- not keyed: two entries may read alike (no ids to tell them apart), and a repeated key would break the list -->
		{#each items as it, i}
			{#if i > 0 && i === footerAt}<div class="divider" role="separator"></div>{/if}
			{@render menuItem(it)}
		{/each}
	</div>
{/if}
<!-- Separate blocks: Svelte removes a transitioning block's sibling range, but each portal lives in the shared overlay host. -->
{#if shown && position && flyout && extras.length}
	<div use:portal use:keepKeyboard bind:this={submenu} class="sbmenu" class:touch={shown.touch}
		role="menu" aria-label={more.label} tabindex="-1"
		style:top="{flyout.top}px" style:left="{flyout.left}px" style:width="{flyout.width}px"
		onpointerenter={() => { clearTimeout(foldTimer); clearLeave(); }} onpointerleave={leave} onkeydown={keys}>
		{#each extras as it}{@render menuItem(it)}{/each}
	</div>
{/if}

<style>
	.sbmenu {
		position: fixed;
		z-index: var(--z-modal-3); /* sits above the sidebar drawer (50) and layer 1-2 modals */
		display: flex;
		flex-direction: column;
		gap: 4px;
		padding: 4px;
		max-height: calc(var(--dvh) - 16px);
		overflow-y: auto;
		overscroll-behavior: contain;
		border: 1px solid var(--border-strong);
		border-radius: var(--radius);
		background: var(--bg-elev);
		box-shadow: var(--shadow-overlay);
	}
	/* Closed: opening another window can swallow the end of the exit animation, which would leave the menu on screen. */
	.sbmenu:global([inert]) {
		visibility: hidden;
		transition: visibility 0s var(--motion-slow); /* after the exit (--motion-fast) */
	}
	.caption {
		flex: none;
		padding: 4px 8px;
		font-size: var(--fs-xs);
		line-height: 16px; /* compact context label above the actions */
		color: var(--text-dim);
		overflow-wrap: anywhere;
	}
	.divider { border-top: 1px solid var(--border); margin: 0 8px; }
	.mi {
		display: flex;
		align-items: center;
		gap: 8px;
		flex: none;
		height: 34px;
		padding: 0 8px;
		border-radius: var(--radius-sm);
		text-align: left;
		font-size: var(--fs-sm);
		line-height: 20px; /* whole-pixel label beside the icon (rule 3) */
		color: var(--text);
		white-space: nowrap;
	}
	.touch .mi { height: 40px; }
	/* on the composer: the same full-width rows as the send button's menu */
	.above { gap: 0; padding: 4px 0; }
	.above .mi { height: 40px; gap: 12px; padding: 0 var(--line, 16px); border-radius: 0; }
	.above .mi :global(svg) { width: 18px; height: 18px; }
	.mi[aria-haspopup] > span { flex: 1; }
	.mi[aria-expanded="true"] { background: var(--bg-hover); }
	.mi:focus-visible {
		background: var(--bg-hover);
		outline: 2px solid var(--accent);
		outline-offset: -2px;
	}
	.mi > span {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	@media (hover: hover) {
		.mi:hover {
			background: var(--bg-hover);
		}
	}
	.mi :global(svg) {
		width: 16px;
		height: 16px;
		flex: none;
		stroke: var(--text-dim);
		stroke-width: 1.9;
		transform: rotate(var(--tilt, 0deg));
	}
</style>
