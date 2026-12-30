<script lang="ts">
	import CountdownClose from "../ui/CountdownClose.svelte";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import { updater } from "../../lib/updater.svelte";
	import { serverUpdater } from "../../lib/server-update.svelte";
	import { surfaceIn, surfaceOut } from "../../lib/motion";

	/**
	 * Says why things may not work when the app and the server are not the same age (lib/protocol.ts decides which case).
	 * It is a strip at the top of the stage overlay alongside the connection banner and done notices, so it stays behind
	 * dialogs instead of slicing across them while toasts float cleanly underneath it.
	 *  - The server needs a newer app: nothing else works, so the strip stays until the app is updated.
	 *  - The server is older than the app: it works, but newer features are missing. Shown once when connecting, it goes by
	 *    itself after a while (the ring on its close button) and is not shown again for that server in this session. If the
	 *    server can update itself, the button does it; otherwise the text says to update it (install.sh update).
	 */
	const STAY_MS = 12000;
	let closed = $state<string>("");
	const kind = $derived(app.compat);
	const key = $derived(`${app.serverId}:${kind}`);
	const show = $derived(app.serverId !== null && kind !== "ok" && closed !== key && !(kind === "update-server" && app.net !== "online"));
	const busy = $derived(serverUpdater.busy);
	const pending = $derived(serverUpdater.pending);

	// once per connection: an old-server strip leaves by itself, unless the server is being updated or waiting to update
	$effect(() => {
		if (!show || kind !== "update-server" || busy || pending) return;
		const k = key;
		const timer = setTimeout(() => (closed = k), STAY_MS);
		return () => clearTimeout(timer);
	});

	const updateServer = () => app.updateServerSoftware();
	const cancelUpdate = () => app.cancelServerUpdate();
	function updateApp() {
		void updater.check(true);
	}
</script>

{#if show}
	<!-- the same box, tint and hairline as a toast strip (ToastStrip.svelte) -->
	<div class="strip" class:danger={kind === "update-app"} role={kind === "update-app" ? "alert" : "status"} in:surfaceIn={{ y: -10 }} out:surfaceOut={{ y: -10 }}>
		<span class="msg">
			{#if kind === "update-app"}
				{updater.phase === "restart-error" ? updater.error : t("이 서버는 더 새로운 앱이 필요합니다. 앱을 업데이트하세요")}
			{:else if serverUpdater.available}
				{t("서버가 앱보다 오래된 버전입니다. 일부 기능이 동작하지 않을 수 있습니다")}
			{:else}
				{t("서버가 앱보다 오래된 버전입니다. 서버에서 업데이트를 실행하세요 (install.sh update)")}
			{/if}
			{#if kind === "update-app" && updater.phase !== "restart-error" && updater.error}
				<span class="err">{updater.error}</span>
			{:else if kind === "update-server" && serverUpdater.error}
				<span class="err">{serverUpdater.error}</span>
			{/if}
		</span>
		{#if kind === "update-app" && updater.supported && updater.phase !== "restart-error"}
			<button type="button" class="act" disabled={updater.phase === "checking"} aria-busy={updater.phase === "checking" || undefined} onclick={updateApp}>{updater.phase === "checking" ? t("확인 중…") : t("업데이트 확인")}</button>
		{:else if kind === "update-server" && serverUpdater.available}
			{#if pending}
				<span class="pending">{serverUpdater.progressLabel}</span>
				<button type="button" class="act" onclick={cancelUpdate}>{t("대기 취소")}</button>
			{:else}
				<button type="button" class="act" disabled={busy} aria-busy={busy || undefined} onclick={updateServer}>
					{busy ? serverUpdater.progressLabel || t("확인 중…") : t("서버 업데이트")}
				</button>
			{/if}
		{/if}
		{#if kind === "update-server"}
			<CountdownClose ms={STAY_MS} onclick={() => (closed = key)} label={t("나중에")} />
		{/if}
	</div>
{/if}

<style>
	.strip {
		--tone: var(--warn);
		pointer-events: auto;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
		min-height: 44px;
		padding: 4px 8px 4px 16px;
		background: color-mix(in srgb, var(--tone) 16%, var(--bg-elev));
		border-bottom: 1px solid color-mix(in srgb, var(--tone) 25%, var(--border-strong));
		color: var(--text);
		font-size: var(--fs-sm);
		line-height: 18px;
	}
	.strip.danger {
		--tone: var(--danger);
	}
	.msg {
		flex: 1 1 160px;
		min-width: 0;
		overflow-wrap: anywhere;
		word-break: keep-all;
	}
	.err {
		display: block;
		color: var(--danger);
	}
	.pending {
		max-width: 100%;
		white-space: normal;
		overflow-wrap: anywhere;
		color: var(--text-dim);
	}
	/* the action is a bold underlined word, like the one in a Notice (Notice.svelte): no box to strand on the tinted strip */
	.act {
		max-width: 100%;
		white-space: normal;
		overflow-wrap: anywhere;
		padding: 0 4px;
		background: none;
		border: 0;
		color: var(--tone); /* the strip's own tone, like the reconnect link in App.svelte */
		font: inherit;
		font-weight: 600;
		text-decoration: underline;
		text-underline-offset: 3px;
		cursor: pointer;
	}
	@media (hover: hover) {
		.act:hover:not(:disabled) {
			color: color-mix(in srgb, var(--tone) 75%, var(--text));
		}
	}
	.act:disabled {
		color: var(--disabled-fg);
		cursor: default;
		text-decoration: none;
	}
</style>
