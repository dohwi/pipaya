<script lang="ts">
	import { msg, t } from "../../lib/i18n";
	import { followUps } from "../../lib/composer/follow-ups.svelte";
	import { chord } from "../../lib/chord.svelte";
	import { ACTIONS, chordOptions, recordingCombo, recordingLabel } from "../../lib/keys";
	import { fadeIn, fadeOut } from "../../lib/motion";
	import { dragScroll } from "../../lib/drag-scroll";
	import { holdChord } from "../../lib/actions";
	import { hFadeEdges, wheelToHorizontal } from "../../lib/h-scroll";

	const prefix = $derived(chord.prefix);
	const next = $derived(prefix ? chordOptions(prefix, followUps.bindings) : []);
	const label = (id: string) => t(id === "focusArrows" ? msg("창 이동") : (ACTIONS.find((a) => a.id === id)?.label ?? id));
	const alone = $derived(prefix ? ACTIONS.find((a) => !a.fixed && !(a.id === "closeWindow" && chord.noClose) && followUps.bindings[a.id] === recordingCombo(prefix)) : undefined);

	let scroller = $state<HTMLElement>();
	let fadeStart = $state(false);
	let fadeEnd = $state(false);
	let resync: (() => void) | undefined;

	/** Tracks horizontal overflow edges for .next-wrap's fade overlays, like verticalFade does for the sidebar. */
	function hFade(node: HTMLElement) {
		let raf = 0;
		const sync = () => {
			raf = 0;
			const f = hFadeEdges(node.scrollLeft, node.scrollWidth, node.clientWidth);
			fadeStart = f.start;
			fadeEnd = f.end;
		};
		const schedule = () => {
			if (!raf) raf = requestAnimationFrame(sync);
		};
		resync = sync;
		node.addEventListener("scroll", schedule, { passive: true });
		const size = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
		size?.observe(node);
		const kids = typeof MutationObserver !== "undefined" ? new MutationObserver(schedule) : null;
		kids?.observe(node, { childList: true, subtree: true, characterData: true });
		sync();
		return {
			destroy() {
				if (raf) cancelAnimationFrame(raf);
				raf = 0;
				resync = undefined;
				node.removeEventListener("scroll", schedule);
				size?.disconnect();
				kids?.disconnect();
				fadeStart = false;
				fadeEnd = false;
			},
		};
	}

	// a new prefix (a 2-key chord chained into a 3-key one) lists different options: start from the left again
	$effect(() => {
		if (!prefix || !scroller) return;
		scroller.scrollLeft = 0;
		resync?.();
	});

	function onWheel(e: WheelEvent) {
		holdChord();
		if (!scroller || !wheelToHorizontal(e, scroller.scrollWidth, scroller.clientWidth)) return;
		scroller.scrollLeft += e.deltaY;
		e.preventDefault();
	}
</script>

{#if prefix}
	<div class="strip" data-part="chord-strip" role="status" aria-live="polite" onpointerdown={holdChord} onwheel={onWheel} in:fadeIn out:fadeOut>
		<kbd class="now">{recordingLabel(prefix)}</kbd>
		<span class="wait">{t("다음 키를 기다리는 중")}</span>
		<div class="next-wrap" data-fade-start={fadeStart ? "" : undefined} data-fade-end={fadeEnd ? "" : undefined}>
			<div class="next" bind:this={scroller} use:dragScroll use:hFade>
				{#each next as n (n.id)}
					<span class="opt"><kbd>{n.rest}</kbd>{label(n.id)}</span>
				{/each}
			</div>
		</div>
		<span class="keys">
			{#if alone}<span class="opt enter"><kbd>Enter</kbd>{label(alone.id)}</span>{/if}
			<span class="opt"><kbd>Esc</kbd>{t("취소")}</span>
		</span>
	</div>
{/if}

<style>
	.strip {
		position: fixed;
		left: 0;
		right: 0;
		bottom: 0;
		z-index: var(--z-toast);
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 8px 12px;
		padding: 8px 16px calc(8px + var(--sab));
		background: var(--accent);
		color: var(--accent-fg);
		font-size: var(--fs-xs);
		line-height: 16px;
		user-select: none;
		--fade-bg: var(--accent);
	}
	/* In the dark theme the accent is near white, which makes a glaring bar: use the raised dark surface instead. */
	:global(:root[data-theme="dark"]) .strip {
		--fade-bg: var(--bg-elev);
		background: var(--bg-elev);
		color: var(--text);
		border-top: 1px solid var(--border-strong);
	}
	:global(:root[data-theme="dark"]) .strip kbd {
		background: var(--bg-active);
		border: 1px solid var(--border-strong);
		color: var(--text);
	}
	:global(:root[data-theme="dark"]) .strip .now {
		color: var(--accent-hover);
	}
	/* the strip is dark in light mode: the key caps take its colours instead of the page's */
	kbd {
		padding: 4px 4px;
		border: 0;
		background: color-mix(in srgb, var(--accent-fg) 18%, transparent);
		color: inherit;
	}
	.now {
		white-space: normal;
		overflow-wrap: anywhere;
		font-weight: 700;
	}
	.wait {
		flex: none;
		opacity: 0.85;
	}
	.next-wrap {
		position: relative;
		isolation: isolate;
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
	}
	/* edge fades like the sidebar's .vfade: background-coloured gradients that appear on the hidden side only */
	.next-wrap::before,
	.next-wrap::after {
		content: "";
		position: absolute;
		inset-block: 0;
		width: 32px;
		pointer-events: none;
		z-index: 4;
		opacity: 0;
		transition: opacity var(--motion-fast) var(--ease-std);
	}
	.next-wrap::before {
		left: 0;
		background: linear-gradient(to right, var(--fade-bg), transparent);
	}
	.next-wrap::after {
		right: 0;
		background: linear-gradient(to left, var(--fade-bg), transparent);
	}
	.next-wrap[data-fade-start]::before,
	.next-wrap[data-fade-end]::after {
		opacity: 1;
	}
	.next {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 12px;
		overflow-x: auto;
		overflow-y: hidden;
		overscroll-behavior-x: contain;
		white-space: nowrap;
		scrollbar-width: none;
		-webkit-overflow-scrolling: touch;
	}
	.next::-webkit-scrollbar {
		display: none;
	}
	.keys {
		flex: none;
		display: flex;
		gap: 12px;
	}
	.opt {
		display: inline-flex;
		flex: none;
		align-items: center;
		gap: 4px;
		white-space: nowrap;
	}
	@media (max-width: 760px) {
		.wait {
			display: none;
		}
		/* Give the scrollable choices their own row instead of squeezing them between fixed hints. */
		.next-wrap {
			order: 1;
			flex-basis: 100%;
		}
		.keys {
			flex: 1;
			justify-content: flex-end;
			align-items: center;
		}
		.keys .enter {
			flex-shrink: 1;
			white-space: normal;
			overflow-wrap: anywhere;
		}
		.keys kbd {
			flex: none;
		}
	}
</style>
