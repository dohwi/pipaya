<script lang="ts">
	import { untrack } from "svelte";
	import { blendThumbnail } from "../lib/blend-preview";
	import { extOf } from "../lib/files";
	import { t } from "../lib/i18n";
	import Button from "./ui/Button.svelte";
	import EmptyState from "./ui/EmptyState.svelte";
	import Spinner from "./ui/Spinner.svelte";

	let { url, name }: { url: string; name: string } = $props();
	let canvas = $state<HTMLCanvasElement>();
	let reset = $state<(() => void) | undefined>();
	let pending = $state(true);
	let failed = $state(false);
	let family = $state("");
	const ext = $derived(extOf(name));
	const font = $derived(["TTF", "OTF", "WOFF", "WOFF2"].includes(ext));
	const blend = $derived(ext === "BLEND");

	$effect(() => {
		const controller = new AbortController();
		const { signal } = controller;
		const target = untrack(() => canvas);
		const format = ext;
		const isFont = font;
		let face: FontFace | undefined;
		pending = true;
		failed = false;
		reset = undefined;
		fetch(url, { signal }).then(response => response.arrayBuffer()).then(async data => {
			if (signal.aborted) return;
			if (isFont) {
				face = await new FontFace(`sample-${Math.random().toString(36).slice(2)}`, data).load();
				if (signal.aborted) return;
				document.fonts.add(face);
				family = face.family;
			} else if (!target) return;
			else if (format === "BLEND") {
				const thumb = blendThumbnail(data);
				const ctx = target.getContext("2d");
				if (!thumb || !ctx) throw Error("No thumbnail");
				target.width = thumb.width;
				target.height = thumb.height;
				ctx.putImageData(new ImageData(thumb.pixels, thumb.width, thumb.height), 0, 0);
			} else {
				const { showModel } = await import("../lib/model-preview");
				const restore = await showModel(target, data, format, signal);
				if (!signal.aborted) reset = restore;
			}
		}).catch(() => {
			if (!signal.aborted) failed = true;
		}).finally(() => {
			if (!signal.aborted) pending = false;
		});
		return () => {
			controller.abort();
			if (face) document.fonts.delete(face);
		};
	});
	// Font specimens test glyph coverage regardless of the interface language.
	const mixedSample = "Aa 가나 123"; // i18n-ok: mixed Latin and Hangul glyphs
	const hangulSample = "가나다라마바사아자차카타파하"; // i18n-ok: Hangul glyphs
</script>

<div class="asset">
	{#if failed}
		<EmptyState tone="plain">{blend ? t("Blender 미리보기 이미지를 읽을 수 없습니다") : font ? t("폰트를 읽을 수 없습니다") : t("3D 모델을 표시할 수 없습니다. 외부 파일이 필요 없는 모델만 지원합니다.")}</EmptyState>
	{:else}
		{#if pending}<Spinner />{/if}
		{#if font}
			{#if !pending}
				<div class="sample" style:font-family={family}>
					<div>{mixedSample}</div>
					<div>ABCDEFGHIJKLMNOPQRSTUVWXYZ</div>
					<div>abcdefghijklmnopqrstuvwxyz</div>
					<div>{hangulSample}</div>
					<div>0123456789 !? @#% &amp;</div>
				</div>
			{/if}
		{:else}
			<canvas bind:this={canvas} class:model={!blend} class:pending aria-label={name}></canvas>
			{#if reset}
				<div class="tools">
					<span>{t("드래그로 회전 · 스크롤이나 두 손가락으로 확대/축소")}</span>
					<Button size="sm" onclick={reset}>{t("시점 초기화")}</Button>
				</div>
			{:else if blend && !pending}
				<span>{t("Blender에 저장된 미리보기")}</span>
			{/if}
		{/if}
	{/if}
</div>

<style>
	.asset {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		justify-items: center;
		align-items: center;
		gap: 12px;
		width: 100%;
		color: var(--text-dim);
		font-size: var(--fs-sm);
	}
	canvas { max-width: 100%; max-height: calc(var(--dvh) * 0.52); }
	canvas.model { width: 100%; height: min(calc(var(--dvh) * 0.52), 440px); cursor: grab; }
	canvas.model:active { cursor: grabbing; }
	.pending { visibility: hidden; pointer-events: none; }
	.tools { display: flex; align-items: center; justify-content: space-between; gap: 12px; width: 100%; }
	.sample { width: 100%; font-size: 1.5rem; color: var(--text); overflow-wrap: anywhere; line-height: 1.6; }
	.sample div:first-child { font-size: 2em; margin-bottom: 12px; }
</style>
