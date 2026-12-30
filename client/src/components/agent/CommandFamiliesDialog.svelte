<script lang="ts">
	import EmptyState from "../ui/EmptyState.svelte";
	import SearchField from "../ui/SearchField.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import { abortable } from "../../lib/abortable";
	import Notice from "../ui/Notice.svelte";
	import InlineFacts from "../ui/InlineFacts.svelte";
	import { isTouch } from "../../lib/format";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import { errorText, type Api } from "../../lib/api";
	import type { CommandFamily } from "../../lib/types";
	import DialogBody from "../ui/DialogBody.svelte";
	import ExtrasIntro from "../ui/ExtrasIntro.svelte";
	import ListGroup from "../ui/ListGroup.svelte";
	import ListItem from "../ui/ListItem.svelte";
	import Modal from "../ui/Modal.svelte";

	/** Every `/prefix:name` command the server's extensions offer for one folder (`pi.registerCommands`), e.g. prompt files. */
	let { dialog: target, api, onclose }: { dialog: { cwd: string }; api: Api; onclose: () => void } = $props();

	let data = $state<{ cwd: string; families: CommandFamily[] } | null>(null);
	let loading = $state(true);
	let error = $state("");
	let refresh = $state(0);
	let query = $state("");

	$effect(() => {
		refresh;
		// Files added or edited on disk arrive as skills_updated; a reloaded extension as extensions_updated.
		app.skillsTick;
		app.serverExtensionsTick;
		error = "";
		loading = true;
		return abortable((signal) => api.commandFamilies(target.cwd, signal), {
			ok: (list) => (data = list),
			fail: (e) => (error = errorText(e)),
			done: () => (loading = false),
		});
	});

	const total = $derived(data?.families.reduce((n, f) => n + f.entries.length, 0) ?? 0);
	const filter = $derived(query.trim().toLowerCase());
	const shown = $derived((data?.families ?? []).map((family) => {
		const { prefix, label, extension } = family;
		const entries = family.entries.filter(({ name, args, description }) =>
			!filter || [`/${prefix}:${name}`, label, extension, args, description].some((part) => part?.toLowerCase().includes(filter)),
		);
		return { ...family, entries };
	}).filter((family) => family.entries.length));
	const count = $derived(shown.reduce((n, f) => n + f.entries.length, 0));

	let tools = $state<HTMLDivElement>();
	function clear() {
		query = "";
		tools?.querySelector("input")?.focus();
	}
	function focusSearch(node: HTMLDivElement) {
		// A slow response must not take focus away from another control or open a touch keyboard.
		if (!isTouch() && node.closest("[role=dialog]") === document.activeElement) node.querySelector("input")?.focus();
	}

	const home = (p: string) => p.replace(/^\/home\/[^/]+/, "~");
</script>

<Modal roomy {onclose} title={t("확장 명령")} sub={data ? t("{n}개", { n: total }) : null} width="xl" maxHeight="760px" safeArea>
	{#snippet headerActions()}
		<IconButton icon="retry" label={t("새로고침")} tip onclick={() => refresh++} disabled={loading} />
	{/snippet}
	{#if total || query}
		<div class="tools" use:focusSearch bind:this={tools}>
			<div class="search">
				<SearchField label={t("명령 검색")} bind:value={query} />
				{#if query}<IconButton icon="x" size="sm" label={t("검색어 지우기")} tip onmousedown={(e) => e.preventDefault()} onclick={clear} />{/if}
			</div>
			{#if filter}<span class="count" role="status">{count}/{total}</span>{/if}
		</div>
	{/if}

	<DialogBody gap busy={loading}>
		<ExtrasIntro what={t("입력창에 /접두어:이름을 입력하면 서버가 명령을 실행합니다.")}>
			<span class="path mono" data-tip={data?.cwd ?? target.cwd}>{home(data?.cwd ?? target.cwd)}</span>
		</ExtrasIntro>
		{#if error}
			<Notice tone="warn" onretry={() => refresh++}>{error}</Notice>
		{/if}
		{#if !data && loading}
			<EmptyState loading />
		{:else if data}
			{#each shown as f (f.prefix)}
				<div class="family">
					<ListGroup title={f.label ?? f.prefix} count={t("{n}개", { n: f.entries.length })}>
						{#snippet extra()}<InlineFacts items={[f.extension]} />{/snippet}
						<ul class="list">
							{#each f.entries as e (e.name)}
								<li>
									<ListItem>
										{#snippet title()}
											<span class="name mono"><span class="prefix">/{f.prefix}:</span>{e.name}</span>
											{#if e.args}<span class="args mono">{e.args}</span>{/if}
										{/snippet}
										{#if e.description}<p class="desc">{e.description}</p>{/if}
									</ListItem>
								</li>
							{/each}
						</ul>
					</ListGroup>
				</div>
			{:else}
				<EmptyState>{total ? t("일치하는 명령이 없습니다.") : t("이 폴더에서 쓸 수 있는 확장 명령이 없습니다.")}</EmptyState>
			{/each}
		{/if}
	</DialogBody>
</Modal>

<style>
	.tools { display: flex; align-items: center; gap: 8px; padding: 0 var(--dlg-px) 12px; flex: none; }
	.search { position: relative; display: flex; align-items: center; flex: 1; min-width: 0; }
	.search :global(input) { padding-right: 40px; }
	.search :global(.iconbtn) { position: absolute; right: 4px; }
	.count { flex: none; color: var(--text-dim); font-size: var(--fs-xs); font-variant-numeric: tabular-nums; }
	.path { color: var(--text-dim); font-size: var(--fs-xs); line-height: 16px; overflow-wrap: anywhere; user-select: text; }
	.family { overflow-wrap: anywhere; }
	.family :global(.head) { flex-wrap: wrap; row-gap: 4px; }
	.family :global(.head > .title) { max-width: 100%; }
	.list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
	.name { user-select: all; }
	.prefix { color: var(--text-dim); }
	.args { font-size: var(--fs-xs); line-height: 20px; color: var(--text-dim); }
</style>
