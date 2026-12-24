/**
 * A dialog that could not be loaded or drawn has no place in the page to say so: it is announced as an ordinary toast.
 * `components/ui` reports here and the toast tray (Toasts.svelte) listens, so the ui components stay free of the store.
 */
export interface PartFailure {
	error: unknown;
	/** Its code could not be fetched: only a page reload asks for it again (Chromium remembers a failed import). */
	loading: boolean;
}

let listener: ((f: PartFailure) => void) | null = null;
/** Reported before the tray mounted. */
const waiting: PartFailure[] = [];

export function reportPartFailure(f: PartFailure) {
	if (listener) listener(f);
	else waiting.push(f);
}

/** Returns the unsubscribe. */
export function onPartFailure(fn: (f: PartFailure) => void): () => void {
	listener = fn;
	for (const f of waiting.splice(0)) fn(f);
	return () => {
		if (listener === fn) listener = null;
	};
}
