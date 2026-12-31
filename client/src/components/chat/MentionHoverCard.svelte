<script lang="ts">
	import { activityOf, ACTIVITY_LABEL, ACTIVITY_TONE } from "../../lib/activity";
	import { portal } from "../../lib/dialog";
	import { t } from "../../lib/i18n";
	import { panesOf } from "../../lib/layout";
	import { hideMentionHover, mentionHover } from "../../lib/mention-hover.svelte";
	import { modelDisplayName } from "../../lib/model-name";
	import { surfaceIn, surfaceOut } from "../../lib/motion";
	import { workDir } from "../../lib/nav";
	import { sessionTitle } from "../../lib/session-title";
	import { app } from "../../lib/store.svelte";
	import { isMac } from "../../lib/keys";
	import AgentBadge from "../shell/AgentBadge.svelte";
	import Icon from "../ui/Icon.svelte";

	let cardHeight = $state(0);
	const CARD_W = 360;
	const GAP = 8;

	const active = $derived(mentionHover.active);
	const snippet = $derived(mentionHover.snippet);

	const sessionInfo = $derived.by(() => {
		if (!active || active.target.kind !== "session") return null;
		const serverId = active.target.server ?? app.serverId;
		if (!serverId) return null;
		const link = app.links[serverId];
		const s = app.sessionAny(active.target.id, serverId);
		if (!s) return null;
		const activity = !s.closed && link ? activityOf(link.data, s.id, serverId) : "idle";
		const dir = workDir(s);
		const branch = link?.repos[dir]?.branch ?? null;
		const dirShort = dir.split(/[\\/]/).slice(-2).join("/");
		const model = modelDisplayName(link?.models ?? [], s.provider, s.model);
		const isRemote = serverId !== app.serverId;
		const srv = isRemote ? app.servers.find((x) => x.id === serverId) : undefined;
		const serverName = srv ? app.serverLabel(srv) : isRemote ? serverId : "";
		return { s, serverId, activity, dirShort, branch, model, isRemote, serverName };
	});

	const groupInfo = $derived.by(() => {
		if (!active || active.target.kind !== "group") return null;
		const g = app.groups.find((x) => x.id === active.target.id);
		if (!g) return null;
		const link = app.link;
		const members = panesOf(g.layout)
			.map((id) => link?.sessionById.get(id))
			.filter((s): s is NonNullable<typeof s> => !!s)
			.map((s) => ({
				id: s.id,
				name: s.name ? `@${s.name}` : sessionTitle(s.title),
				activity: link ? activityOf(link.data, s.id) : "idle",
			}));
		return { g, members };
	});

	const mod = isMac ? "⌘" : "Ctrl";

	const pos = $derived.by(() => {
		if (!active || typeof window === "undefined") return { left: 0, top: 0 };
		const r = active.rect;
		// The anchor is in viewport pixels. The card, including async snippet changes, is in CSS zoom units.
		const zoom = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-zoom")) || 1;
		const vw = window.innerWidth / zoom;
		const vh = window.innerHeight / zoom;
		const left = Math.max(GAP, Math.min(r.left / zoom, vw - CARD_W - GAP));
		const below = r.bottom / zoom + GAP;
		const above = r.top / zoom - GAP - cardHeight;
		const bottomLimit = vh - GAP - cardHeight;
		const top = below <= bottomLimit ? below : Math.max(GAP, above >= GAP ? above : bottomLimit);
		return { left, top };
	});

	const bodyText = $derived.by(() => {
		if (!sessionInfo) return "";
		return sessionInfo.s.purpose?.trim() || snippet;
	});

	$effect(() => {
		if (!app.prefs.mentionHover && active) hideMentionHover();
	});

	$effect(() => {
		if (!active) return;
		const dismiss = () => hideMentionHover();
		const onScroll = (e: Event) => {
			const target = e.target;
			const host = mentionHover.anchor;
			if (
				!host?.isConnected ||
				target === document ||
				target === document.documentElement ||
				target === document.body ||
				(target instanceof Node && target.contains(host))
			) {
				hideMentionHover();
			}
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Control" || e.key === "Meta" || e.key === "Alt" || e.key === "Shift") return;
			hideMentionHover();
		};
		window.addEventListener("scroll", onScroll, true);
		window.addEventListener("mousedown", dismiss, true);
		window.addEventListener("keydown", onKey, true);
		window.addEventListener("blur", dismiss);
		window.addEventListener("resize", dismiss);
		return () => {
			window.removeEventListener("scroll", onScroll, true);
			window.removeEventListener("mousedown", dismiss, true);
			window.removeEventListener("keydown", onKey, true);
			window.removeEventListener("blur", dismiss);
			window.removeEventListener("resize", dismiss);
		};
	});
</script>

{#if active && app.prefs.mentionHover && (sessionInfo || groupInfo)}
	<div
		class="mhover"
		bind:offsetHeight={cardHeight}
		style:width="{CARD_W}px"
		use:portal
		style:left="{pos.left}px"
		style:top="{pos.top}px"
		in:surfaceIn
		out:surfaceOut
		role="tooltip"
	>
		{#if sessionInfo}
			{@const { s, serverId, activity, dirShort, branch, model, isRemote, serverName } = sessionInfo}
			<div class="head">
				<span class="badge"><AgentBadge id={s.id} server={serverId} state={activity} size={18} /></span>
				<span class="title">{sessionTitle(s.title)}</span>
				{#if s.closed}
					<span class="pill closed">{t("닫힘")}</span>
				{:else if activity !== "idle"}
					<span class="pill {ACTIVITY_TONE[activity]}">{ACTIVITY_LABEL[activity]}</span>
				{/if}
			</div>
			<div class="meta mono">
				{#if s.name || isRemote}
					<div class="identity">
						{#if s.name}<span class="handle">@{s.name}</span>{/if}
						{#if isRemote}<span class="srv"><Icon name="server" />{serverName}</span>{/if}
					</div>
				{/if}
				{#if dirShort || model}
					<span class="context">{[dirShort, branch && `(${branch})`, model].filter(Boolean).join(" · ")}</span>
				{/if}
			</div>
			{#if bodyText}
				<p class="body">{bodyText}</p>
			{/if}
			<div class="hint">
				{#if s.closed}
					{t("클릭: 기록 보기 · {mod}+클릭: 다시 열기 · 우클릭: 메뉴", { mod })}
				{:else if app.prefs.mentionClick === "open"}
					{t("클릭: 이동 · {mod}+클릭: 미리 보기 · 우클릭: 메뉴", { mod })}
				{:else}
					{t("클릭: 미리 보기 · {mod}+클릭: 이동 · 우클릭: 메뉴", { mod })}
				{/if}
			</div>
		{:else if groupInfo}
			<div class="head">
				<span class="badge"><Icon name="group" /></span>
				<span class="title">{groupInfo.g.name}</span>
				<span class="pill closed">{t("대화 {n}개", { n: groupInfo.members.length })}</span>
			</div>
			{#if groupInfo.members.length}
				<div class="members">
					{#each groupInfo.members.slice(0, 6) as m (m.id)}
						<span class="member">
							{#if m.activity !== "idle"}<span class="dot {ACTIVITY_TONE[m.activity]}" role="img" aria-label={ACTIVITY_LABEL[m.activity]}></span>{/if}
							<span>{m.name}</span>
						</span>
					{/each}
				</div>
			{/if}
			<div class="hint">{t("클릭: 그룹 열기 · 우클릭: 메뉴")}</div>
		{/if}
	</div>
{/if}

<style>
	.mhover {
		position: fixed;
		z-index: var(--z-tooltip);
		max-height: calc(var(--dvh) - 16px);
		overflow: hidden;
		max-width: calc(var(--vw) - 16px);
		padding: 12px;
		border-radius: var(--radius);
		background: var(--bg-elev);
		border: 1px solid var(--border);
		box-shadow: var(--shadow-overlay);
		pointer-events: none;
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.head {
		display: flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
	}
	.badge {
		flex: none;
		display: inline-grid;
		place-items: center;
		width: 20px;
		height: 20px;
		color: var(--text-dim);
	}
	.title {
		flex: 1;
		min-width: 0;
		font-size: var(--fs-sm);
		font-weight: 600;
		line-height: 20px;
		color: var(--text);
		display: -webkit-box;
		-webkit-box-orient: vertical;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		overflow: hidden;
		overflow-wrap: anywhere;
	}
	.pill {
		flex: none;
		padding: 0 8px;
		border-radius: var(--radius-pill);
		font-size: var(--fs-2xs);
		font-weight: 600;
		line-height: 18px;
	}
	.pill.working {
		color: var(--working);
		background: var(--working-soft);
	}
	.pill.warn {
		color: var(--warn);
		background: var(--warn-soft);
	}
	.pill.ok {
		color: var(--ok);
		background: var(--ok-soft);
	}
	.pill.danger {
		color: var(--danger);
		background: var(--danger-soft);
	}
	.pill.closed {
		color: var(--text-dim);
		background: var(--bg-hover);
	}
	.meta {
		display: grid;
		gap: 4px;
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-dim);
		overflow-wrap: anywhere;
	}
	.identity {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 4px 12px;
	}
	.handle { color: var(--peer); font-weight: 600; }
	.context {
		display: -webkit-box;
		-webkit-box-orient: vertical;
		-webkit-line-clamp: 3;
		line-clamp: 3;
		overflow: hidden;
	}
	.srv {
		font-family: var(--font);
		font-size: var(--fs-2xs);
		display: inline-flex;
		align-items: center;
		gap: 4px;
	}
	.srv :global(.ic) {
		font-size: 12px;
	}
	.body {
		margin: 0;
		font-size: var(--fs-xs);
		line-height: 18px;
		color: var(--text-dim);
		display: -webkit-box;
		line-clamp: 2;
		-webkit-line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
		word-break: break-word;
	}
	.members {
		display: flex;
		flex-wrap: wrap;
		gap: 4px 8px;
		font-size: var(--fs-xs);
		line-height: 18px;
		color: var(--text-dim);
	}
	.member {
		overflow-wrap: anywhere;
		display: inline-flex;
		align-items: center;
		gap: 4px;
	}
	.dot {
		width: 6px;
		height: 6px;
		border-radius: var(--radius-pill);
		flex: none;
	}
	.dot.working { background: var(--working); }
	.dot.warn { background: var(--warn); }
	.dot.ok { background: var(--ok); }
	.dot.danger { background: var(--danger); }
	.hint {
		font-size: var(--fs-2xs);
		line-height: 16px;
		color: var(--text-faint);
		border-top: 1px solid var(--border);
		padding-top: 8px;
	}
</style>
