/**
 * Starting an agent CLI and opening its conversation takes seconds. The app asks
 * the server to start it while the person opens or types in a CLI chat, so the prompt reaches a running CLI. The server
 * does nothing when the CLI already runs; this only keeps the app from asking on every keystroke.
 */
export const ACP_WARM_EVERY_MS = 20_000;

export class AcpWarmer {
	private last = new Map<string, number>();
	constructor(private readonly call: (key: string) => Promise<unknown>, private readonly now = () => Date.now(), private readonly every = ACP_WARM_EVERY_MS) {}

	/** Asks at most once per `every` for one key; a failure (an older server, offline) is ignored and retried after the wait. */
	poke(key: string): void {
		const at = this.now();
		if (at - (this.last.get(key) ?? -Infinity) < this.every) return;
		this.last.set(key, at);
		if (this.last.size > 200) this.last.delete(this.last.keys().next().value!);
		void Promise.resolve().then(() => this.call(key)).catch(() => {});
	}
}
