<script lang="ts">
	import { app } from "../../../lib/store.svelte";
	import { t } from "../../../lib/i18n";
	import { getSidebarCtx } from "../../../lib/sidebar-ctx";
	import Icon from "../../ui/Icon.svelte";

	/** The chevron before a row that has others under it: a split tab, or a conversation with the ones it made. */
	let { foldKey }: { foldKey: string } = $props();
	const sb = getSidebarCtx();
	const folded = $derived(sb.isFolded(foldKey));
</script>

<button class="gfold" onclick={() => app.sidebar.toggleFolded(foldKey)} aria-expanded={!folded} aria-label={folded ? t("펼치기") : t("접기")} data-tip={folded ? t("펼치기") : t("접기")}>
	<span class="chev" class:folded><Icon name="chevron-down" /></span>
</button>

<style>
	.gfold {
		flex: none;
		display: grid;
		place-items: center;
		width: 14px;
		height: 24px;
		margin-left: 20px; /* 21px row start + 20px + half a 14px chevron centres on the folder icon at x 48 */
		border-radius: var(--radius-xs);
	}
	/* the toggle stays 14px wide (that width is what puts its chevron on the folder icon's column); on touch its hit area grows
	   to 32x40 around it with an invisible ::after, so a finger does not have to land on a 14px strip. It reaches 9px into the
	   lead icon's side, which is not a control of its own (the row's open button lies under both). */
	@media (pointer: coarse) {
		.gfold {
			position: relative;
		}
		.gfold::after {
			content: "";
			position: absolute;
			left: 50%;
			top: 50%;
			width: 32px;
			height: 40px;
			translate: -50% -50%;
		}
	}
	@media (hover: hover) {
		:global(:where(.side) .gfold[data-hovered] .chev svg) {
			stroke: var(--text);
		}
	}
</style>
