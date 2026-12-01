<script lang="ts">
	/**
	 * Draft/composing indicator: a speech bubble with three gently pulsing dots,
	 * centred on (12, 12) in a 24×24 viewBox so it aligns cleanly beside text and
	 * never reads as an edit button or collides with the row's "⋯" menu icon.
	 */
</script>

<svg class="draft-ic" viewBox="0 0 24 24" aria-hidden="true">
	<path d="M20.5 12a8 8 0 0 1-11.6 7.1L3.5 20l1-4.6A8 8 0 1 1 20.5 12z" />
	<circle class="dot d1" cx="9" cy="12" r="1.3" />
	<circle class="dot d2" cx="12.5" cy="12" r="1.3" />
	<circle class="dot d3" cx="16" cy="12" r="1.3" />
</svg>

<style>
	:where(.draft-ic) {
		display: block;
		width: 1em;
		height: 1em;
		flex: none;
		stroke: currentColor;
		fill: none;
		stroke-width: 1.9;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
	.dot {
		fill: currentColor;
		stroke: none;
		animation: draft-dot 2.1s ease-in-out infinite;
	}
	.d1 {
		animation-delay: 0s;
	}
	.d2 {
		animation-delay: 0.28s;
	}
	.d3 {
		animation-delay: 0.56s;
	}
	@keyframes draft-dot {
		0%, 100% {
			opacity: 0.3;
		}
		35% {
			opacity: 1;
		}
		70% {
			opacity: 0.3;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.dot {
			animation: none;
			opacity: 1;
		}
	}
</style>
