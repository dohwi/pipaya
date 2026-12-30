<script lang="ts">
	import { msg, t } from "../../lib/i18n";
	import Icon, { type IconName } from "../ui/Icon.svelte";
	import type { Zone } from "../../lib/layout";

	let { zone }: { zone: Zone } = $props();
	const LABEL: Record<Zone, string> = { left: msg("왼쪽에 놓기"), right: msg("오른쪽에 놓기"), top: msg("위에 놓기"), bottom: msg("아래에 놓기") };
	const ARROW: Record<Zone, IconName> = { left: "arrow-left", right: "arrow-right", top: "arrow-up", bottom: "arrow-down" };
</script>

<div class="zone {zone}"><span><Icon name={ARROW[zone]} />{t(LABEL[zone])}</span></div>

<style>
	.zone {
		position: absolute;
		z-index: calc(var(--z-droplayer) + 2);
		display: grid;
		place-items: center;
		background: var(--primary-soft);
		border: 2px solid var(--primary);
		border-radius: var(--radius-sm);
		pointer-events: none;
		container-type: inline-size;
		overflow: hidden;
	}
	.zone span {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		padding: 8px 12px;
		border-radius: var(--radius-sm);
		background: var(--bg-elev);
		color: var(--primary);
		font-size: var(--fs-sm);
		line-height: 20px;
		font-weight: 600;
		text-align: center;
		overflow-wrap: anywhere;
	}
	.zone :global(svg) {
		width: 16px;
		height: 16px;
	}
	@container (max-width: 144px) {
		.zone span {
			flex-direction: column;
			padding: 4px;
			font-size: var(--fs-xs);
			line-height: 16px;
		}
	}
	.left {
		inset: 0 50% 0 0;
	}
	.right {
		inset: 0 0 0 50%;
	}
	.top {
		inset: 0 0 50% 0;
	}
	.bottom {
		inset: 50% 0 0 0;
	}
</style>
