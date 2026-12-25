<script lang="ts">
	import { onCloseWindowKey, onWindowShortcut } from "../../lib/actions";
	import { onMount } from "svelte";
	import { app } from "../../lib/store.svelte";
	import { t } from "../../lib/i18n";
	import { sessionTitle } from "../../lib/session-title";
	import { routeWindow, watchWindows } from "../../lib/session-windows.svelte";
	import { flushDrafts } from "../../lib/composer/draft-flush";
	import { K } from "../../lib/persist";
	import { osDrawsClose } from "../../lib/tauri";
	import { loadServers } from "../../lib/store-model";
	import { needsCliChatUpdate } from "../../lib/agent-family";
	import Notice from "../ui/Notice.svelte";
	import Button from "../ui/Button.svelte";
	import ConversationDialogs from "./ConversationDialogs.svelte";
	import Pane from "./Pane.svelte";
	import Toasts from "./Toasts.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import AgentBadge from "./AgentBadge.svelte";
	import { activityOf } from "../../lib/activity";

	let { route }: { route: { server: string; session: string } } = $props();
	const session = $derived(app.session(route.session));
	const chat = $derived(app.chatOf(route.session));
	const title = $derived(session ? sessionTitle(session.title) : t("연결하는 중…"));
	onMount(() => {
		const stop = watchWindows(undefined, prepareDock);
		const disconnect = app.attachConversation(route.server, route.session);
		const sync = (e: StorageEvent) => {
			if (e.key === K.theme || e.key === K.keys) app.prefs.reload();
			if (e.key === K.servers || !e.key) {
				const current = loadServers().find(s => s.id === route.server);
				if (!current || current.baseUrl !== app.link?.conn.baseUrl || current.token !== app.link?.conn.token) void routeWindow("close", route);
			}
		};
		window.addEventListener("storage", sync);
		return () => { window.removeEventListener("storage", sync); disconnect(); stop(); };
	});
	async function prepareDock() {
		if (app.sending) {
			app.toast(t("이전 메시지를 보내는 중입니다. 잠시 후 다시 시도하세요"), "info");
			return false;
		}
		if (!await flushDrafts()) {
			app.toast(t("초안을 저장하지 못해 창을 닫지 않았습니다"), "error");
			return false;
		}
		return !app.sending;
	}
	async function close() {
		if (await prepareDock()) await routeWindow("close", route);
	}
	async function dock() {
		if (!await routeWindow("dock", route)) app.toast(t("메인 창에서 대화를 열지 못했습니다"), "error");
	}
</script>

<svelte:window onkeydowncapture={onCloseWindowKey} onkeydown={onWindowShortcut} />
<svelte:head><title>{title} · pipaya</title></svelte:head>
<main>
	<header>
		{#if session}<AgentBadge id={route.session} state={activityOf(app, route.session)} size={18} />{/if}
		{#if session?.name}<span class="mono">@{session.name}</span>{/if}
		<strong>{title}</strong>
		<IconButton icon="arrow-left" label={t("메인 창으로 가져오기")} disabled={app.sending} onclick={dock} />
		{#if !osDrawsClose()}<IconButton icon="x" label={t("세션 창 닫기")} disabled={app.sending} onclick={close} />{/if}
	</header>
	{#if app.continuedIn}
		{@const destination = app.continuedIn}
		<Notice role="status">
			{t("새 대화로 이어 보냈습니다. 이 창에서는 원래 대화에 보냅니다.")}
			{#snippet action()}
				<Button size="sm" onclick={() => void app.showInMain(route.server, destination)}>{t("이어진 대화 열기")}</Button>
				<IconButton icon="x" size="sm" label={t("닫기")} onclick={() => (app.continuedIn = null)} />
			{/snippet}
		</Notice>
	{/if}
	{#if session && !session.closed && chat?.loadError}
		<Notice tone="danger" onretry={() => void app.ensureChat(route.session, true)}>{chat.loadError}</Notice>
	{:else if session && !session.closed && (chat?.ready || needsCliChatUpdate(session))}
		<Pane id={route.session} />
	{:else if !app.link || (app.link.loaded && (!session || session.closed)) || app.net === "offline" || app.net === "unauthorized" || app.net === "incompatible"}
		<Notice tone="danger" onretry={app.link ? () => void app.syncAll() : undefined}>{t("세션이 닫혔거나 연결할 수 없습니다")}</Notice>
	{:else}
		<p>{t("연결하는 중…")}</p>
	{/if}
</main>
<ConversationDialogs />
<Toasts />
<style>
	main { display: flex; flex-direction: column; height: 100%; background: var(--bg); }
	header { display: flex; align-items: center; gap: 8px; padding: 0 8px 0 16px; box-sizing: content-box; height: 44px; flex: none; border-bottom: 1px solid var(--border); }
	strong { flex: 1; min-width: 0; white-space: nowrap; text-overflow: ellipsis; overflow: hidden; font-weight: 600; }
	span, p { color: var(--text-dim); font-size: var(--fs-sm); }
	p { margin: auto; }
</style>
