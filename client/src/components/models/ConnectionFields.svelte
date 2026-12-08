<script lang="ts">
	import { msg, t } from "../../lib/i18n";
	import { collapseIn, collapseOut } from "../../lib/motion";
	import type { ApiFormat } from "../../lib/types";
	import type { Form } from "../../lib/connection-form";
	import FormField from "../ui/FormField.svelte";
	import Select from "../ui/Select.svelte";
	import Switch from "../ui/Switch.svelte";

	/**
	 * The connection's own settings: its name and id, the endpoint, the API format, whether a key is needed (and, for a
	 * new one, the key), and how many requests it runs at once. Edits go straight into `form`; the id follows the name until the user types one (`onname`).
	 */
	let { form, onname }: { form: Form; onname: (name: string) => void } = $props();

	const formats: { id: ApiFormat; label: string }[] = [
		{ id: "openai-completions", label: msg("OpenAI 호환 (Chat Completions)") },
		{ id: "openai-responses", label: "OpenAI Responses" },
		{ id: "anthropic-messages", label: "Anthropic Messages" },
	];
</script>

<section class="fsec">
	<div class="section-label">{t("연결 정보")}</div>
	<FormField label={t("이름")}>
		<input class="field" value={form.name} oninput={(e) => onname(e.currentTarget.value)} placeholder={t("예: 내 프록시")} autocomplete="off" />
	</FormField>
	<FormField label={t("엔드포인트 (Base URL)")}>
		<input class="field mono" bind:value={form.baseUrl} placeholder="https://host.example/v1" autocomplete="off" autocapitalize="off" spellcheck="false" inputmode="url" />
	</FormField>
	<FormField label={t("API 형식")}>
		<Select value={form.api} onchange={(api) => { form.api = api; }} options={formats.map((f) => ({ value: f.id, label: t(f.label) }))} />
	</FormField>
	<div class="switchrow">
		<span class="swtext">
			<b id="auth-req-l">{t("API 키 필요")}</b>
			<small id="auth-req-d">{t("켜면 저장된 키가 있어야 이 연결의 모델을 쓸 수 있습니다")}</small>
		</span>
		<Switch checked={form.authRequired} label={t("API 키 필요")} describedby="auth-req-d" onchange={(on) => { form.authRequired = on; }} />
	</div>
	{#if form.isNew && form.authRequired}
		<div in:collapseIn out:collapseOut>
			<FormField label={t("API 키")} hint={t("키를 더 넣거나 순서를 정하는 건 저장한 뒤 연결 수정에서 할 수 있습니다.")}>
				<input class="field mono" type="password" bind:value={form.apiKey} placeholder={t("API 키")} autocomplete="off" autocapitalize="off" spellcheck="false" />
			</FormField>
		</div>
	{/if}
	{#if form.isNew}
		<FormField label={t("프록시")} hint={t("이 연결의 모든 요청이 이 주소를 거쳐 나갑니다. API 연결은 http:// 와 https:// 프록시만 쓸 수 있습니다. 비워 두면 서버에서 바로 나갑니다.")}>
			<input class="field mono" bind:value={form.proxy} placeholder="http://user:pass@host:port" autocomplete="off" autocapitalize="off" spellcheck="false" inputmode="url" />
		</FormField>
	{/if}
	<FormField label={t("동시 요청 수")} hint={t("이 연결로 한 번에 보낼 수 있는 최대 요청 수입니다. 모든 대화·서브에이전트·보조 호출에 함께 적용되고, 넘치는 요청은 차례를 기다립니다. 비워 두면 제한하지 않습니다.")}>
		<input class="field mono" inputmode="numeric" bind:value={form.maxConcurrent} placeholder={t("제한 없음")} autocomplete="off" />
	</FormField>
	<FormField label="ID">
		<input
			class="field mono"
			value={form.id}
			oninput={(e) => { form.id = e.currentTarget.value; form.idTouched = true; }}
			disabled={!form.isNew}
			placeholder="my-proxy"
			autocomplete="off"
			autocapitalize="off"
			spellcheck="false"
		/>
	</FormField>
	{#if form.isNew}<p class="hint note">{t("모델이 없어도 저장할 수 있습니다. 비워 두면 저장할 때 이 주소에서 모델 목록을 불러오고, 불러오지 못해도 연결은 저장됩니다.")}</p>{/if}
</section>

<style>
	.switchrow {
		display: flex;
		flex-direction: row;
		align-items: center;
		gap: 12px;
		padding: 8px 12px;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: var(--bg-elev);
		justify-content: space-between;
	}
	.swtext {
		display: flex;
		flex-direction: column;
		gap: 4px;
		min-width: 0;
	}
	/* whole-pixel line boxes (rule 3): 1.55 gave 20.14 + 18.59 */
	.swtext b {
		font-size: var(--fs-sm);
		line-height: 20px;
		font-weight: 600;
		color: var(--text);
	}
	.swtext small {
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-faint);
	}
	.note {
		margin: 0;
	}
	.fsec {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
</style>
