<script lang="ts">
	import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
	import { onMount } from "svelte";
	import { t } from "../lib/i18n";
	import { isMobileAgent, isTauri } from "../lib/tauri";
	import Button from "./ui/Button.svelte";
	import EmptyState from "./ui/EmptyState.svelte";
	import IconButton from "./ui/IconButton.svelte";

	// Both callers key this component by the preview blob, including on revalidation.
	let { url, name, mime }: { url: string; name: string; mime: string } = $props();
	const native = $derived(mime === "application/pdf" && navigator.pdfViewerEnabled && !isTauri() && !isMobileAgent(navigator));
	let pdf = $state.raw<PDFDocumentProxy>();
	let page = $state(1);
	let zoom = $state(1);
	let failed = $state(false);
	let pending = $state(true);
	let viewport = $state<HTMLDivElement>();
	let width = $state(0);

	onMount(() => {
		if (native) return;
		const ctl = new AbortController();
		let task: PDFDocumentLoadingTask | undefined;
		async function load() {
			const [{ openPdf }, bytes] = await Promise.all([
				import("../lib/pdf-preview"),
				fetch(url, { signal: ctl.signal }).then(res => res.arrayBuffer()),
			]);
			if (ctl.signal.aborted) return;
			task = openPdf(bytes);
			const doc = await task.promise;
			if (!ctl.signal.aborted) pdf = doc;
		}
		load().catch(() => { if (!ctl.signal.aborted) failed = true; });
		return () => {
			ctl.abort();
			void task?.destroy().catch(() => {});
		};
	});

	$effect(() => {
		const doc = pdf, host = viewport, number = page, factor = zoom, cssWidth = width * factor;
		if (!doc || !host || !cssWidth) return;
		let cancelled = false;
		let render: RenderTask | undefined;
		let sheet: PDFPageProxy | undefined;
		pending = true;
		failed = false;
		const draw = async () => {
			sheet = await doc.getPage(number);
			if (cancelled) return;
			const base = sheet.getViewport({ scale: 1 });
			// Bound both dimensions and total backing pixels on high-DPI phones and large drawings.
			const scale = Math.min(cssWidth * devicePixelRatio / base.width, 4096 / Math.max(base.width, base.height),
				Math.sqrt(8_000_000 / (base.width * base.height)));
			const view = sheet.getViewport({ scale });
			const canvas = document.createElement("canvas");
			canvas.width = Math.ceil(view.width);
			canvas.height = Math.ceil(view.height);
			canvas.style.width = `${factor * 100}%`;
			canvas.setAttribute("aria-label", `${name} · ${number} / ${doc.numPages}`);
			render = sheet.render({ canvas, viewport: view });
			await render.promise;
			if (cancelled) return;
			host.replaceChildren(canvas);
			pending = false;
		};
		draw().catch(() => { if (!cancelled) failed = true; });
		return () => {
			cancelled = true;
			render?.cancel();
			sheet?.cleanup();
			host.replaceChildren();
		};
	});
</script>

{#if native}
	<iframe class="pdf" src={url} title={name}></iframe>
{:else}
	<div class="pdf">
		{#if pdf}
			<div class="tools">
				<div class="group">
					<IconButton icon="chevron-left" label={t("이전")} tip disabled={page <= 1} onclick={() => page--} />
					<span aria-live="polite">{page} / {pdf.numPages}</span>
					<IconButton icon="chevron-right" label={t("다음")} tip disabled={page >= pdf.numPages} onclick={() => page++} />
				</div>
				<div class="group">
					<IconButton icon="minus" label={t("축소")} tip disabled={zoom <= 1} onclick={() => zoom /= 2} />
					<Button variant="ghost" size="sm" aria-label={t("맞춤")} disabled={zoom === 1} onclick={() => (zoom = 1)}>{zoom * 100}%</Button>
					<IconButton icon="plus" label={t("확대")} tip disabled={zoom >= 8} onclick={() => zoom *= 2} />
				</div>
			</div>
		{/if}
		<div class="stage" bind:clientWidth={width}>
			<div class="pages" bind:this={viewport}></div>
			{#if failed}
				<EmptyState tone="plain" compact>{t("미리보기를 표시할 수 없습니다. 저장해서 열어 보세요.")}</EmptyState>
			{:else if pending}
				<EmptyState tone="plain" compact loading />
			{/if}
		</div>
	</div>
{/if}

<style>
	.pdf {
		display: flex;
		flex-direction: column;
		width: 100%;
		height: 100%;
		border: 0;
	}
	.tools, .group {
		display: flex;
		align-items: center;
		justify-content: space-between;
		font-size: var(--fs-sm);
		font-variant-numeric: tabular-nums;
	}
	.tools { flex-wrap: wrap; padding-bottom: 8px; }
	.stage {
		flex: 1;
		min-height: 0;
		position: relative;
		display: grid;
		place-items: center;
	}
	.pages {
		position: absolute;
		inset: 0;
		overflow: auto;
		overscroll-behavior: contain;
	}
	.pages :global(canvas) { display: block; max-width: none; }
</style>
