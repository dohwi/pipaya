<script lang="ts">
	import { msg, t } from "../../lib/i18n";
	import { verticalFade } from "../../lib/edge-fade";
	import { surfaceIn, surfaceOut } from "../../lib/motion";
	import Icon from "../ui/Icon.svelte";
	import { ACTIVITY_TONE, type Activity } from "../../lib/activity";
	let {
		items,
		index,
		label = msg("명령"),
		empty = msg("일치하는 명령이 없습니다"),
		onpick,
		onhover,
		onpin,
		listId,
		optionId,
	}: {
		items: { id: string; text: string; args?: string; desc: string; current?: boolean; badge?: string; accent?: boolean; group?: string; state?: Activity; pinned?: boolean; pinKey?: string }[];
		index: number;
		label?: string;
		empty?: string;
		onpick: (i: number) => void;
		onhover: (i: number) => void;
		/** Star / unstar the row's `pinKey`; omit to hide the stars */
		onpin?: (key: string) => void;
		/** ids the composer's textarea points at (aria-controls / aria-activedescendant) */
		listId: string;
		optionId: (i: number) => string;
	} = $props();

	let listEl: HTMLDivElement | undefined = $state();
	$effect(() => {
		index;
		listEl?.querySelector<HTMLElement>(`[data-i="${index}"]`)?.scrollIntoView({ block: "nearest" });
	});
</script>

<div class="menu vfade" in:surfaceIn={{ y: 8 }} out:surfaceOut={{ y: 8 }}>
<div class="scroller" id={listId} role="listbox" aria-label={t(label)} bind:this={listEl} use:verticalFade>
	{#each items as item, i (item.id)}
		{#if item.group && item.group !== items[i - 1]?.group}
			<div class="head" class:first={i === 0} role="presentation">{t(item.group)}</div>
		{/if}
		<!-- The row is a div so the pick button and the star button are siblings (no button inside a button). -->
		<div class="row" class:on={i === index} id={optionId(i)} role="option" aria-selected={i === index} data-i={i} tabindex="-1" onmousedown={(e) => e.preventDefault()} onmousemove={() => onhover(i)}>
			<!-- Prevent mouse focus transfer; click also supports touch and keyboard activation. -->
			<button type="button" class="cmd" tabindex="-1" onmousedown={(e) => e.preventDefault()} onclick={() => onpick(i)}>
				<span class="n mono {item.state && item.state !== 'idle' ? `act-${ACTIVITY_TONE[item.state]}` : ''}" class:skill={item.accent}>{item.text}{#if item.args}{" "}<span class="a">{item.args}</span>{/if}</span>
				<span class="d">{t(item.desc)}</span>
				{#if item.badge}<span class="current">{t(item.badge)}</span>{:else if item.current}<span class="current">{t("현재")}</span>{/if}
			</button>
			{#if item.pinKey && onpin}
				<button
					type="button"
					class="pin"
					class:on={item.pinned}
					tabindex="-1"
					aria-pressed={!!item.pinned}
					aria-label={t("{name} 즐겨찾기", { name: item.text })}
					title={item.pinned ? t("즐겨찾기 해제") : t("즐겨찾기")}
					onmousedown={(e) => e.preventDefault()}
					onclick={(e) => { e.stopPropagation(); onpin?.(item.pinKey!); }}
				>
					<Icon name="star" />
				</button>
			{/if}
		</div>
	{:else}
		<div class="none">{t(empty)}</div>
	{/each}
</div>
</div>

<style>
	.menu {
		position: absolute;
		left: 0;
		right: 0;
		bottom: calc(100% + 8px);
		max-height: min(300px, calc(var(--dvh) * 0.40));
		overflow: hidden;
		background: var(--bg-elev);
		border: 1px solid var(--border-strong);
		border-radius: var(--radius);
		box-shadow: var(--shadow-overlay);
		z-index: var(--z-popover);
		--fade-bg: var(--bg-elev);
		--fade-h: 20px;
	}
	.scroller {
		flex: 1 1 auto;
		min-height: 0;
		overflow-x: hidden;
		overflow-y: auto;
		padding: 4px 0;
	}
	/* a divider and a small heading wherever the kind of rows changes: commands, skills, files ... */
	.head {
		line-height: 20px;
		margin-top: 4px;
		padding: 8px 15px 4px; /* 1px menu border + 15 = the composer text line (16 + the composer box's own 1px border) */
		border-top: 1px solid var(--border);
		font-size: var(--fs-2xs);
		font-weight: 600;
		letter-spacing: 0.04em;
		color: var(--text-faint);
	}
	.head.first {
		margin-top: 0;
		padding-top: 4px;
		border-top: 0;
	}
	.row {
		display: flex;
		align-items: center;
		min-height: 36px;
	}
	.row.on {
		background: var(--bg-active);
	}
	.cmd {
		flex: 1 1 auto;
		min-width: 0;
		display: flex;
		gap: 12px;
		align-self: stretch;
		min-height: 36px;
		padding: 4px 15px; /* 15 + the menu's 1px border = the composer text line, like .head */
		line-height: 20px;
		text-align: left;
		align-items: center;
	}
	/* star toggle: a sibling of .cmd, so the right edge stays clean with or without a badge */
	.pin {
		flex: none;
		display: grid;
		place-items: center;
		width: 28px;
		height: 28px;
		margin-right: 7px; /* 1px menu border + 7 + half the 28px button = the 16px glyph centred 22px from the edge */
		border-radius: 50%;
		color: var(--text-faint);
		opacity: 0;
	}
	.row:hover .pin,
	.row.on .pin,
	.pin:focus-visible,
	.pin.on {
		opacity: 1;
	}
	@media (pointer: coarse) {
		.pin { opacity: 1; }
	}
	@media (hover: hover) {
		.pin:hover { color: var(--text); }
	}
	.pin :global(svg) {
		width: 16px;
		height: 16px;
		stroke-width: 1.8;
	}
	.pin.on { color: var(--warn); }
	.pin.on :global(svg) { fill: currentColor; }
	.pin:active { scale: 0.85; }
	.n {
		flex: none;
		min-width: 128px;
		font-size: var(--fs-sm);
		font-weight: 600;
		color: var(--text);
	}
	.n.skill {
		color: var(--accent);
	}
	/* a session that is working / asking / done / failed: its name takes the same colour as its status elsewhere */
	.n.act-info { color: var(--info); }
	.n.act-warn { color: var(--warn); }
	.n.act-ok { color: var(--ok); }
	.n.act-danger { color: var(--danger); }
	.a {
		font-weight: 400;
		color: var(--text-faint);
	}
	.d {
		min-width: 0;
		font-size: var(--fs-sm);
		color: var(--text-dim);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.current {
		margin-left: auto;
		flex: none;
		font-size: var(--fs-2xs);
		color: var(--text-faint);
	}
	.none {
		padding: 12px 15px; /* on the composer text line, like .head */
		font-size: var(--fs-sm);
		color: var(--text-faint);
	}
	@media (max-width: 640px) {
		.n {
			min-width: 0;
		}
		.d {
			font-size: var(--fs-xs);
		}
	}
	/* in a narrow pane the composer's text line is 12px in: the menu follows it (11 + its 1px border) */
	@container (max-width: 420px) {
		.head { padding-left: 11px; padding-right: 11px; }
		.cmd { padding-left: 11px; padding-right: 11px; } /* same line as .head */
		.none { padding-left: 11px; padding-right: 11px; } /* same line as .head */
	}
</style>
