<script lang="ts">
	import { t } from "../../lib/i18n";
	import { timeOfDay } from "../../lib/format";
	import { errorText, type Api } from "../../lib/api";
	import { moveKey, newKeyRow, savedSecretMask, type Form, type KeyRow } from "../../lib/connection-form";
	import type { ProxyCheckResult } from "../../lib/types";
	import Badge from "../ui/Badge.svelte";
	import Button from "../ui/Button.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import FormField from "../ui/FormField.svelte";
	import Icon from "../ui/Icon.svelte";
	import IconButton from "../ui/IconButton.svelte";

	/**
	 * A saved connection's way out: its outbound proxy and its API keys in priority order. Requests run on a key with room
	 * according to the selection policy and move to the next when the upstream refuses one (rate limit, used-up credit, rejected key)
	 * before any output. Edits go into `form` and are saved with the connection. "IP 확인" asks the server which public
	 * address the connection (or one key) leaves from, through what is typed now.
	 */
	let { form, api, busy = false }: { form: Form; api: () => Api | null; busy?: boolean } = $props();

	/** Results of "IP 확인", by key uid ("conn" = the connection's own proxy). */
	let checks = $state<Record<string, ProxyCheckResult | "running" | { ok: false; error: string; durationMs: 0; proxied: boolean }>>({});

	async function check(slot: string, key?: KeyRow) {
		const a = api();
		if (!a) return;
		checks[slot] = "running";
		// A key without its own proxy leaves through the connection's, as typed now.
		const proxy = key?.proxy.trim() || form.proxy.trim();
		try {
			checks[slot] = await a.checkConnectionProxy(form.id, { ...(key?.id ? { keyId: key.id } : {}), proxy });
		} catch (e) {
			checks[slot] = { ok: false, error: errorText(e), durationMs: 0, proxied: !!proxy };
		}
	}

	function add() {
		form.keys.push(newKeyRow());
	}
	function remove(i: number) {
		const [k] = form.keys.splice(i, 1);
		if (k) delete checks[String(k.uid)];
	}
	const now = Date.now();
	const cooling = (k: KeyRow) => (k.coolingUntil && k.coolingUntil > now ? k.coolingUntil : undefined);
</script>

{#snippet checkLine(slot: string)}
	{@const c = checks[slot]}
	{#if c === "running"}
		<small class="hint check">{t("IP 확인 중…")}</small>
	{:else if c?.ok}
		<small class="hint check ok">{c.proxied ? t("나가는 IP: {ip}", { ip: c.ip ?? "" }) : t("나가는 IP: {ip} (프록시 없음)", { ip: c.ip ?? "" })}</small>
	{:else if c}
		<small class="hint check bad">{t("IP를 확인하지 못했습니다: {error}", { error: c.error ?? "" })}</small>
	{/if}
{/snippet}

<section class="fsec">
	<div class="section-label">{t("API 키와 프록시")}</div>
	<FormField label={t("프록시")} hint={t("이 연결의 모든 요청이 이 주소를 거쳐 나갑니다. API 연결은 http:// 와 https:// 프록시만 쓸 수 있습니다. 비워 두면 서버에서 바로 나갑니다.")}>
		<div class="inline">
			<input class="field mono" bind:value={form.proxy} placeholder="http://host:port" autocomplete="off" autocapitalize="off" spellcheck="false" inputmode="url" />
			<Button size="sm" disabled={busy || checks.conn === "running"} onclick={() => check("conn")}>{t("IP 확인")}</Button>
		</div>
	</FormField>
	{@render checkLine("conn")}

	{#if form.keys.length > 1}
		<FormField group label={t("키 선택 방식")} hint={form.keyRoundRobin ? t("채팅 요청마다 다음 키를 사용합니다. 한도에 도달한 키는 건너뜁니다.") : t("앞 키가 한도에 도달하면 다음 키를 사용합니다.")}>
			<Segmented label={t("키 선택 방식")} value={form.keyRoundRobin ? "rotate" : "priority"}
				options={[{ id: "priority", label: t("우선순위대로") }, { id: "rotate", label: t("번갈아 사용") }] as const}
				onchange={(v) => (form.keyRoundRobin = v === "rotate")} />
		</FormField>
	{/if}
	{#if form.keys.length}
		<p class="hint note">{t("각 키의 동시 요청 수를 비워 두면 연결과 모델의 한도만 적용합니다. 응답 전에 한도 초과나 키 거부가 발생하면 다음 키로 재시도합니다.")}</p>
		<ul class="keys">
			{#each form.keys as k, i (k.uid)}
				{@const until = cooling(k)}
				<li class="key">
					<div class="head">
						<span class="title">
							<span class="identity">
								<span class="kic"><Icon name="key" /></span>
								<span class="name">{k.label.trim() || (k.id ? t("키 {n}", { n: i + 1 }) : t("새 키"))}</span>
							</span>
							{#if k.hint}<span class="mono hint-text">{k.hint}</span>{/if}
							{#if until}<Badge tone="warn" size="sm">{t("대기 중 · {time}", { time: timeOfDay(until) })}</Badge>{/if}
						</span>
						<span class="manage">
							{#if form.keys.length > 1}
								<IconButton size="sm" icon="arrow-up" label={t("위로")} disabled={busy || i === 0} onclick={() => moveKey(form, i, -1)} />
								<IconButton size="sm" icon="arrow-down" label={t("아래로")} disabled={busy || i === form.keys.length - 1} onclick={() => moveKey(form, i, 1)} />
							{/if}
							<IconButton size="sm" icon="trash" label={t("키 삭제")} disabled={busy} onclick={() => remove(i)} />
						</span>
					</div>
					<div class="grid">
						<FormField label={t("이름")}>
							<input class="field" bind:value={k.label} placeholder={t("예: 개인 키")} autocomplete="off" />
						</FormField>
						<FormField label={t("이 키의 동시 요청 수")}>
							<input class="field mono" inputmode="numeric" bind:value={k.maxConcurrent} placeholder={t("제한 없음")} autocomplete="off" />
						</FormField>
					</div>
					<FormField label={k.id ? t("API 키 (바꿀 때만 입력)") : t("API 키")}>
						<input class="field mono" class:saved-secret={!!k.id} type="password" bind:value={k.key} placeholder={k.id ? savedSecretMask(k.hint) : t("API 키")} autocomplete="off" autocapitalize="off" spellcheck="false" />
					</FormField>
					<FormField label={t("이 키의 프록시")} hint={t("비워 두면 연결의 프록시를 씁니다.")}>
						<div class="inline">
							<input class="field mono" bind:value={k.proxy} placeholder="http://host:port" autocomplete="off" autocapitalize="off" spellcheck="false" inputmode="url" />
							<Button size="sm" disabled={busy || checks[String(k.uid)] === "running"} onclick={() => check(String(k.uid), k)}>{t("IP 확인")}</Button>
						</div>
					</FormField>
					{@render checkLine(String(k.uid))}
				</li>
			{/each}
		</ul>
	{:else if form.authRequired}
		<p class="hint note">{t("저장된 API 키가 없습니다. 키를 추가하세요.")}</p>
	{/if}
	<Button variant="dashed" disabled={busy || form.keys.length >= 20} onclick={add}><Icon name="plus" /> {t("API 키 추가")}</Button>
</section>

<style>
	.fsec {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.note {
		margin: 0;
	}
	.inline {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.inline .field {
		flex: 1;
		min-width: 0;
	}
	.check {
		margin: 0;
		line-height: 16px; /* whole-pixel line under a field */
	}
	.check.ok {
		color: var(--ok);
	}
	.check.bad {
		color: var(--danger);
	}
	.keys {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.key {
		display: flex;
		flex-direction: column;
		gap: 12px;
		padding: 12px;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: var(--bg-elev);
	}
	.head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		min-width: 0;
	}
	.title {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px 8px;
		min-width: 0;
	}
	.identity {
		display: flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
		max-width: 100%;
		font-size: var(--fs-sm);
		line-height: 20px;
		font-weight: 600;
		color: var(--text);
	}
	.kic {
		display: inline-flex;
		align-items: center;
		color: var(--text-faint);
	}
	.kic :global(svg) {
		width: 16px;
		height: 16px;
	}
	.name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.hint-text {
		white-space: nowrap;
		font-weight: 400;
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-faint);
	}
	.manage {
		flex: none;
		display: inline-flex;
		align-items: center;
		gap: 4px;
		margin-right: -8px; /* the last 32px button's 16px glyph lands on the card's 12px right line */
	}
	.grid {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 12px;
	}
	@media (max-width: 640px) {
		.grid {
			grid-template-columns: 1fr;
		}
	}
</style>
