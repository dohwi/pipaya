<script lang="ts">
	import { thinkingLabel } from "../../lib/thinking";
	import { untrack } from "svelte";
	import { t } from "../../lib/i18n";
	import type { AcpModelCaps, AcpModelOptions, ThinkingLevel } from "../../lib/types";
	import Button from "../ui/Button.svelte";
	import DialogBody from "../ui/DialogBody.svelte";
	import DialogFooter from "../ui/DialogFooter.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import Modal from "../ui/Modal.svelte";
	import Notice from "../ui/Notice.svelte";
	import TierOptions from "./TierOptions.svelte";

	/**
	 * One agent CLI model's own settings, like a connection's model page: a display name, the strength and the speed a
	 * new chat on it starts with. Only what the CLI offers on this very model is shown: a model without reasoning effort
	 * has no strength row, one without the CLI's fast mode no speed row, so nothing unreachable can be picked. While the
	 * model was not read yet (`known` false) the account-wide strengths stand in and the speed row stays away.
	 */
	let { value, cliName, description, caps, options, busy = false, error = "", onsave, onclose }: {
		/** The CLI's model value. */
		value: string;
		cliName: string;
		description?: string;
		caps: AcpModelCaps;
		options: AcpModelOptions;
		busy?: boolean;
		/** Why the last save failed (the server refused it), shown above the buttons. */
		error?: string;
		onsave: (next: AcpModelOptions) => void | Promise<void>;
		onclose: () => void;
	} = $props();

	// a draft of the saved settings, taken once (the caller remounts the sheet per model): Save sends it, closing drops it
	const start = untrack(() => ({
		name: options.name ?? "",
		level: (options.defaultThinkingLevel && caps.levels.includes(options.defaultThinkingLevel) ? options.defaultThinkingLevel : "auto") as ThinkingLevel | "auto",
		tier: (caps.fast && options.defaultServiceTier ? options.defaultServiceTier : "auto") as "auto" | "default" | "priority",
	}));
	let name = $state(start.name);
	let level = $state(start.level);
	let tier = $state(start.tier);

	function save() {
		void onsave({ ...(name.trim() ? { name: name.trim() } : {}), ...(level !== "auto" ? { defaultThinkingLevel: level } : {}), ...(tier !== "auto" ? { defaultServiceTier: tier } : {}) });
	}
</script>

<Modal {onclose} title={options.name || cliName} width="m" layer={4} portal dismissible={!busy}>
	<DialogBody gap>
		<section class="fsec">
			<div class="meta">
				{#if options.name && options.name !== cliName}<span class="cli">{cliName}</span>{/if}
				<code class="value">{value}</code>
			</div>
			{#if description}<p class="hint">{description}</p>{/if}
			<label class="field-row">
				<span class="section-label">{t("표시 이름")}</span>
				<input class="field" bind:value={name} maxlength={80} placeholder={cliName} autocomplete="off" disabled={busy} />
				<small class="hint">{t("모델 선택과 대화에 이 이름으로 나옵니다. 비우면 CLI의 이름을 씁니다.")}</small>
			</label>
		</section>

		<section class="fsec">
			<div class="section-label">{t("새 대화 기본 강도")}</div>
			{#if caps.levels.length}
				<Segmented scale size="sm" label={t("새 대화 기본 강도")} disabled={busy}
					options={[{ id: "auto" as const, label: t("자동") }, ...caps.levels.map((l) => ({ id: l, label: thinkingLabel(l), level: l }))]}
					value={level} onchange={(l) => (level = l)} />
				{#if !caps.known}<small class="hint">{t("이 모델을 아직 읽지 않아 계정 전체 목록을 보여 줍니다. 새로고침하면 정확해집니다.")}</small>{/if}
			{:else}
				<p class="hint">{t("이 모델은 CLI에서 추론 강도를 고를 수 없습니다.")}</p>
			{/if}
		</section>

		<section class="fsec">
			{#if caps.fast}
				<!-- the picker's own speed row (CLI mode): the same choices and wording as when picking the model for a chat -->
				<TierOptions disabled={busy} model={value} lookup={false} offered={["priority"]} cli label={t("새 대화 기본 속도")}
					value={tier === "auto" ? null : tier} onchange={(v) => { if (!busy) tier = v === "priority" || v === "default" ? v : "auto"; }} />
			{:else}
				<div class="section-label">{t("새 대화 기본 속도")}</div>
				<p class="hint">{caps.known ? t("이 모델은 CLI에 고속 모드가 없습니다.") : t("이 모델을 아직 읽지 않아 고속 모드가 있는지 모릅니다. 새로고침하면 확인합니다.")}</p>
			{/if}
		</section>
		{#if error}<Notice tone="danger" size="sm">{error}</Notice>{/if}
	</DialogBody>
	<DialogFooter rule safe>
		<Button onclick={onclose} disabled={busy}>{t("취소")}</Button>
		<Button variant="primary" onclick={save} disabled={busy}>{t("저장")}</Button>
	</DialogFooter>
</Modal>

<style>
	.fsec { display: flex; flex-direction: column; gap: 8px; }
	.meta { display: flex; align-items: baseline; gap: 8px; min-width: 0; flex-wrap: wrap; }
	.cli { font-size: var(--fs-md); line-height: 20px; color: var(--text); }
	.value { font-family: var(--mono); font-size: var(--fs-2xs); line-height: 16px; color: var(--text-faint); overflow-wrap: anywhere; }
	.field-row { display: flex; flex-direction: column; gap: 8px; }
	.hint { margin: 0; font-size: var(--fs-xs); line-height: 16px; color: var(--text-dim); }
</style>
