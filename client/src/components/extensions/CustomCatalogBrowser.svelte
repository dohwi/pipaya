<script lang="ts">
	import { onDestroy } from "svelte";
	import { errorText } from "../../lib/api";
	import { fetchCustomCatalog, localizedDescription, MAX_CUSTOM_CATALOG_URL, type CustomCatalog } from "../../lib/extensions/marketplace";
	import { getLang, t } from "../../lib/i18n";
	import { openExternal } from "../../lib/tauri";
	import Button from "../ui/Button.svelte";
	import EmptyState from "../ui/EmptyState.svelte";
	import FormField from "../ui/FormField.svelte";
	import ListGroup from "../ui/ListGroup.svelte";
	import ListItem from "../ui/ListItem.svelte";
	import Notice from "../ui/Notice.svelte";
	import SearchField from "../ui/SearchField.svelte";

	let address = $state("");
	let query = $state("");
	let result = $state.raw<CustomCatalog | null>(null);
	let loading = $state(false);
	let error = $state("");
	let request: AbortController | null = null;
	const shown = $derived((result?.entries ?? []).filter((entry) => {
		const q = query.trim().toLowerCase();
		return !q || `${entry.name} ${entry.id} ${localizedDescription(entry, getLang())}`.toLowerCase().includes(q);
	}));

	onDestroy(() => { request?.abort(); request = null; });

	async function load(event: SubmitEvent) {
		event.preventDefault();
		if (loading) return;
		const pending = request = new AbortController();
		const limit = setTimeout(() => pending.abort(), 15_000);
		loading = true;
		result = null;
		error = "";
		query = "";
		try {
			const next = await fetchCustomCatalog(address, pending.signal);
			if (request === pending && !pending.signal.aborted) result = next;
		} catch (cause) {
			if (request === pending && !pending.signal.aborted) error = errorText(cause);
		} finally {
			clearTimeout(limit);
			if (request === pending) {
				if (pending.signal.aborted) error = t("카탈로그 응답 시간이 초과되었습니다.");
				request = null;
				loading = false;
			}
		}
	}
</script>

<p class="hint custom-hint">{t("주소는 저장하지 않습니다. 목록과 홈페이지만 볼 수 있으며 앱에서 설치·업데이트할 수 없습니다.")}</p>
<form class="catalog-form" onsubmit={load} autocomplete="off">
	<FormField label={t("카탈로그 주소") + " (" + t("필수") + ")"} hint={t("CORS가 허용된 공개 HTTPS JSON 주소가 필요합니다.")}>
		<input class="field" type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck={false} maxlength={MAX_CUSTOM_CATALOG_URL} bind:value={address} disabled={loading} required placeholder="https://example.com/catalog.json" />
	</FormField>
	<div><Button size="sm" type="submit" disabled={!address.trim()} busy={loading}>{t("목록 불러오기")}</Button></div>
</form>
{#if error}<Notice tone="danger" animated role="alert">{error}</Notice>{/if}
{#if loading}<p class="hint" role="status">{t("목록을 불러오는 중…")}</p>{/if}
{#if result}
	<div class="catalog-meta" role="status">
		<strong>{result.name}</strong>
		<p class="hint">{t("카탈로그 출처: {origin}", { origin: result.origin })}</p>
		{#if result.description}<p class="hint">{result.description}</p>{/if}
	</div>
	{#if result.entries.length}
		<SearchField label={t("확장 검색")} bind:value={query} />
	{/if}
	{#if shown.length}
		<ListGroup title={t("검색 결과")} count={String(shown.length)}>
			{#each shown as entry (entry.id)}
				{@const desc = localizedDescription(entry, getLang())}
				<ListItem>
					{#snippet title()}<strong class="entry-name">{entry.name}</strong>{/snippet}
					{#snippet sub()}{entry.id} · v{entry.version}{/snippet}
					{#if desc}<p class="desc">{desc}</p>{/if}
					{#if entry.homepage}
						{@const page = entry.homepage}
						<a href={page} target="_blank" rel="noopener noreferrer" onclick={(event) => { event.preventDefault(); void openExternal(page); }}>{t("홈페이지 · {host}", { host: new URL(page).host })}</a>
					{/if}
				</ListItem>
			{/each}
		</ListGroup>
	{:else}
		<EmptyState tone="plain" compact>{result.entries.length ? t("일치하는 확장이 없습니다") : t("이 카탈로그에는 확장이 없습니다")}</EmptyState>
	{/if}
{/if}

<style>
	.catalog-form, .catalog-meta { display: flex; flex-direction: column; gap: 8px; }
	.catalog-meta, .custom-hint, .entry-name, .desc, a { overflow-wrap: anywhere; }
	.catalog-meta p, .custom-hint, .desc { margin: 0; }
</style>
