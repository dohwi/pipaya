<script lang="ts">
	import { savedSecretMask } from "../../lib/connection-form";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";
	import { t } from "../../lib/i18n";
	import type { Component } from "svelte";
	import Segmented from "../ui/Segmented.svelte";
	import Select from "../ui/Select.svelte";
	import Switch from "../ui/Switch.svelte";
	import { describeSettingErrors, fillSettingDefaults, resolveSettings, settingShown, type SettingField } from "../../lib/extensions/schema";
	import { edgeFade } from "../../lib/edge-fade";
	import { collapseIn, collapseOut } from "../../lib/motion";
	import { displayValue } from "../../lib/extensions/translations";
	import { extensions } from "../../lib/extensions/host.svelte";
	import { extensionDrafts } from "../../lib/extensions/form-draft";

	interface Props {
		id: string;
		draftKey: string;
		fields: SettingField[];
		/** Saved settings of the extension (defaults are applied for display). */
		value: Record<string, unknown>;
		disabled?: boolean;
		saveLabel: string;
		/**
		 * Gets only the fields the form edits (declared, not `readonly`); the caller keeps every other stored key as it is.
		 * Throws a user-facing error when the host refuses the values.
		 */
		onsave: (settings: Record<string, unknown>) => void;
		/** Extensions whose `ui-components` may draw a field that names a `component`: the one whose page this is. */
		componentOwners?: readonly string[];
		/** Components the extension carries for its own page itself (a server extension's `pipaya.components`), by name; tried first */
		ownComponents?: Record<string, Component<any>>;
		/** Secret keys already stored on the server (masked as `""` in `value`); leaving them blank preserves the stored secret. */
		configuredSecrets?: readonly string[];
	}
	let { id, draftKey, fields, value, disabled = false, saveLabel, onsave, componentOwners = [], ownComponents, configuredSecrets = [] }: Props = $props();

	/** What the extension holds now, with defaults: a `readonly` field shows this, so a value it just wrote appears at once. */
	const saved = $derived(fillSettingDefaults(fields, value));
	/** The fields a person edits. A `readonly` one is the extension's own value: never part of the draft, never saved. */
	const editable = $derived(fields.filter((field) => !field.readonly));
	// Number inputs report an unset field as null/undefined; everything else is already the stored type.
	const formOf = (source: Record<string, unknown>) => {
		const out: Record<string, unknown> = {};
		for (const field of editable) {
			const v = source[field.key];
			if (v !== null && v !== undefined) out[field.key] = v;
		}
		return out;
	};
	const savedForm = $derived(formOf(saved));
	const kept = $derived(extensionDrafts.get(draftKey));
	const draft = $derived(kept?.fields ?? savedForm);
	const jsonDraft = $derived(kept?.json ?? null);
	let advanced = $state(false);
	const advancedId = $props.id();
	function edit(key: string, next: unknown) {
		extensionDrafts.edit(draftKey, { fields: { ...draft, [key]: next } });
	}

	const configuredSecretSet = $derived(new Set(configuredSecrets));
	const effectiveFields = $derived(
		fields.map((f) => (f.secret && f.required && configuredSecretSet.has(f.key) ? { ...f, required: false } : f)),
	);
	const clean = $derived(formOf(draft));
	const resolved = $derived(resolveSettings(effectiveFields, clean));
	/** The fields on the form right now: one with `when` comes and goes with the choice it depends on. */
	const shown = $derived(fields.filter((field) => settingShown(field, resolved.values)));

	// Navigation is local: visiting a tab must never change a draft or write a setting.
	let selected = $state("");
	const grouped = $derived(fields.some(f => f.tab));
	const changed = (f: SettingField) => {
		if (f.readonly) return false;
		const before = savedForm[f.key], after = clean[f.key];
		// As in resolveSettings, empty text and no value both mean unset.
		return f.type === "string" || f.type === "select" ? (before ?? "") !== (after ?? "") : before !== after;
	};
	// An inactive tab still saves, but a change hidden by a dependency must not silently take effect.
	const hiddenEdits = $derived(grouped ? fields.filter(f => !shown.includes(f) && changed(f)) : []);
	function revertHidden() {
		const next = { ...draft };
		for (const f of hiddenEdits) {
			if (Object.hasOwn(savedForm, f.key)) next[f.key] = savedForm[f.key];
			else delete next[f.key];
		}
		extensionDrafts.edit(draftKey, { fields: next });
	}

	const tabs = $derived.by(() => {
		const groups = new Map<string, SettingField[]>();
		for (const f of shown) {
			if (!f.tab) continue;
			const items = groups.get(f.tab) ?? [];
			items.push(f);
			groups.set(f.tab, items);
		}
		return Array.from(groups, ([label, items], i) => {
			const error = items.some(f => resolved.errors[f.key]);
			const edited = items.some(changed);
			return {
				id: label, label, items, error, edited,
				domId: `${advancedId}-tab-${i}`, controls: `${advancedId}-panel-${i}`,
			};
		});
	});
	const current = $derived(tabs.find(tab => tab.id === selected) ?? tabs[0]);

	// Keep a restored tab visible without scrolling the surrounding settings dialog.
	function tabStrip(node: HTMLElement, _selected: string) {
		const bar = node.querySelector<HTMLElement>('[role="tablist"]')!;
		const fade = edgeFade(bar);
		function reveal() {
			const tab = bar.querySelector<HTMLElement>('[aria-selected="true"]');
			if (!tab) return;
			const bounds = bar.getBoundingClientRect();
			const rect = tab.getBoundingClientRect();
			if (rect.left < bounds.left || rect.right > bounds.right) bar.scrollLeft += rect.left - bounds.left + (rect.width - bounds.width) / 2;
		}
		const resize = new ResizeObserver(reveal);
		resize.observe(bar);
		return { update: () => queueMicrotask(reveal), destroy: () => { resize.disconnect(); fade.destroy(); } };
	}

	$effect(() => extensionDrafts.followSaved(draftKey, clean, savedForm));

	const jsonText = $derived(jsonDraft ?? JSON.stringify(value, null, 2));
	const jsonProblem = $derived.by(() => {
		if (jsonDraft === null) return "";
		let parsed: unknown;
		try { parsed = JSON.parse(jsonDraft); } catch { return t("JSON 형식이 올바르지 않습니다."); }
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return t("JSON 객체만 저장할 수 있습니다.");
		const result = resolveSettings(effectiveFields, parsed);
		return result.ok ? "" : describeSettingErrors(fields, result.errors, 5);
	});

	const fieldId = (key: string) => `ext-set-${id}-${key}`;
	const errorId = (key: string) => `${fieldId(key)}-error`;
	const hintId = (key: string) => `${fieldId(key)}-hint`;
	const describedBy = (field: SettingField) =>
		[field.description ? hintId(field.key) : "", resolved.errors[field.key] ? errorId(field.key) : ""].filter(Boolean).join(" ") || undefined;

	function saveForm(event: SubmitEvent) {
		event.preventDefault();
		if (disabled || !resolved.ok || hiddenEdits.length) return;
		onsave({ ...clean });
	}
	function saveJson() {
		if (disabled || jsonDraft === null || jsonProblem) return;
		onsave(JSON.parse(jsonDraft) as Record<string, unknown>);
	}
</script>

{#snippet control(field: SettingField, error: string | undefined)}
	{#if field.readonly}
		{@const shown = displayValue(saved[field.key])}
		<span class="name">{field.label}</span>
		<p class="readonly-value" class:empty={!shown} id={fieldId(field.key)}>{shown || t("아직 없음")}</p>
		{#if field.description}<p class="hint" id={hintId(field.key)}>{field.description}</p>{/if}
	{:else}
		{#if field.type === "boolean"}
			<div class="choice">
				<span class="name">{field.label}{#if field.required}<span class="req" aria-hidden="true"> *</span>{/if}</span>
				<Switch checked={draft[field.key] === true} {disabled} label={field.label} describedby={describedBy(field)} onchange={(on) => { edit(field.key, on); }} />
			</div>
		{:else}
			{#snippet fieldLabel()}
				<label class="name" for={fieldId(field.key)}>{field.label}{#if field.required}<span class="req" aria-hidden="true"> *</span><span class="sr-only"> ({t("필수")})</span>{/if}</label>
			{/snippet}
			{#if field.type === "select"}
				<div class="choice">
					{@render fieldLabel()}
					<Select
						size="sm"
						width="min(60%, 200px)"
						id={fieldId(field.key)}
						{disabled}
						required={field.required}
						invalid={!!error}
						describedby={describedBy(field)}
						value={typeof draft[field.key] === "string" ? draft[field.key] as string : ""}
						onchange={(value) => edit(field.key, value)}
						options={[
							...(!field.required && field.default === undefined ? [{ value: "", label: t("선택 안 함") }] : typeof draft[field.key] !== "string" || draft[field.key] === "" ? [{ value: "", label: t("선택하세요"), disabled: true }] : []),
							...(field.options ?? []),
						]}
					/>
				</div>
			{:else}
				{@render fieldLabel()}
				{#if field.type === "number"}
					<input id={fieldId(field.key)} type="number" inputmode="decimal" step="any" min={field.min} max={field.max} placeholder={field.placeholder} {disabled} aria-required={field.required ? "true" : undefined} aria-invalid={error ? "true" : undefined} aria-describedby={describedBy(field)} value={typeof draft[field.key] === "number" ? draft[field.key] as number : ""} oninput={(event) => { const el = event.currentTarget; edit(field.key, el.value === "" ? null : el.valueAsNumber); }} />
				{:else}
					<input id={fieldId(field.key)} class:saved-secret={field.secret && configuredSecretSet.has(field.key)} type={field.secret ? "password" : "text"} autocomplete="off" autocapitalize="off" spellcheck="false" inputmode={field.format === "origin" ? "url" : undefined} placeholder={field.secret && configuredSecretSet.has(field.key) ? savedSecretMask() : field.placeholder} {disabled} aria-required={field.required && !(field.secret && configuredSecretSet.has(field.key)) ? "true" : undefined} aria-invalid={error ? "true" : undefined} aria-describedby={describedBy(field)} value={typeof draft[field.key] === "string" ? draft[field.key] as string : ""} oninput={(event) => { edit(field.key, event.currentTarget.value); }} />
				{/if}
			{/if}
		{/if}
		{#if field.description}<p class="hint" id={hintId(field.key)}>{field.description}</p>{/if}
		{#if error}<p class="hint danger" id={errorId(field.key)}>{error}</p>{/if}
	{/if}
{/snippet}

{#snippet rows(items: SettingField[])}
	{#each items as field (field.key)}
		{@const error = resolved.errors[field.key]}
		{@const own = field.component && ownComponents && Object.hasOwn(ownComponents, field.component) ? ownComponents[field.component] : undefined}
		{@const custom = own ? { owner: id, component: own } : field.component ? extensions.fieldComponent(componentOwners, field.component) : undefined}
		{#snippet original()}{@render control(field, error)}{/snippet}
		<div class="field-row" class:invalid={!!error} class:readonly-field={field.readonly} in:collapseIn out:collapseOut>
			{#if custom}
				<!-- The extension's own component draws this field; if it throws, the default control is drawn instead. -->
				<svelte:boundary onerror={(cause) => extensions.log(custom.owner, `${field.key}: ${cause instanceof Error ? cause.message : String(cause)}`)}>
					<custom.component
						{field}
						value={field.readonly ? saved[field.key] : draft[field.key]}
						{disabled}
						settings={saved}
						{error}
						onchange={(next: unknown) => { if (!field.readonly) edit(field.key, next); }}
						fallback={original}
					/>
					{#snippet failed()}{@render original()}{/snippet}
				</svelte:boundary>
			{:else}
				{@render control(field, error)}
			{/if}
		</div>
	{/each}
{/snippet}

<form class="settings" novalidate onsubmit={saveForm}>
	{#if current && tabs.length > 1}
		{@render rows(shown.filter(f => !f.tab))}
		<div class="section-tabs" use:tabStrip={current.id}>
			<Segmented tabs variant="underline" label={t("확장 설정")} options={tabs} value={current.id}
				{disabled} onchange={next => selected = next}>
				{#snippet option(o)}
					{@const tab = tabs.find(item => item.id === o.id)!}
					{o.label}
					{#if tab.error || tab.edited}
						<span class="mark" class:danger={tab.error} aria-hidden="true"></span>
						<span class="sr-only">{tab.error ? t("입력값을 확인하세요.") : t("변경됨")}</span>
					{/if}
				{/snippet}
			</Segmented>
		</div>
		{#each tabs as tab (tab.id)}
			<div role="tabpanel" id={tab.controls} aria-labelledby={tab.domId} hidden={tab !== current}>
				{#if tab === current}
					<div class="tab-fields">{@render rows(tab.items)}</div>
				{/if}
			</div>
		{/each}
	{:else}
		{@render rows(shown)}
	{/if}
	{#if hiddenEdits.length}
		<div class="btn-row">
			<span class="hint" role="status">{t("현재 조건에서 숨겨진 변경 사항: {fields}", { fields: hiddenEdits.map(f => f.label).join(", ") })}</span>
			<Button size="sm" {disabled} onclick={revertHidden}>{t("숨겨진 변경 취소")}</Button>
		</div>
	{/if}
	{#if !resolved.ok}<span class="hint" role="status">{t("입력값을 확인하세요.")}</span>{/if}
	<div class="btn-row actions">
		<Button size="sm" variant="ghost" class="json-toggle" aria-expanded={advanced} aria-controls={advanced ? advancedId : undefined} title={t("고급: JSON 직접 편집")} onclick={() => advanced = !advanced}>
			{jsonDraft === null ? t("고급") : `${t("고급")} · ${t("변경됨")}`}
			<Icon name={advanced ? "chevron-down" : "chevron-right"} />
		</Button>
		<Button size="sm" variant="primary" type="submit" disabled={disabled || !resolved.ok || !!hiddenEdits.length}>{saveLabel}</Button>
	</div>
</form>

{#if advanced}
	<div class="body" id={advancedId}>
		<label class="name" for={fieldId("$json")}>{t("설정 JSON 객체")}</label>
		<textarea id={fieldId("$json")} rows="6" spellcheck="false" value={jsonText} {disabled} aria-invalid={jsonProblem ? "true" : undefined} aria-describedby={jsonProblem ? `${fieldId("$json")}-error` : undefined} oninput={(event) => { extensionDrafts.edit(draftKey, { json: event.currentTarget.value }); }}></textarea>
		{#if jsonProblem}<p class="hint danger" id="{fieldId("$json")}-error">{jsonProblem}</p>{/if}
		<p class="hint">{t("같은 스키마로 검증하며, 선언되지 않은 키는 저장되지 않습니다 (최대 16KB).")}</p>
		<div class="btn-row actions">
			<Button size="sm" disabled={disabled || jsonDraft === null || !!jsonProblem} onclick={saveJson}>{t("JSON 저장")}</Button>
		</div>
	</div>
{/if}

<style>
	.field-row, .body { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
	.settings, .tab-fields { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
	.settings { margin: 0; }
	.name { font-size: var(--fs-sm); font-weight: 550; line-height: 20px; overflow-wrap: anywhere; }
	.req { color: var(--danger); }
	.hint { margin: 0; overflow-wrap: anywhere; }
	/* A value the extension wrote: plain text under its name, so it does not look like a field a person can fill in. */
	.readonly-value { margin: 0; color: var(--text); font-size: var(--fs-sm); line-height: 1.5; overflow-wrap: anywhere; white-space: pre-wrap; }
	.readonly-value.empty { color: var(--text-faint); }
	input[type="text"], input[type="password"], input[type="number"], textarea {
		display: block; width: 100%; min-width: 0; box-sizing: border-box; padding: 0 12px; height: var(--control-h);
		border: 1px solid var(--border-strong); border-radius: var(--radius-control); background: var(--bg-code); color: var(--text);
		font-size: var(--fs-lg); /* >=16px stops iOS zooming on focus */ transition: border-color var(--motion-fast) var(--ease-std);
	}
	textarea { height: auto; min-height: 110px; resize: vertical; padding: 8px 12px; font-family: var(--mono); font-size: var(--fs-xs); line-height: 1.5; }
	/* touch: 16px, or iOS zooms the page in when the field takes focus */
	@media (pointer: coarse) { textarea { font-size: var(--fs-lg); } }
	input:focus-visible, textarea:focus-visible { outline: 2px solid var(--accent); outline-offset: -1px; border-color: var(--accent); }
	.invalid input, textarea[aria-invalid="true"] { border-color: var(--danger); }
	input:disabled, textarea:disabled { background: var(--disabled-bg); border-color: var(--disabled-border); color: var(--disabled-fg); }
	.actions { justify-content: flex-end; border-top: 1px solid var(--border); padding-top: 12px; }
	.actions :global(.btn) { flex: 0 1 auto; max-width: 100%; overflow-wrap: anywhere; }
	/* Offset the disclosure padding and its transparent 1px border so its text starts on the label line. */
	.actions :global(.json-toggle) { margin-inline: -8px auto; padding-inline: calc(8px - 1px); color: var(--text-dim); gap: 4px; }
	.section-tabs { min-width: 0; }
	/* Share the row equally; longer translations keep their intrinsic width and can scroll. */
	.section-tabs :global([role="tablist"] > [role="tab"]) { flex-basis: 0; min-width: max-content; padding-inline: 8px; }
	.mark { width: 6px; height: 6px; position: absolute; inset-inline-end: 1px; border-radius: 50%; background: currentColor; }
	.mark.danger { background: var(--danger); }
	.choice { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
	.choice .name { min-width: 0; }
	.choice :global(.sel) { flex: none; }
	@media (max-width: 640px) {
		.actions :global(.btn.sm) { min-height: var(--control-h); }
	}
	.body { gap: 8px; }
</style>
