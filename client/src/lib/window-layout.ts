import { visibleClock } from "./visible-clock";

type Bounds = { x: number; y: number; width: number; height: number };
const storageKey = (id: string) => `pipaya.window.bounds.${id}`;
export function bounds(id: string): Bounds | null {
	try {
		const box = JSON.parse(localStorage.getItem(storageKey(id)) ?? "null");
		if (box && [box.x, box.y, box.width, box.height].every(Number.isSafeInteger) && box.width >= 320 && box.height >= 240 && box.width < 20000 && box.height < 20000) return box;
	} catch { /* Storage may be unavailable. */ }
	return null;
}
export function features(id: string, width: number) {
	const b = bounds(id);
	return b ? `popup,left=${b.x},top=${b.y},width=${b.width},height=${b.height}` : `popup,width=${width},height=800`;
}
export function rememberBounds(id: string) {
	let previous = "";
	const save = () => {
		if (document.hidden || window.innerWidth < 320 || window.innerHeight < 240) return;
		const box = JSON.stringify({ x: window.screenX, y: window.screenY, width: window.innerWidth, height: window.innerHeight });
		if (box === previous) return;
		previous = box;
		try { localStorage.setItem(storageKey(id), box); } catch { /* Best effort. */ }
	};
	// There is no move event in browsers. Do not depend on pagehide on native teardown.
	const stop = visibleClock(1200)(save);
	window.addEventListener("pagehide", save);
	return () => { stop(); window.removeEventListener("pagehide", save); };
}
