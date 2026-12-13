<script lang="ts">
	import type { Api } from "../../lib/api";
	import { recentreOn } from "../../lib/dialog";
	import { t } from "../../lib/i18n";
	import type { ServiceTier } from "../../lib/types";
	import { tierLabel } from "../../lib/service-tier";
	import Ladder from "../ui/Ladder.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import Select from "../ui/Select.svelte";

	/**
	 * `model`: the OpenRouter catalog id whose speeds are looked up. `offered`: a proxy model's own speeds (its owner listed
	 * them), so nothing is looked up. `proxy`: the speed goes to a proxy, not OpenRouter (only the hint changes).
	 */
	let { api, model, value = null, lookup = true, offered, proxy: viaProxy = false, cli = false, cell = false, inline = false, autoopen = false, anchor, onclose, label = t("응답 속도"), disabled = false, onchange }: {
		/** Only needed to look speeds up in the catalog (`lookup` without `offered`). */
		api?: Api | null; model: string; lookup?: boolean; offered?: readonly ServiceTier[]; proxy?: boolean; label?: string; value?: ServiceTier | null; onchange?: (v: ServiceTier | null) => void;
		/** An agent CLI model: fast is the CLI's own fast mode, switched on the CLI (nothing goes to a proxy). */
		cli?: boolean;
		/** a "속도 <choice> ▾" Select cell whose list carries the hint (with `anchor`: the composer's speed tag menu) */
		cell?: boolean;
		/**
		 * the model picker's option rows: the name and the choice bar as two cells of the picker's grid (no wrapper), what the
		 * choices mean in the name's tooltip and, once a costly speed is chosen, in a line under the bar
		 */
		inline?: boolean;
		/** cell: open its menu on mount; inline: focus the chosen step */
		autoopen?: boolean;
		/** cell: no cell of its own, the menu opens beside this element (Select's `anchor`) */
		anchor?: HTMLElement | null;
		onclose?: () => void;
		disabled?: boolean;
	} = $props();
	let tiers = $state<ServiceTier[]>([]);
	let failed = $state(false);
	let loaded = $state(false);
	/** Slow to fast, so the row reads like the strength ladder beside it: flex, standard, then the paid fast tiers. */
	const ORDER: ServiceTier[] = ["flex", "default", "priority", "ultrafast"];
	const own = $derived(!!offered?.length);
	const proxy = $derived(viaProxy || own);
	const choices = $derived<ServiceTier[]>(own ? ORDER.filter(id => id === "default" || offered!.includes(id)) : lookup ? ORDER.filter(id => id === "default" || tiers.includes(id)) : []);
	/** The tiers that may cost extra carry the warn colour when chosen; the rest the text colour. */
	const paid = (id: ServiceTier) => id === "priority" || id === "ultrafast";
	/** what auto, standard and fast mean here (under the ladder; in the picker's panel, the name's tooltip) */
	const hint = $derived((cli ? t("fast는 CLI의 고속 모드를 켜고 표준은 끕니다. 자동은 CLI 설정을 그대로 둡니다.") : proxy ? t("자동은 속도를 보내지 않아 프록시 기본을 따르고, 표준은 가속을 끕니다.") : t("자동은 OpenRouter 설정을 따르고, 표준은 가속을 끕니다.")) + (cli ? " " + t("요금제에 따라 사용량이 더 빨리 줄 수 있습니다.") : choices.some(paid) ? " " + t("고속 등급은 추가 요금이 들 수 있습니다.") : ""));
	$effect(() => {
		tiers = []; failed = false; loaded = false;
		if (!lookup || offered?.length || !api) return;
		const controller = new AbortController();
		api.scoped(controller.signal).catalogTiers(model).then(result => {
			if (!controller.signal.aborted) { tiers = result.tiers; loaded = true; }
		}).catch(() => { if (!controller.signal.aborted) failed = true; });
		return () => controller.abort();
	});
</script>

<!-- a proxy model that follows a catalog entry without speeds has nothing to choose: no row with only auto and standard -->
{#if onchange && (lookup || proxy || value) && !(viaProxy && !own && loaded && !tiers.length && !value)}
	{#if cell}
		<Select cell size="sm" prefix={t("속도")} {label} {disabled} value={value ?? "auto"}
			options={[{ value: "auto", label: t("자동") }, ...choices.map(id => ({ value: id as string, label: tierLabel(id), color: paid(id) ? "var(--warn)" : undefined })), ...(value && !choices.includes(value) ? [{ value: value as string, label: tierLabel(value), disabled: true }] : [])]}
			note={hint} {autoopen} {anchor} {onclose}
			onchange={id => onchange?.(id === "auto" ? null : (id as ServiceTier))} />
	{:else if inline}
		<span class="opt-label" title={hint}>{label}</span>
		<Segmented size="sm" {label} value={value ?? "auto"} autofocus={autoopen}
			options={[{ id: "auto" as const, label: t("자동"), disabled }, ...choices.map(id => ({ id, label: tierLabel(id), disabled })), ...(value && !choices.includes(value) ? [{ id: value, label: tierLabel(value), disabled: true }] : [])]}
			onchange={id => onchange?.(id === "auto" ? null : id)}>
			{#snippet option(o)}<span class:paid={o.id === value && paid(value)}>{o.label}</span>{/snippet}
		</Segmented>
		{#if value && paid(value)}<small class="hint tier-note">{cli ? t("요금제에 따라 사용량이 더 빨리 줄 수 있습니다.") : t("고속 등급은 추가 요금이 들 수 있습니다.")}</small>{/if}
	{:else}
	<div class="tier-row" use:recentreOn={`${loaded}:${choices.join(",")}`}>
		<div class="section-label">{label}</div>
		<div class="stack">
		<Ladder {label} value={value ?? "auto"}
			options={[{ id: "auto" as const, label: t("자동") }, ...choices.map(id => ({ id, label: tierLabel(id), color: paid(id) ? "var(--warn)" : undefined })), ...(value && !choices.includes(value) ? [{ id: value, label: tierLabel(value), disabled: true }] : [])]}
			onchange={id => onchange?.(id === "auto" ? null : id)} />
		<small class="hint">{hint}</small>
		</div>
	</div>
	{/if}
{:else if !onchange && tiers.length}
	<p class="hint note">{t("OpenRouter 응답 등급: {tiers}. 속도는 OpenRouter에 직접 연결할 때만 고를 수 있습니다.", { tiers: tiers.map(tierLabel).join(", ") })}</p>
{/if}
{#if failed && !cell && !inline}<small class="hint">{t("응답 등급을 확인하지 못했습니다.")}</small>{/if}

<style>
	/* label, ladder, then its hint 4px under it: the same stack as the effort ladders on the model page */
	.tier-row { display: grid; gap: 8px; }
	.stack { display: grid; gap: 4px; }
	.paid { color: var(--warn); }
	/* Keep the label centred on the control when the hint wraps. */
	.tier-note { grid-column: 2; margin-top: -4px; }
	/* whole-pixel line box: the body's 1.55 left the modal height fractional (547.38px) */
	.hint { line-height: 16px; }
	/* a <p> here sits in a flex column with its own gap: the browser's 1em margins doubled the space around it */
	.note { margin: 0; }
</style>
