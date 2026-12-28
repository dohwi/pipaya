<script lang="ts">
	import { untrack } from "svelte";
	import { t } from "../../lib/i18n";
	import { isScheduledDir } from "../../lib/nav";
	import { app } from "../../lib/store.svelte";
	import { platformName } from "../../lib/terminal";
	import { newMenuEntries } from "../../lib/sidebar-model";
	import Icon from "../ui/Icon.svelte";
	import RowMenu, { type RowMenuItem } from "../ui/RowMenu.svelte";
	import TabCountButton from "./TabCountButton.svelte";

	/**
	 * The tab controls: "+" (a new chat or terminal in this folder) and the tab count (opens the overview). `header` puts
	 * both at the right end of the phone header as one pair, where the strip folds away. On wider screens the tab strip
	 * splits them like a browser: `part="add"` follows the last tab, `part="count"` stays pinned at the bar's right end.
	 * Both places behave the same; only the button sizes differ.
	 */
	let { place = "bar", part = "both" }: { place?: "bar" | "header"; part?: "both" | "add" | "count" } = $props();

	const dir = $derived(app.tabDir);
	const inScheduled = $derived(isScheduledDir(dir?.path));
	const path = $derived(dir?.path ?? app.workdirAbs);
	/** as many as the strip lists: a whole project's when its name was clicked, and on a phone its own project's always */
	const count = $derived(app.barDirs.reduce((k, d) => k + d.tabs.length, 0));
	const workdir = $derived(path === app.workspace?.root ? "." : path);

	let menu: ReturnType<typeof RowMenu> | undefined = $state();
	let menuId = $state<string | null>(null);
	$effect(() => {
		// A sticky menu belongs to the + it opened from, not to a different folder or server selected via a shortcut.
		const sid = app.serverId;
		if (sid && app.links[sid] && workdir !== undefined) untrack(() => menu?.close());
	});
	const newItems = (): (() => RowMenuItem[]) => {
		const sid = app.serverId;
		const cwd = workdir;
		return () => newMenuEntries(platformName(sid ? app.links[sid]?.terminalSupport?.platform : undefined), {
			prepareChat: () => app.prepareChat(sid, cwd),
			chat: () => void (sid && app.openIn(sid, { workdir: cwd })),
			terminal: () => void (sid && app.openIn(sid, { workdir: cwd, terminal: true })),
		});
	};
</script>

<div class="ctl {place}" data-part="tab-controls">
	{#if part !== "count"}
		{#if inScheduled}
			<button
				class="add tap"
				onclick={() => app.openScheduleNew()}
				aria-label={t("예약 추가")}
				data-tip={t("새 예약 작업 추가")}><Icon name="plus" /></button
			>
		{:else}
			<button
				class="add tap"
				class:on={menuId === "new"}
				onpointerenter={(e) => menu?.hover(e, "new", newItems(), () => app.prepareChat(app.serverId, workdir, "menu"))}
				onpointerleave={(e) => menu?.leave(e)}
				onclick={(e) => menu?.click(e, "new", newItems(), () => app.prepareChat(app.serverId, workdir, "menu"))}
				aria-label={t("새 대화 또는 터미널")}
				aria-haspopup="menu"
				aria-expanded={menuId === "new"}
				data-tip={t("이 폴더에서 새 대화 또는 터미널")}><Icon name="plus" /></button
			>
		{/if}
	{/if}
	{#if count && part !== "add"}<TabCountButton {count} {place} />{/if}
</div>
<RowMenu bind:this={menu} bind:open={menuId} />

<style>
	.ctl {
		flex: none;
		display: flex;
		align-items: center;
		gap: 4px;
	}
	/* the header's buttons already leave room around their glyphs: no gap, and both 28px wide (below and TabCountButton)
	   instead of 32, so the "+" ink and the count's square stand 12px apart and read as one pair rather than two loose icons */
	.ctl.header {
		gap: 0;
	}
	.add {
		flex: none;
		display: grid;
		place-items: center;
		width: 28px;
		height: 28px;
		border-radius: var(--radius-sm);
		color: var(--text-dim);
		transition:
			background-color var(--motion-feedback) var(--ease-std),
			color var(--motion-feedback) var(--ease-std);
	}
	.add :global(svg) {
		width: 16px;
		height: 16px;
		stroke-width: 1.9;
	}
	/* the header's tool buttons: 28 wide, 40 tall, round, a 19px glyph (Header.svelte `.tool` on a phone) */
	.header .add {
		width: 28px;
		height: 40px;
		border-radius: min(var(--radius-pill), 14px); /* a pill, 28 x 40: a circle would leave the 40px height unrounded; a theme's --radius-pill squares it */
	}
	.header .add :global(svg) {
		width: 19px;
		height: 19px;
		stroke-width: 1.75;
	}
	.header .add:focus-visible {
		outline-offset: -2px; /* 40px in a 44px bar, like the header's other buttons */
	}
	@media (pointer: coarse) {
		/* The file toggle's 44px touch area extends into the adjacent header slot. */
		.ctl.header {
			position: relative;
			z-index: 1;
		}
		/* Keep the shared .tap hit area inside this slot, clear of neighbouring controls. */
		.add.tap::after {
			width: 100%;
			height: max(100%, 36px);
		}
	}
	.add.on {
		background: var(--bg-hover);
		color: var(--text);
	}
	@media (hover: hover) {
		.add:hover {
			background: var(--bg-hover);
			color: var(--text);
		}
	}
	.add:is(:active, :global([data-touch-press])) {
		background: var(--bg-press);
		color: var(--text);
	}
</style>
