<script lang="ts">
	import { app } from "../../lib/store.svelte";
	import { t } from "../../lib/i18n";
	import { limitBoard } from "../../lib/limit-board.svelte";
	import { LIMIT_ALERT_STEPS, tileIds, type LimitAlertAt } from "../../lib/limit-strip";
	import Segmented from "../ui/Segmented.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import Switch from "../ui/Switch.svelte";

	/** The limit strip's settings: on or off, the low-allowance toast, and which CLIs it shows. Device-local. */
	const alertOptions = $derived(LIMIT_ALERT_STEPS.map((n) => ({ id: String(n), label: n ? `${n}%` : t("끄기") })));
	const tiles = $derived(tileIds(limitBoard.accounts, app.link?.agentNames));
	const off = $derived(app.prefs.limitStrip === "off");
</script>

<section class="set-group">
	<div class="section-label">{t("계정 잔량")}</div>
	<SettingRow label={t("잔량 표시줄")} hint={t("에이전트 CLI·PI SDK 구독 계정과 확장이 전달한 계정의 잔량을 상단 바(휴대폰은 사이드바 위)에 항상 표시합니다")}>
		<Switch checked={!off} label={t("잔량 표시줄")} onchange={(on) => app.prefs.setLimitStrip(on ? "auto" : "off")} />
	</SettingRow>
	<SettingRow label={t("잔량 부족 알림")} hint={t("에이전트 CLI·PI SDK 구독 계정의 구간별 잔량이 이 값 아래로 떨어지면 한 번 알립니다")}>
		<Segmented size="sm" full={false} label={t("잔량 부족 알림")} value={String(app.prefs.limitAlert)} onchange={(id) => app.prefs.setLimitAlert(Number(id) as LimitAlertAt)} options={alertOptions} />
	</SettingRow>
	{#each tiles as tile (tile.id)}
		<SettingRow label={tile.label} dim={off} hint={t("표시줄에 보이기")}>
			<Switch checked={!app.prefs.limitHidden.includes(tile.id)} disabled={off} label={`${tile.label} ${t("표시줄에 보이기")}`} onchange={(on) => app.prefs.setLimitTileShown(tile.id, on)} />
		</SettingRow>
	{/each}
</section>

<style>
	/* the same card as GeneralPane's own sections (its rules are scoped to that file): 12px between rows, a 34px title line */
	section {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	section > .section-label {
		display: flex;
		align-items: center;
		min-height: var(--control-h-sm);
	}
</style>
