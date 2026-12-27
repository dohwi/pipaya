<script lang="ts">
	import { t } from "../../lib/i18n";
	import { permissionLabels } from "../../lib/extensions/labels";
	import type { ExtensionPackage } from "../../lib/extensions/schema";
	import Notice from "../ui/Notice.svelte";

	/** What a package asks for, in the sentences the consent dialog and the extension's detail page both show. */
	let { pkg, raised = false }: { pkg: ExtensionPackage; raised?: boolean } = $props();
</script>

<!-- Even on a short screen the risk must be visible before a long permission list. -->
{#if pkg.manifest.permissions.includes("ui-components")}
	<Notice tone="danger" size="sm" {raised}>{t("격리 없이 앱 안에서 직접 실행되어 대화와 서버 토큰을 포함한 모든 데이터에 접근합니다. 신뢰하는 패키지만 켜세요.")}</Notice>
{:else if pkg.manifest.permissions.includes("server-api")}
	<Notice tone="danger" size="sm" {raised}>{t("격리된 환경에서 실행되지만 서버 API를 사용자 권한으로 호출해 대화를 읽고 설정을 바꿀 수 있습니다. 신뢰하는 패키지만 켜세요.")}</Notice>
{:else}
	<Notice tone="warn" size="sm" {raised}>{t("격리된 환경에서 실행되지만 안전과 자원 사용은 보장되지 않습니다. 신뢰하는 패키지만 켜세요.")}</Notice>
{/if}
{#if pkg.manifest.permissions.length}
	<ul class="permissions">
		{#each pkg.manifest.permissions as permission (permission)}
			<li>{t(permissionLabels[permission])}</li>
		{/each}
	</ul>
{:else}
	<p class="hint">{t("요청한 추가 권한이 없습니다.")}</p>
{/if}
<p class="hint">{t("확장은 자신의 설정을 읽을 수 있습니다.")}</p>

<style>
	.hint { margin: 0; overflow-wrap: anywhere; }
	.permissions { list-style: none; margin: 0; padding: 8px 12px; display: flex; flex-direction: column; gap: 8px; border-radius: var(--radius-sm); background: var(--bg-code); font-size: var(--fs-sm); color: var(--text-dim); }
	/* A request, not an approval. Centre the neutral dot on the first line. */
	.permissions li { display: flex; align-items: flex-start; gap: 8px; line-height: 20px; overflow-wrap: anywhere; }
	.permissions li::before { content: ""; flex: none; width: 4px; height: 4px; margin-top: 8px; border-radius: 50%; background: var(--text-faint); }
</style>
