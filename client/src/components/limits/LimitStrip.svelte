<script lang="ts">
	import { app } from "../../lib/store.svelte";
	import { t } from "../../lib/i18n";
	import { edgeFade } from "../../lib/edge-fade";
	import { scrollMemory } from "../../lib/scroll-memory";
	import { limitBoard } from "../../lib/limit-board.svelte";
	import { extensions } from "../../lib/extensions/host.svelte";
	import { manifestName } from "../../lib/extensions/translations";
	import { agentLabel, familyLabel, limitTiles, rememberView, viewMemory } from "../../lib/limit-strip";
	import LimitMeter from "./LimitMeter.svelte";
	import LimitPopover from "./LimitPopover.svelte";
	import LimitSheet from "./LimitSheet.svelte";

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
	/** Pinned per keyed block: a late save after a server switch still lands under the server it was made on. */
	const saver = (s: string) => (strip: number) => rememberView(s, { strip });

	const OPEN_MS = 80;
	const CLOSE_MS = 140;
	/** The popover's tile and where its meter is; `pinned` = opened by a click, so only a click elsewhere or Esc closes it. */
	let pop = $state<{ id: string; rect: DOMRect; pinned: boolean } | null>(null);
	const popTile = $derived(pop ? tiles.find((x) => x.id === pop!.id) : undefined);
	/** Who reports the open tile, for the popover's "… 제공" line: the agent CLI, or the extension's family name. */
	const popSource = $derived.by(() => {
		if (!popTile) return "";
		const fam = families.find((f) => f.tiles.some((x) => x.id === popTile.id));
		if (!fam || fam.source === "acp") return `${app.link?.agentNames.get(`acp-${popTile.id}`) || agentLabel(popTile.id)} CLI`;
		return fam.label;
	});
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
		const focus = pop?.id ?? null;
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
		<div class="strip edge-fade {place}" role="group" aria-label={t("계정 잔량")} use:edgeFade use:scrollMemory={{ axis: "x", initial: viewMemory(server).strip, save: saver(server) }}>
			{#each families as fam (fam.source)}
				<!-- one source's tiles on a shared tint when there are several sources, so a proxy's tiles read apart from the CLIs'; the popover names the source -->
				<div class="family" class:boxed={families.length > 1} data-source={fam.source} role={families.length > 1 ? "group" : undefined} aria-label={families.length > 1 ? fam.label : undefined}>
					{#each fam.tiles as tile (tile.id)}
						<LimitMeter
							{tile}
							open={pop?.id === tile.id}
							bind:el={meters[tile.id]}
							onpick={() => pick(tile.id)}
							onhover={(e) => hover(tile.id, e)}
							onleave={leave}
						/>
					{/each}
				</div>
			{/each}
		</div>
	{/key}
{/if}
{#if pop && popTile}
	<LimitPopover tile={popTile} source={popSource} anchor={pop.rect} onenter={clear} onleave={leave} onall={all} />
{/if}
{#if sheet && server}
	<!-- a server switch closes it: what it remembers belongs to the server it opened on -->
	{#key server}<LimitSheet {tiles} {server} focus={sheet.focus} onclose={() => (sheet = null)} />{/key}
{/if}

<style>
	.strip {
		display: flex;
		align-items: center;
		gap: 4px;
		min-width: 0;
		overflow-x: auto;
		overscroll-behavior-x: contain;
		scroll-snap-type: x proximity;
		scrollbar-width: none;
	}
	.family {
		flex: none;
		display: flex;
		align-items: center;
	}
	/* a tint plus a hairline: the page-to-sidebar step (--bg-side) alone was too faint to see on the dark header */
	.family.boxed {
		border-radius: var(--radius-sm);
		border: 1px solid var(--border);
		background: color-mix(in srgb, var(--text) 5%, transparent);
	}
	.family.boxed :global(.meter[aria-expanded="true"]) {
		background: color-mix(in srgb, var(--text) 10%, transparent);
	}
	@media (hover: hover) {
		.family.boxed :global(.meter:hover) {
			background: color-mix(in srgb, var(--text) 10%, transparent);
		}
	}
	.strip::-webkit-scrollbar {
		display: none;
	}
	/* header: shares the row with the title, never wider than it can spare */
	.header {
		flex: 0 1 auto;
		max-width: min(50%, 560px); /* room for about ten meters; the title (flex 1, min-width in Header) keeps the rest */
	}
	/* phone sidebar: its own row under the logo, on the 12px gutter the wordmark starts on */
	.sidebar {
		flex: none;
		padding: 4px 12px;
		scroll-padding-inline: 12px; /* snap the first meter to the gutter, not to the pane edge */
		border-bottom: 1px solid var(--border);
	}
	/* the first meter's mark on the gutter: its 8px padding bleeds out */
	.sidebar > :global(.family:not(.boxed):first-child) {
		margin-left: -5px; /* the meter's own 5px inset, so its bars start on the 12px gutter */
	}
</style>
