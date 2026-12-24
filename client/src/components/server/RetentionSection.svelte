<script lang="ts">
	import DialogBody from "../ui/DialogBody.svelte";
	import DialogFooter from "../ui/DialogFooter.svelte";
	import Modal from "../ui/Modal.svelte";
	import Notice from "../ui/Notice.svelte";
	import Button from "../ui/Button.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import Select from "../ui/Select.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import Switch from "../ui/Switch.svelte";
	import { t } from "../../lib/i18n";
	import { fullTime } from "../../lib/format";
	import { livePast } from "../../lib/minute-clock.svelte";
	import { Api, ApiError, errorText } from "../../lib/api";
	import { sessionTitle } from "../../lib/session-title";
	import { app } from "../../lib/store.svelte";
	import type { RetentionInfo, RetentionSettings, RetentionPreview } from "../../lib/types";

	/**
	 * Deleting chats not used for a while: the server checks once an hour. Running chats and chats waiting for an
	 * answer are never deleted. The section stays hidden when the server cannot tell (an older server).
	 */
	let { serverId, onrun }: { serverId: string; onrun?: () => void } = $props();

	const DAY_CHOICES = [7, 14, 30, 60, 90, 180, 365];

	let info = $state<RetentionInfo | null>(null);
	let error = $state("");
	let busy = $state(false);
	let confirmation = $state.raw<RetentionPreview | null>(null);
	let visibleCount = $state(50);
	let confirmOpenChats = $state(false);
	let seq = 0;

	const server = $derived(app.servers.find((s) => s.id === serverId));
	const api = () => (server ? new Api({ baseUrl: server.baseUrl, token: server.token }) : null);

	async function load() {
		const mine = ++seq;
		const a = api();
		if (!a) return;
		try {
			const r = await a.retention();
			if (mine === seq) info = r;
		} catch {
			/* an older server: the section stays hidden */
		}
	}
	$effect(() => {
		void serverId;
		confirmOpenChats = false;
		confirmation = null;
		info = null;
		void load();
	});

	async function save(next: RetentionSettings) {
		const a = api();
		if (!a || !info) return;
		const mine = seq;
		const before = info;
		info = { ...info, settings: next };
		busy = true;
		error = "";
		try {
			const updated = await a.setRetention(next);
			if (mine === seq) info = updated;
		} catch (e) {
			if (mine !== seq) return;
			info = before;
			error = t("보관 설정을 저장하지 못했습니다: {error}", { error: errorText(e) });
		} finally {
			busy = false;
		}
	}

	async function preview() {
		const a = api();
		if (!a || busy || !info) return;
		const mine = seq;
		busy = true;
		error = "";
		try {
			const result = await a.retentionPreview();
			if (mine !== seq || !info) return;
			info = { ...info, settings: result.settings, due: result.items.length };
			visibleCount = 50;
			if (result.items.length) confirmation = result;
			else error = t("정리 대상이 바뀌었습니다. 확인한 뒤 다시 시도하세요.");
		} catch (e) {
			if (mine === seq) error = e instanceof ApiError && e.status === 404 ? t("이 서버는 아직 이 기능을 지원하지 않습니다. 서버를 업데이트하세요") : errorText(e);
		} finally { busy = false; }
	}

	function changeEnabled(enabled: boolean) {
		if (!info || busy) return;
		if (enabled && !info.settings.onlyClosed) confirmOpenChats = true;
		else void save({ ...info.settings, enabled });
	}

	function changeScope(scope: "closed" | "all") {
		if (!info?.settings.enabled || busy) return;
		if (scope === "all") confirmOpenChats = true;
		else void save({ ...info.settings, onlyClosed: true });
	}

	function includeOpenChats() {
		confirmOpenChats = false;
		if (info && !busy) void save({ ...info.settings, enabled: true, onlyClosed: false });
	}

	async function runNow() {
		const a = api();
		const reviewed = confirmation;
		if (!a || !reviewed || busy) return;
		busy = true;
		error = "";
		try {
			const { deleted } = await a.runRetention(reviewed);
			if (confirmation !== reviewed) return;
			confirmation = null;
			await load();
			if (deleted) onrun?.();
			app.toast(t("{n}개를 지웠습니다.", { n: deleted }), "ok");
		} catch (e) {
			if (confirmation !== reviewed) return;
			if (e instanceof ApiError && e.status === 409) {
				confirmation = null;
				await load();
				error = t("정리 대상이 바뀌었습니다. 확인한 뒤 다시 시도하세요.");
			} else error = errorText(e);
		} finally {
			busy = false;
		}
	}

	const dayLabel = (d: number) => (d % 365 === 0 ? t("{n}년", { n: d / 365 }) : t("{n}일", { n: d }));
	const dayOptions = $derived.by(() => {
		const days = info ? [...new Set([...DAY_CHOICES, info.settings.days])].sort((a, b) => a - b) : DAY_CHOICES;
		return days.map((d) => ({ value: d, label: dayLabel(d) }));
	});
</script>

{#if info}
	{@const s = info.settings}
	<section class="retention set-group">
		<div class="section-label">{t("자동 삭제")}</div>
		<SettingRow label={t("오래된 대화 자동 삭제")} hint={t("한 시간마다 확인하며, 대화에 첨부한 파일도 함께 지웁니다. 실행 중이거나 답을 기다리는 대화는 지우지 않습니다.")}>
			<Switch checked={s.enabled} disabled={busy} label={t("오래된 대화 자동 삭제")} onchange={changeEnabled} />
		</SettingRow>
		<SettingRow label={t("보관 기간")} dim={!s.enabled}>
			<Select size="sm" width="auto" label={t("보관 기간")} value={s.days} disabled={busy || !s.enabled} options={dayOptions} onchange={(d) => void save({ ...s, days: d })} />
		</SettingRow>
		<SettingRow label={t("자동 삭제 범위")} hint={t("이 서버의 대화에 적용됩니다. 보관 기간을 넘긴 대화만 대상입니다.")} dim={!s.enabled}>
			<Segmented size="sm" full={false} label={t("자동 삭제 범위")} value={s.onlyClosed ? "closed" : "all"} disabled={busy || !s.enabled}
				options={[{ id: "closed" as const, label: t("닫은 대화만") }, { id: "all" as const, label: t("열린 대화 포함") }]} onchange={changeScope} />
		</SettingRow>
		{#if s.enabled}
			<div class="status">
				<span class="hint">
					{s.onlyClosed ? t("닫은 대화 {n}개가 삭제 대상입니다.", { n: info.due }) : t("열림 여부와 관계없이 대화 {n}개가 삭제 대상입니다.", { n: info.due })}{#if info.lastRun}{" · "}<span title={fullTime(info.lastRun)}>{t("마지막 정리 {when}", { when: livePast(info.lastRun) })}</span>{/if}
				</span>
				<Button size="sm" disabled={busy || info.due === 0} onclick={preview}>{t("지금 정리")}</Button>
			</div>
		{/if}
		{#if error}<Notice tone="danger" size="sm" raised animated>{error}</Notice>{/if}
	</section>
{/if}

{#if confirmOpenChats && info}
	<Modal title={t("열린 대화도 자동 삭제할까요?")} width="s" sheet={false} portal onclose={() => (confirmOpenChats = false)}>
		<DialogBody gap>
			<Notice tone="warn">{t("이 서버에서 마지막 사용 후 {days} 이상 지난 열린 대화도 다음 자동 정리 때 삭제될 수 있습니다. 첨부한 파일도 함께 지우며 되돌릴 수 없습니다.", { days: dayLabel(info.settings.days) })}</Notice>
		</DialogBody>
		<DialogFooter rule>
			<Button focus onclick={() => (confirmOpenChats = false)}>{t("취소")}</Button>
			<Button variant="danger" onclick={includeOpenChats}>{t("열린 대화 포함")}</Button>
		</DialogFooter>
	</Modal>
{/if}

{#if confirmation}
	{@const { days, onlyClosed } = confirmation.settings}
	<Modal title={t("오래된 대화 삭제")} width="m" maxHeight="680px" sheet={false} portal dismissible={!busy} onclose={() => (confirmation = null)}>
		<DialogBody gap>
			<p>{t("마지막 사용 후 {days} 이상 지난 대화 중 현재 {n}개가 대상입니다. 실행 중이거나 답을 기다리는 대화는 제외합니다.", { days: dayLabel(days), n: confirmation.items.length })}</p>
			{#if onlyClosed}<p>{t("닫은 대화만 삭제합니다. 첨부한 파일도 함께 지우며 되돌릴 수 없습니다.")}</p>
			{:else}<Notice tone="warn">{t("열린 대화도 삭제 대상에 포함됩니다. 첨부한 파일도 함께 지우며 되돌릴 수 없습니다.")}</Notice>{/if}
			<ul class="targets">
				{#each confirmation.items.slice(0, visibleCount) as item (item.id)}
					<li><span>{item.title ? sessionTitle(item.title) : t("제목 없음")}</span><small>{item.closed ? t("닫힘") : t("열린 대화")} · {fullTime(item.updatedAt)}</small></li>
				{/each}
			</ul>
			{#if visibleCount < confirmation.items.length}<Button size="sm" onclick={() => (visibleCount += 50)}>{t("더 보기")}</Button>{/if}
			{#if error}<Notice tone="danger" size="sm">{error}</Notice>{/if}
		</DialogBody>
		<DialogFooter rule>
			<Button focus disabled={busy} onclick={() => (confirmation = null)}>{t("취소")}</Button>
			<Button variant="danger" disabled={busy} onclick={runNow}>{t("대화 삭제")}</Button>
		</DialogFooter>
	</Modal>
{/if}

<style>
	.targets { list-style: none; padding: 0; margin: 0; }
	.targets li { display: grid; gap: 4px; padding: 8px 0; border-top: 1px solid var(--border); overflow-wrap: anywhere; }
	.targets small { color: var(--text-dim); font-size: var(--fs-xs); }
	section {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.status {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 8px 12px;
	}
	.status > :global(.btn) {
		flex: none;
		white-space: nowrap;
	}
	@media (max-width: 640px) {
		.status > :global(.btn) {
			width: 100%;
		}
	}
	.hint {
		margin: 0;
	}
</style>
