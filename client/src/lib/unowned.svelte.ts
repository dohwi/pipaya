import { untrack } from "svelte";

/**
 * Make an object that outlives the component creating it. A `$derived` belongs to the effect it is made in, and stops
 * updating for good once that effect is destroyed (the app redrawn after a render error): everything that reads it
 * then sees the last value. Made here, its deriveds belong to a root of their own that no component destroys.
 */
export function unowned<T>(make: () => T): T {
	let made!: T;
	$effect.root(() => {
		made = untrack(make);
	});
	return made;
}
