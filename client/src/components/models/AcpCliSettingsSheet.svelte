<script lang="ts">
	import { t } from "../../lib/i18n";
	import type { AcpCompactionCaps, AcpCompactionEntry, AcpFailoverEntry } from "../../lib/types";
	import AcpCompactionSection from "./AcpCompactionSection.svelte";
	import Button from "../ui/Button.svelte";
	import DialogBody from "../ui/DialogBody.svelte";
	import DialogFooter from "../ui/DialogFooter.svelte";
	import Modal from "../ui/Modal.svelte";
	import Notice from "../ui/Notice.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import Switch from "../ui/Switch.svelte";

	/**
	 * Per-CLI settings shared by every account of one agent CLI: automatic account switching (failover) and
	 * context compaction. Changes save immediately, matching the inline controls they replaced.
	 */
	let {
		name,
		failover,
		switchableCount,
		compactionCaps,
		compaction,
		busy = false,
		error = "",
		onsavefailover,
		onsavecompaction,
		onclose,
	}: {
		name: string;
		failover?: AcpFailoverEntry;
		switchableCount: number;
		compactionCaps?: AcpCompactionCaps;
		compaction?: AcpCompactionEntry;
		busy?: boolean;
		error?: string;
		onsavefailover: (change: Partial<AcpFailoverEntry>) => void | Promise<void>;
		onsavecompaction: (change: Partial<AcpCompactionEntry>) => Promise<boolean>;
		onclose: () => void;
	} = $props();
</script>

<Modal {onclose} title={t("{name} 설정", { name })} width="m" layer={4} portal dismissible={!busy}>
	<DialogBody gap>
		{#if failover}
			<section class="fsec">
				<div class="section-label">{t("자동 계정 전환")}</div>
				<SettingRow label={t("사용량 한도에 도달하면 전환")} hint={t("대화 중 사용량 한도에 도달하면 이 CLI의 계정 순서에 따라 다음 계정으로 전환합니다. 다음 계정은 이전 대화를 기억하지 못하므로 같은 메시지를 최근 대화 내용과 함께 다시 보냅니다.")}>
					<Switch checked={failover.enabled} label={t("사용량 한도에 도달하면 전환")} disabled={busy} onchange={(v) => void onsavefailover({ enabled: v })} />
				</SettingRow>
				<SettingRow label={t("로그아웃 시에도 전환")} dim={!failover.enabled} hint={t("현재 계정이 로그아웃된 상태일 때도 다음 계정으로 전환합니다.")}>
					<Switch checked={failover.onSignedOut} label={t("로그아웃 시에도 전환")} disabled={busy || !failover.enabled} onchange={(v) => void onsavefailover({ onSignedOut: v })} />
				</SettingRow>
				<SettingRow label={t("병렬 실행 분산")} hint={t("자동 선택한 새 대화와 서브에이전트를 여러 계정에 분산합니다. 자동 전환에서 제외한 계정은 사용하지 않습니다.")}>
					<Switch checked={!!failover.distribute} label={t("병렬 실행 분산")} disabled={busy} onchange={(v) => void onsavefailover({ distribute: v })} />
				</SettingRow>
				{#if failover.distribute}
					<div class="section-label">{t("계정 선택 방식")}</div>
					<Segmented label={t("계정 선택 방식")} disabled={busy} value={failover.roundRobin ? "rotate" : "priority"}
						options={[{ id: "priority", label: t("우선순위대로") }, { id: "rotate", label: t("번갈아 사용") }] as const}
						onchange={(v) => void onsavefailover({ roundRobin: v === "rotate" })} />
					<p class="hint">{failover.roundRobin ? t("새 작업마다 다음 계정을 사용합니다. 한도에 도달한 계정은 건너뜁니다.") : t("앞 계정이 한도에 도달하면 다음 계정을 사용합니다.")}</p>
				{/if}
				{#if failover.enabled && switchableCount < 2}
					<p class="hint">{t("자동 전환을 사용하려면 사용할 수 있는 계정이 2개 이상 필요합니다. 계정을 추가해 로그인하면 자동 전환을 사용할 수 있습니다.")}</p>
				{/if}
			</section>
		{/if}
		{#if compactionCaps && compaction}
			<AcpCompactionSection embedded {name} caps={compactionCaps} value={compaction} {busy} onsave={onsavecompaction} />
		{/if}
		{#if error}<Notice tone="danger" size="sm">{error}</Notice>{/if}
	</DialogBody>
	<DialogFooter rule safe>
		<Button onclick={onclose} disabled={busy}>{t("닫기")}</Button>
	</DialogFooter>
</Modal>

<style>
	.fsec { display: flex; flex-direction: column; gap: 8px; }
	.hint { margin: 0; font-size: var(--fs-xs); line-height: 16px; color: var(--text-dim); }
</style>
