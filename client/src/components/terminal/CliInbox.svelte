<script lang="ts">
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import Button from "../ui/Button.svelte";

	/**
	 * Messages waiting for an agent CLI session (another session's message, a handoff note). pipaya never types them into
	 * the CLI's screen on its own (it may be a login, a trust prompt or a password field): the person pastes one with
	 * "넣기" (it lands in the CLI's input, not sent) and submits it there with Enter.
	 */
	let { id, paste }: { id: string; paste: ((text: string) => boolean) | null } = $props();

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
		<Button size="sm" variant="primary" disabled={!paste} onclick={() => app.takeCliInbox(id, first.id, "paste", paste ?? undefined)} title={t("CLI 입력란에 붙여 넣습니다. Enter로 보내세요")}>{t("넣기")}</Button>
		<Button size="sm" variant="ghost" onclick={() => app.takeCliInbox(id, first.id, "dismiss")}>{t("버리기")}</Button>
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
