import { bounds, changeLayout, features, rememberBounds } from "./window-layout";
import { SvelteSet } from "svelte/reactivity";
import { isDesktopTauri, isTauri } from "./tauri";
import { viewport } from "./viewport.svelte";
import { t } from "./i18n";
import type { RowMenuItem } from "../components/ui/RowMenu.svelte";

type Route = { server: string; session: string };
type Action = "open" | "dock" | "close";
type Manager = (action: Action, route: Route) => Promise<boolean>;
type Host = Window & { pipayaSessionWindow?: Manager; __PIPAYA_SESSION__?: Route };
const desktop = isDesktopTauri();
const key = ({ server, session }: Route) => JSON.stringify([server, session]);
const host = typeof window === "undefined" ? undefined : window as Host;
const channel = host && typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("pipaya.sessions") : null;
export const separate = new SvelteSet<string>();
export const inWindow = (server: string, session: string) => separate.has(key({server, session}));
export const canSeparate = () => desktop || (!isTauri() && !viewport.phone);
function readRoute(): Route | undefined {
	if (!host) return;
	if (desktop) return host.__PIPAYA_SESSION__;
	if (!host.opener || !location.hash.startsWith("#conversation?")) return;
	try {
		if (host.opener.location.origin !== location.origin) return;
	} catch { return; }
	const p = new URLSearchParams(location.hash.slice(14));
	const server = p.get("server"), session = p.get("session");
	if (server && session) return {server, session};
}
export const conversation = readRoute();
const owner = desktop ? "desktop" : (conversation || locationHashGraph() ? new URLSearchParams(location.hash.split("?")[1]).get("owner") : null) ?? Math.random().toString(36).slice(2);
function locationHashGraph() { return host?.location?.hash?.startsWith("#graph-window?"); }
export const graphFragment = `graph-window?owner=${owner}`;
const publish = (data: object) => channel?.postMessage({...data, owner});
function native(action: Action, route: Route) {
	return import("@tauri-apps/api/core").then(({ invoke }) => invoke("session_window", {action, ...route, bounds:bounds(key(route))}));
}

// A synchronous same-origin call keeps browser popup permission attached to the click.
// The main tab owns the child handles even when a graph was the source of the gesture.
export async function routeWindow(action: Action, route: Route) {
	try {
		if (desktop) {
			if (action === "dock") publish({action, route});
			else await native(action, route);
			return true;
		}
		const main: Host = host?.pipayaSessionWindow ? host : window.opener;
		return !!(await main?.pipayaSessionWindow?.(action, route));
	} catch { return false; }
}
export function watchWindows(dock?: (server: string, session: string) => boolean) {
	const stopBounds = dock ? undefined : rememberBounds(conversation ? key(conversation) : "graph");
	const windows = new Map<string, Window>();
	const update = () => publish({action:"list", ids:[...separate]});
	const receive = ({data}: MessageEvent) => {
		if (data?.owner !== owner) return;
		const r: Route = data.route;
		if (data.action === "list" && !dock && Array.isArray(data.ids)) {
			separate.clear();
			for (const id of data.ids) separate.add(id);
		}
		if (dock && data.action === "graph") changeLayout("graph", !!data.open);
		if (data.action === "query") {
			if (dock) update();
			if (conversation) publish({action:"ready", route:conversation});
		}
		if (!dock || typeof r?.server !== "string" || typeof r.session !== "string") return;
		if (data.action === "ready") { separate.add(key(r)); changeLayout(key(r), true); update(); }
		if (data.action === "gone") { separate.delete(key(r)); changeLayout(key(r), false); update(); }
		if (desktop && data.action === "dock" && dock(r.server, r.session)) void native("dock", r);
	};
	channel?.addEventListener("message", receive);
	if (dock && host && !desktop) host.pipayaSessionWindow = async (action, r) => {
		const id = key(r);
		let child = windows.get(id);
		if (action !== "open") {
			if (action === "dock" && !dock(r.server, r.session)) return false;
			child?.close();
			windows.delete(id);
			separate.delete(id);
			update();
			if (action === "dock") host.focus();
			return true;
		}
		if (!child || child.closed) {
			const u = new URL(location.pathname, location.origin);
			u.hash = `conversation?${new URLSearchParams({...r,owner})}`;
			const w = window.open(u, "_blank", features(id,760));
			if (!w) return false;
			child = w;
			windows.set(id, child);
		}
		child.focus();
		return true;
	};
	const leave = () => {
		if (!dock && !conversation) publish({action:"graph",open:false});
		if (conversation) publish({action:"gone",route:conversation});
		for (const w of windows.values()) w.close();
		windows.clear();
	};
	window.addEventListener("pagehide", leave);
	if (!dock && !conversation) publish({action:"graph",open:true});
	if (conversation) publish({action:"ready",route:conversation});
	else publish({action:"query"});
	return () => {
		stopBounds?.();
		leave();
		if (host && dock) delete host.pipayaSessionWindow;
		channel?.removeEventListener("message", receive);
		window.removeEventListener("pagehide", leave);
	};
}
export function sessionActions(server: string, session: string, fail: () => void): RowMenuItem[] {
	if (!canSeparate()) return [];
	const opened = inWindow(server,session);
	const run = (action: Action) => () => void routeWindow(action,{server,session}).then(ok => { if (!ok) fail(); });
	const items: RowMenuItem[] = [{icon:"pop-out", label:opened ? t("세션 창으로 이동") : t("세션을 새 창에서 열기"), title:"", run:run("open")}];
	if (opened) items.push({icon:"arrow-left",label:t("메인 창으로 가져오기"),title:"",run:run("dock")});
	return items;
}
