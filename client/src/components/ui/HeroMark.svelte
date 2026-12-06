<script lang="ts" module>
	/** A press on the mark: squash, spring up with a lean, settle (the tree's trunk stays planted: origin at its foot). */
	const BOING: Keyframe[] = [
		{ transform: "none" },
		{ transform: "scale(1.06, 0.9)", offset: 0.14 },
		{ transform: "scale(0.96, 1.06) rotate(-4deg)", offset: 0.32 },
		{ transform: "scale(1.02, 0.98) rotate(3deg)", offset: 0.52 },
		{ transform: "rotate(-1.5deg)", offset: 0.72 },
		{ transform: "none" },
	];
	const BOING_MS = 900;
</script>

<script lang="ts">
	import PipayaMark from "./PipayaMark.svelte";
	import { app } from "../../lib/store.svelte";

	/**
	 * The colour mark of the empty screens (EmptyHero, Welcome). It sways a few times when it appears, then rests (no
	 * endless idle animation), and springs when pressed. Both are off with reduced motion. The caller wraps it in its
	 * `data-logo-frame`, outside any extension part (lib/pipaya-logo.ts).
	 */
	let { size = 56 }: { size?: number } = $props();
	let el: HTMLElement | undefined = $state();
	let boing: Animation | undefined;

	function poke(e: PointerEvent) {
		if (e.button !== 0 || !el || app.prefs.isReducedMotion) return;
		boing?.cancel(); // a second press restarts the spring instead of stacking on it
		boing = el.animate(BOING, { duration: BOING_MS, easing: "cubic-bezier(0.3, 0.6, 0.3, 1)" });
	}
</script>

<!-- decoration (the frame around it is aria-hidden): the spring is a pointer-only flourish with nothing to announce or reach by keyboard -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<span class="mark" bind:this={el} onpointerdown={poke}><PipayaMark tone="color" {size} /></span>

<style>
	.mark {
		display: block;
		pointer-events: auto; /* the empty screens let clicks through around it */
		transform-origin: 50% 100%;
		-webkit-tap-highlight-color: transparent;
		animation:
			pop var(--motion-slow) var(--ease) both,
			sway 4800ms ease-in-out 400ms 3;
	}
	@keyframes pop {
		from {
			opacity: 0;
			transform: scale(0.92);
		}
	}
	@keyframes sway {
		50% {
			transform: rotate(1.6deg);
		}
	}
</style>
