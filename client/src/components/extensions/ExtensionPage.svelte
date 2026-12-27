<script lang="ts">
	import type { Snippet } from "svelte";
	import { t } from "../../lib/i18n";
	import ListBack from "../ui/ListBack.svelte";
	import Spinner from "../ui/Spinner.svelte";
	import Notice from "../ui/Notice.svelte";
	import Button from "../ui/Button.svelte";

	/**
	 * Installed and server extensions share a title, version, state and trailing controls. On a phone
	 * ListBack puts the name and arrow in the sheet header, leaving the metadata with the controls.
	 *
	 *  id        the page's DOM id, so the list can bring focus back to it
	 *  name      heading
	 *  meta      the small line next to the name (version, state)
	 *  sub       the line under it (the extension's id)
	 *  busy      a task is running on this extension
	 *  control   what sits at the right of the heading
	 *  upgrade   a newer catalog version: a notice under the heading with the update action, like the other "needs" notices
	 */
	let {
		id,
		name,
		meta: version,
		sub,
		busy = false,
		onback,
		control,
		upgrade,
		children,
	}: {
		id: string;
		name: string;
		meta?: Snippet;
		sub: string;
		busy?: boolean;
		onback: () => void;
		control?: Snippet;
		upgrade?: { version: string; busy?: boolean; disabled: boolean; onclick: () => void };
		children: Snippet;
	} = $props();
</script>

<div class="page" {id} tabindex="-1">
	<ListBack title={name} onclick={onback}>
		{#snippet meta()}
			{@render version?.()}
			{#if sub && sub !== name}<span class="facts">{sub}</span>{/if}
		{/snippet}
		{#snippet actions()}
			{#if busy}<Spinner label={t("처리 중")} />{/if}
			{@render control?.()}
		{/snippet}
	</ListBack>
	{#if upgrade}
		<Notice tone="ok" icon="arrow-up" animated role="status">
			{t("새 버전 v{version}을 사용할 수 있습니다.", { version: upgrade.version })}
			{#snippet action()}<Button size="sm" variant="update" busy={upgrade.busy} disabled={upgrade.disabled} aria-label={upgrade.busy ? undefined : t("v{version}으로 업데이트", { version: upgrade.version })} onclick={upgrade.onclick}>{upgrade.busy ? t("업데이트하는 중…") : t("업데이트")}</Button>{/snippet}
		</Notice>
	{/if}
	{@render children()}
</div>

<style>
	.page { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
	.page:focus { outline: none; }
</style>
