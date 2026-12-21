<script lang="ts">
	import { extensionUpdates } from "../../lib/extension-updates.svelte";
	import { t } from "../../lib/i18n";
	import Switch from "../ui/Switch.svelte";

	let { id, kind, name, disabled }: { id: string; kind: "client" | "server"; name: string; disabled: boolean } = $props();
	const checked = $derived(extensionUpdates.isOpted(kind, id));
	const preview = $derived(extensionUpdates.catalog?.previews?.find(e => e.id === id && e.kind === kind));
</script>

{#if preview || checked}
	<div class="preview">
		<Switch {checked} {disabled} label={t("{name} 프리뷰 버전 사용", { name })} onchange={(on) => extensionUpdates.setPreview(kind, id, on)} />
		<span>{preview ? t("프리뷰 버전 사용 · v{version}", { version: preview.version }) : t("프리뷰 버전 사용 · 현재 없음")}</span>
	</div>
{/if}

<style>
	.preview { display: flex; align-items: center; gap: 8px; min-height: 28px; font-size: var(--fs-xs); color: var(--text-dim); overflow-wrap: anywhere; }
</style>
