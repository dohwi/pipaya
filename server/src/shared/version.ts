/** Parsed numeric release components. A missing fourth component denotes a stable release. */
export function parseVersion(value: string | null | undefined): number[] | null {
	const match = /^(\d+)\.(\d+)\.(\d+)(?:-canary\.(0|[1-9]\d*))?$/.exec(value?.trim() ?? "");
	if (!match) return null;
	const parts = match.slice(1).filter(part => part !== undefined).map(Number);
	return parts.every(Number.isSafeInteger) ? parts : null;
}

export function compareVersions(a: string | null | undefined, b: string | null | undefined): number | null {
	const x = parseVersion(a), y = parseVersion(b);
	if (!x || !y) return null;
	for (let i = 0; i < 4; i++) {
		const left = x[i] ?? Infinity, right = y[i] ?? Infinity;
		if (left !== right) return left < right ? -1 : 1;
	}
	return 0;
}
