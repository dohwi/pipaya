/** Android reads the selected rolling release; desktop uses the signed Tauri updater. */
import { compareVersions, parseVersion as parseNumericVersion } from "@shared/version";
import { PRODUCT_NAME, RELEASE_TAG } from "./release-channel";
export const REPO = "dohwi/pipaya";
export const RELEASE_API = `https://api.github.com/repos/${REPO}/releases/tags/${RELEASE_TAG}`;
/** The only place an APK link may point to; anything else in the API response is ignored. */
export const DOWNLOAD_PREFIX = `https://github.com/${REPO}/releases/download/${RELEASE_TAG}/`;
export const APK_NAME = `${PRODUCT_NAME}-android-arm64.apk`;

export interface ReleaseInfo {
	version: string;
	apkUrl: string | null;
}

const unprefix = (v: string) => v.trim().replace(/^v/, "");
export const parseVersion = (v: string) => parseNumericVersion(unprefix(v));
export const isNewer = (latest: string, current: string) => compareVersions(unprefix(latest), unprefix(current)) === 1;

/** Reads the GitHub "release by tag" response. Returns null when it does not look like our release. */
export function parseRelease(json: unknown): ReleaseInfo | null {
	if (!json || typeof json !== "object") return null;
	const { body, assets } = json as { body?: unknown; assets?: unknown };
	if (typeof body !== "string") return null;
	const m = /^Version:\s*(\S+)\s*$/m.exec(body);
	if (!m || !parseNumericVersion(m[1])) return null;
	let apkUrl: string | null = null;
	if (Array.isArray(assets)) {
		for (const a of assets) {
			const url = (a as { browser_download_url?: unknown })?.browser_download_url;
			if ((a as { name?: unknown })?.name === APK_NAME && url === `${DOWNLOAD_PREFIX}${APK_NAME}`) apkUrl = url;
		}
	}
	return { version: m[1], apkUrl };
}

export async function fetchLatestRelease(fetchFn: typeof fetch = fetch, signal?: AbortSignal): Promise<ReleaseInfo> {
	const res = await fetchFn(RELEASE_API, { headers: { Accept: "application/vnd.github+json" }, signal });
	if (!res.ok) throw new Error(`GitHub ${res.status}`);
	const info = parseRelease(await res.json());
	if (!info) throw new Error("Unexpected release format");
	return info;
}
