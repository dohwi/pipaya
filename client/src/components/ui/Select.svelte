<script lang="ts" generics="T extends string | number">
	import { tick, untrack } from "svelte";
	import StatusDot from "./StatusDot.svelte";
	import Icon, { type IconName } from "./Icon.svelte";
	import { verticalFade } from "../../lib/edge-fade";
	import { popupListHeight, popupViewport } from "../../lib/ui-scale";
	import { portal } from "../../lib/dialog";
	import { backSteps } from "../../lib/back-steps.svelte";
	import { surfaceIn, surfaceOut } from "../../lib/motion";

	/**
	 * One dropdown for every setting, in place of the native <select> (whose popup looks different on each OS, cannot
	 * be animated and cannot sit in a themed card) and of <datalist> (no styling, no keyboard hint).
	 *
	 * Focus stays on the trigger the whole time: the list is a listbox the trigger points at with aria-activedescendant,
	 * so a modal's focus trap and Esc handling keep working. The list lives on <body> (a modal clips and scrolls) and
	 * opens downwards, or upwards when there is no room.
	 *
	 * `editable`: the trigger is a text field and the options are suggestions; whatever is typed is committed on Enter or
	 * blur (a font name that is not in the list). Otherwise only an option can be chosen. `oninput` sees every keystroke
	 * before that, for a form whose Save button must wake up while the user is still typing.
	 */
	let {
		options,
		value,
		onchange,
		oninput,
		label,
		centered = false,
		centerMenu = false,
		id,
		placeholder = "",
		disabled = false,
		editable = false,
		invalid = false,
		required = false,
		describedby,
		size = "md",
		width = "100%",
		mono = false,
		cell = false,
		prefix,
		indicator,
		leadingIcon,
		note,
		autoopen = false,
		anchor,
		onclose,
	}: {
		/** `level`: a reasoning level whose colour (app.css `data-level`) the option and, when chosen, a cell carry; `color` any other */
		/** `short`: what a cell shows when the option is chosen (the list keeps the full `label`) */
		options: { value: T; label: string; short?: string; hint?: string; disabled?: boolean; level?: string; color?: string }[];
		value: T | string;
		onchange: (value: T) => void;
		/** editable only: the text as it is typed, before it is committed */
		oninput?: (text: string) => void;
		/** accessible name when no <label for> points at the trigger */
		label?: string;
		centered?: boolean;
		/** Compact list with its options and frame centered on the trigger. */
		centerMenu?: boolean;
		id?: string;
		placeholder?: string;
		disabled?: boolean;
		editable?: boolean;
		invalid?: boolean;
		required?: boolean;
		describedby?: string;
		size?: "sm" | "md";
		/** any CSS width; the list is at least as wide as the trigger */
		width?: string;
		mono?: boolean;
		/**
		 * One cell of an option bar (the model picker's account, strength and speed): "<prefix> <choice> ▾" centred in a
		 * borderless 30px cell that fills its slot; the bar draws the frame and the hairlines between cells. The chosen
		 * option's colour tints the choice. Its list is as wide as its content.
		 */
		cell?: boolean;
		/** cell: the setting's name before the choice ("계정") */
		prefix?: string;
		/** Identifies the selection on the standard trigger. */
		leadingIcon?: IconName;
		/** Notice about the choices, not the selected value. Shown beside the standard trigger's arrow. */
		indicator?: { tone: "ok" | "danger"; label: string };
		/** a line at the bottom of the open list (what the choices mean, a cost) */
		note?: string;
		/** open (and focus) on mount: a click on a part of another control that stands for this choice */
		autoopen?: boolean;
		/**
		 * Passed at all (even null): no trigger of its own; the list opens beside this element whenever it is set (a tag on
		 * another control, like the composer's strength tag) and takes the focus itself. `onclose` reports it closed.
		 */
		anchor?: HTMLElement | null;
		onclose?: () => void;
	} = $props();

	const uid = $props.id();
	const listId = `${uid}-list`;
	const optId = (i: number) => `${uid}-o${i}`;

	let root = $state<HTMLElement | null>(null);
	let trigger = $state<HTMLElement | null>(null);
	let list = $state<HTMLElement | null>(null);
	let scroller = $state<HTMLElement | null>(null);
	let open = $state(false);
	const anchored = $derived(anchor !== undefined);
	/** where focus goes back to: the trigger, or the button the anchor sits in */
	const home = () => (anchored ? (anchor?.closest<HTMLElement>("button") ?? anchor) : editable ? trigger?.querySelector("input") : trigger);
	let active = $state(-1);
	let pos = $state({ left: 0, inset: 0, width: 0, maxWidth: 0, maxHeight: 280, up: false });
	let draft = $state<string | null>(null);

	const selected = $derived(options.findIndex((o) => o.value === value));
	/** Options with a hint stack it under the label: a long hint (a CLI mode's sentence) wraps instead of pushing the label out. */
	const hinted = $derived(options.some((o) => o.hint));
	const shown = $derived(selected >= 0 ? options[selected]!.label : editable ? String(value ?? "") : "");
	const tint = $derived(selected >= 0 ? options[selected]! : undefined);

	function place() {
		const at = anchored ? anchor : trigger;
		if (!at) return;
		const r = at.getBoundingClientRect();
		const v = popupViewport();
		const top = r.top / v.zoom, bottom = r.bottom / v.zoom;
		const above = top - v.top - 14, below = v.bottom - bottom - 14; // 6px to the field, 8px to the edge
		const want = Math.min(320, options.length * (hinted ? 54 : 35) + 10 + (note ? 48 : 0));
		const up = below < want && above > below;
		const triggerWidth = r.width / v.zoom;
		const width = Math.min(Math.max(triggerWidth, !centerMenu && (hinted || note) ? 280 : 160), v.width - 16);
		const desired = r.left / v.zoom + (centerMenu ? (triggerWidth - width) / 2 : 0);
		const left = Math.max(v.left + 8, Math.min(desired, v.right - width - 8));
		const maxHeight = popupListHeight(v.height, up ? above : below, want, note ? 320 : 280);
		pos = {
			left, width, up, maxHeight, maxWidth: v.right - left - 8,
			inset: up
				? window.innerHeight / v.zoom - Math.max(v.top + 8 + maxHeight, Math.min(top - 6, v.bottom - 8))
				: Math.min(v.bottom - 8 - maxHeight, Math.max(bottom + 6, v.top + 8)),
		};
	}
	async function show() {
		if (disabled || open || !options.length) return;
		place();
		active = selected >= 0 ? selected : options.findIndex((o) => !o.disabled);
		open = true;
		await tick();
		reveal();
	}
	$effect(() => {
		if (!autoopen || !trigger) return;
		// after the dialog around it has placed itself, so the list opens where the trigger ends up
		const id = requestAnimationFrame(() => { trigger?.focus(); void show(); });
		return () => cancelAnimationFrame(id);
	});
	$effect(() => {
		if (!anchored) return;
		if (!anchor) {
			untrack(() => open && hide());
			return;
		}
		const id = requestAnimationFrame(() => void show().then(() => scroller?.focus({ preventScroll: true })));
		return () => cancelAnimationFrame(id);
	});
	function hide() {
		open = false;
		active = -1;
		if (anchored) onclose?.();
	}
	// Back closes the list, not the dialog behind it.
	backSteps(() => (open ? 1 : 0), () => {
		draft = null;
		hide();
	});
	/** anchored: focus leaving the list closes it (not towards the anchor's button: a click there toggles it itself) */
	function onfocusout(e: FocusEvent) {
		const to = e.relatedTarget as Node | null;
		if (!anchored || !open || (to && (list?.contains(to) || home()?.contains(to)))) return;
		hide();
	}
	function reveal() {
		list?.querySelector(`#${CSS.escape(optId(active))}`)?.scrollIntoView({ block: "nearest" });
	}
	function pick(i: number) {
		const o = options[i];
		if (!o || o.disabled) return;
		draft = null;
		const back = home(); // before hide: an anchored list's onclose clears the anchor
		hide();
		if (o.value !== value) onchange(o.value);
		back?.focus();
	}
	function move(step: number, from = active) {
		const n = options.length;
		for (let k = 1; k <= n; k++) {
			const i = (((from + step * k) % n) + n) % n;
			if (!options[i]!.disabled) return (active = i), reveal();
		}
	}
	function edge(last: boolean) {
		const i = last ? options.map((o) => !o.disabled).lastIndexOf(true) : options.findIndex((o) => !o.disabled);
		if (i >= 0) (active = i), reveal();
	}

	let typed = "";
	let typedTimer: ReturnType<typeof setTimeout> | undefined;
	function typeahead(ch: string) {
		clearTimeout(typedTimer);
		typed += ch.toLowerCase();
		typedTimer = setTimeout(() => (typed = ""), 600);
		const from = typed.length === 1 ? active : active - 1;
		for (let k = 1; k <= options.length; k++) {
			const i = (from + k + options.length) % options.length;
			if (!options[i]!.disabled && options[i]!.label.toLowerCase().startsWith(typed)) {
				if (!open) void show();
				active = i;
				reveal();
				return;
			}
		}
	}

	function onkeydown(e: KeyboardEvent) {
		if (disabled || e.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey) return;
		const k = e.key;
		if (k === "ArrowDown" || k === "ArrowUp") {
			e.preventDefault();
			if (!open) void show();
			else if (active < 0) edge(k === "ArrowUp");
			else move(k === "ArrowDown" ? 1 : -1);
		} else if (k === "Escape") {
			if (!open) return;
			e.preventDefault(); // the modal behind keeps its Esc for the next press
			draft = null;
			const back = anchored ? home() : null;
			hide();
			back?.focus();
		} else if (k === "Enter" || (k === " " && !editable)) {
			if (open && active >= 0) (e.preventDefault(), pick(active));
			else if (!editable) (e.preventDefault(), void show());
			else { e.preventDefault(); commit(); hide(); }
		} else if (k === "Tab") {
			if (open) hide();
		} else if (!editable && (k === "Home" || k === "End") && open) {
			e.preventDefault();
			edge(k === "End");
		} else if (!editable && k.length === 1) {
			typeahead(k);
		}
	}

	function commit() {
		if (draft === null) return;
		const next = draft.trim();
		draft = null;
		if ((next || !required) && next !== value) onchange(next as T);
	}
	function onblur() {
		if (editable) commit();
		hide();
	}

	/** A press outside both the trigger and the list closes it; a press inside the list must not steal focus. */
	function outside(e: PointerEvent) {
		if (!open || e.button > 2) return; // the mouse Back button takes the list's own step
		const n = e.target as Node | null;
		if (n && (root?.contains(n) || anchor?.contains(n) || list?.contains(n))) return;
		hide();
	}
	function onscroll(e: Event) {
		if (!open) return;
		const target = e.target;
		if (target instanceof Node && list?.contains(target)) return;
		const host = anchor ?? root;
		// Only close when an ancestor of this control scrolls (or the trigger disappeared); background pane scrolls (e.g. streaming chat) must leave the menu open.
		if (
			!host?.isConnected ||
			target === document ||
			target === document.documentElement ||
			target === document.body ||
			(target instanceof Node && target.contains(host))
		) {
			hide();
		}
	}
	$effect(() => {
		if (!open || !window.visualViewport) return;
		const viewport = window.visualViewport;
		viewport.addEventListener("resize", place);
		viewport.addEventListener("scroll", place);
		return () => {
			viewport.removeEventListener("resize", place);
			viewport.removeEventListener("scroll", place);
		};
	});
	function onresize() {
		if (!open) return;
		if (editable && document.activeElement === trigger?.querySelector("input")) {
			place();
			return;
		}
		hide();
	}
</script>

<svelte:window onpointerdown={outside} {onresize} />
<svelte:document onscrollcapture={onscroll} />

{#if !anchored}
<div class="sel" class:sm={size === "sm"} class:cell class:open class:invalid class:disabled class:mono class:wide={editable} bind:this={root} style:--sel-w={width}>
	{#if editable}
		<div class="trigger edit" bind:this={trigger}>
			<input
				{id}
				type="text"
				role="combobox"
				aria-expanded={open}
				aria-controls={listId}
				aria-autocomplete="list"
				aria-activedescendant={open && active >= 0 ? optId(active) : undefined}
				aria-label={label}
				aria-invalid={invalid ? "true" : undefined}
				aria-describedby={describedby}
				{placeholder}
				{disabled}
				spellcheck="false"
				autocomplete="off"
				value={draft ?? shown}
				oninput={(e) => { draft = e.currentTarget.value; active = -1; oninput?.(draft); }}
				{onkeydown}
				onblur={onblur}
			/>
			<button type="button" class="chev" tabindex="-1" aria-hidden="true" {disabled} onpointerdown={(e) => e.preventDefault()} onclick={() => (open ? hide() : (void show(), trigger?.querySelector("input")?.focus()))}>
				<Icon name="chevron-down" />
			</button>
		</div>
	{:else}
		<button
			{id}
			type="button"
			class="trigger"
			data-tip={indicator?.label}
			class:centered={centered && !cell}
			role="combobox"
			aria-haspopup="listbox"
			aria-expanded={open}
			aria-controls={listId}
			aria-activedescendant={open && active >= 0 ? optId(active) : undefined}
			aria-label={label}
			aria-invalid={invalid ? "true" : undefined}
			aria-required={required ? "true" : undefined}
			aria-describedby={indicator ? [describedby, `${uid}-notice`].filter(Boolean).join(" ") : describedby}
			{disabled}
			bind:this={trigger}
			onclick={() => (open ? hide() : show())}
			{onkeydown}
			onblur={onblur}
		>
			{#if cell}
				{#if prefix}<span class="pre">{prefix}</span>{/if}
				<span class="text val" data-level={tint?.level} style:--lv={tint?.color}>{tint?.short ?? (shown || placeholder)}</span>
			{:else}
				{#if leadingIcon}<span class="lead"><Icon name={leadingIcon} /></span>{/if}
				<span class="text" class:ph={!shown}>{shown || placeholder}</span>
				{#if indicator}<span class="signal"><StatusDot size={6} tone={indicator.tone} /></span>{/if}
			{/if}
			<span class="chev"><Icon name="chevron-down" /></span>
		</button>
		{#if indicator}<span hidden id="{uid}-notice">{indicator.label}</span>{/if}
	{/if}
</div>
{/if}

{#if open}
	<!-- Focus stays on the trigger and its keys drive this list (aria-activedescendant); the options are only clickable for a pointer. -->
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<div
		use:portal
		bind:this={list}
		role="presentation"
		class="list vfade"
		class:up={pos.up}
		class:centerMenu
		class:sm={size === "sm"}
		class:mono
		in:surfaceIn={{ y: pos.up ? 4 : -4 }}
		out:surfaceOut={{ y: pos.up ? 4 : -4 }}
		style:left="{pos.left}px"
		style:top={pos.up ? undefined : `${pos.inset}px`}
		style:bottom={pos.up ? `${pos.inset}px` : undefined}
		style:min-width="{pos.width}px"
		style:max-width="{pos.maxWidth}px"
		style:width={centerMenu || hinted || note ? `${pos.width}px` : undefined}
		style:max-height="{pos.maxHeight}px"
		onpointerdown={(e) => e.preventDefault()}
	>
		<div class="scroller" id={listId} role="listbox" tabindex="-1" aria-label={label} use:verticalFade bind:this={scroller}
			aria-activedescendant={anchored && active >= 0 ? optId(active) : undefined} onkeydown={anchored ? onkeydown : undefined} {onfocusout}>
		{#each options as o, i (o.value)}
			<div
				id={optId(i)}
				class="opt"
				class:on={i === selected}
				class:act={i === active}
				role="option"
				tabindex="-1"
				aria-selected={i === selected}
				aria-disabled={o.disabled ? "true" : undefined}
				onpointermove={() => !o.disabled && (active = i)}
				onclick={() => pick(i)}
				data-level={o.level}
				style:--lv={o.color}
				class:tinted={!!o.level || !!o.color}
			>
				{#if hinted}
					<span class="otx"><span class="ol">{o.label}</span>{#if o.hint}<span class="oh">{o.hint}</span>{/if}</span>
				{:else}
					<span class="ol">{o.label}</span>
				{/if}
				<span class="ck">{#if i === selected}<Icon name="check" />{/if}</span>
			</div>
		{/each}
		</div>
		{#if note}<p class="note">{note}</p>{/if}
	</div>
{/if}

<style>
	.sel {
		position: relative;
		display: inline-block;
		width: var(--sel-w);
		min-width: 0;
		max-width: 100%;
	}
	.trigger {
		display: flex;
		align-items: center;
		gap: 8px;
		width: 100%;
		height: var(--control-h);
		padding: 0 8px 0 12px;
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-control);
		background: var(--bg);
		color: var(--text);
		font-size: var(--fs-lg);
		line-height: 24px;
		text-align: left;
		transition:
			border-color var(--motion-fast) var(--ease-std),
			background-color var(--motion-fast) var(--ease-std);
	}
	.sm .trigger {
		height: var(--control-h-sm);
		padding: 0 8px;
		font-size: var(--fs-md);
		line-height: 20px;
	}
	/* Balance the chevron, letting long labels reclaim the empty leading track. */
	.trigger.centered {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(0, max-content) minmax(28px, 1fr);
		gap: 0;
		padding-inline: 8px;
		text-align: center;
	}
	.signal { display: flex; }
	.centered:has(.lead) { grid-template-columns: minmax(24px, 1fr) minmax(0, max-content) minmax(28px, 1fr); }
	.centered:has(.signal) { grid-template-columns: minmax(32px, 1fr) minmax(0, max-content) minmax(32px, 1fr); }
	.centered .signal { grid-area: 1 / 3; justify-self: end; margin-right: 24px; }
	.centered .text { grid-area: 1 / 2; }
	.centered .chev { grid-area: 1 / 3; justify-self: end; }
	.mono .trigger {
		font-family: var(--mono);
		font-size: var(--fs-sm);
		line-height: 20px;
	}
	@media (hover: hover) {
		button.trigger:hover:not(:disabled):where(:not(:active, :global([data-touch-press]))) {
			background: var(--bg-hover);
		}
	}
	.trigger:focus-visible,
	.trigger:focus-within,
	.open .trigger {
		outline: 2px solid var(--accent);
		outline-offset: -1px; /* inside the border: never clipped by a dialog body */
		border-color: var(--accent);
	}
	.invalid .trigger {
		border-color: var(--danger);
	}
	.disabled .trigger {
		background: var(--disabled-bg);
		border-color: var(--disabled-border);
		color: var(--disabled-fg);
		cursor: not-allowed;
	}
	.text {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.text.ph {
		color: var(--text-faint);
	}
	/* cell: "<name> <choice> ▾" centred in a borderless 30px cell; the bar around it draws the frame (rule 8: no box in a box) */
	.cell {
		width: 100%;
		min-width: 0;
	}
	.cell .trigger {
		justify-content: center;
		gap: 4px;
		height: 30px; /* a 32px bar less its frame, like Segmented's */
		padding: 0 12px;
		border: 0;
		border-radius: inherit;
		background: transparent;
		font-size: var(--fs-sm);
		line-height: 20px;
	}
	/* open: the cell fills like a pressed row, no ring (a square ring on a middle cell reads as a stray box); the keyboard
	   focus ring stays, drawn inside the cell so the bar's frame and the hairline beside it stay visible */
	.cell .trigger:focus-within,
	.cell.open .trigger {
		outline: none;
	}
	.cell.open .trigger {
		background: var(--bg-active);
	}
	.cell .trigger:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: -2px;
	}
	.cell .text {
		flex: 0 1 auto;
	}
	.pre {
		flex: none;
		color: var(--text-faint);
	}
	.val {
		font-weight: 600;
		color: var(--lv, var(--text));
	}
	/* the chevron box as wide as its 14px glyph, so the group "name choice ▾" centres on its ink, not on a padded box */
	.cell .chev {
		width: 14px;
	}
	.cell .chev :global(svg) {
		width: 14px;
		height: 14px;
	}
	.edit input {
		flex: 1;
		min-width: 0;
		height: 100%;
		padding: 0;
		border: 0;
		background: transparent;
		color: inherit;
		font: inherit;
		outline: none;
	}
	.lead {
		flex: none;
		color: var(--sel-icon, var(--text-dim));
		font-size: 16px;
	}
	.chev {
		flex: none;
		display: grid;
		place-items: center;
		width: 20px;
		height: 20px;
		padding: 0;
		color: var(--text-faint);
		/* closing: back over `fast` without the spring, in step with the list's own faster exit (surfaceOut) */
		transition: transform var(--motion-fast) var(--ease-exit);
	}
	.open .chev {
		transform: rotate(180deg);
		transition: transform var(--motion-normal) var(--ease);
	}
	.chev :global(svg) {
		width: 16px;
		height: 16px;
		stroke-width: 2;
	}
	.list {
		position: fixed;
		z-index: var(--z-dropdown);
		display: flex;
		flex-direction: column;
		overflow: hidden;
		border: 1px solid var(--border-strong);
		border-radius: var(--radius);
		background: var(--bg-elev);
		box-shadow: var(--shadow-overlay);
		--fade-bg: var(--bg-elev);
		--fade-h: 20px;
	}
	.scroller {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		gap: 1px;
		padding: 4px;
		overflow-x: hidden;
		overflow-y: auto;
		overscroll-behavior: contain;
	}
	.list.mono {
		font-family: var(--mono);
	}
	.opt {
		display: flex;
		align-items: center;
		gap: 8px;
		min-height: 34px;
		padding: 0 8px;
		border-radius: var(--radius-sm);
		font-size: var(--fs-lg); /* same size as the md trigger: no jump when it opens */
		line-height: 20px;
		color: var(--text);
		cursor: pointer;
		transition: background-color var(--motion-fast) var(--ease-std);
	}
	/* Mirror the checkmark and its gap to keep the option and hint on the same axis. */
	.centerMenu .opt { padding-left: 32px; text-align: center; }
	.list.sm .opt { font-size: var(--fs-md); }
	.list.mono .opt { font-size: var(--fs-sm); }
	.opt.act {
		background: var(--bg-hover);
	}
	.opt.on {
		font-weight: 600;
	}
	/* a strength (or a costly speed) is named in its colour, as on the cell */
	.opt.tinted .ol {
		color: var(--lv);
	}
	.note {
		flex: none;
		margin: 0;
		padding: 8px 12px;
		border-top: 1px solid var(--border);
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-faint);
	}
	.opt[aria-disabled="true"] {
		color: var(--disabled-fg);
		cursor: not-allowed;
	}
	.ol {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.otx {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		padding: 8px 0;
	}
	.oh {
		font-size: var(--fs-xs);
		line-height: 16px;
		font-weight: 400;
		color: var(--text-faint);
		overflow-wrap: anywhere;
	}
	.ck {
		flex: none;
		width: 16px;
		height: 16px;
	}
	.ck :global(svg) {
		width: 16px;
		height: 16px;
		stroke: var(--text);
		stroke-width: 2.2;
	}
	@media (max-width: 640px) {
		/* prevent iOS Safari auto-zoom on focus (design-system.md) */
		.edit input {
			font-size: var(--fs-lg);
		}
	}
</style>
