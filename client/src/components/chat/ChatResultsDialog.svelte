<script lang="ts">
	import { onDestroy, tick, untrack } from "svelte";
	import { ApiError, errorText, type ChatResult } from "../../lib/api";
	import { openChatPath } from "../../lib/chat-path";
	import { baseName, fileRefOfHref, formatFileLine, type ParsedFileRef } from "../../lib/files";
	import { dayLabel, dayStart, timeOfDay } from "../../lib/format";
	import { localeTag, t, tc } from "../../lib/i18n";
	import { getPane } from "../../lib/pane";
	import { recentTouch, pressMenu, type Point } from "../../lib/press-menu";
	import { app } from "../../lib/store.svelte";
	import type { MessageTarget } from "../../lib/store/ui-overlay.svelte";
	import { today } from "../../lib/today.svelte";
	import Button from "../ui/Button.svelte";
	import DialogBody from "../ui/DialogBody.svelte";
	import EmptyState from "../ui/EmptyState.svelte";
	import Icon from "../ui/Icon.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import ListGroup from "../ui/ListGroup.svelte";
	import ListItem from "../ui/ListItem.svelte";
	import Modal from "../ui/Modal.svelte";
	import Notice from "../ui/Notice.svelte";

	let { target, onclose }: { target: { id: string; at?: MessageTarget }; onclose: () => void } = $props();
	// The keyed target is cleared before the exit transition ends. Capture it while mounted.
	const { id, at } = untrack(() => target);
	const pane = getPane();
	const server = untrack(() => app.serverId);
	const api = untrack(() => app.api);
	const ctl = new AbortController();
	type Result = ChatResult & ParsedFileRef;
	let items = $state.raw<Result[]>([]);
	let cursor = $state<number | null>(null);
	let loading = $state(false);
	let error = $state("");
	let list = $state<HTMLElement>();
	const days = $derived.by(() => {
		const groups: { day: number; rows: Result[] }[] = [];
		for (const item of items) {
			const day = item.ts ? dayStart(item.ts) : 0;
			const last = groups.at(-1);
			if (last?.day === day) last.rows.push(item);
			else groups.push({ day, rows: [item] });
		}
		return groups;
	});

	let restore = at;
	const rowKey = (m: MessageTarget) => `${m.seq}:${m.path}${formatFileLine(m.line, m.endLine)}`;
	async function load() {
		const until = restore?.seq;
		if (!api || loading) return;
		loading = true;
		error = "";
		try {
			do {
				const before = cursor ?? undefined;
				const page = await api.chatResults(id, before, ctl.signal);
				if (ctl.signal.aborted) return;
				const rows = page.items.map(item => ({ ...item, ...fileRefOfHref(item.href) })).filter(item => item.path);
				items = [...items, ...rows];
				cursor = before !== undefined && page.before !== null && page.before >= before ? null : page.before;
				if (until === undefined ? rows.length : cursor !== null && cursor <= until) break;
			} while (cursor !== null);
			if (restore) {
				await tick();
				if (ctl.signal.aborted) return;
				const row = list?.querySelector<HTMLButtonElement>(`[data-list-key="${CSS.escape(rowKey(restore))}"]`);
				row?.scrollIntoView({ block: "center" });
				row?.focus({ preventScroll: true });
				restore = undefined;
			}
		} catch (e) {
			if (!ctl.signal.aborted) error = e instanceof ApiError && e.status === 404 ? t("이 서버는 아직 이 기능을 지원하지 않습니다. 서버를 업데이트하세요") : errorText(e);
		} finally { loading = false; }
	}
	untrack(() => void load());
	// Wait until the exiting modal has released focus and the menu layer. Never act on another pane.
	let afterClose: (() => void) | undefined;
	onDestroy(() => {
		ctl.abort();
		if (afterClose) queueMicrotask(() => {
			if (server === app.serverId && api === app.api && pane.focused && pane.id === id && app.activeId === id && !app.ui.resultsDialog && !app.chatPeek) afterClose?.();
		});
	});
	function contextPointForRow(): Point {
		const rect = document.activeElement?.getBoundingClientRect();
		return { x: rect?.left || 16, y: rect?.bottom || innerHeight / 2, touch: recentTouch(), key: !recentTouch() };
	}
	function open(m: Result, pt: Point, menu: boolean) {
		const root = app.memberDir(id);
		afterClose = () => {
			if (root === app.memberDir(id)) void openChatPath({ path: m.path, line: m.line, endLine: m.endLine }, pane, id, pt, menu);
		};
		onclose();
	}
	function locate(m: Result) {
		if (!server) return;
		afterClose = () => void app.jumpToMessage(server, id, { seq: m.seq, path: m.path, line: m.line, endLine: m.endLine, results: true });
		onclose();
	}
</script>

<Modal {onclose} title={t("결과물 모아보기")} width="l" roomy portal safeArea>
	<DialogBody gap busy={loading}>
		<div class="groups" bind:this={list}>
			{#each days as group}
				<ListGroup title={group.day ? dayLabel(group.day, localeTag(), today.day) : tc("results", "기타")} count={String(group.rows.length)}>
					{#each group.rows as m}
						{@const display = m.path + formatFileLine(m.line, m.endLine)}
						{@const name = baseName(m.path)}
						{@const suffix = m.path.endsWith("/") ? "" : name.match(/\.[a-z0-9]{1,12}$/i)?.[0] ?? ""}
						<div class="result" use:pressMenu={(pt) => open(m, pt, true)}>
							<ListItem listKey={rowKey(m)} onopen={() => open(m, contextPointForRow(), false)}>
								{#snippet lead()}<Icon name={m.path.endsWith("/") ? "folder" : "file"} />{/snippet}
								{#snippet title()}<span class="name" data-tip={display}><span class="stem">{name.slice(0, name.length - suffix.length)}</span><span class="suffix">{suffix}</span></span>{/snippet}
								{#snippet sub()}{m.ts ? `${timeOfDay(m.ts)} · ` : ""}{display}{/snippet}
								{#snippet trail()}<IconButton icon="chat" label={t("원본 메시지로 이동")} tip onclick={() => locate(m)} />{/snippet}
							</ListItem>
						</div>
					{/each}
				</ListGroup>
			{/each}
		</div>
		{#if error}
			<Notice tone="danger" role="alert">{error}
				{#snippet action()}<Button size="sm" onclick={() => void load()}>{t("다시 시도")}</Button>{/snippet}
			</Notice>
		{:else if loading}
			<EmptyState loading tone="plain" />
		{:else if cursor !== null}
			<Button size="sm" onclick={() => void load()}>{t("더 보기")}</Button>
		{:else if !items.length}
			<EmptyState>{t("아직 답변에 연결된 파일이나 폴더가 없습니다.")}</EmptyState>
		{/if}
	</DialogBody>
</Modal>

<style>
	.groups { display: flex; flex-direction: column; gap: var(--dlg-gap); }
	.groups:empty { display: none; }
	.name { display: flex; min-width: 0; max-width: 100%; }
	.suffix { flex: none; white-space: nowrap; }
	.stem { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
	.result :global(.lead .ic) { font-size: 20px; color: var(--text-dim); }
</style>
