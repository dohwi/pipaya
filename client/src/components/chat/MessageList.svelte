<script lang="ts" module>
	import { messageScroll as leftAt, setMessageScroll } from "../../lib/chat-scroll";
</script>

<script lang="ts">
	import Button from "../ui/Button.svelte";
	import Notice from "../ui/Notice.svelte";
	import { localeTag, t, tc } from "../../lib/i18n";
	import { dayLabel, dayStart, fullTime, timeOfDay } from "../../lib/format";
	import { tapTitle } from "../../lib/touch-hints";
	import { today } from "../../lib/today.svelte";
	import { fadeIn, fadeOut, ms } from "../../lib/motion";
	import { tick, untrack } from "svelte";
	import TokenText from "./TokenText.svelte";
	import Icon from "../ui/Icon.svelte";
	import Spinner from "../ui/Spinner.svelte";
	import Message from "./Message.svelte";
	import QuestionReply from "./QuestionReply.svelte";
	import { sendLocked } from "../../lib/composer/send-lock.svelte";
	import FollowUpSuggestions from "./FollowUpSuggestions.svelte";
	import WorkBox from "./WorkBox.svelte";
	import type { ChatState } from "../../lib/chat.svelte";
	import { loadBackTo, rowOfSeq } from "../../lib/chat-history";
	import type { MessageTarget } from "../../lib/store/ui-overlay.svelte";
	import { settingLabel, settingValue } from "../../lib/settings-marker";
	import { transcriptRows, timestampOf, workdirNames } from "../../lib/transcript-rows";
	import EntryCard from "../extensions/EntryCard.svelte";
	import { extensions } from "../../lib/extensions/host.svelte";
	import { skeletonGate } from "../../lib/skeleton-gate.svelte";
	import { SKELETON_DELAY_MS } from "../../lib/skeleton-hold";
	import ChatSkeleton from "./ChatSkeleton.svelte";
	import { promptDuration } from "../../lib/prompt-duration";
	import { app } from "../../lib/store.svelte";
	import { getPane, setPane } from "../../lib/pane";
	import { fileKeyTarget } from "../../lib/focus-guard";
	import { backSteps } from "../../lib/back-steps.svelte";
	import { canContinueRun, hasUnansweredPrompt } from "../../lib/reply-blocks";

	/** `held`: the conversation kept on screen (dimmed) while the pane's newly opened one loads; it must not record scroll */
	/** `late`: the pane already waited on this conversation (it held the previous one), so its skeleton shows at once */
	let { chat, held = false, late = false }: { chat: ChatState; held?: boolean; late?: boolean } = $props();
	const pane = getPane();
	const view = $derived(chat.reading);
	const detached = $derived(view !== chat);
	// Tool cards (including deferred text) must resolve against the displayed range.
	setPane(() => ({ ...pane, chat: view }));
	const session = $derived(app.sessionAny(pane.id, pane.server));
	const canContinue = $derived(
		!pane.readonly &&
			canContinueRun({
				ready: view.ready,
				running: view.running,
				retrying: Boolean(view.retrying),
				compacting: view.compacting,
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
		stuck = v && !detached;
		if (scroller) scroller.style.overflowAnchor = stuck ? "none" : "auto";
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
		remember();
		// The older page (already fetched ahead) goes in front only while the view is at rest or has reached the top:
		// writing scrollTop in the middle of a fling cuts its momentum and makes the view jump. A fling that reaches the
		// top simply stops there, the page is put in front, and the reader stays on the same message.
		if (view.hasEarlier && !view.earlierFailed && scroller.scrollTop < EARLIER_ZONE()) {
			if (scroller.scrollTop <= 1) void loadEarlier();
			else {
				clearTimeout(restTimer);
				const page = view;
				restTimer = setTimeout(() => { if (scroller && view === page && scroller.scrollTop < EARLIER_ZONE()) void loadEarlier(); }, 120);
			}
		}
	}
	/** About three screens from the top: the page is in place before a calm reader gets there. */
	const EARLIER_ZONE = () => Math.max(2400, (scroller?.clientHeight ?? 0) * 3);
	let restTimer: ReturnType<typeof setTimeout> | undefined;
	$effect(() => () => clearTimeout(restTimer));

	// Most earlier pages have already been fetched. Mounting a transient loading row would
	// force another layout and include its height in the scroll correction for a single tick.
	let showEarlierWait = $state(false);
	$effect(() => {
		if (!view.loadingEarlier) {
			showEarlierWait = false;
			return;
		}
		const timer = setTimeout(() => { showEarlierWait = true; }, SKELETON_DELAY_MS);
		return () => clearTimeout(timer);
	});

	/** Put the next older page in front without moving what the reader is looking at (Safari has no scroll anchoring). */
	async function loadEarlier() {
		if (!scroller || !view.hasEarlier || view.loadingEarlier || chat.loadingNewer) return;
		const page = view;
		let before = -1;
		await page.loadEarlier(() => {
			// Browser anchoring and our correction must not both move the view: ours alone, by exactly the height added.
			if (!scroller || view !== page || chat.showLatestPrompt) return;
			before = scroller.scrollHeight;
			scroller.style.overflowAnchor = "none";
		});
		await tick();
		if (!scroller || view !== page) return;
		if (before >= 0) {
			scroller.scrollTop += scroller.scrollHeight - before;
			lastTop = scroller.scrollTop;
		}
		scroller.style.overflowAnchor = stuck ? "none" : "auto";
	}

	// Finish a split cold-open reply through the same scroll anchor as a manual prepend.
	// A short transcript that does not fill the view has nothing to scroll either.
	$effect(() => {
		if (!chat.ready || sk.showing || chat.loadingNewer || !view.hasEarlier || view.loadingEarlier || view.earlierFailed || !scroller) return; // after a failure the retry button waits for the reader
		const page = view, complete = page.completeHead;
		void tick().then(() => {
			if (scroller && view === page && ((complete && page.completeHead) || scroller.scrollHeight <= scroller.clientHeight + 40)) void loadEarlier();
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
		if (e.defaultPrevented || e.ctrlKey || e.altKey || fileKeyTarget(e.target)) return;
		if (hold) endHold();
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
	const onPointerDown = (e: PointerEvent) => { if (e.target === scroller) { if (hold) endHold(); dragging = true; } };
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
	let hold: { el: () => Element | null; top: (el: Element) => number; until: number } | null = null;
	let holdRaf = 0;
	function onFoldClick(e: MouseEvent) {
		const el = (e.target as Element | null)?.closest("[data-fold-toggle]")?.closest("[data-fold]");
		if (!el || !scroller || !scroller.contains(el)) return;
		const top = el.getBoundingClientRect().top;
		// the fold's transition plus a little for heights that settle a frame later
		holdAt(() => (el.isConnected ? el : null), () => top, ms("normal") + 120);
	}
	function holdAt(el: () => Element | null, top: (el: Element) => number, time: number) {
		if (!scroller) return;
		cancelAnimationFrame(holdRaf);
		smoothing = false;
		stuck = false;
		scroller.style.overflowAnchor = "none";
		hold = { el, top, until: performance.now() + time };
		const step = () => {
			if (!hold || !scroller) return;
			const at = hold.el();
			if (!at) return endHold();
			const d = at.getBoundingClientRect().top - hold.top(at);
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
		remember();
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
		const switching = detached;
		jumpRun++;
		jumping = false;
		chat.returnToLatest();
		if (!scroller) return;
		cameFrom = null;
		cancelAnimationFrame(holdRaf);
		hold = null;
		setStuck(true);
		if (!held) leftAt.delete(chat.id);
		if (smooth && !switching) {
			smoothing = true;
			scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
			return;
		}
		smoothing = false;
		showJump = false;
		if (switching) void tick().then(() => stuck && pin());
		else pin();
	}

	let firstOpen = true;
	function remember() {
		if (firstOpen || held || detached || !scroller || !content || !scroller.clientHeight) return;
		if (stuck) return void leftAt.delete(chat.id);
		// Binary search the laid-out rows, not every message on every scroll frame.
		const units = content.children;
		const top = scroller.getBoundingClientRect().top;
		let lo = 0, hi = units.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (units[mid]!.getBoundingClientRect().bottom <= top) lo = mid + 1;
			else hi = mid;
		}
		const row = units[lo];
		const seq = row?.getAttribute("data-seq");
		setMessageScroll(chat.id, {
			key: row?.getAttribute("data-row") ?? "",
			depth: seq != null ? chat.historyTail - Number(seq) + 1 : undefined,
			offset: row ? top - row.getBoundingClientRect().top : 0,
			below: scroller.scrollHeight - scroller.scrollTop,
		});
	}

	function restore(completed: boolean) {
		if (!scroller || !content || held) return;
		firstOpen = false;
		const saved = leftAt.get(chat.id);
		let target: number;
		const top = scroller.getBoundingClientRect().top;
		if (completed) {
			chat.showLatestPrompt = false;
			const prompt = content.querySelectorAll<HTMLElement>("[data-prompt]");
			const question = prompt[prompt.length - 1];
			if (!question) return toBottom();
			// An unusually tall prompt should still leave the start of the answer in view.
			const rect = question.getBoundingClientRect();
			target = scroller.scrollTop + Math.max(rect.top, rect.bottom - scroller.clientHeight / 2) - top;
		} else if (saved) {
			const row = content.querySelector(`[data-row="${CSS.escape(saved.key)}"]`);
			target = row ? scroller.scrollTop + row.getBoundingClientRect().top - top + saved.offset : scroller.scrollHeight - saved.below;
		} else return toBottom();
		smoothing = false;
		scroller.scrollTop = target;
		lastTop = scroller.scrollTop;
		setStuck(gap() < 2);
		showJump = gap() >= NEAR;
		remember();
	}

	$effect(() => {
		if (!chat.ready || sk.showing || held || !scroller || !content) return;
		const completed = chat.showLatestPrompt;
		if (completed && detached) {
			untrack(() => chat.returnToLatest());
			return;
		}
		// A prefetched tail can become the active unread chat mid-request. Do not
		// consume showLatestPrompt until its question has arrived (or paging failed).
		if (completed && !view.earlierFailed && (view.completeHead || view.loadingEarlier)) return;
		if (firstOpen || completed) untrack(() => restore(completed));
	});

	/** Going to a message from elsewhere (the media gallery): render the target range before locating its row. */
	let jumping = $state(false);
	let jumpRun = 0;
	/** The gallery item the reader came here from, until they go back to it, close the offer or leave for the end. */
	let cameFrom = $state.raw<MessageTarget | null>(null);
	function backToGallery() {
		const at = cameFrom;
		cameFrom = null;
		if (at?.results) app.openResults(chat.id, at);
		else if (at) app.openChatMedia(chat.id, pane.server ?? app.serverId, at);
	}
	backSteps(() => (cameFrom ? 1 : 0), backToGallery);
	/** The picture or player drawn for this file, else the message. Asked again every frame: a placeholder is swapped for its picture. */
	function mediaIn(row: HTMLElement, to: MessageTarget): HTMLElement {
		if (to.results && to.path) {
			const links = row.querySelectorAll<HTMLElement>(`.wd-file[data-file="${CSS.escape(to.path)}"]`);
			const exact = [...links].find(el => (Number(el.dataset.line) || undefined) === to.line && (Number(el.dataset.endLine) || undefined) === to.endLine);
			if (exact) return exact;
		}
		const el = to.image !== undefined
			? row.querySelectorAll<HTMLElement>(".imgs > .imgwrap")[to.image]
			: to.path !== undefined ? row.querySelector<HTMLElement>(`[data-wd-src="${CSS.escape(to.path)}"]`) : null;
		if (!el) return row;
		if (el.getClientRects().length) return el;
		return el.closest<HTMLElement>(".gallery") ?? row; // past the fourth picture of a gallery
	}
	async function goTo(to: MessageTarget) {
		const run = ++jumpRun;
		jumping = true;
		cameFrom = null;
		release();
		const target = chat;
		const found = await loadBackTo(target, to.seq, () => run === jumpRun && chat === target && !held);
		await tick();
		if (run !== jumpRun) return;
		jumping = false;
		if (held || chat !== target) return;
		const row = content && rowOfSeq(content, to.seq);
		if (!found || !row) return app.toast(t("메시지 위치를 찾지 못했습니다"), "error");
		if (to.gallery || to.results) cameFrom = to;
		let marked: Element | null = null;
		// Pictures above and in the message still load after the first scroll: keep it centred until they settle.
		holdAt(
			() => {
				if (!row.isConnected) return null;
				const el = mediaIn(row, to);
				if (el !== marked) {
					marked = el;
					el.animate([{ outline: "2px solid var(--accent)", outlineOffset: "-2px" }, { outline: "2px solid var(--accent)", outlineOffset: "-2px", offset: 0.6 }, { outline: "2px solid transparent", outlineOffset: "-2px" }], 1800);
				}
				return el;
			},
			(el) => {
				const view = scroller!.getBoundingClientRect();
				return view.top + Math.max(24, (view.height - el.getBoundingClientRect().height) / 2);
			},
			1500,
		);
	}
	$effect(() => {
		const to = app.ui.messageJump;
		if (!to || to.id !== chat.id || to.serverId !== (pane.server ?? app.serverId)) return;
		if (!chat.ready || sk.showing || held || !scroller || !content) return;
		app.ui.messageJump = null;
		// asked for long ago (the chat could not be opened then): do not move a reader who came back later
		if (Date.now() - to.at < 30_000) untrack(() => void goTo(to));
	});
	$effect(() => {
		const target = chat;
		return () => {
			jumpRun++;
			if (target.reading !== target) target.returnToLatest();
		};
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
	const waitingFirst = $derived(view.running && chat.ready && view.items[view.items.length - 1]?.kind === "user");

	const reconcileRows = transcriptRows();
	const rows = $derived(reconcileRows(view.items, type => !!extensions.messageRendererFor(type), view.running, chat.visibleChanges));

	function heading(ts: number, previousTs: number) {
		if (!ts) return null;
		const day = dayStart(ts);
		if (previousTs ? dayStart(previousTs) === day : today.day === day) return null;
		return dayLabel(ts, localeTag(), today.day);
	}

	// A compaction is shown as a "/compact" command to the agent, so its bubble gets the same working wave as a prompt.
	const lastUserKey = $derived.by(() => {
		if (detached) return undefined;
		if (chat.compacting && chat.compactKey) return chat.compactKey;
		if (!chat.running) return undefined;
		for (let i = view.items.length - 1; i >= 0; i--) if (view.items[i]!.kind === "user") return view.items[i]!.key;
		return undefined;
	});

</script>

<svelte:window onpointerup={onPointerUp} onpointercancel={onPointerUp} onkeydown={onKeyDown} />

<div
	class="scroller"
	data-part="messages" data-pane-space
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
	<div class="inner" data-pane-space class:skeleton-out={sk.revealed} bind:this={content}>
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
			{#if view.hasEarlier && (view.earlierFailed || (view.loadingEarlier && showEarlierWait))}
				<!-- older pages arrive by themselves while scrolling; only a loading hint, or a retry after a failure, is shown -->
				<div class="earlier" data-pane-space>
					{#if view.loadingEarlier}
						<span role="status">{t("불러오는 중…")}</span>
					{:else}
						<Button variant="ghost" size="sm" onclick={loadEarlier} aria-label={t("이전 메시지 불러오기")}>
							<Icon name="arrow-up" />{t("불러오기")}
						</Button>
					{/if}
				</div>
			{/if}
			{#each rows as row (row.key)}
				{@const u = row.unit}
				{@const seq = u.kind === "turn" ? u.items[0]?.seq : u.kind === "user" ? u.item.seq : null}
				{@const day = heading(timestampOf(u), row.previousTs)}
				{@const end = row.last && !detached}
				{#if day}<div class="day" data-pane-space role="separator" aria-label={day}><span>{day}</span></div>{/if}
				<div class="unit" data-pane-space data-row={seq != null ? `m${seq}` : row.key} data-seq={seq} data-prompt={row.span ? "" : undefined} class:live={end && chat.running}>
					<svelte:boundary>
						{#if u.kind === "settings"}
							<div class="cont change settings" role="group" aria-label={t("에이전트가 앱 설정을 바꿨습니다")} data-tip={fullTime(u.item.at)} use:tapTitle={"readout"}>
								<span class="change-summary">
									<span class="cl"><Icon name="settings" /><span class="actor">{t("에이전트")}</span><span class="dot" aria-hidden="true">·</span>{tc("activity", "앱 설정 변경")}</span>
									{#each u.item.changes as d}
										<span class="pref">
											{settingLabel(d.key)}
											{#if d.before !== undefined && d.after !== undefined}
												<span>{settingValue(d.key, d.before)} → <strong>{settingValue(d.key, d.after)}</strong></span>
											{/if}
										</span>
									{/each}
								</span>
							</div>
						{:else if u.kind === "workdir"}
							{@const change = u.item}
							{@const names = workdirNames(change.from, change.to)}
							{@const peer = change.actor === "peer" && change.peerName ? `@${change.peerName}` : ""}
							{@const subject = peer ? t("{peer} 세션이", { peer }) : change.actor === "user" ? t("사용자가") : change.actor === "agent" ? t("에이전트가") : change.actor === "system" ? t("시스템이") : ""}
							{@const sentence = subject
								? change.home ? t("{subject} 대화 홈을 변경했습니다", { subject }) : change.back ? t("{subject} 작업 폴더를 원래대로 되돌렸습니다", { subject }) : t("{subject} 작업 폴더를 변경했습니다", { subject })
								: change.home ? t("대화 홈이 변경되었습니다") : change.back ? t("작업 폴더가 원래대로 돌아왔습니다") : t("작업 폴더가 변경되었습니다")}
							{@const actor = change.actor === "user" ? t("사용자") : change.actor === "agent" ? t("에이전트") : change.actor === "system" ? t("시스템") : ""}
							{@const full = `${change.from} → ${change.to}`}
							{@const detail = `${full} · ${fullTime(change.at)}`}
							<div class="cont change workdir" role="group" aria-label={`${sentence} · ${detail}`} data-tip={detail}>
								<span class="change-summary">
									<span class="cl" class:returning={change.back && !change.home}>
										<Icon name={change.home ? "folder" : change.back ? "reply" : "fork"} />
										{#if peer}
											<span class="peer"><TokenText text={peer} mentionSessionId={change.peerId} sessionId={chat.id} /></span>
										{:else if actor}
											<span class="actor">{actor}</span><span class="dot" aria-hidden="true">·</span>
										{/if}
										<span class="action">{change.home ? tc("activity", "대화 홈 변경") : change.back ? t("폴더 복귀") : t("폴더 변경")}</span>
									</span>
									<span class="paths mono" data-tip={detail} use:tapTitle={"readout"}><bdi>{names.from}</bdi><Icon name="arrow-right" /><bdi>{names.to}</bdi></span>
								</span>
							</div>
						{:else if u.kind === "notice"}
							<div class="notice-row">
								<Notice
									tone={u.item.tone === "warn" ? "warn" : u.item.tone === "ok" ? "ok" : "danger"}
									icon={u.item.resumable && u.item.tone === "error" ? "alert-circle" : undefined}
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
							<div class="cont" role="separator" aria-label={label} data-tip={fullTime(u.item.ts)}><span class="cl"><Icon name="target" />{label}</span></div>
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
							<div class="cont" role="separator" aria-label={`${t("계정 전환 · {from} → {to}", { from: sw.from, to: sw.to })}. ${why}`} data-tip={`${why} ${fullTime(u.item.ts)}`}><span class="cl"><Icon name="arrow-right" />{t("계정 전환 · {from} → {to}", { from: sw.from, to: sw.to })}</span></div>
						{:else if u.kind === "user"}
							<Message item={u.item} working={u.item.key === lastUserKey} elapsed={row.span && promptDuration(row.span, id => view.tools[id]?.endedAt, row.open && view.running)} />
						{:else}
							<Message item={u.items[u.items.length - 1]!} turn={u.items} sameModel={row.sameModel} last={end} live={end && chat.running} />
							{#if end && canContinue && !waitingFirst && !chat.awaitingQuestion && chat.suggestions.length > 0 && u.items[u.items.length - 1]?.stopReason === "stop"}
								<FollowUpSuggestions
									suggestions={chat.suggestions}
									active={pane.focused && !held && pane.id === chat.id && !app.graphOpen && !app.prefs.recordingKey}
									disabled={app.isSending(pane.id) || sendLocked(pane.server, pane.id)}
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
			{#if detached}
				<div class="newer">
					<Button size="sm" disabled={chat.loadingNewer || view.loadingEarlier} onclick={() => void chat.loadNewer()}>{chat.newerFailed ? t("다시 시도") : t("더 보기")}</Button>
				</div>
			{/if}
			{#each view.unattachedQuestions as q (`${q.id}:${q.question.requestedAt}`)}
				<QuestionReply id={q.id} paneId={pane.id} question={q.question} />
			{/each}
			{#if view.acp?.bridgeWarning}
				<div class="notice-row"><Notice tone="warn" role="status">{view.acp.bridgeWarning === "not_listed" ? t("이 대화에서는 아직 pipaya 도구 연결을 확인하지 못했어요. 새 대화는 대화 목록에서 직접 만들 수 있어요.") : t("이 대화에는 pipaya 도구가 연결되지 않았어요. 여기서는 작업을 예약할 수 없지만, 새 대화는 대화 목록에서 직접 만들 수 있어요.")}</Notice></div>
			{/if}
			{#if waitingFirst}
				<div class="row wait" data-pane-space>
					<div class="content"><WorkBox steps={[]} live /></div>
				</div>
			{/if}
		{/if}
	</div>
</div>

{#if chat.ready && view.items.length > 0}<div class="fade" aria-hidden="true"></div>{/if}

{#if jumping}<div class="seeking" role="status"><Spinner size={14} />{t("메시지 위치로 이동 중…")}</div>
{:else if cameFrom}
	<div class="seeking back" in:fadeIn out:fadeOut>
		<button type="button" class="tap" onclick={backToGallery}><Icon name="arrow-left" />{t("모아보기로 돌아가기")}</button>
		<button type="button" class="tap close" onclick={() => (cameFrom = null)} aria-label={t("닫기")} data-tip={t("닫기")}><Icon name="x" /></button>
	</div>
{/if}
{#if showJump || detached}
	<button class="jump tap" onclick={() => toBottom(true)} in:fadeIn out:fadeOut aria-label={t("최신 메시지로 이동")} data-tip={t("최신 메시지로 이동")}>
		<Icon name="arrow-down" />
	</button>
{/if}

<style>
	/* The reply being written is rebuilt every frame and only grows at its end. As a scroll anchor it made a reader above the
	   bottom creep down with the stream (the browser kept "correcting" for nodes that were replaced), so it is left out. */
	.unit.live {
		overflow-anchor: none;
	}
	.newer {
		display: flex;
		justify-content: center;
		padding: 8px 0;
		margin-bottom: 32px; /* clear the jump-to-latest button */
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
	.earlier,
	.day {
		display: flex;
		align-items: center;
	}
	.earlier {
		gap: 12px;
		min-height: var(--control-h-sm);
		margin-bottom: 8px;
		color: var(--text-dim);
		font-size: var(--fs-sm);
	}
	.earlier > :global(.btn) {
		gap: 4px;
		border-radius: var(--radius-pill);
		background: var(--bg-group);
		color: var(--text);
	}
	.day {
		gap: 12px;
		margin: 16px 0 8px;
		font-size: var(--fs-2xs);
		line-height: 16px;
		color: var(--text-faint);
	}
	.day:first-child {
		margin-top: 0;
	}
	.earlier::before,
	.earlier::after,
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
	/* The marker still needs to stand apart from tool activity when the paths wrap. */
	.change {
		container: folder-change / inline-size;
	}
	.change::before,
	.change::after {
		min-width: 12px;
	}
	.workdir::before,
	.workdir::after {
		background: color-mix(in srgb, var(--info) 32%, transparent);
	}
	.change-summary {
		display: flex;
		align-items: center;
		justify-content: center;
		flex-wrap: wrap;
		gap: 4px 12px;
		min-width: 0;
		padding: 4px 8px;
		border-radius: var(--radius-sm);
		color: var(--text);
		font-size: var(--fs-xs);
		line-height: 20px;
	}
	.workdir .change-summary { background: color-mix(in srgb, var(--info-soft) 75%, transparent); }
	.settings .change-summary { background: var(--bg-hover); }
	.change .cl {
		min-width: 0;
		font-weight: 500;
		word-break: keep-all;
		overflow-wrap: anywhere;
	}
	.change .cl > :global(svg) {
		flex: none;
		align-self: flex-start;
		margin-top: 2px; /* centre the 16px icon on the first 20px line */
		width: 16px;
		height: 16px;
	}
	.workdir .cl > :global(svg) { color: var(--info); }
	.settings .cl > :global(svg) { color: var(--text-dim); }
	.pref {
		display: flex;
		align-items: center;
		justify-content: center;
		flex-wrap: wrap;
		gap: 0 8px;
		max-width: 100%;
		text-align: center;
		word-break: keep-all;
		overflow-wrap: anywhere;
		color: var(--text-dim);
	}
	.pref strong { color: var(--text); font-weight: 600; }
	.returning > :global(svg) {
		translate: 0 -1px; /* the reply hook's ink sits 1px below the label at 16px */
	}
	.peer {
		display: flex;
		min-width: 0;
		max-width: 12em;
		align-self: flex-start;
	}
	/* Shorten the handle first, but leave it 72px alongside the icon and two gaps. */
	.peer + .action { flex: none; max-width: calc(100% - 96px); }
	.actor, .dot { color: var(--text-dim); }
	@container folder-change (max-width: 480px) {
		.change-summary {
			flex-direction: column;
		}
		.change .cl, .paths { max-width: 100%; }
	}
	.peer :global(.tok) { top: 0; font-size: inherit; }
	.paths {
		display: flex;
		align-items: center;
		min-width: 0;
		gap: 8px;
		color: var(--text-dim);
	}
	.paths bdi {
		/* Share tight space equally, returning unused width when one name is short. */
		flex: 1 1 0;
		max-width: max-content;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	.paths > :global(svg) {
		translate: 0 1px; /* centre the arrow on lowercase mono folder names */
	}
	.paths bdi:last-child {
		color: var(--text);
		font-weight: 600;
	}
	.paths :global(svg),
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
		container: notice-actions / inline-size;
		margin: 8px 0;
	}
	.seeking {
		position: absolute;
		top: 12px;
		left: 50%;
		translate: -50% 0;
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 12px;
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-control);
		background: var(--bg-elev);
		color: var(--text-dim);
		font-size: var(--fs-sm);
		line-height: 20px;
		z-index: 5;
	}
	.back {
		gap: 0;
		padding: 0;
		overflow: hidden;
		white-space: nowrap;
	}
	.back button {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 8px;
		height: 36px;
		padding: 0 12px;
		color: var(--text);
	}
	.back .close {
		width: 36px;
		padding: 0;
		border-left: 1px solid var(--border);
		color: var(--text-dim);
	}
	.back button:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: -2px;
	}
	.back :global(svg) {
		width: 16px;
		height: 16px;
	}
	@media (hover: hover) {
		.back button:hover {
			background: var(--bg-hover);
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
	.jump:is(:active, :global([data-touch-press])) {
		scale: var(--press-scale, 0.96);
		background-color: var(--bg-press);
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
	@media (max-height: 480px) {
		/* Keep retry reachable even in the shallow body of a landscape peek. */
		.loaderr { padding: 0; flex-flow: row wrap; justify-content: center; }
		.loaderr p { overflow-wrap: anywhere; }
	}
	.loaderr :global(svg) {
		width: 28px;
		height: 28px;
		stroke: var(--danger);
		stroke-width: 1.8;
	}
</style>
