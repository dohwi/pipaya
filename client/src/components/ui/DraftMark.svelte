<script lang="ts">
	/**
	 * Draft/composing indicator: a dashed speech bubble centred on (12, 12) in a
	 * 24×24 viewBox — reads cleanly at 12–14px as an unsent message draft without
	 * looking like an edit action or colliding with the row's "⋯" menu icon.
	 */
</script>

<svg class="draft-ic" viewBox="0 0 24 24" aria-hidden="true">
	<path d="M20.5 12a8 8 0 0 1-11.6 7.1L3.5 20l1-4.6A8 8 0 1 1 20.5 12z" stroke-dasharray="3.2 2.6" />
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
</style>
