export interface Cell { left: number; top: number }

/** The cell an arrow key goes to in a wrapping grid (rows may have gaps, as day groups do). Null: the key is not ours or there is nowhere to go. */
export function gridStep(key: string, index: number, cells: readonly Cell[]): number | null {
	const from = cells[index];
	if (!from) return null;
	if (key === "ArrowLeft") return index > 0 ? index - 1 : null;
	if (key === "ArrowRight") return index < cells.length - 1 ? index + 1 : null;
	if (key === "Home") return 0;
	if (key === "End") return cells.length - 1;
	const dir = key === "ArrowDown" ? 1 : key === "ArrowUp" ? -1 : 0;
	if (!dir) return null;
	let row: number | null = null;
	let best: number | null = null;
	for (let i = index + dir; i >= 0 && i < cells.length; i += dir) {
		const c = cells[i]!;
		if (Math.abs(c.top - from.top) < 1) continue;
		if (row === null) row = c.top;
		else if (Math.abs(c.top - row) >= 1) break;
		if (best === null || Math.abs(c.left - from.left) < Math.abs(cells[best]!.left - from.left)) best = i;
	}
	return best;
}
