<script lang="ts">
	import { t } from "../../../lib/i18n";
	import { app } from "../../../lib/store.svelte";
	import { foldAllSidebar } from "../../../lib/actions";
	import Icon from "../../ui/Icon.svelte";

	/**
	 * A server header's "collapse all / expand all": folds or unfolds that server's projects, folders and split tabs. It is a
	 * `.dirnew` (same look and hover as the list button and "+" beside it), on the column left of the list button (x 216),
	 * hidden while the server is folded or holds nothing to fold.
	 */
	let { serverId }: { serverId: string } = $props();

	const s = $derived(app.sidebarFoldSummary(serverId));
</script>

{#if s.hasFoldable}
	<button
		class="dirnew foldall tap"
		onclick={() => foldAllSidebar(s.anyExpanded, serverId)}
		aria-label={s.anyExpanded ? t("모두 접기") : t("모두 펼치기")}
		data-tip={s.anyExpanded ? t("모두 접기") : t("모두 펼치기")}
	><Icon name={s.anyExpanded ? "chevrons-down-up" : "chevrons-up-down"} /></button>
{/if}

<style>
	/* flush against the list button beside it: 20px buttons, centres 20px apart (x 216, 236, 256) */
	:global(:where(.side) .srvhead.folded .foldall) {
		display: none;
	}
	@media (pointer: coarse) {
		/* touch: 20 wide x the row high, shifted 8px left so it ends where the list button's box starts (x 218): the boxes touch, never overlap */
		:global(:where(.side) .dirnew.foldall.tap::after) {
			width: 20px;
			height: 40px;
			transform: translate(calc(-50% - 8px), -50%);
		}
	}
</style>
