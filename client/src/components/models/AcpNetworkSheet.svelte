<script lang="ts">
	import { untrack } from "svelte";
	import { t } from "../../lib/i18n";
	import type { ProxyCheck } from "../../lib/types";
	import Button from "../ui/Button.svelte";
	import DialogBody from "../ui/DialogBody.svelte";
	import DialogFooter from "../ui/DialogFooter.svelte";
	import FormField from "../ui/FormField.svelte";
	import Modal from "../ui/Modal.svelte";
	import Notice from "../ui/Notice.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import Spinner from "../ui/Spinner.svelte";
	import Switch from "../ui/Switch.svelte";

	/**
	 * One CLI account's network and switching settings: the proxy its CLI goes out through (so each account can leave
	 * from its own IP), a check of the address the internet sees, and whether automatic switching may move a chat to it.
	 * The proxy's password comes masked from the server; leaving it masked keeps the stored one.
	 */
	let { name, proxy, autoSwitch, switching, busy = false, error = "", oncheck, onsave, onclose }: {
		name: string;
		/** The saved proxy, its password masked; "" = none. */
		proxy: string;
		autoSwitch: boolean;
		/** This CLI's automatic switching is on (the switch below only matters then). */
		switching: boolean;
		busy?: boolean;
		error?: string;
		/** The address the internet sees through `proxy` ("" = without a proxy). */
		oncheck: (proxy: string) => Promise<ProxyCheck>;
		onsave: (next: { proxy: string; autoSwitch: boolean }) => void | Promise<void>;
		onclose: () => void;
	} = $props();

	// a draft taken once (the caller remounts the sheet per account): Save sends it, closing drops it
	const start = untrack(() => ({ proxy, autoSwitch }));
	let draft = $state(start.proxy);
	let joins = $state(start.autoSwitch);
	let checking = $state(false);
	let result = $state<ProxyCheck | null>(null);
	let checkError = $state("");

	const SCHEMES = /^(https?|socks5h?):\/\//i;
	/** What is wrong with the address as typed, before the server is asked ("" = nothing seen). */
	const problem = $derived.by(() => {
		const v = draft.trim();
		if (!v) return "";
		if (!SCHEMES.test(v)) return t("프록시 주소는 http://, https://, socks5://, socks5h:// 중 하나로 시작해야 합니다.");
		try {
			const u = new URL(v);
			if (!u.hostname) return t("프록시 주소에 호스트를 입력해야 합니다.");
			if ((u.pathname && u.pathname !== "/") || u.search || u.hash) return t("호스트와 포트까지만 입력해야 합니다.");
		} catch {
			return t("프록시 주소 형식이 올바르지 않습니다.");
		}
		return "";
	});

	async function check() {
		if (checking || problem) return;
		checking = true;
		result = null;
		checkError = "";
		try {
			result = await oncheck(draft.trim());
		} catch (e) {
			checkError = e instanceof Error ? e.message : String(e);
		} finally {
			checking = false;
		}
	}

	function save() {
		if (problem) return;
		void onsave({ proxy: draft.trim(), autoSwitch: joins });
	}
</script>

<Modal {onclose} title={t("네트워크 · 전환 설정")} sub={name} width="m" layer={4} portal dismissible={!busy}>
	<DialogBody gap>
		<section class="fsec">
			<FormField label={t("프록시 주소")} hint={t("이 계정의 CLI는 로그인, 대화, 남은 사용량 확인에 이 프록시를 사용합니다. 비워 두면 서버의 기본 네트워크 경로를 사용합니다.")}>
				<textarea class="field mono" rows="2" bind:value={draft} maxlength={500} placeholder="socks5://user:pass@host:1080" autocomplete="off" autocapitalize="off" spellcheck="false" disabled={busy}
					oninput={() => { result = null; checkError = ""; }}></textarea>
			</FormField>
			{#if problem}<p class="hint danger" role="alert">{problem}</p>{/if}
			<div class="row">
				<Button size="sm" disabled={busy || checking || !!problem} onclick={check}>
					{#if checking}<Spinner size={12} tone="muted" />{/if}
					{checking ? t("확인 중…") : t("공인 IP 확인")}
				</Button>
				{#if result?.ok}
					<span class="ip" role="status">{result.via === "proxy" ? t("프록시 경유 공인 IP") : t("기본 경로의 공인 IP")} <code>{result.ip}</code></span>
				{/if}
			</div>
			{#if result && !result.ok}<Notice tone="danger" size="sm">{t("연결하지 못했습니다: {error}", { error: result.error ?? "" })}</Notice>{/if}
			{#if checkError}<Notice tone="danger" size="sm">{checkError}</Notice>{/if}
			<p class="hint">{t("서버가 이 프록시를 통해 직접 요청을 보내 공인 IP를 확인합니다. 저장한 비밀번호는 ********로 표시되며, 그대로 두면 기존 비밀번호를 사용합니다. 프록시 설정을 바꾸면 다음 요청에서 이 계정의 CLI가 다시 시작됩니다.")}</p>
		</section>

		<section class="fsec">
			<SettingRow label={t("자동 전환에 포함")} hint={switching ? t("자동 계정 전환이나 병렬 실행 분산을 켜면 이 계정에도 요청을 보낼 수 있습니다.") : t("이 CLI의 자동 전환이 꺼져 있습니다.")}>
				<Switch checked={joins} label={t("자동 전환에 포함")} disabled={busy} onchange={(v) => (joins = v)} />
			</SettingRow>
		</section>
		{#if error}<Notice tone="danger" size="sm">{error}</Notice>{/if}
	</DialogBody>
	<DialogFooter rule safe>
		<Button onclick={onclose} disabled={busy}>{t("취소")}</Button>
		<Button variant="primary" onclick={save} disabled={busy || !!problem}>{t("저장")}</Button>
	</DialogFooter>
</Modal>

<style>
	.fsec { display: flex; flex-direction: column; gap: 8px; }
	.row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-height: 32px; } /* the sm button's height */
	.ip { display: inline-flex; align-items: center; gap: 8px; font-size: var(--fs-xs); line-height: 20px; color: var(--text-dim); }
	.ip code { font-family: var(--mono); font-size: var(--fs-sm); line-height: 20px; color: var(--text); }
	/* two 20px lines in the 8px padding, the size the other code fields use; 16px on touch so iOS does not zoom */
	.mono { font-family: var(--mono); font-size: var(--fs-sm); line-height: 20px; overflow-wrap: anywhere; }
	@media (pointer: coarse) { .mono { font-size: var(--fs-lg); } }
	.hint { margin: 0; font-size: var(--fs-xs); line-height: 16px; color: var(--text-dim); }
	.hint.danger { color: var(--danger); }
</style>
