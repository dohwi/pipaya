<script lang="ts">
	import { sessionTitle } from "../../lib/session-title";
	import EmptyState from "../ui/EmptyState.svelte";
	import SearchField from "../ui/SearchField.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import { chatSearchMatches } from "../../lib/chat-search";
	import { previewOfStored } from "../../lib/tab-overview";
	import Button from "../ui/Button.svelte";
	import { onMount } from "svelte";
	import { isPhone } from "../../lib/motion";
	import { relativeToRoot } from "../../lib/workdir-path";
	import { workDir } from "../../lib/nav";
	import ConfirmButton from "../ui/ConfirmButton.svelte";
	import { t } from "../../lib/i18n";
	import { Api, ApiError, errorText } from "../../lib/api";
	import { app } from "../../lib/store.svelte";
	import { fullTime, tilde } from "../../lib/format";
	import { livePast } from "../../lib/minute-clock.svelte";
	import { tailKeepLast } from "../../lib/fit-text";
	import type { Toast } from "../../lib/feedback.svelte";
	import type { Session } from "../../lib/types";
	import Handle from "../ui/Handle.svelte";
	import { peerLabel } from "../../lib/peers";
	import Icon from "../ui/Icon.svelte";
	import Notice from "../ui/Notice.svelte";
	import { collapseIn, collapseOut, reflow, rowIn, rowOut } from "../../lib/motion";

	let {
		serverId,
		cwd,
		count = $bindable(null),
		reload = $bindable(),
		busy = $bindable(false),
	}: {
		serverId: string;
		cwd?: string;
		/** how many chats are listed (null until loaded): the dialog shows it next to its title */
		count?: number | null;
		/** reloads the list: the dialog's refresh button calls it */
		reload?: () => void;
		busy?: boolean;
	} = $props();
	const server = $derived(app.servers.find((s) => s.id === serverId));
	const api = $derived(server ? new Api({ baseUrl: server.baseUrl, token: server.token }) : null);


	let sessions = $state<Session[] | null>(null);
	let home = $state<string | null>(null);
	let error = $state("");
	let loading = $state(true);
	let loadSeq = 0;
	let picked = $state<Record<string, boolean>>({});
	let query = $state("");
	let expanded = $state<string | null>(null);
	let previews = $state<Record<string, { text?: string; error?: string }>>({});
	const ctrl = new AbortController();
	const waiting = new Set<string>();
	const pending = new Set<string>();
	$effect(() => () => ctrl.abort());

	// Closed history can be large. Only queue visible rows, sharing the read with the expanded view.
	function drain() {
		if (!api || ctrl.signal.aborted) return;
		for (const id of waiting) {
			if (pending.size >= 3) break;
			waiting.delete(id);
			if (pending.has(id) || previews[id]) continue;
			pending.add(id);
			api.recentMessages(id, 6, ctrl.signal)
				.then((items) => { previews[id] = { text: previewOfStored(items)?.text }; })
				.catch((e) => { if (!ctrl.signal.aborted) previews[id] = { error: errorText(e) }; })
				.finally(() => { pending.delete(id); drain(); });
		}
	}

	function observeRow(node: HTMLElement, id: string) {
		const observer = new IntersectionObserver(([entry]) => {
			if (entry?.isIntersecting) {
				waiting.add(id);
				drain();
			} else waiting.delete(id);
		});
		observer.observe(node);
		return { destroy() { observer.disconnect(); waiting.delete(id); } };
	}

	function peek(id: string) {
		expanded = expanded === id ? null : id;
		if (expanded && previews[id]?.error) {
			delete previews[id];
			waiting.add(id);
			drain();
		}
	}

	async function open(id: string) {
		busy = true;
		try {
			if (await app.resume(id, serverId)) {
				app.sessionsDialog = null;
				app.sessionsFilter = null;
			}
		} finally { busy = false; }
	}

	let folded = $state<Record<string, boolean>>({});

	async function load() {
		if (!api) { loading = false; return; }
		const seq = ++loadSeq;
		loading = true;
		error = "";
		try {
			const [list, ws] = await Promise.all([api.allSessions(true), api.workspace().catch(() => null)]);
			if (seq !== loadSeq) return;
			sessions = list;
			home = ws?.home ?? null;
			const alive = new Set(list.map((s) => s.id));
			picked = Object.fromEntries(Object.entries(picked).filter(([id]) => alive.has(id)));
		} catch (e) {
			if (seq === loadSeq) error = errorText(e);
		} finally {
			if (seq === loadSeq) loading = false;
		}
	}
	onMount(() => {
		const link = app.links[serverId];
		if (link?.data.closedSessions.length) sessions = [...link.data.closedSessions];
		home = link?.workspace?.home ?? null;
		void load();
		return () => { loadSeq++; };
	});
	reload = () => void load();
	$effect(() => {
		count = sessions ? groups.reduce((n, g) => n + g.list.length, 0) : null;
	});

	/** A folder shows as `~/work/x` when it is under the server user's home. */
	const label = (cwd: string): string => tilde(cwd, home);
	// A shared workspace prefix is noise; external folders still show their own path.
	function folderHeading(path: string) {
		const relative = relativeToRoot(path, app.links[serverId]?.workspace?.root);
		return relative && relative !== "." && relative !== path ? relative : label(path);
	}

	const openSessions = $derived(app.links[serverId]?.data.sessions ?? []);
	/** Ids of chats currently open in the link: if a closed chat is reopened elsewhere while this dialog is open, drop it immediately so it cannot be deleted here. */
	const openIds = $derived(new Set(openSessions.map((s) => s.id)));

	const groups = $derived.by(() => {
		const map = new Map<string, Session[]>();
		for (const s of sessions ?? []) {
			if (openIds.has(s.id)) continue;
			if (cwd !== undefined && s.cwd !== cwd) continue;
			if (!chatSearchMatches(query, s.title, s.name && `@${s.name}`, s.purpose, s.cwd, workDir(s), s.model, app.projectNameOfFolder(serverId, s.cwd))) continue;
			const list = map.get(s.cwd);
			if (list) list.push(s);
			else map.set(s.cwd, [s]);
		}
		return [...map.entries()]
			.map(([cwd, list]) => {
				list.sort((a, b) => b.updatedAt - a.updatedAt);
				return { cwd, list, updatedAt: list[0]?.updatedAt ?? 0 };
			})
			.sort((a, b) => b.updatedAt - a.updatedAt);
	});
	function quickOpen(e: KeyboardEvent) {
		if (e.key !== "Enter" || busy || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
		const first = groups[0]?.list[0];
		if (first) { e.preventDefault(); void open(first.id); }
	}

	/** Names the open chats in the link answer to. A closed chat keeps its name now, but one closed before that may share it with an
	   open chat that took it meanwhile: that closed chat shows no handle, so the dialog never lists one `@name` twice. */
	const openNames = $derived(new Set(openSessions.filter((s) => s.name).map((s) => s.name.toLowerCase())));
	const handleOf = (s: Session) => (openNames.has(s.name.toLowerCase()) ? undefined : peerLabel(s));
	const nIn = (list: Session[]) => list.filter((s) => picked[s.id]).length;

	const allIn = (list: Session[]) => list.length > 0 && list.every((s) => picked[s.id]);
	const someIn = (list: Session[]) => list.some((s) => picked[s.id]) && !allIn(list);
	function toggleGroup(list: Session[]) {
		const on = !allIn(list);
		const next = { ...picked };
		for (const s of list) {
			if (on) next[s.id] = true;
			else delete next[s.id];
		}
		picked = next;
	}
	function toggleOne(id: string) {
		const next = { ...picked };
		if (next[id]) delete next[id];
		else next[id] = true;
		picked = next;
	}
	const selectedIds = (list: Session[]) => list.filter((s) => picked[s.id] && !openIds.has(s.id)).map((s) => s.id);
	async function bulk(
		ids: string[],
		act: (ids: string[]) => Promise<string | { text: string; tone: "ok" | "warn"; action?: Toast["action"] } | void>,
	) {
		if (!api || !ids.length) return;
		busy = true;
		error = "";
		try {
			const result = await act(ids);
			if (typeof result === "string") app.toast(result, "ok");
			else if (result) app.toast(result.text, result.tone, undefined, result.action);
			const next = { ...picked };
			for (const id of ids) delete next[id];
			picked = next;
			await load();
		} catch (e) {
			if (e instanceof ApiError && e.status === 0) void app.links[serverId]?.probe();
			const err = errorText(e);
			await load();
			error = err;
		} finally {
			busy = false;
		}
	}

	const dropFromLink = (ids: string[]) => {
		const link = app.links[serverId];
		if (!link || !ids.length) return;
		const gone = new Set(ids);
		link.data.sessions = link.data.sessions.filter((x) => !gone.has(x.id));
		for (const id of gone) {
			app.forgetClosedSession(serverId, id);
			link.data.running[id] = false;
			delete link.data.compacting[id];
			link.data.awaiting[id] = 0;
			delete link.data.unread[id];
			delete link.data.failed[id];
			delete link.data.queued[id];
			delete link.data.tool[id];
		}
	};

	const pickLatest = (restored: Session[]): Session =>
		restored.reduce((best, s) => ((s.updatedAt ?? 0) > (best.updatedAt ?? 0) ? s : best), restored[0]!);

	/** Reopen what is ticked in one folder. */
	const restore = (list: Session[]) => {
		const ids = selectedIds(list);
		if (ids.length === 1) return open(ids[0]!);
		return bulk(ids, async (ids) => {
			const restored: Session[] = [];
			let firstErr: unknown = null;
			try {
				for (const id of ids) {
					try {
						const session = await app.restoreClosed(serverId, id);
						if (session) restored.push(session);
					} catch (e) {
						if (!firstErr) firstErr = e;
					}
				}
			} finally {
				if (restored.length) {
					const next = { ...picked };
					for (const s of restored) delete next[s.id];
					picked = next;
				}
			}
			if (!restored.length) { if (firstErr) throw firstErr; return; }
			if (firstErr) {
				const target = pickLatest(restored);
				app.toast(t("대화 {n}개를 다시 열었습니다.", { n: restored.length }), "warn", undefined, {
					label: restored.length === 1 ? t("대화로 이동") : t("최근 대화 열기"),
					run: () => app.openNoticeSession(target.id, serverId, false, "restored"),
				});
				throw firstErr;
			}
			if (restored.length === 1) {
				app.feedback.announce(restored[0]!.id, "restored", serverId);
				return;
			}
			const latest = pickLatest(restored);
			return {
				text: t("대화 {n}개를 다시 열었습니다.", { n: restored.length }),
				tone: "ok",
				action: {
					label: t("최근 대화 열기"),
					run: () => app.openNoticeSession(latest.id, serverId, false, "restored"),
				},
			};
		});
	};
	/** Permanently delete what is ticked in one folder. Ticks in other folders stay untouched. */
	const remove = (list: Session[]) =>
		bulk(selectedIds(list), async (ids) => {
			let deleted = 0, skipped = 0;
			const gone: string[] = [];
			// the server takes up to 500 at a time
			for (let i = 0; i < ids.length; i += 500) {
				const r = await api!.deleteSessions(ids.slice(i, i + 500));
				deleted += r.deleted.length;
				skipped += r.skipped.length;
				gone.push(...r.deleted);
			}
			dropFromLink(gone);
			for (const id of gone) app.cleanupDeletedSession(serverId, id);
			return skipped
				? { text: t("{n}개를 지웠습니다. {s}개는 실행 중이거나 답을 기다려 남겨 두었습니다.", { n: deleted, s: skipped }), tone: "warn" }
				: t("{n}개를 영구 삭제했습니다.", { n: deleted });
		});

</script>

<div class="sessions" data-part="sessions">
	<SearchField label={t("닫은 대화 검색")} bind:value={query} onkeydown={quickOpen} autofocus={!isPhone()} />
	{#if error}<Notice tone="danger">{error}</Notice>{/if}
	{#if loading && groups.length}<p class="loading" role="status">{t("목록을 불러오는 중…")}</p>{/if}

	<section class="list">
		{#if loading && !groups.length}
			<EmptyState loading tone="plain" as="p" />
		{:else if sessions && !groups.length}
			<EmptyState tone="dashed" as="p">{query.trim() ? t("일치하는 항목이 없습니다") : cwd !== undefined ? t("이 폴더에는 닫은 대화가 없습니다") : t("이 서버에는 닫은 대화가 없습니다")}</EmptyState>
		{:else if sessions}
			{#each groups as g (g.cwd)}
				<div class="group">
					<div class="gh">
						<input
							type="checkbox"
							checked={allIn(g.list)}
							indeterminate={someIn(g.list)}
							onchange={() => toggleGroup(g.list)}
							aria-label={t("{path}의 닫은 대화 모두 선택", { path: label(g.cwd) })}
						/>
						<button class="fold" onclick={() => (folded[g.cwd] = !folded[g.cwd])} disabled={!!query.trim()} aria-expanded={!!query.trim() || !folded[g.cwd]}>
							<Icon name={!query.trim() && folded[g.cwd] ? "chevron-right" : "chevron-down"} />
							<Icon name="folder" />
							<span class="mono path" data-tip={g.cwd} use:tailKeepLast={folderHeading(g.cwd)}></span>
							{#if groups.length > 1}<span class="n">{g.list.length}</span>{/if}
						</button>
						{#if nIn(g.list)}
							<span class="del" in:collapseIn out:collapseOut>
								<Button size="sm" onclick={() => void restore(g.list)} disabled={busy}><Icon name="undo" /> {t("다시 열기")}</Button>
								<ConfirmButton size="sm" danger timeout={5000} confirmLabel={t("정말 {n}개 영구 삭제", { n: nIn(g.list) })} onconfirm={() => void remove(g.list)} disabled={busy}><Icon name="trash" /> {t("{n}개 영구 삭제", { n: nIn(g.list) })}</ConfirmButton>
							</span>
						{/if}
					</div>
					{#if query.trim() || !folded[g.cwd]}
						<ul in:collapseIn out:collapseOut>
							{#each g.list as s (s.id)}
								{@const who = handleOf(s)}
								{@const preview = previews[s.id]}
								<li use:observeRow={s.id} class:on={picked[s.id]} animate:reflow in:rowIn out:rowOut>
									<label class="pick">
										<input type="checkbox" checked={!!picked[s.id]} onchange={() => toggleOne(s.id)} />
										<span class="name" data-tip={who?.title}>
											{#if who}<Handle text={who.text} />{/if}
											<span class="title">{s.title ? sessionTitle(s.title) : t("제목 없음")}</span>
										</span>
										<span class="age" data-tip={fullTime(s.updatedAt)}>{livePast(s.updatedAt, { time: false })}</span>
										{#if expanded !== s.id && preview?.text}
											<span class="snippet" aria-hidden="true">{preview.text}</span>
										{/if}
									</label>
									<div class="actions">
										<IconButton size="sm" icon="chat" label={t("기록 미리 보기")} tip aria-expanded={expanded === s.id} onclick={() => peek(s.id)} />
										<IconButton size="sm" icon="arrow-up-right" label={t("다시 열기")} tip disabled={busy} onclick={() => void open(s.id)} />
									</div>
									{#if expanded === s.id}
										<p class="preview" aria-live="polite">{!preview ? t("불러오는 중…") : preview.error ?? preview.text ?? t("아직 메시지가 없습니다")}</p>
									{/if}
								</li>
							{/each}
						</ul>
					{/if}
				</div>
			{/each}
		{/if}
	</section>
</div>

<style>
	.sessions {
		display: flex;
		flex-direction: column;
		gap: 16px;
	}
	.loading { margin: 0; color: var(--text-faint); font-size: var(--fs-xs); }
	.n {
		margin-left: 4px;
		font-size: var(--fs-xs);
		font-weight: 500;
		color: var(--text-faint);
		font-variant-numeric: tabular-nums;
	}
	.list {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.group {
		/* hairline tinted group (no box-in-box); a row sits 12px in, like the header, so every control lines up */
		background: var(--bg-set);
		border: 1px solid var(--border);
		border-radius: var(--radius-sm);
		padding: 4px 0;
		overflow: hidden;
	}
	/* the checkbox, folder name and the bulk buttons share one row that wraps: on a phone the buttons drop under the name
	   instead of covering it. Checkbox column x = 12 in the header and in every row below, so the ticks line up. */
	.gh {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px 12px;
		padding: 8px 12px;
	}
	.fold {
		flex: 1 1 160px;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 4px 0;
		background: none;
		border: 0;
		color: var(--text);
		font: inherit;
		font-size: var(--fs-sm);
		text-align: left;
		cursor: pointer;
	}
	.fold :global(svg) {
		flex: none;
		width: 16px;
		height: 16px;
		stroke-width: 1.8;
		color: var(--text-dim);
	}
	.path {
		flex: 1; /* the path takes the row, so every folder's count ends on one right line, whatever the path's length */
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	ul {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.gh,
	li {
		line-height: 20px;
	}
	li {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-start;
		gap: 12px;
		margin: 0 3px; /* 3 + 1 border + 8 padding = the header's 12px gutter */
		padding: 8px;
		border: 1px solid transparent; /* inactive rows keep the border's room, so selecting never shifts the layout */
		border-radius: var(--radius-xs);
	}
	li + li {
		margin-top: 1px;
	}
	/* Hairline Inset Fill: the selected row is the page colour with a 1px hairline */
	li.on {
		background: var(--bg-active);
		border-color: var(--border-strong);
	}

	.pick {
		flex: 1;
		min-width: 0;
		display: grid;
		grid-template-columns: auto minmax(0, 1fr) auto;
		align-items: center;
		column-gap: 12px;
		margin: -8px; /* extend the checkbox hit area through the row padding */
		padding: 8px;
		cursor: pointer;
		user-select: none;
	}
	.snippet {
		grid-column: 2 / -1;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--fs-xs);
		color: var(--text-dim);
	}
	@media (hover: hover) {
		li:not(.on):has(.pick:hover) { background: var(--bg-hover); }
	}
	/* the `@name` handle before the title, as in the sidebar row (4px apart, centred on the title's line): the handle keeps
	   its width, the title gives way */
	.name {
		--handle-max: 128px;
		min-height: 32px;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 4px;
	}
	.title {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--fs-sm);
	}
	.actions { display: flex; flex: none; gap: 4px; }
	.preview {
		flex: 1 0 100%;
		margin: 0;
		padding-inline: 8px;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		font-size: var(--fs-sm);
		color: var(--text-dim);
	}
	.age {
		flex: none;
		font-size: var(--fs-xs);
		color: var(--text-faint);
		font-variant-numeric: tabular-nums;
	}
	/* the bulk buttons take their own row under the folder name and share it, left edge on the checkbox column and right edge on the
	   card's inner edge, at every width (a phone wraps the last one onto a second row) */
	.del {
		flex: 1 1 100%;
		min-width: 0;
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.del > :global(*) {
		flex: 1 1 auto;
		min-width: 0;
		justify-content: center;
	}
</style>
