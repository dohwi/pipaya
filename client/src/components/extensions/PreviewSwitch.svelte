<script lang="ts">
	import { extensionUpdates } from "../../lib/extension-updates.svelte";
	import { t } from "../../lib/i18n";
	import SettingRow from "../ui/SettingRow.svelte";
	import Switch from "../ui/Switch.svelte";

	/**
	 * Opt in to preview releases of one extension, on this device. Shown only while there is a preview or the choice is on.
	 *  compact   one quiet line for a marketplace card; otherwise a settings row with a hint, for the extension's page
	 */
	let { id, kind, name, disabled, compact = false }: { id: string; kind: "client" | "server"; name: string; disabled: boolean; compact?: boolean } = $props();
	const checked = $derived(extensionUpdates.isOpted(kind, id));
	const preview = $derived(extensionUpdates.catalog?.previews?.find(e => e.id === id && e.kind === kind));
</script>

{#snippet control()}
	<Switch {checked} {disabled} label={t("{name} 프리뷰 버전 사용", { name })} onchange={(on) => extensionUpdates.setPreview(kind, id, on)} />
{/snippet}

{#if preview || checked}
	{#if compact}
		<div class="preview">
			<span>{preview ? t("프리뷰 버전 사용 · v{version}", { version: preview.version }) : t("프리뷰 버전 사용 · 현재 없음")}</span>
			{@render control()}
		</div>
	{:else}
		<SettingRow label={t("프리뷰 버전 사용")} hint={preview ? t("최신 프리뷰는 v{version}입니다. 이 기기에만 적용됩니다.", { version: preview.version }) : t("현재 프리뷰가 없습니다. 이 기기에만 적용됩니다.")}>
			{@render control()}
		</SettingRow>
	{/if}
{/if}

<style>
	.preview { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: var(--fs-xs); line-height: 16px; color: var(--text-dim); }
	.preview span { min-width: 0; overflow-wrap: anywhere; }
</style>
