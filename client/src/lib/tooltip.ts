/** A single, text-only tooltip for the window. Opt in explicitly: native titles in documents,
 * previews and rich hover cards are not ours to rewrite. */
const DWELL = 420;
const QUICK = 90;
const WARM = 400;
const TIP_ID = "pipaya-tooltip";

/** shortcutTitle() and menu labels already carry the platform's formatted binding. Don't turn
 * arbitrary parenthesised details (a model, account, price, etc.) into key caps. */
export function tipParts(text: string) {
	const match = /(?: \(([^()\n]+)\)| · ([^·\n]+))$/.exec(text);
	const key = match?.[1] ?? match?.[2];
	if (match && key && /^(?:(?:Ctrl\+|Alt\+|Shift\+|[⌘⌥⇧])[^\s()]+|Enter|Esc|Space|Tab|F\d{1,2}|[A-Z↑↓←→])$/.test(key)) {
		return { label: text.slice(0, match.index), key };
	}
	return { label: text };
}

/** Work in client pixels, including CSS zoom, until assigning the fixed offsets. */
export function tipPosition(anchor: Pick<DOMRect, "left" | "right" | "top" | "bottom">, box: Pick<DOMRect, "width" | "height">, width: number, height: number, zoom: number, pointer?: { x: number; y: number }) {
	if (pointer) anchor = { left: pointer.x, right: pointer.x, top: pointer.y - 6 * zoom, bottom: pointer.y + 18 * zoom };
	const gap = 6 * zoom;
	const edge = 8 * zoom;
	const above = anchor.top - gap - box.height;
	const below = anchor.bottom + gap;
	const up = above >= edge || (below + box.height > height - edge && anchor.top > height - anchor.bottom);
	const x = Math.max(edge, Math.min((anchor.left + anchor.right - box.width) / 2, width - edge - box.width));
	const y = Math.max(edge, Math.min(up ? above : below, height - edge - box.height));
	return { left: Math.round(x / zoom), top: Math.round(y / zoom), up };
}

function trigger(target: EventTarget | null) {
	if (!(target instanceof Element)) return null;
	const node = target.closest<HTMLElement>("[data-tip], [title]");
	if (!node?.dataset.tip?.trim() || node.closest('[inert], [aria-haspopup][aria-expanded="true"]')) return null;
	return node;
}

export function installTooltips() {
	const controller = new AbortController();
	const capture = { capture: true, signal: controller.signal };
	let anchor: HTMLElement | null = null;
	let tip: HTMLDivElement | null = null;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let warmUntil = 0;
	let keyboard = false;
	let focusTip = false;
	let pointer: { x: number; y: number } | undefined;

	// Only observe the visible trigger, never the entire streaming conversation.
	const size = new ResizeObserver(() => {
		if (anchor && (!anchor.isConnected || !anchor.getClientRects().length)) dismiss();
		else if (anchor && tip) position(anchor, tip);
	});
	const change = new MutationObserver(() => {
		if (!anchor || trigger(anchor) !== anchor) dismiss();
		else render(anchor);
	});

	function dismiss() {
		clearTimeout(timer);
		if (tip) {
			size.disconnect();
			change.disconnect();
			if (anchor?.getAttribute("aria-describedby") === TIP_ID) anchor.removeAttribute("aria-describedby");
			tip.remove();
			tip = null;
		}
		anchor = null;
		pointer = undefined;
	}

	function render(node: HTMLElement) {
		const text = node.dataset.tip!.trim();
		const { label, key } = tipParts(text);
		const bubble = tip ?? document.createElement("div");
		bubble.id = TIP_ID;
		bubble.className = "app-tooltip";
		bubble.setAttribute("role", "tooltip");
		const body = document.createElement("span");
		body.textContent = label;
		bubble.replaceChildren(body);
		if (key) {
			const kbd = document.createElement("kbd");
			kbd.textContent = key;
			bubble.append(kbd);
		}
		if (!tip) {
			tip = bubble;
			document.body.append(tip);
			// Keep accessible names independent; do not announce the same name twice.
			if (!node.hasAttribute("aria-describedby") && (node.getAttribute("aria-label") ?? node.textContent?.trim()) !== text) {
				node.setAttribute("aria-describedby", TIP_ID);
			}
			size.observe(node);
			size.observe(bubble);
			change.observe(node, { attributes: true, attributeFilter: ["data-tip", "aria-expanded", "inert"] });
		}
		position(node, bubble);
	}

	function position(node: HTMLElement, bubble: HTMLDivElement) {
		const zoom = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-zoom")) || 1;
		const pos = tipPosition(node.getBoundingClientRect(), bubble.getBoundingClientRect(), window.innerWidth, window.innerHeight, zoom, pointer);
		bubble.style.left = `${pos.left}px`;
		bubble.style.top = `${pos.top}px`;
		bubble.classList.toggle("above", pos.up);
	}

	function schedule(node: HTMLElement | null, focus: boolean) {
		if (node === anchor) return;
		dismiss();
		if (!node) return;
		anchor = node;
		focusTip = focus;
		timer = setTimeout(() => {
			if (!node.isConnected || !node.getClientRects().length || trigger(node) !== node || document.hidden) return dismiss();
			render(node);
		}, focus || performance.now() < warmUntil ? QUICK : DWELL);
	}

	window.addEventListener("pointerover", e => {
		if (e.pointerType !== "mouse" || e.buttons) return;
		schedule(trigger(e.target), false);
		if (anchor && !focusTip && !tip) pointer = { x: e.clientX, y: e.clientY };
	}, capture);
	// Sample during dwell, then keep the hint still while the user reads it.
	window.addEventListener("pointermove", e => {
		if (pointer && !tip && e.pointerType === "mouse" && !e.buttons) {
			pointer.x = e.clientX;
			pointer.y = e.clientY;
		}
	}, capture);
	window.addEventListener("pointerout", e => {
		if (!anchor || focusTip || e.pointerType !== "mouse" || trigger(e.relatedTarget) === anchor) return;
		if (tip) warmUntil = performance.now() + WARM;
		dismiss();
	}, capture);
	window.addEventListener("keydown", e => {
		keyboard = e.key === "Tab" || e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End";
		if (!anchor) return;
		if (tip && e.key === "Escape" && !e.isComposing && e.keyCode !== 229) {
			e.preventDefault();
			e.stopPropagation(); // dismiss only the tooltip, not the dialog beneath it
		}
		dismiss();
	}, capture);
	window.addEventListener("focusin", e => {
		if (keyboard && e.target instanceof Element && e.target.matches(":focus-visible")) schedule(trigger(e.target), true);
	}, capture);
	window.addEventListener("focusout", () => { if (focusTip) dismiss(); }, capture);
	window.addEventListener("pointerdown", () => { keyboard = false; dismiss(); }, capture);
	// A streaming transcript can scroll every frame without moving the toolbar under the mouse.
	window.addEventListener("scroll", e => {
		if (anchor && (e.target === window || (e.target instanceof Node && e.target.contains(anchor)))) dismiss();
	}, capture);
	for (const event of ["resize", "dragstart", "pointercancel", "contextmenu"]) window.addEventListener(event, dismiss, capture);
	window.addEventListener("blur", dismiss, { signal: controller.signal });
	document.addEventListener("visibilitychange", dismiss, capture);
	return () => { controller.abort(); dismiss(); };
}
