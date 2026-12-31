export const isTauri = (): boolean => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** True only inside the desktop Tauri shell (Windows, macOS, Linux), never in browsers or mobile apps. */
export function isDesktopTauri(): boolean {
	if (!isTauri() || typeof navigator === "undefined") return false;
	return !isMobileAgent(navigator);
}

type Agent = Pick<Navigator, "userAgent" | "platform" | "maxTouchPoints">;

/** Phones and tablets, including an iPad that calls itself a Mac. */
export function isMobileAgent({ userAgent: ua = "", platform, maxTouchPoints }: Agent): boolean {
	return /Android|iPhone|iPad|iPod/i.test(ua) || (platform === "MacIntel" && maxTouchPoints > 1 && !/Chrome\//.test(ua));
}

/**
 * Whether the OS always draws a close button on a separate window (app window or browser popup), so ours would repeat it.
 * Windows and macOS do. A Linux window manager may draw no title bar at all, and a tablet opens a tab: those keep ours.
 */
export function osDrawsClose(agent: Agent = navigator): boolean {
	return !isMobileAgent(agent) && /Windows|Macintosh/i.test(agent.userAgent ?? "");
}

const SAFE_EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/** True when `url` uses a safe scheme (`http:`, `https:`, `mailto:`) allowed to open outside the app. */
export function isSafeExternalUrl(url: string): boolean {
	try {
		return SAFE_EXTERNAL_PROTOCOLS.has(new URL(url).protocol);
	} catch {
		return false;
	}
}

/** Open a safe (`http:`, `https:`, `mailto:`) URL in the system browser when inside Tauri, otherwise a new tab. */
export async function openExternal(url: string): Promise<void> {
	if (!isSafeExternalUrl(url)) return;
	if (isTauri()) {
		try {
			const { openUrl } = await import("@tauri-apps/plugin-opener");
			await openUrl(url);
			return;
		} catch {
			/* fall through to window.open */
		}
	}
	window.open(url, "_blank", "noopener,noreferrer");
}
