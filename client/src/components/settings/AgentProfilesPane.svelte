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
	import InlineRenameField from "../ui/InlineRenameField.svelte";
	import Spinner from "../ui/Spinner.svelte";
	import Switch from "../ui/Switch.svelte";
	import { Api, errorText } from "../../lib/api";
	import { copyText } from "../../lib/clipboard";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import { openExternal } from "../../lib/tauri";
	import type { AcpLoginState, AcpProfile, AcpProfileInput, AcpProfilesInfo } from "../../lib/types";
	import { onDestroy } from "svelte";

	/**
	 * The accounts of one official agent CLI on a server (the server names the CLIs: the app carries no product names).
	 * A session can run on an account instead of pipaya's own loop. The server installs the CLI itself; the person only
	 * signs in, here: the server runs the CLI's own login and this shows its link and code. Each account keeps its own
	 * login folder and lists the models its CLI offers. Order is priority: it is the order in the model picker. A session
	 * keeps the account it was started with: nothing switches accounts on its own.
	 */
	let { serverId, agent }: { serverId: string; agent: string } = $props();

	let list = $state<{ id: string; data: AcpProfilesInfo } | null>(null);
	let error = $state("");
	let busy = $state(false);
	let form = $state<{ label: string; id: string; idTouched: boolean } | null>(null);
	/** The account whose name is being edited, and the draft. */
	let renaming = $state<{ id: string; value: string } | null>(null);
	let formError = $state("");
	let seq = 0;
	/** The sign-in in progress (one at a time), polled while it runs. */
	let login = $state<{ server: string; state: AcpLoginState } | null>(null);
	let code = $state("");
	let poller: ReturnType<typeof setTimeout> | undefined;
	onDestroy(() => clearTimeout(poller));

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
	/** Every account of every CLI, in saved order (a save sends them all; this pane shows one CLI's). */
	const all = $derived(info?.profiles ?? null);
	const shown = $derived(all ? all.filter((p) => p.agent === agent) : null);
	const agentInfo = $derived(info?.agents.find((a) => a.id === agent));
	const agentName = $derived(agentInfo?.name ?? agent);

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

	/** The next free id and name: <agent>1 / "<Name> 1", <agent>2 / "<Name> 2", … (ids are unique across every CLI). */
	function suggest(): { id: string; label: string } {
		const taken = (all ?? []).map((p) => p.id);
		let n = 1;
		while (taken.includes(`${agent}${n}`)) n++;
		return { id: `${agent}${n}`, label: `${agentName.split(" ")[0]} ${n}` };
	}

	function add() {
		form = { ...suggest(), idTouched: false };
		formError = "";
	}

	async function submit(e: SubmitEvent) {
		e.preventDefault();
		if (!form || !all) return;
		const id = form.id.trim();
		if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(id)) {
			formError = t("ID는 영문 소문자, 숫자, -만 쓸 수 있습니다 (31자까지).");
			return;
		}
		if (all.some((p) => p.id === id)) {
			formError = t("같은 ID의 계정이 이미 있습니다.");
			return;
		}
		if (await save([...all.map(inputOf), { id, label: form.label.trim() || id, agent, enabled: true }])) form = null;
	}

	const edit = (p: AcpProfile, change: Partial<AcpProfileInput>) => all && save(all.map((x) => (x.id === p.id ? { ...inputOf(x), ...change } : inputOf(x))));
	const toggle = (p: AcpProfile, on: boolean) => edit(p, { enabled: on });
	const remove = (p: AcpProfile) => all && save(all.filter((x) => x.id !== p.id).map(inputOf));

	async function commitRename() {
		const r = renaming;
		const p = r && all?.find((x) => x.id === r.id);
		renaming = null;
		if (!p || !r) return;
		const label = r.value.trim();
		if (label && label !== p.label) await edit(p, { label });
	}

	/**
	 * Moves an account one place up or down among this CLI's accounts. The saved list holds every CLI's accounts: the
	 * two swap places there, so the other CLIs' order stays as it was.
	 */
	function move(p: AcpProfile, by: -1 | 1) {
		if (!all || !shown) return;
		const i = shown.findIndex((x) => x.id === p.id);
		const other = shown[i + by];
		if (!other) return;
		const next = [...all];
		const a = next.findIndex((x) => x.id === p.id);
		const b = next.findIndex((x) => x.id === other.id);
		[next[a], next[b]] = [next[b]!, next[a]!];
		void save(next.map(inputOf));
	}

	async function refreshModels(p: AcpProfile) {
		const a = apiOf(serverId);
		if (!a) return;
		error = "";
		try {
			list = { id: serverId, data: await a.refreshAcpModels(p.id) };
		} catch (e) {
			error = errorText(e);
		}
	}

	/** While a CLI installs or reads its models, the list is asked again now and then (the server also says when it is done). */
	const installing = $derived((shown ?? []).some((p) => p.setup.installing || p.models.loading));
	$effect(() => {
		if (!installing) return;
		const timer = setInterval(() => app.configTick++, 4000);
		return () => clearInterval(timer);
	});

	async function install(p: AcpProfile) {
		const a = apiOf(serverId);
		if (!a) return;
		error = "";
		try {
			list = { id: serverId, data: await a.installAcpTool(p.agent) };
		} catch (e) {
			error = errorText(e);
		}
	}

	function follow(server: string, state: AcpLoginState) {
		clearTimeout(poller);
		login = { server, state };
		if (state.status !== "running") {
			app.configTick++;
			if (state.status === "done") app.toast(t("로그인됨"), "ok");
			return;
		}
		poller = setTimeout(async () => {
			const a = apiOf(server);
			if (!a || login?.state.id !== state.id) return;
			try {
				follow(server, await a.acpLogin(state.id));
			} catch (e) {
				login = { server, state: { ...state, status: "error", error: errorText(e) } };
			}
		}, 1500);
	}

	async function signIn(p: AcpProfile) {
		const a = apiOf(serverId);
		if (!a) return;
		error = "";
		code = "";
		try {
			follow(serverId, p.setup.login ? await a.acpLogin(p.setup.login) : await a.startAcpLogin(p.id));
		} catch (e) {
			error = errorText(e);
		}
	}

	async function sendCode(e: SubmitEvent) {
		e.preventDefault();
		const l = login;
		const a = l && apiOf(l.server);
		if (!a || !l || !code.trim()) return;
		try {
			follow(l.server, await a.answerAcpLogin(l.state.id, code.trim()));
			code = "";
		} catch (err) {
			app.toast(errorText(err), "error");
		}
	}

	async function cancelLogin() {
		const l = login;
		clearTimeout(poller);
		login = null;
		const a = l && apiOf(l.server);
		if (a && l && l.state.status === "running") await a.cancelAcpLogin(l.state.id).catch(() => {});
		app.configTick++;
	}

	/** The login shown under a profile: the one this window started, else nothing. */
	const loginOf = (p: AcpProfile) => (login && login.server === serverId && login.state.profileId === p.id ? login.state : null);

	async function copy(text: string) {
		const ok = await copyText(text);
		app.toast(ok ? t("복사됨") : t("복사하지 못했습니다"), ok ? "ok" : "error");
	}
</script>

<div class="body">
	<ExtrasIntro
		what={t("대화를 pipaya 자체 엔진 대신 {name} 공식 CLI로 실행합니다. 계정을 추가하면 서버가 CLI를 설치하고, 로그인하면 그 계정의 모델이 모델 선택에 나타납니다.", { name: agentName })}
		how={t("계정마다 로그인이 따로 저장됩니다. 위에 있는 계정이 모델 선택에서도 먼저 나옵니다. 대화는 고른 계정을 계속 쓰고 저절로 바뀌지 않습니다. 예약 작업에는 쓸 수 없습니다.")}
	/>
	{#if error}<Notice tone="danger" size="sm">{error}</Notice>{/if}

	{#if form}
		<form class="form" onsubmit={submit}>
			{#if formError}<Notice tone="warn">{formError}</Notice>{/if}
			<FormField label={t("이름")} hint={t("모델 선택에 이 이름으로 나옵니다. 회사 계정, 개인 계정처럼 구분하기 쉽게 지으세요.")}>
				<input class="field" bind:value={form.label} maxlength="60" autocomplete="off" required />
			</FormField>
			<FormField label="ID" hint={t("로그인 폴더 이름과 모델 ID에 씁니다. 나중에 바꿀 수 없습니다.")}>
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
		<ListGroup title={t("계정")} count={t("{n}개", { n: shown.length })}>
			<ul class="list">
				{#each shown as p, i (p.id)}
					<li>
						<ListItem off={!p.enabled}>
							{#snippet lead()}<Switch checked={p.enabled} disabled={busy} onchange={(on) => toggle(p, on)} label={p.label} />{/snippet}
							{#snippet title()}
								{#if renaming?.id === p.id}
									<InlineRenameField
										variant="inline"
										value={renaming.value}
										maxlength={60}
										ariaLabel={t("계정 이름")}
										oninput={(v) => renaming && (renaming.value = v)}
										oncommit={commitRename}
										oncancel={() => (renaming = null)}
									/>
								{:else}
									<span class="name">{p.label}</span>
									{#if p.setup.installing}<Badge size="sm" tone="info">{t("설치 중")}</Badge>
									{:else if !p.setup.installed}<Badge size="sm" tone="warn">{t("설치 필요")}</Badge>
									{:else if p.setup.loggedIn === true}<Badge size="sm" tone="ok">{t("사용 가능")}</Badge>
									{:else if p.setup.loggedIn === false}<Badge size="sm" tone="warn">{t("로그인 필요")}</Badge>{/if}
								{/if}
							{/snippet}
							{#snippet actions()}
								<IconButton size="sm" icon="pencil" label={t("이름 바꾸기")} disabled={busy} onclick={() => (renaming = { id: p.id, value: p.label })} />
								<IconButton size="sm" icon="arrow-up" label={t("위로")} disabled={busy || i === 0} onclick={() => move(p, -1)} />
								<IconButton size="sm" icon="arrow-down" label={t("아래로")} disabled={busy || i === shown.length - 1} onclick={() => move(p, 1)} />
								<Button size="sm" variant="danger" onclick={() => remove(p)} disabled={busy}>{t("삭제")}</Button>
							{/snippet}
							<p class="meta mono">{p.id}</p>
							{@const l = loginOf(p)}
							{#if p.setup.installing}
								<p class="meta status"><Spinner size={12} tone="muted" /> {t("서버가 {name}을(를) 설치하고 있습니다. 1~2분 걸릴 수 있습니다.", { name: p.agentName })}</p>
							{:else if !p.setup.installed}
								{#if p.setup.installError}<Notice tone="danger" size="sm">{p.setup.installError}</Notice>{/if}
								<div class="row"><Button size="sm" variant="primary" onclick={() => install(p)}>{t("설치")}</Button></div>
								<details class="manual">
									<summary>{t("직접 설치")}</summary>
									<div class="cmd">
										<code>{p.binary.install}</code>
										<IconButton size="sm" icon="copy" label={t("설치 명령 복사")} onclick={() => copy(p.binary.install)} />
									</div>
								</details>
							{:else if l && l.status === "running"}
								<div class="flow" role="status" aria-live="polite">
									{#if l.url}
										<p class="meta">{l.userCode ? t("아래 링크를 열고 코드를 입력하세요.") : t("아래 링크를 열어 로그인하세요.")}</p>
										<div class="row">
											<Button size="sm" variant="primary" onclick={() => openExternal(l.url!)}><Icon name="globe" /> {t("로그인 페이지 열기")}</Button>
											<IconButton size="sm" icon="copy" label={t("링크 복사")} onclick={() => copy(l.url!)} />
										</div>
										{#if l.userCode}<code class="device">{l.userCode}</code>{/if}
										{#if l.needsCode}
											<form class="row" onsubmit={sendCode}>
												<input class="field" bind:value={code} placeholder={t("코드 붙여넣기")} autocomplete="off" autocapitalize="off" spellcheck="false" aria-label={t("로그인 코드")} />
												<Button size="sm" variant="primary" type="submit" disabled={!code.trim()}>{t("확인")}</Button>
											</form>
										{:else}
											<p class="meta status"><Spinner size={12} tone="muted" /> {t("로그인을 마치면 자동으로 완료됩니다.")}</p>
										{/if}
									{:else}
										<p class="meta status"><Spinner size={12} tone="muted" /> {t("로그인을 준비하고 있습니다.")}</p>
									{/if}
									<div class="row"><Button size="sm" variant="ghost" onclick={cancelLogin}>{t("취소")}</Button></div>
								</div>
							{:else}
								{#if l?.status === "error"}<Notice tone="danger" size="sm">{l.error ?? t("로그인하지 못했습니다")}</Notice>{/if}
								{#if p.setup.loggedIn !== true}
									<div class="row"><Button size="sm" variant="primary" onclick={() => signIn(p)}>{t("로그인")}</Button></div>
								{:else}
									<div class="models">
										<div class="mhead">
											<span class="mlabel">{t("모델")}{#if p.models.list.length} <span class="count">{p.models.list.length}</span>{/if}</span>
											{#if p.models.loading}
												<Spinner size={12} tone="muted" label={t("모델 목록을 불러오는 중")} />
											{:else}
												<IconButton size="sm" icon="retry" label={t("모델 목록 새로고침")} disabled={!p.enabled} onclick={() => refreshModels(p)} />
											{/if}
										</div>
										{#if p.models.list.length}
											<ul class="chips">
												{#each p.models.list as m (m.id)}<li title={m.description}>{m.name}</li>{/each}
											</ul>
											{#if p.models.efforts.length}<p class="meta">{t("추론 강도: {list}", { list: p.models.efforts.join(" · ") })}</p>{/if}
										{:else if p.models.loading}
											<p class="meta">{t("이 계정에서 쓸 수 있는 모델을 CLI에 묻고 있습니다.")}</p>
										{:else}
											<p class="meta">{t("아직 모델 목록이 없습니다. 새로고침하면 이 계정에서 쓸 수 있는 모델을 불러옵니다.")}</p>
										{/if}
									</div>
									<div class="row"><Button size="sm" onclick={() => signIn(p)}>{t("다시 로그인")}</Button></div>
								{/if}
							{/if}
						</ListItem>
					</li>
				{:else}
					<EmptyState as="li">{t("{name} 계정이 없습니다.", { name: agentName })}</EmptyState>
				{/each}
			</ul>
		</ListGroup>
		<Button variant="dashed" onclick={add} disabled={busy}><Icon name="plus" /> {t("계정 추가")}</Button>
	{/if}
</div>

<style>
	.body { display: flex; flex-direction: column; gap: var(--dlg-gap); }
	.list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
	.form { display: flex; flex-direction: column; gap: var(--dlg-gap); }
	.actions { display: flex; justify-content: flex-end; gap: 8px; }
	.row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
	/* the card's own blocks sit 8 under the model id line */
	.meta + .row, .meta + .flow, .meta + :global(.notice) { margin-top: 8px; }
	.flow .meta + .row { margin-top: 0; } /* inside the flow only its gap spaces the rows */
	.row + .manual { margin-top: 8px; }
	.row .field { flex: 1; min-width: 0; }
	.flow { display: flex; flex-direction: column; gap: 8px; }
	.flow .meta { margin: 0; } /* the flex gap spaces the rows; ListItem's own .meta margin would add 4 more */
	.status { display: flex; align-items: center; gap: 8px; }
	.models { margin-top: 8px; display: flex; flex-direction: column; gap: 8px; }
	.models + .row { margin-top: 8px; }
	.models .meta { margin: 0; }
	.mhead { display: flex; align-items: center; gap: 8px; min-height: 28px; }
	.mlabel { font-size: var(--fs-xs); line-height: 16px; font-weight: 600; color: var(--text-dim); }
	.mlabel .count { font-weight: 400; }
	.chips { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 4px; }
	.chips li { padding: 0 8px; border-radius: var(--radius-xs); background: var(--bg-code); font-size: var(--fs-xs); line-height: 24px; white-space: nowrap; }
	.mono { font-family: var(--mono); }
	.device { align-self: flex-start; padding: 4px 8px; border-radius: var(--radius-xs); background: var(--bg-code); font-family: var(--mono); font-size: var(--fs-lg); line-height: 24px; font-weight: 700; letter-spacing: 0.1em; /* a code read off the screen and typed: spaced like the device-code UIs */ user-select: all; }
	.manual summary { cursor: pointer; font-size: var(--fs-xs); color: var(--text-dim); }
	.manual .cmd { margin-top: 8px; }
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
