<script lang="ts">
	import { app } from "../../lib/store.svelte";
	import { untrack } from "svelte";
	import { ApiError, errorText } from "../../lib/api";
	import { t } from "../../lib/i18n";
	import ConfirmDialog from "../ui/ConfirmDialog.svelte";
	import Select from "../ui/Select.svelte";
	import FormField from "../ui/FormField.svelte";
	import Notice from "../ui/Notice.svelte";

	let { id, serverId }: { id: string; serverId: string } = $props();
	type Policy = "ask" | "deny" | "once";
	let value = $state<Policy | null>(null);
	let muted = $state(false);
	let confirming = $state(false);
	let busy = $state(false);
	let seq = 0;
	let error = $state("");
	const api = $derived(app.serverId === serverId && app.activeId === id && app.net === "online" ? app.api : null);
	$effect(() => {
		const current = api;
		let stale = false;
		value = null;
		confirming = false;
		const refresh = () => {
			if (!current || busy || document.hidden) return;
			const mine = ++seq;
			void current.cliApproval(id).then(r => {
				if (!stale && !busy && mine === seq) { value = r.policy; muted = !!r.muted; error = ""; }
			}).catch(e => {
				if (stale || mine !== seq || busy) return;
				if (e instanceof ApiError && [403, 404, 409].includes(e.status)) value = null;
				else if (value) error = errorText(e);
			});
		};
		if (current) untrack(refresh);
		const timer = setInterval(() => { if (value) refresh(); }, 3000);
		window.addEventListener("focus", refresh);
		return () => { stale = true; clearInterval(timer); window.removeEventListener("focus", refresh); };
	});
	async function save(policy: Policy) {
		confirming = false;
		const current = api;
		if (!current || !value || busy) return;
		seq++;
		busy = true;
		error = "";
		try {
			const r = await current.cliApproval(id, policy);
			if (current === api) { value = r.policy; muted = !!r.muted; }
		} catch (e) { error = errorText(e); }
		finally { busy = false; }
	}
</script>

{#if value}
	<FormField group label={t("CLI 실행 요청")} hint={muted && value === "ask" ? t("질문이 꺼져 있어 확인이 필요한 요청은 거절됩니다.") : t("현재 CLI에 즉시 적용됩니다. 재연결하면 일회성 자동 허용은 매번 확인으로 바뀝니다.")}>
		<Select label={t("CLI 실행 요청")} {value} disabled={busy} options={[
			{ value: "ask" as const, label: muted ? t("질문 시 거절") : t("매번 확인") },
			{ value: "deny" as const, label: t("자동 거절") },
			{ value: "once" as const, label: t("1회 승인만 자동 허용") },
		]} onchange={(v) => { if (v === "once") confirming = true; else void save(v); }} />
	</FormField>
	{#if error}<Notice tone="danger">{error}</Notice>{/if}
{/if}
{#if confirming}
	<ConfirmDialog id="cli-approval" tone="danger" icon="shield" title={t("CLI 요청을 자동 승인할까요?")}
		description={t("이 대화에서 파일 변경과 명령 실행을 매번 묻지 않고 1회씩 허용합니다. 1회 승인 옵션이 없으면 거절합니다.")}
		oncancel={() => (confirming = false)} actions={[
			{ label: t("취소"), variant: "primary", onclick: () => (confirming = false) },
			{ label: t("자동 승인"), variant: "danger", onclick: () => void save("once") },
		]} />
{/if}
