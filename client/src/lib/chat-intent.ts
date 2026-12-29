/** Read ahead on a deliberate hover or press, never on a touch scroll or a nested control. */
export type ChatIntent = (phase: "read" | "prepare") => void;
export function chatIntent(node: HTMLElement, intent: ChatIntent | undefined) {
	let rest: ReturnType<typeof setTimeout> | undefined;
	const cancel = () => clearTimeout(rest);
	const control = (e: PointerEvent) => {
		const el = (e.target as Element).closest("button,input,[contenteditable=true]");
		return el && el !== node && node.contains(el);
	};
	const enter = (e: PointerEvent) => {
		cancel();
		if (!intent || !e.isPrimary || e.pointerType !== "mouse" || e.buttons || control(e)) return;
		rest = setTimeout(() => {
			if (!node.isConnected || !intent) return;
			rest = setTimeout(() => {
				if (node.isConnected && node.ownerDocument.visibilityState === "visible" && node.ownerDocument.hasFocus()) intent?.("prepare");
			}, 170);
			intent("read");
		}, 80);
	};
	const press = (e: PointerEvent) => {
		cancel();
		if (e.isPrimary && e.button === 0 && (e.pointerType === "mouse" || e.pointerType === "pen") && !control(e)) intent?.("read");
	};
	// pointerenter targets the tab even when the pointer landed directly on its close button.
	const over = (e: PointerEvent) => { if (control(e)) cancel(); };
	node.addEventListener("pointerenter", enter);
	node.addEventListener("pointerover", over);
	node.addEventListener("pointerdown", press);
	node.addEventListener("pointerleave", cancel);
	node.addEventListener("pointercancel", cancel);
	return {
		update(next: typeof intent) { cancel(); intent = next; },
		destroy() {
			cancel();
			node.removeEventListener("pointerenter", enter);
			node.removeEventListener("pointerover", over);
			node.removeEventListener("pointerdown", press);
			node.removeEventListener("pointerleave", cancel);
			node.removeEventListener("pointercancel", cancel);
		},
	};
}
