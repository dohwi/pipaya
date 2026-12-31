import { flushDrafts } from "./composer/draft-flush";
import { bounds, features, rememberBounds } from "./window-layout";
import { SvelteSet } from "svelte/reactivity";
import { isDesktopTauri, isTauri } from "./tauri";
import { viewport } from "./viewport.svelte";
import { uid } from "./format";
import { t } from "./i18n";
import type { RowMenuItem } from "../components/ui/RowMenu.svelte";

type Route = { server: string; session: string };
export type MainAction = "show" | "peek" | "dock";
export type OpenInMain = (server: string, session: string, action: MainAction) => boolean;
type Action = MainAction | "open" | "close";
type Manager = (action: Action, route: Route) => Promise<boolean>;
type Host = Window & { pipayaSessionWindow?: Manager; prepareDock?: () => Promise<boolean>; __PIPAYA_SESSION__?: Route };
const desktop = isDesktopTauri();
const key = ({ server, session }: Route) => JSON.stringify([server, session]);
const host = typeof window === "undefined" ? undefined : window as Host;
const channel = host && typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("pipaya.sessions") : null;
// Native dock validates the destination before awaiting IPC. Don't move focus away during that gap.
const docking = new SvelteSet<string>();
export const isDocking = (server: string, session: string) => docking.has(key({server, session}));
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

// BroadcastChannel doesn't echo to the sender. The main webview calls its manager directly;
// other native windows wait for the owner to accept the exact request and finish IPC.
function request(action: MainAction | "prepare" | "flush", route: Route): Promise<boolean> {
	const bus = channel;
	if (!bus) return Promise.resolve(false);
	const requestId = uid();
	return new Promise(resolve => {
		const finish = (ok: boolean) => {
			clearTimeout(timer);
			bus.removeEventListener("message", reply);
			resolve(ok);
		};
		const reply = ({data}: MessageEvent) => {
			if (data?.owner === owner && data.action === "ack" && data.requestId === requestId) finish(data.ok === true);
		};
		const timer = setTimeout(() => finish(false), action === "prepare" ? 3000 : 6000);
		bus.addEventListener("message", reply);
		publish({action, route, requestId});
	});
}

/** Reuse the child window's send and draft checks, without docking or closing it. */
export async function prepareUpdateWindows(): Promise<boolean> {
	for (const id of separate) {
		const [server, session] = JSON.parse(id);
		if (!await request("prepare", { server, session })) return false;
	}
	return true;
}

// Never open a second editor on an incomplete draft.
// The main tab owns the child handles even when a graph was the source of the gesture.
export async function routeWindow(action: Action, route: Route): Promise<boolean> {
	if (action === "open" && !canSeparate()) return false;
	try {
		if (action === "close" && conversation && !await flushDrafts(key(route))) return false;
		if (action === "open" && desktop) {
			// A detached graph has no editor. Flush the main document before the child reads its draft.
			if (host && "__PIPAYA_GRAPH__" in host) {
				if (!await request("flush", route)) return false;
			} else if (!await flushDrafts(key(route))) return false;
		}
		if (desktop && (action === "open" || action === "close")) {
			await native(action, route);
			if (action === "close") publish({ action: "gone", route });
			return true;
		}
		if (host?.pipayaSessionWindow) return await host.pipayaSessionWindow(action, route);
		if (desktop && action !== "open" && action !== "close") return await request(action, route);
		return !!(await (host?.opener as Host | null)?.pipayaSessionWindow?.(action, route));
	} catch { return false; }
}

export function watchWindows(open?: OpenInMain, prepareDock?: () => Promise<boolean>) {
	const stopBounds = open ? undefined : rememberBounds(conversation ? key(conversation) : "graph");
	const windows = new Map<string, Host>();
	const update = () => publish({action:"list", ids:[...separate]});
	const track = (id: string, visible: boolean) => {
		if (visible) separate.add(id); else separate.delete(id);
		update();
	};
	// A browser popup may close before its pagehide listener mounts, or without delivering a final message.
	let checkClosed: ReturnType<typeof setInterval> | undefined;
	function watchClosed() {
		if (checkClosed) return;
		checkClosed = setInterval(() => {
			for (const [id, child] of windows) {
				if (!child.closed) continue;
				windows.delete(id);
				if (separate.has(id)) track(id, false);
			}
			if (!windows.size) {
				clearInterval(checkClosed);
				checkClosed = undefined;
			}
		}, 500);
	}
	const prepare = async () => !!(await prepareDock?.());
	if (host && conversation) host.prepareDock = prepare;
	if (host && open) host.pipayaSessionWindow = async (action, r) => {
		const id = key(r);
		let child = windows.get(id);
		if (action === "open") {
			if (desktop || !canSeparate() || docking.has(id)) return false;
			if (!child || child.closed) {
				if (!await flushDrafts(id) || !host.pipayaSessionWindow || docking.has(id)) return false;
				const existing = windows.get(id);
				if (existing && !existing.closed) { existing.focus(); return true; }
				const u = new URL(location.pathname, location.origin);
				u.hash = `conversation?${new URLSearchParams({...r,owner})}`;
				const w = window.open(u, "_blank", features(id,760));
				if (!w) return false;
				child = w;
				windows.set(id, child);
				watchClosed();
				track(id, true);
			}
			child.focus();
			return true;
		}
		if (action === "show" || action === "peek") {
			// A create/fork/handoff response can beat the same server's SSE in the main window.
			if (!open(r.server, r.session, action)) {
				if (action !== "show") return false;
				await new Promise(resolve => setTimeout(resolve, 300));
				if (!host.pipayaSessionWindow || !open(r.server, r.session, action)) return false;
			}
			if (desktop) {
				const { invoke } = await import("@tauri-apps/api/core");
				await invoke("graph_window", {action:"focus", bounds:null});
			} else host.focus();
			return true;
		}
		if (docking.has(id)) return false;
		docking.add(id);
		try {
			if (action === "dock") {
				const ready = desktop ? await request("prepare", r) : await child?.prepareDock?.();
				if (!ready || !host.pipayaSessionWindow || !open(r.server, r.session, action)) return false;
			}
			if (desktop) await native(action, r);
			else {
				child?.close();
				windows.delete(id);
				if (action === "dock") host.focus();
			}
			track(id, false); // native teardown need not deliver pagehide
			return true;
		} finally {
			docking.delete(id);
		}
	};
	const receive = ({data}: MessageEvent) => {
		if (data?.owner !== owner) return;
		const r: Route = data.route;
		if (data.action === "list" && !open && Array.isArray(data.ids)) {
			separate.clear();
			for (const id of data.ids) separate.add(id);
		}
		if (data.action === "query") {
			if (open) update();
			if (conversation) publish({action:"ready", route:conversation});
		}
		if (typeof r?.server !== "string" || typeof r.session !== "string") return;
		if (open && data.action === "ready") track(key(r), true);
		if (open && data.action === "gone") track(key(r), false);
		if (!desktop || typeof data.requestId !== "string") return;
		const ack = (ok: boolean) => publish({action:"ack", requestId:data.requestId, ok});
		if (data.action === "flush" && open) {
			void flushDrafts(key(r)).then(ack, () => ack(false));
		} else if (data.action === "prepare" && conversation && key(conversation) === key(r)) {
			void prepare().then(ack, () => ack(false));
		} else if (open && (data.action === "dock" || data.action === "show" || data.action === "peek")) {
			void routeWindow(data.action, {server:r.server, session:r.session}).then(ack);
		}
	};
	channel?.addEventListener("message", receive);
	const leave = () => {
		if (conversation) publish({action:"gone",route:conversation});
		for (const w of windows.values()) w.close();
		windows.clear();
		clearInterval(checkClosed);
		checkClosed = undefined;
	};
	window.addEventListener("pagehide", leave);
	if (conversation) publish({action:"ready",route:conversation});
	else publish({action:"query"});
	return () => {
		stopBounds?.();
		leave();
		if (host && open) delete host.pipayaSessionWindow;
		if (host && conversation) delete host.prepareDock;
		channel?.removeEventListener("message", receive);
		window.removeEventListener("pagehide", leave);
	};
}
export function sessionActions(server: string, session: string, fail: () => void): RowMenuItem[] {
	if (!canSeparate()) return [];
	const opened = inWindow(server,session);
	const run = (action: Action) => () => void routeWindow(action,{server,session}).then(ok => { if (!ok) fail(); });
	const items: RowMenuItem[] = [{icon:"pop-out", label:opened ? t("세션 창으로 이동") : t("세션을 새 창에서 열기"), title:"", extra:true, run:run("open")}];
	if (opened) items.push({icon:"arrow-left",label:t("메인 창으로 가져오기"),title:"",extra:true,run:run("dock")});
	return items;
}
