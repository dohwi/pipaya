/** Same breakpoint as the stylesheet: below it the sidebar is a drawer and a group shows one session at a time. */
const QUERY = "(max-width: 860px)";
/** A phone: the settings window is a list, then one section (see settings-phone.ts). */
const PHONE = "(max-width: 600px)";
/** How much shorter than its tallest the window must get, while text is being edited, to count as an open keyboard. */
const KEYBOARD_MIN = 150;

function editing(el: Element | null): boolean {
	return !!el && ((el as HTMLElement).isContentEditable || el.tagName === "TEXTAREA" || el.tagName === "INPUT");
}

class Viewport {
	narrow = $state(typeof matchMedia === "function" && matchMedia(QUERY).matches);
	phone = $state(typeof matchMedia === "function" && matchMedia(PHONE).matches);
	/**
	 * A touch keyboard is up and shrinks the layout (Android, `interactive-widget=resizes-content`): the window got much
	 * shorter at the same width while text is edited. iOS overlays the keyboard without resizing, so it stays false there.
	 */
	keyboard = $state(false);
	constructor() {
		if (typeof matchMedia === "function") {
			matchMedia(QUERY).addEventListener("change", (e) => (this.narrow = e.matches));
			matchMedia(PHONE).addEventListener("change", (e) => (this.phone = e.matches));
		}
		if (typeof window === "undefined" || typeof document === "undefined" || typeof matchMedia !== "function") return;
		const coarse = matchMedia("(pointer: coarse)");
		let width = 0;
		let tallest = 0;
		const check = () => {
			// a new width (rotation, split screen) starts a new baseline
			if (window.innerWidth !== width) {
				width = window.innerWidth;
				tallest = 0;
			}
			tallest = Math.max(tallest, window.innerHeight);
			this.keyboard = coarse.matches && editing(document.activeElement) && window.innerHeight < tallest - KEYBOARD_MIN;
		};
		check();
		window.addEventListener("resize", check);
		document.addEventListener("focusin", check);
		// focus moves through <body> between two fields: look once it has landed
		document.addEventListener("focusout", () => requestAnimationFrame(check));
	}
}

export const viewport = new Viewport();
