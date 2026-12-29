<script lang="ts">
	import { focusOnDesktop } from "../../lib/focus";
	import Button from "../ui/Button.svelte";
	import { onDestroy } from "svelte";
	import { localeTag, t } from "../../lib/i18n";
	import Icon from "../ui/Icon.svelte";
	import Badge from "../ui/Badge.svelte";
	import EmptyState from "../ui/EmptyState.svelte";
	import Notice from "../ui/Notice.svelte";
	import Modal from "../ui/Modal.svelte";
	import ModalHeader from "../ui/ModalHeader.svelte";
	import { app } from "../../lib/store.svelte";
	import { Api, errorText } from "../../lib/api";
	import { copyText } from "../../lib/clipboard";
	import { openExternal } from "../../lib/tauri";
	import Segmented from "../ui/Segmented.svelte";
	import { paneIn } from "../../lib/motion";
	import { recentreOn } from "../../lib/dialog";
	import { backSteps, backTrail } from "../../lib/back-steps.svelte";
	import type { LoginState, ProviderInfo } from "../../lib/types";
	import ConnectionForm from "../models/ConnectionForm.svelte";
	import type { LocalPreset } from "../../lib/connection-form";

	/**
	 * "Add connection": every way to connect a model, in two groups.
	 *  - 구독 (subscription): a PI SDK sign-in (the server runs the provider's OAuth login; a redirect URL can be pasted
	 *    back), or an agent CLI account (its own settings tab: install and sign-in happen there).
	 *  - API: cloud services (a key), local runtimes (Ollama …) and any OpenAI-compatible endpoint.
	 */
	let {
		serverId,
		initialTab = "key",
		startWith,
		locals,
		taken,
		onclose,
		onchange,
		onsaved,
	}: {
		serverId: string;
		/** The group shown first (the PI SDK tab opens on subscriptions, the API tab on keys). */
		initialTab?: "oauth" | "key";
		/** Opens straight on this provider's subscription sign-in (the PI SDK tab's "로그인" on one row). */
		startWith?: string;
		/** Local runtimes the connection form can prefill */
		locals: { id: string; name: string; baseUrl: string }[];
		/** Ids that are already connected as custom endpoints */
		taken: Set<string>;
		onclose: () => void;
		onchange?: () => void;
		/** A custom endpoint was saved from the "enter an address" step (the caller reloads its list) */
		onsaved: () => void;
	} = $props();

	const server = $derived(app.servers.find((s) => s.id === serverId));
	const api = () => (server ? new Api({ baseUrl: server.baseUrl, token: server.token }) : null);

	// svelte-ignore state_referenced_locally
	let tab = $state<"oauth" | "key" | "cli">(initialTab);
	/** The agent CLIs the server can run (it names them); null until it answers. */
	let clis = $state<{ id: string; name: string }[] | null>(null);
	/** `startWith` runs once: going back from its login shows the list. */
	let started = false;
	let providers = $state<ProviderInfo[]>([]);
	let query = $state("");
	let error = $state("");
	let busy = $state(false);

	/** The "enter an address" step: the endpoint form shown inside this dialog (a local runtime id prefills it). */
	let formStart = $state<{ kind: "new"; preset?: LocalPreset } | null>(null);
	/** What the header shows while the form is open: the form says (a model's page names the model) */
	let formHead = $state<{ title: string; sub?: string; back?: () => void; busy: boolean } | null>(null);
	let login = $state<LoginState | null>(null);
	let keyFor = $state<ProviderInfo | null>(null);
	let keyValue = $state("");
	let answer = $state("");
	let opened = new Set<string>();
	let launched = $state(false);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let closer: ReturnType<typeof setTimeout> | undefined;

	const builtin = $derived(providers.filter((p) => p.builtin));
	const match = (name: string) => !query.trim() || name.toLowerCase().includes(query.trim().toLowerCase());
	const byName = (a: ProviderInfo, b: ProviderInfo) => Number(a.configured) - Number(b.configured) || a.name.localeCompare(b.name, localeTag());
	const oauthList = $derived(builtin.filter((p) => p.loginMethods?.includes("oauth") && match(p.name)).sort(byName));
	const keyList = $derived(builtin.filter((p) => p.apiKey !== false && match(p.name)).sort(byName));
	const localList = $derived(locals.filter((l) => match(l.name)));
	const cliList = $derived((clis ?? []).filter((c) => match(c.name)));
	const nameOf = (id: string) => providers.find((p) => p.id === id)?.name ?? id;

	async function load() {
		const a = api();
		if (!a) return;
		error = "";
		try {
			providers = await a.providers();
			const first = startWith && !login && !started ? providers.find((p) => p.id === startWith && p.loginMethods?.includes("oauth")) : undefined;
			if (first) {
				started = true;
				void start(first, "oauth");
			}
		} catch (e) {
			error = errorText(e);
		}
		if (!clis) void a.acpProfiles().then((r) => (clis = r.agents.map((x) => ({ id: x.id, name: x.name })))).catch(() => {});
	}
	void load();
	onDestroy(() => {
		stop();
		clearTimeout(closer);
		void cancel();
	});

	function stop() {
		clearTimeout(timer);
		timer = undefined;
	}

	function apply(next: LoginState) {
		login = next;
		for (const e of next.events) {
			// The sign-in page opens by itself once; the button stays in case a popup blocker stopped it.
			if (e.type === "auth_url" && !opened.has(e.url)) {
				opened.add(e.url);
				launched = true;
				void openExternal(e.url);
			}
		}
		if (next.status === "running") {
			stop();
			timer = setTimeout(poll, 1000);
			return;
		}
		stop();
		void load();
		onchange?.();
		if (serverId === app.serverId) void app.refreshProviders();
		if (next.status === "done") closer = setTimeout(onclose, 1100);
	}
	async function poll() {
		const a = api();
		if (!a || !login) return;
		try {
			apply(await a.login(login.id));
		} catch (e) {
			stop();
			login = { ...login, status: "error", error: errorText(e) };
		}
	}

	async function start(p: ProviderInfo, type: "api_key" | "oauth") {
		const a = api();
		if (!a) return;
		busy = true;
		answer = "";
		opened = new Set();
		launched = false;
		try {
			apply(await a.startLogin(p.id, type));
		} catch (e) {
			app.toast(t("로그인을 시작하지 못했습니다: {error}", { error: errorText(e) }), "error");
		} finally {
			busy = false;
		}
	}
	async function submitAnswer(value: string) {
		const a = api();
		const l = login;
		if (!a || !l?.prompt) return;
		busy = true;
		try {
			apply(await a.answerLogin(l.id, l.prompt.id, value));
			answer = "";
		} catch (e) {
			app.toast(errorText(e), "error");
			void poll();
		} finally {
			busy = false;
		}
	}
	async function cancel() {
		const a = api();
		const l = login;
		stop();
		if (!a || !l || l.status !== "running") return;
		try {
			await a.cancelLogin(l.id);
		} catch {
			/* the flow ended on its own */
		}
	}
	async function back() {
		if (formStart) return void (formHead?.back ? formHead.back() : leaveForm());
		await cancel();
		login = null;
		keyFor = null;
		keyValue = "";
	}

	/** A key connection: the provider's own key setup when it has one, else a plain key field. */
	function pickKey(p: ProviderInfo) {
		if (p.loginMethods?.includes("api_key")) void start(p, "api_key");
		else {
			keyFor = p;
			keyValue = "";
		}
	}
	async function saveKey() {
		const a = api();
		const p = keyFor;
		if (!a || !p || !keyValue.trim()) return;
		busy = true;
		try {
			await a.setCredential(p.id, keyValue.trim());
			onchange?.();
			if (serverId === app.serverId) await app.refreshProviders();
			app.toast(t("{name} 연결됨", { name: p.name }), "ok");
			onclose();
		} catch (e) {
			app.toast(t("키를 저장하지 못했습니다: {error}", { error: errorText(e) }), "error");
		} finally {
			busy = false;
		}
	}
	/** An agent CLI's accounts have their own settings tab (install and sign-in happen there). */
	function agentCli(agent?: string) {
		onclose();
		app.openSettings(agent ? `acp:${agent}` : "acp", serverId);
	}
	function custom(id?: string) {
		formStart = { kind: "new", preset: locals.find((l) => l.id === id) };
	}
	let editor: ConnectionForm | undefined = $state();
	function dismiss() {
		if (isBusy) return;
		if (formStart) editor?.requestDismiss();
		else onclose();
	}
	function leaveForm(_stale = false, dismissHost = false) {
		if (dismissHost) return onclose();
		formStart = null;
		formHead = null;
	}

	const running = $derived(login?.status === "running");
	const inFlow = $derived(!!login || !!keyFor || !!formStart);
	const title = $derived(formStart ? (formHead?.title ?? t("직접 입력")) : login ? nameOf(login.providerId) : keyFor ? keyFor.name : t("연결 추가"));
	const sub = $derived(formStart ? formHead?.sub : undefined);
	const isBusy = $derived(busy || (formStart ? !!formHead?.busy : false));
	backTrail({ place: () => tab, key: (p) => p, restore: (p) => { tab = p; query = ""; }, ready: () => !isBusy });
	backSteps(() => (inFlow ? 1 : 0), () => void back(), () => !isBusy);
	const authUrl = $derived.by(() => {
		const list = login?.events ?? [];
		for (let i = list.length - 1; i >= 0; i--) {
			const e = list[i]!;
			if (e.type === "auth_url") return e;
		}
		return undefined;
	});
</script>

<Modal onclose={dismiss} onescape={() => (inFlow ? void back() : onclose())} dismissible={!isBusy} label={t("연결 추가")} height={!inFlow ? "720px" : undefined} width="m" maxHeight="720px" layer={3} portal>
	<!-- the two provider lists, a login, a key and the address form are steps of different heights: centre again on each -->
	<div class="cm" use:recentreOn={formStart ? "form" : login ? "login" : keyFor ? "key" : tab}>
		<ModalHeader {title} {sub} divider onback={inFlow ? back : undefined} onclose={dismiss} closeDisabled={isBusy} />

		{#if formStart}
			<div class="body form" in:paneIn={{ x: 18 }}>
				<ConnectionForm embedded bind:this={editor} api={() => api()} start={formStart} onhead={(h) => (formHead = h)} onclose={leaveForm} {onsaved} />
			</div>
		{:else}
		<div class="body" class:browse={!inFlow}>
			{#if error}<Notice tone="danger" animated>{error}</Notice>{/if}

			{#if login}
				<div class="flow" role="status" aria-live="polite">
					{#if login.status === "done"}
						<div class="done"><Icon name="check" /> <b>{t("연결됨")}</b></div>
					{:else}
						{#if login.type === "oauth"}
							<ol class="steps">
								<li class:on={!!authUrl} class:ok={!!authUrl && launched}>
									<b>{t("브라우저에서 로그인")}</b>
									{#if authUrl}
										<span>{authUrl.instructions ?? t("로그인 페이지가 열립니다. 열리지 않으면 아래 버튼을 누르세요.")}</span>
										<div class="row">
											<Button variant="primary" size="sm" onclick={() => openExternal(authUrl.url)}>{t("로그인 페이지 열기")}</Button>
											<Button variant="ghost" size="sm" onclick={() => copyText(authUrl.url)}><Icon name="copy" /> {t("주소 복사")}</Button>
										</div>
									{:else}
										<span>{t("로그인 주소를 준비하는 중…")}</span>
									{/if}
								</li>
								<li class:on={running}>
									<b>{t("로그인 완료")}</b>
									<span>{t("로그인하면 자동으로 연결됩니다. 안 되면 로그인 후 열린 페이지의 주소 전체(localhost가 열리지 않아도 됩니다)를 아래에 붙여넣으세요.")}</span>
								</li>
							</ol>
						{/if}

						{#each login.events as e}
							{#if e.type === "device_code"}
								<div class="device">
									<span>{t("아래 코드를 입력하세요.")}</span>
									<code class="code">{e.userCode}</code>
									<Button size="sm" onclick={() => openExternal(e.verificationUri)}>{e.verificationUri}</Button>
								</div>
							{:else if e.type === "info" || e.type === "progress"}
								<p class="msg">{e.message}</p>
								{#if e.type === "info"}<div class="row">{#each e.links ?? [] as l}<Button variant="ghost" size="sm" onclick={() => openExternal(l.url)}>{l.label ?? l.url}</Button>{/each}</div>{/if}
							{/if}
						{/each}

						{#if login.prompt}
							{@const pr = login.prompt}
							<div class="ask">
								<p class="msg">{pr.type === "manual_code" ? t("리디렉션 URL 또는 코드 붙여넣기") : pr.message}</p>
								{#if pr.type === "manual_code" && pr.message}<p class="hint">{pr.message}</p>{/if}
								{#if pr.type === "select"}
									<div class="row">{#each pr.options as o (o.id)}<Button size="sm" disabled={busy} title={o.description} onclick={() => submitAnswer(o.id)}>{o.label}</Button>{/each}</div>
								{:else}
									<form class="row" onsubmit={(e) => { e.preventDefault(); if (answer.trim()) void submitAnswer(answer.trim()); }}>
										<input class="field mono" type={pr.type === "secret" ? "password" : "text"} placeholder={pr.type === "manual_code" ? "http://localhost:…/callback?code=…" : (pr.placeholder ?? "")} bind:value={answer} autocomplete="off" autocapitalize="off" spellcheck="false" use:focusOnDesktop />
										<Button variant="primary" type="submit" disabled={busy || !answer.trim()}>{t("확인")}</Button>
									</form>
								{/if}
							</div>
						{/if}
						{#if login.error}<Notice tone="danger" animated>{login.error}</Notice>{/if}
						{#if login.status === "cancelled"}<p class="hint">{t("취소됨")}</p>{/if}
					{/if}
				</div>
			{:else if keyFor}
				<form class="flow" onsubmit={(e) => { e.preventDefault(); void saveKey(); }}>
					<p class="hint">{t("{name}의 API 키를 붙여넣으세요. 키는 서버에만 저장됩니다.", { name: keyFor.name })}</p>
					<input class="field mono" type="password" placeholder={t("API 키")} bind:value={keyValue} autocomplete="off" autocapitalize="off" spellcheck="false" use:focusOnDesktop />
					<Button variant="primary" type="submit" disabled={busy || !keyValue.trim()}>{t("저장")}</Button>
				</form>
			{:else}
				<Segmented tabs label={t("연결 방식")} value={tab} onchange={(id) => { tab = id; query = ""; }} options={[{ id: "key", label: "API" }, { id: "cli", label: "CLI" }, { id: "oauth", label: "PI SDK" }]} />
				<p class="hint lead">{tab === "oauth" ? t("구독 계정으로 로그인해 pipaya가 PI SDK로 모델을 직접 부릅니다. API 키를 다룰 필요가 없습니다.") : tab === "cli" ? t("OpenCode와 Pi Coding Agent는 서버 터미널에서 설정합니다. 나머지는 앱에서 로그인하세요.") : t("API 키로 연결합니다. 로컬 모델과 OpenAI 호환 주소도 여기서 추가합니다.")}</p>
				<div class="search"><Icon name="search" /><input class="field" placeholder={t("검색")} bind:value={query} aria-label={t("검색")} autocomplete="off" spellcheck="false" /></div>

				{#key tab}
				<div class="tabpane" in:paneIn={{ x: tab === "oauth" ? -18 : 18 }}>
				{#if tab === "oauth"}
					<ul class="list">
						{#each oauthList as p (p.id)}
							<li>
								<button class="item wide" disabled={busy} onclick={() => start(p, "oauth")}>
									<span class="pname">{p.name}</span>
									{#if p.storedCredential === "oauth"}<Badge tone="ok" size="sm">{t("로그인됨")}</Badge>{:else if p.configured}<Badge tone="ok" size="sm">{t("사용 가능")}</Badge>{/if}
									<Icon name="chevron-right" />
								</button>
							</li>
						{:else}
							<EmptyState as="li" tone="plain" compact>{t("해당하는 서비스가 없습니다")}</EmptyState>
						{/each}
					</ul>
				{:else if tab === "cli"}
					<ul class="list">
						{#each cliList as c (c.id)}
							<li>
								<button class="item wide" onclick={() => agentCli(c.id)}>
									<span class="pname">{c.name}</span>
									<Icon name="chevron-right" />
								</button>
							</li>
						{:else}
							{#if !clis}
								<li>
									<button class="item wide" onclick={() => agentCli()}>
										<span class="pname">{t("에이전트 CLI로 로그인")}</span>
										<span class="sub">{t("OpenCode와 Pi Coding Agent는 서버 터미널에서 설정합니다. 나머지는 앱에서 로그인하세요.")}</span>
										<Icon name="chevron-right" />
									</button>
								</li>
							{:else}
								<EmptyState as="li" tone="plain" compact>{t("해당하는 서비스가 없습니다")}</EmptyState>
							{/if}
						{/each}
					</ul>
				{:else}
					<ul class="list">
						<li>
							<button class="item wide custom" onclick={() => custom()}>
								<Icon name="plus" /><span class="pname">{t("OpenAI 호환 / Anthropic 호환 주소")}</span>
								<Icon name="chevron-right" />
							</button>
						</li>
					</ul>
					{#if keyList.length || !localList.length}
					<div class="group">{t("서비스")}</div>
					<ul class="list">
						{#each keyList as p (p.id)}
							<li>
								<button class="item wide" disabled={busy} onclick={() => pickKey(p)}>
									<span class="pname">{p.name}</span>
									{#if p.configured}<Badge tone="ok" size="sm">{t("사용 가능")}</Badge>{/if}
									<Icon name="chevron-right" />
								</button>
							</li>
						{:else}
							{#if !localList.length}<EmptyState as="li" tone="plain" compact>{t("해당하는 서비스가 없습니다")}</EmptyState>{/if}
						{/each}
					</ul>
					{/if}
					{#if localList.length}
					<div class="group">{t("로컬 모델 (서버 PC에서 실행 중인 것)")}</div>
					<ul class="list">
						{#each localList as l (l.id)}
							<li>
								<button class="item wide" disabled={taken.has(l.id)} onclick={() => custom(l.id)}>
									<span class="pname">{l.name}</span>
									<span class="mono sub">{l.baseUrl}</span>
									{#if taken.has(l.id)}<Badge variant="outline" size="sm">{t("추가됨")}</Badge>{/if}
									<Icon name="chevron-right" />
								</button>
							</li>
						{/each}
					</ul>
					{/if}
				{/if}
				</div>
				{/key}
			{/if}
		</div>
		{/if}
	</div>
</Modal>

<style>
	.cm { display: flex; flex-direction: column; min-height: 0; flex: 1; }
	.body.form { padding: 0; overflow: hidden; flex: 1; }
	.body { display: flex; flex-direction: column; gap: 12px; padding: var(--dlg-body-t) var(--dlg-px) var(--dlg-body-b); overflow-x: hidden; overflow-y: auto; min-height: 0; }
	@media (max-width: 640px) {
		/* non-form views have no footer of their own, so clear the home indicator directly */
		.body:not(.form) { padding-bottom: calc(var(--dlg-body-b) + var(--sab)); }
	}
	.hint { margin: 0; line-height: 18px; word-break: keep-all; } /* whole pixels: 1.55 made the two-line lead 37.19px */
	.hint.lead { margin-top: -4px; } /* the lead line sits 8 under the title, not the body's 12 gap */
	.search { position: relative; display: flex; align-items: center; }
	.search :global(svg) { position: absolute; left: 12px; width: 16px; height: 16px; stroke: var(--text-faint); stroke-width: 2; pointer-events: none; }
	.search .field { width: 100%; padding-left: 36px; }
	.group { margin-top: 4px; font-size: var(--fs-xs); line-height: 16px; font-weight: 600; color: var(--text-dim); }
	.list { list-style: none; margin: 0; padding: 0; }
	.body.browse { overflow: hidden; }
	.browse > :not(.tabpane) { flex: none; }
	.tabpane { min-height: 0; overflow-y: auto; overflow-x: hidden; display: flex; flex-direction: column; gap: 12px; }
	.item { width: 100%; display: flex; align-items: center; gap: 8px; padding: 8px 12px; line-height: 20px; text-align: left; min-height: 44px; border-radius: var(--radius); color: var(--text); }
	@media (hover: hover) {
		.item:hover:not(:disabled) { background: var(--bg-active); }
	}
	.item.custom { border: 1px dashed var(--border-strong); }
	@media (max-height: 440px) { .body.browse { overflow-y: auto; } .tabpane { flex: none; } }
	.item:focus-visible { outline-offset: -2px; } /* keyboard scrolling can leave a service against the scrollport edge */
	.item:disabled { opacity: 0.55; cursor: default; }
	.item :global(svg) { flex: none; width: 16px; height: 16px; stroke: var(--text-faint); stroke-width: 2; }
	.pname { overflow-wrap: anywhere; flex: 1; min-width: 0; font-size: var(--fs-sm); }
	.sub { overflow-wrap: anywhere; max-width: 50%; font-size: var(--fs-xs); color: var(--text-faint); }
	.flow { display: flex; flex-direction: column; gap: 16px; }
	.steps { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 16px; counter-reset: s; }
	.steps li { position: relative; display: flex; flex-direction: column; gap: 8px; padding-left: 32px; counter-increment: s; font-size: var(--fs-sm); color: var(--text-dim); line-height: 1.55; word-break: keep-all; opacity: 0.6; }
	.steps li.on { opacity: 1; }
	.steps li::before { content: counter(s); position: absolute; left: 0; top: -1px; width: 24px; height: 24px; display: grid; place-items: center; border: 1px solid var(--border-strong); border-radius: 50%; background: var(--bg); color: var(--text); font-size: var(--fs-xs); font-weight: 700; }
	.steps li.ok::before { content: "✓"; }
	.steps b { color: var(--text); font-size: var(--fs-md); }
	.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
	.row .field { flex: 1; min-width: 0; }
	.row :global(svg) { width: 14px; height: 14px; stroke-width: 2; }
	.ask { display: flex; flex-direction: column; gap: 8px; padding: 12px; border: 1px dashed var(--border-strong); border-radius: var(--radius); background: var(--bg); }
	.msg { margin: 0; font-size: var(--fs-sm); overflow-wrap: anywhere; }
	.device { display: flex; flex-direction: column; gap: 8px; align-items: flex-start; font-size: var(--fs-sm); }
	.code { font-size: 1.4em; font-weight: 700; letter-spacing: 0.1em; user-select: all; }
	.done { display: flex; align-items: center; gap: 8px; justify-content: center; padding: 24px 0; color: var(--ok, #2a9d4b); }
	.done :global(svg) { width: 20px; height: 20px; stroke-width: 2.4; }
</style>
