<script lang="ts">
	import { favoriteMoveKey } from "../../lib/composer/input-keys";
	import { followUps } from "../../lib/composer/follow-ups.svelte";
	import { ariaShortcut, shortcutTitle } from "../../lib/keys";
	import { msg, t } from "../../lib/i18n";
	import { verticalFade } from "../../lib/edge-fade";
	import { surfaceIn, surfaceOut } from "../../lib/motion";
	import SessionMentionLogo from "./SessionMentionLogo.svelte";
	import ModelLogo from "../models/ModelLogo.svelte";
	import Icon from "../ui/Icon.svelte";
	import { composerPopup } from "../../lib/composer/popup-anchor";
	import type { MenuRow } from "../../lib/slash-menu";
	import { ACTIVITY_TONE, type Activity } from "../../lib/activity";
	let {
		items,
		index,
		label = msg("명령"),
		empty = msg("일치하는 명령이 없습니다"),
		onpick,
		onhover,
		onpin,
		onmove,
		expandedModel,
		ontoggleaccounts,
		listId,
		optionId,
	}: {
		items: (MenuRow & { state?: Activity })[];
		index: number;
		label?: string;
		empty?: string;
		onpick: (i: number) => void;
		onhover: (i: number) => void;
		/** Star / unstar the row's `pinKey`; omit to hide the stars */
		onpin?: (key: string) => void;
		/** Move a pinned row up (`-1`) or down (`1`) within the "즐겨찾기" group */
		onmove?: (key: string, dir: -1 | 1) => void;
		expandedModel?: string | null;
		ontoggleaccounts?: (id: string) => void;
		/** ids the composer's textarea points at (aria-controls / aria-activedescendant) */
		listId: string;
		optionId: (i: number) => string;
	} = $props();

	const moveUpKey = $derived(favoriteMoveKey("Up", followUps.globalBindings));
	const moveDownKey = $derived(favoriteMoveKey("Down", followUps.globalBindings));
	let listEl: HTMLDivElement | undefined = $state();
	$effect(() => {
		index;
		listEl?.querySelector<HTMLElement>(`[data-i="${index}"]`)?.scrollIntoView({ block: "nearest" });
	});
</script>

<div class="menu vfade" use:composerPopup={{ anchor: "caret", want: 300 }} in:surfaceIn={{ y: 8 }} out:surfaceOut={{ y: 8 }}>
<div class="scroller" class:models={!!items[0]?.model} id={listId} role="listbox" aria-label={t(label)} bind:this={listEl} use:verticalFade>
	{#each items as item, i (item.id)}
		{#if item.group && item.group !== items[i - 1]?.group}
			<div class="head" class:first={i === 0} role="presentation">{t(item.group)}</div>
		{/if}
		{@const unavailable = !!item.model && !!item.disabledReason}
		<!-- The row is a div so the pick button and the star button are siblings (no button inside a button). -->
		<div class="row" class:account={!!item.accountOf} class:on={i === index && !unavailable} role="presentation" data-i={i} onmousemove={() => { if (!unavailable) onhover(i); }}>
			<!-- Prevent mouse focus transfer; click also supports touch and keyboard activation. -->
			<button type="button" class="cmd" id={optionId(i)} role="option" aria-selected={i === index && !unavailable} aria-disabled={item.disabledReason ? "true" : undefined} data-tip={item.disabledReason ? t(item.disabledReason) : [item.text, item.args, t(item.desc)].filter(Boolean).join(" ")} tabindex="-1" onmousedown={(e) => e.preventDefault()} onclick={() => { if (!item.disabledReason) onpick(i); }}>
				<span class="glyph">
					{#if item.sessionId}
						<SessionMentionLogo id={item.sessionId} size={14} fallback />
					{:else if item.model}
						<ModelLogo provider={item.model.provider} model={item.model.id} icon={item.model.icon} size={14} colored={!unavailable} />
					{:else}
						<Icon name={item.icon ?? "terminal"} />
					{/if}
				</span>
				<span class:mono={!item.model} class="n {item.state && item.state !== 'idle' ? `act-${ACTIVITY_TONE[item.state]}` : ''}" class:skill={item.accent}>{item.text}{#if item.args}{" "}<span class="a">{item.args}</span>{/if}</span>
				<span class="d">{t(item.desc)}</span>
				{#if item.badge}<span class="current">{t(item.badge)}</span>{:else if item.current}<span class="current">{t("현재")}</span>{/if}
			</button>
			{#if item.accounts && ontoggleaccounts}
				{@const expanded = expandedModel === item.id}
				<div class="acts" role="presentation" onmousedown={(e) => e.preventDefault()}>
					<button type="button" class="accounts tap" aria-expanded={expanded} aria-label={t("{name} 계정 선택", { name: item.text })} data-tip={t("{name} 계정 선택", { name: item.text })} tabindex="-1" onclick={() => ontoggleaccounts?.(item.id)}>
						<Icon name={expanded ? "chevron-down" : "chevron-right"} />
					</button>
				</div>
			{:else if item.pinKey && onpin}
				<div class="acts" role="presentation" onmousedown={(e) => e.preventDefault()}>
					{#if onmove && (item.canMoveUp !== undefined || item.canMoveDown !== undefined)}
						<button
							type="button"
							class="mv tap"
							tabindex="-1"
							disabled={!item.canMoveUp}
							aria-label={t("{name} 위로 이동", { name: item.text })}
							aria-keyshortcuts={ariaShortcut(item.canMoveUp ? moveUpKey : "")}
							data-tip={shortcutTitle(t("위로"), item.canMoveUp ? moveUpKey : "")}
							onclick={(e) => { e.stopPropagation(); onmove?.(item.pinKey!, -1); }}
						>
							<Icon name="arrow-up" />
						</button>
						<button
							type="button"
							class="mv tap"
							tabindex="-1"
							disabled={!item.canMoveDown}
							aria-label={t("{name} 아래로 이동", { name: item.text })}
							aria-keyshortcuts={ariaShortcut(item.canMoveDown ? moveDownKey : "")}
							data-tip={shortcutTitle(t("아래로"), item.canMoveDown ? moveDownKey : "")}
							onclick={(e) => { e.stopPropagation(); onmove?.(item.pinKey!, 1); }}
						>
							<Icon name="arrow-down" />
						</button>
					{/if}
					<button
						type="button"
						class="pin tap"
						class:on={item.pinned}
						tabindex="-1"
						aria-pressed={!!item.pinned}
						aria-label={t("{name} 즐겨찾기", { name: item.text })}
						data-tip={item.pinned ? t("즐겨찾기 해제") : t("즐겨찾기")}
						onclick={(e) => { e.stopPropagation(); onpin?.(item.pinKey!); }}
					>
						<Icon name="star" />
					</button>
				</div>
			{/if}
		</div>
	{:else}
		<div class="none">{t(empty)}</div>
	{/each}
</div>
</div>

<style>
	.cmd[aria-disabled="true"] { color: var(--text-faint); cursor: default; }
	.menu {
		position: absolute;
		inset-inline: -1px; /* over the box's own 1px border, so both outlines share one line */
		bottom: calc(100% + 9px); /* 8px clear of that border, until `composerPopup` places it */
		--popup-cap: min(300px, calc(var(--dvh) * 0.40)); /* at most 300px or 40% of the viewport */
		max-height: min(var(--popup-cap), var(--popup-room, 100vh)); /* the room it has where it opens */
		overflow: hidden;
		background: var(--bg-elev);
		border: 1px solid var(--border-strong);
		border-radius: var(--composer-radius, var(--radius));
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
		padding: 8px var(--composer-line, 16px) 4px; /* the composer's text line */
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
		padding: 4px var(--composer-line, 16px); /* the composer's text line, like .head */
		line-height: 20px;
		text-align: left;
		align-items: center;
	}
	/* star & reorder actions: siblings of .cmd, so the right edge stays clean with or without a badge */
	.row:has(.acts) .cmd {
		padding-right: 4px;
	}
	.acts {
		flex: none;
		display: flex;
		align-items: center;
		margin-right: calc(var(--composer-line, 16px) - 6px); /* the 16px glyph in its 28px button ends on the text line */
	}
	.accounts,
	.mv,
	.pin {
		flex: none;
		display: grid;
		place-items: center;
		width: 28px;
		height: 28px;
		border-radius: 50%;
		color: var(--text-faint);
		opacity: 0;
	}
	@media (pointer: coarse) {
		.acts .tap { width: 44px; height: 44px; }
	}
	.row:hover .mv,
	.row.on .mv,
	.mv:focus-visible,
	.row:hover .pin,
	.row.on .pin,
	.pin:focus-visible,
	.pin.on {
		opacity: 1;
	}
	@media (pointer: coarse) {
		.mv,
		.pin { opacity: 1; }
	}
	@media (hover: hover) {
		.mv:hover:not(:disabled),
		.accounts:hover,
		.pin:hover { color: var(--text); }
	}
	.accounts { opacity: 1; }
	.account .cmd { padding-left: calc(var(--composer-line, 16px) + 20px); }
	.accounts :global(svg),
	.mv :global(svg) {
		width: 14px;
		height: 14px;
		stroke-width: 1.8;
	}
	.mv:disabled {
		color: var(--disabled-fg);
		pointer-events: none;
	}
	.pin :global(svg) {
		width: 16px;
		height: 16px;
		stroke-width: 1.8;
	}
	.pin.on { color: var(--warn); }
	.pin.on :global(svg) { fill: currentColor; }
	.mv:is(:active, :global([data-touch-press])):not(:disabled),
	.pin:is(:active, :global([data-touch-press])) {
		scale: var(--press-scale, 0.94);
		background-color: var(--bg-press);
	}
	.n {
		flex: none;
		min-width: 0;
		width: min(138px, calc(45% - 22px)); /* reserve the 14px glyph and 8px gap */
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
		font-size: var(--fs-sm);
		font-weight: 600;
		color: var(--text);
	}
	.glyph {
		flex: none;
		font-size: 14px;
		margin-right: -4px; /* 8px to the name within the row's 12px gap */
		color: var(--text-faint);
	}
	.row.on .glyph { color: var(--text); }
	.n:has(+ .d:empty) { width: auto; flex: 1; }
	.d:empty { display: none; }
	.n.skill {
		color: var(--accent);
	}
	/* a session that is working / asking / done / failed: its name takes the same colour as its status elsewhere */
	.n.act-working { color: var(--working); }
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
	.models .cmd[aria-disabled="true"] :is(.glyph, .n, .d) { color: var(--disabled-fg); }
	.models .cmd[aria-disabled="true"] .glyph { filter: grayscale(1); }
	.models .glyph {
		display: grid;
		place-items: center;
		width: 14px;
		height: 14px;
	}
	/* Share the longest visible model name across groups, leaving room for the connection. */
	@container (width > 640px) {
		.models {
			display: grid;
			grid-template-columns: calc(var(--composer-line, 16px) + 22px) fit-content(38%) minmax(0, 1fr) auto auto;
		}
		.models :is(.head, .row, .cmd) { grid-column: 1 / -1; }
		.models :is(.row, .cmd) {
			display: grid;
			grid-template-columns: subgrid;
			column-gap: 0;
		}
		.models .row:has(.accounts) .cmd { grid-column: 1 / -2; }
		.models .acts { grid-column: -2 / -1; }
		.models .account .cmd { padding-left: var(--composer-line, 16px); }
		.models .account .n { padding-left: 20px; }
		.models .glyph { margin: 0; }
		.models .n { width: auto; }
		.models .d { padding-left: 16px; }
		.models .current { padding-left: 12px; }
	}
	@media (max-width: 640px) {
		.d {
			font-size: var(--fs-xs);
		}
	}
	/* in a narrow pane the composer's text line is 12px in: the menu follows it */
	@container (max-width: 420px) {
		.head { padding-left: var(--composer-line, 12px); padding-right: var(--composer-line, 12px); }
		.cmd { padding-left: var(--composer-line, 12px); padding-right: var(--composer-line, 12px); } /* same line as .head */
		.row:has(.acts) .cmd { padding-right: 4px; }
		.acts { margin-right: 4px; }
		.none { padding-left: var(--composer-line, 12px); padding-right: var(--composer-line, 12px); } /* same line as .head */
	}
	@container (max-width: 640px) {
		/* Keep the same two text tracks on selection so touch navigation never shifts rows. */
		.cmd {
			display: grid;
			grid-template-columns: auto minmax(0, 1fr) auto;
			gap: 0;
			align-content: center;
		}
		.glyph, .current, .n:has(+ .d:empty) { grid-row: 1 / 3; }
		.glyph { grid-column: 1; margin-right: 8px; }
		.current { grid-column: 3; margin-left: 8px; }
		.n { grid-column: 2; grid-row: 1; width: auto; }
		.cmd[aria-disabled="true"] .d {
			white-space: normal; overflow-wrap: anywhere; display: -webkit-box;
			-webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2;
		}
		.d { grid-column: 2; grid-row: 2; line-height: 16px; font-size: var(--fs-xs); }
	}
</style>
