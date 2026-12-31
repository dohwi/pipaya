/** Skip fenced and inline code, including a span still being typed. */
export function outsideCode(text: string, positions: number[]): Set<number> {
	const allowed = new Set<number>();
	let fence = "", ticks = 0, offset = 0, i = 0;
	for (const line of text.split("\n")) {
		const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.trimEnd());
		if (fence) {
			if (marker && marker[1]!.startsWith(fence) && !marker[2]) fence = "";
		} else if (marker) {
			fence = marker[1]!;
			ticks = 0;
		} else {
			if (!line.trim()) ticks = 0;
			for (const m of line.matchAll(/`+|[$/]/g)) {
				if (m[0].startsWith("`")) {
					if (!ticks || ticks === m[0].length) ticks = ticks ? 0 : m[0].length;
					continue;
				}
				const at = offset + m.index;
				while (i < positions.length && positions[i]! < at) i++;
				if (!ticks && positions[i] === at) allowed.add(at);
			}
		}
		offset += line.length + 1;
	}
	return allowed;
}
