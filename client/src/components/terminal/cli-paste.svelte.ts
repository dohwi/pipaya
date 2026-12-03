/** Where a CLI session's terminal view puts its paste function, so the inbox bar beside it can use it. */
export function cliHolder(): { paste: ((text: string) => boolean) | null } {
	let paste = $state<((text: string) => boolean) | null>(null);
	return {
		get paste() { return paste; },
		set paste(v) { paste = v; },
	};
}
