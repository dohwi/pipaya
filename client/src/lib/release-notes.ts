import { compareVersions, parseVersion } from "@shared/version";

function matchesChannel(version: string, canary: boolean): boolean {
	const parts = parseVersion(version);
	return !!parts && (canary ? version.includes("-canary.") : parts.length === 3);
}

/** Keep the high-water mark on rollback. Before this feature, only configured installs have a saved server. */
export function releaseNotesAction(current: string, previous: unknown, existingInstall: boolean, canary: boolean): "skip" | "baseline" | "show" {
	if (!matchesChannel(current, canary)) return "skip";
	if (previous == null) return existingInstall ? "show" : "baseline";
	if (typeof previous !== "string" || !matchesChannel(previous, canary)) return "baseline";
	return compareVersions(current, previous) === 1 ? "show" : "skip";
}

interface Highlight { ko: string; en: string }
export interface ReleaseNotes {
	base: string;
	sha: string;
	highlights?: Highlight[];
	subjects?: string[];
}

/** Only a release build has a snapshot. A missing build input must not break startup. */
export function readReleaseNotes(raw: string | undefined): ReleaseNotes | null {
	if (!raw) return null;
	try {
		const notes: ReleaseNotes = JSON.parse(raw);
		if (![notes.base, notes.sha].every(value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value))) return null;
		if (notes.highlights && !notes.highlights.every(item => typeof item.ko === "string" && typeof item.en === "string")) return null;
		if (notes.subjects && !notes.subjects.every(item => typeof item === "string")) return null;
		return notes;
	} catch {
		return null;
	}
}
