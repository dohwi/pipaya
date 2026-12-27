<script lang="ts">
	import { savedSecretMask } from "../../lib/connection-form";
	import Button from "../ui/Button.svelte";
	import { t } from "../../lib/i18n";
	import type { Component } from "svelte";
	import Accordion from "../ui/Accordion.svelte";
	import Select from "../ui/Select.svelte";
	import Switch from "../ui/Switch.svelte";
	import { describeSettingErrors, fillSettingDefaults, resolveSettings, settingShown, type SettingField } from "../../lib/extensions/schema";
	import { collapseIn, collapseOut } from "../../lib/motion";
	import { displayValue } from "../../lib/extensions/translations";
	import { extensions } from "../../lib/extensions/host.svelte";
	import { extensionDrafts } from "../../lib/extensions/form-draft";
	import type { Api } from "../../lib/api";
	import { pairedRows, pairedSelection } from "../../lib/paired-devices";

	interface Props {
		api?: Api | null;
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
	let { api, id, draftKey, fields, value, disabled = false, saveLabel, onsave, componentOwners = [], ownComponents, configuredSecrets = [] }: Props = $props();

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
	const sections = $derived([...new Set(shown.flatMap(field => field.section ? [field.section] : []))]);

	let expanded = $state<string[]>([]);
	const needsDevices = $derived(shown.some(field => field.picker && (!field.section || expanded.includes(field.section))));
	let refresh = $state(0);
	let devices = $state.raw<{ id: string; name: string }[] | null | undefined>(undefined);
	$effect(() => {
		const server = api;
		void refresh;
		devices = undefined;
		if (!needsDevices) return;
		if (!server) { devices = null; return; }
		let current = true;
		void server.deviceTokens().then(({ tokens }) => {
			if (!current) return;
			devices = pairedRows(tokens, []).map(({ id, name }) => ({ id, name: name! }));
		}).catch(() => { if (current) devices = null; });
		return () => { current = false; };
	});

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
		if (disabled || !resolved.ok) return;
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
		{#if field.picker === "paired-devices"}
			{@const selected = pairedSelection(draft[field.key])}
			<div class="field-row" role="group" aria-labelledby={fieldId(field.key)}>
				<div class="swrow">
					<span class="name" id={fieldId(field.key)}>{field.label}{#if field.required}<span class="req" aria-hidden="true"> *</span><span class="sr-only"> ({t("필수")})</span>{/if}</span>
					<Button type="button" size="sm" disabled={disabled || devices === undefined} onclick={() => refresh++}>{t("목록 새로고침")}</Button>
				</div>
				{#if selected === null}
					<p class="hint danger">{t("기존 기기 목록의 형식이 잘못되었습니다.")}</p>
					<Button type="button" size="sm" {disabled} onclick={() => edit(field.key, "")}>{t("기기 선택 초기화")}</Button>
				{:else if devices === undefined}
					<p class="hint" role="status">{t("불러오는 중…")}</p>
				{:else}
					{#if !devices}<p class="hint danger" role="status">{t("목록을 불러오지 못했습니다")}</p>{/if}
					{#each pairedRows(devices ?? [], selected) as row (row.id)}
						{@const name = !devices ? t("기존 선택") : row.name ?? t("페어링 해제됨")}
						<div class="swrow recipient">
							<span class="swtext"><bdi class="name">{name}</bdi><span class="hint" dir="ltr">{row.id}</span></span>
							<Switch
								label={`${name} · ${row.id}`}
								checked={row.checked}
								describedby={describedBy(field)}
								disabled={disabled || (!row.checked && selected.length >= 64)}
								onchange={on => edit(field.key, (on ? [...selected, row.id] : selected.filter(id => id !== row.id)).join(","))}
							/>
						</div>
					{:else}
						{#if devices}<p class="hint">{t("연결된 기기가 없습니다")}</p>{/if}
					{/each}
				{/if}
			</div>
		{:else if field.type === "boolean"}
			<!-- on / off is a Switch (DESIGN.md rule 8): label and description on the left, the switch on the right -->
			<div class="swrow">
				<span class="swtext">
					<span class="name">{field.label}{#if field.required}<span class="req" aria-hidden="true"> *</span>{/if}</span>
					{#if field.description}<span class="hint" id={hintId(field.key)}>{field.description}</span>{/if}
				</span>
				<Switch checked={draft[field.key] === true} {disabled} label={field.label} describedby={describedBy(field)} onchange={(on) => { edit(field.key, on); }} />
			</div>
		{:else}
			<label class="name" for={fieldId(field.key)}>{field.label}{#if field.required}<span class="req" aria-hidden="true"> *</span><span class="sr-only"> ({t("필수")})</span>{/if}</label>
			{#if field.type === "select"}
				<Select
					id={fieldId(field.key)}
					{disabled}
					required={field.required}
					invalid={!!error}
					describedby={describedBy(field)}
					value={typeof draft[field.key] === "string" ? draft[field.key] as string : ""}
					onchange={(value) => { edit(field.key, value); }}
					options={[
						...(!field.required && field.default === undefined ? [{ value: "", label: t("선택 안 함") }] : typeof draft[field.key] !== "string" || draft[field.key] === "" ? [{ value: "", label: t("선택하세요"), disabled: true }] : []),
						...(field.options ?? []),
					]}
				/>
			{:else if field.type === "number"}
				<input id={fieldId(field.key)} type="number" inputmode="decimal" step="any" min={field.min} max={field.max} placeholder={field.placeholder} {disabled} aria-required={field.required ? "true" : undefined} aria-invalid={error ? "true" : undefined} aria-describedby={describedBy(field)} value={typeof draft[field.key] === "number" ? draft[field.key] as number : ""} oninput={(event) => { const el = event.currentTarget; edit(field.key, el.value === "" ? null : el.valueAsNumber); }} />
			{:else}
				<input id={fieldId(field.key)} class:saved-secret={field.secret && configuredSecretSet.has(field.key)} type={field.secret ? "password" : "text"} autocomplete="off" autocapitalize="off" spellcheck="false" inputmode={field.format === "origin" ? "url" : undefined} placeholder={field.secret && configuredSecretSet.has(field.key) ? savedSecretMask() : field.placeholder} {disabled} aria-required={field.required && !(field.secret && configuredSecretSet.has(field.key)) ? "true" : undefined} aria-invalid={error ? "true" : undefined} aria-describedby={describedBy(field)} value={typeof draft[field.key] === "string" ? draft[field.key] as string : ""} oninput={(event) => { edit(field.key, event.currentTarget.value); }} />
			{/if}
		{/if}
		{#if field.description && field.type !== "boolean"}<p class="hint" id={hintId(field.key)}>{field.description}</p>{/if}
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
	{@render rows(shown.filter(field => !field.section))}
	{#if sections.length}
		<div>
			{#each sections as title (title)}
				{@const items = shown.filter(field => field.section === title)}
				<Accordion open={expanded.includes(title)} onchange={open => { expanded = open ? [...expanded, title] : expanded.filter(name => name !== title); }}>
					{#snippet head()}
						{title}
						{#if items.some(field => resolved.errors[field.key])}<span class="danger">{t("입력값을 확인하세요.")}</span>{/if}
					{/snippet}
					<div class="settings">{@render rows(items)}</div>
				</Accordion>
			{/each}
		</div>
	{/if}
	<div class="btn-row">
		<Button size="sm" type="submit" disabled={disabled || !resolved.ok}>{saveLabel}</Button>
		{#if !resolved.ok}<span class="hint" role="status">{t("입력값을 확인하세요.")}</span>{/if}
	</div>
</form>

<div class="advanced">
<Accordion>
	{#snippet head()}{t("고급: JSON 직접 편집")}{/snippet}
	<div class="body">
		<label class="name" for={fieldId("$json")}>{t("설정 JSON 객체")}</label>
		<textarea id={fieldId("$json")} rows="6" spellcheck="false" value={jsonText} {disabled} aria-invalid={jsonProblem ? "true" : undefined} aria-describedby={jsonProblem ? `${fieldId("$json")}-error` : undefined} oninput={(event) => { extensionDrafts.edit(draftKey, { json: event.currentTarget.value }); }}></textarea>
		{#if jsonProblem}<p class="hint danger" id="{fieldId("$json")}-error">{jsonProblem}</p>{/if}
		<p class="hint">{t("같은 스키마로 검증하며, 선언되지 않은 키는 저장되지 않습니다 (최대 16KB).")}</p>
		<div class="btn-row">
			<Button size="sm" disabled={disabled || jsonDraft === null || !!jsonProblem} onclick={saveJson}>{t("JSON 저장")}</Button>
		</div>
	</div>
</Accordion>
</div>

<style>
	.settings, .field-row, .body { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
	.settings { gap: 12px; }
	.name { font-size: var(--fs-xs); font-weight: 550; line-height: 20px; overflow-wrap: anywhere; }
	.req { color: var(--danger); }
	.hint { margin: 0; overflow-wrap: anywhere; }
	/* A value the extension wrote: plain text under its name, so it does not look like a field a person can fill in. */
	.readonly-value { margin: 0; color: var(--text); font-size: var(--fs-sm); line-height: 1.5; overflow-wrap: anywhere; white-space: pre-wrap; }
	.readonly-value.empty { color: var(--text-faint); }
	/* a boolean field: one row, the switch centred on the label's 20px line when there is no description, on the text block otherwise */
	.swrow { display: flex; align-items: center; justify-content: space-between; gap: 16px; min-width: 0; }
	.swtext { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
	.swtext .name { line-height: 20px; }
	.recipient { padding-block: 4px; }
	.recipient .swtext { gap: 0; }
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
	.advanced { margin-top: 0; }
	.body { gap: 8px; }
</style>
