<script lang="ts">
	import Button from "../ui/Button.svelte";
	import DialogFooter from "../ui/DialogFooter.svelte";
	import FilterChip from "../ui/FilterChip.svelte";
	import Switch from "../ui/Switch.svelte";
	import { splitTyped } from "../../lib/workdir-path";
	import { DirBrowser } from "../../lib/dir-browser.svelte";
	import { backSteps, backTrail } from "../../lib/back-steps.svelte";
	import { msg, t, tc } from "../../lib/i18n";
	import { onDestroy, untrack } from "svelte";
	import EmptyState from "../ui/EmptyState.svelte";
	import Notice from "../ui/Notice.svelte";
	import Icon from "../ui/Icon.svelte";
	import Modal from "../ui/Modal.svelte";
	import { app } from "../../lib/store.svelte";
	import { Api, errorText } from "../../lib/api";
	import type { WorkdirInfo } from "../../lib/types";

	/**
	 * Pick the directory a chat works in. Browses the server's folders; the choice is an absolute path.
	 * `mode: "chat"` starts a new chat there, `mode: "default"` saves it as the server's default directory,
	 * `mode: "pick"` returns the chosen folder via `onpick` (with an optional `onreset` action).
	 */
	let {
		mode = "chat",
		onclose,
		serverId,
		info,
		onsaved,
		title,
		initialPath,
		confirmLabel,
		resetLabel,
		onpick,
		onreset,
		onback,
	}: {
		mode?: "chat" | "default" | "pick";
		onclose: () => void;
		/** `default` / `pick` modes: the server to browse (falls back to the open one) */
		serverId?: string;
		/** Current default of that server, when it is not the open one */
		info?: WorkdirInfo | null;
		onsaved?: (info: WorkdirInfo) => void;
		/** `pick` mode: dialog title override */
		title?: string;
		/** `pick` mode: initial folder to open */
		initialPath?: string;
		/** `pick` mode: primary button label */
		confirmLabel?: string;
		/** `pick` mode: optional secondary reset button label (shown when `onreset` is supplied) */
		resetLabel?: string;
		/** `pick` mode: called with the chosen absolute path */
		onpick?: (path: string) => void;
		/** `pick` mode: called when the reset button is clicked */
		onreset?: () => void;
		/** `pick` mode: back to the list this was opened from */
		onback?: () => void;
	} = $props();
	backSteps(() => (onback ? 1 : 0), () => {
		const reopen = onback; // the prop goes away with the picker
		onclose();
		reopen?.();
	});

	/** The server being browsed: the open one, or another saved server when editing its default or a project's folder */
	const remote = $derived((mode === "default" || mode === "pick") && !!serverId && serverId !== app.serverId);
	const current = $derived(remote ? (info ?? null) : app.workdirInfo);
	const client = () => {
		if (!remote) return app.api;
		const s = app.servers.find((x) => x.id === serverId);
		return s ? new Api({ baseUrl: s.baseUrl, token: s.token }) : null;
	};

	const browser = new DirBrowser(() => {
		const api = client();
		return api ? { list: (path, hidden) => api.listDirs(path, hidden), mkdir: (parent, name) => api.makeDir(parent, name), errorText } : null;
	});
	let saving = $state(false);
	backTrail({ place: () => browser.opened, key: (path) => path, restore: (path) => void browser.go(path), ready: () => !saving });
	let input = $state<HTMLInputElement>();

	// After navigation reveal the leaf of a long path without moving a typing caret.
	$effect(() => {
		const el = input;
		// Focusing the name field resets a blurred path input to the beginning in Chromium.
		void browser.creating;
		if (el && browser.opened && browser.confirmedPath === browser.opened) {
			const id = requestAnimationFrame(() => { el.scrollLeft = el.scrollWidth; });
			return () => cancelAnimationFrame(id);
		}
	});

	const base = (p: string) => p.split(/[\\/]/).filter(Boolean).slice(-2).join("/") || "/";

	/** Shortcuts: the browsed server's workspace first, then its home */
	const places = $derived.by(() => {
		const out: { path: string; label: string; title: string }[] = [];
		const ws = remote && serverId ? app.links[serverId]?.workspace : app.workspace;
		const root = ws?.root;
		if (root) out.push({ path: root, label: msg("서버 기본 폴더"), title: root });
		const home = ws?.home ?? browser.listing?.home;
		if (home && home !== root) out.push({ path: home, label: msg("홈"), title: home });
		return out;
	});

	/** Save (or clear, with null) the default directory on the browsed server */
	async function saveDefault(path: string | null): Promise<boolean> {
		if (!remote) {
			const ok = await app.setDefaultWorkdir(path);
			if (ok && app.workdirInfo) onsaved?.(app.workdirInfo);
			return ok;
		}
		try {
			const saved = await client()!.setDefaultWorkdir(path);
			onsaved?.(saved);
			app.toast(path ? t("기본 작업 폴더를 저장했습니다") : t("기본 작업 폴더를 처음 설정으로 되돌렸습니다"), "ok");
			return true;
		} catch (e) {
			app.toast(errorText(e), "error");
			return false;
		}
	}

	async function choose(path: string) {
		if (mode === "pick") {
			onpick?.(path);
			onclose();
			return;
		}
		if (mode === "default") {
			saving = true;
			if (await saveDefault(path)) onclose();
			saving = false;
			return;
		}
		if (app.changeWorkdir(path)) onclose();
	}

	/** Open a folder from the list or a shortcut, and keep the keyboard in the path box so typing/Tab continue from there */
	async function enter(path: string) {
		await browser.go(path);
		input?.focus();
	}

	/** Arrows move through the list; Tab completes like a shell (the browser lists where it lands). */
	function onkey(e: KeyboardEvent) {
		if (e.isComposing || e.keyCode === 229) return;
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			if (!browser.arrow(e.key)) return;
			e.preventDefault();
			queueMicrotask(() => document.querySelector(".list .row.hl")?.scrollIntoView({ block: "nearest" }));
			return;
		}
		if (e.key === "Backspace") browser.backspaced(e.currentTarget instanceof HTMLInputElement && e.currentTarget.selectionStart === browser.typed.length);
		if (e.key !== "Tab" || e.shiftKey) return;
		if (browser.tab()) e.preventDefault();
	}

	/** Enter: the browser opens a folder, or says the listed path should be confirmed. */
	function submit() {
		const r = browser.submit(saving);
		if (r) void choose(r.confirm);
	}

	function focus(node: HTMLInputElement) {
		node.focus();
		node.select();
	}

	$effect(() => {
		// start in the directory the next chat would use, falling back to the server default
		const start = mode === "pick" ? (initialPath && initialPath !== "." ? initialPath : undefined) : mode === "default" ? current?.effective : app.workdirAbs || undefined;
		untrack(() => {
			void browser.go(start);
		});
	});
	onDestroy(() => browser.dispose());
</script>

<!-- opened over the server dialog (layer 2) when it picks the default folder -->
<Modal roomy closeShortcut={mode === "chat" ? "workdir" : undefined} {onclose} title={title ?? (mode === "default" ? t("기본 작업 폴더") : t("작업 폴더 선택"))} width="l" layer={3} safeArea>

	<form
		class="path"
		onsubmit={(e) => {
			e.preventDefault();
			submit();
		}}
	>
		<input class="mono" bind:this={input} value={browser.typed} oninput={(e) => { browser.typed = e.currentTarget.value; browser.typedChanged(); }} onkeydown={onkey} spellcheck="false" autocomplete="off" aria-label={t("경로")} placeholder="/home/user/project" use:focus />
		{#if !remote && browser.listing}
			{@const fav = app.isFavDir(browser.listing.path)}
			<button type="button" class="favbtn tap" class:on={fav} aria-pressed={fav} onclick={() => app.toggleFavDir(browser.listing!.path)} aria-label={fav ? t("즐겨찾기 해제") : t("즐겨찾기")} data-tip={fav ? t("즐겨찾기 해제") : t("즐겨찾기에 추가")}>
				<Icon name="star" />
			</button>
		{/if}
		<Button size="sm" type="submit">{tc("go", "이동")}</Button>
	</form>

	{#if places.length}
		<div class="recent">
			<span class="label">{t("바로가기")}</span>
			<div class="chips">
				{#each places as p (p.path)}
					<FilterChip size="sm" on={browser.listing?.path === p.path} onclick={() => void enter(p.path)} title={p.title}><span class="flbl">{t(p.label)}</span></FilterChip>
				{/each}
			</div>
		</div>
	{/if}
	{#if !remote && app.favDirs.length}
		<div class="recent">
			<span class="label">{t("즐겨찾기")}</span>
			<div class="chips">
				{#each app.favDirs as p (p)}
					<FilterChip size="sm" mono on={browser.listing?.path === p} onclick={() => void enter(p)} title={p}><span class="flbl">{base(p)}</span></FilterChip>
				{/each}
			</div>
		</div>
	{/if}

	<div class="list" class:loading={browser.loading}>
		{#if browser.error}
			<Notice tone="danger" size="sm">{browser.error}</Notice>
		{:else if browser.missing}
			<EmptyState as="p" tone="plain" compact>{t('"{path}" 폴더를 찾을 수 없습니다', { path: splitTyped(browser.typed.trim()).dir })}</EmptyState>
		{:else if browser.listing}
			{#if browser.listing.parent && !browser.part}
				<!-- the label is a word, not "..": two dots have no ink height and sat 3px below the arrow -->
				<button class="row wide up" onclick={() => void enter(browser.listing!.parent!)}><Icon name="chevron-down" /><span>{t("상위 폴더")}</span></button>
			{/if}
			{#each browser.shown as d, i (d.path)}
				<button class="row wide" class:hl={i === browser.active} ondblclick={() => void choose(d.path)} onclick={() => void enter(d.path)} data-tip={t("한 번 누르면 열고, 두 번 누르면 바로 선택합니다")}>
					<Icon name="folder" /><span class="mono name">{d.name}</span>
				</button>
			{:else}
				<EmptyState as="p" tone="plain" compact>{browser.part ? t('"{name}"(으)로 시작하는 폴더가 없습니다', { name: browser.part }) : t("하위 폴더가 없습니다")}</EmptyState>
			{/each}
			{#if browser.listing.truncated}<EmptyState as="p" tone="plain" compact>{t("폴더가 너무 많아 일부만 보입니다. 위 경로 입력칸을 이용하세요.")}</EmptyState>{/if}
		{/if}
	</div>

	{#if browser.creating}
		<form
			class="mk"
			onsubmit={(e) => {
				e.preventDefault();
				void browser.mkdir();
			}}
		>
			<input class="mono" bind:value={browser.newName} placeholder={t("새 폴더 이름")} spellcheck="false" use:focus aria-label={t("새 폴더 이름")} />
			<Button size="sm" type="submit" disabled={!browser.newName.trim()}>{t("만들기")}</Button>
			<Button variant="ghost" size="sm" onclick={() => browser.cancelCreating()}>{t("취소")}</Button>
		</form>
	{/if}

	<DialogFooter rule wrap>
		{#snippet start()}
			<!-- the visible name beside the switch; a click on it flips the switch too, as a checkbox label did -->
			<span class="swrow"><Switch checked={browser.hidden} label={t("숨김 폴더")} onchange={(on) => { browser.hidden = on; void browser.go(browser.listing?.path); }} /><button type="button" class="swname" tabindex={-1} aria-hidden="true" onclick={() => { browser.hidden = !browser.hidden; void browser.go(browser.listing?.path); }}>{t("숨김 폴더")}</button></span>
			{#if !browser.creating}<Button variant="ghost" size="sm" onclick={() => browser.startCreating()} disabled={!browser.listing}><Icon name="plus" /> {t("새 폴더")}</Button>{/if}
		{/snippet}
		{#if mode === "default" && current?.saved}
			<Button variant="ghost" disabled={saving} onclick={async () => (await saveDefault(null)) && onclose()}>{t("처음 설정으로")}</Button>
		{:else if mode === "pick" && onreset}
			<Button variant="ghost" disabled={saving} onclick={() => { onreset(); onclose(); }}>{resetLabel ?? t("자동 설정으로")}</Button>
		{/if}
		<Button variant="primary" disabled={browser.creating || !browser.confirmedPath || saving} onclick={() => browser.confirmedPath && void choose(browser.confirmedPath)}>
			{mode === "pick" ? (confirmLabel ?? t("선택")) : mode === "default" ? t("기본값으로 저장") : t("여기서 시작")}
		</Button>
	</DialogFooter>
</Modal>

<style>
	.path,
	.mk {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.mk {
		padding: var(--dlg-gap-sm) var(--dlg-px);
		border-top: 1px solid var(--border);
	}
	.path {
		padding: 0 var(--dlg-px) var(--dlg-gap-sm);
	}
	input.mono,
	.mk input {
		flex: 1;
		min-width: 0;
		height: var(--control-h-sm);
		padding: 0 12px;
		font-size: var(--fs-sm);
		color: var(--text);
		background: var(--bg-elev);
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-control);
	}
	input.mono:focus,
	.mk input:focus {
		outline: none;
		border-color: var(--text-faint);
	}
	@media (max-width: 640px) {
		/* prevent iOS Safari auto-zoom on focus (design-system.md) */
		input.mono,
		.mk input {
			font-size: var(--fs-lg);
		}
	}
	.recent {
		display: flex;
		align-items: center;
		gap: var(--dlg-gap-sm);
		min-height: 36px; /* a chip row (28px) + 8px below */
		padding: 0 var(--dlg-px) var(--dlg-gap-sm);
	}
	.label {
		font-family: var(--mono);
		font-size: var(--fs-2xs);
		line-height: 16px;
		letter-spacing: 0.04em;
		color: var(--text-faint);
		flex: none;
	}
	/* the scroller clips on both axes: 4px of room (taken back by the margin) keeps the chips' focus ring whole */
	.chips {
		display: flex;
		gap: var(--dlg-gap-sm);
		margin: -4px;
		padding: 4px;
		min-width: 0;
		overflow-x: auto;
		overflow-y: hidden;
		scrollbar-width: none;
	}
	.chips::-webkit-scrollbar {
		display: none;
	}
	.favbtn {
		flex: none;
		display: grid;
		place-items: center;
		width: var(--control-h-sm);
		height: var(--control-h-sm);
		border-radius: var(--radius-control);
		color: var(--text-dim);
	}
	@media (hover: hover) {
		.favbtn:hover {
			background: var(--bg-hover);
			color: var(--text);
		}
	}
	.favbtn :global(svg) {
		width: 16px;
		height: 16px;
		fill: none;
	}
	.favbtn.on {
		color: var(--warn, #e5b53b);
	}
	.favbtn.on :global(svg) {
		fill: currentColor;
	}
	.list {
		flex: 1;
		min-height: 180px;
		overflow-x: hidden;
		overflow-y: auto;
		padding: 4px var(--dlg-px) 4px calc(var(--dlg-px) - 12px); /* rows carry their own 12px, so row text starts on the dialog edge */
		border-top: 1px solid var(--border);
		transition: opacity var(--motion-fast) var(--ease-std);
	}
	/* a notice sits directly in `.list` without `.row`'s 12px inner padding: restore the dialog's left edge */
	.list > :global(.notice) {
		margin: 8px 0 8px 12px;
	}
	.list.loading {
		opacity: 0.5;
	}
	.row {
		display: flex;
		align-items: center;
		gap: 8px;
		width: 100%;
		height: 36px;
		padding: 0 12px;
		border-radius: var(--radius);
		text-align: left;
		font-size: var(--fs-sm);
		line-height: 20px; /* whole-pixel label beside the folder glyph (rule 3) */
	}
	.row.hl {
		background: var(--bg-hover);
	}
	@media (hover: hover) {
		.row:hover {
			background: var(--bg-hover);
		}
	}
	.row.hl {
		box-shadow: inset 0 0 0 1.5px var(--border-strong);
	}
	.row :global(svg) {
		width: 16px;
		height: 16px;
		flex: none;
		stroke-width: 1.8;
		color: var(--text-faint);
	}
	.row.up :global(svg) {
		rotate: 90deg;
	}
	.name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.swrow {
		display: inline-flex;
		align-items: center;
		gap: 8px;
	}
	.swname {
		font-size: var(--fs-xs);
		line-height: 20px;
		color: var(--text-dim);
	}
	.flbl {
		line-height: 16px; /* whole pixels inside the 28px chip (1.55 gave 18.59) */
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
	}
</style>
