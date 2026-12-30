<script lang="ts">
	import EmptyState from "../ui/EmptyState.svelte";
	import Button from "../ui/Button.svelte";
	import Notice from "../ui/Notice.svelte";
	import { reflow, rowIn, rowOut } from "../../lib/motion";
	import Badge from "../ui/Badge.svelte";
	import ConfirmButton from "../ui/ConfirmButton.svelte";
	import { onDestroy, onMount } from "svelte";
	import { t } from "../../lib/i18n";
	import { livePast } from "../../lib/minute-clock.svelte";
	import { Api, errorText } from "../../lib/api";
	import { app } from "../../lib/store.svelte";
	import { notifications } from "../../lib/notifications";
	import type { NotificationDevice } from "../../lib/notification-contract";
	import Icon from "../ui/Icon.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import ExtrasIntro from "../ui/ExtrasIntro.svelte";
	import PairPanel from "./PairPanel.svelte";
	import { buildPairingLink, isLoopbackUrl } from "../../lib/pairing";
	import { copyText } from "../../lib/clipboard";

	let { serverId }: { serverId: string } = $props();
	const server = $derived(app.servers.find((s) => s.id === serverId));

	let devices = $state<NotificationDevice[] | null>(null);
	/** Tokens issued by QR pairing. null = not shown: this window connects with a paired device's own token, which may not manage them. */
	let paired = $state<{ id: string; name: string; createdAt: number; lastUsedAt: number | null }[] | null>(null);
	/** Days without a connection after which the server revokes a paired device by itself; 0 = it never does. */
	let idleDays = $state(0);
	let revoking = $state<string | null>(null);
	let error = $state("");
	let busy = $state<string | null>(null);
	/** The QR is a key to the server: its code is only made while this is open, and dropped when it closes. */
	let adding = $state(false);
	let sharing = $state(false);

	const api = () => (server ? new Api({ baseUrl: server.baseUrl, token: server.token }) : null);

	async function load() {
		const a = api();
		if (!a) return;
		try {
			devices = (await a.notificationDevices()).devices;
			error = "";
		} catch (e) {
			error = errorText(e);
		}
		try {
			const listed = await a.deviceTokens();
			paired = listed.tokens;
			idleDays = listed.idleDays ?? 0; // absent on a server from before devices expired
		} catch {
			paired = null; // a paired device's token cannot manage tokens: nothing to show here
		}
	}

	const refresh = setInterval(() => void load(), 10_000);
	onMount(() => void load());
	onDestroy(() => {
		clearInterval(refresh);
	});

	/** Behind a ConfirmButton (two taps): removing a device cannot be undone from here. */
	async function remove(d: NotificationDevice) {
		if (busy) return;
		const a = api();
		if (!a) return;
		busy = d.id;
		try {
			await a.removeNotificationDevice(d.id);
			devices = (devices ?? []).filter((x) => x.id !== d.id);
			app.toast(t("기기를 해지했습니다"), "ok");
		} catch (e) {
			error = errorText(e);
		} finally {
			busy = null;
		}
	}

	/** Same two-tap ConfirmButton as removing a device: it cuts the phone off. */
	async function revoke(id: string) {
		if (revoking) return;
		const a = api();
		if (!a) return;
		revoking = id;
		try {
			await a.revokeDeviceToken(id);
			paired = (paired ?? []).filter((x) => x.id !== id);
			app.toast(t("기기의 접속 권한을 취소했습니다"), "ok");
		} catch (e) {
			error = errorText(e);
		} finally {
			revoking = null;
		}
	}

	/**
	 * One click, no QR: a fresh one-time code as a link, straight to the clipboard, for pasting into another
	 * server or program that pairs with this one, or a phone. Nothing is shown, so nothing is revoked on leaving; the server still voids it after two
	 * minutes or one use. An address only this PC can reach (localhost) is useless elsewhere: the QR panel lets you fix it.
	 */
	async function shareLink() {
		const a = api();
		if (!a || !server || sharing) return;
		const base = server.baseUrl.trim().replace(/\/+$/, "");
		if (isLoopbackUrl(base)) {
			adding = true;
			app.toast(t("이 PC는 localhost로 접속 중이라 다른 기기가 쓸 수 없습니다. 아래에서 주소를 바꿔 QR이나 링크를 만드세요."), "info");
			return;
		}
		sharing = true;
		try {
			const made = await a.createPairing();
			const ok = await copyText(buildPairingLink(base, made.code, app.serverLabel(server)));
			if (ok) app.toast(t("연결 링크를 복사했습니다. 2분 안에 한 번 쓸 수 있습니다."), "ok");
			else error = t("클립보드에 복사하지 못했습니다. [폰 추가]에서 QR을 쓰세요.");
		} catch (e) {
			error = errorText(e);
		} finally {
			sharing = false;
		}
	}

	async function copyDeviceId(id: string) {
		const ok = await copyText(id);
		app.toast(ok ? t("복사됨") : t("복사하지 못했습니다"), ok ? "ok" : "error");
	}

	const platformName = (p: NotificationDevice["platform"]) =>
		p === "android" ? "Android" : p === "ios" ? "iOS" : p === "web" ? t("웹 브라우저") : t("데스크톱 앱");
	const icon = (d: NotificationDevice): "phone" | "monitor" => {
		if (d.os && /^(macOS|Windows|Linux)\b/i.test(d.os)) return "monitor";
		return d.platform === "android" || d.platform === "ios" ? "phone" : "monitor";
	};

	/** This window reports to every saved server under one id, so its row is "this device" on any server tab. */
	const mine = (d: NotificationDevice) => d.id === notifications.id;

	/**
	 * A reinstall or app update registers the same phone again under a new id, so the old row lingers.
	 * Show one row per physical device (same platform + name + OS): this window's own, else the live one, else the most recently seen.
	 */
	const shown = $derived.by(() => {
		const best = new Map<string, NotificationDevice>();
		const rank = (d: NotificationDevice) => (mine(d) ? 2 : d.live ? 1 : 0);
		for (const d of devices ?? []) {
			const key = d.name ? `${d.platform}|${d.name}|${d.os ?? ""}` : d.id;
			const cur = best.get(key);
			if (!cur || rank(d) > rank(cur) || (rank(d) === rank(cur) && (d.lastSeen ?? 0) > (cur.lastSeen ?? 0))) best.set(key, d);
		}
		const keep = new Set([...best.values()].map((d) => d.id));
		// this window first, then the ones that are connected
		return (devices ?? []).filter((d) => keep.has(d.id)).sort((a, b) => rank(b) - rank(a));
	});
</script>

<div class="devices">
	<ExtrasIntro what={t("이 서버에 접속한 기기입니다.")} how={t("해지해도 다시 접속할 수 있으니, 완전히 막으려면 서버 토큰을 바꾸세요.")} />
	{#if error}<Notice tone="danger">{error}</Notice>{/if}
	{#if devices === null && !error}
		<EmptyState loading tone="plain" as="p" />
	{:else if devices && devices.length === 0}
		<EmptyState as="p" compact>{t("연결된 기기가 없습니다")}</EmptyState>
	{:else if devices}
		<ul>
			{#each shown as d (d.id)}
				{@const platform = [d.os ?? platformName(d.platform), d.app].filter(Boolean).join(" · ")}
				<li class:live={d.live} animate:reflow in:rowIn out:rowOut>
					<span class="kind" class:on={d.live} role="img" aria-label={d.live ? t("연결됨") : t("연결 끊김")} data-tip={d.live ? t("연결됨") : t("연결 끊김")}><Icon name={icon(d)} /></span>
					<div class="meta">
						<span class="name">
							<span class="nm">{d.name ?? platformName(d.platform)}</span>
							{#if mine(d)}<Badge variant="outline" size="sm">{t("이 기기")}</Badge>{/if}
						</span>
						<span class="sub facts-row">
							{#if platform && platform !== (d.name ?? platformName(d.platform))}<span>{platform}</span>{/if}
							<span>{[
								d.live ? t("접속 중") : d.lastSeen ? t("마지막 접속 {ago}", { ago: livePast(d.lastSeen) }) : t("기록 없음"),
								d.push ? t("모바일 푸시") : "",
								d.enabled ? "" : t("알림 꺼짐"),
							].filter(Boolean).join(" · ")}</span>
						</span>
					</div>
					<ConfirmButton size="sm" confirmLabel={t("정말 해지")} disabled={busy === d.id} onconfirm={() => remove(d)}>{t("해지")}</ConfirmButton>
				</li>
			{/each}
		</ul>
	{/if}

	<p class="hint">{t("연결한 기기에서 서버의 파일을 읽고 명령을 실행할 수 있습니다. 신뢰하는 기기만 연결하세요.")}</p>
	<!-- the dashed "add" slots every list ends with; the QR panel opens in their place, in a card with its own close -->
	{#if adding}
		<section class="addbody" aria-label={t("폰 추가")}>
			<div class="addhead">
				<h4 class="section-label">{t("폰 추가")}</h4>
				<IconButton icon="x" size="sm" label={t("닫기")} tip class="addclose" onclick={() => (adding = false)} />
			</div>
			{#key serverId}<PairPanel {serverId} />{/key}
		</section>
	{:else}
		<div class="adds">
			<Button variant="dashed" aria-expanded={false} onclick={() => (adding = true)}><Icon name="plus" /> {t("폰 추가")}</Button>
			{#if paired !== null}<Button variant="dashed" onclick={shareLink} disabled={sharing}><Icon name="copy" /> {t("연결 링크 복사")}</Button>{/if}
		</div>
	{/if}

	{#if paired && paired.length}
		<div class="paired set-group">
			<h4 class="section-label">{t("QR로 연결한 기기")}</h4>
			<p class="hint">{t("기기마다 따로 발급된 접속 권한입니다. 취소하면 그 기기만 즉시 접속이 끊기고, 다른 기기와 서버 토큰은 그대로입니다.")}{#if idleDays > 0}{" "}{t("{n}일 동안 접속하지 않은 기기는 자동으로 취소됩니다.", { n: idleDays })}{/if}</p>
			<ul>
				{#each paired as p (p.id)}
					<li animate:reflow in:rowIn out:rowOut>
						<span class="kind"><Icon name="phone" /></span>
						<div class="meta inline">
							<span class="name">{p.name}</span>
							<span class="sub">{p.lastUsedAt ? t("마지막 사용 {ago}", { ago: livePast(p.lastUsedAt) }) : t("아직 사용하지 않음")}</span>
						</div>
						<IconButton icon="copy" size="sm" label={t("기기 ID 복사")} tip onclick={() => copyDeviceId(p.id)} />
						<ConfirmButton size="sm" confirmLabel={t("정말 취소")} disabled={revoking === p.id} onconfirm={() => revoke(p.id)}>{t("접속 취소")}</ConfirmButton>
					</li>
				{/each}
			</ul>
		</div>
	{/if}
</div>

<style>
	.paired {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.paired h4 {
		margin: 0;
	}
	/* borderless page-tinted surface inside .set-group (no box-in-box, matching ListItem) */
	.paired ul {
		border: 0;
		border-radius: var(--radius-sm);
		background: var(--item-bg, var(--bg));
	}
	.adds {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.adds > :global(.btn) {
		flex: 1 1 140px;
		min-width: min-content;
	}
	/* the QR panel takes the slots' place as a card of the list's own frame */
	.addbody {
		display: flex;
		flex-direction: column;
		gap: 8px;
		padding: 12px 16px;
		border: 1px solid var(--border);
		border-radius: var(--radius-panel);
	}
	.addhead {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
	}
	.addhead :global(.iconbtn.addclose) {
		margin-right: -8px; /* the 32px box's 16px glyph lands on .addbody's 16px right edge */
	}
	.addhead h4 {
		margin: 0;
	}
	.devices {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.hint {
		margin: 0;
	}
	ul {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		border: 1px solid var(--border);
		border-radius: var(--radius-panel);
		overflow: hidden;
	}
	li {
		display: flex;
		align-items: center;
		gap: 12px;
		padding: 8px 12px;
	}
	li + li {
		border-top: 1px solid var(--border);
	}
	.kind {
		flex: none;
		display: inline-flex;
		color: var(--text-faint);
		opacity: 0.6;
	}
	.kind.on {
		color: var(--ok);
		opacity: 1;
	}
	.kind :global(svg) {
		width: 20px;
		height: 20px;
		stroke-width: 1.8;
	}
	.meta {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 4px;
	}
	/* a paired phone has only a name and one short fact: one line, wrapping only when narrow */
	.meta.inline {
		flex-direction: row;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 0 8px;
	}
	.name {
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: var(--fs-md);
		font-weight: 600;
		line-height: 20px;
		min-width: 0;
		white-space: nowrap;
	}
	/* only the name ellipsizes; the "이 기기" badge beside it stays whole */
	.nm { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
	.facts-row { display: flex; flex-wrap: wrap; gap: 0 12px; overflow-wrap: anywhere; text-wrap: pretty; }
	.inline .sub { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.sub {
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-faint);
	}
</style>
