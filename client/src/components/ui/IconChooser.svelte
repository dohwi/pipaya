<script lang="ts" module>
	import type { IconShape } from "@shared/icon-shapes";
	import type { IconColor } from "@shared/sidebar-icons";

	/** What the user settled on. `picture` is base64 PNG; a `tile` keeps the parts the user left automatic out. */
	export type IconChoice =
		| { kind: "auto" }
		| { kind: "glyph"; shape: IconShape; color?: IconColor; tile: import("../../lib/icon-gallery").Tile }
		| { kind: "tile"; text?: string; color?: IconColor; tile: import("../../lib/icon-gallery").Tile }
		| { kind: "image"; picture: string };
</script>

<script lang="ts">
	import { untrack, type Snippet } from "svelte";
	import { ICON_COLORS, ICON_COLOR_NAMES, oneCharacter } from "@shared/sidebar-icons";
	import { errorText } from "../../lib/api";
	import { msg, t } from "../../lib/i18n";
	import { gridStep } from "../../lib/grid-nav";
	import { ICON_GALLERY } from "../../lib/icon-gallery";
	import { pictureToPng } from "../../lib/icon-tile";
	import { letterMark, tileOf } from "../../lib/project-icons.svelte";
	import { rovingKeys } from "../../lib/roving";
	import { app } from "../../lib/store.svelte";
	import Button from "./Button.svelte";
	import DialogBody from "./DialogBody.svelte";
	import DialogFooter from "./DialogFooter.svelte";
	import EmptyState from "./EmptyState.svelte";
	import FormField from "./FormField.svelte";
	import Icon from "./Icon.svelte";
	import IconTile from "./IconTile.svelte";
	import Modal from "./Modal.svelte";
	import SearchField from "./SearchField.svelte";
	import Segmented from "./Segmented.svelte";

	/**
	 * Choose an icon: automatic, a ready-made shape, a letter or emoji, or a picture. The caller stores the choice.
	 *  name, seed  what the automatic letter and colour come from
	 *  saved       the choice now in use; `image: true` when it is a picture
	 *  current     draws the icon in use (shown for "auto" and for a saved picture)
	 */
	let { title, name, seed = name, saved, autoNote, current, onsave, onclose }: {
		title: string;
		name: string;
		seed?: string;
		saved: { image?: boolean; shape?: IconShape; text?: string; color?: IconColor } | undefined;
		autoNote: string;
		current: Snippet<["auto" | "saved"]>;
		onsave: (choice: IconChoice) => Promise<void>;
		onclose: () => void;
	} = $props();

	const COLOR_LABEL: Record<IconColor, string> = { gray: msg("회색"), red: msg("빨강"), orange: msg("주황"), yellow: msg("노랑"), green: msg("초록"), teal: msg("청록"), blue: msg("파랑"), purple: msg("보라"), pink: msg("분홍") };
	const start = untrack(() => saved);
	let chosen = $state<IconChoice["kind"]>();
	/** Follows `saved` until a tab is picked: an item's icon may load after the dialog opened. */
	const savedShape = $derived(saved?.shape && Object.hasOwn(ICON_GALLERY, saved.shape) ? saved.shape : undefined);
	const kind = $derived(chosen ?? (savedShape ? "glyph" : saved?.image ? "image" : saved ? "tile" : "auto"));
	let text = $state(start?.text ?? "");
	let color = $state<IconColor | undefined>(start?.color);
	let glyph = $state<IconShape | undefined>(untrack(() => savedShape));
	let picture = $state<string>();
	let grid = $state<HTMLDivElement>();
	let focusedGlyph = $state<string>();
	let query = $state("");
	let busy = $state<"" | "read" | "save">("");
	let file = $state<HTMLInputElement | null>(null);

	const letter = $derived(oneCharacter(text));
	const badText = $derived(!!text.trim() && !letter);
	const choice = $derived.by<IconChoice | undefined>(() => {
		if (kind === "auto") return { kind };
		if (kind === "image") return picture ? { kind, picture } : undefined;
		if (kind === "glyph") {
			const tone = color ? ICON_COLORS[color] : { hue: letterMark(seed).hue, chroma: 0.1 };
			return glyph ? { kind, shape: glyph, color, tile: { path: ICON_GALLERY[glyph]!.path, ...tone } } : undefined;
		}
		if (badText || (!letter && !color)) return undefined;
		const own = { ...(letter ? { text: letter } : {}), ...(color ? { color } : {}) };
		return { kind, ...own, tile: tileOf(name, seed, own) };
	});
	const keepingImage = $derived(kind === "image" && saved?.image && !picture);
	const q = $derived(query.trim().toLowerCase());
	const shapes = $derived(Object.entries(ICON_GALLERY).filter(([id, g]) => !q || `${id} ${g.label} ${t(g.label)} ${g.words}`.toLowerCase().includes(q)));

	const glyphStop = $derived(shapes.find(([id]) => id === (focusedGlyph ?? glyph))?.[0] ?? shapes[0]?.[0]);

	// Reveal a saved choice below the fold without moving focus away from search.
	$effect(() => {
		if (!grid || q) return;
		const selected = grid.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
		if (selected) grid.scrollTop = selected.getBoundingClientRect().bottom - grid.getBoundingClientRect().bottom;
	});

	function gridKeys(e: KeyboardEvent) {
		if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !/^(Arrow|Home|End)/.test(e.key)) return;
		if (!grid) return;
		const cells = Array.from(grid.querySelectorAll("button"));
		const next = gridStep(e.key, cells.indexOf(e.currentTarget as HTMLButtonElement), cells.map((el) => el.getBoundingClientRect()));
		e.preventDefault();
		if (next !== null) cells[next]?.focus();
		else if (e.key === "ArrowUp") grid.closest("form")?.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
	}

	async function pick(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		const f = input.files?.[0];
		input.value = "";
		if (!f || busy) return;
		busy = "read";
		try {
			picture = await pictureToPng(f);
		} catch (err) {
			app.toast(errorText(err), "error");
		} finally {
			busy = "";
		}
	}

	async function save(e: SubmitEvent) {
		e.preventDefault();
		if (busy) return;
		if (!choice) {
			if (keepingImage) onclose();
			return;
		}
		busy = "save";
		try {
			const auto = choice.kind === "auto"; // read before saving: `kind` follows the saved icon
			await onsave(choice);
			app.toast(auto ? t("자동 아이콘으로 되돌렸습니다") : t("아이콘을 바꿨습니다"), "ok");
			onclose();
		} catch (err) {
			app.toast(errorText(err), "error");
		} finally {
			busy = "";
		}
	}
</script>

{#snippet colors()}
	<FormField label={t("색")} group>
		<div class="colors" use:rovingKeys={{ item: "button" }}>
			<button type="button" class="swatch auto" tabindex={!color ? 0 : -1} aria-pressed={!color} onclick={() => (color = undefined)}>{t("자동")}</button>
			{#each ICON_COLOR_NAMES as c (c)}
				<button type="button" class="swatch" style:--hue={ICON_COLORS[c].hue} style:--chroma={ICON_COLORS[c].chroma} tabindex={color === c ? 0 : -1} aria-pressed={color === c} aria-label={t(COLOR_LABEL[c])} data-tip={t(COLOR_LABEL[c])} onclick={() => (color = c)}>
					{#if color === c}<Icon name="check" />{/if}
				</button>
			{/each}
		</div>
	</FormField>
{/snippet}

<Modal {onclose} title={t("아이콘 바꾸기")} sub={title} width="s" layer={4} portal safeArea dismissible={busy !== "save"}>
	{#snippet headerLead()}
		<span class="preview" data-tip={title}>
			{#if choice?.kind === "image"}<img src="data:image/png;base64,{choice.picture}" alt="" />
			{:else if choice && choice.kind !== "auto"}<IconTile tile={choice.tile} size={40} />
			{:else}{@render current(kind === "auto" ? "auto" : "saved")}{/if}
		</span>
	{/snippet}
	<form id="icon-form" onsubmit={save}>
		<DialogBody gap>
			<Segmented scale label={t("아이콘")} value={kind} options={[{ id: "auto", label: t("자동") }, { id: "glyph", label: t("기본 아이콘") }, { id: "tile", label: t("글자·이모지") }, { id: "image", label: t("이미지") }]} onchange={(k) => (chosen = k)} />
			{#if kind === "auto"}
				<p class="note">{autoNote}</p>
			{:else if kind === "glyph"}
				<SearchField label={t("아이콘 검색")} bind:value={query} onkeydown={(e) => {
					if (e.key === "Enter" || e.key === "ArrowDown") e.preventDefault();
					if (e.key === "ArrowDown") grid?.querySelector<HTMLButtonElement>('button[tabindex="0"]')?.focus();
				}} />
				<div class="grid" bind:this={grid} role="group" aria-label={t("기본 아이콘")}>
					{#each shapes as [id, g] (id)}
						<button type="button" class="cell" onkeydown={gridKeys} tabindex={glyphStop === id ? 0 : -1} onfocus={() => (focusedGlyph = id)} onblur={() => (focusedGlyph = undefined)} aria-pressed={glyph === id} aria-label={t(g.label)} data-tip={t(g.label)} onclick={() => (glyph = id as IconShape)}>
							<svg viewBox="0 0 24 24" aria-hidden="true"><path d={g.path} /></svg>
						</button>
					{:else}
						<div class="none" role="status"><EmptyState>{t("일치하는 아이콘이 없습니다")}</EmptyState></div>
					{/each}
				</div>
				{@render colors()}
			{:else if kind === "tile"}
				<FormField label={t("글자나 이모지 하나")} hint={badText ? undefined : t("비워 두면 이름의 첫 글자를 씁니다")}>
					<input class="field" bind:value={text} maxlength={40} aria-invalid={badText} autocomplete="off" />
					{#if badText}<small class="invalid" role="alert">{t("글자나 이모지를 하나만 입력하세요")}</small>{/if}
				</FormField>
				{@render colors()}
			{:else}
				<FormField label={t("이미지")} hint={t("PNG·JPEG·WebP, 정사각형에 가까울수록 좋습니다.")} group>
					<div><Button disabled={!!busy} onclick={() => file?.click()}>{picture || saved?.image ? t("다른 이미지 고르기") : t("이미지 고르기")}</Button></div>
					<input bind:this={file} type="file" accept="image/png,image/jpeg,image/webp" hidden onchange={pick} />
				</FormField>
			{/if}
		</DialogBody>
	</form>
	<DialogFooter>
		<Button disabled={busy === "save"} onclick={onclose}>{t("취소")}</Button>
		<Button variant="primary" type="submit" form="icon-form" disabled={(!choice && !keepingImage) || !!busy}>{t("저장")}</Button>
	</DialogFooter>
</Modal>

<style>
	form {
		display: contents;
	}
	.preview {
		display: grid;
		place-items: center;
		flex: none;
		width: 40px;
		height: 40px;
		border-radius: var(--radius-sm);
	}
	.preview img {
		width: 40px;
		height: 40px;
		object-fit: contain;
		border-radius: inherit;
	}
	.invalid {
		color: var(--danger);
		font-size: var(--fs-xs);
		line-height: 20px;
	}
	.note {
		margin: 0;
		font-size: var(--fs-sm);
		line-height: 20px;
		color: var(--text-dim);
	}
	/* a fixed height, so a search with few hits does not make the dialog jump */
	.grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(40px, 1fr));
		align-content: start;
		gap: 4px;
		/* Don't let the flex body shrink the grid to zero in a short window. */
		flex: none;
		height: 216px;
		overflow-y: auto;
	}
	@media (max-height: 640px) {
		.grid { height: 128px; } /* three rows and two gaps */
	}
	.none {
		grid-column: 1 / -1;
	}
	.cell {
		display: grid;
		place-items: center;
		height: 40px;
		padding: 0;
		border: 1px solid transparent;
		border-radius: var(--radius-sm);
		background: none;
		color: var(--text-dim);
	}
	.cell svg {
		display: block;
		width: 20px;
		height: 20px;
		fill: none;
		stroke: currentColor;
		stroke-width: 1.9;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
	.cell[aria-pressed="true"] {
		border-color: var(--accent);
		background: var(--bg-hover);
		color: var(--text);
	}
	.cell:is(:active, :global([data-touch-press])):enabled { background: var(--bg-press); }
	.cell:focus-visible {
		outline-offset: -2px; /* the grid clips at its edge */
	}
	@media (hover: hover) {
		.cell:hover {
			background: var(--bg-hover);
			color: var(--text);
		}
	}
	.colors {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.swatch {
		display: grid;
		place-items: center;
		color: white;
		font-size: 16px;
		width: 28px;
		height: 28px;
		padding: 0;
		border: 1px solid transparent;
		border-radius: var(--radius-sm);
		background: oklch(0.52 var(--chroma) var(--hue));
	}
	.swatch.auto {
		width: auto;
		padding: 0 8px;
		border-color: var(--border-strong);
		background: none;
		color: var(--text-dim);
		font-size: var(--fs-sm);
	}
	.swatch.auto[aria-pressed="true"] {
		border-color: var(--accent);
		background: var(--bg-hover);
		color: var(--text);
	}
	.swatch:is(:active, :global([data-touch-press])) {
		opacity: 0.8;
	}
	@media (pointer: coarse) {
		.swatch {
			width: 40px;
			height: 40px;
		}
	}
</style>
