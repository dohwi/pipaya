<script lang="ts">
	import { untrack } from "svelte";
	import { app } from "../../lib/store.svelte";
	import { t } from "../../lib/i18n";
	import { accountUsage } from "../../lib/account-limit-view.svelte";
	import { acpAccounts, limitBoard } from "../../lib/limit-board.svelte";
	import { limitAlerts, PI_LIMIT_PROVIDERS, piAccounts, tileLabel } from "../../lib/limit-strip";

	/**
	 * Keeps the limit strip's agent-CLI and pi SDK subscription readings for the server in view (no markup). Reads only
	 * where that server has such accounts and the strip or the alerts are on, so a server without them never starts a
	 * CLI or asks a provider for limits.
	 */
	const on = $derived(app.prefs.limitStrip !== "off" || app.prefs.limitAlert > 0);
	const hasCli = $derived(!!app.link?.models.some((m) => m.api === "acp"));
	const wanted = $derived(hasCli && on);
	const usage = accountUsage(() => (wanted ? app.api : null));
	/** A subscription signed in through the pi SDK whose plan limits the server reads (PI_LIMIT_PROVIDERS). */
	const hasPi = $derived(!!app.link?.providers.some((p) => p.storedCredential === "oauth" && PI_LIMIT_PROVIDERS.includes(p.id)));
	const piWanted = $derived(hasPi && on);
	const piUsage = accountUsage(() => (piWanted ? app.api : null), "pi");

	$effect(() => {
		limitBoard.acp = wanted ? acpAccounts(usage.readings, (agent) => tileLabel({ tile: agent, source: "acp" }, app.link?.agentNames)) : [];
		limitBoard.pi = piWanted ? piAccounts(piUsage.readings) : [];
		limitBoard.loading = usage.loading || piUsage.loading;
		limitBoard.refreshing = usage.refreshing || piUsage.refreshing;
		limitBoard.problem = usage.problem || piUsage.problem;
		limitBoard.retry = () => Promise.all([usage.retry(), piUsage.retry()]).then(() => {});
	});

	// one toast per window crossing the line, again only after it fills up (per server: switching servers starts fresh)
	let seen = new Map<string, number | null>();
	let seenServer: string | null = null;
	$effect(() => {
		const accounts = limitBoard.accounts;
		const at = app.prefs.limitAlert;
		if (app.serverId !== seenServer) {
			seen = new Map();
			seenServer = app.serverId;
		}
		// only the readings and the line drive this; the toast list, names and language must not re-run it
		untrack(() => {
			const low = limitAlerts(accounts, at, seen);
			if (!low.length) return;
			const one = (a: (typeof low)[number]) => t("{name} {window} {pct}% 남음", { name: `${tileLabel(a.account, app.link?.agentNames)} · ${a.account.name}`, window: a.label, pct: a.remaining });
			// several windows crossing in one read are one toast
			app.toast(low.length === 1 ? one(low[0]!) : `${one(low[0]!)} ${t("외 {n}개", { n: low.length - 1 })}`, "warn", undefined, undefined, "gauge");
		});
	});
</script>
