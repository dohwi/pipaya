<script lang="ts">
	import { onMount } from "svelte";
	import { app } from "../../lib/store.svelte";
	import { t } from "../../lib/i18n";
	import { sessionTitle } from "../../lib/session-title";
	import { routeWindow, watchWindows } from "../../lib/session-windows.svelte";
	import { K } from "../../lib/persist";
	import { loadServers } from "../../lib/store-model";
	import Pane from "./Pane.svelte";
	import Toasts from "./Toasts.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import AgentBadge from "./AgentBadge.svelte";
	import { activityOf } from "../../lib/activity";

	let { route }: { route: { server: string; session: string } } = $props();
	const session = $derived(app.session(route.session));
	const title = $derived(session ? sessionTitle(session.title) : t("연결하는 중…"));
	onMount(() => {
		const stop = watchWindows();
		const disconnect = app.attachConversation(route.server, route.session);
		const sync = (e: StorageEvent) => {
			if (e.key === K.theme) app.prefs.reload();
			if (e.key === K.servers || !e.key) {
				const current = loadServers().find(s => s.id === route.server);
				if (!current || current.baseUrl !== app.link?.conn.baseUrl || current.token !== app.link?.conn.token) void routeWindow("close", route);
			}
		};
		window.addEventListener("storage", sync);
		return () => { window.removeEventListener("storage", sync); disconnect(); stop(); };
	});
	async function dock() {
		if (!await routeWindow("dock", route)) app.toast(t("메인 창이 닫혀 있습니다"), "error");
	}
</script>
<svelte:head><title>{title} · pipaya</title></svelte:head>
<main>
	<header>
		{#if session}<AgentBadge id={route.session} state={activityOf(app, route.session)} size={18} />{/if}
		{#if session?.name}<span class="mono">@{session.name}</span>{/if}
		<strong>{title}</strong>
		<IconButton icon="arrow-left" label={t("메인 창으로 가져오기")} onclick={dock} />
		<IconButton icon="x" label={t("세션 창 닫기")} onclick={() => void routeWindow("close",route)} />
	</header>
	{#if session && !session.closed && app.chatOf(route.session)?.ready}
		<Pane id={route.session} />
	{:else if !app.link || (app.link.loaded && (!session || session.closed)) || app.net === "offline" || app.net === "unauthorized" || app.net === "incompatible"}
		<p>{t("세션이 닫혔거나 연결할 수 없습니다")}</p>
	{:else}
		<p>{t("연결하는 중…")}</p>
	{/if}
</main>
<Toasts />
<style>
	main { display: flex; flex-direction: column; height: 100%; background: var(--bg); }
	header { display: flex; align-items: center; gap: 8px; padding: 0 8px 0 16px; box-sizing: content-box; height: 44px; flex: none; border-bottom: 1px solid var(--border); }
	strong { flex: 1; min-width: 0; white-space: nowrap; text-overflow: ellipsis; overflow: hidden; font-weight: 600; }
	span, p { color: var(--text-dim); font-size: var(--fs-sm); }
	p { margin: auto; }
</style>
