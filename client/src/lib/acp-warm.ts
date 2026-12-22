/**
 * Starting an agent CLI and opening its conversation takes seconds. The app asks
 * the server to start it while the person opens or types in a CLI chat, so the prompt reaches a running CLI. The server
 * does nothing when the CLI already runs; this only keeps the app from asking on every keystroke.
 */
export const ACP_WARM_EVERY_MS = 20_000;

/** This CLI defers startup until its first session RPC, so only it gets speculative menu hints. */
export const needsEarlyPrepare = (provider?: string) => provider === "acp-agy";

/** After the last edit, retry once past the server spawn cooldown, then cover a brief
 * pause before Enter. The store coalesces these with input; never keep an idle CLI alive forever. */
export function composerWarmTimers(prepare: () => void, unsentDraft: boolean, schedule = (ms: number) => {
	const timer = setTimeout(prepare, ms);
	return () => clearTimeout(timer);
}) {
	const timers = (unsentDraft ? [100, 2_100, 12_500, 23_000] : [100]).map(schedule);
	return () => { for (const cancel of timers) cancel(); };
}

export class AcpWarmer {
	private last = new Map<string, number>();
	constructor(private readonly call: (key: string) => Promise<unknown>, private readonly now = () => Date.now(), private readonly every = ACP_WARM_EVERY_MS) {}

	/** Creation already warmed the session, including on the server before the first focus event. */
	mark(key: string, at = this.now()): void {
		this.last.set(key, at);
		if (this.last.size > 200) this.last.delete(this.last.keys().next().value!);
	}

	/** Asks at most once per `every` for one key; a failure (an older server, offline) is ignored and retried after the wait. */
	poke(key: string): void {
		const at = this.now();
		if (at - (this.last.get(key) ?? -Infinity) < this.every) return;
		this.mark(key, at);
		void Promise.resolve().then(() => this.call(key)).catch(() => {});
	}
}
