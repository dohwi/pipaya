import { isDesktopTauri } from "./tauri";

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
	const interval = setInterval(save, 1200);
	window.addEventListener("pagehide", save);
	return () => { clearInterval(interval); window.removeEventListener("pagehide", save); };
}

// Only native windows can be reopened without a fresh user gesture. The main window
// retains the last open set on quit; explicit child closes remove their entry.
const layoutKey = "pipaya.window.layout";
export function changeLayout(id: string, open: boolean) {
	if (!isDesktopTauri()) return;
	try {
		const current = new Set(previousLayout());
		if (open) current.add(id); else current.delete(id);
		localStorage.setItem(layoutKey, JSON.stringify([...current].slice(-16)));
	} catch { /* Best effort. */ }
}
export function previousLayout(): string[] {
	if (!isDesktopTauri()) return [];
	try {
		const value = JSON.parse(localStorage.getItem(layoutKey) ?? "[]");
		if (Array.isArray(value)) return value.filter(id => typeof id === "string").slice(-16);
	} catch { /* Ignore invalid settings. */ }
	return [];
}
