import { ACTIVITY_LABEL, URGENCY, type Activity } from "./activity";
import { isDesktopTauri } from "./tauri";

/** Whether this device has a tray (menu bar) icon to show: the Windows and macOS apps. */
export const hasTray = (): boolean => isDesktopTauri() && /Windows|Macintosh/i.test(navigator.userAgent);

/** What the tray icon says: the most urgent state colours it, every state that has a count goes into its tooltip. */
export function trayStatus(counts: Record<Activity, number>): { status: Activity; detail: string } {
	const active = URGENCY.filter((s) => s !== "idle" && counts[s] > 0);
	return { status: active[0] ?? "idle", detail: active.map((s) => `${ACTIVITY_LABEL[s]} ${counts[s]}`).join(" · ") };
}

const call = async (command: string, args: Record<string, unknown>) => {
	const { invoke } = await import("@tauri-apps/api/core");
	await invoke(command, args);
};

/** Follows the counts, sending only changes, in order. A failed one (no taskbar yet) is sent again unless a newer one replaced it. */
export function createTrayStatus(retryMs = 3000): (counts: Record<Activity, number>) => void {
	if (!hasTray()) return () => {};
	let last = "";
	let queue = Promise.resolve();
	const send = (next: ReturnType<typeof trayStatus>, key: string, tries: number) => {
		queue = queue.then(() => (last === key ? call("set_tray_status", next) : undefined)).catch(() => {
			if (tries > 0) setTimeout(() => last === key && send(next, key, tries - 1), retryMs);
		});
	};
	return (counts) => {
		const next = trayStatus(counts);
		const key = `${next.status}\n${next.detail}`;
		if (key === last) return;
		last = key;
		send(next, key, 20);
	};
}

let visibility = Promise.resolve();
/** Show or remove the tray icon. The app also remembers it for its next start. */
export function setTrayVisible(visible: boolean): Promise<void> {
	if (!hasTray()) return Promise.resolve();
	return (visibility = visibility.then(() => call("set_tray_visible", { visible })).catch(() => {}));
}
