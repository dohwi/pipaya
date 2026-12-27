<script lang="ts">
	import PipayaMark from "../ui/PipayaMark.svelte";
	import { t } from "../../lib/i18n";
</script>

<!-- Keep the eventual image's footprint. The status is readable even with motion turned off. -->
<div class="painting" role="status">
	<span class="mark" aria-hidden="true"><PipayaMark tone="color" size={48} /></span>
	{t("이미지를 만드는 중…")}
</div>

<style>
	.painting {
		width: min(100%, 320px);
		aspect-ratio: 1;
		display: grid;
		align-content: center;
		justify-items: center;
		gap: 12px;
		padding: 12px;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: var(--bg-elev);
		color: var(--text-dim);
		font-size: var(--fs-sm);
		line-height: 20px;
		text-align: center;
		overflow-wrap: anywhere;
	}
	@media (prefers-reduced-motion: no-preference) {
		:global(html:not([data-reduced-motion="true"])) .mark {
			animation: breathe 2.4s ease-in-out infinite alternate;
		}
	}
	@keyframes breathe {
		to { opacity: 0.6; }
	}
</style>
