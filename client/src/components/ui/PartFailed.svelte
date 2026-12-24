<script lang="ts">
	import Notice from "./Notice.svelte";
	import { copyText } from "../../lib/clipboard";
	import { crashReport } from "../../lib/crash-report";
	import { t } from "../../lib/i18n";
	import { escapeShouldStop, OVERLAY_SELECTOR } from "../../lib/keys";

	/**
	 * What stands in for one part of the window that failed, while the rest keeps working.
	 *
	 *  onretry   draws the part again. Left out when its code could not be fetched (offline, or the app was updated since):
	 *            Chromium remembers a failed import until the page is reloaded, so a reload is offered instead
	 *  floating  the part was a dialog with no place in the page: a strip at the bottom instead of a box in the flow
	 */
	let { error, onretry, onclose, floating = false, hidden = false }: {
		error: unknown;
		onretry?: () => void;
		onclose?: () => void;
		floating?: boolean;
		hidden?: boolean;
	} = $props();

	const at = Date.now();
	let copied = $state<"" | "ok" | "fail">("");
	async function copy() {
		copied = (await copyText(crashReport(error, { at, url: location.href, userAgent: navigator.userAgent }))) ? "ok" : "fail";
	}
	/** Esc puts the strip away. Only the Esc that would otherwise stop the agent: menus, other fields and the terminal keep theirs. */
	function esc(e: KeyboardEvent) {
		if (hidden || !floating || !onclose || e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
		const overlayOpen = !!document.querySelector(`${OVERLAY_SELECTOR}, [role=listbox]`);
		if (!escapeShouldStop({ busy: true, overlayOpen, target: e.target as HTMLElement | null })) return;
		e.preventDefault();
		onclose();
	}
</script>

<!-- capture: the window's own shortcut handler was added first and would see the key before this one -->
<svelte:window onkeydowncapture={esc} />

<div class="part-failed" class:floating style:display={hidden ? "none" : undefined}>
	<Notice tone="danger">
		{onretry ? t("화면 일부를 표시하지 못했습니다") : t("화면 일부를 불러오지 못했습니다")}
		<div class="actions">
			{#if onretry}<button type="button" onclick={onretry}>{t("다시 시도")}</button>
			{:else}<button type="button" onclick={() => location.reload()}>{t("새로고침")}</button>{/if}
			<button type="button" onclick={copy}>{copied === "ok" ? t("복사됨") : copied === "fail" ? t("복사하지 못했습니다") : t("오류 정보 복사")}</button>
			{#if onclose}<button type="button" onclick={onclose}>{t("닫기")}</button>{/if}
		</div>
	</Notice>
</div>

<style>
	.part-failed { padding: 12px 16px; }
	.floating {
		position: fixed;
		inset-inline: 0;
		bottom: var(--sab, 0px);
		z-index: var(--z-toast);
		width: fit-content;
		max-width: 100%;
		margin-inline: auto;
	}
	/* the notice's tint is see-through: over the page it needs a solid base */
	.floating > :global(.notice) { background: color-mix(in srgb, var(--danger) 14%, var(--bg)); }
	.actions { display: flex; flex-wrap: wrap; gap: 4px 16px; }
	button { min-height: 24px; color: inherit; font: inherit; text-decoration: underline; cursor: pointer; }
</style>
