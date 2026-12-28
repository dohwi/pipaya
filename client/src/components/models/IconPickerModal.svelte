<script lang="ts">
	import Notice from "../ui/Notice.svelte";
	import { onMount } from "svelte";
	import { errorText, type Api } from "../../lib/api";
	import { iconFileToBase64 } from "../../lib/model-icon-image";
	import Icon from "../ui/Icon.svelte";
	import { t } from "../../lib/i18n";
	import { ICON_ALIASES, ICON_LABEL, MAKER_ICONS, PIPAYA_ICON } from "../../lib/brand";
	import ModelLogo from "./ModelLogo.svelte";
	import PickerModal from "../ui/PickerModal.svelte";

	/**
	 * Pick an icon from a grid, like an emoji picker: search by name, click to pick (the caller closes). For a model,
	 * "Auto" follows the model id; for a connection (no `model`), "Default" is the pipaya mark.
	 */
	let {
		value,
		provider,
		model,
		api,
		onpick,
		onclose,
	}: {
		value: string | undefined;
		provider: string;
		/** The model the icon is for; left out = the connection's own logo. */
		model?: string;
		/** The server the model belongs to: uploaded images are stored there. */
		api: Api | null;
		onpick: (icon: string | undefined) => void;
		onclose: () => void;
	} = $props();

	let query = $state("");
	/** Images already uploaded to the server (so one picture can be reused by several models). */
	let uploaded = $state<string[]>([]);
	let listFailed = $state(false);
	let uploading = $state(false);
	let error = $state("");
	let file = $state<HTMLInputElement | null>(null);
	onMount(() => { void api?.listIcons().then((r) => (uploaded = r.icons)).catch(() => (listFailed = true)); });

	async function upload(e: Event) {
		const f = (e.currentTarget as HTMLInputElement).files?.[0];
		(e.currentTarget as HTMLInputElement).value = "";
		if (!f || !api) return;
		error = "";
		uploading = true;
		try {
			onpick((await api.uploadIcon(await iconFileToBase64(f))).icon);
		} catch (err) {
			error = errorText(err);
		} finally {
			uploading = false;
		}
	}
	const q = $derived(query.trim().toLowerCase());
	const forConnection = $derived(model === undefined);
	// a connection's "default" already is the pipaya mark: it is not offered twice
	const offered = $derived<string[]>(forConnection ? MAKER_ICONS : [PIPAYA_ICON, ...MAKER_ICONS]);
	const hits = $derived(offered.filter((k) => !q || `${k} ${ICON_LABEL[k]} ${ICON_ALIASES[k] ?? ""}`.toLowerCase().includes(q)));
	const autoLabel = $derived(forConnection ? t("기본") : t("자동"));
	const showAuto = $derived(!q || autoLabel.toLowerCase().includes(q) || (forConnection ? "default pipaya" : "auto").includes(q));
</script>

<PickerModal title={forConnection ? t("연결 로고") : t("아이콘")} {onclose} bind:query placeholder={forConnection ? t("로고 검색") : t("아이콘 검색")} width="s" minList="220px" empty={!showAuto && !hits.length ? t("일치하는 항목이 없습니다") : undefined}>
	{#snippet list()}
		{#if listFailed && !q}<Notice tone="warn" size="sm" role="status">{t("올린 이미지 목록을 불러오지 못했습니다")}</Notice>{/if}
		<div class="grid" role="group" aria-label={forConnection ? t("연결 로고") : t("아이콘")}>
			{#if showAuto}
				<button type="button" class="pk-opt cell" aria-pressed={!value} data-tip={autoLabel} onclick={() => onpick(undefined)}>
					<ModelLogo icon={forConnection ? PIPAYA_ICON : undefined} {provider} {model} size={26} colored /><span>{autoLabel}</span>
				</button>
			{/if}
			{#each hits as k (k)}
				{@const label = ICON_LABEL[k]}
				<button type="button" class="pk-opt cell" aria-pressed={value === k} data-tip={label} onclick={() => onpick(k)}>
					<ModelLogo icon={k} size={26} colored /><span>{label}</span>
				</button>
			{/each}
			{#if !q}
				{#each uploaded as u (u)}
					<button type="button" class="pk-opt cell" aria-pressed={value === u} data-tip={t("올린 이미지")} onclick={() => onpick(u)}>
						<ModelLogo conn={api?.connection} icon={u} size={26} /><span>{t("올린 이미지")}</span>
					</button>
				{/each}
				{#if api}
					<button type="button" class="pk-opt cell plus" disabled={uploading} data-tip={t("이미지 추가")} onclick={() => file?.click()}>
						<Icon name="plus" /><span>{uploading ? t("올리는 중…") : t("이미지 추가")}</span>
					</button>
				{/if}
			{/if}
		</div>
		{#if api && !q}
			<input bind:this={file} type="file" accept="image/png,image/jpeg,image/webp" hidden onchange={upload} />
			<p class="hint">{t("PNG·JPEG·WebP, 정사각형에 가까울수록 좋습니다. 서버에 저장되어 모든 기기에서 보입니다.")}</p>
			{#if error}<Notice tone="danger" size="sm">{error}</Notice>{/if}
		{/if}
	{/snippet}
</PickerModal>

<style>
	.grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(76px, 1fr));
		gap: 4px;
		padding: 4px 0;
	}
	.cell {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 4px;
		height: 72px;
		padding: 4px 4px;
		background: transparent;
		border: 1px solid transparent;
		border-radius: var(--radius-sm);
		color: var(--text-dim);
		font-size: var(--fs-2xs);
		transition: background var(--motion-fast) var(--ease-std);
	}
	/* whole pixels: the "normal" 17.05px label put the 26px logo above it at y +12.47 */
	.cell span {
		line-height: 16px;
		max-width: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.cell:is(:active, :global([data-touch-press])):enabled { background: var(--bg-press); }
	.cell:focus-visible {
		outline-offset: -2px; /* inside the cell, like the other picker rows: the grid fills its scroll box edge to edge */
		background: var(--bg-hover);
		color: var(--text);
	}
	@media (hover: hover) {
		.cell:hover {
			background: var(--bg-hover);
			color: var(--text);
		}
	}
	.cell[aria-pressed="true"] {
		border-color: var(--accent);
		background: var(--bg-hover);
		color: var(--text);
	}
	.plus {
		border: 1px dashed var(--border-strong);
	}
	.plus :global(svg) {
		width: 22px;
		height: 22px;
		stroke-width: 1.9;
	}
	/* on the search field's and the grid's left edge (it sat 4px inside them) */
	.hint {
		margin: 4px 0 0;
		line-height: 20px;
	}
</style>
