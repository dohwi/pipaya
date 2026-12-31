<script lang="ts">
	import { untrack } from "svelte";

	let { enter, reduced }: { enter: boolean; reduced: boolean } = $props();
	// Sample the one-render hint once. Changing motion preferences must never restart a tab.
	let entering = $state(untrack(() => enter && !reduced));
	function playOnce(node: HTMLElement) {
		// Hidden by the keyboard or a short pane? Don't start later when it becomes visible.
		const finish = () => { entering = false; };
		const settle = node.getAnimations()[0];
		if (settle) void settle.finished.then(finish, finish);
		else finish();
	}

	// The top 256px of each grove sheet hold nine sprites above the bare dunes.
	// [sprite x, width, height, wide x/y, narrow x/y, beat]. All trees root 6px above the crop bottom.
	const trees = [
		[102, 196, 246, 72, 329, 63, 301, 0],
		[828, 196, 246, 1742, 335, 904, 306, 0],
		[402, 100, 110, 257, 427, 241, 402, 1],
		[606, 118, 140, 1636, 406, 803, 380, 1],
		[0, 100, 110, 7, 444, 4, 419, 2],
		[504, 100, 110, 1562, 426, 732, 400, 2],
		[1026, 100, 110, 1894, 446, 1049, 418, 2],
		[300, 100, 110, 211, 480, 198, 451, 2],
		[726, 100, 110, 1694, 484, 858, 456, 2],
	] as const;

	// Fixed positions prevent a new constellation flashing on every session switch.
	const stars = [
		[4, 53, 1], [9, 22, 1.5], [12, 86, 1], [17, 48, 2], [21, 32, 1], [24, 66, 1.5],
		[29, 12, 1], [34, 44, 1], [40, 28, 1.5], [51, 16, 1], [59, 32, 1], [66, 55, 2],
		[70, 22, 1], [73, 84, 1.5], [78, 67, 1], [81, 14, 1], [91, 31, 1], [95, 76, 1.5],
	];
</script>

<div class="dunes" class:still={reduced} aria-hidden="true">
	<div class="sky">
		{#each stars as [x, y, size] (x)}
			<span class="star" class:glint={size === 2} style:left="{x}%" style:top="{y}%" style:width="{size}px" style:height="{size}px"></span>
		{/each}
	</div>
	<div class="landscape" class:entering={entering && !reduced}>
		{#if entering && !reduced}
			<div class="grove" use:playOnce>
				{#each trees as [sx, w, h, x, y, nx, ny, beat] (sx)}
					<span class="tree" style:--sx={sx} style:--w={w} style:--h={h} style:--x={x} style:--y={y}
						style:--nx={nx} style:--ny={ny} style:--beat={beat}></span>
				{/each}
			</div>
		{/if}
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
		background: linear-gradient(#19203830, transparent);
	}
	.star {
		position: absolute;
		border-radius: 50%;
		background: #e1e6ff;
		opacity: 0.38;
	}
	.glint { animation: glint 4s ease-in-out infinite alternate; }
	.glint ~ .glint { animation-delay: -3s; }
	@keyframes glint { from { opacity: 0.2; } to { opacity: 0.56; } }
	:global(:root[data-theme="light"]) .sky {
		background: linear-gradient(#e9f1fa42, transparent);
	}
	:global(:root[data-theme="light"]) .sky > span { display: none; }
	:global(:root[data-theme="light"]) .sky::before,
	:global(:root[data-theme="light"]) .sky::after {
		content: "";
		position: absolute;
		width: clamp(104px, 18cqw, 215px);
		aspect-ratio: 1254 / 403;
		background: url("./cloud.webp") center / contain no-repeat;
		opacity: 0.19;
		mask-image: linear-gradient(black 30%, transparent 98%);
		left: 9%;
		top: 24%;
		animation: breeze 32s ease-in-out infinite alternate;
	}
	:global(:root[data-theme="light"]) .sky::after {
		background-image: url("./wisp.webp");
		aspect-ratio: 1254 / 278;
		width: clamp(86px, 14cqw, 165px);
		opacity: 0.15;
		left: auto;
		right: 10%;
		top: 51%;
		animation-delay: -19s;
	}
	@keyframes breeze { to { translate: 9px 0; } }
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
	/* Crossfade to the unchanged painting (including its shadows) as the last beat settles. */
	.entering { animation: dawn 220ms ease-in-out backwards; }
	@keyframes dawn { from { opacity: 0; } }
	.grove {
		--sheet: url("./dunes-night-grove.webp");
		--width: 2000;
		--height: 667;
		position: absolute;
		inset: 0;
		background: var(--sheet) center bottom / 100% calc(100% + 25600% / var(--height)) no-repeat;
		animation: settle 160ms ease-in-out 459ms forwards;
	}
	:global(:root[data-theme="light"]) .grove { --sheet: url("./dunes-day-grove.webp"); }
	@keyframes settle { to { opacity: 0; } }
	.tree {
		position: absolute;
		left: calc(100% * var(--x) / var(--width));
		top: calc(100% * var(--y) / var(--height));
		width: calc(100% * var(--w) / var(--width));
		height: calc(100% * var(--h) / var(--height));
		background-image: var(--sheet);
		background-size: calc(100% * var(--width) / var(--w)) calc(100% * (var(--height) + 256) / var(--h));
		background-position: calc(100% * var(--sx) / (var(--width) - var(--w))) calc(100% * (250 - var(--h)) / (var(--height) + 256 - var(--h)));
		transform-origin: center calc(100% - 600% / var(--h));
		animation: sprout 310ms ease-in-out calc(95ms + var(--beat) * 107ms) backwards;
	}
	@keyframes sprout {
		0% { opacity: 0; transform: scale(.18, .03); }
		21% { opacity: 1; }
		52% { transform: scale(.94, 1.095); }
		76% { transform: scale(1.05, .976); }
		100% { transform: none; }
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
		.grove { --sheet: url("./dunes-night-narrow-grove.webp"); --width: 1152; --height: 634; }
		:global(:root[data-theme="light"]) .grove { --sheet: url("./dunes-day-narrow-grove.webp"); }
		.tree { left: calc(100% * var(--nx) / var(--width)); top: calc(100% * var(--ny) / var(--height)); }
		.firefly { left: 22%; }
		.firefly + .firefly { left: 77%; }
		:global(:root[data-theme="light"]) .landscape {
			background-image: url("./dunes-day-narrow.webp");
		}
	}
	@container (max-height: 500px) { .landscape { display: none; } }
	:global(.pane.kb) .dunes { display: none; }
</style>
