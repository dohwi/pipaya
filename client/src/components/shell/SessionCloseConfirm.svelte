<script lang="ts">
	import { verticalFade } from "../../lib/edge-fade";
	import { t } from "../../lib/i18n";
	import { sessionTitle } from "../../lib/session-title";
	import { app } from "../../lib/store.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import Switch from "../ui/Switch.svelte";
	import ConfirmDialog from "../ui/ConfirmDialog.svelte";

	/**
	 * Closing a tab that needs confirmation (working/asking conversation, a conversation with active scheduled tasks, or a
	 * pinned conversation/terminal — via tab X, row menu, or shortcut): asks once, through the shared ConfirmDialog. "Keep
	 * open" takes focus, so a stray Enter never closes it by accident.
	 */
	let last = $state<NonNullable<typeof app.sessionCloseConfirm> | null>(null);
	$effect(() => {
		if (app.sessionCloseConfirm) last = app.sessionCloseConfirm;
	});
	const shown = $derived(app.sessionCloseConfirm ?? last);
	const cancel = () => app.sessionCloseConfirm?.cancel();
	const ok = () => app.sessionCloseConfirm?.confirm();

	const family = $derived(!!shown?.targets.length);
	const targets = $derived(shown?.targets ?? []);
	let listHeight = $state(0);
	let viewportHeight = $state(0);
	const parent = $derived(targets.slice(0, 1));
	function closeLabel(rows: typeof targets) {
		return rows.some(({ info }) => info?.hold === "working" || info?.hold === "asking")
			? t("중단하고 {n}개 닫기", { n: rows.length }) : t("{n}개 닫기", { n: rows.length });
	}
	const title = $derived.by(() => {
		if (family) return t("대화를 닫을까요?");
		switch (shown?.hold) {
			case "asking": return t("답을 기다리는 대화를 닫을까요?");
			case "scheduled": return t("예약 작업이 있는 대화를 닫을까요?");
			case "pinned": return t("고정된 대화를 닫을까요?");
			case "pinned-terminal": return t("고정된 터미널을 닫을까요?");
			default: return t("작업 중인 대화를 닫을까요?");
		}
	});
	const description = $derived.by(() => {
		if (family) return t("기록은 삭제되지 않으며 닫은 대화에서 다시 열 수 있습니다.");
		const name = shown ? sessionTitle(shown.title) : "";
		const n = shown?.scheduledCount ?? 0;
		switch (shown?.hold) {
			case "scheduled":
				return shown?.pinned
					? t("‘{name}’의 고정이 해제되고, 예약 작업 {n}개는 닫힌 동안 건너뜁니다. 기록은 남아 /resume 으로 다시 열 수 있습니다.", { name, n: Math.max(1, n) })
					: t("‘{name}’의 예약 작업 {n}개는 닫힌 동안 건너뜁니다. 기록은 남아 /resume 으로 다시 열 수 있습니다.", { name, n: Math.max(1, n) });
			case "pinned": return t("‘{name}’의 고정이 해제됩니다. 기록은 남아 /resume 으로 다시 열 수 있습니다.", { name });
			case "pinned-terminal": return t("‘{name}’의 고정이 해제되고 셸이 종료됩니다.", { name });
			default:
				return n > 0
					? t("‘{name}’의 작업이 중단되고, 예약 작업 {n}개도 닫힌 동안 건너뜁니다. 기록은 남아 /resume 으로 다시 열 수 있습니다.", { name, n })
					: t("‘{name}’의 작업이 중단됩니다. 기록은 남아 /resume 으로 다시 열 수 있습니다.", { name });
		}
	});
	const confirmLabel = $derived(
		family ? closeLabel(shown?.includeChildren ? targets : parent) :
		shown?.hold === "pinned" || shown?.hold === "scheduled"
			? t("닫기")
			: shown?.hold === "pinned-terminal"
				? t("종료하고 닫기")
				: t("중단하고 닫기"),
	);
</script>

{#if app.sessionCloseConfirm}
	<ConfirmDialog
		id="session-close"
		paired
		{title}
		{description}
		oncancel={cancel}
		actions={[
			{ label: t("계속 두기"), variant: "primary", onclick: cancel },
			{ label: confirmLabel, reserveLabel: family ? closeLabel(shown?.includeChildren ? parent : targets) : undefined, variant: "ghost", destructive: true, onclick: ok },
		]}
	>
		{#if family && shown}
			{@const label = t("하위 대화 {n}개 함께 닫기", { n: shown.targets.length - 1 })}
			<div class="scope">
				<SettingRow {label}>
					<Switch {label} checked={shown.includeChildren} onchange={(on) => { if (shown) shown.includeChildren = on; }} />
				</SettingRow>
				<div class="vfade">
					<!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard scrolling only when the list overflows) -->
					<div class="scroll" use:verticalFade bind:clientHeight={viewportHeight} role="region"
						tabindex={listHeight > viewportHeight + 1 ? 0 : undefined}
						aria-label={t("닫을 대화 {n}개", { n: shown.includeChildren ? targets.length : 1 })}>
						<ul bind:offsetHeight={listHeight}>
							{#each shown.targets as target, i (target.id)}
								{@const info = target.info}
								{@const kept = i > 0 && !shown.includeChildren}
								<li class:child={i > 0}>
									<span>{target.title}</span>
									<small class:kept>
										<span aria-hidden={kept} class:hidden={kept}>{info ? [
											info.hold === "working" ? t("작업 중단") : info.hold === "asking" ? t("답변 대기 중단") : "",
											info.pinned ? t("고정 해제") : "",
											info.scheduledCount ? t("예약 {n}개 건너뜀", { n: info.scheduledCount }) : "",
										].filter(Boolean).join(" · ") : t("닫기")}</span>
										{#if i > 0}<span aria-hidden={!kept} class:hidden={!kept}>{t("계속 두기")}</span>{/if}
									</small>
								</li>
							{/each}
						</ul>
					</div>
				</div>
			</div>
		{/if}
	</ConfirmDialog>
{/if}

<style>
	.scope { align-self: stretch; margin-top: 8px; text-align: start; }
	.vfade { margin-top: 12px; border-top: 1px solid var(--border); --fade-bg: var(--bg-elev); --fade-h: 24px; }
	.scroll { max-height: min(calc(var(--dvh) * 0.32), 240px); overflow: auto; }
	ul { list-style: none; margin: 0; padding: 8px 0 0; }
	.vfade:has(.scroll:focus-visible) { outline: 2px solid var(--accent); outline-offset: 2px; }
	.scroll:focus-visible { outline: none; }
	li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 8px; padding: 4px 0; font-size: var(--fs-sm); line-height: 20px; overflow-wrap: anywhere; }
	li > span { flex: 1 1 128px; min-width: 0; }
	li:not(.child) { font-weight: 600; }
	.child { padding-inline-start: 16px; color: var(--text-dim); }
	small { display: grid; text-align: end; color: var(--warn); font-size: var(--fs-xs); font-weight: 400; }
	small span { grid-area: 1 / 1; }
	small.kept { color: var(--text-dim); }
	.hidden { visibility: hidden; }
	@media (max-height: 480px) {
		.scope { margin-top: 0; }
		.vfade { margin-top: 8px; --fade-h: 16px; }
		.scroll { max-height: min(calc(var(--dvh) * 0.24), 96px); }
	}
</style>
