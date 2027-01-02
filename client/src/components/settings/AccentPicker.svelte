<script lang="ts">
	import { isCustomAccent } from "@shared/device-prefs";
	import { hexToHsv, hsvToHex, type HSV } from "../../lib/accent-hsv";
	import { backSteps } from "../../lib/back-steps.svelte";
	import { portal, trapTab } from "../../lib/dialog";
	import { popupViewport } from "../../lib/ui-scale";
	import { t } from "../../lib/i18n";
	import { luminance, parseColor } from "../../lib/pipaya-logo";
	import { app } from "../../lib/store.svelte";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";

	const formatId = $props.id();
	let trigger: HTMLButtonElement;
	let panel = $state<HTMLDivElement>();
	let open = $state(false);
	let hsv = $state<HSV>({ h: 0, s: 0, v: 0 });
	let draft = $state("");
	const color = $derived(hsvToHex(hsv));
	const custom = $derived(isCustomAccent(app.prefs.accentColor) ? app.prefs.accentColor : null);
	const lightCheck = $derived.by(() => {
		if (!custom) return false;
		const [r, g, b] = parseColor(custom)!;
		return luminance(r, g, b) < 0.18;
	});
	const valid = $derived(isCustomAccent(draft.startsWith("#") ? draft : `#${draft}`));

	function close() {
		open = false;
		trigger.focus({ preventScroll: true });
	}
	backSteps(() => open ? 1 : 0, close);

	function toggle() {
		if (open) return close();
		// Start at the actual preset in this theme, not a hard-coded blue.
		const preset = getComputedStyle(trigger).getPropertyValue(`--preset-${app.prefs.accentColor}`).trim();
		const initial = custom ?? (isCustomAccent(preset) ? preset : "#5aa9ff");
		hsv = hexToHsv(initial);
		draft = initial.toUpperCase();
		open = true;
	}

	function apply() {
		if (!valid) return;
		app.prefs.setAccentColor(color);
		close();
	}

	function adjust(change: Partial<HSV>) {
		Object.assign(hsv, change);
		draft = color.toUpperCase();
	}

	function edit(text: string) {
		draft = text.trim();
		const hex = draft.startsWith("#") ? draft : `#${draft}`;
		if (isCustomAccent(hex)) hsv = hexToHsv(hex, hsv.h);
	}

	function pick(e: PointerEvent & { currentTarget: HTMLDivElement }) {
		const pad = e.currentTarget;
		if (e.type === "pointerdown" && e.button === 0 && e.isPrimary) {
			e.preventDefault();
			pad.setPointerCapture(e.pointerId);
		}
		if (!pad.hasPointerCapture(e.pointerId)) return;
		const rect = pad.getBoundingClientRect();
		const percent = (n: number) => Math.max(0, Math.min(100, n * 100));
		adjust({ s: percent((e.clientX - rect.left) / rect.width), v: percent((rect.bottom - e.clientY) / rect.height) });
	}

	function mount(node: HTMLDivElement) {
		const lifted = portal(node);
		function place() {
			const anchor = trigger.getBoundingClientRect();
			const v = popupViewport();
			node.style.maxHeight = `${v.height - 16}px`;
			node.style.maxWidth = `${v.width - 16}px`;
			const width = node.offsetWidth, height = node.offsetHeight;
			const below = anchor.bottom / v.zoom + 4;
			const above = anchor.top / v.zoom - height - 4;
			const top = below + height > v.bottom - 8 && above >= v.top + 8 ? above : below;
			node.style.left = `${Math.max(v.left + 8, Math.min(anchor.right / v.zoom - width, v.right - width - 8))}px`;
			node.style.top = `${Math.max(v.top + 8, Math.min(top, v.bottom - height - 8))}px`;
		}
		function key(e: KeyboardEvent) {
			// The portal sits outside Settings. Its window-level Tab trap must not take focus back.
			if (e.key === "Tab") {
				e.stopPropagation();
				trapTab(e, node);
				return;
			}
			if (e.isComposing || e.defaultPrevented) return;
			if (e.key === "Escape") { e.preventDefault(); close(); }
			else if (e.key === "Enter" && e.target instanceof HTMLInputElement) { e.preventDefault(); apply(); }
		}
		function scroll(e: Event) {
			if (e.target instanceof Element && e.target.contains(trigger)) place();
		}
		place();
		node.focus({ preventScroll: true });
		node.addEventListener("keydown", key);
		window.addEventListener("scroll", scroll, true);
		window.addEventListener("resize", place);
		window.visualViewport?.addEventListener("resize", place);
		window.visualViewport?.addEventListener("scroll", place);
		return { destroy() {
			node.removeEventListener("keydown", key);
			window.removeEventListener("scroll", scroll, true);
			window.removeEventListener("resize", place);
			window.visualViewport?.removeEventListener("resize", place);
			window.visualViewport?.removeEventListener("scroll", place);
			lifted.destroy();
		} };
	}
</script>

<svelte:window onpointerdown={(e) => {
	if (open && e.button <= 2 && e.target instanceof Node && !trigger.contains(e.target) && !panel?.contains(e.target)) close();
}} />

<button type="button" class="custom-accent" bind:this={trigger} aria-label={t("색상 직접 선택")} aria-haspopup="dialog"
	aria-expanded={open} data-tip={open ? undefined : t("색상 직접 선택")} onclick={toggle}>
	<span class:chosen={custom} class:lightCheck style:background={custom ?? undefined}><Icon name={custom ? "check" : "plus"} /></span>
</button>

{#if open}
	<div class="color-panel" role="dialog" tabindex="-1" aria-label={t("색상 직접 선택")} bind:this={panel} use:mount>
		<div class="pad" role="group" style:background-color={`hsl(${hsv.h} 100% 50%)`} onpointerdown={pick} onpointermove={pick}>
			{#each ["s", "v"] as axis}
				<input class="sr-only" type="range" aria-label={axis === "s" ? t("채도") : t("명도")} value={axis === "s" ? hsv.s : hsv.v}
					oninput={(e) => adjust({ [axis]: e.currentTarget.valueAsNumber })} />
			{/each}
			<span class="thumb" style:left={`${hsv.s}%`} style:top={`${100 - hsv.v}%`} style:background={color}></span>
		</div>
		<div class="hue">
			<span class="thumb" style:left={`${hsv.h / 3.6}%`} style:background={`hsl(${hsv.h} 100% 50%)`}></span>
			<input type="range" aria-label={t("색조")} max="360" value={hsv.h} oninput={(e) => adjust({ h: e.currentTarget.valueAsNumber })} />
		</div>
		<div class="actions">
			<label>
				<span class="preview" style:background={color}></span>
				<input class="field" aria-label={t("색상 코드")} placeholder="#RRGGBB" value={draft} spellcheck="false" autocomplete="off"
					aria-invalid={!valid} aria-describedby={formatId} oninput={(e) => edit(e.currentTarget.value)} />
			</label>
			<Button size="sm" variant="primary" disabled={!valid} onclick={apply}>{t("적용")}</Button>
		</div>
		<p id={formatId} role="status" class="format" class:invalid={!valid}>
			{valid ? t("6자리 색상 코드 (예: #2A6FDE)") : t("0–9, A–F로 6자리를 입력하세요.")}
		</p>
	</div>
{/if}

<style>
	.custom-accent {
		display: grid;
		place-items: center;
		width: 36px;
		height: 36px;
		padding: 0;
		border-radius: 50%;
	}
	.custom-accent span {
		display: grid;
		place-items: center;
		width: 24px;
		height: 24px;
		border-radius: 50%;
		background: conic-gradient(#fa8383, #ffd66b, #75da9a, #60d4f3, #9292fc, #ed94de, #fa8383);
	}
	.custom-accent :global(svg) { width: 16px; height: 16px; stroke-width: 2.5; }
	.custom-accent span:not(.chosen) :global(svg) {
		background: var(--bg-elev);
		border-radius: 50%;
		padding: 2px; /* inset a 12px plus in the 16px core */
	}
	.chosen { color: black; border: 1px solid var(--border); }
	.lightCheck { color: white; }
	.color-panel {
		position: fixed;
		z-index: var(--z-modal-3);
		width: 280px;
		container-type: inline-size;
		padding: 12px;
		overflow: auto;
		border: 1px solid var(--border-strong);
		border-radius: var(--radius);
		background: var(--bg-elev);
		box-shadow: var(--shadow-overlay);
		outline: none;
	}
	.pad {
		position: relative;
		height: 140px;
		background-image: linear-gradient(transparent, black), linear-gradient(to right, white, transparent);
		border-radius: var(--radius-sm);
		touch-action: none;
		cursor: crosshair;
	}
	.thumb {
		position: absolute;
		width: 16px;
		height: 16px;
		transform: translate(-50%, -50%);
		border-radius: 50%;
		border: 2px solid white;
		outline: 1px solid rgb(0 0 0 / 40%);
		pointer-events: none;
	}
	.hue { position: relative; height: 36px; margin: 0 8px; }
	.hue::before {
		content: "";
		position: absolute;
		inset: 12px -8px;
		border-radius: var(--radius-sm);
		background: linear-gradient(to right, red, yellow, lime, cyan, blue, magenta, red);
	}
	.hue .thumb { top: 50%; }
	.hue input { position: absolute; inset: 0 -8px; width: calc(100% + 16px); height: 100%; margin: 0; opacity: 0; }
	.hue:has(:focus-visible) .thumb, .pad:has(:focus-visible) .thumb { outline: 2px solid var(--accent); outline-offset: 2px; }
	.actions { display: flex; align-items: center; gap: 8px; }
	@container (max-width: 208px) {
		.actions { flex-direction: column; align-items: stretch; }
	}
	.actions label { position: relative; flex: 1; min-width: 0; }
	.preview { position: absolute; left: 12px; top: calc(50% - 8px); width: 16px; height: 16px; border-radius: 50%; border: 1px solid var(--border); }
	.field { padding-left: 36px; height: var(--control-h-sm); font: var(--fs-md)/20px var(--mono); }
	.field[aria-invalid="true"] { border-color: var(--danger); }
	.format { margin: 8px 0 0; color: var(--text-dim); font-size: var(--fs-xs); line-height: 16px; }
	.format.invalid { color: var(--danger); }
	@media (pointer: coarse), (max-width: 640px) {
		.custom-accent { height: 44px; }
		.actions .field, .actions :global(.btn.sm) { height: 44px; }
	}
	@media (pointer: coarse) { .field { font-size: var(--fs-lg); } .hue { height: 44px; } .hue::before { inset-block: 16px; } }
</style>
