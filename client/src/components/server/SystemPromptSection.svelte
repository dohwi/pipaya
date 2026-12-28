<script lang="ts">
	import Badge from "../ui/Badge.svelte";
	import Button from "../ui/Button.svelte";
	import Notice from "../ui/Notice.svelte";
	import { t } from "../../lib/i18n";
	import { Api, errorText } from "../../lib/api";
	import { app } from "../../lib/store.svelte";
	import { settingsDrafts } from "../../lib/settings-drafts.svelte";
	import type { SystemPromptInfo } from "../../lib/types";

	/**
	 * Server-wide default base system prompt for new conversations. Pre-filled with the active effective prompt
	 * (built-in default or saved override) so users can inspect and edit 100% of it. Saving text identical to the
	 * built-in default (or blank) stores `null` so future built-in updates continue to apply. Hidden on older servers.
	 *
	 * Text typed here but not saved yet is kept in `settingsDrafts` under this server's own key (memory only: a prompt can
	 * hold private instructions), so a look at another section, the prompt templates or another settings pane and back
	 * shows it again. Saving and restoring the default drop it; a failed save keeps it.
	 */
	let { serverId }: { serverId: string } = $props();

	let info = $state.raw<SystemPromptInfo | null>(null);
	let draft = $state("");
	let busy = $state(false);
	let error = $state("");
	let seq = 0;

	const server = $derived(app.servers.find((s) => s.id === serverId));
	const baseUrl = $derived(server?.baseUrl ?? "");
	const draftKey = $derived(`system-prompt:${serverId}:${baseUrl}`);
	const token = $derived(server?.token ?? "");
	const api = () => (baseUrl ? new Api({ baseUrl, token }) : null);

	async function load(url: string, tok: string) {
		const mine = ++seq;
		if (!url) return;
		try {
			const r = await new Api({ baseUrl: url, token: tok }).systemPrompt();
			if (mine === seq) {
				// an edit left unsaved here wins over the server's own text, even an emptied field ("" is a real draft)
				const kept = settingsDrafts.get<string>(draftKey);
				info = r;
				draft = kept ?? r.effective;
			}
		} catch {
			/* an older server: the section stays hidden */
		}
	}

	$effect(() => {
		const url = baseUrl;
		const tok = token;
		info = null;
		draft = "";
		error = "";
		busy = false;
		void load(url, tok);
	});

	const resolvedPrompt = $derived.by(() => {
		if (!info) return null;
		const trimmed = draft.trim();
		if (!trimmed || trimmed === info.fallback.trim()) return null;
		return trimmed;
	});

	const isCustomized = $derived(Boolean(info && info.saved !== null));
	const dirty = $derived(Boolean(info && resolvedPrompt !== info.saved));

	/**
	 * The unsaved text waits in memory while the section is closed (per server, so two servers never share one draft).
	 * A value that matches what the server holds is not a change: drop it, so the next visit shows the server's text.
	 */
	$effect(() => {
		if (!info) return;
		if (draft !== info.effective) settingsDrafts.set(draftKey, draft);
		else settingsDrafts.clear(draftKey);
	});

	async function save(nextPrompt: string | null) {
		const a = api();
		if (!a || !info || busy) return;
		const mine = seq;
		const key = draftKey;
		const sent = draft;
		busy = true;
		error = "";
		try {
			const updated = await a.setSystemPrompt(nextPrompt);
			// This section may have been closed and reopened during the save.
			if (settingsDrafts.get<string>(key) === sent) settingsDrafts.clear(key);
			if (mine !== seq) return;
			info = updated;
			if (draft === sent) draft = updated.effective;
			app.toast(updated.saved === null ? t("기본 시스템 프롬프트를 복원했습니다") : t("기본 시스템 프롬프트를 저장했습니다"), "ok");
		} catch (e) {
			// the typed text stays (and stays kept) so the save can be retried
			if (mine === seq) error = t("기본 시스템 프롬프트를 저장하지 못했습니다: {error}", { error: errorText(e) });
		} finally {
			if (mine === seq) busy = false;
		}
	}

	function resetToDefault() {
		if (!info) return;
		if (info.saved === null) {
			draft = info.fallback;
			return;
		}
		void save(null);
	}
</script>

{#if info}
	<section class="prompt-group set-group">
		<div class="head">
			<div class="section-label">{t("기본 시스템 프롬프트")}</div>
			{#if isCustomized}<Badge tone="accent">{t("수정됨")}</Badge>{/if}
		</div>
		<p class="hint note">
			{t("새 대화가 시작될 때 모델에 전달되는 기본 시스템 프롬프트입니다. 이미 시작된 대화에는 영향을 주지 않습니다.")}
		</p>
		<Notice tone="warn" size="sm" raised>
			{t("기본 시스템 프롬프트를 수정하거나 핵심 지침을 지우면 도구 사용, 작업 폴더 이동, 파일 링크 같은 기본 기능이 제대로 동작하지 않을 수 있습니다. 지침을 추가하려면 AGENTS.md를 사용하는 편이 안전합니다.")}
		</Notice>
		<textarea
			class="field area"
			rows="7"
			maxlength={100000}
			aria-label={t("기본 시스템 프롬프트")}
			disabled={busy}
			bind:value={draft}
		></textarea>
		<p class="hint note">
			{t("비우거나 기본 프롬프트와 같게 저장하면 기본 프롬프트가 계속 적용되고, 이후 업데이트도 자동으로 반영됩니다.")}
		</p>
		<details class="locked-box">
			<summary class="locked-label">{t("대화 시작 시 자동으로 덧붙는 내용 (읽기 전용)")}</summary>
			<pre class="locked-pre">{t("Environment: home cwd=<작업 폴더> | os=<OS> | shell=<셸>\n\n# Project instructions\n(전역 ~/.agents/AGENTS.md, 상위 폴더 및 프로젝트의 AGENTS.md)\n\n<available_skills>\n(활성 스킬 목록)")}</pre>
		</details>
		<div class="actions">
			<Button variant="ghost" size="sm" disabled={(!isCustomized && draft.trim() === info.effective.trim()) || busy} onclick={resetToDefault}>
				{t("기본값 복원")}
			</Button>
			<Button variant="primary" size="sm" disabled={!dirty || busy} onclick={() => void save(resolvedPrompt)}>
				{t("저장")}
			</Button>
		</div>
		{#if error}<Notice tone="danger" size="sm" raised animated>{error}</Notice>{/if}
	</section>
{/if}

<style>
	section {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.head {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.head .section-label {
		margin: 0;
	}
	.note {
		margin: 0;
	}
	.area {
		height: auto;
		min-height: 136px;
		padding: 8px 12px;
		resize: vertical;
		font-family: var(--mono);
		font-size: var(--fs-xs);
		line-height: 20px;
	}
	/* touch: 16px, or iOS Safari zooms the page in when the field takes focus (a mouse keeps the 12px mono line) */
	@media (pointer: coarse) {
		.area {
			font-size: var(--fs-lg);
			line-height: 24px;
		}
	}
	.locked-box {
		padding: 8px 12px;
		border: 1px dashed var(--border-strong);
		border-radius: var(--radius-sm);
		background: var(--bg-code);
	}
	.locked-label {
		cursor: pointer;
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-dim);
		font-weight: 500;
	}
	.locked-pre {
		margin: 8px 0 0;
		font-family: var(--mono);
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-dim);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.actions {
		justify-content: flex-end;
		display: flex;
		align-items: center;
		gap: 8px;
	}
</style>
