<script lang="ts">
	import Button from "../ui/Button.svelte";
	import { onDestroy } from "svelte";
	import { t } from "../../lib/i18n";
	import { Api, errorText, normalizeUrl, serverAddress } from "../../lib/api";
	import { app } from "../../lib/store.svelte";
	import { buildPairingLink, isLoopbackUrl, isPlainHttpOnOpenNetwork } from "../../lib/pairing";
	import { copyText } from "../../lib/clipboard";
	import QrCode from "./QrCode.svelte";
	import FormField from "../ui/FormField.svelte";
	import Icon from "../ui/Icon.svelte";
	import Notice from "../ui/Notice.svelte";

	let { serverId }: { serverId: string } = $props();
	const server = $derived(app.servers.find((s) => s.id === serverId));

	/** The address the phone should use. Starts as the one this PC uses; editable because a PC often reaches the server as localhost. */
	// svelte-ignore state_referenced_locally
	let address = $state(server?.baseUrl ?? "");
	let link = $state("");
	let expiresAt = $state(0);
	let now = $state(Date.now());
	let error = $state("");
	let busy = $state(false);
	let copied = $state(false);
	/**
	 * A copied link has left this window: it is pasted somewhere else (another server or program that pairs with this one, a chat), often after
	 * this panel is closed. Closing must not void it; it still expires two minutes after it was made and works once.
	 */
	let handedOut = $state(false);

	const left = $derived(Math.max(0, Math.ceil((expiresAt - now) / 1000)));
	const expired = $derived(!!link && left === 0);
	const loopback = $derived(isLoopbackUrl(normalizeUrl(address)));
	const clock = setInterval(() => (now = Date.now()), 500);
	let issued = 0;

	async function create() {
		if (!server || busy) return;
		if (!serverAddress(address)) {
			error = t("잘못된 서버 주소");
			return;
		}
		const destination = normalizeUrl(address);
		busy = true;
		error = "";
		const mine = ++issued;
		try {
			const made = await new Api({ baseUrl: server.baseUrl, token: server.token }).createPairing();
			if (mine !== issued) return;
			link = buildPairingLink(destination, made.code, app.serverLabel(server));
			handedOut = false;
			expiresAt = made.expiresAt;
			now = Date.now();
		} catch (e) {
			error = errorText(e);
			link = "";
		} finally {
			busy = false;
		}
	}

	/** A code on screen is a key to the server: drop it when the panel goes away or the address changes. */
	function revoke() {
		issued++;
		if (link && server) void new Api({ baseUrl: server.baseUrl, token: server.token }).revokePairing().catch(() => {});
		link = "";
		handedOut = false;
	}
	onDestroy(() => {
		clearInterval(clock);
		if (handedOut) issued++;
		else revoke();
	});

	/** A code was made for one address: editing the address drops it, so the QR on screen never points somewhere else. */
	function addressChanged() {
		error = "";
		if (link || busy) revoke();
	}

	// refresh by itself so the QR on screen is always one that still works
	$effect(() => {
		if (expired && !busy) void create();
	});

	async function copy() {
		if (!link) return;
		copied = await copyText(link);
		if (copied) handedOut = true;
		setTimeout(() => (copied = false), 1600);
	}
</script>

<div class="pair">
	<p class="lead">{t("폰에서 앱을 열고 이 QR을 카메라로 스캔하면 서버가 바로 등록됩니다.")}</p>

	<FormField label={t("폰이 접속할 주소")}>
		<input class="field mono" bind:value={address} readonly={busy} oninput={addressChanged} inputmode="url" autocapitalize="off" autocomplete="off" spellcheck="false" placeholder="http://100.x.x.x:8787" />
	</FormField>
	{#if loopback}
		<Notice tone="warn">{t("localhost 주소는 폰에서 이 PC가 아니라 폰 자신을 가리킵니다. Tailscale 주소나 PC의 LAN 주소로 바꿔 주세요.")}</Notice>
	{:else if isPlainHttpOnOpenNetwork(address)}
		<Notice tone="warn">{t("암호화되지 않은 http 주소입니다. Tailscale 주소나 https를 권장합니다.")}</Notice>
	{/if}

	{#if link && !expired}
		<div class="code">
			<QrCode value={link} />
			<div class="timer" class:low={left <= 20}>
				<span class="bar"><span style:transform="scaleX({left / 120})"></span></span>
				<span class="num">{t("{n}초 남음", { n: left })}</span>
			</div>
		</div>
		<div class="row">
			<Button onclick={copy}><Icon name={copied ? "check" : "copy"} /> {copied ? t("복사됨") : t("링크 복사")}</Button>
			<Button variant="ghost" onclick={create} disabled={busy}>{t("새 QR")}</Button>
		</div>
	{:else}
		<Button variant="primary" class="make" onclick={create} {busy} disabled={!address.trim()}>
			{busy ? t("만드는 중…") : t("QR 만들기")}
		</Button>
	{/if}

	{#if error}<Notice tone="warn">{error}</Notice>{/if}

	<p class="hint">{t("한 번만, 2분 안에 쓸 수 있는 코드입니다. 접근 토큰은 들어 있지 않습니다.")}</p>
	{#if handedOut}<p class="hint">{t("복사한 링크는 이 창을 닫아도 2분 동안 쓸 수 있습니다.")}</p>{/if}
</div>

<style>
	.pair {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.lead {
		margin: 0;
		font-size: var(--fs-sm);
		line-height: 1.55;
		color: var(--text-dim);
		word-break: keep-all;
	}
	.code {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 12px;
		padding: 16px;
		border: 1px solid var(--border);
		border-radius: var(--radius-panel);
		background: var(--bg-elev, transparent);
	}
	.timer {
		display: flex;
		align-items: center;
		gap: 8px;
		width: 232px;
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-dim);
	}
	.timer.low {
		color: var(--warn);
	}
	.bar {
		flex: 1;
		height: 4px;
		border-radius: 2px;
		background: var(--border);
		overflow: hidden;
	}
	.bar > span {
		display: block;
		height: 100%;
		background: currentColor;
		transform-origin: left center;
		transition: transform var(--motion-slow) linear;
	}
	.num {
		font-variant-numeric: tabular-nums;
		min-width: 56px;
		text-align: right;
	}
	.row {
		display: flex;
		gap: 8px;
		justify-content: center;
	}
	.row :global(svg) {
		width: 16px;
		height: 16px;
		stroke-width: 1.9;
	}
	.pair :global(.btn.make) {
		align-self: center;
		height: 44px;
		padding: 0 28px;
	}
	.hint {
		margin: 0;
		line-height: 1.5;
		word-break: keep-all;
	}
</style>
