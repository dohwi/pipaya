/**
 * Steps inside a window for the back button, back swipe and mouse Back. `modalLayer` (lib/dialog.ts) gives a whole dialog
 * one step; a dialog whose content changes (another tab, a list's form, the next folder) adds one per move here, so Back
 * undoes the moves one at a time before it closes the dialog. Esc and the close button still close it at once.
 *
 * Every step owns a browser history entry of its own, added while the click that caused it is still a user gesture:
 * browsers skip entries a page adds by itself, so re-using one entry for several steps would leave the app early.
 *
 * Call these once in a component's script, like `keepDraft`; they end with the component.
 */
import { untrack } from "svelte";
import { backLayer } from "./dialog";

/**
 * Keeps `count()` steps on the back stack; Back calls `back`, which must lower the count by one. `ready` false: Back is
 * swallowed (saving). For one page over another: `backSteps(() => (form ? 1 : 0), closeForm)`.
 */
export function backSteps(count: () => number, back: () => void, ready: () => boolean = () => true): void {
	const held: (() => void)[] = [];
	let want = 0;
	let mounted = false;
	let gone = false;
	const layer = {
		onclose: back,
		get dismissible() {
			return untrack(ready);
		},
	};
	function settle() {
		if (gone) return;
		while (held.length > want) held.pop()!();
		while (held.length < want) held.push(backLayer(layer));
	}
	$effect(() => {
		want = count();
		// A page open from the start mounts before the dialog around it has its own step: wait, so that one lies below.
		if (mounted) settle();
		else queueMicrotask(settle);
		mounted = true;
	});
	$effect(() => () => {
		gone = true;
		while (held.length) held.pop()!();
	});
}

const MAX_STEPS = 50;

export interface BackTrailOptions<T> {
	/** What is on screen now; null while there is nothing to step through (closed), which forgets the trail. */
	place: () => T | null;
	/** Two places with the same key are one page. A change without a new key only refreshes what Back will restore. */
	key: (place: T) => string;
	restore: (place: T) => void;
	/**
	 * false: the place is gone (a closed file, a removed panel), so Back passes over it. It is read inside an effect, so
	 * a state it reads drops the step as soon as it changes.
	 */
	usable?: (place: T) => boolean;
	/** The move went up (a detail back to its list) or its start is gone: `from` is not a page to return to. */
	up?: (from: T, to: T) => boolean;
	ready?: () => boolean;
}

/** Remembers the pages shown one after another in the same window and lets Back walk through them. */
export function backTrail<T>(o: BackTrailOptions<T>) {
	let stack = $state.raw<T[]>([]);
	let current = $state.raw<{ key: string; place: T } | null>(null);
	let skipped = false;

	$effect(() => {
		const place = o.place();
		untrack(() => {
			const from = current;
			const quiet = skipped;
			skipped = false;
			if (place === null) {
				current = null;
				if (stack.length) stack = [];
				return;
			}
			const key = o.key(place);
			current = { key, place };
			if (!from || from.key === key || quiet) return;
			if (o.up?.(from.place, place)) {
				const top = stack[stack.length - 1];
				if (top !== undefined && o.key(top) === key) stack = stack.slice(0, -1);
			} else stack = [...stack, from.place].slice(-MAX_STEPS);
		});
	});

	// A file can close behind the visible one. Release its history layer now, not on the next Back.
	// Removing a page may also leave two visits to the same destination next to one another.
	$effect(() => {
		if (!o.usable) return;
		let key = current?.key;
		const kept: T[] = [];
		for (let i = stack.length - 1; i >= 0; i--) {
			const page = stack[i]!;
			if (!o.usable(page) || o.key(page) === key) continue;
			key = o.key(page);
			kept.push(page);
		}
		if (kept.length !== stack.length) stack = kept.reverse();
	});

	function back() {
		let rest = stack;
		while (rest.length) {
			const place = rest[rest.length - 1]!;
			rest = rest.slice(0, -1);
			const key = o.key(place);
			if (key === current?.key || o.usable?.(place) === false) continue;
			stack = rest;
			current = { key, place };
			o.restore(place);
			return;
		}
		stack = rest;
	}
	backSteps(() => stack.length, back, o.ready);

	return {
		get depth() {
			return stack.length;
		},
		/** One step back, for a back arrow on screen. */
		back,
		/** The change made right after this was not the user's (a server dropped): do not remember it. */
		skip() {
			skipped = true;
		},
	};
}
