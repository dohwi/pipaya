<script lang="ts">
	import EndpointDefaultField from "./EndpointDefaultField.svelte";
	import Badge from "../ui/Badge.svelte";
	import InlineFacts from "../ui/InlineFacts.svelte";
	import Button from "../ui/Button.svelte";
	import EmptyState from "../ui/EmptyState.svelte";
	import ExtrasIntro from "../ui/ExtrasIntro.svelte";
	import ListGroup from "../ui/ListGroup.svelte";
	import ListItem from "../ui/ListItem.svelte";
	import Notice from "../ui/Notice.svelte";
	import ConnectModal from "../server/ConnectModal.svelte";
	import { localPresets } from "./ConnectionForm.svelte";
	import { Api, errorText } from "../../lib/api";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import { oauthAccounts } from "../../lib/pi-sdk";
	import type { ProviderInfo } from "../../lib/types";

	/**
	 * "모델 → PI SDK": subscription sign-ins (the providers' own plans, signed in with OAuth) that pipaya's own engine uses through the
	 * PI SDK. The server runs the provider's login and keeps the token; this lists who is signed in (with the account's
	 * email when the provider tells it) and signs in or out. API keys and endpoints are the "API" tab's.
	 */
	let { serverId }: { serverId: string } = $props();
	const server = $derived(app.servers.find((s) => s.id === serverId));
	const api = () => (server ? new Api({ baseUrl: server.baseUrl, token: server.token }) : null);

	let providers = $state<ProviderInfo[] | null>(null);
	let error = $state("");
	let busy = $state<string | null>(null);
	/** The sign-in dialog, opened on one provider's login (or on the list). */
	let picking = $state<{ provider?: string } | null>(null);
	let seq = 0;

	async function load() {
		const a = api();
		const mine = ++seq;
		if (!a) return;
		try {
			const list = await a.providers();
			if (mine !== seq) return;
			providers = list;
			error = "";
		} catch (e) {
			if (mine === seq) error = errorText(e);
		}
	}
	$effect(() => {
		void serverId;
		void app.configTick; // another client signed in or out
		void load();
	});

	const lists = $derived(oauthAccounts(providers ?? []));

	async function logout(p: ProviderInfo) {
		const a = api();
		if (!a) return;
		busy = p.id;
		try {
			await a.removeCredential(p.id);
			await load();
			if (serverId === app.serverId) await app.refreshProviders();
		} catch (e) {
			app.toast(t("로그아웃하지 못했습니다: {error}", { error: errorText(e) }), "error");
		} finally {
			busy = null;
		}
	}
</script>

<div class="body">
	<ExtrasIntro
		what={t("구독 계정으로 로그인해 pipaya가 PI SDK로 모델을 직접 부릅니다. API 키를 다룰 필요가 없습니다.")}
		how={t("로그인 정보는 서버에만 저장됩니다. 시스템 모델, 압축, 폴백처럼 pipaya가 직접 부르는 기능은 PI SDK와 API 연결만 씁니다.")}
	/>
	{#if error}<Notice tone="danger" size="sm" onretry={load}>{error}</Notice>{/if}
	{#if !providers && !error}
		<EmptyState loading />
	{:else if providers}
		<ListGroup title={t("로그인된 계정")} count={t("{n}개", { n: lists.signedIn.length })}>
			<ul class="list">
				{#each lists.signedIn as p (p.id)}
					<li data-provider={p.id}>
						<ListItem>
							{#snippet title()}
								<span class="name">{p.name}</span>
								{#if p.configured}<Badge size="sm" tone="ok">{t("사용 가능")}</Badge>{:else}<Badge size="sm" tone="warn">{t("다시 로그인 필요")}</Badge>{/if}
							{/snippet}
							{#snippet actions()}
								<Button size="sm" disabled={busy !== null} onclick={() => (picking = { provider: p.id })}>{t("다시 로그인")}</Button>
								<Button size="sm" variant="danger" disabled={busy !== null} onclick={() => logout(p)}>{t("로그아웃")}</Button>
							{/snippet}
							<p class="meta">{p.accountEmail ?? p.oauthLabel ?? t("계정 정보를 알려 주지 않는 서비스입니다")}</p>
							<EndpointDefaultField {serverId} endpoint={{provider:p.id}} />
						</ListItem>
					</li>
				{:else}
					<EmptyState as="li">{t("로그인된 구독 계정이 없습니다.")}</EmptyState>
				{/each}
			</ul>
		</ListGroup>
		{#if lists.available.length}
			<ListGroup title={t("로그인할 수 있는 서비스")} count={t("{n}개", { n: lists.available.length })}>
				<ul class="list">
					{#each lists.available as p (p.id)}
						<li>
							<ListItem>
								{#snippet title()}<span class="name">{p.name}</span>{#if p.storedCredential === "api_key"}<InlineFacts items={["API KEY"]} />{/if}{/snippet}
								{#snippet actions()}<Button size="sm" variant="primary" disabled={busy !== null} onclick={() => (picking = { provider: p.id })}>{t("로그인")}</Button>{/snippet}
								{#if p.oauthLabel}<p class="meta">{p.oauthLabel}</p>{/if}
							</ListItem>
						</li>
					{/each}
				</ul>
			</ListGroup>
		{/if}
	{/if}
</div>

{#if picking}
	<ConnectModal
		{serverId}
		initialTab="oauth"
		startWith={picking.provider}
		locals={localPresets}
		taken={new Set()}
		onclose={() => (picking = null)}
		onchange={() => void load()}
		onsaved={() => (picking = null)}
	/>
{/if}

<style>
	.body { display: flex; flex-direction: column; gap: var(--dlg-gap); }
	.list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
</style>
