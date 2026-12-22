/** Run `make` inside an effect, as a component does on mount. `leave` destroys that effect, as a redraw after a render error does. */
export function owned<T>(make: () => T): { value: T; leave: () => void } {
	let value!: T;
	const leave = $effect.root(() => {
		value = make();
	});
	return { value, leave };
}
