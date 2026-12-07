<script lang="ts">
	import { untrack } from "svelte";
	import { t } from "../../lib/i18n";
	import { tierLabel } from "../../lib/service-tier";
	import type { AcpModelCaps, AcpModelOptions, ThinkingLevel } from "../../lib/types";
	import Button from "../ui/Button.svelte";
	import DialogBody from "../ui/DialogBody.svelte";
	import DialogFooter from "../ui/DialogFooter.svelte";
	import Ladder from "../ui/Ladder.svelte";
	import Modal from "../ui/Modal.svelte";
	import Notice from "../ui/Notice.svelte";

	/**
	 * One agent CLI model's own settings, like a connection's model page: a display name, the strength and the speed a
	 * new chat on it starts with. Only what the CLI offers on this very model is shown: a model without reasoning effort
	 * has no strength row, one without the CLI's fast mode no speed row, so nothing unreachable can be picked. While the
	 * model was not read yet (`known` false) the account-wide strengths stand in and the speed row stays away.
	 */
	let { value, cliName, description, caps, options, busy = false, error = "", onsave, onclose }: {
		/** The CLI's model value; `default` is the account's own entry (its name is the account's: no alias). */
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

	const own = $derived(value !== "default");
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
		void onsave({ ...(own && name.trim() ? { name: name.trim() } : {}), ...(level !== "auto" ? { defaultThinkingLevel: level } : {}), ...(tier !== "auto" ? { defaultServiceTier: tier } : {}) });
	}
</script>

<Modal {onclose} title={own ? (options.name || cliName) : t("이 계정의 기본 모델")} width="m" layer={4} portal dismissible={!busy}>
	<DialogBody gap>
		<section class="fsec">
			<div class="meta">
				<span class="cli">{cliName}</span>
				{#if own}<code class="value">{value}</code>{/if}
			</div>
			{#if description}<p class="hint">{description}</p>{/if}
			{#if own}
				<label class="field-row">
					<span class="section-label">{t("표시 이름")}</span>
					<input class="field" bind:value={name} maxlength={80} placeholder={cliName} autocomplete="off" disabled={busy} />
					<small class="hint">{t("모델 선택과 대화에 이 이름으로 나옵니다. 비우면 CLI의 이름을 씁니다.")}</small>
				</label>
			{:else}
				<p class="hint">{t("CLI가 그때그때 고르는 모델입니다. 이름은 계정 이름을 따릅니다.")}</p>
			{/if}
		</section>

		<section class="fsec">
			<div class="section-label">{t("새 대화 기본 강도")}</div>
			{#if caps.levels.length}
				<Ladder label={t("새 대화 기본 강도")} disabled={busy}
					options={[{ id: "auto" as const, label: t("자동") }, ...caps.levels.map((l) => ({ id: l, label: l, level: l }))]}
					value={level} onchange={(l) => (level = l)} />
				<small class="hint">
					{t("CLI가 이 모델에 주는 강도만 고를 수 있습니다: {list}.", { list: caps.levels.join(" · ") })}
					{#if !caps.known}{" "}{t("이 모델을 아직 읽지 않아 계정 전체 목록을 보여 줍니다. 새로고침하면 정확해집니다.")}{/if}
				</small>
			{:else}
				<p class="hint">{t("이 모델은 CLI에서 추론 강도를 고를 수 없습니다.")}</p>
			{/if}
		</section>

		<section class="fsec">
			<div class="section-label">{t("새 대화 기본 속도")}</div>
			{#if caps.fast}
				<Ladder label={t("새 대화 기본 속도")} disabled={busy}
					options={[{ id: "auto" as const, label: t("자동") }, { id: "default" as const, label: tierLabel("default") }, { id: "priority" as const, label: tierLabel("priority"), color: "var(--warn)" }]}
					value={tier} onchange={(v) => (tier = v)} />
				<small class="hint">{t("fast는 CLI의 고속 모드를 켭니다. 요금제에 따라 사용량이 더 빨리 줄 수 있습니다. 자동은 CLI 설정을 그대로 둡니다.")}</small>
			{:else}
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
