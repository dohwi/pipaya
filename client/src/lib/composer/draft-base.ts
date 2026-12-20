/** Use the last value of this same editor, including an undo back to the sent text.
 * Only strip a verbatim sent prefix. A replacement or middle edit is a new draft. */
export function typedAfter(now: string, atSend: string): string {
	return now.startsWith(atSend) ? now.slice(atSend.length) : now;
}
