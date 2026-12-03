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
	import { openExternal } from "../../lib/tauri";
	import { paneIn } from "../../lib/motion";
	import { recentreOn } from "../../lib/dialog";
	import type { LoginState, ProviderInfo } from "../../lib/types";
	import ConnectionForm from "../models/ConnectionForm.svelte";
	import type { LocalPreset } from "../../lib/connection-form";

	/**
	 * "Add connection": every way to connect a model with an API key: cloud services (a key, or the provider's own key
	 * setup), local runtimes (Ollama …) and any OpenAI-compatible endpoint. Subscription (OAuth) logins are not offered.
	 */
	let {
		serverId,
		locals,
		taken,
		onclose,
		onchange,
		onsaved,
	}: {
		serverId: string;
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
	let timer: ReturnType<typeof setTimeout> | undefined;
	let closer: ReturnType<typeof setTimeout> | undefined;

	const builtin = $derived(providers.filter((p) => p.builtin));
	const match = (name: string) => !query.trim() || name.toLowerCase().includes(query.trim().toLowerCase());
	const byName = (a: ProviderInfo, b: ProviderInfo) => Number(a.configured) - Number(b.configured) || a.name.localeCompare(b.name, localeTag());
	const keyList = $derived(builtin.filter((p) => match(p.name)).sort(byName));
	const localList = $derived(locals.filter((l) => match(l.name)));
	const nameOf = (id: string) => providers.find((p) => p.id === id)?.name ?? id;

	async function load() {
		const a = api();
		if (!a) return;
		error = "";
		try {
			providers = await a.providers();
		} catch (e) {
			error = errorText(e);
		}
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

	async function start(p: ProviderInfo) {
		const a = api();
		if (!a) return;
		busy = true;
		answer = "";
		try {
			apply(await a.startLogin(p.id));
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
		if (p.loginMethods?.includes("api_key")) void start(p);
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
	/** Subscription accounts run on the official agent CLIs: their own settings page (install and sign-in happen there). */
	function agentCli() {
		onclose();
		app.openSettings("acp", serverId);
	}
	function custom(id?: string) {
		formStart = { kind: "new", preset: locals.find((l) => l.id === id) };
	}
	function leaveForm() {
		formStart = null;
		formHead = null;
	}

	const inFlow = $derived(!!login || !!keyFor || !!formStart);
	const title = $derived(formStart ? (formHead?.title ?? t("직접 입력")) : login ? nameOf(login.providerId) : keyFor ? keyFor.name : t("연결 추가"));
	const sub = $derived(formStart ? formHead?.sub : undefined);
	const isBusy = $derived(busy || (formStart ? !!formHead?.busy : false));
</script>

<Modal onclose={() => !isBusy && onclose()} onescape={() => (inFlow ? void back() : onclose())} dismissible={!isBusy} label={t("연결 추가")} width="m" maxHeight="720px" layer={3} portal>
	<!-- the provider list, a key setup, a key and the address form are steps of different heights: centre again on each -->
	<div class="cm" use:recentreOn={formStart ? "form" : login ? "login" : keyFor ? "key" : "list"}>
		<ModalHeader {title} {sub} divider onback={inFlow ? back : undefined} {onclose} closeDisabled={isBusy} />

		{#if formStart}
			<div class="body form" in:paneIn={{ x: 18 }}>
				<ConnectionForm embedded api={() => api()} start={formStart} onhead={(h) => (formHead = h)} onclose={leaveForm} {onsaved} />
			</div>
		{:else}
		<div class="body">
			{#if error}<Notice tone="danger" animated>{error}</Notice>{/if}

			{#if login}
				<div class="flow" role="status" aria-live="polite">
					{#if login.status === "done"}
						<div class="done"><Icon name="check" /> <b>{t("연결됨")}</b></div>
					{:else}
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
				<p class="hint lead">{t("API 키로 연결합니다. 로컬 모델과 OpenAI 호환 주소도 여기서 추가합니다.")}</p>
				<div class="search"><Icon name="search" /><input class="field" placeholder={t("검색")} bind:value={query} aria-label={t("검색")} autocomplete="off" spellcheck="false" /></div>

				<div class="tabpane">
					<div class="group">{t("구독 계정")}</div>
					<ul class="list">
						<li>
							<button class="item" onclick={agentCli}>
								<span class="pname">{t("에이전트 CLI로 로그인")}</span>
								<span class="sub">{t("공식 CLI를 서버가 설치하고 실행합니다")}</span>
								<Icon name="chevron-right" />
							</button>
						</li>
					</ul>
					<div class="group">{t("서비스")}</div>
					<ul class="list">
						{#each keyList as p (p.id)}
							<li>
								<button class="item" disabled={busy} onclick={() => pickKey(p)}>
									<span class="pname">{p.name}</span>
									{#if p.configured}<Badge tone="ok" size="sm">{t("사용 가능")}</Badge>{/if}
									<Icon name="chevron-right" />
								</button>
							</li>
						{:else}
							<EmptyState as="li" tone="plain" compact>{t("해당하는 서비스가 없습니다")}</EmptyState>
						{/each}
					</ul>
					<div class="group">{t("로컬 모델 (서버 PC에서 실행 중인 것)")}</div>
					<ul class="list">
						{#each localList as l (l.id)}
							<li>
								<button class="item" disabled={taken.has(l.id)} onclick={() => custom(l.id)}>
									<span class="pname">{l.name}</span>
									<span class="mono sub">{l.baseUrl}</span>
									{#if taken.has(l.id)}<Badge variant="outline" size="sm">{t("추가됨")}</Badge>{/if}
									<Icon name="chevron-right" />
								</button>
							</li>
						{/each}
					</ul>
					<div class="group">{t("직접 입력")}</div>
					<ul class="list">
						<li>
							<button class="item" onclick={() => custom()}>
								<span class="pname">{t("OpenAI 호환 / Anthropic 호환 주소")}</span>
								<Icon name="chevron-right" />
							</button>
						</li>
					</ul>
				</div>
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
	.hint { margin: 0; line-height: 1.55; word-break: keep-all; }
	.hint.lead { margin-top: -4px; } /* the lead line sits 8 under the title, not the body's 12 gap */
	.search { position: relative; display: flex; align-items: center; }
	.search :global(svg) { position: absolute; left: 12px; width: 16px; height: 16px; stroke: var(--text-faint); stroke-width: 2; pointer-events: none; }
	.search .field { width: 100%; padding-left: 36px; }
	.group { margin-top: 4px; font-size: var(--fs-xs); font-weight: 600; color: var(--text-dim); }
	.list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
	.tabpane { display: flex; flex-direction: column; gap: 12px; }
	.item { width: 100%; display: flex; align-items: center; gap: 8px; padding: 8px 12px; line-height: 20px; text-align: left; border: 1px solid var(--border); border-radius: var(--radius); background: var(--bg-elev, var(--bg)); color: var(--text); }
	@media (hover: hover) {
		.item:hover:not(:disabled) { border-color: var(--border-strong); background: var(--bg-active); }
	}
	.item:focus-visible { outline-offset: -2px; } /* keyboard scrolling can leave a service against the scrollport edge */
	.item:disabled { opacity: 0.55; cursor: default; }
	.item :global(svg) { flex: none; width: 16px; height: 16px; stroke: var(--text-faint); stroke-width: 2; }
	.pname { flex: 1; min-width: 0; font-size: var(--fs-sm); }
	.sub { font-size: var(--fs-xs); color: var(--text-faint); }
	.flow { display: flex; flex-direction: column; gap: 16px; }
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
