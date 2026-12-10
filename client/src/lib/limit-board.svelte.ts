import type { AccountLimits } from "./account-limits";
import type { LimitAccount } from "./limit-strip";
import { extensions } from "./extensions/host.svelte";

/**
 * What the limit strip shows for the server in view: its agent-CLI accounts (filled by LimitWatch from GET /acp/usage),
 * its pi SDK subscriptions (GET /providers/usage) and the accounts active extensions report through `sdk.accountLimits`
 * (read from the extension host). Memory only.
 */
class LimitBoard {
	/** The open server's agent-CLI readings, in the server's order. */
	acp = $state.raw<LimitAccount[]>([]);
	/** The open server's pi SDK subscriptions (the plans signed in there with OAuth). */
	pi = $state.raw<LimitAccount[]>([]);
	loading = $state(false);
	refreshing = $state(false);
	problem = $state("");
	retry: () => Promise<void> = () => Promise.resolve();
	/** Everything the strip shows: the CLIs first, then the pi SDK subscriptions, then what active extensions report. */
	get accounts(): LimitAccount[] {
		const ext = extensions.limitAccounts;
		return ext.length || this.pi.length ? [...this.acp, ...this.pi, ...ext] : this.acp;
	}
}

export const limitBoard = new LimitBoard();

/** The CLI account readings as strip accounts (never the internal profile id as a name). */
export function acpAccounts(readings: ReadonlyMap<string, AccountLimits>, fallbackName: (agent: string) => string): LimitAccount[] {
	return [...readings.entries()].map(([key, q]) => ({ ...q, key, name: q.label?.trim() || fallbackName(q.agent), tile: q.agent, source: "acp" }));
}

