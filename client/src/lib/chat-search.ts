/** All query words must match, but each may match a different conversation field. */
export function chatSearchMatches(query: string, ...fields: (string | undefined)[]): boolean {
	const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	const text = fields.filter(Boolean).join(" ").toLowerCase();
	return words.every((word) => text.includes(word));
}
