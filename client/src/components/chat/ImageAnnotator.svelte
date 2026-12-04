<script lang="ts">
	import { on } from "svelte/events";
	import { t } from "../../lib/i18n";
	import { encodeAnnotatedImage, hasInk, hitMark, imagePoint, markBounds, moveMark, paintAnnotations, textFont, type Annotation, type ImagePoint } from "../../lib/image-annotations";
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

	type Tool = Annotation["kind"] | "move";
	const tools = $derived([
		{ id: "move", label: t("이동") },
		{ id: "box", label: t("사각형") },
		{ id: "arrow", label: t("화살표") },
		{ id: "pen", label: t("펜") },
		{ id: "text", label: t("텍스트") },
	] satisfies { id: Tool; label: string }[]);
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

	let tool = $state<Tool>("box");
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

	// Each step is a whole list of marks (moving or recolouring one is a step too); editing after undo drops the redo tail.
	let steps = $state.raw<Annotation[][]>([[]]);
	let cursor = $state(0);
	const marks = $derived(steps[cursor] ?? []);
	let active = $state.raw<Exclude<Annotation, { kind: "text" }>>();
	let pointerId: number | undefined;
	let anchor = $state<ImagePoint>();
	let text = $state("");
	let textField: HTMLInputElement | undefined = $state();
	let composing = $state(false);
	// The mark picked with the move tool (or just added as text): outlined, dragged, recoloured or deleted.
	let selected = $state<number>();
	// While dragging: where the finger went down, and the marks as they were then.
	let drag: { start: ImagePoint; base: Annotation[]; moved: boolean } | undefined;
	let dragged = $state.raw<Annotation[]>();
	const textSize = $derived(Math.max(2, strokeWidth * 5));
	const size = $derived({ width: imageWidth, height: imageHeight });
	const pendingText = $derived.by<Annotation | undefined>(() => {
		const value = text.trim();
		if (!value || tool !== "text") return undefined;
		// Without a tapped spot the text starts in the middle; it can be dragged anywhere once added.
		const width = Math.min(imageWidth, measure(value, Math.min(imageHeight, textSize)));
		const at = anchor ?? { x: (imageWidth - width) / 2, y: (imageHeight - Math.min(imageHeight, textSize)) / 2 };
		return { kind: "text", at, text: value, color, width: textSize };
	});

	let measurer: CanvasRenderingContext2D | null | undefined;
	function measure(value: string, px: number) {
		measurer ??= document.createElement("canvas").getContext("2d");
		if (!measurer) return 0;
		measurer.font = textFont(px);
		return measurer.measureText(value).width;
	}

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
		const visible = dragged ?? marks;
		const preview = active ?? pendingText;
		const pick = selected === undefined ? undefined : visible[selected];
		const selection = pick && fit > 0 ? { rect: markBounds(pick, size, measure), scale: 1 / fit } : undefined;
		if (ctx && image) paintAnnotations(ctx, image, visible, preview, selection);
		else if (canvas) failed = true;
	});

	function commit(next: Annotation[]) {
		steps = [...steps.slice(0, cursor + 1), next];
		cursor = steps.length - 1;
	}

	function add(mark: Annotation) {
		if (!hasInk(mark)) return false;
		commit([...marks, mark]);
		return true;
	}

	function commitText() {
		if (composing || !pendingText) return;
		if (!add(pendingText)) return;
		anchor = undefined;
		text = "";
		// Select the new text so it can be dragged into place (or recoloured, deleted) right away.
		selected = marks.length - 1;
		canvas?.focus({ preventScroll: true });
	}

	function selectTool(next: Tool) {
		commitText();
		anchor = undefined;
		if (next !== "move") selected = undefined;
		tool = next;
	}

	/** A colour or weight picked while a mark is selected restyles that mark (one undo step). */
	function restyle(next: { color?: string; weight?: keyof typeof widths }) {
		if (next.color) color = next.color;
		if (next.weight) weight = next.weight;
		const mark = selected === undefined ? undefined : marks[selected];
		if (!mark) return;
		const width = mark.kind === "text" ? textSize : strokeWidth;
		if (mark.color === color && mark.width === width) return;
		commit(marks.map((m, i) => i === selected ? { ...m, color, width } : m));
	}

	function removeSelected() {
		if (selected === undefined || !marks[selected]) return;
		commit(marks.filter((_, i) => i !== selected));
		selected = undefined;
	}

	/** About 12 CSS px around a line, in image px, so a finger can pick up a thin stroke. */
	const reach = () => 12 / (fit || 1);

	function position(e: PointerEvent) {
		return imagePoint({ x: e.clientX, y: e.clientY }, canvas!.getBoundingClientRect(), { width: imageWidth, height: imageHeight });
	}

	function startDrag(e: PointerEvent, index: number, point: ImagePoint) {
		canvas!.focus({ preventScroll: true });
		canvas!.setPointerCapture(e.pointerId);
		pointerId = e.pointerId;
		selected = index;
		drag = { start: point, base: marks, moved: false };
	}

	function down(e: PointerEvent) {
		if (e.button !== 0 || pointerId !== undefined || !canvas || failed) return;
		const point = position(e);
		if (tool === "move") {
			e.preventDefault();
			const index = hitMark(marks, point, reach(), size, measure);
			if (index === undefined) selected = undefined;
			else startDrag(e, index, point);
			return;
		}
		if (tool === "text") {
			// Pressing on text that is already there picks it up instead of placing new text.
			const index = text.trim() ? undefined : hitMark(marks, point, reach(), size, measure);
			if (index !== undefined && marks[index]?.kind === "text") {
				e.preventDefault();
				startDrag(e, index, point);
				return;
			}
			// Suppress the canvas's default focus so it doesn't steal focus back from the input.
			e.preventDefault();
			if (composing) return;
			// A tap places the text being typed (or the next one); it is added with Enter or the button.
			selected = undefined;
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
		if (e.pointerId !== pointerId) return;
		const point = position(e);
		if (drag && selected !== undefined) {
			const { start, base } = drag;
			const moved = moveMark(base[selected]!, point.x - start.x, point.y - start.y, size, measure);
			drag.moved = moved !== base[selected];
			dragged = base.map((m, i) => i === selected ? moved : m);
			return;
		}
		if (!active) return;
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
		if (drag?.moved && dragged) commit(dragged);
		else if (active) add(active);
		cancelStroke(e);
	}

	function cancelStroke(e: PointerEvent) {
		if (e.pointerId !== pointerId) return;
		pointerId = undefined;
		active = undefined;
		drag = undefined;
		dragged = undefined;
	}

	function history(delta: -1 | 1) {
		if (pointerId !== undefined) return;
		const next = Math.max(0, Math.min(cursor + delta, steps.length - 1));
		if (next !== cursor) selected = undefined;
		cursor = next;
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
			} else if (!typing && (e.key === "Delete" || e.key === "Backspace") && selected !== undefined && pointerId === undefined) {
				e.preventDefault();
				removeSelected();
			}
		});
		return { destroy };
	}

	function done() {
		if (composing || active || drag || failed) return;
		const visible = [...marks];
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
	<div class="heading">
		<h2>{t("이미지 편집")}</h2>
		<div class="actions history">
			<IconButton icon="trash" label={t("선택한 표시 삭제")} title={`${t("선택한 표시 삭제")} (Delete)`} onclick={removeSelected} disabled={selected === undefined} />
			<IconButton icon="undo" label={t("실행 취소")} title={`${t("실행 취소")} (Ctrl+Z)`} onclick={() => history(-1)} disabled={!cursor} />
			<IconButton icon="retry" label={t("다시 실행")} title={`${t("다시 실행")} (Ctrl+Shift+Z)`} onclick={() => history(1)} disabled={cursor === steps.length - 1} />
		</div>
		<div class="actions">
			<Button variant="ghost" onclick={() => oncancel()} focus>{t("취소")}</Button>
			<Button variant="primary" onclick={done} disabled={!image || failed || !!active || composing}>{t("완료")}</Button>
		</div>
	</div>
	<div class="controls">
		<Segmented options={tools} value={tool} onchange={selectTool} label={t("그리기 도구")} full={false} />
		<div class="ink">
			<Segmented options={colors} value={color} onchange={(next) => restyle({ color: next })} label={t("색상")} full={false}>
				{#snippet option(item)}
					<span class="swatch" style:--ink={item.id}><span class="visually-hidden">{item.label}</span></span>
				{/snippet}
			</Segmented>
			<Segmented options={weights} value={weight} onchange={(next) => restyle({ weight: next })} label={(selected === undefined ? tool === "text" : marks[selected]?.kind === "text") ? t("글자 크기") : t("선 굵기")} full={false}>
				{#snippet option(item)}
					<span class="weight" class:medium={item.id === "medium"} class:thick={item.id === "thick"}><span class="visually-hidden">{item.label}</span></span>
				{/snippet}
			</Segmented>
		</div>
	</div>
	{#if tool === "text"}
		<div class="text-row">
			<input class="field" aria-label={t("이미지에 넣을 텍스트")} placeholder={t("텍스트 입력, 추가한 뒤 끌어서 옮기기")} bind:value={text} bind:this={textField} oninput={() => selected = undefined} oncompositionstart={() => composing = true} oncompositionend={() => composing = false} />
			<Button onclick={commitText} disabled={!pendingText || composing}>{t("추가")}</Button>
		</div>
	{/if}
	<div class="surface"><div class="stage" bind:clientWidth={availableWidth} bind:clientHeight={availableHeight}>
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
				class:move-tool={tool === "move"}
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
	</div></div>
</div>

<style>
	.editor {
		display: grid;
		/* phone: the tools move to a dock at the bottom, in thumb reach (see the media query) */
		grid-template: "head" auto "controls" auto "text" auto "surface" 1fr / minmax(0, 1fr);
		height: 100%;
		background: var(--bg-side);
		color: var(--text);
		overflow: auto;
	}
	.heading, .controls, .actions, .ink, .text-row {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.heading, .controls, .text-row {
		padding-left: calc(16px + var(--sal));
		padding-right: calc(16px + var(--sar));
	}
	.heading {
		grid-area: head;
		padding-top: calc(8px + var(--sat));
		padding-bottom: 8px;
	}
	.controls {
		grid-area: controls;
		flex-wrap: wrap;
		padding-bottom: 8px;
	}
	.text-row {
		grid-area: text;
		padding-bottom: 8px;
	}
	h2 {
		margin: 0 auto 0 0;
		font-size: var(--fs-lg);
		line-height: 24px;
	}
	.ink {
		flex-wrap: wrap;
	}
	.editor :global(.seg) {
		display: grid;
		grid-auto-flow: column;
		grid-auto-columns: 1fr;
		max-width: 100%;
	}
	.editor :global(.seg > button) {
		height: 40px;
		padding: 0 8px;
	}
	.ink :global(.seg > button) {
		width: 40px;
		padding: 0;
	}
	.history :global(.iconbtn) {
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
		grid-area: surface;
		border-top: 1px solid var(--border);
		padding: 16px calc(16px + var(--sar)) calc(16px + var(--sab)) calc(16px + var(--sal));
		min-height: 0;
		min-width: 0;
		display: grid;
	}
	/* Measured for the fit without the surface's padding. */
	.stage {
		min-height: 0;
		min-width: 0;
		display: grid;
		place-items: center;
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
	canvas.move-tool { cursor: move; }
	@media (max-width: 640px) {
		.editor {
			grid-template: "head" auto "text" auto "surface" 1fr "controls" auto / minmax(0, 1fr);
		}
		/* The dialog is named "이미지 편집" already; the row needs the room for the edit actions. */
		h2 {
			position: absolute;
			clip-path: inset(50%);
		}
		.history { margin-right: auto; }
		.history :global(.iconbtn:first-child) {
			margin-left: -10.5px; /* puts the 19px glyph (10.5px inside the 40px button) on the 16px gutter */
		}
		.controls {
			border-top: 1px solid var(--border);
			padding-top: 8px;
			padding-bottom: calc(8px + var(--sab));
		}
		.controls > :global(.seg) { width: 100%; }
		.ink { flex-basis: 100%; justify-content: space-between; }
		.ink :global(.seg > button) {
			/* A 38px hit box keeps both ink groups on one row on a 390px phone. */
			width: 38px;
		}
		.surface {
			padding-bottom: 16px;
		}
	}
	.error {
		margin: 0;
		line-height: 20px;
		color: var(--danger);
	}
</style>
