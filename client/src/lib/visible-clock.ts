/** Share one display timer across all running panes. No background wakeups or catch-up ticks. */
export function visibleClock(ms: number) {
	const listeners = new Set<(now: number) => void>();
	let timer: ReturnType<typeof setInterval> | undefined;
	function tick() {
		const now = Date.now();
		for (const notify of listeners) notify(now);
	}
	function visibility() {
		clearInterval(timer);
		if (document.hidden) return;
		timer = setInterval(tick, ms);
		tick();
	}
	return (notify: (now: number) => void) => {
		listeners.add(notify);
		if (listeners.size === 1) {
			document.addEventListener("visibilitychange", visibility);
			visibility();
		} else notify(Date.now());
		return () => {
			listeners.delete(notify);
			if (listeners.size) return;
			clearInterval(timer);
			document.removeEventListener("visibilitychange", visibility);
		};
	};
}

export const onSecond = visibleClock(1000);
