<script lang="ts">
	import Badge from "../ui/Badge.svelte";
	import Button from "../ui/Button.svelte";
	import EmptyState from "../ui/EmptyState.svelte";
	import ExtrasIntro from "../ui/ExtrasIntro.svelte";
	import FormField from "../ui/FormField.svelte";
	import Icon from "../ui/Icon.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import ListGroup from "../ui/ListGroup.svelte";
	import ListItem from "../ui/ListItem.svelte";
	import Notice from "../ui/Notice.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import Switch from "../ui/Switch.svelte";
	import { Api, errorText } from "../../lib/api";
	import { copyText } from "../../lib/clipboard";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import type { AcpProfile, AcpProfileInput, AcpProfilesInfo } from "../../lib/types";

	/**
	 * Agent profiles of one server: the official agent CLIs the server knows (it names them) that a session can run on
	 * instead of pipaya's own loop. Each profile has its own login folder; the person logs in once there with the official
	 * CLI. A session keeps the profile it was started with: nothing switches accounts on its own.
	 */
	let { serverId }: { serverId: string } = $props();

	let list = $state<{ id: string; data: AcpProfilesInfo } | null>(null);
	let error = $state("");
	let busy = $state(false);
	let form = $state<{ agent: string; label: string; id: string; idTouched: boolean } | null>(null);
	let formError = $state("");
	let seq = 0;

	const apiOf = (id: string) => {
		const s = app.servers.find((x) => x.id === id);
		return s ? new Api({ baseUrl: s.baseUrl, token: s.token }) : null;
	};

	$effect(() => {
		void app.configTick;
		const id = serverId;
		const mine = ++seq;
		error = "";
		apiOf(id)
			?.acpProfiles()
			.then((data) => {
				if (mine === seq) list = { id, data };
			})
			.catch((e) => {
				if (mine === seq) error = errorText(e);
			});
	});

	const info = $derived(list && list.id === serverId ? list.data : null);
	const shown = $derived(info?.profiles ?? null);
	const agents = $derived((info?.agents ?? []).map((a) => ({ id: a.id, label: a.name })));
	const agentName = (id: string) => info?.agents.find((a) => a.id === id)?.name ?? id;

	const inputOf = (p: AcpProfile): AcpProfileInput => ({ id: p.id, label: p.label, agent: p.agent, enabled: p.enabled });

	async function save(next: AcpProfileInput[]): Promise<boolean> {
		const a = apiOf(serverId);
		if (!a || busy) return false;
		busy = true;
		error = "";
		try {
			list = { id: serverId, data: await a.setAcpProfiles(next) };
			return true;
		} catch (e) {
			error = errorText(e);
			return false;
		} finally {
			busy = false;
		}
	}

	/** The next free id and name for an agent: <agent>1 / "<Name> 1", <agent>2 / "<Name> 2", … */
	function suggest(agent: string): { id: string; label: string } {
		const taken = (shown ?? []).map((p) => p.id);
		let n = 1;
		while (taken.includes(`${agent}${n}`)) n++;
		return { id: `${agent}${n}`, label: `${agentName(agent).split(" ")[0]} ${n}` };
	}

	function add() {
		const first = info?.agents[0]?.id;
		if (!first) return;
		form = { agent: first, ...suggest(first), idTouched: false };
		formError = "";
	}

	function pickAgent(agent: string) {
		if (!form) return;
		const next = suggest(agent);
		form = { ...form, agent, label: next.label, id: form.idTouched ? form.id : next.id };
	}

	async function submit(e: SubmitEvent) {
		e.preventDefault();
		if (!form || !shown) return;
		const id = form.id.trim();
		if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(id)) {
			formError = t("ID는 영문 소문자, 숫자, -만 쓸 수 있습니다 (31자까지).");
			return;
		}
		if (shown.some((p) => p.id === id)) {
			formError = t("같은 ID의 프로필이 이미 있습니다.");
			return;
		}
		if (await save([...shown.map(inputOf), { id, label: form.label.trim() || id, agent: form.agent, enabled: true }])) form = null;
	}

	const toggle = (p: AcpProfile, on: boolean) => shown && save(shown.map((x) => (x.id === p.id ? { ...inputOf(x), enabled: on } : inputOf(x))));
	const remove = (p: AcpProfile) => shown && save(shown.filter((x) => x.id !== p.id).map(inputOf));

	async function copy(text: string) {
		const ok = await copyText(text);
		app.toast(ok ? t("복사됨") : t("복사하지 못했습니다"), ok ? "ok" : "error");
	}
</script>

<div class="body">
	<ExtrasIntro
		what={t("대화를 pipaya 자체 엔진 대신 서버에 설치된 공식 에이전트 CLI로 실행합니다. 각 프로필은 로그인 폴더를 따로 가지며, 모델 선택에서 프로필을 고르면 그 CLI가 작업합니다.")}
		how={t("프로필을 만든 뒤 터미널에서 로그인 명령을 한 번 실행하세요. 대화는 고른 프로필을 계속 쓰고, 계정이 저절로 바뀌지 않습니다. 예약 작업에는 쓸 수 없습니다.")}
	/>
	{#if error}<Notice tone="danger" size="sm">{error}</Notice>{/if}

	{#if form}
		<form class="form" onsubmit={submit}>
			{#if formError}<Notice tone="warn">{formError}</Notice>{/if}
			<FormField label={t("에이전트")} group>
				<Segmented label={t("에이전트")} value={form.agent} options={agents} onchange={pickAgent} />
			</FormField>
			<FormField label={t("이름")}>
				<input class="field" bind:value={form.label} maxlength="60" autocomplete="off" required />
			</FormField>
			<FormField label="ID" hint={t("모델 이름이 acp/{id} 가 됩니다. 로그인 폴더 이름으로도 씁니다.", { id: form.id || "…" })}>
				<input class="field mono" bind:value={form.id} oninput={() => form && (form.idTouched = true)} maxlength="31" autocomplete="off" required />
			</FormField>
			<div class="actions">
				<Button onclick={() => (form = null)} disabled={busy}>{t("취소")}</Button>
				<Button variant="primary" type="submit" disabled={busy}>{t("추가")}</Button>
			</div>
		</form>
	{:else if !shown && !error}
		<EmptyState loading />
	{:else if shown}
		<ListGroup title={t("에이전트 프로필")} count={t("{n}개", { n: shown.length })}>
			<ul class="list">
				{#each shown as p (p.id)}
					<li>
						<ListItem off={!p.enabled}>
							{#snippet lead()}<Switch checked={p.enabled} disabled={busy} onchange={(on) => toggle(p, on)} label={p.label} />{/snippet}
							{#snippet title()}
								<span class="name">{p.label}</span>
								<Badge size="sm" variant="outline">{p.agentName}</Badge>
								{#if !p.binary.found}<Badge size="sm" tone="warn">{t("설치 필요")}</Badge>{/if}
							{/snippet}
							{#snippet actions()}
								<Button size="sm" variant="danger" onclick={() => remove(p)} disabled={busy}>{t("삭제")}</Button>
							{/snippet}
							<p class="meta">{p.model}</p>
							<div class="cmd">
								<code>{p.binary.found ? p.loginCommand : p.binary.install}</code>
								<IconButton size="sm" icon="copy" label={p.binary.found ? t("로그인 명령 복사") : t("설치 명령 복사")} onclick={() => copy(p.binary.found ? p.loginCommand : p.binary.install)} />
							</div>
							<p class="meta">{p.binary.found ? t("서버 터미널에서 한 번 실행해 이 프로필에 로그인합니다.") : t("서버에 {cmd} 이(가) 없습니다. 위 명령으로 설치하세요.", { cmd: p.binary.command })}</p>
						</ListItem>
					</li>
				{:else}
					<EmptyState as="li">{t("에이전트 프로필이 없습니다.")}</EmptyState>
				{/each}
			</ul>
		</ListGroup>
		<Button variant="dashed" onclick={add} disabled={busy}><Icon name="plus" /> {t("프로필 추가")}</Button>
	{/if}
</div>

<style>
	.body { display: flex; flex-direction: column; gap: var(--dlg-gap); }
	.list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
	.form { display: flex; flex-direction: column; gap: var(--dlg-gap); }
	.actions { display: flex; justify-content: flex-end; gap: 8px; }
	.cmd {
		display: flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
	}
	.cmd code {
		flex: 1;
		min-width: 0;
		overflow-x: auto;
		white-space: nowrap;
		padding: 4px 8px;
		border-radius: var(--radius-xs);
		background: var(--bg-code);
		font-family: var(--mono);
		font-size: var(--fs-xs);
		line-height: 20px;
	}
</style>
