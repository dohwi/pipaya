import type { IBuffer, IBufferCellPosition as Cell, IBufferRange as Span } from "@xterm/xterm";

/** xterm columns aren't string offsets: e.g. either half of a Hangul syllable selects both cells. */
export function cellAt(buffer: IBuffer, cols: number, { x, y }: Cell): Span {
	const line = buffer.getLine(y);
	if (x && line?.getCell(x)?.getWidth() === 0) x--;
	const width = line?.getCell(x)?.getWidth() || 1;
	return { start: { x, y }, end: { x: Math.min(cols, x + width), y } };
}

/** Keep paths and URLs intact across soft wraps. A press in the blank tail still reaches the last word. */
export function wordAt(buffer: IBuffer, cols: number, cell: Cell): Span | null {
	function ink(x: number, y: number) {
		const c = buffer.getLine(y)?.getCell(x);
		return c && (c.getWidth() === 0 || c.getChars().trim());
	}
	let { x, y } = cell;
	for (let d = 0; d < cols; d++) {
		if (x + d < cols && ink(x + d, y)) { x += d; break; }
		if (x >= d && ink(x - d, y)) { x -= d; break; }
		if (d === cols - 1) return null;
	}
	const { start, end } = cellAt(buffer, cols, { x, y });
	// Bound work on unbroken streams; handles and Select all can still extend beyond this.
	for (let i = 0; i < 4096; i++) {
		if (!start.x && !buffer.getLine(start.y)?.isWrapped) break;
		const x = (start.x || cols) - 1, y = start.x ? start.y : start.y - 1;
		if (!ink(x, y)) break;
		start.x = x;
		start.y = y;
	}
	for (let i = 0; i < 4096; i++) {
		if (end.x === cols && !buffer.getLine(end.y + 1)?.isWrapped) break;
		const x = end.x % cols, y = end.x === cols ? end.y + 1 : end.y;
		if (!ink(x, y)) break;
		end.x = x + 1;
		end.y = y;
	}
	return { start: cellAt(buffer, cols, start).start, end: cellAt(buffer, cols, { x: end.x - 1, y: end.y }).end };
}

/** Expand in either direction from the initial word. Only the dragged endpoint snaps to a cell. */
export function extend(anchor: Span, to: Span): Span {
	const before = (a: Cell, b: Cell) => a.y < b.y || (a.y === b.y && a.x < b.x);
	return {
		start: before(to.start, anchor.start) ? to.start : anchor.start,
		end: before(anchor.end, to.end) ? to.end : anchor.end,
	};
}

/** Even one trailing newline can submit a command outside bracketed paste mode. */
export function needsPasteReview(text: string) {
	return /[\x00-\x1f\x7f-\x9f]/.test(text);
}
