/** Prerelease channels, weakest first. A missing fourth component denotes a stable release, which outranks both. */
const CHANNELS = ["beta", "canary"] as const;

/** A release split for comparison: the numeric parts, and the channel before its run number (null when stable). */
interface Parsed {
	parts: number[];
	channel: (typeof CHANNELS)[number] | null;
}

function parse(value: string | null | undefined): Parsed | null {
	const match = /^(\d+)\.(\d+)\.(\d+)(?:-(beta|canary)\.(0|[1-9]\d*))?$/.exec(value?.trim() ?? "");
	if (!match) return null;
	const [, major, minor, patch, channel, run] = match;
	if (major === undefined || minor === undefined || patch === undefined) return null;
	// The channel name is dropped from the numbers; the prerelease run stays the last of them.
	const parts = [major, minor, patch, run].filter(part => part !== undefined).map(Number);
	if (!parts.every(Number.isSafeInteger)) return null;
	return { parts, channel: channel === "beta" || channel === "canary" ? channel : null };
}

/**
 * Parsed numeric release components: `[major, minor, patch]` for a stable release,
 * `[major, minor, patch, run]` for a `-beta.N` or `-canary.N` prerelease.
 */
export function parseVersion(value: string | null | undefined): number[] | null {
	return parse(value)?.parts ?? null;
}

/**
 * Semver order: numerically by base version, then `-beta.N` < `-canary.N` < stable at the same base.
 * A prerelease run is compared numerically and only within one channel. Null when either input is unreadable.
 */
export function compareVersions(a: string | null | undefined, b: string | null | undefined): number | null {
	const x = parse(a), y = parse(b);
	if (!x || !y) return null;
	for (let i = 0; i < 3; i++) {
		const left = x.parts[i] ?? Infinity, right = y.parts[i] ?? Infinity;
		if (left !== right) return left < right ? -1 : 1;
	}
	// A stable release is beyond every channel; otherwise the channel order decides before the run number.
	const rank = (v: Parsed) => (v.channel === null ? CHANNELS.length : CHANNELS.indexOf(v.channel));
	if (rank(x) !== rank(y)) return rank(x) < rank(y) ? -1 : 1;
	const leftRun = x.channel === null ? 0 : x.parts[3] ?? 0, rightRun = y.channel === null ? 0 : y.parts[3] ?? 0;
	return leftRun === rightRun ? 0 : leftRun < rightRun ? -1 : 1;
}
