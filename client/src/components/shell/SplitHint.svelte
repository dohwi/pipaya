<script lang="ts">
	import { msg, t } from "../../lib/i18n";
	import type { Zone } from "../../lib/layout";

	let { zone }: { zone: Zone } = $props();
	const LABEL: Record<Zone, string> = { left: msg("왼쪽에 놓기"), right: msg("오른쪽에 놓기"), top: msg("위에 놓기"), bottom: msg("아래에 놓기") };
</script>

<div class="zone {zone}"><span>{t(LABEL[zone])}</span></div>

<style>
	.zone {
		position: absolute;
		z-index: calc(var(--z-droplayer) + 2);
		display: grid;
		place-items: center;
		background: var(--accent-soft);
		border: 2px solid var(--accent);
		border-radius: var(--radius-sm);
		pointer-events: none;
		transition: inset var(--motion-fast) var(--ease-std), opacity var(--motion-fast) var(--ease-std);
	}
	.zone span {
		padding: 4px 8px;
		border-radius: var(--radius-pill);
		background: var(--bg);
		border: 1px solid var(--border-strong);
		font-size: var(--fs-xs);
		font-weight: 600;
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
