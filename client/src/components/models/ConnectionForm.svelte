<script lang="ts" module>
	export { localPresets, type LocalPreset } from "../../lib/connection-form";
</script>

<script lang="ts">
	import IconButton from "../ui/IconButton.svelte";
	import Button from "../ui/Button.svelte";
	import DialogFooter from "../ui/DialogFooter.svelte";
	import Notice from "../ui/Notice.svelte";
	import { t } from "../../lib/i18n";
	import { recentreOn } from "../../lib/dialog";
	import { backSteps } from "../../lib/back-steps.svelte";
	import { sheetPull } from "../../lib/sheet";
	import { errorText, type Api } from "../../lib/api";
	import { indexCatalog } from "../../lib/catalog-match";
	import ConnectionFields from "./ConnectionFields.svelte";
	import ConnectionKeys from "./ConnectionKeys.svelte";
	import ModelList from "./ModelList.svelte";
	import Modal from "../ui/Modal.svelte";
	import DiscardConfirm from "../shell/DiscardConfirm.svelte";
	import IconPickerModal from "./IconPickerModal.svelte";
	import CatalogPickerModal from "./CatalogPickerModal.svelte";
	import ModelPage from "./ModelPage.svelte";
	import type { CatalogInfo, CatalogModel, ConnectionResult, CustomProvider } from "../../lib/types";
	import { directRouter, proxyTierApi } from "../../lib/service-tier";
	import { applyMatch, collectModels, formFromProvider, headerError, keysError, keysPayload, newForm, newRow, parseLimit, slug, snapshot, type Form, type LocalPreset, type Row } from "../../lib/connection-form";

	/**
	 * The add / edit dialog for one custom (OpenAI- or Anthropic-compatible) connection: its address and format, and
	 * its models with their limits, capabilities and OpenRouter match. Opened by ModelConnections; `onsaved` runs after
	 * the server accepted it (the caller reloads), `onclose` when it is dismissed.
	 */
	let {
		api,
		start,
		onclose,
		onsaved,
		embedded = false,
		onhead,
	}: {
		api: () => Api | null;
		start: { kind: "new"; preset?: LocalPreset } | { kind: "edit"; provider: CustomProvider };
		onclose: () => void;
		onsaved: () => void;
		/**
		 * Draw only the form (body and footer) for a dialog that already exists, which owns the header and the close button:
		 * ConnectModal shows the "enter an address" step this way instead of opening a second dialog over itself.
		 */
		embedded?: boolean;
		/** Embedded: what the host's header should show now, and what its back arrow does (a model's page steps back to the connection first) */
		onhead?: (head: { title: string; sub?: string; back?: () => void; busy: boolean }) => void;
	} = $props();

	let busy = $state(false);
	let formError = $state("");
	let tests = $state<Record<string, ConnectionResult | "running">>({});
	const canTest = $derived(start.kind === "edit" && start.provider.configured);

	async function testModel(model: string) {
		const a = api();
		if (!a || !form || !model.trim()) return;
		tests[model] = "running";
		try {
			tests[model] = await a.testModel({ provider: form.id, model });
		} catch (e) {
			tests[model] = { ok: false, durationMs: 0, error: errorText(e) };
		}
	}

	let form = $state<Form | null>(null);
	/** Index of the model whose details are open inside the dialog; null = the connection page. */
	let editing = $state<number | null>(null);
	let fresh = $state(false);

	/** Esc steps back from a model's page to the connection first; a second Esc closes the dialog. */
	function escape() {
		if (editing !== null) closeModel();
		else close();
	}
	backSteps(() => (editing !== null ? 1 : 0), closeModel, () => !busy);
	/** Embedded: the host draws the header, so tell it what to say (a model's page names the model) and what its back arrow does. */
	$effect(() => {
		if (!embedded || !form) return;
		const r = editing !== null ? form.rows[editing] : undefined;
		onhead?.(
			editing !== null
				? { title: r?.name.trim() || r?.id.trim() || t("새 모델"), sub: t("모델 설정"), back: closeModel, busy }
				: { title: form.isNew ? t("직접 입력") : t("연결 수정"), back: () => close(), busy },
		);
	});

	/* ---------- OpenRouter catalog (autocomplete + match status) ---------- */

	let catalog = $state<CatalogModel[]>([]);
	/** How current the list is: when it was fetched, whether it came from OpenRouter, and why it did not. */
	let catalogInfo = $state<Omit<CatalogInfo, "models"> | null>(null);
	let catalogLoaded = $state(false);
	let catalogPending: Promise<void> | null = null;
	/** A refresh asked for by hand: the picker shows it instead of letting a second tap start another fetch. */
	let catalogRefreshing = $state(false);
	function loadCatalog(refresh: boolean): Promise<void> {
		const a = api();
		if (!a || (catalogLoaded && !refresh)) return Promise.resolve();
		catalogPending ??= a
			.catalog(refresh)
			.then((r) => {
				const { models, ...info } = r;
				catalog = models;
				catalogInfo = info;
				catalogLoaded = true;
			})
			.catch(() => {
				/* no catalog: everything stays manual */
			})
			.finally(() => {
				catalogPending = null;
			});
		return catalogPending;
	}
	const ensureCatalog = (): Promise<void> => loadCatalog(false);
	async function refreshCatalog() {
		if (catalogRefreshing) return;
		catalogRefreshing = true;
		try {
			await loadCatalog(true);
		} finally {
			catalogRefreshing = false;
		}
	}

	/* ---------- upstream model list ---------- */

	let discovering = $state(false);
	let discoverNote = $state("");
	/** Fetch the upstream's own /models and add what is not listed yet. Fetched models keep their id fixed. */
	async function discover(): Promise<boolean> {
		const a = api();
		const f = form;
		if (!a || !f) return false;
		formError = "";
		discoverNote = "";
		if (!f.baseUrl.trim()) return void (formError = t("Endpoint URL을 입력하세요.")), false;
		discovering = true;
		try {
			// A key typed into a new connection, else the first new key typed into the list, else the saved ones (the server picks).
			// A key typed into a list row goes out through that row's own proxy first, exactly as it will once saved.
			const row = f.apiKey.trim() ? undefined : f.keys.find((k) => !k.id && k.key.trim());
			const typed = f.apiKey.trim() || row?.key.trim() || "";
			const [res] = await Promise.all([a.discoverModels({ baseUrl: f.baseUrl.trim(), api: f.api, ...(f.isNew ? {} : { providerId: f.id }), ...(typed ? { apiKey: typed } : {}), ...(row ? { keyProxy: row.proxy.trim() } : {}), proxy: f.proxy.trim() }), ensureCatalog()]);
			f.rows = f.rows.filter((r) => r.id.trim() || r.name.trim());
			const have = new Set(f.rows.map((r) => r.id.trim()));
			let added = 0;
			for (const m of res.models) {
				if (have.has(m.id)) {
					const existing = f.rows.find((r) => r.id.trim() === m.id);
					if (existing) existing.fromUpstream = true;
					continue;
				}
				const row: Row = { ...newRow(), id: m.id, name: m.name ?? "", fromUpstream: true };
				const hit = matchOf(m.id);
				if (hit) applyMatch(row, hit);
				f.rows.push(row);
				added++;
			}
			discoverNote = added ? t("{n}개 모델을 불러왔습니다.", { n: added }) : t("새로 추가할 모델이 없습니다.");
			return true;
		} catch (e) {
			formError = errorText(e);
			return false;
		} finally {
			discovering = false;
		}
	}
	const index = $derived(indexCatalog(catalog));
	/** The catalog entry a model id resolves to, like the server does (lib/catalog-match.ts). */
	const matchOf = (id: string): CatalogModel | undefined => index.match(id);
	/** The catalog entry a row is matched to: the explicit choice, else the name match. null = manual. */
	const matchedOf = (r: Row): CatalogModel | null => {
		if (r.catalogId === null) return null;
		if (r.catalogId !== undefined) return index.byId(r.catalogId) ?? null;
		return matchOf(r.id) ?? null;
	};
	let matchFor = $state<number | null>(null);
	let iconFor = $state<number | null>(null);
	/** The connection's own logo is being picked. */
	let logoPicking = $state(false);
	/**
	 * Whether the server keeps a connection's own logo: one that lists the agent CLIs' logos with its providers does
	 * (an older one rejects the field, and with it the whole save). Unknown until asked: no logo button meanwhile.
	 */
	let logoSupported = $state(false);
	$effect(() => {
		const a = api();
		let live = true;
		void a?.providers().then((list) => { if (live) logoSupported = list.some((p) => p.id.startsWith("acp-") && !!p.icon); }, () => {});
		return () => { live = false; };
	});


	function begin(next: Form) {
		void ensureCatalog();
		formError = "";
		discoverNote = "";
		editing = null;
		form = next;
	}

	function openModel(i: number, isFresh = false) {
		formError = "";
		fresh = isFresh;
		editing = i;
	}
	function addModel() {
		if (!form) return;
		form.rows.push(newRow());
		openModel(form.rows.length - 1, true);
	}
	/** Back to the connection page; a just-added model that was left blank is dropped. */
	function closeModel() {
		if (form && editing !== null) {
			const r = form.rows[editing];
			if (fresh && r && !r.id.trim() && !r.name.trim()) form.rows.splice(editing, 1);
		}
		formError = "";
		fresh = false;
		editing = null;
	}
	function removeModel() {
		if (!form || editing === null) return;
		form.rows.splice(editing, 1);
		fresh = false;
		editing = null;
	}
	function removeAt(i: number) {
		form?.rows.splice(i, 1);
	}
	function pruneMissing() {
		if (form) form.rows = form.rows.filter((r) => !r.unavailable);
	}
	function onName(v: string) {
		if (!form) return;
		form.name = v;
		if (form.isNew && !form.idTouched) form.id = slug(v);
	}

	function submit(e: SubmitEvent) {
		e.preventDefault();
		void save();
	}

	/** Validate the form and build the models payload. An explicit save (`strict`) jumps to the model that needs fixing. */
	function collect(f: Form, strict: boolean) {
		const res = collectModels(f, strict, (r) => matchedOf(r)?.id, catalogLoaded);
		if ("error" in res && strict && res.at !== undefined) editing = res.at;
		return res;
	}

	/* ---------- unsaved changes ---------- */

	/** The form as the dialog opened it; closing with anything different asks first. */
	let initial = "";
	let confirmClose = $state(false);
	const dirty = () => !!form && snapshot(form) !== initial;

	/** A connection can be saved without models; a new one with none listed tries the upstream's list but never depends on it. */
	async function save() {
		const a = api();
		const f = form;
		if (!a || !f) return;
		if (editing !== null) return closeModel(); // Enter inside a model page just goes back
		formError = "";
		confirmClose = false;
		const invalid = headerError(f) ?? keysError(f);
		if (invalid) return void (formError = invalid);
		// A new connection with no models yet tries to read them from its upstream; if that fails it is still saved, empty.
		if (!f.rows.some((r) => r.id.trim())) {
			busy = true;
			await discover();
			busy = false;
			formError = "";
		}
		f.rows = f.rows.filter((r) => r.id.trim() || r.name.trim());
		const res = collect(f, true);
		if ("error" in res) return void (formError = res.error);
		const out = res.out;
		busy = true;
		try {
			// A new connection's single key goes through the credential route below (as before); an existing one sends its list.
			await a.saveCustomProvider(f.id, { name: f.name.trim(), baseUrl: f.baseUrl.trim(), api: f.api, authRequired: f.authRequired, ...(f.icon ? { icon: f.icon } : {}), ...(parseLimit(f.maxConcurrent) ? { maxConcurrent: parseLimit(f.maxConcurrent)! } : {}), proxy: f.proxy.trim(), ...(f.isNew ? {} : { keys: keysPayload(f) }), models: out });
			if (f.isNew && f.authRequired && f.apiKey.trim()) {
				try {
					await a.setCredential(f.id, f.apiKey.trim());
				} catch (err) {
					// The connection exists now: stay in the dialog as an edit so the key can be added from the list.
					f.isNew = false;
					f.apiKey = "";
					formError = t("연결은 저장했지만 키를 저장하지 못했습니다: {error}", { error: errorText(err) });
					return;
				}
			}
			onsaved();
		} catch (err) {
			formError = errorText(err);
		} finally {
			busy = false;
		}
	}


	// svelte-ignore state_referenced_locally
	if (start.kind === "edit") begin(formFromProvider(start.provider));
	// svelte-ignore state_referenced_locally
	else begin(newForm(start.preset));
	// svelte-ignore state_referenced_locally
	if (form) initial = snapshot(form);
	/** Closing with unsaved edits asks first (save / discard / keep editing); `force` discards. */
	const close = (force = false) => {
		if (!force && !busy && dirty()) {
			confirmClose = true;
			return;
		}
		form = null;
		onclose();
	};
</script>

{#snippet pickers(form: Form)}
		{#if confirmClose}
			<DiscardConfirm onsave={() => { confirmClose = false; void save(); }} oncancel={() => (confirmClose = false)} ondiscard={() => close(true)} />
		{/if}
		{#if matchFor !== null && form.rows[matchFor]}
			{@const mr = form.rows[matchFor]!}
			<CatalogPickerModal
				{catalog}
				info={catalogInfo}
				refreshing={catalogRefreshing}
				onrefresh={refreshCatalog}
				value={matchedOf(mr)?.id ?? null}
				suggested={matchOf(mr.id)}
				onpick={(c) => { applyMatch(mr, c); matchFor = null; }}
				onclose={() => (matchFor = null)}
			/>
		{/if}
		{#if iconFor !== null && form.rows[iconFor]}
			{@const ir = form.rows[iconFor]!}
			<IconPickerModal api={api()} value={ir.icon} provider={form.id} model={ir.id} onpick={(i) => { ir.icon = i; iconFor = null; }} onclose={() => (iconFor = null)} />
		{/if}
		{#if logoPicking}
			<IconPickerModal api={api()} value={form.icon} provider={form.id} onpick={(i) => { form.icon = i; logoPicking = false; }} onclose={() => (logoPicking = false)} />
		{/if}
{/snippet}

{#snippet editor(form: Form)}
	<!-- the connection and one model's page are two pages: centre the dialog again on each switch -->
	<form class="fform" onsubmit={submit} use:recentreOn={editing}>
		{#if !embedded}
			<header use:sheetPull={{ onclose: () => !busy && close(), disabled: busy }}>
				{#if editing !== null}
					{@const r = form.rows[editing]}
					<IconButton icon="chevron-left" label={t("연결로 돌아가기")} class="back" onclick={closeModel} />
					<div class="ftitle">
						<h3>{r?.name.trim() || r?.id.trim() || t("새 모델")}</h3>
						<span class="fsub">{t("모델 설정")}</span>
					</div>
				{:else}
					<div class="ftitle">
						<h3>{form.isNew ? t("연결 추가") : t("연결 수정")}</h3>
						{#if !form.isNew}<span class="mono fsub">{form.id}</span>{/if}
					</div>
				{/if}
				<IconButton icon="x" label={t("닫기")} onclick={() => close()} disabled={busy} />
			</header>
		{/if}

		<div class="fbody">
			{#if editing !== null}
				{@const r = form.rows[editing]}
				{#if r}
					<ModelPage {r} router={directRouter(form.baseUrl)} proxyTiers={!directRouter(form.baseUrl) && proxyTierApi(form.api)} providerId={form.id} connection={api()?.connection} {catalogLoaded} matched={matchedOf(r)} {fresh} onpickmatch={() => (matchFor = editing)} onpickicon={() => (iconFor = editing)} onremove={removeModel} />
				{/if}
			{:else}
				<ConnectionFields {form} onname={onName} connection={api()?.connection} onpicklogo={logoSupported || form.icon ? () => (logoPicking = true) : undefined} />
				{#if !form.isNew}<ConnectionKeys {form} {api} {busy} />{/if}
				<ModelList
					{form}
					connection={api()?.connection}
					{busy}
					{discovering}
					note={discoverNote}
					{catalogLoaded}
					{matchedOf}
					{canTest}
					{tests}
					ontest={testModel}
					onopen={openModel}
					onadd={addModel}
					ondiscover={discover}
					onremove={removeAt}
					onprune={pruneMissing}
				/>
			{/if}
		</div>

		<DialogFooter rule safe wrap>
			{#snippet above()}
				{#if formError}<Notice tone="danger" animated>{formError}</Notice>{/if}
			{/snippet}
			{#if editing !== null}
				<Button variant="primary" onclick={closeModel}>{t("완료")}</Button>
			{:else}
				<Button variant="ghost" onclick={() => close()} disabled={busy}>{t("취소")}</Button>
				<Button variant="primary" type="submit" disabled={busy}>{busy ? (form.isNew ? t("확인 중…") : t("저장 중…")) : t("저장")}</Button>
			{/if}
		</DialogFooter>
	</form>
	{@render pickers(form)}
{/snippet}

{#if form}
	{#if embedded}
		{@render editor(form)}
	{:else}
		<!-- nested inside another (transformed) modal, so lifted to <body> to stay fixed to the viewport -->
		<Modal onclose={() => close()} onescape={escape} dismissible={!busy} label={form.isNew ? t("연결 추가") : t("연결 수정")} width="l" maxHeight="760px" layer={4} portal>
			{@render editor(form)}
		</Modal>
	{/if}
{/if}

<style>
	/* ---------- edit dialog ---------- */
	.fform {
		display: flex;
		flex-direction: column;
		min-height: 0;
		flex: 1;
	}
	.fform > header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		padding: var(--dlg-head-t) calc(var(--dlg-px) - 9.5px) var(--dlg-head-b) var(--dlg-px); /* 19px glyph lands on the body's right line */
		border-bottom: 1px solid var(--border);
	}
	.ftitle {
		flex: 1;
		display: flex;
		align-items: center; /* the small sub on the title's centre line, not its baseline (design-system.md) */
		gap: 8px;
		min-width: 0;
	}
	.ftitle h3 {
		margin: 0;
		font-size: var(--fs-xl);
		line-height: 28px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	@media (max-width: 640px) {
		/* align with ModalHeader's mobile padding so the grabber sits cleanly above the title */
		.fform > header {
			padding: var(--dlg-head-t) calc(var(--dlg-px) - 9.5px) 8px var(--dlg-px); /* 16px top keeps the grabber 6px clear */
		}
	}
	.fsub {
		font-size: var(--fs-xs);
		line-height: 16px; /* whole pixels beside the title (1.55 gave 18.59 and a 0.3px offset) */
		color: var(--text-faint);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.fbody {
		display: flex;
		flex-direction: column;
		gap: 24px;
		padding: var(--dlg-body-t) var(--dlg-px) var(--dlg-body-b);
		overflow-x: hidden;
		overflow-y: auto;
		min-height: 0;
		scroll-padding-block: 8px;
	}
	:global(.iconbtn.back) {
		margin-left: -9.5px; /* the 38px button holds a 19px glyph 9.5px in: the glyph's left edge lands on the gutter, like the close glyph on the right (was -8: 1.5px in) */
	}

</style>
