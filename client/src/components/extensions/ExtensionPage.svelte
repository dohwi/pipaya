<script lang="ts">
	import type { Snippet } from "svelte";
	import { t } from "../../lib/i18n";
	import ListBack from "../ui/ListBack.svelte";
	import Spinner from "../ui/Spinner.svelte";
	import Notice from "../ui/Notice.svelte";
	import Button from "../ui/Button.svelte";
	import { viewport } from "../../lib/viewport.svelte";

	/**
	 * The frame of one extension's detail page, for an installed one and for one running on the server: the way back
	 * (on a phone the window's own header arrow already leaves the extension first, see `phoneBack`), the heading with its state line and
	 * the control at the right (the on/off switch, or a spinner), then the sections.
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
		meta,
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
	<!-- phone: the settings header's back arrow does this, a second one under it would be a duplicate -->
	{#if !viewport.phone}<ListBack label={t("목록")} onclick={onback} />{/if}
	<div class="line">
		<div class="who">
			<span class="top">
				<h4 class="ename" tabindex="-1" data-detail-start={viewport.phone || undefined}>{name}</h4>
				{#if meta}{@render meta()}{/if}
				{#if sub && sub !== name}<span class="facts">{sub}</span>{/if}
			</span>
		</div>
		<div class="actions">
			{#if busy}<Spinner label={t("처리 중")} />{/if}
			{#if control}{@render control()}{/if}
		</div>
	</div>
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
	.line { display: flex; align-items: center; gap: 12px; }
	/* spinner and switch share one row, vertically centred on the name block like the list rows */
	.actions { flex: none; display: flex; align-items: center; gap: 8px; }
	.who { display: flex; flex-direction: column; min-width: 0; line-height: 1.35; flex: 1; gap: 4px; }
	.top { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 8px; min-width: 0; }
	h4 { margin: 0; font-size: var(--fs-lg); font-weight: 600; overflow-wrap: anywhere; }
	@media (max-width: 760px) {
		.line { padding: 12px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--bg-elev); }
	}
</style>
