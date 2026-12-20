<script lang="ts">
	let { reduced }: { reduced: boolean } = $props();
</script>

<div class="dunes" class:still={reduced} aria-hidden="true">
	<div class="landscape">
		<span class="firefly"></span>
		<span class="firefly"></span>
	</div>
</div>

<style>
	.dunes {
		position: absolute;
		inset: 0;
		z-index: -1;
		pointer-events: none;
		container-type: size;
		overflow: hidden;
	}
	.landscape {
		position: absolute;
		bottom: 0;
		width: 100%;
		height: min(33.35cqw, 48cqh);
		background: url("./dunes-night.webp") center bottom / 100% 100% no-repeat;
		mask-image: linear-gradient(transparent, #0002 18%, #000b 43%, black 56%);
	}
	:global(:root[data-theme="light"]) .landscape {
		background-image: url("./dunes-day.webp");
	}
	.firefly {
		position: absolute;
		left: 12%;
		bottom: 36%;
		width: 2px;
		height: 2px;
		border-radius: 50%;
		background: #fff2bc;
		animation: drift 7s ease-in-out infinite alternate;
	}
	.firefly + .firefly { left: 89%; bottom: 29%; animation-delay: -5s; }
	@keyframes drift {
		from { opacity: 0.15; }
		to { opacity: 0.95; transform: translate(7px, -12px); }
	}
	.still .firefly { animation: none; }
	:global(:root[data-theme="light"]) .firefly { display: none; }
	/* Narrow artwork brings both groves into frame without squeezing the trees. */
	@container (max-width: 520px) {
		.landscape {
			background-image: url("./dunes-night-narrow.webp");
			height: min(55cqw, 44cqh);
			mask-image: linear-gradient(transparent, #0009 32%, black 52%);
		}
		.landscape::before {
			content: "";
			position: absolute;
			inset: 0;
			background: radial-gradient(circle at 68% 41%, #ffe7b2 0 7px, transparent 7.6px);
			mask-image: radial-gradient(circle at calc(68% + 3px) calc(41% - 3px), transparent 6.5px, black 7px);
		}
		.firefly { left: 22%; }
		.firefly + .firefly { left: 77%; }
		:global(:root[data-theme="light"]) .landscape {
			background-image: url("./dunes-day-narrow.webp");
		}
		:global(:root[data-theme="light"]) .landscape::before { content: none; }
	}
	@container (max-height: 500px) { .landscape { display: none; } }
	:global(.pane.kb) .dunes { display: none; }
</style>
