<script lang="ts" module>
	import { messageScroll as leftAt, setMessageScroll } from "../../lib/chat-scroll";
</script>

<script lang="ts">
	import Button from "../ui/Button.svelte";
	import Notice from "../ui/Notice.svelte";
	import { isAcpChat } from "../../lib/agent-family";
	import { localeTag, t } from "../../lib/i18n";
	import { dayLabel, dayStart, fullTime, timeOfDay } from "../../lib/format";
	import { today } from "../../lib/today.svelte";
	import { fadeIn, fadeOut, ms } from "../../lib/motion";
	import { tick, untrack } from "svelte";
	import Icon from "../ui/Icon.svelte";
	import Message from "./Message.svelte";
	import QuestionReply from "./QuestionReply.svelte";
	import FollowUpSuggestions from "./FollowUpSuggestions.svelte";
	import WorkBox from "./WorkBox.svelte";
	import type { ChatState } from "../../lib/chat.svelte";
	import type { AssistantItem, ChatItem, EntryItem, NoticeItem, UserItem } from "../../lib/types";
	import EntryCard from "../extensions/EntryCard.svelte";
	import { extensions } from "../../lib/extensions/host.svelte";
	import { skeletonGate } from "../../lib/skeleton-gate.svelte";
	import ChatSkeleton from "./ChatSkeleton.svelte";
	import { uniqueBy } from "../../lib/unique";
	import { promptDurations } from "../../lib/prompt-duration";
	import { app } from "../../lib/store.svelte";
	import { getPane } from "../../lib/pane";
	import { canContinueRun, hasUnansweredPrompt } from "../../lib/reply-blocks";

	/** `held`: the conversation kept on screen (dimmed) while the pane's newly opened one loads; it must not record scroll */
	/** `late`: the pane already waited on this conversation (it held the previous one), so its skeleton shows at once */
	let { chat, held = false, late = false }: { chat: ChatState; held?: boolean; late?: boolean } = $props();
	const pane = getPane();
	const session = $derived(app.sessionAny(pane.id, pane.server));
	const canContinue = $derived(
		!pane.readonly &&
			!isAcpChat(session) &&
			canContinueRun({
				ready: chat.ready,
				running: chat.running,
				retrying: Boolean(chat.retrying),
				compacting: chat.compacting,
				closed: Boolean(session?.closed),
			}),
	);
	/** The outline stays a moment once it was seen, so a load that ends just after it appeared does not flash it */
	const lateStart = untrack(() => late);
	const sk = skeletonGate(() => !chat.ready && !chat.loadError, lateStart);

	let scroller: HTMLDivElement | undefined = $state();
	let showJump = $state(false);

	/** Show the jump button once the view is further than this from the bottom. */
	const NEAR = 80;

	/** Pinned = parked at the bottom: follow the stream. Only real user intent (wheel/touch/keys/scrollbar drag) unpins. */
	let stuck = true;
	/** Browser scroll anchoring only while the user is reading above the bottom (see .scroller); pinned, we place the scroll ourselves. */
	function setStuck(v: boolean) {
		stuck = v;
		if (scroller) scroller.style.overflowAnchor = v ? "none" : "auto";
	}
	let lastTop = 0;
	let dragging = false;
	/** A smooth scroll to the bottom (jump button) is in flight. */
	let smoothing = false;

	const gap = () => (scroller ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight : 0);

	/** Synchronous write: lands before paint, so the stream never shows a frame that is off the bottom. */
	function pin() {
		if (!scroller) return;
		scroller.scrollTop = scroller.scrollHeight;
		lastTop = scroller.scrollTop;
	}

	function onScroll() {
		if (!scroller) return;
		if (hold) {
			// our own correction; following and unpinning are settled when the hold ends
			lastTop = scroller.scrollTop;
			showJump = gap() >= NEAR;
			return;
		}
		if (smoothing) {
			if (gap() < 2) smoothing = false;
		} else if (stuck) {
			if (scroller.scrollTop < lastTop - 0.5 && performance.now() - lastWheelUp < 150) {
				// A gentle upward wheel that moved the view: the user is leaving the bottom.
				setStuck(false);
			} else if (gap() > 1) {
				// Not the user (they unpin first): the browser settled layout or clamped scrollTop. Stay at the bottom.
				pin();
			}
		} else if (gap() < 2 && scroller.scrollTop > lastTop) {
			// The user came back down to the end. Strictly greater: the scroll event of our own pin() arrives a frame late,
			// and if a wheel-up unpinned in between, that stale event (same position) must not pin again and undo the wheel.
			setStuck(true);
		}
		lastTop = scroller.scrollTop;
		showJump = gap() >= NEAR;
		// Remember the reader's place for when this session comes back. Before the first restore the map still holds it.
		if (!firstOpen && !held) {
			if (stuck) leftAt.delete(chat.id);
			else setMessageScroll(chat.id, scroller.scrollHeight - scroller.scrollTop);
		}
		// The older page (already fetched ahead) goes in front only while the view is at rest or has reached the top:
		// writing scrollTop in the middle of a fling cuts its momentum and makes the view jump. A fling that reaches the
		// top simply stops there, the page is put in front, and the reader stays on the same message.
		if (chat.hasEarlier && !chat.earlierFailed && scroller.scrollTop < EARLIER_ZONE()) {
			if (scroller.scrollTop <= 1) void loadEarlier();
			else {
				clearTimeout(restTimer);
				restTimer = setTimeout(() => { if (scroller && scroller.scrollTop < EARLIER_ZONE()) void loadEarlier(); }, 120);
			}
		}
	}
	/** About three screens from the top: the page is in place before a calm reader gets there. */
	const EARLIER_ZONE = () => Math.max(2400, (scroller?.clientHeight ?? 0) * 3);
	let restTimer: ReturnType<typeof setTimeout> | undefined;
	$effect(() => () => clearTimeout(restTimer));

	/** Put the next older page in front without moving what the reader is looking at (Safari has no scroll anchoring). */
	async function loadEarlier() {
		if (!scroller || !chat.hasEarlier || chat.loadingEarlier) return;
		let before = -1;
		await chat.loadEarlier(() => {
			// Browser anchoring and our correction must not both move the view: ours alone, by exactly the height added.
			if (!scroller) return;
			before = scroller.scrollHeight;
			scroller.style.overflowAnchor = "none";
		});
		await tick();
		if (!scroller) return;
		if (before >= 0) {
			scroller.scrollTop += scroller.scrollHeight - before;
			lastTop = scroller.scrollTop;
		}
		scroller.style.overflowAnchor = stuck ? "none" : "auto";
	}

	// A short transcript that does not fill the view has nothing to scroll: fetch the older page right away.
	$effect(() => {
		if (!chat.ready || sk.showing || !chat.hasEarlier || chat.loadingEarlier || chat.earlierFailed || !scroller) return; // after a failure the retry button waits for the reader
		void tick().then(() => {
			if (scroller && scroller.scrollHeight <= scroller.clientHeight + 40) void loadEarlier();
		});
	});

	function release() {
		smoothing = false;
		setStuck(false);
	}
	let touchY = 0;
	// Only a clearly upward, mostly vertical wheel unpins: trackpad sideways swipes, pinch (ctrlKey) and inertia jitter must not.
	// A slower upward wheel (|deltaY| < 2, a gentle trackpad nudge) only notes the time: if the view then really moves up,
	// onScroll unpins. Otherwise onScroll would pin the view back to the bottom on every such event (a flicker).
	let lastWheelUp = 0;
	const onWheel = (e: WheelEvent) => {
		if (e.defaultPrevented) return;
		if (hold && !e.ctrlKey && !e.metaKey) endHold();
		if (e.ctrlKey || e.metaKey || e.deltaY >= 0 || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
		if (e.deltaY > -2) lastWheelUp = performance.now();
		else release();
	};
	// Keys that scroll the list upward unpin too (otherwise onScroll would pin the view back at once). Typing fields keep
	// their own arrows, so a key only counts when the focus is not in one.
	const onKeyDown = (e: KeyboardEvent) => {
		if (e.defaultPrevented || e.ctrlKey || e.altKey) return;
		const up = e.key === "PageUp" || e.key === "Home" || e.key === "ArrowUp" || (e.key === " " && e.shiftKey);
		if (!up || !scroller) return;
		const el = e.target as HTMLElement | null;
		if (el?.closest("input, textarea, select, [contenteditable], [role=textbox]")) return;
		// Only this list: focus inside it, or nowhere (body). Other panes stay put.
		if (el !== document.body && !scroller.contains(el)) return;
		release();
	};
	let touching = false;
	const onTouchStart = (e: TouchEvent) => { if (hold) endHold(); touching = true; touchY = e.touches[0]?.clientY ?? 0; };
	const onTouchMove = (e: TouchEvent) => {
		const y = e.touches[0]?.clientY ?? 0;
		if (y > touchY + 4) release();
		touchY = y;
	};
	const onTouchEnd = () => {
		touching = false;
		if (stuck && gap() > 1) pin();
	};
	const onPointerDown = (e: PointerEvent) => { if (e.target === scroller) dragging = true; };
	const onPointerUp = () => { dragging = false; };
	// Dragging the scrollbar upward also unpins.
	function onDragScroll() {
		if (dragging && scroller && scroller.scrollTop < lastTop - 1) release();
	}

	/**
	 * A fold opened or closed by hand (a `data-fold-toggle` inside a `data-fold` box: a work box, a tool card) grows or
	 * shrinks below the row that was clicked: the box's top keeps its place on screen while the fold animates. Pinned,
	 * following the bottom would push it up instead. Following is off for the hold, and our correction alone moves the view.
	 */
	let hold: { el: Element; top: number; until: number } | null = null;
	let holdRaf = 0;
	function onFoldClick(e: MouseEvent) {
		const el = (e.target as Element | null)?.closest("[data-fold-toggle]")?.closest("[data-fold]");
		if (!el || !scroller || !scroller.contains(el)) return;
		cancelAnimationFrame(holdRaf);
		smoothing = false;
		stuck = false;
		scroller.style.overflowAnchor = "none";
		// the fold's transition plus a little for heights that settle a frame later
		hold = { el, top: el.getBoundingClientRect().top, until: performance.now() + ms("normal") + 120 };
		const step = () => {
			if (!hold || !scroller) return;
			if (!hold.el.isConnected) return endHold();
			const d = hold.el.getBoundingClientRect().top - hold.top;
			if (Math.abs(d) > 0.5) scroller.scrollTop += d; // the browser clamps it when a fold closes at the very end
			lastTop = scroller.scrollTop;
			if (performance.now() < hold.until) holdRaf = requestAnimationFrame(step);
			else endHold();
		};
		holdRaf = requestAnimationFrame(step);
	}
	/** The hold ends (time is up, or the user scrolls): pinned again only if the view is still at the end. */
	function endHold() {
		cancelAnimationFrame(holdRaf);
		if (!hold) return;
		hold = null;
		if (!scroller) return;
		setStuck(gap() < 2);
		lastTop = scroller.scrollTop;
		showJump = gap() >= NEAR;
		if (!firstOpen && !held) {
			if (stuck) leftAt.delete(chat.id);
			else setMessageScroll(chat.id, scroller.scrollHeight - scroller.scrollTop);
		}
	}
	$effect(() => {
		const el = scroller;
		if (!el) return;
		// capture: measured before the toggle's own handler changes anything
		el.addEventListener("click", onFoldClick, true);
		return () => {
			el.removeEventListener("click", onFoldClick, true);
			cancelAnimationFrame(holdRaf);
			hold = null;
		};
	});

	// The in-chat search scrolls away from the end: stop following the stream so the view stays on the match.
	$effect(() => {
		const el = scroller;
		if (!el) return;
		el.addEventListener("unpin", release);
		return () => el.removeEventListener("unpin", release);
	});

	export function toBottom(smooth = false) {
		if (!scroller) return;
		cancelAnimationFrame(holdRaf);
		hold = null;
		setStuck(true);
		if (smooth) {
			smoothing = true;
			scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
			return;
		}
		smoothing = false;
		showJump = false;
		pin();
	}

	/** Back to where the reader left off; the bottom if they were parked there. */
	function restore() {
		// The first call uses the value from before mount: scroll events during mount overwrite the map.
		const below = firstOpen ? initialBelow : (leftAt.get(chat.id) ?? null);
		firstOpen = false;
		return place(below);
	}
	let firstOpen = true;
	let initialBelow: number | null = untrack(() => leftAt.get(chat.id) ?? null);
	function place(below: number | null) {
		if (below == null) return toBottom();
		if (!scroller) return;
		setStuck(false);
		showJump = true;
		scroller.scrollTop = scroller.scrollHeight - below;
		lastTop = scroller.scrollTop;
		// off-screen turns settle their real height afterwards; hold the same distance from the end
		requestAnimationFrame(() => {
			if (!scroller || stuck) return;
			scroller.scrollTop = scroller.scrollHeight - below;
			lastTop = scroller.scrollTop;
			showJump = gap() >= NEAR;
		});
	}

	// A conversation was opened and loaded: back where it was left, or at its end.
	$effect(() => {
		chat.id;
		if (chat.ready && !sk.showing) void tick().then(restore); // after a held skeleton: the list is in place only now
	});

	// The user just sent something (prompt / steer / queue): go to the bottom once, even if they had scrolled up.
	let seenRequest = untrack(() => chat.bottomRequest);
	$effect(() => {
		const n = chat.bottomRequest;
		if (n === seenRequest) return;
		seenRequest = n;
		setStuck(true);
		void tick().then(() => {
			toBottom();
			// off-screen turns settle their real height afterwards; land exactly on the input again
			requestAnimationFrame(() => stuck && pin());
		});
	});

	// Follow growth (streaming text, tool cards, images, input box resizing the viewport) while pinned.
	let content: HTMLDivElement | undefined = $state();
	$effect(() => {
		if (!content || !scroller) return;
		// RO callbacks already run after layout; one pin per frame is enough
		let queued = false;
		const ro = new ResizeObserver(() => {
			if (!stuck || touching || queued) return;
			queued = true;
			queueMicrotask(() => {
				queued = false;
				if (stuck && !touching) pin();
			});
		});
		ro.observe(content);
		ro.observe(scroller);
		return () => ro.disconnect();
	});

	/** The run has started but the model has not produced anything yet: nothing to attach the status to, so show it here */
	const waitingFirst = $derived(chat.running && chat.ready && chat.items[chat.items.length - 1]?.kind === "user");

	type Unit = { kind: "user"; item: UserItem } | { kind: "notice"; item: NoticeItem } | { kind: "entry"; item: EntryItem } | { kind: "turn"; key: string; items: AssistantItem[] };
	const unitKey = (u: Unit) => (u.kind === "turn" ? u.key : u.item.key);
	/** One prompt gets one reply: consecutive assistant messages (one per LLM call) are drawn as a single turn. */
	const units = $derived.by<Unit[]>(() => {
		const out: Unit[] = [];
		for (const it of chat.items as ChatItem[]) {
			if (it.kind === "user") out.push({ kind: "user", item: it });
			else if (it.kind === "notice") out.push({ kind: "notice", item: it });
			else if (it.kind === "entry") {
				// Only entries an active extension knows how to draw take a place; the rest stay invisible.
				if (extensions.messageRendererFor(it.entryType)) out.push({ kind: "entry", item: it });
			}
			else {
				const prev = out[out.length - 1];
				if (prev?.kind === "turn") prev.items.push(it);
				else out.push({ kind: "turn", key: it.key, items: [it] });
			}
		}
		// Two items with one key (a message delivered twice by a replay and a reload racing) must not crash the transcript:
		// the first one is drawn, the copy is left out.
		return uniqueBy(out, unitKey);
	});

	const unitTs = (u: Unit) => (u.kind === "turn" ? u.items[0]!.ts : u.item.ts);
	/** A unit that starts a new local day gets that day's heading above it ("오늘", "어제", "11월 15일 (일)"). Reading
	 *  `today.day` relabels the headings when midnight passes with the transcript open. The first heading is left out
	 *  when it would say "오늘": a transcript started today needs no date on top. */
	const dayOf = $derived.by(() => {
		const now = today.day;
		const out: (string | null)[] = [];
		let prev = -1;
		for (const u of units) {
			const ts = unitTs(u);
			const d = ts ? dayStart(ts) : prev;
			out.push(ts && d !== prev && !(prev === -1 && d === now) ? dayLabel(ts, localeTag(), now) : null);
			prev = d;
		}
		return out;
	});

	// A compaction is shown as a "/compact" command to the agent, so its bubble gets the same working wave as a prompt.
	const lastUserKey = $derived.by(() => {
		if (chat.compacting && chat.compactKey) return chat.compactKey;
		if (!chat.running) return undefined;
		for (let i = chat.items.length - 1; i >= 0; i--) if (chat.items[i]!.kind === "user") return chat.items[i]!.key;
		return undefined;
	});

	/** Total wall-clock time from each completed prompt to the end of its work (including goal continuations). */
	const elapsedOf = $derived(promptDurations(units, chat.tools, chat.running));

</script>

<svelte:window onpointerup={onPointerUp} onpointercancel={onPointerUp} onkeydown={onKeyDown} />

<div
	class="scroller"
	data-part="messages"
	bind:this={scroller}
	onscroll={() => { onDragScroll(); onScroll(); }}
	onwheel={onWheel}
	ontouchstart={onTouchStart}
	ontouchmove={onTouchMove}
	ontouchend={onTouchEnd}
	ontouchcancel={onTouchEnd}
	onpointerdown={onPointerDown}
	role="presentation"
>
	<div class="inner" class:skeleton-out={sk.revealed} bind:this={content}>
		{#if sk.showing}
			<!-- a conversation's outline while it loads: a question on the right, the start of a reply under it -->
			<ChatSkeleton fade={!lateStart} />
		{:else if chat.loadError}
			<div class="loaderr">
				<Icon name="alert" />
				<p>{chat.loadError}</p>
				<Button onclick={() => chat.load()}>{t("다시 시도")}</Button>
			</div>
		{:else}
			{#if chat.hasEarlier && (chat.loadingEarlier || chat.earlierFailed)}
				<!-- older pages arrive by themselves while scrolling; only a loading hint, or a retry after a failure, is shown -->
				<div class="earlier">
					{#if chat.loadingEarlier}
						<span class="earlier-wait" role="status">{t("불러오는 중…")}</span>
					{:else}
						<Button onclick={loadEarlier}>{t("이전 대화 더 보기")}</Button>
					{/if}
				</div>
			{/if}
			{#each units as u, n (unitKey(u))}
				{#if dayOf[n]}<div class="day" role="separator" aria-label={dayOf[n]}><span>{dayOf[n]}</span></div>{/if}
				{@const end = n === units.length - 1}
				<div class="unit" class:live={chat.running && end}>
					<svelte:boundary>
						{#if u.kind === "notice"}
							<div class="notice-row">
								<Notice
									tone={u.item.tone === "warn" ? "warn" : u.item.tone === "ok" ? "ok" : "danger"}
									role={u.item.tone === "warn" || u.item.tone === "ok" ? "status" : "alert"}
								>
									{u.item.text}
									{#snippet action()}
										{#if end && u.item.resumable && canContinue}
											<Button size="sm" disabled={app.isSending(pane.id)} onclick={() => void app.retry(pane.id)}>{t("이어서 진행하기")}</Button>
										{/if}
									{/snippet}
								</Notice>
							</div>
						{:else if u.kind === "entry"}
							<EntryCard item={u.item} />
						{:else if u.kind === "user" && u.item.goal}
							<!-- A goal can start an empty session. Only seq 0 starts the conversation, not the first row of a page. -->
							{@const start = u.item.seq === 0}
							{@const label = start ? t("목표로 대화 시작 · {time}", { time: timeOfDay(u.item.ts, localeTag()) }) : t("목표를 이어서 진행")}
							<div class="cont" role="separator" aria-label={label} title={fullTime(u.item.ts)}><span class="cl"><Icon name="target" />{label}</span></div>
							{#if start}
								<!-- The transcript stores only the automatic prompt. Never attribute a replacement goal to this turn. -->
								{@const goal = app.goals.of(pane.server, chat.id)}
								{#if goal && goal.createdAt <= u.item.ts}
									<div class="objective">{goal.objective}</div>
								{/if}
							{/if}
						{:else if u.kind === "user" && u.item.switched}
							<!-- the same message asked again on another account after automatic switching: a line naming both accounts -->
							{@const sw = u.item.switched}
							{@const why = sw.reason === "auth" ? t("로그아웃되어 다른 계정으로 전환했습니다.") : t("사용량 한도에 도달해 다른 계정으로 전환했습니다.")}
							<div class="cont" role="separator" aria-label={`${t("계정 전환 · {from} → {to}", { from: sw.from, to: sw.to })}. ${why}`} title={`${why} ${fullTime(u.item.ts)}`}><span class="cl"><Icon name="arrow-right" />{t("계정 전환 · {from} → {to}", { from: sw.from, to: sw.to })}</span></div>
						{:else if u.kind === "user"}
							<Message item={u.item} working={u.item.key === lastUserKey} elapsed={elapsedOf[n]} />
						{:else}
							<Message item={u.items[u.items.length - 1]!} turn={u.items} last={end} live={end && chat.running} />
							{#if end && canContinue && !waitingFirst && !chat.awaitingQuestion && chat.suggestions.length > 0 && u.items[u.items.length - 1]?.stopReason === "stop"}
								<FollowUpSuggestions
									suggestions={chat.suggestions}
									disabled={app.isSending(pane.id)}
									onpick={(text, fillOnly) => {
										if (fillOnly) {
											if (pane.id && !pane.focused) void app.openSession(pane.id);
											app.prefill = text;
										} else {
											chat.clearSuggestions();
											void app.send(text, undefined, pane.id);
										}
									}}
								/>
							{/if}
						{/if}
						{#if end && u.kind === "user" && hasUnansweredPrompt(u.item, canContinue, app.isSending(pane.id), chat.settled)}
							<div class="notice-row">
								<Notice tone="warn" role="status">
									{t("답변이 생성되기 전에 중단되었습니다.")}
									{#snippet action()}
										<Button size="sm" disabled={app.isSending(pane.id)} onclick={() => void app.retry(pane.id)}>{t("이어서 진행하기")}</Button>
									{/snippet}
								</Notice>
							</div>
						{/if}
						{#snippet failed(_err, reset)}
							<div class="notice-row"><Notice tone="warn" role="status" onretry={reset}>{t("이 메시지를 표시할 수 없습니다.")}</Notice></div>
						{/snippet}
					</svelte:boundary>
				</div>
			{/each}
			{#each chat.unattachedQuestions as q (q.id)}
				<QuestionReply id={q.id} paneId={pane.id} question={q.question} />
			{/each}
			{#if chat.acp?.bridgeWarning}
				<div class="notice-row"><Notice tone="warn" role="status">{chat.acp.bridgeWarning === "not_listed" ? t("이 대화에서는 아직 pipaya 도구 연결을 확인하지 못했어요. 새 대화는 대화 목록에서 직접 만들 수 있어요.") : t("이 대화에는 pipaya 도구가 연결되지 않았어요. 여기서는 작업을 예약할 수 없지만, 새 대화는 대화 목록에서 직접 만들 수 있어요.")}</Notice></div>
			{/if}
			{#if waitingFirst}
				<div class="row wait">
					<div class="content"><WorkBox steps={[]} live /></div>
				</div>
			{/if}
		{/if}
	</div>
</div>

{#if chat.ready && chat.items.length > 0}<div class="fade" aria-hidden="true"></div>{/if}

{#if showJump}
	<button class="jump tap" onclick={() => toBottom(true)} in:fadeIn out:fadeOut aria-label={t("최신 메시지로 이동")}>
		<Icon name="arrow-down" />
	</button>
{/if}

<style>
	/* The reply being written is rebuilt every frame and only grows at its end. As a scroll anchor it made a reader above the
	   bottom creep down with the stream (the browser kept "correcting" for nodes that were replaced), so it is left out. */
	.unit.live {
		overflow-anchor: none;
	}
	.earlier {
		display: flex;
		justify-content: center;
		padding: 8px 0;
	}
	.earlier-wait {
		line-height: 20px;
		color: var(--text-dim);
	}
	.row.wait {
		display: flex;
		flex-direction: column;
		align-items: stretch;
		gap: 8px;
		padding: 8px 0;
	}
	.content {
		flex: none;
		min-width: 0;
		width: 100%;
	}
	.scroller {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		overflow-x: hidden;
		overscroll-behavior: contain;
		-webkit-overflow-scrolling: touch;
		scroll-padding-bottom: 24px;
		overflow-anchor: none;
		/* Pinned at the bottom we scroll ourselves (overflow-anchor: none, set from script); scrolled up, anchoring is on.
		   No content-visibility on turns: its 160px estimate for off-screen turns was swapped for the real height mid-flick,
		   and that correction made a fast scroll up stutter. */
	}
	/* The content fades out over its last 24px instead of being cut in a straight line against the composer's rounded box.
	   A gradient of the pane colour on top, not mask-image: a mask forces the whole scrolling list through an offscreen
	   layer that is redrawn on every scroll and resize frame (stutter in WebKit). */
	.fade {
		position: absolute;
		left: 0;
		right: 0;
		bottom: 0;
		height: 24px;
		background: linear-gradient(to bottom, transparent, var(--bg));
		pointer-events: none;
	}
	.inner {
		max-width: calc(var(--content-w) + 32px);
		margin: 0 auto;
		padding: 16px 16px 28px;
	}
	/* a day's heading: centred small text between two hairlines across the conversation column */
	.day {
		display: flex;
		align-items: center;
		gap: 12px;
		margin: 16px 0 8px;
		font-size: var(--fs-2xs);
		line-height: 16px;
		color: var(--text-faint);
	}
	.day:first-child {
		margin-top: 0;
	}
	.day::before,
	.day::after {
		content: "";
		flex: 1;
		height: 1px;
		background: var(--border);
	}
	/* the day heading's line (.day), with the goal's mark: a turn the goal started reads as a break, not as a message */
	.cont {
		display: flex;
		align-items: center;
		gap: 8px;
		margin: 16px 0;
		font-size: var(--fs-2xs);
		line-height: 16px;
		color: var(--text-faint);
	}
	.cont::before,
	.cont::after {
		content: "";
		flex: 1;
		height: 1px;
		background: var(--border);
	}
	.cl {
		display: inline-flex;
		align-items: center;
		gap: 4px;
	}
	.cl :global(svg) {
		width: 12px;
		height: 12px;
		stroke-width: 2;
	}
	.objective {
		white-space: pre-wrap;
		word-break: normal;
		overflow-wrap: anywhere;
		line-height: 24px;
	}
	.notice-row {
		margin: 8px 0;
	}
	@media (max-width: 640px) {
		.notice-row :global(.notice:has(> .action .btn)) {
			flex-wrap: wrap;
			align-items: flex-start;
			padding: 8px 12px;
		}
		.notice-row :global(.notice:has(> .action .btn) > svg) {
			margin-top: 2px; /* 16px icon centred on the 20px first line: (20 - 16) / 2 = 2px */
		}
		.notice-row :global(.notice:has(> .action .btn) > .text) {
			flex: 1 1 0; /* keeps the icon on the text line; only the button wraps */
		}
		.notice-row :global(.notice:has(> .action .btn) > .action) {
			flex-basis: 100%;
		}
		.notice-row :global(.notice:has(> .action .btn) > .action .btn) {
			width: 100%;
		}
	}
	.jump {
		position: absolute;
		bottom: 12px; /* sits inside the 24px fade, clear of the composer's edge */
		left: 50%;
		translate: -50% 0;
		width: 36px;
		height: 36px;
		display: grid;
		place-items: center;
		border-radius: 50%;
		background: var(--bg);
		border: 1px solid var(--border-strong);
		color: var(--text-dim);
		z-index: 5;
		transition:
			background var(--motion-fast) var(--ease-std),
			color var(--motion-fast) var(--ease-std),
			scale var(--motion-fast) var(--ease);
	}
	@media (hover: hover) {
		.jump:hover {
			background: var(--bg-hover);
			color: var(--text);
		}
	}
	.jump:active {
		scale: 0.9;
	}
	.jump :global(svg) {
		width: 18px;
		height: 18px;
		stroke-width: 2;
	}
	.loaderr {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 8px;
		padding: 60px 0;
		color: var(--text-dim);
	}
	.loaderr :global(svg) {
		width: 28px;
		height: 28px;
		stroke: var(--danger);
		stroke-width: 1.8;
	}
</style>
