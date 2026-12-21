import { bounds, features, previousLayout } from "./window-layout";
import { routeWindow, graphFragment, watchWindows, type MainAction } from "./session-windows.svelte";
import { isDesktopTauri, isTauri } from "./tauri";

// Browser popups belong to one tab. Desktop has a single main webview and one graph webview.
const desktop = isDesktopTauri();
export const detached = typeof window !== "undefined" && (desktop
	? "__PIPAYA_GRAPH__" in window
	: !isTauri() && location.hash.startsWith("#graph-window?") && !!window.opener && document.referrer.startsWith(`${location.origin}/`));
const channel = desktop ? new BroadcastChannel("pipaya.graph-window") : null;
let popup: Window | null = null;

async function native(action: "open" | "focus" | "close") {
	const { invoke } = await import("@tauri-apps/api/core");
	await invoke("graph_window", { action, bounds: bounds("graph") });
}

export async function detachGraph() {
	if (desktop) return native("open");
	if (!popup || popup.closed) {
		const url = new URL(location.pathname, location.origin);
		url.hash = graphFragment;
		popup = window.open(url, "_blank", features("graph",1120));
	}
	if (!popup) throw new Error("Popup blocked");
	popup.focus();
}

export function restoreLayout(available: (server: string, session: string) => boolean) {
	const remaining = new Set(previousLayout());
	return () => {
		if (document.hidden) return;
		for (const id of remaining) {
			if (id === "graph") {
				remaining.delete(id);
				void detachGraph().catch(() => {});
				continue;
			}
			try {
				const [server, session] = JSON.parse(id);
				if (typeof server !== "string" || typeof session !== "string" || !available(server, session)) continue;
				remaining.delete(id);
				void routeWindow("open", {server, session});
			} catch { remaining.delete(id); }
		}
	};
}

export function closeGraphWindow() {
	if (desktop) void native("close");
	else window.close();
}

export type GraphAction = "show" | "settings" | "close";

export function requestChat(server: string, session: string, action: GraphAction = "show") {
	const message = { type: "graph:open", server, session, action };
	if (channel) channel.postMessage(message);
	else {
		if (!window.opener || window.opener.closed) return false;
		window.opener.postMessage(message, location.origin);
		window.opener.focus();
	}
	return true;
}

export function listenForGraph(open: (server: string, session: string, action: MainAction | GraphAction) => boolean) {
	const stop = watchWindows(open);
	const receive = (e: MessageEvent) => {
		if (!channel && (!popup || e.source !== popup || e.origin !== location.origin)) return;
		const m = e.data;
		if (m?.type !== "graph:open" || typeof m.server !== "string" || typeof m.session !== "string") return;
		if (m.action !== "show" && m.action !== "settings" && m.action !== "close") return;
		if (open(m.server, m.session, m.action) && desktop) void native("focus");
	};
	const closePopup = () => { popup?.close(); popup = null; };
	const target: EventTarget = channel ?? window;
	target.addEventListener("message", receive as EventListener);
	window.addEventListener("pagehide", closePopup);
	return () => {
		target.removeEventListener("message", receive as EventListener);
		window.removeEventListener("pagehide", closePopup);
		stop();
		closePopup();
	};
}
