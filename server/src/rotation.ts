/** Rotate the saved order before filtering. A temporarily unavailable last pick still anchors the next turn. */
export function afterLast<T extends { id: string }>(items: T[], last?: string): T[] {
	if (!last) return items;
	const next = items.findIndex(item => item.id === last) + 1;
	return next && next < items.length ? [...items.slice(next), ...items.slice(0, next)] : items;
}
