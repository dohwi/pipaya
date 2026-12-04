<script lang="ts">
	import { on } from "svelte/events";
	import { t } from "../../lib/i18n";
	import { encodeAnnotatedImage, hasInk, imagePoint, paintAnnotations, type Annotation, type ImagePoint } from "../../lib/image-annotations";
	import type { ImageEncoding } from "../../lib/images";
	import Button from "../ui/Button.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import Segmented from "../ui/Segmented.svelte";

	let { src, mimeType, oncancel, ondone }: {
		src: string;
		mimeType: string;
		oncancel: () => void;
		ondone: (image?: ImageEncoding) => void;
	} = $props();

	const tools = $derived([
		{ id: "box", label: t("사각형") },
		{ id: "arrow", label: t("화살표") },
		{ id: "pen", label: t("펜") },
		{ id: "text", label: t("텍스트") },
	] satisfies { id: Annotation["kind"]; label: string }[]);
	const colors = $derived([
		{ id: "#eb263c", label: t("빨강") },
		{ id: "#2468f2", label: t("파랑") },
		{ id: "#ffd43b", label: t("노랑") },
		{ id: "#ffffff", label: t("흰색") },
		{ id: "#17171b", label: t("검정") },
	].map((color) => ({ ...color, title: color.label })));
	const widths = { thin: 0.0025, medium: 0.005, thick: 0.009 } as const;
	const weights = $derived([
		{ id: "thin", label: t("가늘게"), title: t("가늘게") },
		{ id: "medium", label: t("보통"), title: t("보통") },
		{ id: "thick", label: t("굵게"), title: t("굵게") },
	] satisfies { id: keyof typeof widths; label: string; title: string }[]);

	let tool = $state<Annotation["kind"]>("box");
	let color = $state("#eb263c");
	let weight = $state<keyof typeof widths>("medium");
	let canvas = $state<HTMLCanvasElement>();
	let image = $state<HTMLImageElement>();
	let imageWidth = $state(0);
	let imageHeight = $state(0);
	let availableWidth = $state(0);
	let availableHeight = $state(0);
	let failed = $state(false);
	const fit = $derived(Math.min(availableWidth / imageWidth, availableHeight / imageHeight, 4));
	const strokeWidth = $derived(Math.max(1, Math.max(imageWidth, imageHeight) * widths[weight]));

	// The cursor points just past the last visible mark; drawing after undo discards the redo tail.
	let marks = $state.raw<Annotation[]>([]);
	let cursor = $state(0);
	let active = $state.raw<Exclude<Annotation, { kind: "text" }>>();
	let pointerId: number | undefined;
	let anchor = $state<ImagePoint>();
	let text = $state("");
	let textField: HTMLInputElement | undefined = $state();
	let composing = $state(false);
	const pendingText = $derived<Annotation | undefined>(anchor && text.trim()
		? { kind: "text", at: anchor, text: text.trim(), color, width: Math.max(2, strokeWidth * 5) }
		: undefined);

	$effect(() => {
		const bitmap = new Image();
		bitmap.onload = () => {
			image = bitmap;
			imageWidth = bitmap.naturalWidth;
			imageHeight = bitmap.naturalHeight;
		};
		bitmap.onerror = () => { failed = true; };
		bitmap.src = src;
		return () => { bitmap.onload = bitmap.onerror = null; };
	});

	$effect(() => {
		const ctx = canvas?.getContext("2d");
		const visible = marks.slice(0, cursor);
		const preview = active ?? pendingText;
		if (ctx && image) paintAnnotations(ctx, image, visible, preview);
		else if (canvas) failed = true;
	});

	function add(mark: Annotation) {
		if (!hasInk(mark)) return;
		marks = [...marks.slice(0, cursor), mark];
		cursor = marks.length;
	}

	function commitText() {
		if (composing || !pendingText) return;
		add(pendingText);
		anchor = undefined;
		text = "";
		canvas?.focus();
	}

	function selectTool(next: Annotation["kind"]) {
		commitText();
		anchor = undefined;
		tool = next;
	}

	function position(e: PointerEvent) {
		return imagePoint({ x: e.clientX, y: e.clientY }, canvas!.getBoundingClientRect(), { width: imageWidth, height: imageHeight });
	}

	function down(e: PointerEvent) {
		if (e.button !== 0 || pointerId !== undefined || !canvas || failed) return;
		const point = position(e);
		if (tool === "text") {
			// Suppress the canvas's default focus so it doesn't steal focus back from the input.
			e.preventDefault();
			if (composing) return;
			commitText();
			anchor = point;
			if (textField) {
				// Open the soft keyboard within the tap on WebKit, not on a later update.
				textField.disabled = false;
				textField.focus({ preventScroll: true });
			}
			return;
		}
		canvas.focus({ preventScroll: true });
		canvas.setPointerCapture(e.pointerId);
		pointerId = e.pointerId;
		const ink = { color, width: strokeWidth };
		active = tool === "pen" ? { ...ink, kind: "pen", points: [point] } : { ...ink, kind: tool, from: point, to: point };
	}

	function move(e: PointerEvent) {
		if (e.pointerId !== pointerId || !active) return;
		const point = position(e);
		if (active.kind === "pen") {
			const last = active.points[active.points.length - 1];
			if (last && last.x === point.x && last.y === point.y) return;
			active.points.push(point);
			active = { ...active };
		} else active = { ...active, to: point };
	}

	function up(e: PointerEvent) {
		if (e.pointerId !== pointerId) return;
		move(e);
		if (active) add(active);
		cancelStroke(e);
	}

	function cancelStroke(e: PointerEvent) {
		if (e.pointerId !== pointerId) return;
		pointerId = undefined;
		active = undefined;
	}

	function history(delta: -1 | 1) {
		cursor = Math.max(0, Math.min(cursor + delta, marks.length));
	}

	function keyboard(node: HTMLElement) {
		const destroy = on(node, "keydown", (e) => {
			const typing = e.target === textField;
			if (typing && (composing || e.isComposing || e.keyCode === 229)) {
				// Leave the IME's confirm/cancel default alone; only stop a legacy key from dismissing the viewer.
				if (e.key === "Escape" && !e.isComposing) e.stopPropagation();
				return;
			}
			if (typing && e.key === "Enter") {
				e.preventDefault();
				commitText();
			} else if (!typing && (e.ctrlKey || e.metaKey) && !e.altKey && (e.code === "KeyZ" || e.key.toLowerCase() === "z")) {
				e.preventDefault();
				history(e.shiftKey ? 1 : -1);
			}
		});
		return { destroy };
	}

	function done() {
		if (composing || active || failed) return;
		const visible = marks.slice(0, cursor);
		if (pendingText) visible.push(pendingText);
		if (!visible.length) return ondone();
		const ctx = canvas?.getContext("2d");
		if (!image || !canvas || !ctx) return;
		let result: ImageEncoding;
		try {
			paintAnnotations(ctx, image, visible);
			result = encodeAnnotatedImage(canvas, mimeType);
		} catch {
			failed = true;
			return;
		}
		ondone(result);
	}
</script>

<div class="editor" use:keyboard>
	<div class="toolbar">
		<div class="heading">
			<h2>{t("이미지 편집")}</h2>
			<div class="actions">
				<Button variant="ghost" onclick={() => oncancel()} focus>{t("취소")}</Button>
				<Button variant="primary" onclick={done} disabled={!image || failed || !!active || composing}>{t("완료")}</Button>
			</div>
		</div>
		<div class="controls">
			<Segmented options={tools} value={tool} onchange={selectTool} label={t("그리기 도구")} full={false} />
			<div class="actions history">
				<IconButton icon="undo" label={t("실행 취소")} title={`${t("실행 취소")} (Ctrl+Z)`} onclick={() => history(-1)} disabled={!cursor} />
				<IconButton icon="retry" label={t("다시 실행")} title={`${t("다시 실행")} (Ctrl+Shift+Z)`} onclick={() => history(1)} disabled={cursor === marks.length} />
			</div>
			<div class="ink">
				<Segmented options={colors} value={color} onchange={(next) => color = next} label={t("색상")} full={false}>
					{#snippet option(item)}
						<span class="swatch" style:--ink={item.id}><span class="visually-hidden">{item.label}</span></span>
					{/snippet}
				</Segmented>
				<Segmented options={weights} value={weight} onchange={(next) => weight = next} label={tool === "text" ? t("글자 크기") : t("선 굵기")} full={false}>
					{#snippet option(item)}
						<span class="weight" class:medium={item.id === "medium"} class:thick={item.id === "thick"}><span class="visually-hidden">{item.label}</span></span>
					{/snippet}
				</Segmented>
			</div>
		</div>
		{#if tool === "text"}
			<div class="text-row">
				<input class="field" aria-label={t("이미지에 넣을 텍스트")} placeholder={anchor ? t("텍스트 입력") : t("이미지를 눌러 텍스트 위치를 정하세요")} disabled={!anchor} bind:value={text} bind:this={textField} oncompositionstart={() => composing = true} oncompositionend={() => composing = false} />
				<Button onclick={commitText} disabled={!pendingText || composing}>{t("추가")}</Button>
			</div>
		{/if}
	</div>
	<div class="surface" bind:clientWidth={availableWidth} bind:clientHeight={availableHeight}>
		{#if failed}
			<p class="error" role="status">{t("이미지를 편집하지 못했습니다")}</p>
		{:else if image}
			<canvas
				bind:this={canvas}
				width={imageWidth}
				height={imageHeight}
				style:width={`${Math.max(1, imageWidth * fit)}px`}
				style:height={`${Math.max(1, imageHeight * fit)}px`}
				class:text-tool={tool === "text"}
				tabindex="-1"
				aria-label={t("이미지에 그리기")}
				onpointerdown={down}
				onpointermove={move}
				onpointerup={up}
				onpointercancel={cancelStroke}
				onlostpointercapture={cancelStroke}
				oncontextmenu={(e) => e.preventDefault()}
			></canvas>
		{/if}
	</div>
</div>

<style>
	.editor {
		display: flex;
		flex-direction: column;
		height: 100%;
		background: var(--bg-side);
		color: var(--text);
		overflow: auto;
	}
	.toolbar {
		flex: none;
		display: grid;
		gap: 8px;
		padding: calc(8px + var(--sat)) calc(16px + var(--sar)) 8px calc(16px + var(--sal));
		border-bottom: 1px solid var(--border);
	}
	.heading, .controls, .actions, .ink, .text-row {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.heading {
		justify-content: space-between;
	}
	h2 {
		margin: 0;
		font-size: var(--fs-lg);
		line-height: 24px;
	}
	.controls, .ink {
		flex-wrap: wrap;
	}
	.controls :global(.seg) {
		display: grid;
		grid-auto-flow: column;
		grid-auto-columns: 1fr;
		max-width: 100%;
	}
	.controls :global(.seg > button) {
		height: 40px;
		padding: 0 8px;
	}
	.ink :global(.seg > button) {
		width: 40px;
		padding: 0;
	}
	.controls :global(.iconbtn) {
		width: 40px;
		height: 40px;
	}
	.swatch {
		width: 16px;
		height: 16px;
		border: 1px solid var(--border-strong);
		border-radius: 50%;
		background: var(--ink);
	}
	.weight {
		width: 16px;
		height: 2px; /* illustrate three stroke widths */
		border-radius: 4px;
		background: currentColor;
	}
	.weight.medium { height: 4px; }
	.weight.thick { height: 8px; }
	.visually-hidden {
		position: absolute;
		clip-path: inset(50%);
	}
	.text-row input {
		flex: 1;
		min-width: 0;
		font-size: 16px;
	}
	.surface {
		flex: 1;
		min-height: 0;
		min-width: 0;
		display: grid;
		place-items: center;
		margin: 16px calc(16px + var(--sar)) calc(16px + var(--sab)) calc(16px + var(--sal));
	}
	canvas {
		display: block;
		touch-action: none;
		cursor: crosshair;
		outline: 1px solid var(--border-strong);
		/* Checkerboard shows transparency without painting into the actual pixels. */
		background: repeating-conic-gradient(var(--bg) 0 25%, var(--bg-lift) 0 50%) 0 0 / 16px 16px;
	}
	canvas.text-tool { cursor: text; }
	@media (max-width: 640px) {
		.ink { flex-basis: 100%; }
		.history { margin-left: auto; }
		.ink :global(.seg > button) {
			/* A 38px hit box keeps both ink groups on one row on a 390px phone. */
			width: 38px;
		}
	}
	.error {
		margin: 0;
		line-height: 20px;
		color: var(--danger);
	}
</style>
