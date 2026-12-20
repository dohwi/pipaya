<script lang="ts">
	let { reduced }: { reduced: boolean } = $props();

	// Fixed positions prevent a new constellation flashing on every session switch.
	const stars = [
		[4, 53, 1], [9, 22, 1.5], [12, 86, 1], [17, 48, 2], [21, 32, 1], [24, 66, 1.5],
		[29, 12, 1], [34, 44, 1], [40, 28, 1.5], [51, 16, 1], [59, 32, 1], [66, 55, 2],
		[70, 22, 1], [73, 84, 1.5], [78, 67, 1], [81, 14, 1], [91, 31, 1], [95, 76, 1.5],
	];
</script>

<div class="dunes" class:still={reduced} aria-hidden="true">
	<div class="sky">
		<span class="moon"></span>
		{#each stars as [x, y, size] (x)}
			<span class="star" class:glint={size === 2} style:left="{x}%" style:top="{y}%" style:width="{size}px" style:height="{size}px"></span>
		{/each}
	</div>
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
	/* Keep the middle clear of the greeting, including in short split panes. */
	.sky {
		position: absolute;
		inset: 0 0 auto;
		height: min(27cqh, calc(50cqh - 178px));
		background: linear-gradient(#19203855, transparent);
	}
	.moon {
		position: absolute;
		top: 44%;
		right: 14%;
		translate: 50% -50%;
		width: clamp(35px, 4.8cqw, 58px);
		aspect-ratio: 1;
		background: url("./moon.webp") center / contain no-repeat;
	}
	.moon::before {
		content: "";
		position: absolute;
		inset: -110%;
		background: radial-gradient(circle, #ffcd8014, transparent 68%);
	}
	.star {
		position: absolute;
		border-radius: 50%;
		background: #e1e6ff;
		opacity: 0.5;
	}
	.glint { animation: glint 4s ease-in-out infinite alternate; }
	.glint ~ .glint { animation-delay: -3s; }
	@keyframes glint { from { opacity: 0.26; } to { opacity: 0.85; } }
	:global(:root[data-theme="light"]) .sky {
		background: linear-gradient(#e9f1fa99, transparent);
	}
	:global(:root[data-theme="light"]) .sky > span { display: none; }
	:global(:root[data-theme="light"]) .sky::before,
	:global(:root[data-theme="light"]) .sky::after {
		content: "";
		position: absolute;
		width: clamp(104px, 18cqw, 215px);
		aspect-ratio: 1254 / 403;
		background: url("./cloud.webp") center / contain no-repeat;
		opacity: 0.58;
		left: 9%;
		top: 24%;
		animation: breeze 32s ease-in-out infinite alternate;
	}
	:global(:root[data-theme="light"]) .sky::after {
		background-image: url("./wisp.webp");
		aspect-ratio: 1254 / 278;
		width: clamp(86px, 14cqw, 165px);
		opacity: 0.42;
		left: auto;
		right: 10%;
		top: 51%;
		animation-delay: -19s;
	}
	@keyframes breeze { to { translate: 15px 0; } }
	.still .glint, :global(:root[data-theme="light"]) .still .sky::before,
	:global(:root[data-theme="light"]) .still .sky::after { animation: none; }
	@container (max-height: 560px) { .sky { display: none; } }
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
		.firefly { left: 22%; }
		.firefly + .firefly { left: 77%; }
		:global(:root[data-theme="light"]) .landscape {
			background-image: url("./dunes-day-narrow.webp");
		}
	}
	@container (max-height: 500px) { .landscape { display: none; } }
	:global(.pane.kb) .dunes { display: none; }
</style>
