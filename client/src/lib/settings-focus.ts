/**
 * Opening the settings on one thing (the graph view's "설정 열기" on a provider, model or subagent card): which row of
 * which section to bring into view. `app.openSettings(tab, server, focus)` hands it over once; the settings window takes
 * it as it opens, waits for the row (its list loads after the window), scrolls it to the middle and outlines it for a
 * moment (`.flash` in app.css). The rows carry `data-provider`, `data-model`, `data-role` or `data-focus` for this.
 */
import { reduced } from "./motion";

export type SettingsFocus =
	/** A connection: a custom connection's card or a signed-in built-in provider's row. */
	| { kind: "provider"; provider: string }
	/** A model in its connection's model list (folded open), else its connection. */
	| { kind: "model"; provider: string; model: string }
	/** A global role file's row in the subagent list. */
	| { kind: "role"; name: string }
	/** The subagent role list itself (a project's role is not listed in the settings). */
	| { kind: "roles" }
	/** The "서브에이전트 위임" block (a role the agent made up has no row of its own). */
	| { kind: "delegate" }
	/** A tool switch or a tool id in the always-on summary, from settings search. */
	| { kind: "tool"; name: string }
	/** The connection list (a built-in provider signed in from the server's environment has no row of its own). */
	| { kind: "connections" }
	/** A loose setting from settings search: the row or section whose visible label reads `text` (already translated). */
	| { kind: "label"; text: string };

/** `[data-<name>="value"]`, with the value quoted for CSS (ids hold dots, slashes and colons). */
export const byData = (name: string, value: string) => `[data-${name}="${value.replace(/["\\]/g, "\\$&")}"]`;

/**
 * Where to land, best first: the first of `want` that shows up wins; when none does in time, `fallback` (the section that
 * would hold it, e.g. a built-in connection signed in from the environment has no row of its own).
 */
export function focusTargets(f: SettingsFocus): { want: string[]; fallback: string | null } {
	const connections = byData("focus", "connections");
	switch (f.kind) {
		case "provider":
			return { want: [byData("provider", f.provider)], fallback: connections };
		case "model":
			// a built-in provider's models are not listed in the settings: its row is the nearest place
			return { want: [byData("model", `${f.provider}/${f.model}`), byData("provider", f.provider)], fallback: connections };
		case "role":
			return { want: [byData("role", f.name)], fallback: byData("focus", "roles") };
		case "roles":
			return { want: [byData("focus", "roles")], fallback: null };
		case "delegate":
			return { want: [byData("focus", "delegate")], fallback: null };
		case "tool":
			return { want: [byData("tool", f.name)], fallback: byData("focus", "tools") };
		case "connections":
			return { want: [connections], fallback: null };
		case "label":
			return { want: [], fallback: null };
	}
}

/** Where a setting's label shows: a section heading, a SettingRow / FormField label, the zoom row, a card title. */
const LABELS = ".section-label, .row > .text > label, .row > .text > span, .ff > .lab, .ztext > span, .market-head > strong";
/** The block a label names: its row or field, or for a section heading its whole group. */
const BLOCK = ".row, .ff, .zoom, .market-btn";

/**
 * The block whose label reads `text`: an exact label first, else a section heading that contains it ("업데이트" →
 * "앱 업데이트"). A heading outlines its group (`section`, `.set-group`), any other label its row.
 */
export function findByLabel(root: Element, text: string): HTMLElement | null {
	const want = text.trim();
	if (!want) return null;
	// the open section only: the nav and a search list hold the same words
	const scope = root.querySelector('[role="tabpanel"]') ?? root;
	const labels = [...scope.querySelectorAll<HTMLElement>(LABELS)];
	const read = (el: HTMLElement) => (el.textContent ?? "").trim();
	const hit = labels.find((el) => read(el) === want) ?? labels.find((el) => el.classList.contains("section-label") && read(el).toLowerCase().includes(want.toLowerCase()));
	if (!hit) return null;
	if (hit.classList.contains("section-label")) return hit.closest<HTMLElement>("section, .set-group") ?? hit;
	return hit.closest<HTMLElement>(BLOCK) ?? hit;
}

/** The first of `selectors` under `root`, in that order of preference. */
const firstOf = (root: Element, selectors: string[]) => {
	for (const s of selectors) {
		const el = root.querySelector<HTMLElement>(s);
		if (el) return el;
	}
	return null;
};

/**
 * Calls `found` with the element `f` points at under `root` as soon as it is there (lists load after the window opens),
 * else with its fallback (or null) after `timeoutMs`. Returns a cancel.
 */
export function watchTarget(root: Element, f: SettingsFocus, found: (el: HTMLElement | null) => void, timeoutMs = 3000): () => void {
	const { want, fallback } = focusTargets(f);
	const first = f.kind === "label" ? (r: Element) => findByLabel(r, f.text) : (r: Element) => firstOf(r, want);
	let observer: MutationObserver | null = null;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const stop = () => {
		observer?.disconnect();
		clearTimeout(timer);
	};
	const now = first(root);
	if (now) {
		found(now);
		return stop;
	}
	observer = new MutationObserver(() => {
		const el = first(root);
		if (el) {
			stop();
			found(el);
		}
	});
	observer.observe(root, { childList: true, subtree: true });
	timer = setTimeout(() => {
		stop();
		found(fallback ? root.querySelector<HTMLElement>(fallback) : null);
	}, timeoutMs);
	return stop;
}

/**
 * After what is moving under `root` settles (a list sliding in, a fold opening): a row measured mid-slide would scroll
 * to where it was, not to where it ends up. Endless animations (a spinner) are not waited for.
 */
export function afterMotion(root: Element): Promise<void> {
	const moving = root.getAnimations({ subtree: true }).filter((a) => a.effect?.getComputedTiming().endTime !== Infinity);
	return Promise.all(moving.map((a) => a.finished.catch(() => undefined))).then(() => undefined);
}

const TAKES_OVER = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
/**
 * Blocks above `el` that load late push it away and make the browser drop a smooth scroll halfway. Whenever `el` has come
 * to rest, put it where it belongs (nothing moves when it is there already), until the outline fades or the user acts.
 */
function keepInView(el: HTMLElement, block: ScrollLogicalPosition) {
	let last = Number.NaN;
	const timer = setInterval(() => {
		const { top } = el.getBoundingClientRect();
		if (top === last) el.scrollIntoView({ block, behavior: "auto" });
		last = top;
	}, 100);
	const stop = () => {
		clearInterval(timer);
		clearTimeout(end);
		for (const type of TAKES_OVER) window.removeEventListener(type, stop, true);
	};
	const end = setTimeout(stop, 1600);
	for (const type of TAKES_OVER) window.addEventListener(type, stop, { capture: true, passive: true });
}

/** Bring `el` to the middle of its scroller and outline it for a moment so the eye lands on it after the jump. */
export function flash(el: HTMLElement) {
	// Reveal only the enclosing settings groups before measuring. Keep unrelated folds and drafts intact.
	for (let group = el.closest<HTMLDetailsElement>("details.set-group"); group; group = group.parentElement?.closest<HTMLDetailsElement>("details.set-group") ?? null) {
		group.open = true;
	}
	// a whole section taller than half the screen is brought in by its top, or centring it would hide its heading
	const tall = el.getBoundingClientRect().height > window.innerHeight / 2;
	const block = tall ? "start" : "center";
	el.scrollIntoView({ block, behavior: reduced() ? "auto" : "smooth" });
	keepInView(el, block);
	el.classList.remove("flash");
	void el.offsetWidth; // restart the animation when the same row is picked twice
	el.classList.add("flash");
	setTimeout(() => el.classList.remove("flash"), 1600);
}
