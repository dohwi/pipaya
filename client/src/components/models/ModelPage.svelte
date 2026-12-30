<script lang="ts">
	import { thinkingLabel } from "../../lib/thinking";
	import { focusOnDesktop } from "../../lib/focus";
	import Button from "../ui/Button.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import { t, tc } from "../../lib/i18n";
	import { ICON_LABEL } from "../../lib/brand";
	import { isImageIcon } from "../../lib/model-icon-image";
	import { ALL_LEVELS, isLastLevel, shownLevels, toggleLevel, type Row } from "../../lib/connection-form";
	import TierOptions from "./TierOptions.svelte";
	import { Api } from "../../lib/api";
	import type { CatalogModel, ThinkingLevel } from "../../lib/types";
	import Icon from "../ui/Icon.svelte";
	import Badge from "../ui/Badge.svelte";
	import Switch from "../ui/Switch.svelte";
	import { CAPS } from "../../lib/model-caps";
	import { EXTRA_TIERS, tierLabel } from "../../lib/service-tier";
	import type { ServiceTier } from "../../lib/types";
	import ModelLogo from "./ModelLogo.svelte";
	import ModelCompactionSection from "./ModelCompactionSection.svelte";

	/**
	 * One model's page inside the connection dialog: id, OpenRouter match, display name and icon, limits, capabilities
	 * and thinking levels. Edits go straight into `r` (the dialog's own row); the pickers and delete are the dialog's.
	 */
	let {
		r = $bindable(),
		providerId,
		router,
		proxyTiers,
		connection,
		catalogLoaded,
		matched,
		fresh,
		onpickmatch,
		onpickicon,
		onremove,
	}: {
		r: Row;
		providerId: string;
		router: boolean;
		/** The connection can pass a speed on: an OpenAI-format proxy that is not OpenRouter (CLIProxyAPI and the like) */
		proxyTiers: boolean;
		connection: Api["connection"] | undefined;
		catalogLoaded: boolean;
		/** The OpenRouter model `r` is matched to; null = manual */
		matched: CatalogModel | null;
		/** Just added: focus the id field */
		fresh: boolean;
		onpickmatch: () => void;
		onpickicon: () => void;
		onremove: () => void;
	} = $props();

	const uid = $props.id();
	/** The three abilities an owner switches on. Reasoning stays in place but off while the model draws pictures, so the rows never shift under the pointer. */
	const capRows = $derived([
		{ ...CAPS.reasoning, on: r.reasoning && !r.imageGeneration, disabled: !!r.imageGeneration, set: (on: boolean) => (r.reasoning = on) },
		{ ...CAPS.vision, on: r.vision, disabled: false, set: (on: boolean) => (r.vision = on) },
		{ ...CAPS.image, on: !!r.imageGeneration, disabled: false, set: (on: boolean) => { r.imageGeneration = on; if (on) r.reasoning = false; } },
	]);
	const catalogApi = $derived(connection ? new Api(connection) : null);
	const upstream = $derived(r.upstreamId === r.id.trim() && !r.unavailable);
	const iconName = $derived(r.icon ? (isImageIcon(r.icon) ? t("올린 이미지") : (ICON_LABEL[r.icon] ?? r.icon)) : t("자동"));
	/** The strengths this model really offers (the owner's own list or the matched catalog's), in canonical order. */
	const levels = $derived(shownLevels(r, matched));
	/** The speeds OpenRouter lists for the matched model (what a proxy model follows until its owner changes it). */
	type Extra = (typeof EXTRA_TIERS)[number];
	let catalogTiers = $state<Extra[]>([]);
	$effect(() => {
		catalogTiers = [];
		const id = matched?.id;
		if (!proxyTiers || !id || !catalogApi) return;
		const controller = new AbortController();
		catalogApi.scoped(controller.signal).catalogTiers(id).then((res) => { if (!controller.signal.aborted) catalogTiers = EXTRA_TIERS.filter((x) => res.tiers.includes(x)); }).catch(() => {});
		return () => controller.abort();
	});
	/** Following the catalog: no list of its own and a match. Like the strengths, a tap narrows it into the owner's own list. */
	const follows = $derived(!r.serviceTiers && !!matched);
	const offered = $derived<Extra[]>(r.serviceTiers ?? (matched ? catalogTiers : []));
	function toggleTier(id: Extra) {
		const next = EXTRA_TIERS.filter((x) => (x === id ? !offered.includes(x) : offered.includes(x)));
		// Picking exactly the catalog's speeds again means "follow the catalog"; without a match none left means none.
		const same = !!matched && next.length === catalogTiers.length && next.every((x) => catalogTiers.includes(x));
		r.serviceTiers = same ? undefined : matched ? next : next.length ? next : undefined;
		if (r.defaultServiceTier && (!next.length || (r.defaultServiceTier !== "default" && !(next as ServiceTier[]).includes(r.defaultServiceTier)))) r.defaultServiceTier = undefined;
	}
	/** "새 대화 기본 강도: 자동" unless a strength this model offers was chosen. */
	const fallbackLevel = $derived<"auto" | ThinkingLevel>(levels.includes(r.defaultThinkingLevel as ThinkingLevel) ? r.defaultThinkingLevel! : "auto");
</script>

	<section class="fsec set-group" tabindex="-1" use:focusOnDesktop={!fresh} aria-label={t("모델 설정")}>
		<label>
			<span class="idlabel" id="{uid}-id">{t("모델 ID")}{#if upstream}<Badge tone="neutral" size="sm"><Icon name="server" />{t("업스트림 제공")}</Badge>{/if}</span>
			<input class="field mono" bind:value={r.id} aria-labelledby="{uid}-id" placeholder="upstream-model-id" autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="{uid}-help" use:focusOnDesktop={fresh} />
			<small id="{uid}-help" class="hint">{t("업스트림이 제공하는 ID입니다. 요청에 그대로 쓰이므로 OpenRouter 선택으로 바뀌지 않습니다.")}</small>
		</label>
		{#if catalogLoaded}
			{@const hit = matched}
			<div class="matchrow">
				<span class="mlabel" id="{uid}-match">
					{t("OpenRouter에서 찾은 모델")}
					{#if hit}<Badge tone="neutral" size="sm">{r.catalogId === undefined ? t("자동") : t("선택됨")}</Badge>{/if}
				</span>
				<button type="button" class="mtrigger wide" aria-haspopup="dialog" aria-labelledby="{uid}-match {uid}-value" onclick={onpickmatch}>
					{#if hit}
						<Icon name="check" />
						<span id="{uid}-value" class="mono mtext">{hit.id}</span>
					{:else}
						<Icon name="unlink" />
						<span id="{uid}-value" class="mtext dim">{t("수동 입력")}</span>
					{/if}
					<Icon name="chevron-down" />
				</button>
				{#if hit && r.imageGeneration}
					<p class="hint note src ok"><Icon name="check" /> {t("이미지를 만드는 모델입니다")}</p>
				{:else if hit && hit.reasoning && r.reasoning}
					<p class="hint note src ok"><Icon name="check" /> <span>{t("추론 강도:")} <span class="mono">{hit.levels.map(thinkingLabel).join(", ")}</span></span></p>
				{:else if !hit && r.catalogId === undefined && r.id.trim() && !r.imageGeneration}
					<p class="hint note src bad"><Icon name="alert" /> {t("OpenRouter에서 자동으로 찾지 못했습니다. 모델을 직접 고르거나 아래 값을 입력하세요.")}</p>
				{/if}
			</div>
			{#if !router && !proxyTiers && hit && !r.imageGeneration && catalogApi}
				{#key hit.id}<TierOptions api={catalogApi} model={hit.id} />{/key}
			{/if}
		{/if}
		<div class="namerow">
			<button type="button" class="iconpick" onclick={onpickicon} aria-label={`${t("아이콘")}: ${iconName}`} data-tip={`${t("아이콘")}: ${iconName}`}>
				<span class="mlogo"><ModelLogo conn={connection} icon={r.icon} provider={providerId} model={r.id} size={20} /></span>
				<Icon name="chevron-down" />
			</button>
			<label>
				<span>{t("표시 이름")} <em>({tc("optional", "선택")})</em></span>
				<input class="field" bind:value={r.name} placeholder={t("ID와 같으면 비워 두세요")} autocomplete="off" />
			</label>
		</div>
	</section>
	<section class="fsec set-group">
		<div class="section-label">{t("기능")}</div>
		<!-- one switch per ability, like every other on/off setting: a row of pressed chips read as badges, not as toggles -->
		<div class="capsw">
			{#each capRows as c (c.key)}
				<div class="caprow" class:on={c.on} class:off={c.disabled}>
					<span class="capic" aria-hidden="true"><Icon name={c.icon} /></span>
					<span class="captext">
						<b>{t(c.label)}</b>
						<small id="{uid}-{c.key}">{c.disabled ? t("이미지 생성 모델은 추론하지 않습니다") : t(c.hint)}</small>
					</span>
					<Switch checked={c.on} disabled={c.disabled} label={t(c.label)} describedby="{uid}-{c.key}" onchange={c.set} />
				</div>
			{/each}
		</div>
		<p class="hint note">{r.imageGeneration ? t("그림만 그리는 모델입니다. 에이전트 설정에서 이미지 모델로 고르세요.") : t("기본은 글로 대화하는 채팅 모델입니다. 켠 기능만 모델에 표시됩니다.")}</p>
		{#if r.imageGeneration}
			<div class="section-label">{t("이미지 API")}</div>
			<Segmented label={t("이미지 API")} value={r.imageApi ?? "auto"}
				options={[{ id: "auto", label: t("자동") }, { id: "openai-images", label: "OpenAI" }, { id: "openrouter-images", label: "OpenRouter" }] as const}
				onchange={(v) => (r.imageApi = v === "auto" ? undefined : v)} />
			<p class="hint note">{t("보통은 자동으로 두세요. 프록시에서 그림이 생성되지 않으면 지원하는 API를 고르세요.")}</p>
		{/if}
	</section>
	{#if r.reasoning && !r.imageGeneration}
		{@const shown = shownLevels(r, matched)}
		<section class="fsec set-group">
			<div class="section-label">{t("선택 가능한 추론 강도")}</div>
			<div class="stack">
			<Segmented scale size="sm"
				label={t("선택 가능한 추론 강도")}
				options={ALL_LEVELS.map((l) => ({ id: l, label: thinkingLabel(l), level: l, disabled: isLastLevel(r, matched, l), title: isLastLevel(r, matched, l) ? t("하나는 남겨 두어야 합니다") : undefined }))}
				value={shown}
				onchange={(l) => toggleLevel(r, matched, l)}
			/>
			<p class="hint note">
				{#if r.thinkingLevels.length}
					{t("고른 강도만 이 모델에서 선택할 수 있습니다.")}
				{:else if matched}
					{t("OpenRouter에서 찾은 모델이 지원하는 강도를 따릅니다. 눌러서 제외할 수 있습니다.")}
				{:else}
					{t("고르지 않으면 모델 이름으로 자동 설정하고, 찾지 못하면 Minimal부터 High까지 보여줍니다.")}
				{/if}
			</p>
			</div>

			<div class="section-label next">{t("새 대화 기본 강도")}</div>
			<div class="stack">
			<Segmented scale size="sm"
				label={t("새 대화 기본 강도")}
				options={[{ id: "auto" as const, label: t("자동") }, ...levels.map((l) => ({ id: l, label: thinkingLabel(l), level: l }))]}
				value={fallbackLevel}
				onchange={(l) => (r.defaultThinkingLevel = l === "auto" ? undefined : l)}
			/>
			<p class="hint note">{r.defaultThinkingLevel ? t("이 모델로 새 대화를 시작하면 {level}로 시작합니다.", { level: thinkingLabel(r.defaultThinkingLevel) }) : t("자동이면 이 기기의 지난 강도로 시작합니다.")}</p>
			</div>
		</section>
	{/if}
	{#if router && !r.imageGeneration && r.id.trim() && catalogApi}
		<section class="fsec set-group">
			<TierOptions api={catalogApi} model={r.id.trim()} label={t("새 대화 기본 속도")} value={r.defaultServiceTier ?? null} onchange={v => (r.defaultServiceTier = v ?? undefined)} />
		</section>
	{:else if proxyTiers && !r.imageGeneration}
		<section class="fsec set-group">
			<div class="section-label">{t("선택 가능한 속도")}</div>
			<div class="stack">
			<Segmented scale size="sm"
				label={t("선택 가능한 속도")}
				options={EXTRA_TIERS.map((id) => ({ id, label: tierLabel(id), tone: id === "flex" ? undefined : "warn" as const }))}
				value={offered}
				onchange={toggleTier}
			/>
			<p class="hint note">
				{#if follows && offered.length}
					{t("OpenRouter에서 찾은 모델이 지원하는 속도를 따르고, 고른 속도를 service_tier로 그대로 보냅니다. 프록시가 처리하지 않는 모델이면 눌러서 끄세요.")}
				{:else if offered.length}
					{t("고른 속도를 service_tier로 그대로 보냅니다. 고속 등급은 추가 요금이 들 수 있습니다.")}
				{:else if matched && !r.serviceTiers}
					{t("OpenRouter에서 찾은 모델은 속도 등급을 지원하지 않습니다.")}
				{:else}
					{t("프록시가 속도 지정(service_tier)을 처리하는 모델만 켜세요. CLIProxyAPI는 GPT 모델에서 fast를 처리합니다.")}
				{/if}
			</p>
			{#if follows && (offered.includes("priority") || offered.includes("ultrafast"))}
				<p class="hint note src cost"><Icon name="alert" /> {t("고속 등급은 추가 요금이 들 수 있습니다.")}</p>
			{/if}
			</div>
			{#if offered.length && catalogApi}
				<div class="next">
					<TierOptions api={catalogApi} model={r.id.trim()} offered={offered} proxy label={t("새 대화 기본 속도")} value={r.defaultServiceTier ?? null} onchange={v => (r.defaultServiceTier = v ?? undefined)} />
				</div>
			{/if}
		</section>
	{/if}
	{#if !r.imageGeneration}
	<section class="fsec set-group">
		<div class="section-label">{t("제한")}</div>
		<div class="grid2">
			<label>
				<span>{t("컨텍스트 크기")}</span>
				<input class="field mono" inputmode="numeric" bind:value={r.contextWindow} />
			</label>
			<label>
				<span>{t("최대 출력")}</span>
				<input class="field mono" inputmode="numeric" bind:value={r.maxTokens} />
			</label>
		</div>
		<label>
			<span>{t("동시 요청 수")} <em>({tc("optional", "선택")})</em></span>
			<input class="field mono" inputmode="numeric" bind:value={r.maxConcurrent} placeholder={t("연결 설정을 따름")} autocomplete="off" />
		</label>
		<p class="hint note">{t("이 모델에만 따로 거는 제한입니다. 연결의 동시 요청 수 안에서 적용됩니다.")}</p>
	</section>
	<ModelCompactionSection bind:value={r.compaction} {connection} />
	{/if}
	<Button variant="ghost" class="danger-text" onclick={onremove}><Icon name="trash" /> {t("이 모델 삭제")}</Button>

<style>
	.idlabel {
		line-height: 16px;
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.src {
		display: flex;
		align-items: flex-start;
		gap: 4px;
		line-height: 16px;
		overflow-wrap: anywhere;
	}
	.src :global(svg) {
		width: 14px;
		height: 16px;
		flex: none;
		stroke-width: 2;
	}
	.matchrow {
		display: flex;
		flex-direction: column;
		gap: 4px;
	}
	.mlabel {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 4px 8px;
		font-size: var(--fs-xs);
		line-height: 16px;
		font-weight: 600;
		color: var(--text-dim);
	}
	.mtrigger {
		display: flex;
		align-items: center;
		gap: 8px;
		width: 100%;
		min-height: var(--control-h);
		padding: 8px 12px;
		background: var(--bg);
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-control);
		color: var(--text);
		font-size: var(--fs-md);
		line-height: 20px;
		text-align: left;
		transition: border-color var(--motion-fast) var(--ease-std);
	}
	@media (hover: hover) {
		.mtrigger:hover {
			background: var(--bg-hover);
		}
	}
	.namerow {
		display: flex;
		align-items: flex-end;
		gap: 8px;
	}
	.namerow label {
		flex: 1;
	}
	.iconpick {
		flex: none;
		display: flex;
		align-items: center;
		gap: 4px;
		height: var(--control-h);
		padding: 0 8px;
		background: var(--bg);
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-control);
		color: var(--text);
		transition: border-color var(--motion-fast) var(--ease-std);
	}
	@media (hover: hover) {
		.iconpick:hover {
			border-color: var(--accent);
		}
	}
	.iconpick :global(svg:not(.model):not(.logo)) {
		width: 14px;
		height: 14px;
		stroke: var(--text-dim);
		stroke-width: 2;
	}
	.mtext {
		flex: 1;
		min-width: 0;
		overflow-wrap: anywhere;
		white-space: normal;
		font-size: var(--fs-sm);
	}
	.mtext.dim {
		color: var(--text-dim);
	}
	.mtrigger :global(svg:not(.model):not(.logo)) {
		width: 16px;
		height: 16px;
		flex: none;
		stroke-width: 2;
		color: var(--text-dim);
	}
	:global(.btn.danger-text) {
		align-self: flex-start;
	}
	/* the abilities: borderless page-tinted surface inside .set-group (no box-in-box, matching ListItem), a hairline between rows */
	.capsw {
		display: flex;
		flex-direction: column;
		background: var(--item-bg, var(--bg));
		border-radius: var(--radius-sm);
	}
	.caprow {
		display: flex;
		align-items: center;
		gap: 12px;
		padding: 12px;
	}
	.caprow + .caprow {
		border-top: 1px solid var(--border);
	}
	/* the 16px glyph on the card's 12px inner line, centred on the label's 20px line */
	.capic {
		flex: none;
		display: grid;
		place-items: center;
		width: 16px;
		height: 20px;
		align-self: flex-start;
		color: var(--text-dim);
		transition: color var(--motion-fast) var(--ease-std);
	}
	.capic :global(svg) {
		width: 16px;
		height: 16px;
		stroke-width: 1.8;
	}
	.caprow.on .capic {
		color: var(--text);
	}
	.captext {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 4px;
		word-break: keep-all; /* don't split a Korean word between syllables */
	}
	.captext b {
		font-size: var(--fs-sm);
		font-weight: 600;
		line-height: 20px; /* whole-pixel line box */
		color: var(--text);
	}
	.captext small {
		font-size: var(--fs-xs);
		line-height: 16px; /* whole-pixel line box */
		color: var(--text-faint);
	}
	/* reasoning while the model draws pictures: kept in place, read as unavailable */
	.caprow.off .captext b,
	.caprow.off .capic {
		color: var(--text-faint);
	}
	.src.ok :global(svg) {
		color: var(--text);
	}
	.src.cost {
		color: var(--warn);
	}
	.src.bad {
		color: var(--danger);
	}
	.grid2 {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 120px), 1fr));
		gap: 8px;
	}
	label {
		display: flex;
		flex-direction: column;
		gap: 4px;
		min-width: 0;
	}
	label em {
		font-style: normal;
		font-weight: 400;
		color: var(--text-faint);
	}
	.fsec {
		gap: 12px;
	}
	.mlogo {
		flex: none;
		display: grid;
		place-items: center;
		color: var(--text-dim);
	}
	section {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.note {
		margin: 0;
	}
	/* Keep a hint closer to its choice bar than to the next block. */
	.stack {
		display: flex;
		flex-direction: column;
		gap: 4px;
	}
	/* Start a new group 24px after the previous hint. */
	.section-label.next,
	div.next {
		margin-top: 12px;
	}
	label > span {
		font-size: var(--fs-xs);
		line-height: 16px; /* whole pixels: 1.55 gave 18.59 and put the field under it on a fraction */
		font-weight: 600;
		color: var(--text-dim);
	}
</style>
