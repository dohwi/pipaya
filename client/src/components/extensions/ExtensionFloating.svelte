<script lang="ts">
	import { manifestName } from "../../lib/extensions/translations";
	import IconButton from "../ui/IconButton.svelte";
	import { t } from "../../lib/i18n";
	import { extensions, type ExtensionPanel } from "../../lib/extensions/host.svelte";
	import type { UIPanelPosition } from "../../lib/extensions/ui";
	import ExtensionSurface from "./ExtensionSurface.svelte";
	import { scheduleWrite, unscheduleWrite } from "../../lib/frame";
	import { released } from "../../lib/pointer";
	import { backLayer } from "../../lib/dialog";
	import { isPhone, modalIn, modalOut, surfaceIn, surfaceOut } from "../../lib/motion";
	import { sheetPull } from "../../lib/sheet";
	import { MARGIN as M, clampBox as clampTo, nudgeBox, type Box } from "../../lib/extensions/float-box";

	/**
	 * `floating` panels: small windows over the app that never block it. The title bar drags a window; the corner
	 * resizes it; the extension's `size` and `position` are where it starts (and where `ui.place` puts it back).
	 * Positions are kept inside the window.
	 */
	const key = (p: ExtensionPanel) => `${p.owner}:${p.id}`;
	const ownerName = (owner: string) => ((m) => (m ? manifestName(m) : owner))(extensions.installed.find((e) => e.package.manifest.id === owner)?.package.manifest);
	const shown = $derived(extensions.panels.filter((p) => p.placement === "floating" && p.open && extensions.installed.some((e) => e.package.manifest.id === p.owner && e.state === "active")));
	let boxes = $state<Record<string, Box>>({});
	/** Stacking: the window touched last is on top. */
	let order = $state<string[]>([]);
	let vw = $state(typeof window === "undefined" ? 1280 : window.innerWidth);
	let vh = $state(typeof window === "undefined" ? 800 : window.innerHeight);

	function start(p: ExtensionPanel): Box {
		const maxInitW = Math.min(Math.max(380, Math.floor(vw * 0.65)), vw - 2 * M);
		const maxInitH = Math.min(Math.max(320, Math.floor(vh * 0.65)), vh - 2 * M);
		const w = Math.min(p.size?.width ?? 380, maxInitW);
		const h = Math.min(p.size?.height ?? 320, maxInitH);
		const at: UIPanelPosition = p.position ?? "bottom-right";
		const pos = typeof at === "object" ? at
			: at === "center" ? { x: (vw - w) / 2, y: (vh - h) / 2 }
			: { x: at.endsWith("left") ? M : vw - w - M, y: at.startsWith("top") ? M + 48 : vh - h - M - 72 };
		return { ...pos, w, h, placed: p.placed };
	}
	const clampBox = (b: Box): Box => clampTo(b, vw, vh);
	const boxOf = (p: ExtensionPanel): Box => {
		const b = boxes[key(p)];
		return clampBox(b && b.placed === p.placed ? b : start(p));
	};
	function raise(p: ExtensionPanel) {
		const k = key(p);
		if (order.at(-1) !== k) order = [...order.filter((x) => x !== k), k];
	}

	let drag: { k: string; mode: "move" | "size"; x: number; y: number; from: Box } | null = null;
	let pendingPt: { x: number; y: number } | null = null;
	const dragKey = {};
	function applyDrag(pt: { x: number; y: number }) {
		if (!drag) return;
		const dx = pt.x - drag.x, dy = pt.y - drag.y, f = drag.from;
		boxes = { ...boxes, [drag.k]: drag.mode === "move" ? { ...f, x: f.x + dx, y: f.y + dy } : { ...f, w: f.w + dx, h: f.h + dy } };
	}
	function down(e: PointerEvent, p: ExtensionPanel, mode: "move" | "size") {
		if (e.pointerType === "mouse" && e.button !== 0) return;
		if (isPhone()) return; // on phones the panel docks as a bottom sheet and sheetPull owns the header drag
		if (mode === "move" && (e.target as HTMLElement).closest("button")) return;
		(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
		raise(p);
		pendingPt = null;
		unscheduleWrite(dragKey);
		drag = { k: key(p), mode, x: e.clientX, y: e.clientY, from: boxOf(p) };
		document.body.style.userSelect = "none";
	}
	const floatIn = (node: Element) => (isPhone() ? modalIn(node) : surfaceIn(node, { y: 6 }));
	const floatOut = (node: Element) => (isPhone() ? modalOut(node) : surfaceOut(node, { y: 6 }));
	function move(e: PointerEvent) {
		if (!drag) return;
		if (released(e)) return up();
		const pt = { x: e.clientX, y: e.clientY };
		if (typeof requestAnimationFrame !== "function") {
			applyDrag(pt);
			return;
		}
		pendingPt = pt;
		scheduleWrite(dragKey, () => {
			if (!drag || !pendingPt) return;
			const next = pendingPt;
			pendingPt = null;
			applyDrag(next);
		});
	}
	function up() {
		unscheduleWrite(dragKey);
		if (drag && pendingPt) {
			const next = pendingPt;
			pendingPt = null;
			applyDrag(next);
		}
		drag = null;
		document.body.style.userSelect = "";
	}
	$effect(() => {
		if (drag && !shown.some((p) => key(p) === drag!.k)) {
			unscheduleWrite(dragKey);
			pendingPt = null;
			drag = null;
			document.body.style.userSelect = "";
		}
	});
	$effect(() => () => {
		unscheduleWrite(dragKey);
		pendingPt = null;
		drag = null;
		document.body.style.userSelect = "";
	});
	/** Keyboard twin of the title bar and the corner (the box is clamped on read). */
	function nudge(e: KeyboardEvent, p: ExtensionPanel, mode: "move" | "size") {
		const next = nudgeBox(boxOf(p), e.key, { shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey, meta: e.metaKey }, mode);
		if (!next) return;
		e.preventDefault();
		raise(p);
		boxes = { ...boxes, [key(p)]: next };
	}
	function hide(p: ExtensionPanel) {
		try { extensions.setPanelOpen(p.owner, p.id, false); } catch { /* gone */ }
	}
	const topShown = $derived.by(() => {
		if (!shown.length) return null;
		return [...shown].sort((a, b) => order.indexOf(key(a)) - order.indexOf(key(b))).at(-1) ?? null;
	});
	$effect(() => {
		const top = topShown;
		if (!top || vw > 640) return;
		return backLayer({ onclose: () => hide(top) });
	});
</script>

<svelte:window bind:innerWidth={vw} bind:innerHeight={vh} />

{#each shown as p (key(p))}
	{@const b = boxOf(p)}
	{@const owner = ownerName(p.owner)}
	<section class="float sheet" data-part="floating" data-sheet-root="" aria-label={p.title}
		style:left={vw > 640 ? `${b.x}px` : undefined} style:top={vw > 640 ? `${b.y}px` : undefined} style:width={vw > 640 ? `${b.w}px` : undefined} style:height={vw > 640 ? `${b.h}px` : undefined} style:z-index="calc(var(--z-float) + {Math.min(Math.max(0, order.indexOf(key(p))), 8)})"
		in:floatIn out:floatOut
		onpointerdowncapture={() => raise(p)}>
		<!-- The title bar is a drag handle; its keyboard twin is the arrow keys (named in its label). -->
		<!-- A window frame is a non-interactive group that also behaves as a drag handle; it holds the close button, so it cannot itself be a button. -->
		<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
		<div class="bar" role="group" tabindex="0" aria-label={t("{title} 창: 화살표 키로 이동, Shift와 화살표 키로 크기 조절", { title: p.title })} use:sheetPull={{ onclose: () => hide(p) }} onkeydown={(e) => nudge(e, p, "move")} onpointerdown={(e) => down(e, p, "move")} onpointermove={move} onpointerup={up} onpointercancel={up}>
			<span class="title" data-tip={p.title}>{p.title}</span>
			{#if p.title !== owner}<span class="owner" data-tip={owner}>{owner}</span>{/if}
			<IconButton icon="x" label={t("확장 창 닫기")} onclick={() => hide(p)} />
		</div>
		<div class="body"><ExtensionSurface panel={p} /></div>
		<div class="corner" role="button" aria-label={t("크기 조절 (Shift와 화살표 키)")} tabindex="0" data-tip={t("끌어서 크기 조절")} onkeydown={(e) => nudge(e, p, "size")} onpointerdown={(e) => down(e, p, "size")} onpointermove={move} onpointerup={up} onpointercancel={up}></div>
	</section>
{/each}

<style>
	.float { position: fixed; display: flex; flex-direction: column; min-width: 0; background: var(--bg); border: 1px solid var(--border-strong); border-radius: var(--radius-panel); box-shadow: var(--shadow-overlay); overflow: hidden; }
	.bar { flex: none; display: flex; align-items: center; gap: 8px; padding: 4px 12px 4px 12px; background: var(--bg-side); border-bottom: 1px solid var(--border); cursor: grab; touch-action: none; }
	/* the 19px glyph of the 38px button lands on the body's 12px right edge: 12 - 9.5 bleed */
	.bar :global(.iconbtn:last-child) { margin-left: auto; margin-right: -9.5px; }
	.bar :global(.iconbtn:last-child:focus-visible) { outline-offset: -2px; }
	.bar:active { cursor: grabbing; }
	.bar:focus-visible, .corner:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
	.title { min-width: 0; line-height: 16px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--fs-xs); font-weight: 650; }
	.owner { flex: none; max-width: 35%; line-height: 16px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--fs-2xs); color: var(--text-faint); }
	.body { flex: 1; min-height: 0; overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain; padding: 12px; }
	.corner { position: absolute; right: 0; bottom: 0; width: 16px; height: 16px; cursor: nwse-resize; touch-action: none; background: linear-gradient(135deg, transparent 50%, var(--border-strong) 50%, var(--border-strong) 60%, transparent 60%, transparent 70%, var(--border-strong) 70%, var(--border-strong) 80%, transparent 80%); }
	@media (max-width: 640px) {
		.float.sheet {
			left: 0;
			right: 0;
			top: auto;
			bottom: 0;
			width: var(--vw);
			height: auto;
			max-height: calc(var(--dvh) * 0.8);
			border-bottom: 0;
			border-radius: var(--radius-panel) var(--radius-panel) 0 0;
			background: var(--bg-elev);
			box-shadow: none;
			padding-bottom: var(--sab);
		}
		.bar {
			padding: 16px 12px 4px; /* top 16 clears the 38×4 grabber bar (.sheet-handle::before) */
		}
		.corner {
			display: none;
		}
	}
</style>
