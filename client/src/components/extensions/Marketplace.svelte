<script lang="ts">
	import { untrack } from "svelte";
	import { backTrail } from "../../lib/back-steps.svelte";
	import { removalHint, type ServerExt } from "../../lib/server-extension";
	import IconButton from "../ui/IconButton.svelte";
	import ItemIcon from "../ui/ItemIcon.svelte";
	import { errorText, type Api } from "../../lib/api";
	import SearchField from "../ui/SearchField.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import Switch from "../ui/Switch.svelte";
	import CustomCatalogBrowser from "./CustomCatalogBrowser.svelte";
	import Button from "../ui/Button.svelte";
	import { getLang, t } from "../../lib/i18n";
	import Icon from "../ui/Icon.svelte";
	import Notice from "../ui/Notice.svelte";
	import EmptyState from "../ui/EmptyState.svelte";
	import Modal from "../ui/Modal.svelte";
	import DialogBody from "../ui/DialogBody.svelte";
	import RemoveExtensionConfirm from "./RemoveExtensionConfirm.svelte";
	import PairInstallConfirm from "./PairInstallConfirm.svelte";
	import Badge from "../ui/Badge.svelte";
	import VersionBump from "./VersionBump.svelte";
	import { hasMarketUpdate, fetchPackage, fetchStars, entryPageUrl, formatStars, localizedDescription, marketIconUrl, repoLoc, type MarketEntry } from "../../lib/extensions/marketplace";
	import type { ExtensionPackage } from "../../lib/extensions/schema";
	import type { ExtensionSource } from "../../lib/extensions/source";
	import { extensionUpdates } from "../../lib/extension-updates.svelte";
	import PreviewSwitch from "./PreviewSwitch.svelte";
	import { app } from "../../lib/store.svelte";
	import { openExternal } from "../../lib/tauri";

	/** Opens the code page in the system browser (Tauri) or a new tab, never inside the app's own webview. */
	function openPage(e: MouseEvent, url: string) {
		e.preventDefault();
		void openExternal(url);
	}

	const catalog = $derived(extensionUpdates.catalog);
	let { onservers, api, serverId = null, src, onchanged, onclose, onpick, initialQuery = "" }: { onservers: (entries: ServerExt[]) => void; /** Connection of the server being listed (the one picked in settings), not necessarily the open one */ api: Api | null; /** Id of that server; the open one when unset */ serverId?: string | null; /** Where client extensions are removed from: the host, or that server's idle list */ src: ExtensionSource; /** A server extension was installed or removed there: the caller reads its own lists again */ onchanged: () => void | Promise<void>; onclose: () => void; onpick: (pkg: ExtensionPackage, entry: MarketEntry) => void; initialQuery?: string } = $props();

	// svelte-ignore state_referenced_locally
	let query = $state(initialQuery);
	let source = $state<"official" | "custom">("official");
	const autoCheckLabel = $derived(t("공식 마켓 자동 조회"));
	let loading = $state(false);
	let error = $state("");
	let working = $state("");
	let canManage = $state(false);
	let serverHave = $state.raw(new Map<string, ServerExt>());
	let serverError = $state("");
	let readingServer = $state(false);
	const busy = $derived(!!working || loading || readingServer);
	backTrail({ place: () => source, key: (p) => p, restore: (p) => (source = p), ready: () => !working });
	const serverReady = $derived(!!api && !serverError);

	/** Whether a client extension is installed on the listed server */
	const installed = (id: string) => (void app.extensionStoreTick, app.clientExtensionsOf(serverId ?? app.serverId)).find((e) => e.id === id);
	const shown = $derived((catalog?.extensions ?? []).filter((e) => {
		const q = query.trim().toLowerCase();
		return !q || `${e.id} ${e.name} ${e.description} ${Object.values(e.descriptions ?? {}).join(" ")} ${e.author ?? ""}`.toLowerCase().includes(q);
	}));

	let stars = $state<Record<string, number>>({});

	$effect(() => {
		if (source !== "official") return;
		const list = catalog?.extensions ?? [];
		let live = true;
		for (const e of list) {
			const repo = repoLoc(e)?.repo;
			if (repo && stars[repo] === undefined) void fetchStars(repo).then((n) => { if (live && n !== undefined) stars[repo] = n; });
		}
		return () => { live = false; };
	});

	async function load(manual = false) {
		loading = true;
		error = "";
		try {
			await extensionUpdates.loadCatalog(manual);
		} catch (cause) {
			error = errorText(cause);
		} finally {
			loading = false;
		}
	}

	/** The server entry paired with a client entry (it names the client one as its companion). */
	const serverOf = (entry: MarketEntry) => catalog?.extensions.find((e) => e.kind === "server" && e.companion === entry.id && e.source.type === "git");
	/** The client entry that asked "install the server one too?" (only when its server half is not on the server yet). */
	let askingServer = $state("");

	function startClient(entry: MarketEntry) {
		const s = serverOf(entry);
		if (s && !serverHave.has(s.id) && serverReady) askingServer = entry.id;
		else void pick(entry);
	}

	/** With `both`, the server half goes in first; the client half then goes through the usual preview. */
	async function installClientWith(entry: MarketEntry, both: boolean) {
		askingServer = "";
		const s = both ? serverOf(entry) : undefined;
		if (s) {
			if (!api || s.source.type !== "git") return;
			working = entry.id;
			error = "";
			try {
				const { repo, dir, ref, commit } = s.source;
				await api.installServerExtension({ id: s.id, repo, ...(dir ? { dir } : {}), ref, commit });
				await Promise.all([refreshServer(), onchanged()]);
			} catch (cause) {
				error = errorText(cause);
				working = "";
				return;
			}
		}
		await pick(entry);
	}

	async function pick(entry: MarketEntry) {
		working = entry.id;
		error = "";
		try {
			onpick(await fetchPackage(entry), entry);
		} catch (cause) {
			error = errorText(cause);
		} finally {
			working = "";
		}
	}

	async function refreshServer() {
		const target = api;
		serverError = "";
		readingServer = !!target;
		if (!target) return;
		try {
			const { extensions, canManage: admin } = await target.serverExtensions();
			if (target !== api) return;
			canManage = admin === true;
			serverHave = new Map(extensions.map((e) => [e.name, e]));
			onservers(extensions);
		} catch (cause) {
			if (target === api) serverError = errorText(cause);
		} finally {
			if (target === api) readingServer = false;
		}
	}

	function refresh() {
		if (busy) return;
		void load(true);
		void refreshServer();
	}

	/** The server entry that asked "install the client one too?" (only when its client half is not installed yet). */
	let asking = $state("");
	const companionOf = (entry: MarketEntry) => (entry.companion ? catalog?.extensions.find((e) => e.id === entry.companion && e.kind === "client") : undefined);

	/** The other half of a pair, whichever side this entry is. */
	const pairOf = (entry: MarketEntry) => (entry.kind === "server" ? companionOf(entry) : serverOf(entry));
	const confirming = $derived(catalog?.extensions.find((e) => e.id === (asking || askingServer)));

	function startServer(entry: MarketEntry) {
		const c = companionOf(entry);
		if (c && !installed(c.id)) asking = entry.id;
		else void installServer(entry, false);
	}

	/** With `both`, the client half goes through the usual preview (permissions) right after the server half is in. */
	async function installServer(entry: MarketEntry, both: boolean) {
		if (!api || entry.source.type !== "git") return;
		asking = "";
		working = entry.id;
		error = "";
		try {
			const { repo, dir, ref, commit } = entry.source;
			await api.installServerExtension({ id: entry.id, repo, ...(dir ? { dir } : {}), ref, commit });
			await Promise.all([refreshServer(), onchanged()]);
			const c = both ? companionOf(entry) : undefined;
			if (c) onpick(await fetchPackage(c), c);
		} catch (cause) {
			error = errorText(cause);
		} finally {
			working = "";
		}
	}

	/** The entry whose removal is being confirmed (the settings choice is made there). */
	let removing = $state("");

	async function remove(entry: MarketEntry, keepSettings: boolean) {
		working = entry.id;
		error = "";
		try {
			if (entry.kind === "server") {
				if (!api) throw new Error(t("서버에 연결되어 있지 않습니다."));
				if (!canManage || serverHave.get(entry.id)?.removal !== "managed") { removing = ""; return; }
				try { await api.removeServerExtension(entry.id, keepSettings); }
				finally {
					removing = "";
					await Promise.all([refreshServer(), onchanged()]);
				}
			} else {
				await src.remove(entry.id, { keepSettings });
			}
			removing = "";
		} catch (cause) {
			error = errorText(cause);
		} finally {
			working = "";
		}
	}

	$effect(() => {
		if (source !== "official") return;
		const leave = extensionUpdates.viewCatalog();
		untrack(() => { if (!catalog) void load(); });
		return leave;
	});
	$effect(() => { if (source === "official") { serverHave = new Map(); void refreshServer(); } });
</script>

<Modal {onclose} title={t("마켓플레이스")} width="3xl" maxHeight="var(--dvh)" layer={3} portal safeArea>
	{#snippet headerActions()}{#if source === "official"}<IconButton icon="retry" label={t("새로고침")} tip onclick={refresh} disabled={busy} />{/if}{/snippet}
	<DialogBody gap>
		<SettingRow label={autoCheckLabel} hint={t("이 기기에서 백그라운드 및 확장 목록 자동 조회를 설정합니다. 꺼도 마켓을 직접 열거나 새로고침할 수 있습니다.")}>
			<Switch label={autoCheckLabel} checked={extensionUpdates.autoCheck} onchange={extensionUpdates.setAutoCheck} />
		</SettingRow>
		<Segmented label={t("카탈로그 선택")} value={source} options={[{ id: "official", label: t("공식 마켓") }, { id: "custom", label: t("사용자 카탈로그") }]} onchange={(value) => (source = value)} disabled={!!working}>
			{#snippet option(item)}<span class:chosen={!working && source === item.id}>{item.label}</span>{/snippet}
		</Segmented>
		{#if source === "official"}
		<div class="hints">
			<p class="hint">{catalog?.description || t("공개 카탈로그에서 확장을 찾아 설치합니다. 설치 전에 권한을 다시 확인합니다.")}</p>
			<p class="hint">{t("일부 확장은 서버의 모든 권한으로 실행됩니다. 코드를 읽어 본 뒤 설치하세요.")}</p>
		</div>
		<SearchField label={t("확장 검색")} bind:value={query} />
		{#if error}<Notice tone="danger" animated role="alert">{error}</Notice>{/if}
		{#if serverError}<Notice tone="danger" animated role="alert">{serverError}</Notice>{/if}
		{#if loading}<p class="hint" role="status">{t("목록을 불러오는 중…")}</p>{/if}
		<ul class="list">
			{#each shown as entry (entry.id)}
				{@const serverEntry = entry.kind === "server" ? serverHave.get(entry.id) : undefined}
				{@const have = entry.kind === "server" ? serverEntry : installed(entry.id)}
				{@const removalProblem = serverEntry ? removalHint(serverEntry, canManage) : ""}
				{@const repo = repoLoc(entry)?.repo}
				{@const star = repo ? stars[repo] : undefined}
				{@const page = entryPageUrl(entry)}
				{@const onGithub = !!page?.startsWith("https://github.com/")}
				{@const desc = localizedDescription(entry, getLang())}
				{@const newer = hasMarketUpdate(entry, have?.version)}
				<li class="item">
					<div class="top">
						<ItemIcon serverId={serverId ?? app.serverId} kind={entry.kind} id={entry.id} catalogIcon={marketIconUrl(entry)} large />
						<div class="identity">
							<strong class="name">{entry.name}</strong>
							{#if pairOf(entry)}{@const other = pairOf(entry)}
								<span class="pair" role="img" aria-label={t("‘{name}’ 확장과 함께 작동합니다.", { name: other?.name ?? "" })} title={t("‘{name}’ 확장과 함께 작동합니다.", { name: other?.name ?? "" })}><Icon name="clip" /></span>
							{/if}
							{#if entry.deprecated}<Badge tone="warn" title={entry.deprecated}>{t("지원 종료")}</Badge>{/if}
							{#if have && !newer}<Badge tone="info">{t("설치됨")}</Badge>{/if}
						</div>
						{#if newer && have?.version}<span class="ver"><VersionBump from={have.version} to={entry.version} /></span>{:else}<span class="ver">v{entry.version}</span>{/if}
					</div>
					{#if removalProblem}<p class="hint">{removalProblem}</p>{/if}
					{#if desc}<p class="desc">{desc}</p>{/if}
					{#if entry.deprecated}<p class="desc retired">{entry.deprecated}</p>{/if}
					<PreviewSwitch compact kind={entry.kind} id={entry.id} name={entry.name} disabled={busy} />
					<div class="foot">
						<p class="facts">
							{#if entry.author}<span>{entry.author}</span>{/if}
							{#if entry.license}<span>{entry.license}</span>{/if}
							{#if star !== undefined}<span class="star" title={t("GitHub 스타")}><Icon name="star" />{formatStars(star)}</span>{/if}
							{#if page}<a class="page" href={page} target="_blank" rel="noopener noreferrer" title={page} onclick={(e) => openPage(e, page)}><Icon name={onGithub ? "repo" : "globe"} />{onGithub ? "GitHub" : t("홈페이지")}</a>{/if}
						</p>
						{#if entry.kind === "client"}
							<div class="acts">
								<!-- a retired extension is not offered to new users; one already installed keeps its update -->
								{#if (!have && !entry.deprecated) || newer}
									<Button variant={newer ? "update" : "primary"} size="sm" disabled={busy} onclick={() => startClient(entry)}>
										{working === entry.id ? t("받는 중…") : newer ? t("업데이트") : t("설치")}
									</Button>
								{/if}
								{#if have}<Button size="sm" variant="danger" disabled={busy} aria-expanded={removing === entry.id} onclick={() => (removing = entry.id)}>{t("삭제")}</Button>{/if}
							</div>
						{:else}
							<div class="acts">
								{#if !have}
									<Button variant="primary" size="sm" disabled={busy || !serverReady || entry.source.type !== "git"} onclick={() => startServer(entry)}>
										{working === entry.id ? t("설치하는 중…") : t("설치")}
									</Button>
								{:else}
									{#if newer}
										<Button variant="update" size="sm" disabled={busy || !serverReady} onclick={() => installServer(entry, false)}>
											{working === entry.id ? t("업데이트하는 중…") : t("업데이트")}
										</Button>
									{/if}
									{#if !removalProblem}<Button size="sm" variant="danger" disabled={busy || !serverReady} aria-expanded={removing === entry.id} onclick={() => (removing = entry.id)}>{t("삭제")}</Button>{/if}
								{/if}
							</div>
						{/if}
					</div>
					{#if entry.deprecated && entry.replacedBy && have}
						{@const next = catalog?.extensions.find((e) => e.id === entry.replacedBy)}
						{#if next && !installed(next.id) && !serverHave.has(next.id)}
							<Notice tone="warn" size="sm" role="status">
								{t("‘{name}’ 확장으로 바꾸세요", { name: next.name })}
								{#snippet action()}<button type="button" disabled={busy || (next.kind === "server" && !serverReady)} onclick={() => (next.kind === "client" ? startClient(next) : startServer(next))}>{t("설치")}</button>{/snippet}
							</Notice>
						{/if}
					{/if}
					{#if entry.kind === "client" && have && askingServer !== entry.id}
						{@const s = serverOf(entry)}
						{#if s && !serverHave.has(s.id) && serverReady}
							<Notice tone="warn" size="sm" role="status">
								{t("‘{name}’ 확장 필요", { name: s.name })}
								{#snippet action()}<button type="button" disabled={busy} onclick={() => installServer(s, false)}>{t("설치")}</button>{/snippet}
							</Notice>
						{/if}
					{/if}
					{#if entry.kind === "server" && have && entry.companion && !installed(entry.companion) && asking !== entry.id}
						{@const c = companionOf(entry)}
						<Notice tone="warn" size="sm" role="status">
							{t("‘{name}’ 확장 필요", { name: c?.name ?? entry.companion })}
							{#snippet action()}{#if c}<button type="button" disabled={busy} onclick={() => pick(c)}>{t("설치")}</button>{/if}{/snippet}
						</Notice>
					{/if}
				</li>
			{:else}
				{#if catalog && !loading}<li class="none"><EmptyState tone="plain" compact>{t("일치하는 확장이 없습니다")}</EmptyState></li>{/if}
			{/each}
		</ul>
		{:else}
			<CustomCatalogBrowser />
		{/if}
	</DialogBody>
</Modal>

{#if removing}
	{@const target = catalog?.extensions.find((e) => e.id === removing)}
	{#if target}
		<RemoveExtensionConfirm name={target.name} busy={!!working} onkeep={() => remove(target, true)} onwipe={() => remove(target, false)} oncancel={() => (removing = "")} />
	{/if}
{/if}

{#if confirming}
	{@const other = pairOf(confirming)}
	{#if other}
		<PairInstallConfirm
			picked={{ name: confirming.name }}
			{other}
			onboth={() => (asking ? installServer(confirming, true) : installClientWith(confirming, true))}
			onsolo={() => (asking ? installServer(confirming, false) : installClientWith(confirming, false))}
			oncancel={() => { asking = ""; askingServer = ""; }}
		/>
	{/if}
{/if}

<style>
	.chosen { color: var(--info); }
	.hints { display: flex; flex-direction: column; gap: 4px; }
	.hints .hint { margin: 0; }
	.hint { overflow-wrap: anywhere; }
	.list { font-size: var(--fs-md); line-height: 20px; list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 320px), 1fr)); gap: 8px; }
	.item { display: flex; flex-direction: column; gap: 8px; padding: 12px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--bg-elev); }
	.top { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; min-width: 0; }
	.identity { flex: 1 1 96px; min-width: 0; display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; }
	.name { font-size: var(--fs-md); line-height: 20px; font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
	.ver { margin-left: auto; flex: none; max-width: 100%; overflow-wrap: anywhere; font-family: var(--mono); font-size: var(--fs-2xs); line-height: 16px; color: var(--text-faint); }
	/* Keep the preview choice together with its actions when a neighbouring title wraps. */
	.item > :global(.preview) { margin-top: auto; }
	.item:has(> :global(.preview)) > .foot { margin-top: 0; }
	.foot { display: flex; align-items: flex-end; justify-content: space-between; gap: 8px; margin-top: auto; }
	.foot .facts { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; margin: 0; min-width: 0; min-height: var(--control-h-sm); align-content: center; }
	.star { display: inline-flex; align-items: center; gap: 4px; }
	.star :global(svg) { width: 12px; height: 12px; fill: currentColor; stroke: none; }
	.page { display: inline-flex; align-items: center; gap: 4px; color: var(--info); text-decoration: none; border-radius: var(--radius-xs); }
	@media (hover: hover) { .page:hover { text-decoration: underline; text-underline-offset: 2px; } }
	.page :global(svg) { width: 12px; height: 12px; }
	.list :global(.btn svg) { width: 14px; height: 14px; flex: none; stroke-width: 2; }
	.desc { margin: 0; flex: 1; color: var(--text-dim); overflow-wrap: anywhere; }
	/* why it was retired: a smaller line under the description, which still says what it does */
	.desc.retired { flex: none; font-size: var(--fs-xs); line-height: 16px; color: var(--text-faint); }
	/* a retired card stays readable but steps back behind the live ones */
	.item:has(.retired) { background: transparent; }
	.foot :global(.btn) { flex: none; }
	.acts { display: flex; flex-wrap: wrap; justify-content: flex-end; align-items: center; gap: 8px 12px; flex: none; max-width: 100%; }
	.none { grid-column: 1 / -1; list-style: none; }
	.pair { flex: none; display: inline-flex; color: var(--text-faint); }
	.pair :global(svg) { width: 14px; height: 14px; }
</style>
