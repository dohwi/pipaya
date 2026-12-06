<script lang="ts">
	import { accountUsage, accountUsagePreference } from "../../lib/account-limit-view.svelte";
	import AccountLimits from "../models/AccountLimits.svelte";
	import EndpointDefaultField from "../models/EndpointDefaultField.svelte";
	import Badge from "../ui/Badge.svelte";
	import Button from "../ui/Button.svelte";
	import EmptyState from "../ui/EmptyState.svelte";
	import ExtrasIntro from "../ui/ExtrasIntro.svelte";
	import Icon from "../ui/Icon.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import ListGroup from "../ui/ListGroup.svelte";
	import ListItem from "../ui/ListItem.svelte";
	import Notice from "../ui/Notice.svelte";
	import InlineRenameField from "../ui/InlineRenameField.svelte";
	import Spinner from "../ui/Spinner.svelte";
	import Switch from "../ui/Switch.svelte";
	import { Api, ApiError, errorText } from "../../lib/api";
	import { AcpLoginWatches, type LoginView } from "../../lib/acp-login";
	import { copyText } from "../../lib/clipboard";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import { openExternal } from "../../lib/tauri";
	import { nextProfile, planLabel, profileInput as inputOf, withModelShown } from "../../lib/acp-profiles";
	import type { AcpProfile, AcpProfileInput, AcpProfilesInfo } from "../../lib/types";
	import { untrack } from "svelte";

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
	/** The account whose name is being edited, and the draft. */
	let renaming = $state<{ id: string; value: string } | null>(null);
	let seq = 0;
	let watches = $state.raw<AcpLoginWatches | null>(null);
	let loginViews = $state<Record<string, LoginView>>({});
	let codes = $state<Record<string, string>>({});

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
		return () => { seq++; };
	});

	const info = $derived(list && list.id === serverId ? list.data : null);
	/** Every account of every CLI, in saved order (a save sends them all; this pane shows one CLI's). */
	const all = $derived(info?.profiles ?? null);
	const shown = $derived(all ? all.filter((p) => p.agent === agent) : null);
	const hasEnabled = $derived(!!shown?.some(p => p.enabled));
	const usageApi = $derived(apiOf(serverId));
	const usage = accountUsage(() => hasEnabled ? usageApi : null);
	const agentInfo = $derived(info?.agents.find((a) => a.id === agent));
	const agentName = $derived(agentInfo?.name ?? agent);

	$effect(() => {
		const api = apiOf(serverId);
		loginViews = {};
		codes = {};
		if (!api) { watches = null; return; }
		const mounted = new AcpLoginWatches(api, (id, view) => {
			if (view) loginViews[id] = view;
			else delete loginViews[id];
			if (!view?.state?.needsCode) delete codes[id];
		}, (state) => {
			app.configTick++;
			if (state.status === "done") app.toast(t("로그인됨"), "ok");
		}, (err) => { error = errorText(err); });
		watches = mounted;
		return () => mounted.close();
	});
	$effect(() => {
		const controller = watches;
		const profiles = shown;
		if (profiles) untrack(() => controller?.sync(profiles));
	});

	const labelOf = (id: string) => all?.find((x) => x.id === id)?.label ?? id;
	/** The line under the name: the account (its email only when the name is not already it) and its organization. */
	function accountLine(p: AcpProfile): string {
		const parts = p.account
			? [p.label === p.account.email ? "" : p.account.email, p.account.organization ?? ""]
			: [p.setup.loggedIn === true ? t("로그인됨 · 계정 정보를 읽지 못했습니다") : t("로그인 전")];
		return parts.filter(Boolean).join(" · ");
	}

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

	/**
	 * Like a new chat: the server keeps one account per CLI waiting for its first sign-in and hands it back while it waits,
	 * so tapping again resumes that sign-in instead of adding another. Nobody signing in for five minutes removes it again.
	 * Signing in names it after the account (its email). The sign-in starts at once when the CLI is there (the server
	 * installs a missing one first).
	 */
	async function add() {
		const a = apiOf(serverId);
		if (!all || !a || busy) return;
		busy = true;
		error = "";
		let id: string | undefined;
		try {
			const { added, ...data } = await a.addAcpProfile(agent);
			list = { id: serverId, data };
			id = added;
		} catch (e) {
			if (!(e instanceof ApiError && e.status === 404)) error = errorText(e);
		} finally {
			busy = false;
		}
		if (id === undefined) {
			if (error || !all) return;
			// a server from before pending accounts: save a new one the old way
			const next = nextProfile(agent, agentName, all.map((p) => p.id));
			if (!(await save([...all.map(inputOf), next]))) return;
			id = next.id;
		}
		const made = shown?.find((p) => p.id === id);
		if (made?.setup.installed) void watches?.start(made.id);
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
		// a name of one's own stops following the account; the account's own email as the name keeps following it
		if (label && label !== p.label) await edit(p, { label, autoLabel: label === p.account?.email });
	}
	/** Back to the account's email as the name. */
	const followAccount = (p: AcpProfile) => edit(p, { label: p.account?.email ?? p.label, autoLabel: true });

	const showModel = (p: AcpProfile, value: string, on: boolean) => edit(p, { hiddenModels: withModelShown(p.hiddenModels, value, on) });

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

	/** One account's model list and limits, read again now (the limits only when they are shown). */
	async function refreshModels(p: AcpProfile) {
		const a = apiOf(serverId);
		if (!a) return;
		error = "";
		try {
			list = { id: serverId, data: accountUsagePreference.enabled ? await a.refreshAcp(p.id) : await a.refreshAcpModels(p.id) };
		} catch (e) {
			error = errorText(e);
		}
	}

	/** Every switched-on account of every CLI: model lists and limits read again now (they also refresh on their own). */
	let refreshingAll = $state(false);
	async function refreshAll() {
		const a = apiOf(serverId);
		if (!a || refreshingAll) return;
		refreshingAll = true;
		error = "";
		try {
			list = { id: serverId, data: await a.refreshAcp() };
			if (accountUsagePreference.enabled) await usage.retry();
		} catch (e) {
			error = errorText(e);
		} finally {
			refreshingAll = false;
		}
	}

	/** While a CLI installs or reads its models, the list is asked again now and then (the server also says when it is done). */
	const installing = $derived((shown ?? []).some((p) => p.setup.installing || p.models.loading));
	$effect(() => {
		if (!installing) return;
		const timer = setInterval(() => app.configTick++, 4000);
		return () => clearInterval(timer);
	});

	/** Profiles whose CLI is being checked again (the fault notice's "다시 시도"). */
	let checking = $state<Record<string, boolean>>({});
	async function check(p: AcpProfile) {
		const a = apiOf(serverId);
		if (!a || checking[p.id]) return;
		checking[p.id] = true;
		error = "";
		try {
			list = { id: serverId, data: await a.checkAcpProfile(p.id) };
		} catch (e) {
			error = errorText(e);
		} finally {
			checking[p.id] = false;
		}
	}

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

	async function copy(text: string) {
		const ok = await copyText(text);
		app.toast(ok ? t("복사됨") : t("복사하지 못했습니다"), ok ? "ok" : "error");
	}
</script>

<svelte:document onvisibilitychange={() => { if (document.visibilityState === "visible") watches?.refresh(); }} />

<div class="body">
	<ExtrasIntro
		what={t("대화를 pipaya 자체 엔진 대신 {name} 공식 CLI로 실행합니다. 계정을 추가하면 서버가 CLI를 설치하고, 로그인하면 그 계정의 모델이 모델 선택에 나타납니다.", { name: agentName })}
		how={t("계정마다 로그인이 따로 저장됩니다. 위에 있는 계정이 모델 선택에서도 먼저 나옵니다. 대화는 고른 계정을 계속 쓰고 저절로 바뀌지 않습니다. 예약 작업에는 쓸 수 없습니다.")}
	/>
	{#if error}<Notice tone="danger" size="sm">{error}</Notice>{/if}

	{#if !shown && !error}
		<EmptyState loading />
	{:else if shown}
		{#if shown.length}
			<div class="limits">
			<div class="limits-setting">
				<span>{t("계정 잔량")}</span><Switch label={t("계정 잔량 표시")} checked={accountUsagePreference.enabled} onchange={on => accountUsagePreference.enabled = on} />
				<Button size="sm" variant="ghost" disabled={refreshingAll || !hasEnabled} title={t("모델 목록과 잔량은 저절로도 갱신됩니다")} onclick={refreshAll}><span class="spinwrap" class:spin={refreshingAll}><Icon name="retry" /></span> {refreshingAll ? t("불러오는 중…") : accountUsagePreference.enabled ? t("모델·잔량 새로고침") : t("모델 새로고침")}</Button>
			</div>
			<p class="hint auto">{t("모델 목록은 몇 시간마다, 잔량은 쓰는 계정이면 몇 분마다 서버가 저절로 갱신합니다.")}</p>
			</div>
		{/if}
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
									{#if planLabel(p.account?.plan)}<Badge size="sm" variant="outline">{planLabel(p.account?.plan)}</Badge>{/if}
									{#if p.setup.installing}<Badge size="sm" tone="info">{t("설치 중")}</Badge>
									{:else if !p.setup.installed}<Badge size="sm" tone="warn">{t("설치 필요")}</Badge>
									{:else if p.setup.fault}<Badge size="sm" tone="danger">{t("오류")}</Badge>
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
							{@const request = loginViews[p.id]}
							{@const l = request?.state}
							{#if accountLine(p)}<p class="meta">{accountLine(p)}</p>{/if}
							{#if p.setup.pending && p.setup.loggedIn !== true}<p class="meta">{t("5분 안에 로그인하지 않으면 이 계정은 사라집니다.")}</p>{/if}
							{#if accountUsagePreference.enabled && p.enabled}
								<div class="card-limits"><AccountLimits card name={t("잔량")} reading={usage.readings.get(`${p.provider}\0${p.id}`)} loading={usage.loading} problem={p.setup.loggedIn === false ? t("로그인 필요") : usage.problem} onretry={usage.retry} /></div>
							{/if}
							{#if p.sameAccountAs.length}
								<Notice tone="warn" size="sm">{t("같은 계정으로 보이는 항목: {names}. 같은 계정이면 사용량 한도를 공유합니다.", { names: p.sameAccountAs.map(labelOf).join(", ") })}</Notice>
							{/if}
							{#if p.account && !p.autoLabel && p.label !== p.account.email}
								<div class="row"><Button size="sm" variant="ghost" disabled={busy} onclick={() => followAccount(p)}>{t("계정 이메일을 이름으로 사용")}</Button></div>
							{/if}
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
							{:else if l?.status === "running" || request?.pending}
								<div class="flow" role="status" aria-live="polite">
									{#if l?.url}
										<p class="meta">{l.userCode ? t("아래 링크를 열고 코드를 입력하세요.") : t("아래 링크를 열어 로그인하세요.")}</p>
										<div class="row">
											<Button size="sm" variant="primary" onclick={() => openExternal(l.url!)}><Icon name="globe" /> {t("로그인 페이지 열기")}</Button>
											<IconButton size="sm" icon="copy" label={t("링크 복사")} onclick={() => copy(l.url!)} />
										</div>
										{#if l.userCode}<code class="device">{l.userCode}</code>{/if}
										{#if l.needsCode}
											<form class="row" onsubmit={(e) => { e.preventDefault(); void watches?.answer(p.id, codes[p.id] ?? ""); }}>
												<input class="field" bind:value={codes[p.id]} placeholder={t("코드 붙여넣기")} autocomplete="off" autocapitalize="off" spellcheck="false" aria-label={t("로그인 코드")} />
												<Button size="sm" variant="primary" type="submit" disabled={request?.pending || !codes[p.id]?.trim()}>{t("확인")}</Button>
											</form>
										{:else}
											<p class="meta status"><Spinner size={12} tone="muted" /> {t("로그인을 마치면 자동으로 완료됩니다.")}</p>
										{/if}
									{:else}
										<p class="meta status"><Spinner size={12} tone="muted" /> {t("로그인을 준비하고 있습니다.")}</p>
									{/if}
									{#if l?.status === "running"}<div class="row"><Button size="sm" variant="ghost" disabled={request?.pending} onclick={() => watches?.cancel(p.id)}>{t("취소")}</Button></div>{/if}
								</div>
							{:else}
								{#if p.setup.fault}
									<Notice tone="danger" size="sm" onretry={checking[p.id] ? undefined : () => check(p)}>
										{t("{name}에 연결하지 못했습니다: {error}", { name: p.agentName, error: p.setup.fault.message })}
									</Notice>
								{/if}
								{#if l?.status === "error"}<Notice tone="danger" size="sm">{l.error ?? t("로그인하지 못했습니다")}</Notice>{/if}
								{#if p.setup.loggedIn !== true}
									<div class="row"><Button size="sm" variant="primary" onclick={() => watches?.start(p.id)}>{t("로그인")}</Button></div>
								{/if}
								<!-- the models a past sign-in read stay choosable while signed out (an expired login keeps its choices) -->
								{#if p.setup.loggedIn === true || p.models.list.length}
									<div class="models">
										<EndpointDefaultField {serverId} endpoint={{provider:p.provider, profile:p.id}} />
										<div class="mhead">
											<span class="mlabel">{t("모델")}{#if p.models.list.length}<span class="count">{p.models.list.length}</span>{/if}</span>
											{#if p.models.loading}
												<Spinner size={12} tone="muted" label={t("모델 목록을 불러오는 중")} />
											{:else}
												<IconButton size="sm" icon="retry" label={t("모델 목록 새로고침")} disabled={!p.enabled} onclick={() => refreshModels(p)} />
											{/if}
										</div>
										{#if p.models.list.length}
											<p class="meta">{t("끈 모델은 모델 선택에 나오지 않습니다. 이 계정의 기본 모델은 늘 나옵니다.")}</p>
											<ul class="mlist">
												<li class="mrow"><span class="mname">{t("기본 모델 (CLI가 선택)")}</span><Switch checked disabled label={t("기본 모델 (CLI가 선택)")} onchange={() => {}} /></li>
												{#each p.models.list as m (m.id)}
													<li class="mrow" class:off={m.hidden}>
														<span class="mname" title={m.description}>{m.name}{#if m.description}<span class="mdesc">{m.description}</span>{/if}</span>
														<Switch checked={!m.hidden} disabled={busy} label={t("{name} 표시", { name: m.name })} onchange={(on) => showModel(p, m.value, on)} />
													</li>
												{/each}
											</ul>
											{#if p.models.efforts.length}<p class="meta">{t("추론 강도: {list}", { list: p.models.efforts.join(" · ") })}</p>{/if}
										{:else if p.models.loading}
											<p class="meta">{t("이 계정에서 쓸 수 있는 모델을 CLI에 묻고 있습니다.")}</p>
										{:else}
											<p class="meta">{t("아직 모델 목록이 없습니다. 새로고침하면 이 계정에서 쓸 수 있는 모델을 불러옵니다.")}</p>
										{/if}
									</div>
								{/if}
								{#if p.setup.loggedIn === true}
									<div class="row"><Button size="sm" onclick={() => watches?.start(p.id)}>{t("다시 로그인")}</Button></div>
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
	.limits-setting { display: flex; align-items: center; gap: 8px; font-size: var(--fs-sm); line-height: 20px; }
	.limits-setting > :global(.btn) { margin-left: auto; }
	.limits { display: flex; flex-direction: column; gap: 4px; }
	.hint.auto { margin: 0; font-size: var(--fs-2xs); line-height: 16px; color: var(--text-faint); }
	.spinwrap { display: inline-flex; }
	.card-limits { margin-block: 8px; }
	.body { display: flex; flex-direction: column; gap: var(--dlg-gap); }
	.list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
	.row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
	/* the card's own blocks sit 8 under the model id line */
	.meta + .row, .meta + .flow, .meta + :global(.notice) { margin-top: 8px; }
	.flow .meta + .row, .flow .row + .row { margin-top: 0; } /* inside the flow only its gap spaces the rows */
	.row + .manual { margin-top: 8px; }
	.row .field { flex: 1; min-width: 0; }
	/* stacked rows (a notice, then a sign-in button) keep the card's 8 apart */
	.row + .row, .row + :global(.notice) { margin-top: 8px; }
	.flow { display: flex; flex-direction: column; gap: 8px; }
	.flow .meta { margin: 0; } /* the flex gap spaces the rows; ListItem's own .meta margin would add 4 more */
	.status { display: flex; align-items: center; gap: 8px; }
	.models { margin-top: 8px; display: flex; flex-direction: column; gap: 8px; }
	.models + .row, .row + .models { margin-top: 8px; }
	.models .meta { margin: 0; }
	.mhead { display: flex; align-items: center; gap: 8px; min-height: 28px; }
	.mlabel { font-size: var(--fs-xs); line-height: 16px; font-weight: 600; color: var(--text-dim); }
	.mlabel .count { margin-left: 4px; font-weight: 400; } /* the template's space between label and count collapses at the span edge */
	/* one row per model with its switch on the right, like a connection's model list */
	.mlist { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; border-top: 1px solid var(--border); }
	.mrow { display: flex; align-items: center; gap: 12px; padding: 8px 0; border-bottom: 1px solid var(--border); }
	.mrow.off .mname { color: var(--text-faint); }
	.mname { flex: 1; min-width: 0; display: flex; flex-direction: column; font-size: var(--fs-sm); line-height: 20px; }
	.mdesc { font-size: var(--fs-xs); line-height: 16px; color: var(--text-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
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
