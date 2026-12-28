<script lang="ts">
	import Button from "../ui/Button.svelte";
	import DialogBody from "../ui/DialogBody.svelte";
	import DialogFooter from "../ui/DialogFooter.svelte";
	import FormField from "../ui/FormField.svelte";
	import Modal from "../ui/Modal.svelte";
	import Notice from "../ui/Notice.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import Switch from "../ui/Switch.svelte";
	import { errorText, type Api } from "../../lib/api";
	import { t } from "../../lib/i18n";
	import type { SkillList, SkillSource } from "../../lib/types";

	/**
	 * Edits one skill's SKILL.md: the description the model reads to decide when to use it, whether it is manual-only
	 * (`disable-model-invocation`) and the instructions. The name and the other frontmatter keys are left as they are.
	 */
	let { source, cwd, api, onsaved, onclose }: { source: SkillSource; cwd: string; api: Api; onsaved: (list: SkillList) => void; onclose: () => void } = $props();

	// The viewer mounts again after this form closes; let its Modal capture the original opener.
	const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	function back() {
		if (opener?.closest('[role="dialog"]')) opener.focus({ preventScroll: true });
		onclose();
	}

	// svelte-ignore state_referenced_locally
	let description = $state(source.description);
	// svelte-ignore state_referenced_locally
	let manualOnly = $state(source.manualOnly);
	// svelte-ignore state_referenced_locally
	let body = $state(source.body);
	let busy = $state(false);
	let error = $state("");

	async function submit(e: Event) {
		e.preventDefault();
		if (busy) return;
		busy = true;
		error = "";
		try {
			onsaved(await api.saveSkill(source.name, { description, manualOnly, body, cwd }));
			back();
		} catch (e) {
			error = errorText(e);
		} finally {
			busy = false;
		}
	}
	const home = (p: string) => p.replace(/^\/home\/[^/]+/, "~");
</script>

<Modal roomy onclose={back} onback={back} title={t("스킬 편집")} width="xl" maxHeight="760px" safeArea layer={2}>
	<form class="form" onsubmit={submit}>
		<DialogBody gap {busy}>
			<div class="identity">
				<h3>{source.name}</h3>
				<span class="path mono" data-tip={source.path}>{home(source.path)}</span>
			</div>
			<FormField label={t("설명")} hint={t("에이전트가 이 스킬을 언제 쓸지 판단하는 근거입니다. 무엇을 하고 언제 쓰는지 적으세요.")}>
				<textarea class="field area" bind:value={description} rows="3" maxlength="1024" required></textarea>
			</FormField>
			<SettingRow label={t("자동 호출")} hint={manualOnly ? t("에이전트는 이 스킬을 모릅니다. /skill:이름 으로 직접 부를 때만 쓰입니다.") : t("에이전트가 필요할 때 스스로 읽어 씁니다.")}>
				<Switch checked={!manualOnly} disabled={busy} onchange={(on) => (manualOnly = !on)} label={t("자동 호출")} />
			</SettingRow>
			<FormField label={t("지침")}>
				<textarea class="field mono area" bind:value={body} rows="14" spellcheck="false"></textarea>
			</FormField>
			{#if source.extraFiles}<p class="hint">{t("이 스킬 폴더에는 파일 {n}개가 더 있습니다. 여기서는 SKILL.md만 고칩니다.", { n: source.extraFiles })}</p>{/if}
		</DialogBody>
		<DialogFooter rule>
			{#snippet above()}
				{#if error}<Notice tone="danger" size="sm">{error}</Notice>{/if}
			{/snippet}
			<Button onclick={back} disabled={busy}>{t("취소")}</Button>
			<Button variant="primary" type="submit" {busy}>{t("저장")}</Button>
		</DialogFooter>
	</form>
</Modal>

<style>
	.form { display: contents; }
	.identity { display: grid; gap: 4px; overflow-wrap: anywhere; user-select: text; }
	h3 { margin: 0; font-size: var(--fs-lg); line-height: 20px; }
	.path { color: var(--text-dim); font-size: var(--fs-xs); line-height: 16px; }
	.hint { margin: 0; font-size: var(--fs-xs); line-height: 20px; color: var(--text-faint); }
	.area { font-size: var(--fs-sm); line-height: 20px; }
	@media (max-width: 640px), (pointer: coarse) {
		/* Prevent iOS Safari auto-zoom on focus. */
		.area { font-size: var(--fs-lg); line-height: 24px; }
	}
</style>
