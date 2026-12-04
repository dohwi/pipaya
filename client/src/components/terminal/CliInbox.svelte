<script lang="ts">
	import { copyText } from "../../lib/clipboard";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import Button from "../ui/Button.svelte";

	// An inbox message can be copied, but neither the client nor the server sends it to the terminal.
	let { id }: { id: string } = $props();
	let copyState = $state<{ id: string; ok: boolean }>();

	async function copy(item: { id: string; text: string }): Promise<void> {
		const ok = await copyText(item.text.replace(/[^\P{Cc}\r\n\t]/gu, ""));
		copyState = { id: item.id, ok };
	}

	$effect(() => { void app.loadCliInbox(id); });

	const items = $derived(app.cliInbox[id] ?? []);
	const first = $derived(items[0]);
	const fromLabel = (from: string) => (from === "handoff" ? t("이어받은 대화") : from === "peer" ? t("다른 세션") : t("보낸 메시지"));
</script>

{#if first}
	<div class="inbox" role="status">
		<div class="text">
			<span class="from">{fromLabel(first.from)}{#if items.length > 1}<span class="more">+{items.length - 1}</span>{/if}</span>
			<span class="body" title={first.text}>{first.text}</span>
		</div>
		<Button size="sm" variant="primary" onclick={() => void copy(first)} title={copyState?.id === first.id && !copyState.ok ? t("클립보드에 복사하지 못했습니다") : t("메시지를 클립보드에 복사합니다")}>{copyState?.id === first.id ? (copyState.ok ? t("복사됨") : t("복사 실패")) : t("복사")}</Button>
		<Button size="sm" variant="ghost" onclick={() => app.dismissCliInbox(id, first.id)}>{t("버리기")}</Button>
	</div>
{/if}

<style>
	.inbox {
		flex: none;
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 12px 8px 16px; /* text on the pane's 16px column line, like the terminal's text */
		border-top: 1px solid var(--border);
		background: var(--bg-side);
	}
	.text {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 8px;
		line-height: 20px;
	}
	.from {
		flex: none;
		font-size: var(--fs-xs);
		font-weight: 600;
		color: var(--text-dim);
	}
	.more {
		margin-left: 4px;
		font-weight: 500;
		color: var(--text-faint);
	}
	.body {
		min-width: 0;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
		font-size: var(--fs-sm);
		color: var(--text);
	}
</style>
