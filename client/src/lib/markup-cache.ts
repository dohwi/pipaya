/** Bound both entry count and retained text per window. Highlighted HTML can dwarf its source. */
export function markupCache(entries: number, chars: number) {
	const values = new Map<string, string>();
	let used = 0;
	return {
		get: (key: string) => values.get(key),
		set(key: string, html: string) {
			const cost = key.length + html.length;
			if (entries < 1 || cost > chars || values.has(key)) return;
			while (values.size >= entries || used + cost > chars) {
				const oldest = values.keys().next().value!;
				used -= oldest.length + values.get(oldest)!.length;
				values.delete(oldest);
			}
			values.set(key, html);
			used += cost;
		},
	};
}
