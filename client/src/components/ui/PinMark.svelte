<script lang="ts">
	import { t } from "../../lib/i18n";

	/**
	 * The corner mark: a small glyph set into its host icon's bottom-right corner (the top-right corner is the status dot's,
	 * a `Pin`), so the marked icon reads as one new icon. The host icon is knocked out by one round notch, concentric with the
	 * mark and a hair of air wider (a radial-gradient mask: no plate or halo, so it works on any background and still looks
	 * clean zoomed in, where a pin-shaped cut-out read as a ragged outline). One look for every such mark:
	 *
	 *  kind   pin  = the tab or folder is pinned (sidebar folders and tabs, the tab strip, tab overview)
	 *         goal = the conversation has a goal (AgentBadge, wherever the agent's logo is drawn)
	 *  tone   matches the host icon's activity hue (info / warn / ok / danger) when active, mixed 72% with `--pinned` so
	 *         the 9px mark stays unified with the logo and `@name` yet crisper/deeper than the logo in both themes.
	 *         `neutral` (idle icons, folders, terminals, groups) uses `--pinned`.
	 *  quiet  the thing it marks is resting (a paused or achieved goal): steps down to `--text-dim` so it stays calm.
	 *
	 *  The host must be `position: relative`. Its glyph (every child but this mark and a status `Pin`) takes the notch.
	 *  The mark is a 9px box ending `--pinmark-out` (1px on line icons whose 24-unit glyph sits inside 3..21; 2px on
	 *  full-bleed brand logos whose glyph fills 1..23) past the icon glyph's corner, whole pixels so it stays crisp at 1x.
	 *  A host whose icon glyph is smaller than its box (a 14px glyph centred in 16px) sets `--pinmark-inset` to the gap.
	 *  A host whose direct child is a letter tile or a picture (`.tile`, `.pmark`) sets `--pinmark-size`, `--pinmark-out` and
	 *  `--pinmark-notch` in one rule: its mark ends 3px out on an 8px box (notch 4.2px), so the cut only grazes the tile's
	 *  corner and the letter stays whole.
	 *  Only one mark per icon: a pinned conversation with a goal shows the goal's (the caller leaves the pin out).
	 */
	let {
		kind = "pin",
		tone = "neutral",
		quiet = false,
		label,
	}: {
		kind?: "pin" | "goal";
		tone?: "neutral" | "info" | "warn" | "ok" | "danger" | "accent";
		quiet?: boolean;
		label?: string;
	} = $props();
	const name = $derived(label ?? (kind === "goal" ? t("목표") : t("고정됨")));
</script>

<span class="pinmark k-{kind} t-{tone}" class:quiet role="img" aria-label={name} title={name}>
	{#if kind === "goal"}
		<!-- a ring with a filled centre, sized to match the pin's painted footprint (~6.4px inside 9px) -->
		<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7.4" class="ring" /><circle cx="12" cy="12" r="2.6" class="dot" /></svg>
	{:else}
		<!-- one solid silhouette that still reads at 8-9px: a wide rounded cap, a slightly waisted body, a rounded flange, a 2.4-unit
		     needle with a round end, slanted 35deg; the ink (13.6 x 15.7 units, off centre once slanted) is put back on 12,12 -->
		<svg viewBox="0 0 24 24" aria-hidden="true">
			<g transform="translate(-2 1.75) rotate(35 12 11.9)">
				<rect x="6" y="3.2" width="12" height="6" rx="2.7" />
				<path d="M8.4 7.6h7.2c-.2 1.4-.5 2.3-1 3.3-.2.5-.2.9-.1 1.2H9.5c.1-.3.1-.7-.1-1.2-.5-1-.8-1.9-1-3.3Z" />
				<rect x="6.8" y="10.7" width="10.4" height="2.7" rx="1.35" />
				<rect x="10.8" y="12.7" width="2.4" height="6.6" rx="1.2" />
			</g>
		</svg>
	{/if}
</span>

<style>
	.pinmark {
		position: absolute;
		/* the box ends --pinmark-out (1px line icons, 2px full-bleed brand logos) past the glyph corner; whole pixels for 1x crispness */
		right: calc(var(--pinmark-inset, 0px) - var(--pinmark-out, 1px));
		bottom: calc(var(--pinmark-inset, 0px) - var(--pinmark-out, 1px));
		display: grid;
		place-items: center;
		width: var(--pinmark-size, 9px);
		height: var(--pinmark-size, 9px);
		color: var(--pinned);
		pointer-events: none;
		transition: color var(--motion-fast) var(--ease-std);
	}
	/* Active state hue: unified with the logo and @name, lifted 28% toward --pinned (brighter on dark, deeper on light)
	   so the small mark reads slightly bolder than the logo and never fades when the logo pulses. */
	.t-info {
		color: color-mix(in srgb, var(--info) 72%, var(--pinned));
	}
	.t-warn {
		color: color-mix(in srgb, var(--warn) 72%, var(--pinned));
	}
	.t-ok {
		color: color-mix(in srgb, var(--ok) 72%, var(--pinned));
	}
	.t-danger {
		color: color-mix(in srgb, var(--danger) 72%, var(--pinned));
	}
	.quiet {
		color: var(--text-dim);
	}
	.pinmark > :global(svg) {
		width: var(--pinmark-size, 9px);
		height: var(--pinmark-size, 9px);
	}
	/* solid: at 9px an outlined pin's hollow is under a pixel wide and breaks into specks on a 1x screen */
	.k-pin > :global(svg) {
		fill: currentColor;
	}
	/* the goal: a ring at a 2.3 stroke and a filled 2.6-unit centre, close to the pin's visual weight at 9px */
	.k-goal .ring {
		fill: none;
		stroke: currentColor;
		stroke-width: 2.3;
	}
	.k-goal .dot {
		fill: currentColor;
		stroke: none;
	}
	/* Full-bleed brand logos (.agent: 1..23 of 24u) have ~1px less internal margin than line icons (3..21), so their mark
	   steps 1px further out (2px past the box) to sit on the same visual corner without eating into the logo's centre. */
	:global(:where(.agent, .lead:has(> .agent), .ico:has(> .agent)):has(> .pinmark)) {
		--pinmark-out: 2px;
	}
	/* A 16px project mark (a letter tile or a picture) is a filled square, not a glyph with air around it: on the 9px box its
	   notch bit into the bottom-right letter. The mark is 8px, 3px past the corner so its box ends 1px inside the tile, and the
	   notch 4.2px cuts only the corner. Set on the host, so the mark and its glyph inherit them. */
	:global(:where(.lead, .dicon, .ico, .agent):has(> .pinmark):has(> :is(.tile, .pmark))) {
		--pinmark-size: 8px;
		--pinmark-out: 3px;
		--pinmark-notch: 4.2px;
	}
	/* the goal's notch is its ring's own outer edge (r 7.4 + 2.3 / 2 = 8.55 of 24) 0.9px wider: 4.11px on the 9px mark, and it
	   follows the mark on a host that draws it smaller; after the tile rule, so a goal on a tile keeps the ring's outline */
	:global(:where(.lead, .dicon, .ico, .agent):has(> .pinmark.k-goal)) {
		--pinmark-notch: calc(var(--pinmark-size, 9px) * 8.55 / 24 + 0.9px);
	}
	/* The host glyph beside the mark (not the status dot) is knocked out by one circle concentric with the mark, `--pinmark-notch`
	   in radius with a 0.25px feather: transparent inside, opaque past it. It is drawn in the layer's own coordinates (a radial
	   gradient on a box as large as the mask area that is placed over the mark's centre), so the notch follows the mark's size
	   and place without a second image or a cut-out outline to keep in step. The host list is spelled out: a bare
	   `:has(> .pinmark)` has every element as its subject, so each DOM change anywhere (a streamed reply, a row's state flip)
	   made the browser re-test the whole page for it. The hosts are the icon boxes of the sidebar rows (.lead, .dicon), the tab
	   bar / overview (.ico) and the agent badge (.agent); a new host kind has to be added here (and to PIN_HOSTS in
	   scripts/ui-lint.py). */
	:global(:where(.lead, .dicon, .ico, .agent):has(> .pinmark)) > :global(:not(.pinmark, .pin)) {
		-webkit-mask: radial-gradient(
				circle at calc(100% + var(--pinmark-out, 1px) - var(--pinmark-size, 9px) / 2) calc(100% + var(--pinmark-out, 1px) - var(--pinmark-size, 9px) / 2),
				transparent calc(var(--pinmark-notch, 4.7px) - 0.25px),
				#000 calc(var(--pinmark-notch, 4.7px) + 0.25px)
			)
			no-repeat;
		mask: radial-gradient(
				circle at calc(100% + var(--pinmark-out, 1px) - var(--pinmark-size, 9px) / 2) calc(100% + var(--pinmark-out, 1px) - var(--pinmark-size, 9px) / 2),
				transparent calc(var(--pinmark-notch, 4.7px) - 0.25px),
				#000 calc(var(--pinmark-notch, 4.7px) + 0.25px)
			)
			no-repeat;
	}
</style>
