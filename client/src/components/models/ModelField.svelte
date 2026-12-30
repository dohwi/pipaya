<script lang="ts">
	import { modelDisplayName } from "../../lib/model-name";
	import type { Api } from "../../lib/api";
	import type { ServiceTier } from "../../lib/types";
	import { clampServiceTier, takesTier, tierLabel } from "../../lib/service-tier";
	import { t } from "../../lib/i18n";
	import ModelLogo from "./ModelLogo.svelte";
	import PinMark from "../ui/PinMark.svelte";
	import Icon from "../ui/Icon.svelte";
	import ModelPickerModal from "./ModelPickerModal.svelte";
	import Select from "../ui/Select.svelte";
	import TierOptions from "./TierOptions.svelte";
	import { availableThinkingLevels, clampThinkingLevel, thinkingLabel } from "../../lib/thinking";
	import { type ModelInfo, type ProviderInfo, type ThinkingLevel } from "../../lib/types";

	/**
	 * "Which model, at which reasoning strength": the button that shows the current pair and opens the shared
	 * ModelPickerModal. Every place that picks a model uses it, so they all look and behave the same.
	 *  - `variant="field"`: a form field (settings: default model, compaction);
	 *  - `variant="inline"`: the composer's quiet toolbar button (ModelPicker wires it to the chat).
	 * The caller passes the models in, so it works for any server, not only the open one.
	 * `open` is bindable so a shortcut can open the dialog from outside.
	 */
	let {
		models,
		providers = [],
		value,
		pinned = false,
		account,
		level = null,
		tier = null,
		tierApi,
		favs = [],
		allowUnset = false,
		unsetLabel,
		disabled = false,
		placeholder,
		shownName, nextTurn = false, nextConnection = false, retrying = false,
		label,
		variant = "field",
		open = $bindable(false),
		onpick,
		onfav,
		onmove,
		onmanage, onadd,
		onoption,
		conn = null,
		invalid = false,
	}: {
		models: ModelInfo[];
		providers?: ProviderInfo[];
		value: { provider: string; model: string } | null;
		/** An agent CLI chat kept on the account `value` names (the picker's account row) */
		pinned?: boolean;
		/** inline: the agent CLI account the chat runs on, when its CLI has several (a tag after the strength and speed) */
		account?: string;
		level?: ThinkingLevel | null;
		tier?: ServiceTier | null;
		tierApi?: Api | null;
		favs?: string[];
		allowUnset?: boolean;
		unsetLabel?: string;
		disabled?: boolean;
		placeholder?: string;
		shownName?: string; nextTurn?: boolean; nextConnection?: boolean; retrying?: boolean;
		/** the dialog's title, and the button's accessible name in a form */
		label: string;
		variant?: "field" | "inline";
		open?: boolean;
		onpick: (choice: { provider: string; model: string; thinkingLevel?: ThinkingLevel; serviceTier?: ServiceTier | null; accountPinned?: boolean } | null) => unknown;
		onfav?: (provider: string, id: string) => void;
		onmove?: (provider: string, id: string, dir: -1 | 1, visibleKeys: string[]) => void;
		onadd?: () => void;
		onmanage?: (provider?: string) => void;
		/**
		 * inline: change only the strength or the speed of the current model. Given, a click on that tag opens just its short
		 * menu under the tag instead of the whole picker (the model stays as it is, so nothing else needs choosing).
		 */
		onoption?: (patch: { thinkingLevel: ThinkingLevel } | { serviceTier: ServiceTier | null }) => void;
		/** The server whose models these are (uploaded icon images live there); the open server when left out. */
		conn?: { baseUrl: string; token: string } | null;
		/** The saved model can no longer be used (removed, or its connection lost its key): show a warning mark. */
		invalid?: boolean;
	} = $props();

	/** inline: the option tag that was clicked (strength, speed, account): the picker opens with that menu open */
	let focus = $state<"level" | "tier" | "account" | undefined>();
	/** inline + `onoption`: the strength or speed tag whose own menu is open (no picker) */
	let quick = $state<{ kind: "level" | "tier"; el: HTMLElement } | null>(null);
	function press(e: MouseEvent) {
		const tag = variant === "inline" ? (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-opt]") : null;
		const opt = tag?.dataset.opt as typeof focus;
		if (tag && onoption && (opt === "level" || opt === "tier")) {
			// a second click on the same tag closes its menu
			quick = quick?.el === tag ? null : { kind: opt, el: tag };
			return;
		}
		quick = null;
		focus = opt ?? undefined;
		open = true;
	}
	const current = $derived(value ? models.find((m) => m.provider === value.provider && m.id === value.model) : undefined);
	/** the strengths this model accepts, in order (as in the picker) */
	const levels = $derived<ThinkingLevel[]>(availableThinkingLevels(current));
	const shownLevel = $derived<ThinkingLevel | null>(level && current?.reasoning ? clampThinkingLevel(level, current) : level);
	const shownTier = $derived<ServiceTier | null>(clampServiceTier(tier, current));
	const shown = $derived(value ? modelDisplayName(models, value.provider, value.model) : (placeholder ?? t("모델 없음")));
	let lastValueKey = "";
	$effect(() => {
		const nextKey = value ? `${value.provider}\u0000${value.model}` : "";
		if (lastValueKey && nextKey !== lastValueKey) quick = null;
		lastValueKey = nextKey;
	});
</script>

<button
	type="button"
	class="trigger {variant}"
	class:invalid
	onclick={press}
	{disabled}
	aria-haspopup="dialog"
	aria-expanded={open}
	aria-label={variant === "field" ? label : undefined}
	data-tip={variant === "inline" && !quick ? label : undefined}
>
	{#if value}<span class="mlogo"><ModelLogo {conn} icon={current?.icon} provider={value.provider} model={value.model} size={variant === "inline" ? 16 : 18} colored={variant === "inline"} /></span>{/if}
	<span class="mname">{shownName ?? shown}</span>
	{#if current?.reasoning && shownLevel}<span class="tag think opt" data-opt="level" data-level={shownLevel} data-tip={quick?.kind === "level" ? undefined : t("추론 강도")}>{thinkingLabel(shownLevel)}</span>{/if}
	{#if tierApi && takesTier(current) && !current?.imageGeneration}<span class="tag speed opt" data-opt="tier" data-tier={shownTier ?? "auto"} data-tip={quick?.kind === "tier" ? undefined : t("응답 속도")}>{shownTier ? tierLabel(shownTier) : t("자동")}</span>{/if}
	{#if account}<span class="tag acct opt" data-opt="account" data-tip={variant === "field" ? t("{name} 계정에서 실행", { name: account }) : pinned ? t("{name} 계정에 고정", { name: account }) : t("{name} 계정 (자동)", { name: account })}>{#if pinned}<PinMark inline />{/if}<span class="acct-name">{account}</span></span>{/if}
	{#if invalid}<span class="warnmark"><Icon name="alert" /></span>{/if}
	<span class="chev" class:up={open}><Icon name="chevron-down" /></span>
</button>

{#if quick?.kind === "level" && current?.reasoning && shownLevel && onoption}
	<Select size="sm" centerMenu label={t("추론 강도")} anchor={quick?.el ?? null} onclose={() => (quick = null)} value={shownLevel}
		options={levels.map((l) => ({ value: l, label: thinkingLabel(l), level: l }))} onchange={(l) => onoption({ thinkingLevel: l })} />
{:else if quick?.kind === "tier" && current && takesTier(current) && onoption}
	<TierOptions cell anchor={quick?.el ?? null} onclose={() => (quick = null)} api={tierApi} model={current.tierCatalogId ?? current.id} lookup={!!current.openRouterTiers || !!current.tierCatalogId}
		offered={current.serviceTiers} proxy={!current.openRouterTiers} cli={current.api === "acp"} value={shownTier} onchange={(s) => onoption({ serviceTier: s })} />
{/if}

{#if open}
	<ModelPickerModal
		{nextTurn} {nextConnection} {retrying}
		concreteOnly={variant === "inline"}
		closeShortcut={variant === "inline" ? "modelPicker" : undefined}
		{models}
		{providers}
		{value}
		{pinned}
		{focus}
		level={shownLevel}
		{tier}
		{tierApi}
		{favs}
		{allowUnset}
		{unsetLabel}
		title={label}
		{onpick}
		{onfav}
		{onmove}
		{onmanage} {onadd}
		{conn}
		onclose={() => ((open = false), (focus = undefined))}
	/>
{/if}

<style>
	.trigger {
		display: flex;
		line-height: 20px; /* whole-pixel line box, not the body's 1.55 (20.15px) */
		align-items: center;
		min-width: 0;
		max-width: 100%;
		font: inherit;
		text-align: left;
	}
	.trigger.field {
		gap: 8px;
		width: 100%;
		height: var(--control-h);
		padding: 0 12px;
		background: var(--bg);
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-control);
		color: var(--text);
		font-size: var(--fs-md);
		transition:
			background-color var(--motion-feedback) var(--ease-std),
			border-color var(--motion-feedback) var(--ease-std);
	}
	@media (hover: hover) {
		.trigger.field:hover:not(:disabled):where(:not(:active, :global([data-touch-press]))) {
			background: var(--bg-hover);
		}
	}
	.trigger.inline {
		gap: 4px;
		height: 36px;
		padding: 0 8px;
		border-radius: var(--radius-control);
		color: var(--text-dim);
		font-size: var(--fs-sm);
		transition:
			background-color var(--motion-feedback) var(--ease-std),
			color var(--motion-feedback) var(--ease-std);
	}
	@media (hover: hover) {
		.trigger.inline:hover:not(:disabled):where(:not(:active, :global([data-touch-press]))) {
			background: var(--bg-hover);
			color: var(--text);
		}
	}
	.trigger:disabled {
		color: var(--disabled-fg);
	}
	.tag {
		display: inline-flex;
		align-items: center;
		flex: none;
		height: 22px;
		padding: 0 8px 1px; /* 1px lift, like Badge: this font sits ~0.5px low when centred */
		border-radius: var(--radius-xs);
		background: var(--bg-active);
		color: var(--text-dim);
		font-size: var(--fs-2xs);
		font-weight: 600;
		line-height: 16px; /* whole-pixel line box, not 1.55 (17.05px) */
		white-space: nowrap;
	}
	/* a tag opens its own menu in the picker: it lights up under the pointer on its own */
	@media (hover: hover) {
		.trigger.inline:not(:disabled) .tag.opt:hover {
			box-shadow: inset 0 0 0 1px var(--border-strong);
		}
		.trigger.inline:not(:disabled) .tag.think.opt:hover,
		.trigger.inline:not(:disabled) .tag.speed.opt:hover {
			box-shadow: inset 0 0 0 1px color-mix(in srgb, currentColor 55%, transparent);
		}
	}
	.tag.think {
		background: var(--lv-soft);
		color: var(--lv);
	}
	.mlogo {
		flex: none;
		display: grid;
		place-items: center;
	}
	/* whole-pixel line beside the logo (rule 3): the inherited 1.55 put the name's ink 1px off the logo's centre */
	.mname {
		line-height: 20px;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	/* the account tag: a long email shortens instead of pushing the model name out; the pin glyph 12px, 4px before the name */
	.tag.acct {
		gap: 4px;
		max-width: 160px;
		font-weight: 500;
	}
	.acct-name {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.tag.speed {
		background: color-mix(in srgb, currentColor 14%, transparent);
	}
	.tag.speed[data-tier="default"] {
		color: var(--primary);
	}
	.tag.speed[data-tier="flex"] {
		color: var(--ok);
	}
	.tag.speed[data-tier="priority"],
	.tag.speed[data-tier="ultrafast"] {
		color: var(--warn);
	}
	.field .mname {
		flex: 1;
	}
	.inline .mname {
		max-width: 38vw;
	}
	/* narrow pane: the name gives way (ellipsis) and the label chip / chevron shrink so the send buttons keep their room */
	@container (max-width: 420px) {
		.trigger.inline {
			gap: 4px;
			padding: 0 4px;
			height: 32px;
			font-size: var(--fs-xs);
			flex: 0 1 auto;
		}
		.inline .mname {
			max-width: none;
		}
		.inline .tag {
			flex: none;
		}
	}
	@container (max-width: 340px) {
		.inline .tag,
		.inline .chev {
			display: none;
		}
	}
	.chev {
		display: grid;
		flex: none;
		transition: rotate var(--motion-normal) var(--ease);
	}
	.chev.up {
		rotate: 180deg;
	}
	.chev :global(svg) {
		width: 14px;
		height: 14px;
		stroke-width: 2;
	}
	.field .chev {
		color: var(--text-dim);
	}
	.trigger.field.invalid {
		border-color: var(--danger);
	}
	.warnmark {
		display: grid;
		flex: none;
		color: var(--danger);
	}
	.warnmark :global(svg) {
		width: 16px;
		height: 16px;
	}
</style>
