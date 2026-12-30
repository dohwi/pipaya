<script lang="ts">
	import { untrack } from "svelte";
	import Badge from "../ui/Badge.svelte";
	import Button from "../ui/Button.svelte";
	import ConfirmButton from "../ui/ConfirmButton.svelte";
	import DialogBody from "../ui/DialogBody.svelte";
	import DialogFooter from "../ui/DialogFooter.svelte";
	import FormField from "../ui/FormField.svelte";
	import Modal from "../ui/Modal.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import { errorText } from "../../lib/api";
	import { compact } from "../../lib/format";
	import { localeTag, t, tc } from "../../lib/i18n";
	import { goalLabel, goalLevel, goalStopHint, goalTone, goalTotalTime, readGoal, resumable, sameGoal } from "../../lib/goals";
	import { app } from "../../lib/store.svelte";

	/**
	 * One conversation's goal: what to keep working on and, if wanted, how many tokens it may spend (none by default:
	 * the goal runs until it is done, stalls or is stopped, compacting the context as it fills). Opened from the goal row
	 * above the input, `/goal` or `/goal edit`. A new goal starts as soon as it is saved; editing a running one changes what
	 * the next turn reads, and a larger budget lets a goal the old one stopped carry on. The footer pauses / resumes it and
	 * clears it (asked twice).
	 */
	const id = untrack(() => app.goalDialog);
	const serverId = untrack(() => app.serverId);
	const api = untrack(() => app.api);
	const g = $derived(app.goals.of(serverId, id));
	const MAX = 4000;
	const initial = untrack(() => g);
	let objective = $state(initial?.objective ?? "");
	const PRESETS = ["500000", "1000000", "2000000", "5000000"];
	// a budget set some other way (an API call) that is not a preset stays as one more choice
	const own = initial?.tokenBudget ?? null;
	const choices = own && !PRESETS.includes(String(own)) ? [...PRESETS, String(own)].sort((a, b) => Number(a) - Number(b)) : PRESETS;
	const budgets = $derived([{ id: "none", label: t("제한 없음") }, ...choices.map((v) => ({
		id: v,
		label: PRESETS.includes(v) ? compact(Number(v)).replace(/\.0(?=[kM])/, "") : Number(v).toLocaleString(localeTag()),
		title: t("{n} 토큰", { n: Number(v).toLocaleString(localeTag()) }),
	}))]);
	let budget = $state(own === null ? "none" : String(own));
	const budgetValue = $derived(budget === "none" ? null : Number(budget));
	const stopHint = $derived(g ? goalStopHint(g) : "");
	const edited = $derived(objective.trim() !== initial?.objective || budgetValue !== own);
	const canResume = $derived(g && resumable(g.status) && (budgetValue === null || budgetValue > g.tokensUsed));
	const objectiveHint = $derived.by(() => {
		if (g?.status === "complete") return t("시작하면 새 목표로 바뀌고 토큰 사용량과 누적 시간이 초기화됩니다.");
		if (!g?.progress) return t("확인한 결과와 다음 단계를 기록하고, 목표를 달성하거나 진행할 수 없을 때까지 이어서 작업합니다.");
		if (objective.trim() !== g.objective) return t("목표를 바꾸면 이전 진행 기록이 초기화됩니다.");
		return undefined;
	});
	const fresh = $derived(!g || g.status === "complete");
	let busy = $state(false);
	const close = () => { if (!busy) app.goalDialog = null; };

	async function run(fn: () => Promise<void>) {
		if (busy || !id || !serverId || !api) return;
		const current = () => app.api === api && app.serverId === serverId && app.goalDialog === id;
		busy = true;
		try {
			if (!current()) return;
			const latest = await readGoal(api, id);
			if (!current()) return;
			if (!sameGoal(initial, g)) throw new Error(t("목표가 바뀌었습니다. 창을 닫고 다시 열어 확인하세요."));
			app.goals.patch(serverId, id, latest);
			if (!sameGoal(initial, latest)) throw new Error(t("목표가 바뀌었습니다. 창을 닫고 다시 열어 확인하세요."));
			await fn();
			if (current()) app.goalDialog = null;
		} catch (e) {
			app.toast(errorText(e), "error");
		} finally {
			busy = false;
		}
	}

	function save(e?: SubmitEvent) {
		e?.preventDefault();
		const text = objective.trim();
		if (!id || !serverId || !api || !text) return;
		const wasFresh = fresh;
		void run(async () => {
			const saved = await api.putGoal(id, {
				objective: text,
				...(budgetValue !== own || (wasFresh && own !== null) ? { tokenBudget: budgetValue } : {}),
			});
			app.goals.patch(serverId, id, saved);
			app.toast(wasFresh ? t("목표를 정했습니다. 끝날 때까지 이어서 작업합니다") : t("목표를 고쳤습니다"), "ok", id);
		});
	}

	function setStatus(status: "paused" | "active") {
		if (!id || !serverId || !api) return;
		void run(async () => {
			const changes = status === "active" && edited ? { objective: objective.trim(), tokenBudget: budgetValue } : {};
			const saved = await api.patchGoal(id, { status, ...changes });
			app.goals.patch(serverId, id, saved);
			if (saved.status !== status) return app.toast(t("목표가 {state} 상태입니다", { state: goalLabel(saved.status) }), "error", id);
			app.toast(status === "paused" ? t("목표를 일시정지했습니다") : t("목표를 다시 이어 갑니다"), "ok", id);
		});
	}

	function clearGoal() {
		if (!id || !serverId || !api) return;
		void run(async () => {
			await api.deleteGoal(id);
			app.goals.patch(serverId, id, null);
			app.toast(t("목표를 지웠습니다"), "ok", id);
		});
	}

	// A bound textarea initially places the caret at the end, hiding the start of a long objective.
	function showStart(field: HTMLTextAreaElement) {
		field.setSelectionRange(0, 0);
	}

	const tokens = $derived(g ? (g.tokenBudget
		? t("{used} / {budget} 토큰", { used: g.tokensUsed.toLocaleString(localeTag()), budget: g.tokenBudget.toLocaleString(localeTag()) })
		: t("{n} 토큰", { n: g.tokensUsed.toLocaleString(localeTag()) })) : "");
	const revives = $derived(g?.status === "budget_limited" && (budgetValue === null || budgetValue > g.tokensUsed));
	const saveLabel = $derived(g?.status === "complete" ? t("새 목표 시작") : fresh ? t("시작") : revives ? t("저장 후 재개") : t("저장"));
	const budgetHint = $derived.by(() => {
		if (revives) return t("저장하면 이 예산으로 작업을 재개합니다.");
		if (g && resumable(g.status) && !canResume) return t("재개하려면 사용량보다 큰 예산이나 ‘제한 없음’을 선택하세요.");
		if (g?.status === "budget_limited") return t("사용량보다 큰 예산이나 ‘제한 없음’을 선택하고 저장하면 재개합니다.");
		if (g?.status === "active" && budgetValue !== null && budgetValue <= g.tokensUsed) return t("이미 사용한 토큰이 이 예산 이상입니다. 저장하면 작업이 멈춥니다.");
		return budget === "none" ? t("자리를 비울 때 끝없이 돌지 않게 하려면 정해 두세요. 다 쓰면 지금 턴을 정리하고 멈춥니다.") : t("다 쓰면 지금 턴을 정리하고 멈춥니다. 늘리면 이어서 진행합니다.");
	});
</script>

<Modal roomy onclose={close} dismissible={!busy} title={t("목표")} width="m" safeArea>
	<form id="goal-form" onsubmit={save}>
		<DialogBody gap>
			{#if g}
				<p class="now" role="status">
					<Badge size="sm" tone={goalTone(g.status)}>{g.status === "paused" ? tc("state", "일시정지") : goalLabel(g.status)}</Badge>
					<span class={g.status === "complete" ? "" : goalLevel(g)}>{tokens}</span>
					<span class="elapsed">{goalTotalTime(g)}</span>
				</p>
				{#if stopHint}<p class="reason">{stopHint}</p>{/if}
				{#if g.progress && g.status !== "complete"}
					<dl class="checkpoint">
						<dt>{t("최근 진행")}</dt><dd>{g.progress}</dd>
						{#if g.nextStep}<dt>{t("다음 단계")}</dt><dd>{g.nextStep}</dd>{/if}
					</dl>
				{/if}
			{/if}
			<FormField label={t("무엇을 끝낼까요")} hint={objectiveHint}>
				<!-- svelte-ignore a11y_autofocus -->
				<textarea class="field area" rows="5" maxlength={MAX} bind:value={objective} use:showStart disabled={busy} placeholder={t("예: 실패하는 테스트를 모두 고치고 bun run test가 통과할 때까지")} required autofocus={!initial?.progress && !initial?.stopReason}></textarea>
			</FormField>
			<FormField label={t("토큰 예산")} hint={budgetHint} group>
				<Segmented scale disabled={busy} label={t("토큰 예산")} value={budget} options={budgets} onchange={(b) => (budget = b)} />
			</FormField>
		</DialogBody>
	</form>
	<DialogFooter rule wrap>
		{#snippet start()}
			{#if g}<ConfirmButton disabled={busy} confirmLabel={t("지울까요?")} onconfirm={clearGoal}>{t("지우기")}</ConfirmButton>{/if}
		{/snippet}
		{#if g && g.status === "active"}
			<Button disabled={busy} onclick={() => setStatus("paused")}>{t("일시정지")}</Button>
		{:else if g && resumable(g.status)}
			{#if edited}<Button type="submit" form="goal-form" disabled={busy || !objective.trim()}>{t("저장")}</Button>{/if}
			<Button variant="primary" disabled={busy || !canResume || !objective.trim()} onclick={() => setStatus("active")}>{edited ? t("저장 후 재개") : t("재개")}</Button>
		{/if}
		{#if !g || !resumable(g.status)}
			<Button variant="primary" type="submit" form="goal-form" disabled={busy || !objective.trim()} title={`${objective.length.toLocaleString(localeTag())} / ${MAX.toLocaleString(localeTag())}`}>{saveLabel}</Button>
		{/if}
	</DialogFooter>
</Modal>

<style>
	form {
		display: contents;
	}
	/* Keep the saved usage separate from the budget being edited. */
	.now {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 4px 8px;
		font-variant-numeric: tabular-nums;
		overflow-wrap: anywhere;
		margin: 0;
		font-size: var(--fs-xs);
		line-height: 20px;
		color: var(--text-dim);
	}
	.elapsed { margin-left: auto; }
	.now .warn {
		color: var(--warn);
	}
	.now .danger {
		color: var(--danger);
	}
	.reason, .checkpoint {
		margin: 0;
		font-size: var(--fs-sm);
		line-height: 20px;
		overflow-wrap: anywhere;
	}
	.checkpoint {
		display: grid;
		grid-template-columns: max-content minmax(0, 1fr);
		gap: 8px 12px;
	}
	.checkpoint dt { color: var(--text-dim); }
	.checkpoint dd { margin: 0; white-space: pre-line; }
	.area {
		height: auto;
		padding: 8px 12px;
		resize: vertical;
		font-size: var(--fs-sm);
		line-height: 20px;
	}
	/* touch: 16px, or iOS zooms the page in when the field takes focus */
	@media (pointer: coarse) {
		.area {
			font-size: var(--fs-lg);
			line-height: 24px;
		}
	}
</style>
