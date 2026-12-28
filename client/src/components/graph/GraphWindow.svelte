<script lang="ts">
	import { onCloseWindowKey, onWindowShortcut } from "../../lib/actions";
	import { onMount } from "svelte";
	import { app } from "../../lib/store.svelte";
	import { t } from "../../lib/i18n";
	import { ServerLink } from "../../lib/server-link.svelte";
	import { unowned } from "../../lib/unowned.svelte";
	import { applyLinkEvent, applyLiveEvent } from "../../lib/server-link-model";
	import { graphRuns } from "../../lib/graph-runs.svelte";
	import { loadServers } from "../../lib/store-model";
	import { K } from "../../lib/persist";
	import GraphView from "./GraphView.svelte";
	import Toasts from "../shell/Toasts.svelte";

	// Observe lists and activity only. No chat restore, notifications, session shortcuts or device registration.
	onMount(() => {
		app.prefs.init();
		function connect() {
			for (const link of Object.values(app.links)) link.stop();
			app.servers = loadServers();
			app.links = Object.fromEntries(app.servers.map((server) => [server.id, unowned(() => new ServerLink(server, {
				ready: (link) => void link.refreshLaunchProfiles(),
				event(link, event) {
					applyLiveEvent(link.data, event);
					applyLinkEvent(link.data, event, () => void link.refreshActivity());
					graphRuns.onEvent(link.id, event.type, event.data);
					if (event.type === "skills_updated") app.skillsTick++;
					if (event.type === "provider_updated" || event.type === "configuration_updated") void link.refreshCatalog();
				},
			}))]));
			for (const link of Object.values(app.links)) link.start();
		}
		connect();
		const sync = (e: StorageEvent) => {
			if (e.key === K.servers || e.key === null) connect();
			if (e.key === K.theme || e.key === K.accentColor || e.key === K.keys) app.prefs.reload();
		};
		window.addEventListener("storage", sync);
		return () => {
			window.removeEventListener("storage", sync);
			for (const link of Object.values(app.links)) link.stop();
		};
	});
</script>

<svelte:window onkeydowncapture={onCloseWindowKey} onkeydown={onWindowShortcut} />

<svelte:head><title>{t("그래프 뷰")} · pipaya</title></svelte:head>
<main><GraphView /></main>
<Toasts />

<style>
	main { display: flex; height: 100%; background: var(--bg); }
</style>
