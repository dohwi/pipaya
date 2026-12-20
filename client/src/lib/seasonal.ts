/** The decorations switch is on unless the user turned it off (stored `false`). */
export function parseSeasonal(raw: unknown): boolean {
	return raw !== false;
}
