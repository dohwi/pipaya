<script lang="ts">
	import { onDestroy } from "svelte";
	import { t } from "../../lib/i18n";
	import Icon, { type IconName } from "../ui/Icon.svelte";
	import { applyMods, ARROW_KEYS, BAR_KEYS, keySequence, type BarKey, type Mods } from "../../lib/terminal-keys";

	/**
	 * Helper keys above the soft keyboard (Esc, Tab, arrows, Ctrl/Alt, ...). The buttons never take focus, so the
	 * keyboard stays up while they are used. Ctrl/Alt are sticky: they apply to the next typed character.
	 */
	let {
		mods = $bindable(),
		appCursor,
		onsend,
		onkeyboard,
		onpaste,
		off = false,
	}: {
		mods: Mods;
		appCursor: () => boolean;
		onsend: (data: string) => void;
		onkeyboard: () => void;
		onpaste: () => void;
		/** No connection: the keys reach no shell, so they are dimmed and do nothing */
		off?: boolean;
	} = $props();

	let timer: ReturnType<typeof setTimeout> | undefined;
	let iv: ReturnType<typeof setInterval> | undefined;
	function stop() {
		clearTimeout(timer);
		clearInterval(iv);
		timer = iv = undefined;
	}
	onDestroy(stop);

	const NO_MODS: Mods = { ctrl: false, alt: false, shift: false };
	function fire(k: BarKey) {
		if (off) return;
		if (k.send) onsend(keySequence(k.send, mods, appCursor()));
		else if (k.text) onsend(applyMods(k.text, mods).data);
		if (mods.ctrl || mods.alt || mods.shift) mods = NO_MODS;
		navigator.vibrate?.(8);
	}
	/**
	 * A key fires when the finger lifts, so swiping the bar sideways (the browser cancels the pointer then) never types
	 * the keys under it. Keys that repeat start after a short hold and then fire on every tick.
	 */
	let held = false;
	function down(e: PointerEvent, k: BarKey) {
		if (e.pointerType === "mouse" && e.button !== 0) return;
		e.preventDefault(); // keep the terminal's focus (and the keyboard)
		stop();
		held = false;
		if (!k.repeat || off) return;
		timer = setTimeout(() => {
			held = true;
			fire(k);
			iv = setInterval(() => fire(k), 70);
		}, 350);
	}
	function up(k: BarKey) {
		const wasHeld = held;
		stop();
		held = false;
		if (!wasHeld) fire(k);
	}
	const noFocus = (e: Event) => e.preventDefault();
	/** Enter, Space or a screen reader: a click no pointer made (a finger's own click has a count, and `up` handled it) */
	const press = (e: MouseEvent, k: BarKey) => { if (e.detail === 0) fire(k); };
	$effect(() => { if (off) stop(); });

	// Edge fades only where more keys are hidden, so the bar shows that it scrolls
	let strip: HTMLDivElement | undefined = $state();
	let more = $state({ left: false, right: false });
	/* px of the strip's right end to hide. The strip stops wherever the pinned keys leave it, so it could end on a sliver of
	   a key, or on a divider right after a whole key, both next to the pinned divider: two lines around an empty slot.
	   When the key at the edge shows less than 16px, everything after the last whole key is hidden (dividers too) and the
	   fade alone says there is more; 16px or more of a key is left visible, which itself says "scroll". */
	let cut = $state(0);
	function measure() {
		if (!strip) return;
		// local first: the effect below runs this, and reading `more` back there would make it depend on what it writes
		const right = strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 4;
		more = { left: strip.scrollLeft > 4, right };
		const box = strip.getBoundingClientRect();
		const kids = [...strip.children].map((el) => ({ sep: el.classList.contains("sep"), r: el.getBoundingClientRect() }));
		const edgeKey = kids.find((k) => !k.sep && k.r.left < box.right - 0.5 && k.r.right > box.right + 0.5);
		const showsEnough = edgeKey && box.right - edgeKey.r.left >= 16;
		const lastWhole = kids.filter((k) => !k.sep && k.r.right <= box.right + 0.5 && k.r.left >= box.left - 0.5).pop();
		cut = right && !showsEnough && lastWhole ? Math.max(0, Math.floor(box.right - lastWhole.r.right)) : 0;
	}
	$effect(() => {
		if (!strip) return;
		measure();
		const ro = new ResizeObserver(measure);
		ro.observe(strip);
		return () => ro.disconnect();
	});
</script>

{#snippet key(k: BarKey)}
	<button class="k" class:icon={k.icon} data-tip={k.title} aria-label={k.title} aria-disabled={off || undefined} onpointerdown={(e) => down(e, k)} onpointerup={() => up(k)} onpointercancel={stop} onpointerleave={stop} onclick={(e) => press(e, k)}>
		{#if k.icon}<Icon name={k.icon as IconName} />{:else}{k.label}{/if}
	</button>
{/snippet}

<div class="bar" role="toolbar" aria-label={t("터미널 보조 키")}>
	<div class="strip" class:fade-l={more.left} class:fade-r={more.right}>
		<div class="keys" bind:this={strip} onscroll={measure} style:clip-path={cut ? `inset(0 ${cut}px 0 0)` : undefined}>
			{#each BAR_KEYS as k (k.id)}
				{#if k.gap}<span class="sep" aria-hidden="true"></span>{/if}
				{#if k.mod}
					{@const on = mods[k.mod]}
					<button class="k mod" class:on aria-pressed={on} aria-disabled={off || undefined} data-tip={k.title} onpointerdown={noFocus} onclick={() => off || (mods = { ...mods, [k.mod!]: !on })}>{k.label}</button>
				{:else}
					{@render key(k)}
				{/if}
			{/each}
		</div>
	</div>
	<span class="sep solid" aria-hidden="true"></span>
	<button class="k icon" aria-label={t("붙여넣기")} data-tip={t("붙여넣기")} aria-disabled={off || undefined} onpointerdown={noFocus} onclick={() => off || onpaste()}><Icon name="paste" /></button>
	{#each ARROW_KEYS as k (k.id)}
		{@render key(k)}
	{/each}
	<span class="sep solid" aria-hidden="true"></span>
	<button class="k icon" aria-label={t("키보드 접기/펴기")} data-tip={t("키보드 접기/펴기")} onpointerdown={noFocus} onclick={onkeyboard}><Icon name="keyboard" /></button>
</div>

<style>
	/* Same surface as the composer's footer: the app's tokens only, no colours of its own */
	.bar {
		display: flex;
		align-items: center;
		gap: 4px;
		padding: 4px 16px calc(4px + var(--sab)); /* first key on the 16px line, like the composer above a conversation */
		border-top: 1px solid var(--border);
		background: var(--bg-elev);
		user-select: none;
		-webkit-user-select: none;
		touch-action: manipulation;
		flex: none;
	}
	.strip {
		flex: 1;
		min-width: 0;
		position: relative;
	}
	/* Edge fades that only appear on the side where keys are hidden */
	.strip::before,
	.strip::after {
		content: "";
		position: absolute;
		top: 0;
		bottom: 0;
		width: 22px;
		z-index: 1;
		pointer-events: none;
		opacity: 0;
		transition: opacity var(--motion-fast) var(--ease-std);
	}
	.strip::before {
		left: 0;
		background: linear-gradient(to right, var(--bg-elev), transparent);
	}
	.strip::after {
		right: 0;
		background: linear-gradient(to left, var(--bg-elev), transparent);
	}
	.strip.fade-l::before,
	.strip.fade-r::after {
		opacity: 1;
	}
	.keys {
		display: flex;
		align-items: center;
		gap: 4px;
		overflow-x: auto;
		overflow-y: hidden;
		scrollbar-width: none;
		overscroll-behavior-x: contain;
		touch-action: pan-x;
		-webkit-overflow-scrolling: touch;
	}
	.keys::-webkit-scrollbar {
		display: none;
	}
	.sep {
		flex: none;
		width: 1px;
		height: 18px;
		margin: 0 4px;
		background: var(--border-strong);
	}
	.sep.solid {
		margin: 0;
	}
	/* Six fixed keys: keep Esc and Tab visible together on a 390px phone. */
	@media (max-width: 420px) {
		.bar > .k.icon {
			min-width: 36px;
		}
	}
	.k {
		flex: none;
		min-width: 40px;
		height: var(--control-h-sm);
		padding: 0 12px;
		border-radius: var(--radius-control);
		border: 1px solid var(--border);
		background: var(--bg-hover);
		color: var(--text);
		font-family: var(--mono);
		font-size: var(--fs-sm);
		font-weight: 500;
		line-height: 1;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		-webkit-tap-highlight-color: transparent;
		transition:
			background-color var(--motion-fast) var(--ease-std),
			color var(--motion-fast) var(--ease-std),
			border-color var(--motion-fast) var(--ease-std);
	}
	.k.icon {
		padding: 0;
		min-width: 40px;
		color: var(--text-dim);
	}
	.k.icon :global(svg) {
		width: 16px;
		height: 16px;
	}
	@media (hover: hover) {
		.k:where(:not(.on, [aria-disabled="true"], :active, :global([data-touch-press]))):hover { border-color: var(--text-dim); }
	}
	/* Pressed: a tint, like the app's list rows (no scale: the bar is a row of tightly packed keys) */
	.k:where(:not([aria-disabled="true"])):is(:active, :global([data-touch-press])) {
		scale: 1;
		background: var(--bg-press);
		border-color: var(--border-strong);
		color: var(--text);
	}
	/* Sticky modifier switched on: the app's accent (inverted by contrast), also exposed as aria-pressed */
	.k.mod.on {
		background: var(--accent);
		border-color: var(--accent);
		color: var(--accent-fg);
		font-weight: 700;
	}
	.k.mod.on:is(:active, :global([data-touch-press])):not([aria-disabled="true"]) {
		background: color-mix(in srgb, var(--accent) 78%, var(--accent-fg));
	}
	.k[aria-disabled="true"] {
		background: var(--disabled-bg);
		border-color: var(--disabled-border);
		color: var(--disabled-fg);
	}
	.k:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: -2px;
	}
</style>
