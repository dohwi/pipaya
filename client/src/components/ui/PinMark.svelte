<script lang="ts">
	import { t } from "../../lib/i18n";

	/**
	 * The corner mark: a small glyph set into its host icon's bottom-right corner (the top-right corner is the status dot's,
	 * a `Pin`), so the marked icon reads as one new icon. The notch follows the silhouette on any background. One look for every such mark:
	 *
	 *  kind   pin  = a pinned folder, file, tab or account
	 *         goal = the conversation has a goal (AgentBadge, wherever the agent's logo is drawn)
	 *  tone   matches the host icon's activity hue (working / warn / ok / danger) when active, mixed 72% with `--pinned` so
	 *         the 9px mark stays unified with the logo and `@name` yet crisper/deeper than the logo in both themes.
	 *         `neutral` (idle icons, folders, terminals, groups) uses `--pinned`.
	 *  inline standalone beside a text label, with no icon to notch.
	 *  quiet  the thing it marks is resting (a paused or achieved goal): steps down to `--text-dim` so it stays calm.
	 *
	 *  The host must be `position: relative`. Its glyph (every child but this mark and a status `Pin`) takes the notch.
	 *  The mark is a 9px box ending `--pinmark-out` (1px on line icons whose 24-unit glyph sits inside 3..21; 2px on
	 *  full-bleed brand logos whose glyph fills 1..23) past the icon glyph's corner, whole pixels so it stays crisp at 1x.
	 *  A host whose icon glyph is smaller than its box (a 14px glyph centred in 16px) sets `--pinmark-inset` to the gap.
	 *  Pictures, files and letters use the same offset as a logo.
	 *  Only one mark per icon: a pinned conversation with a goal shows the goal's (the caller leaves the pin out).
	 */
	let {
		kind = "pin",
		tone = "neutral",
		quiet = false,
		inline = false,
		label,
	}: {
		kind?: "pin" | "goal";
		tone?: "neutral" | "working" | "warn" | "ok" | "danger" | "accent";
		quiet?: boolean;
		inline?: boolean;
		label?: string;
	} = $props();
	const name = $derived(label ?? (kind === "goal" ? t("목표") : t("고정됨")));
</script>

<span class="pinmark k-{kind} t-{tone}" class:quiet class:inline role="img" aria-label={name} data-tip={name}>
	{#if kind === "goal"}
		<!-- a ring with a filled centre, sized to match the pin's painted footprint (~6.4px inside 9px) -->
		<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7.4" class="ring" /><circle cx="12" cy="12" r="2.6" class="dot" /></svg>
	{:else}
		<!-- one solid silhouette that still reads at 8-9px: a cap flaring into a flange, its corners rounded by the stroke, and a
		     round-ended needle; keep in sync with pin-notch.svg -->
		<svg viewBox="0 0 24 24" aria-hidden="true">
			<g transform="rotate(35 12 12)">
				<path d="M8.6 3.6h6.8l-1 6.2 3 3v1.4H6.6v-1.4l3-3z" />
				<path d="M12 14.2v6.4" class="needle" />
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
		width: 9px;
		height: 9px;
		color: var(--pinned);
		pointer-events: none;
		transition: color var(--motion-fast) var(--ease-std);
	}
	.pinmark.inline {
		position: static;
		flex: none;
	}
	/* Active state hue: unified with the logo and @name, lifted 28% toward --pinned (brighter on dark, deeper on light)
	   so the small mark reads slightly bolder than the logo and never fades when the logo pulses. */
	.t-working {
		color: color-mix(in srgb, var(--working) 72%, var(--pinned));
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
		width: 9px;
		height: 9px;
	}
	/* solid: at 9px an outlined pin's hollow is under a pixel wide and breaks into specks on a 1x screen */
	.k-pin > :global(svg) {
		fill: currentColor;
		stroke: currentColor;
		stroke-width: 1.8;
		stroke-linejoin: round;
		stroke-linecap: round;
	}
	.k-pin .needle {
		stroke-width: 2.4;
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
	/* Anchor to the artwork: line icons have their own inset, full-bleed marks do not. */
	:global(:where(.agent, .fico, .rail-mark, .lead, .ico, .dicon):has(> .pinmark):not(:has(> svg))) {
		--pinmark-out: 2px;
	}
	/* Measure from the glyph edge, not the host: a centred 14px glyph in a 16px host already accounts for the inset.
	   Keep the host list bounded (PIN_HOSTS in ui-lint.py); a bare :has would re-test the whole page on each change. */
	:global(:where(.lead, .dicon, .ico, .agent, .grprail, .fico, .rail-mark):has(> .pinmark)) > :global(:not(.pinmark, .pin)) {
		/* The 15px mask extends 3px beyond the 9px pin on each side, keeping both on whole pixels. */
		--pin-origin: calc(100% + var(--pinmark-out, 1px) + 3px);
		--notch: url("./pin-notch.svg") var(--pinmark-position, var(--pin-origin) var(--pin-origin)) / 15px 15px no-repeat;
		-webkit-mask: linear-gradient(#000 0 0), var(--notch);
		-webkit-mask-composite: xor;
		mask: linear-gradient(#000 0 0), var(--notch);
		mask-composite: exclude;
	}
	:global(.agent:has(> .pinmark.k-goal) > .cut) {
		--corner: calc(100% + var(--pinmark-out, 1px) - 4.5px);
		--notch: radial-gradient(circle at var(--corner) var(--corner), #000 4.01px, transparent 4.21px);
	}
</style>
