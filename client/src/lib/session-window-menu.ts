import { app } from "./store.svelte";
import { t } from "./i18n";
import { canSeparate, routeWindow, sessionActions } from "./session-windows.svelte";
import type { RowTarget } from "./sidebar-model";

const failed = () => app.toast(t("세션 창을 열 수 없습니다"), "error");

/** Bind the actual row's server at menu-open time, including background servers. */
export function windowMenu(server: string | null, target: RowTarget) {
	return server && target.kind === "session" ? sessionActions(server, target.x.id, failed) : [];
}

export function popOutTab(server: string | null, target: RowTarget) {
	if (!server || target.kind !== "session" || !canSeparate()) return;
	void routeWindow("open", { server, session: target.x.id }).then(ok => { if (!ok) failed(); });
}

/** Settings and close must target the clicked server, even when another chat is active. */
export function manageSession(server: string, session: string, action: "settings" | "close") {
	if (!app.links[server]?.sessionById.has(session)) return false;
	if (action === "settings") app.openSessionSettings(session, server);
	else void app.close(session, false, server);
	return true;
}
