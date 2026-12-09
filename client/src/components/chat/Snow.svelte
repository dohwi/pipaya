<script lang="ts">
	import { snowField } from "../../lib/seasonal";

	/** Winter scene behind the empty chat screen: falling snow, a drift along the bottom and a snowman.
	 * Purely decorative: no pointer events, hidden from assistive tech. */
	const flakes = snowField(90, 1225);
</script>

<div class="winter" aria-hidden="true">
	{#each flakes as f, i (i)}
		<span
			class="flake"
			style:left="{f.x}%"
			style:width="{f.size}px"
			style:height="{f.size}px"
			style:opacity={f.opacity}
			style:filter={f.blur ? `blur(${f.blur}px)` : undefined}
			style:--drift="{f.drift}px"
			style:animation-duration="{f.duration}s"
			style:animation-delay="{f.delay}s"
		></span>
	{/each}

	<svg class="drift" viewBox="0 0 1200 60" preserveAspectRatio="none">
		<defs>
			<linearGradient id="winter-drift" x1="0" y1="0" x2="0" y2="1">
				<stop offset="0" stop-color="var(--snow-hi)" />
				<stop offset="1" stop-color="var(--snow-lo)" />
			</linearGradient>
		</defs>
		<path
			d="M0 38 C 90 22 170 30 260 34 S 430 18 540 28 S 720 40 820 30 S 1000 12 1090 24 S 1170 30 1200 26 V 60 H 0 Z"
			fill="url(#winter-drift)"
		/>
	</svg>

	<svg class="snowman" viewBox="0 0 120 150">
		<defs>
			<radialGradient id="winter-ball" cx="0.38" cy="0.32" r="0.75">
				<stop offset="0" stop-color="var(--snow-hi)" />
				<stop offset="1" stop-color="var(--snow-lo)" />
			</radialGradient>
		</defs>
		<!-- arms -->
		<g stroke="#6b4a32" stroke-width="2.5" stroke-linecap="round" fill="none">
			<path d="M38 74 L14 58 M22 63 L16 52" />
			<path d="M82 74 L104 56 M97 61 L104 50" />
		</g>
		<!-- body and head -->
		<ellipse cx="60" cy="146" rx="40" ry="4" fill="var(--snow-shadow)" />
		<circle cx="60" cy="112" r="34" fill="url(#winter-ball)" />
		<circle cx="60" cy="68" r="24" fill="url(#winter-ball)" />
		<circle cx="60" cy="34" r="17" fill="url(#winter-ball)" />
		<!-- buttons -->
		<g fill="#2a2a2e">
			<circle cx="60" cy="60" r="2.2" />
			<circle cx="60" cy="70" r="2.2" />
			<circle cx="60" cy="80" r="2.2" />
		</g>
		<!-- scarf -->
		<path d="M42 47 Q60 56 78 47 L78 53 Q60 62 42 53 Z" fill="#c8102e" />
		<path d="M70 52 L74 70 L66 70 L64 54 Z" fill="#a50d26" />
		<!-- face -->
		<g fill="#2a2a2e">
			<circle cx="54" cy="30" r="2" />
			<circle cx="66" cy="30" r="2" />
			<circle cx="52" cy="39" r="1.2" />
			<circle cx="56" cy="41.5" r="1.2" />
			<circle cx="60" cy="42.3" r="1.2" />
			<circle cx="64" cy="41.5" r="1.2" />
			<circle cx="68" cy="39" r="1.2" />
		</g>
		<path d="M60 34 L76 37 L60 37.5 Z" fill="#f08a24" />
		<!-- hat -->
		<rect x="42" y="18" width="36" height="4" rx="2" fill="#26262b" />
		<rect x="48" y="0" width="24" height="20" rx="2" fill="#26262b" />
		<rect x="48" y="13" width="24" height="4" fill="#c8102e" />
	</svg>
</div>

<style>
	.winter {
		--flake: #ffffff;
		--snow-hi: #f4f7fb;
		--snow-lo: #b9c6d6;
		--snow-shadow: rgba(0, 0, 0, 0.35);
		position: absolute;
		inset: 0;
		z-index: -1; /* the pane isolates: above its background, below the greeting and the composer */
		overflow: hidden;
		pointer-events: none;
	}
	:global(:root[data-theme="light"]) .winter {
		--flake: #a9bbd1; /* white disappears on the light background: a cold blue-grey instead */
		--snow-hi: #ffffff;
		--snow-lo: #c9d5e4;
		--snow-shadow: rgba(60, 80, 110, 0.18);
	}
	.flake {
		position: absolute;
		top: -12px; /* starts just above the pane edge (largest flake is 7px, blurred) */
		border-radius: 50%;
		background: var(--flake);
		animation: fall linear infinite;
		will-change: transform;
	}
	@keyframes fall {
		0% { transform: translate3d(0, 0, 0); }
		25% { transform: translate3d(var(--drift), calc(var(--dvh) / 4), 0); }
		50% { transform: translate3d(0, calc(var(--dvh) / 2), 0); }
		75% { transform: translate3d(calc(var(--drift) * -1), calc(var(--dvh) * 0.75), 0); }
		100% { transform: translate3d(0, calc(var(--dvh) + 24px), 0); }
	}
	.drift {
		position: absolute;
		left: 0;
		bottom: 0;
		width: 100%;
		height: 56px;
		opacity: 0.9;
	}
	.snowman {
		position: absolute;
		right: max(24px, 8%);
		bottom: 18px; /* sits in the drift, not on the pane edge */
		width: 128px;
		height: 160px;
		transform-origin: 50% 100%;
		animation: wobble 6s ease-in-out infinite;
	}
	@keyframes wobble {
		0%, 100% { transform: rotate(-1.5deg); }
		50% { transform: rotate(1.5deg); }
	}
	@container (max-width: 560px) {
		.snowman { width: 64px; height: 80px; right: 16px; bottom: 16px; }
		.drift { height: 36px; }
	}
	/* short panes: the composer gets close to the bottom, keep only the snow */
	@media (max-height: 640px) {
		.snowman, .drift { display: none; }
	}
	/* reduced motion: the still scene stays, the falling stops */
	@media (prefers-reduced-motion: reduce) {
		.flake { display: none; }
		.snowman { animation: none; }
	}
	:global(html[data-reduced-motion="true"]) .flake { display: none; }
	:global(html[data-reduced-motion="true"]) .snowman { animation: none; }
</style>
