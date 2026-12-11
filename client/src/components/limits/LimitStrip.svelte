<script lang="ts">
	import { app } from "../../lib/store.svelte";
	import { t } from "../../lib/i18n";
	import { edgeFade } from "../../lib/edge-fade";
	import { scrollMemory } from "../../lib/scroll-memory";
	import { limitBoard } from "../../lib/limit-board.svelte";
	import { extensions } from "../../lib/extensions/host.svelte";
	import { manifestName } from "../../lib/extensions/translations";
	import { accountTiles, activeAccounts, agentLabel, familyLabel, inUseAccounts, limitTiles, rememberView, viewMemory, type LimitTile } from "../../lib/limit-strip";
	import LimitMeter from "./LimitMeter.svelte";
	import LimitPopover from "./LimitPopover.svelte";
	import LimitSheet from "./LimitSheet.svelte";
	import IconButton from "../ui/IconButton.svelte";

	/**
	 * The always-visible account limits: one meter per CLI (and per source an extension reports), the maker's mark over
	 * mini bars per window. A mouse hovering a meter shows its accounts beside it; a click (touch, keyboard) pins that
	 * popover, and its "전체 보기" opens every account in a sheet. Scrolls sideways when the meters do not fit,
	 * remembering where it was per server. `place`: the header's right end, or the phone sidebar's top.
	 */
	let { place }: { place: "header" | "sidebar" } = $props();

	const tiles = $derived(limitTiles(limitBoard.accounts, app.prefs.limitHidden, app.link?.agentNames));
	const server = $derived(app.serverId ?? "");
	/** Tiles side by side by who reports them (the app's own CLIs, then each extension), each run kept together. */
	const families = $derived.by(() => {
		const out: { source: string; tiles: typeof tiles }[] = [];
		for (const tile of tiles) {
			const source = tile.accounts[0]?.source ?? "";
			const fam = out.find((f) => f.source === source);
			if (fam) fam.tiles.push(tile);
			else out.push({ source, tiles: [tile] });
		}
		return out.map((f) => ({ ...f, label: familyLabel(f.source, f.tiles.map((x) => x.label), extName(f.source)) }));
	});
	const extName = (id: string): string | undefined => {
		const e = extensions.installed.find((x) => x.package.manifest.id === id);
		return e ? manifestName(e.package.manifest) : undefined;
	};
	let sheet = $state<{ focus: string | null } | null>(null);
	let scroller = $state<HTMLElement>();
	/** The edge chevrons: a page of meters that way (they show only on an edge that hides some, see `.hint` below). */
	function page(direction: -1 | 1) {
		if (!scroller) return;
		scroller.scrollBy({ left: direction * Math.max(80, scroller.clientWidth * 0.7), behavior: app.prefs.isReducedMotion ? "auto" : "smooth" });
	}
	/** Pinned per keyed block: a late save after a server switch still lands under the server it was made on. */
	const saver = (s: string) => (strip: number) => rememberView(s, { strip });

	const OPEN_MS = 80;
	const CLOSE_MS = 140;
	/** The popover's tile and where its meter is; `pinned` = opened by a click, so only a click elsewhere or Esc closes it. */
	let pop = $state<{ id: string; rect: DOMRect; pinned: boolean } | null>(null);
	/** Every meter the strip draws, by its id: a one-account tile itself, or one account of a tile with several. */
	/** The account each CLI is working on now (the open chat's, else the latest chat's), and the ones an extension marks
	    in use: first among their tile's meters. */
	const active = $derived(inUseAccounts(activeAccounts(app.sessions, app.activeId), limitBoard.accounts));
	const meterList = $derived(tiles.flatMap((tile) => accountTiles(tile, active).map((one, i, all) => ({ one, tile, index: i, total: all.length }))));
	const popMeter = $derived(pop ? meterList.find((m) => m.one.id === pop!.id) : undefined);
	const popTile = $derived(popMeter?.one);
	/** Who reports the open tile, for the popover's "… 제공" line: the agent CLI, or the extension's family name. */
	const popSource = $derived.by(() => {
		if (!popMeter) return "";
		const id = popMeter.tile.id;
		const fam = families.find((f) => f.tiles.some((x) => x.id === id));
		if (!fam || fam.source === "acp") return `${app.link?.agentNames.get(`acp-${id}`) || agentLabel(id)} CLI`;
		return fam.label;
	});
	const metersOf = (tile: LimitTile) => meterList.filter((m) => m.tile.id === tile.id);
	let meters = $state<Record<string, HTMLButtonElement | null | undefined>>({});
	let timer: ReturnType<typeof setTimeout> | undefined;
	const clear = () => {
		clearTimeout(timer);
		timer = undefined;
	};
	const later = (fn: () => void, ms: number) => {
		clear();
		timer = setTimeout(fn, ms);
	};
	const close = () => {
		clear();
		pop = null;
	};
	const rectOf = (id: string) => meters[id]?.getBoundingClientRect();
	function hover(id: string, e: PointerEvent) {
		if (e.pointerType === "touch" || pop?.pinned) return;
		later(() => {
			const rect = rectOf(id);
			if (rect) pop = { id, rect, pinned: false };
		}, pop ? 0 : OPEN_MS);
	}
	function leave(e: PointerEvent) {
		if (e.pointerType === "touch" || pop?.pinned) return;
		later(close, CLOSE_MS);
	}
	function pick(id: string) {
		clear();
		if (pop?.id === id && pop.pinned) return close();
		const rect = rectOf(id);
		if (rect) pop = { id, rect, pinned: true };
	}
	function all() {
		// the sheet lists tiles: an account's meter opens it on the tile the account belongs to
		const focus = popMeter?.tile.id ?? null;
		close();
		sheet = { focus };
	}
	$effect(() => {
		if (!pop) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			const back = pop ? meters[pop.id] : null;
			close();
			back?.focus();
		};
		const onDown = (e: PointerEvent) => {
			const target = e.target as Node | null;
			if (target && (document.querySelector(".lpop")?.contains(target) || Object.values(meters).some((g) => g?.contains(target)))) return;
			close();
		};
		// the meter moved (the strip scrolled, the window resized, the drawer slid): follow it, or close once it is out of view
		const onMove = (e: Event) => {
			if (e.type === "scroll" && (e.target as Element | null)?.closest?.(".lpop")) return;
			if (!pop) return;
			const rect = rectOf(pop.id);
			if (!rect || rect.right < 0 || rect.left > window.innerWidth || rect.bottom < 0 || rect.top > window.innerHeight) return close();
			if (Math.abs(rect.left - pop.rect.left) > 0.5 || Math.abs(rect.top - pop.rect.top) > 0.5) pop = { ...pop, rect };
		};
		window.addEventListener("keydown", onKey);
		window.addEventListener("pointerdown", onDown, true);
		window.addEventListener("scroll", onMove, true);
		window.addEventListener("resize", onMove);
		return () => {
			window.removeEventListener("keydown", onKey);
			window.removeEventListener("pointerdown", onDown, true);
			window.removeEventListener("scroll", onMove, true);
			window.removeEventListener("resize", onMove);
		};
	});
	// a tile that went away (hidden in settings, its extension turned off) takes its popover with it
	$effect(() => {
		if (pop && !popTile) close();
	});
	$effect(() => () => clear());
</script>

{#if tiles.length && server}
	{#key server}
		<div class="wrap {place}">
		<div class="strip edge-fade" role="group" aria-label={t("계정 잔량")} bind:this={scroller} use:edgeFade use:scrollMemory={{ axis: "x", initial: viewMemory(server).strip, save: saver(server) }}>
			{#each families as fam (fam.source)}
				<!-- keep each source's tiles together without a separate box/background; the popover names the source ("… 제공") -->
				<div class="family" data-source={fam.source} role="group" aria-label={fam.label}>
					{#each fam.tiles as tile (tile.id)}
						{@const ms = metersOf(tile)}
						<!-- several accounts of one CLI: a meter each (plans differ, so no mean) -->
						<div class="accts" role={ms.length > 1 ? "group" : undefined} aria-label={ms.length > 1 ? t("{name} 계정 {n}개", { name: tile.label, n: ms.length }) : undefined}>
							{#each ms as m (m.one.id)}
								<LimitMeter
									tile={m.one}
									account={m.total > 1 ? m.one.accounts[0]?.name : undefined}
									inUse={m.total > 1 && active.has(m.one.id)}
									open={pop?.id === m.one.id}
									size={place === "sidebar" ? "md" : "sm"}
									bind:el={meters[m.one.id]}
									onpick={() => pick(m.one.id)}
									onhover={(e) => hover(m.one.id, e)}
									onleave={leave}
								/>
							{/each}
						</div>
					{/each}
				</div>
			{/each}
		</div>
		<!-- "more this way": over the faded edge, out of the tab order (Tab already walks every meter into view) -->
		<IconButton icon="chevron-left" label={t("이전 계정 보기")} class="hint prev" tabindex={-1} onclick={() => page(-1)} />
		<IconButton icon="chevron-right" label={t("다음 계정 보기")} class="hint next" tabindex={-1} onclick={() => page(1)} />
		</div>
	{/key}
{/if}
{#if pop && popTile}
	<LimitPopover tile={popTile} source={popSource} inUse={!!popMeter && popMeter.total > 1 && active.has(popMeter.one.id)} index={popMeter && popMeter.total > 1 ? popMeter.index : undefined} total={popMeter?.total ?? 1} anchor={pop.rect} onenter={clear} onleave={leave} onall={all} />
{/if}
{#if sheet && server}
	<!-- a server switch closes it: what it remembers belongs to the server it opened on -->
	{#key server}<LimitSheet {tiles} {server} {active} focus={sheet.focus} onclose={() => (sheet = null)} />{/key}
{/if}

<style>
	.strip {
		display: flex;
		align-items: center;
		min-width: 0;
		overflow-x: auto;
		overscroll-behavior-x: contain;
		scroll-snap-type: x proximity;
		scrollbar-width: none;
	}
	.family,
	.accts {
		flex: none;
		display: flex;
		align-items: center;
	}
	.strip::-webkit-scrollbar {
		display: none;
	}
	/* the frame the chevrons float in, so they take no room and the strip keeps its width */
	.wrap {
		position: relative;
		display: flex;
		min-width: 0;
	}
	.wrap > .strip {
		flex: 1;
	}
	/* header: shares the row with the title, never wider than it can spare */
	.header {
		flex: 0 1 auto;
		max-width: min(50%, 560px); /* room for about ten meters; the title (flex 1, min-width in Header) keeps the rest */
	}
	/* phone sidebar: its own scrollable row under the logo, sized comfortably instead of squeezing to fit */
	.sidebar {
		flex: none;
		border-bottom: 1px solid var(--border);
	}
	.sidebar > .strip {
		gap: 4px;
		padding: 8px 12px;
		scroll-padding-inline: 12px; /* snap the first meter to the gutter, not to the pane edge */
	}
	.sidebar .family,
	.sidebar .accts {
		gap: 4px;
	}

	/* "more this way": a chevron over each edge that hides meters (edge-fade's data-fade-start / -end), on a fade wide
	   enough that the cut-off meter under it reads as faded, not as covered */
	.strip:global([data-fade-start]),
	.strip:global([data-fade-end]) {
		--edge-fade: 40px;
	}
	.header > .strip:global([data-fade-start]),
	.header > .strip:global([data-fade-end]) {
		--edge-fade: 32px;
	}
	.wrap :global(.iconbtn.hint) {
		position: absolute;
		top: calc(50% - 16px); /* centred on the strip */
		z-index: 1;
		width: 32px;
		height: 32px;
		color: var(--text);
		opacity: 0;
		pointer-events: none;
		transition: opacity var(--motion-fast) var(--ease-std);
	}
	.wrap :global(.iconbtn.hint svg) {
		width: 16px;
		height: 16px;
		stroke-width: 2.2; /* reads at 16px over the faded meters */
	}
	/* 32px button, 16px glyph 8px in: right 4 puts the glyph on the strip's 12px gutter */
	.wrap :global(.iconbtn.hint.prev) {
		left: 4px;
	}
	.wrap :global(.iconbtn.hint.next) {
		right: 4px;
	}
	.header :global(.iconbtn.hint) {
		top: calc(50% - 12px); /* centred on the 30px meters */
		width: 24px;
		height: 24px;
	}
	.header :global(.iconbtn.hint svg) {
		width: 14px;
		height: 14px;
	}
	.header :global(.iconbtn.hint.prev) {
		left: 0;
	}
	.header :global(.iconbtn.hint.next) {
		right: 0;
	}
	.wrap:has(> :global(.strip[data-fade-start])) :global(.iconbtn.hint.prev),
	.wrap:has(> :global(.strip[data-fade-end])) :global(.iconbtn.hint.next) {
		opacity: 1;
		pointer-events: auto;
	}
</style>
