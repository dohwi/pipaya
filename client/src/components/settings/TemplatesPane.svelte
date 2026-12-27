<script lang="ts">
	import TemplatesPanel from "../agent/TemplatesPanel.svelte";
	import { t } from "../../lib/i18n";

	let { serverId }: { serverId: string } = $props();
</script>

<section>
	<span class="section-label sr-only">{t("프롬프트 템플릿")}</span>
	<TemplatesPanel {serverId} bare />
</section>
