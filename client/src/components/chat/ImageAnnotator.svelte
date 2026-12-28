<script lang="ts">
	import { untrack } from "svelte";
	import { on } from "svelte/events";
	import { topLayer } from "../../lib/dialog";
	import { t } from "../../lib/i18n";
	import { shortcutTitle } from "../../lib/keys";
	import {
		encodeAnnotatedImage,
		hasInk,
		hitHandle,
		hitMark,
		imagePoint,
		markBounds,
		markHandles,
		moveMark,
		paintAnnotations,
		reshapeMark,
		textFont,
		type Annotation,
		type ImagePoint,
	} from "../../lib/image-annotations";
	import type { AnnotationDraft, ImageEncoding } from "../../lib/images";
	import { MEDIA_ZOOM_MAX, MEDIA_ZOOM_MIN, clampZoomPan, isTrackpadPan, panBy, pinchStep, wheelPixels, wheelZoomFactor, zoomAtPoint, type Point, type ZoomState } from "../../lib/media-zoom";
	import { released } from "../../lib/pointer";
	import type { IconName } from "../ui/Icon.svelte";
	import Icon from "../ui/Icon.svelte";
	import Button from "../ui/Button.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import Segmented from "../ui/Segmented.svelte";

	let { src, mimeType, annotation, oncancel, ondone }: {
		src: string;
		mimeType: string;
		annotation?: AnnotationDraft;
		oncancel: () => void;
		ondone: (image?: ImageEncoding, annotation?: AnnotationDraft) => void;
	} = $props();

	type Tool = Annotation["kind"] | "move";
	/** One-letter shortcuts, as in most editors (V select, R rectangle, A arrow, L line, P pen, T text). */
	const keys: Record<Tool, string> = { move: "V", box: "R", arrow: "A", line: "L", pen: "P", text: "T" };
	const icons: Record<Tool, IconName> = { move: "cursor", box: "square", arrow: "arrow-up-right", line: "line", pen: "pencil", text: "type" };
	const tools = $derived(([
		{ id: "move", label: t("선택") },
		{ id: "box", label: t("사각형") },
		{ id: "arrow", label: t("화살표") },
		{ id: "line", label: t("직선") },
		{ id: "pen", label: t("펜") },
		{ id: "text", label: t("텍스트") },
	] satisfies { id: Tool; label: string }[]).map((o) => ({ ...o, title: `${o.label} (${keys[o.id]})` })));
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

	const initial = untrack(() => annotation);
	let tool = $state<Tool>(initial ? "move" : "box");
	let color = $state("#eb263c");
	let weight = $state<keyof typeof widths>("medium");
	let canvas = $state<HTMLCanvasElement>();
	let stage = $state<HTMLElement>();
	let image = $state<HTMLImageElement>();
	let imageWidth = $state(0);
	let imageHeight = $state(0);
	let availableWidth = $state(0);
	let availableHeight = $state(0);
	let failed = $state(false);
	const fit = $derived(Math.min(availableWidth / imageWidth, availableHeight / imageHeight, 4));
	const strokeWidth = $derived(Math.max(1, Math.max(imageWidth, imageHeight) * widths[weight]));

	// Zoom and pan of the view (not of the picture): the canvas is scaled around the stage's centre, like the viewer.
	let view = $state.raw<ZoomState>({ scale: 1, x: 0, y: 0 });
	const ZOOM_STEP = 1.4;
	/** How many image px one CSS px is right now: outlines, handles and the finger's reach stay the same size on screen. */
	const pixel = $derived(1 / ((fit || 1) * view.scale));

	// Each step is a whole list of marks (moving or recolouring one is a step too); editing after undo drops the redo tail.
	let steps = $state.raw<Annotation[][]>([initial?.marks ?? []]);
	let cursor = $state(0);
	const marks = $derived(steps[cursor] ?? []);
	let active = $state.raw<Exclude<Annotation, { kind: "text" }>>();
	let anchor = $state<ImagePoint>();
	let text = $state("");
	let textField: HTMLInputElement | undefined = $state();
	let composing = $state(false);
	// The mark picked with the select tool (or just drawn): outlined, dragged, reshaped, recoloured or deleted.
	let selected = $state<number>();

	/**
	 * What the pointer(s) are doing: drawing a shape, moving or reshaping the selected mark, panning or pinching the view.
	 * `base` is the marks as they were when the press began, `moved` whether anything changed since.
	 */
	type Gesture =
		| { kind: "draw"; id: number }
		| { kind: "drag"; id: number; start: ImagePoint; base: Annotation[]; moved: boolean }
		| { kind: "handle"; id: number; handle: number; base: Annotation[]; moved: boolean }
		| { kind: "pan"; id: number; from: Point; view: ZoomState }
		| { kind: "pinch"; distance: number; mid: Point };
	let gesture = $state.raw<Gesture>();
	const pointers = new Map<number, Point>();
	let dragged = $state.raw<Annotation[]>();
	let spaceHeld = $state(false);
	let hover = $state<"handle" | "mark">();
	/** The last tap on empty space with the select tool, for double-tap zoom on a phone (no native dblclick under touch-action: none). */
	let lastTap: { at: number; x: number; y: number } | undefined;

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
	const selectedMark = $derived(selected === undefined ? undefined : marks[selected]);
	const textStyle = $derived(selectedMark ? selectedMark.kind === "text" : tool === "text");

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
		bitmap.src = initial ? `data:${initial.original.mimeType};base64,${initial.original.data}` : src;
		return () => { bitmap.onload = bitmap.onerror = null; };
	});

	$effect(() => {
		const ctx = canvas?.getContext("2d");
		const visible = dragged ?? marks;
		const preview = active ?? pendingText;
		const pick = selected === undefined ? undefined : visible[selected];
		const selection = pick && fit > 0 ? { rect: markBounds(pick, size, measure), scale: pixel, handles: markHandles(pick) } : undefined;
		if (ctx && image) paintAnnotations(ctx, image, visible, preview, selection);
		else if (canvas) failed = true;
	});

	// The stage was resized (rotation, window): keep the zoomed picture covering it.
	$effect(() => {
		void availableWidth;
		void availableHeight;
		void fit;
		untrack(() => {
			if (view.scale > 1) view = clampZoomPan(view, bounds());
		});
	});

	function bounds() {
		return { contentW: imageWidth * (fit || 1), contentH: imageHeight * (fit || 1), viewW: availableWidth, viewH: availableHeight };
	}

	/** A client point relative to the stage's centre, where the zoom is anchored. */
	function fromCentre(p: Point): Point {
		const r = stage?.getBoundingClientRect();
		return r ? { x: p.x - r.left - r.width / 2, y: p.y - r.top - r.height / 2 } : { x: 0, y: 0 };
	}

	function zoomTo(next: number, at: Point = { x: 0, y: 0 }) {
		view = zoomAtPoint(view, next, at.x, at.y, bounds());
	}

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
		// The text tool stays for the next label; the new text is picked, so it can be dragged into place (or recoloured, deleted) right away.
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
		const mark = selectedMark;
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
	const reach = () => 12 * pixel;

	function position(e: { clientX: number; clientY: number }) {
		return imagePoint({ x: e.clientX, y: e.clientY }, canvas!.getBoundingClientRect(), size);
	}

	function onCanvas(e: { clientX: number; clientY: number }) {
		const r = canvas?.getBoundingClientRect();
		return !!r && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
	}

	function capture(id: number) {
		try {
			stage?.setPointerCapture(id);
		} catch {
			/* the pointer is already gone */
		}
	}

	/** Drop the one-finger gesture without keeping what it did (a second finger turned it into a pinch, or it was cancelled). */
	function abandon() {
		gesture = undefined;
		active = undefined;
		dragged = undefined;
	}

	function startPan(e: PointerEvent) {
		capture(e.pointerId);
		gesture = { kind: "pan", id: e.pointerId, from: { x: e.clientX, y: e.clientY }, view: { ...view } };
	}

	function pinchState(): { distance: number; mid: Point } {
		const [a, b] = [...pointers.values()];
		return { distance: Math.hypot(a!.x - b!.x, a!.y - b!.y), mid: fromCentre({ x: (a!.x + b!.x) / 2, y: (a!.y + b!.y) / 2 }) };
	}

	function down(e: PointerEvent) {
		if (!canvas || failed || composing) return;
		const middle = e.pointerType === "mouse" && e.button === 1;
		if (e.button !== 0 && !middle) return;
		pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
		if (pointers.size === 2) {
			// A second finger: whatever the first one started becomes a pinch, and the half-drawn stroke is dropped.
			e.preventDefault();
			abandon();
			for (const id of pointers.keys()) capture(id);
			gesture = { kind: "pinch", ...pinchState() };
			return;
		}
		if (pointers.size > 2 || gesture) return;
		if (middle || spaceHeld) {
			e.preventDefault();
			startPan(e);
			return;
		}
		const point = position(e);
		const inside = onCanvas(e);
		if (tool === "move") {
			e.preventDefault();
			canvas.focus({ preventScroll: true });
			const handle = selectedMark && inside ? hitHandle(selectedMark, point, reach() * 1.5) : undefined;
			if (handle !== undefined) {
				capture(e.pointerId);
				gesture = { kind: "handle", id: e.pointerId, handle, base: marks, moved: false };
				return;
			}
			const index = inside ? hitMark(marks, point, reach(), size, measure) : undefined;
			if (index !== undefined) return startDrag(e, index, point);
			selected = undefined;
			if (e.pointerType !== "mouse" && doubleTap(e)) return;
			startPan(e);
			return;
		}
		if (!inside) {
			// Beside the picture (zoomed in or on a wide stage): move the view rather than draw on the edge.
			e.preventDefault();
			startPan(e);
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
			pointers.delete(e.pointerId);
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
		capture(e.pointerId);
		selected = undefined;
		gesture = { kind: "draw", id: e.pointerId };
		const ink = { color, width: strokeWidth };
		active = tool === "pen" ? { ...ink, kind: "pen", points: [point] } : { ...ink, kind: tool, from: point, to: point };
	}

	function startDrag(e: PointerEvent, index: number, point: ImagePoint) {
		canvas!.focus({ preventScroll: true });
		capture(e.pointerId);
		selected = index;
		gesture = { kind: "drag", id: e.pointerId, start: point, base: marks, moved: false };
	}

	/** Two taps close together on empty space: zoom in there, or back to fit when already zoomed. */
	function doubleTap(e: PointerEvent) {
		const now = performance.now();
		const near = lastTap && now - lastTap.at < 320 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 24;
		lastTap = near ? undefined : { at: now, x: e.clientX, y: e.clientY };
		if (!near) return false;
		toggleZoom(e);
		return true;
	}

	function toggleZoom(at: { clientX: number; clientY: number }) {
		if (view.scale > 1) view = { scale: 1, x: 0, y: 0 };
		else zoomTo(2.5, fromCentre({ x: at.clientX, y: at.clientY }));
	}

	function move(e: PointerEvent) {
		if (!gesture) return void updateHover(e);
		if (!pointers.has(e.pointerId)) return;
		if (released(e)) return up(e);
		follow(e);
	}

	function follow(e: PointerEvent) {
		if (!gesture) return;
		pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
		const g = gesture;
		if (g.kind === "pinch") {
			if (pointers.size < 2) return;
			const next = pinchState();
			view = pinchStep(view, g.mid, next.mid, g.distance, next.distance, bounds());
			gesture = { kind: "pinch", ...next };
			return;
		}
		if (e.pointerId !== g.id) return;
		if (g.kind === "pan") {
			view = clampZoomPan({ scale: view.scale, x: g.view.x + e.clientX - g.from.x, y: g.view.y + e.clientY - g.from.y }, bounds());
			return;
		}
		const point = position(e);
		if (g.kind === "drag" && selected !== undefined) {
			const moved = moveMark(g.base[selected]!, point.x - g.start.x, point.y - g.start.y, size, measure);
			g.moved = moved !== g.base[selected];
			dragged = g.base.map((m, i) => i === selected ? moved : m);
			return;
		}
		if (g.kind === "handle" && selected !== undefined) {
			const reshaped = reshapeMark(g.base[selected]!, g.handle, point);
			g.moved = true;
			dragged = g.base.map((m, i) => i === selected ? reshaped : m);
			return;
		}
		if (!active) return;
		if (active.kind === "pen") {
			const last = active.points[active.points.length - 1];
			if (last && last.x === point.x && last.y === point.y) return;
			active.points.push(point);
			active = { ...active };
		} else active = { ...active, to: e.shiftKey && active.kind !== "box" ? snapAngle(active.from, point) : point };
	}

	/** Shift held while drawing a line or an arrow: the far end snaps to the nearest 45°, kept on the picture. */
	function snapAngle(from: ImagePoint, to: ImagePoint): ImagePoint {
		const length = Math.hypot(to.x - from.x, to.y - from.y);
		const angle = Math.round(Math.atan2(to.y - from.y, to.x - from.x) / (Math.PI / 4)) * (Math.PI / 4);
		const dx = Math.cos(angle);
		const dy = Math.sin(angle);
		// shorten along the snapped direction until the end fits inside the image
		const room = (d: number, start: number, limit: number) => d > 1e-9 ? (limit - start) / d : d < -1e-9 ? -start / d : Infinity;
		const fit = Math.min(length, room(dx, from.x, imageWidth), room(dy, from.y, imageHeight));
		return { x: from.x + dx * fit, y: from.y + dy * fit };
	}

	function up(e: PointerEvent) {
		if (!pointers.has(e.pointerId)) return;
		const g = gesture;
		if (g && g.kind !== "pinch" && e.pointerId === g.id) {
			follow(e);
			if ((g.kind === "drag" || g.kind === "handle") && g.moved && dragged && selected !== undefined && hasInk(dragged[selected]!)) commit(dragged);
			else if (g.kind === "draw" && active && add(active) && active.kind !== "pen") {
				// A box, an arrow or a line is usually one per spot: hand back the select tool with it picked, ready to nudge or restyle.
				tool = "move";
				selected = marks.length - 1;
			}
		}
		pointers.delete(e.pointerId);
		if (!pointers.size || g?.kind !== "pinch") abandon();
		// One finger of a pinch is left: it does nothing until it lifts too (no surprise stroke).
	}

	function cancel(e: PointerEvent) {
		if (!pointers.delete(e.pointerId)) return;
		abandon();
	}

	/** The pointer over the picture with the select tool: show what a press would grab. */
	function updateHover(e: PointerEvent) {
		if (tool !== "move" || e.pointerType !== "mouse" || !canvas || !onCanvas(e)) return void (hover = undefined);
		const point = position(e);
		if (selectedMark && hitHandle(selectedMark, point, reach() * 1.5) !== undefined) hover = "handle";
		else hover = hitMark(marks, point, reach(), size, measure) !== undefined ? "mark" : undefined;
	}

	function wheel(e: WheelEvent) {
		if (failed || !image) return;
		e.preventDefault();
		const { dx, dy } = wheelPixels(e);
		const mod = e.ctrlKey || e.metaKey;
		if (!mod && view.scale > 1 && isTrackpadPan({ deltaX: dx, deltaY: dy, deltaMode: 0 })) {
			// two-finger trackpad scroll while zoomed in: pan
			view = panBy(view, -dx, -dy, bounds());
			return;
		}
		zoomTo(view.scale * wheelZoomFactor({ deltaY: dy, ctrlKey: e.ctrlKey, metaKey: e.metaKey }), fromCentre({ x: e.clientX, y: e.clientY }));
	}

	function history(delta: -1 | 1) {
		if (gesture) return;
		const next = Math.max(0, Math.min(cursor + delta, steps.length - 1));
		if (next !== cursor) selected = undefined;
		cursor = next;
	}

	function keyboard(node: HTMLElement) {
		function keydown(e: KeyboardEvent) {
			const typing = e.target === textField;
			if (typing && (composing || e.isComposing || e.keyCode === 229)) {
				// Leave the IME's confirm/cancel default alone; only stop a legacy key from dismissing the viewer.
				if (e.key === "Escape" && !e.isComposing) e.stopPropagation();
				return;
			}
			if (e.target instanceof HTMLInputElement && !typing) {
				if (e.key === "Enter" && !e.isComposing && !composing && e.keyCode !== 229) { e.preventDefault(); e.target.blur(); }
				if (e.key === "Escape" && (e.isComposing || composing)) e.stopPropagation();
				return;
			}
			if (typing) {
				if (e.key === "Enter") {
					e.preventDefault();
					commitText();
				}
				return;
			}
			const target = e.target as HTMLElement | null;
			const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
			if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.code === "KeyZ" || e.key.toLowerCase() === "z")) {
				e.preventDefault();
				history(e.shiftKey ? 1 : -1);
			} else if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.code === "KeyY" || e.key.toLowerCase() === "y")) {
				e.preventDefault();
				history(1);
			} else if ((e.key === "Delete" || e.key === "Backspace") && selected !== undefined && !gesture) {
				e.preventDefault();
				removeSelected();
			} else if (e.key === "Escape" && (selected !== undefined || gesture)) {
				// The first Esc lets go of the pick (or the stroke in progress); the next one leaves the editor.
				e.preventDefault();
				abandon();
				selected = undefined;
			} else if (plain && target === canvas && !gesture && marks.length && e.key === "Enter") {
				e.preventDefault();
				if (pendingText) { commitText(); return; }
				tool = "move";
				const step = e.shiftKey ? -1 : 1;
				selected = selected === undefined ? (e.shiftKey ? marks.length - 1 : 0) : (selected + step + marks.length) % marks.length;
			} else if (plain && target === canvas && !gesture && selectedMark && e.key.startsWith("Arrow")) {
				e.preventDefault();
				const step = e.shiftKey ? 10 : 1;
				const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
				const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
				const moved = moveMark(selectedMark, dx, dy, size, measure);
				if (moved !== selectedMark) commit(marks.map((m, i) => i === selected ? moved : m));
			} else if (plain && (e.key === "+" || e.key === "=")) {
				e.preventDefault();
				zoomTo(view.scale * ZOOM_STEP);
			} else if (plain && (e.key === "-" || e.key === "_")) {
				e.preventDefault();
				zoomTo(view.scale / ZOOM_STEP);
			} else if (plain && e.key === "0") {
				e.preventDefault();
				view = { scale: 1, x: 0, y: 0 };
			} else if (plain && e.key === " " && !(target instanceof HTMLButtonElement)) {
				e.preventDefault();
				spaceHeld = true;
			} else if (plain && !e.shiftKey && !e.repeat) {
				const next = (Object.keys(keys) as Tool[]).find((id) => e.code === `Key${keys[id]}`);
				if (next) {
					e.preventDefault();
					selectTool(next);
				}
			}
		}
		const offDown = on(node, "keydown", keydown);
		// WebKit can leave focus on the page or viewer after clicking a tool. Only reclaim unowned keys.
		const offFallback = on(window, "keydown", (e) => {
			const layer = topLayer();
			if (!layer?.contains(node) || (e.target !== document.body && e.target !== layer) || e.defaultPrevented) return;
			keydown(e);
		}, { capture: true });
		const offUp = on(window, "keyup", (e) => {
			if (e.key === " ") spaceHeld = false;
		});
		const offBlur = on(window, "blur", () => (spaceHeld = false));
		return { destroy: () => { offDown(); offFallback(); offUp(); offBlur(); } };
	}

	function done() {
		if (composing || active || gesture || failed) return;
		const visible = [...marks];
		if (pendingText) visible.push(pendingText);
		if (cursor === 0 && !pendingText) return ondone();
		const original = initial?.original ?? { data: src.slice(src.indexOf(",") + 1), mimeType };
		if (!visible.length) return initial ? ondone({ ...original, preview: `data:${original.mimeType};base64,${original.data}` }) : ondone();
		const ctx = canvas?.getContext("2d");
		if (!image || !canvas || !ctx) return;
		let result: ImageEncoding;
		try {
			paintAnnotations(ctx, image, visible);
			result = encodeAnnotatedImage(canvas, original.mimeType);
		} catch {
			failed = true;
			return;
		}
		ondone(result, { original, marks: visible });
	}

	const panning = $derived(gesture?.kind === "pan" || gesture?.kind === "pinch");
	const stageCursor = $derived(
		panning ? "grabbing"
			: spaceHeld ? "grab"
			: tool === "move" ? (hover === "handle" ? "nwse-resize" : hover === "mark" ? "move" : view.scale > 1 ? "grab" : "default")
			: undefined,
	);
</script>

<div class="editor" use:keyboard>
	<div class="heading">
		<h2>{t("이미지 편집")}</h2>
		<div class="actions history">
			<IconButton icon="trash" label={t("선택한 표시 삭제")} title={`${t("선택한 표시 삭제")} (Delete/Backspace)`} onclick={removeSelected} disabled={selected === undefined} />
			<IconButton icon="undo" label={t("실행 취소")} title={shortcutTitle(t("실행 취소"), "Mod+Z")} onclick={() => history(-1)} disabled={!cursor} />
			<IconButton icon="retry" label={t("다시 실행")} title={shortcutTitle(t("다시 실행"), "Mod+Shift+Z")} onclick={() => history(1)} disabled={cursor === steps.length - 1} />
		</div>
		<div class="actions">
			<Button variant="ghost" onclick={() => oncancel()} focus>{t("취소")}</Button>
			<Button variant="primary" onclick={done} disabled={!image || failed || !!active || composing}>{t("완료")}</Button>
		</div>
	</div>
	<div class="controls">
		<div class="tools">
			<Segmented options={tools} value={tool} onchange={selectTool} label={t("그리기 도구")} full={false}>
				{#snippet option(item)}
					<Icon name={icons[item.id]} /><span class="sr-only">{item.label}</span>
				{/snippet}
			</Segmented>
		</div>
		<div class="zoom" class:fit={view.scale <= MEDIA_ZOOM_MIN} role="group" aria-label={t("화면 배율")}>
			<IconButton icon="minus" class="zstep" label={t("축소")} title={`${t("축소")} (-)`} onclick={() => zoomTo(view.scale / ZOOM_STEP)} disabled={view.scale <= MEDIA_ZOOM_MIN} />
			<button type="button" class="pct mono" onclick={() => (view = { scale: 1, x: 0, y: 0 })} disabled={view.scale <= MEDIA_ZOOM_MIN} aria-label={t("맞춤")} data-tip={`${t("맞춤")} (0)`}>{Math.round(view.scale * 100)}%</button>
			<IconButton icon="plus" class="zstep" label={t("확대")} title={`${t("확대")} (+)`} onclick={() => zoomTo(view.scale * ZOOM_STEP)} disabled={view.scale >= MEDIA_ZOOM_MAX} />
		</div>
		<div class="ink">
			<Segmented options={colors} value={color} onchange={(next) => restyle({ color: next })} label={t("색상")} full={false}>
				{#snippet option(item)}
					<span class="swatch" style:--ink={item.id}><span class="sr-only">{item.label}</span></span>
				{/snippet}
			</Segmented>
			<span class="divider" aria-hidden="true"></span>
			<Segmented options={weights} value={weight} onchange={(next) => restyle({ weight: next })} label={textStyle ? t("글자 크기") : t("선 굵기")} full={false}>
				{#snippet option(item)}
					<span class="weight" class:medium={item.id === "medium"} class:thick={item.id === "thick"}><span class="sr-only">{item.label}</span></span>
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
	{#if tool === "move" && selectedMark?.kind === "text"}
		<div class="text-row">
			<input class="field" aria-label={t("선택한 텍스트 수정")} value={selectedMark.text}
				oncompositionstart={() => composing = true} oncompositionend={() => composing = false}
				onchange={(e) => {
					const value = e.currentTarget.value.trim();
					if (selectedMark?.kind !== "text") return;
					if (!value) { e.currentTarget.value = selectedMark.text; return; }
					if (value !== selectedMark.text) commit(marks.map((m, i) => i === selected && m.kind === "text" ? { ...m, text: value } : m));
				}} />
		</div>
	{/if}
	<!-- Pointer input lives on the stage so a pinch or a pan can start beside the picture too. -->
	<div class="surface"><div
		class="stage"
		bind:this={stage}
		bind:clientWidth={availableWidth}
		bind:clientHeight={availableHeight}
		style:cursor={stageCursor}
		class:text-tool={tool === "text" && !spaceHeld}
		role="presentation"
		onpointerdown={down}
		onpointermove={move}
		onpointerup={up}
		onpointercancel={cancel}
		onlostpointercapture={(e) => e.target === stage && cancel(e)}
		onpointerleave={() => (hover = undefined)}
		onwheel={wheel}
		onmousedown={(e) => e.button === 1 && e.preventDefault()}
		ondblclick={(e) => { if (tool === "move" && hover === undefined) toggleZoom(e); }}
		oncontextmenu={(e) => e.preventDefault()}
	>
		{#if failed}
			<p class="error" role="status">{t("이미지를 편집하지 못했습니다")}</p>
		{:else if image}
			<canvas
				bind:this={canvas}
				width={imageWidth}
				height={imageHeight}
				style:width={`${Math.max(1, imageWidth * fit)}px`}
				style:height={`${Math.max(1, imageHeight * fit)}px`}
				style:transform={view.scale > 1 ? `translate(${view.x}px, ${view.y}px) scale(${view.scale})` : undefined}
				class:snap={!gesture}
				tabindex={marks.length ? 0 : -1}
				aria-label={t("이미지에 그리기")}
				aria-describedby={marks.length ? "mark-keys" : undefined}
			></canvas>
			{#if marks.length}
				<span id="mark-keys" class="mark-keys">{t("Enter로 표시 선택 · 방향키로 이동")}</span>
			{/if}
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
		overflow: hidden;
	}
	.heading, .actions, .ink, .zoom, .text-row {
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
	/* desktop: one row, tools | colour+weight strip ... zoom; narrower: tools and zoom above, the strip below */
	.controls {
		grid-area: controls;
		display: grid;
		grid-template: "tools ink . zoom" auto / auto auto minmax(0, 1fr) auto;
		align-items: center;
		gap: 8px;
		padding-bottom: 8px;
	}
	.tools { grid-area: tools; display: flex; }
	.ink { grid-area: ink; }
	.zoom { grid-area: zoom; }
	.text-row {
		grid-area: text;
		padding-bottom: 8px;
	}
	h2 {
		margin: 0 auto 0 0;
		font-size: var(--fs-lg);
		line-height: 24px;
	}
	/* the editor's bars keep 40px cells (a drawing tool is a touch target first; the settings bars are 32px) */
	.editor :global(.seg > button) {
		height: 38px; /* a 40px bar less its 1px frame */
		width: 40px;
		padding: 0;
	}
	.controls :global(.seg > button .ic) {
		width: 18px;
		height: 18px;
	}
	/* Colour and weight are one bar: the two groups share the shared bar's quiet frame, a hairline between them like
	   between any two cells. */
	.ink {
		gap: 0;
		border: 1px solid var(--border);
		border-radius: var(--radius-control);
		overflow: hidden;
	}
	.ink :global(.seg) {
		border: 0;
		border-radius: 0;
		background: none;
	}
	.divider {
		flex: none;
		width: 1px;
		height: 16px; /* the short hairline between cells (app.css .seg) */
		background: var(--border);
	}
	.zoom {
		gap: 4px;
		justify-self: end;
		margin-right: -9.5px; /* end the plus glyph on the Done button's right edge */
	}
	.history :global(.iconbtn) {
		width: 40px;
		height: 40px;
	}
	.pct {
		min-width: 56px;
		height: 40px;
		border-radius: var(--radius-control);
		color: var(--text-dim);
		font-size: var(--fs-xs);
		line-height: 20px;
	}
	.pct:disabled {
		color: var(--text-dim);
	}
	@media (hover: hover) {
		.pct:hover:not(:disabled) {
			background: var(--bg-hover);
		}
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
	.text-row input {
		flex: 1;
		min-width: 0;
		font-size: 16px;
	}
	.surface {
		grid-area: surface;
		position: relative;
		border-top: 1px solid var(--border);
		padding: 16px calc(16px + var(--sar)) calc(16px + var(--sab)) calc(16px + var(--sal));
		min-height: 0;
		min-width: 0;
		display: grid;
		/* the zoomed picture may spill over the padding up to the edge, never over the tools */
		overflow: hidden;
	}
	/* Measured for the fit without the surface's padding. */
	.stage {
		min-height: 0;
		min-width: 0;
		display: grid;
		place-items: center;
		touch-action: none;
		cursor: crosshair;
		user-select: none;
		-webkit-user-select: none;
	}
	.stage.text-tool { cursor: text; }
	canvas {
		display: block;
		outline: 1px solid var(--border-strong);
		/* Checkerboard shows transparency without painting into the actual pixels. */
		background: repeating-conic-gradient(var(--bg) 0 25%, var(--bg-lift) 0 50%) 0 0 / 16px 16px;
		transform-origin: center;
		will-change: transform;
	}
	.mark-keys {
		position: absolute;
		bottom: 8px;
		inset-inline: 0;
		margin-inline: auto;
		width: fit-content;
		max-width: 100%;
		padding: 4px 8px;
		border-radius: var(--radius-sm);
		background: var(--lb-scrim);
		color: var(--lb-ink);
		pointer-events: none;
		font-size: var(--fs-xs);
		line-height: 16px;
	}
	canvas:not(:focus-visible) + .mark-keys { display: none; }
	.surface:has(canvas:focus-visible) {
		outline: 2px solid var(--accent);
		outline-offset: -2px; /* keep the ring visible while the image is zoomed */
	}
	canvas.snap {
		transition: transform var(--motion-fast) var(--ease-std);
	}
	/* The same single tool row fits a 720px window with 36px cells (14 × 36 + 5 frame pixels). */
	@media (min-width: 697px) and (max-width: 800px) {
		.editor :global(.seg > button) { width: 36px; }
	}
	@media (max-width: 696px) {
		/* two short rows instead of one that wraps unevenly */
		.controls {
			grid-template: "tools zoom" auto "ink ink" auto / minmax(0, 1fr) auto;
		}
		.ink {
			justify-self: start;
		}
	}
	@media (max-width: 640px) {
		.editor {
			grid-template: "head" auto "text" auto "surface" 1fr "controls" auto / minmax(0, 1fr);
		}
		/* The dialog is named "이미지 편집" already; the row needs the room for the edit actions. */
		h2 {
			position: absolute;
			clip-path: inset(50%);
		}
		.history { margin-right: auto; gap: 4px; }
		.history :global(.iconbtn:first-child) {
			margin-left: -10.5px; /* puts the 19px glyph (10.5px inside the 40px button) on the 16px gutter */
		}
		.controls {
			border-top: 1px solid var(--border);
			padding-top: 8px;
			padding-bottom: calc(8px + var(--sab));
		}
		/* Pinch (or double-tap) zooms on a phone: the steps give way to the level, shown only while zoomed, which also resets it. */
		.zoom :global(.zstep) { display: none; }
		.zoom.fit { display: none; }
		.controls {
			grid-template: "tools zoom" auto "ink ink" auto / minmax(0, 1fr) auto;
			column-gap: 0;
		}
		.zoom { margin: 0 0 0 8px; }
		/* Both rows run the dock's full width with equal cells, so every tool is a big, even target. */
		.tools :global(.seg) {
			flex: 1;
			display: grid;
			grid-auto-flow: column;
			grid-auto-columns: 1fr;
		}
		.editor :global(.seg > button) {
			width: auto;
		}
		.ink {
			justify-self: stretch;
		}
		.ink :global(.seg) {
			display: grid;
			grid-auto-flow: column;
			grid-auto-columns: 1fr;
		}
		.ink :global(.seg:first-child) { flex: 5; }
		.ink :global(.seg:last-child) { flex: 3; }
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
