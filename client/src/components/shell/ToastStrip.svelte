<script lang="ts">
	import type { Activity } from "../../lib/activity";
	import type { Notice, Toast } from "../../lib/feedback.svelte";
	import { t } from "../../lib/i18n";
	import type { IconName } from "../../lib/icons";
	import { surfaceIn, surfaceOut, swipeOut } from "../../lib/motion";
	import { sessionTitle } from "../../lib/session-title";
	import { app } from "../../lib/store.svelte";
	import { layoutToastStack, STACK_DEFAULT_HEIGHT } from "../../lib/toast-stack";
	import { swipeAxis, swipeOpacity, swipeRelease } from "../../lib/toast-swipe";
	import Badge from "../ui/Badge.svelte";
	import CountdownClose from "../ui/CountdownClose.svelte";
	import Icon from "../ui/Icon.svelte";
	import AgentBadge from "./AgentBadge.svelte";

	const TONE_ICON: Record<Toast["tone"], IconName> = {
		info: "info",
		ok: "check",
		warn: "alert",
		error: "alert-circle",
	};

	type DeckEntry = { kind: "toast"; item: Toast } | { kind: "notice"; item: Notice };

	/**
	 * Floating rounded toast deck, shared by the global tray (Toasts) and a pane's own (SessionToasts).
	 * Renders both standard toasts and agent completion/failure notices in one unified stack.
	 * Each card follows the width of the chat composer (`--content-w`, clamped to the pane/device width).
	 * Multiple items stack into a compact deck with 8px peeks; hovering (desktop), tapping the cards behind (touch),
	 * or focusing expands the deck, reveals clamped text and pauses auto-dismiss while reading.
	 */
	let {
		toasts,
		notices = [],
		compact = false,
		fit = false,
		from = "top",
	}: { toasts: Toast[]; notices?: Notice[]; compact?: boolean; fit?: boolean; from?: "top" | "bottom" } = $props();

	const ordered = $derived<DeckEntry[]>(
		[...toasts.map((item): DeckEntry => ({ kind: "toast", item })), ...notices.map((item): DeckEntry => ({ kind: "notice", item }))].sort(
			(a, b) => rankOf(b) - rankOf(a),
		),
	);
	const ids = $derived(ordered.map((e) => e.item.id));
	const dyIn = $derived(from === "bottom" ? 20 : -20);
	const dyOut = $derived(from === "bottom" ? 16 : -16);
	const defaultH = $derived(compact ? 40 : STACK_DEFAULT_HEIGHT);

	let stackEl = $state<HTMLDivElement | null>(null);
	let hovered = $state(false);
	let pinned = $state(false);
	let focused = $state(false);
	let heights = $state<Record<number, number>>({});
	let widths = $state<Record<number, number>>({});

	/** The card under a finger (or mouse) being swiped sideways, and how far it has moved. */
	let drag = $state<{ id: number; dx: number } | null>(null);

	const revealFull = $derived(hovered || pinned || focused);
	const expanded = $derived(ordered.length > 1 && revealFull);
	const paused = $derived(ordered.length > 0 && (revealFull || drag !== null));
	const layout = $derived(layoutToastStack(ids, heights, expanded, from, defaultH));
	const slotById = $derived(new Map(layout.items.map((item) => [item.id, item])));

	const frontId = $derived(ordered[0]?.item.id);
	const frontW = $derived(frontId !== undefined ? widths[frontId] : undefined);
	const frontH = $derived(frontId !== undefined ? heights[frontId] : undefined);
	const stackW = $derived.by(() => {
		if (!ordered.length) return 0;
		if (!expanded) return frontW ?? 0;
		let max = 0;
		for (const entry of ordered) max = Math.max(max, widths[entry.item.id] ?? 0);
		return max;
	});

	// Clear interaction states once all items are dismissed (removing a hovered card can skip pointerleave).
	$effect(() => {
		if (ordered.length === 0) {
			if (pinned) pinned = false;
			if (hovered) hovered = false;
			if (focused) focused = false;
		}
	});

	// Prune stale measurements for dismissed items.
	$effect(() => {
		const live = new Set(ids);
		for (const key of Object.keys(heights)) {
			const id = Number(key);
			if (!live.has(id)) {
				delete heights[id];
				delete widths[id];
			}
		}
	});

	// Pause auto-dismiss timers while the user is reading the stack, and always resume on leave or unmount.
	$effect(() => {
		if (!paused) return;
		const snapshot = ordered.map((e) => ({ kind: e.kind, id: e.item.id }));
		for (const e of snapshot) {
			if (e.kind === "toast") app.feedback.pauseToast(e.id);
			else app.feedback.pauseNotice(e.id);
		}
		return () => {
			for (const e of snapshot) {
				if (e.kind === "toast") app.feedback.resumeToast(e.id);
				else app.feedback.resumeNotice(e.id);
			}
		};
	});

	// Dismiss touch-expanded deck when tapping anywhere outside the stack.
	$effect(() => {
		if (!pinned) return;
		const onOutside = (e: PointerEvent) => {
			if (!stackEl?.contains(e.target as Node | null)) pinned = false;
		};
		window.addEventListener("pointerdown", onOutside, true);
		return () => window.removeEventListener("pointerdown", onOutside, true);
	});

	function measureCard(node: HTMLElement, id: number) {
		const update = () => {
			// .card wraps .inner with a 1px border on each side; include those 2px so stacked clipping and 8px gaps stay exact
			const h = Math.ceil(node.offsetHeight) + 2;
			const w = Math.ceil(node.offsetWidth) + 2;
			if (h > 2 && heights[id] !== h) heights[id] = h;
			if (w > 2 && widths[id] !== w) widths[id] = w;
		};
		update();
		const ro = new ResizeObserver(update);
		ro.observe(node);
		return {
			destroy() {
				ro.disconnect();
			},
		};
	}

	/** Give keyboard users a scroll stop only for messages longer than the expanded card. */
	function scrollMessage(node: HTMLElement) {
		const update = () => {
			if (!node.classList.contains("clamped") && node.scrollHeight > node.clientHeight + 1) node.tabIndex = 0;
			else node.removeAttribute("tabindex");
		};
		const ro = new ResizeObserver(update);
		ro.observe(node);
		return { destroy: () => ro.disconnect() };
	}

	function rankOf(e: DeckEntry): number {
		return e.kind === "toast" ? (e.item.rank ?? e.item.id) : e.item.id;
	}
	function dismiss(entry: DeckEntry) {
		if (entry.kind === "toast") app.feedback.dismissToast(entry.item.id);
		else app.feedback.dismissNotice(entry.item.id);
	}

	/* ---------- swipe to dismiss: the card follows the pointer sideways; far or fast enough and it leaves that way ---------- */
	/** Cards let go past the dismiss line: where they were and which way, so their exit carries on from there. */
	const swiped = new Map<number, { from: number; dir: -1 | 1 }>();
	let track: { id: number; x: number; y: number; t: number; vx: number; axis: "x" | "y" | null; pointer: number } | null = null;
	/** A swipe ends in a click on whatever is under the pointer (the notice's button, the card): swallow a click until then. */
	let swallowUntil = 0;

	// The card under the finger can leave mid-drag (its time ran out, another one dismissed it): drop the gesture with it,
	// or `drag` would keep every other countdown paused.
	$effect(() => {
		const live = new Set(ids);
		if (track && !live.has(track.id)) track = null;
		if (drag && !live.has(drag.id)) drag = null;
		for (const id of swiped.keys()) if (!live.has(id)) swiped.delete(id);
	});

	function onSwipeDown(entry: DeckEntry, e: PointerEvent) {
		// a new primary press always starts over: a gesture whose pointerup never came cannot block the next one
		if (!e.isPrimary || e.button !== 0) return;
		swallowUntil = 0; // nor may the click an earlier swipe never sent cost this press its own
		drag = null;
		track = { id: entry.item.id, x: e.clientX, y: e.clientY, t: e.timeStamp, vx: 0, axis: null, pointer: e.pointerId };
	}
	function onSwipeMove(e: PointerEvent) {
		if (!track || e.pointerId !== track.pointer) return;
		const dx = e.clientX - track.x;
		if (track.axis === null) {
			track.axis = swipeAxis(dx, e.clientY - track.y);
			if (track.axis === "y") return void (track = null);
			if (track.axis === null) return;
			(e.currentTarget as Element).setPointerCapture(e.pointerId);
		}
		const prev = drag?.id === track.id ? drag.dx : 0;
		const dt = Math.max(1, e.timeStamp - track.t);
		track.vx = 0.6 * ((dx - prev) / dt) + 0.4 * track.vx; // smoothed, so one jittery last event does not decide a flick
		track.t = e.timeStamp;
		drag = { id: track.id, dx };
	}
	function onSwipeEnd(entry: DeckEntry, e: PointerEvent) {
		if (!track || e.pointerId !== track.pointer) return;
		const moved = drag?.id === track.id ? drag.dx : 0;
		const vx = e.type === "pointercancel" ? 0 : track.vx;
		const wasSwipe = track.axis === "x";
		track = null;
		if (!wasSwipe) return;
		swallowUntil = performance.now() + 300; // the click lands right after pointerup; a later one is a real click
		const card = e.currentTarget as HTMLElement;
		const dir = swipeRelease(moved, vx, card.offsetWidth);
		if (dir !== 0 && ids.includes(entry.item.id)) {
			swiped.set(entry.item.id, { from: moved, dir });
			dismiss(entry);
		}
		drag = null; // a kept card springs back through the .card transform transition
	}
	function onClickCapture(e: MouseEvent) {
		if (performance.now() > swallowUntil) return;
		swallowUntil = 0;
		e.stopPropagation();
		e.preventDefault();
	}
	/** A card's exit: sideways from where a swipe let go, else the deck's usual lift-and-fade. */
	function leave(node: Element, id: number) {
		const s = swiped.get(id);
		if (!s) return surfaceOut(node, { y: dyOut });
		swiped.delete(id);
		return swipeOut(node, s);
	}

	function onPointerEnter(e: PointerEvent) {
		if (e.pointerType === "mouse") hovered = true;
	}
	function onPointerLeave(e: PointerEvent) {
		if (e.pointerType === "mouse") hovered = false;
	}
	function onFocusOut(e: FocusEvent) {
		if (!stackEl?.contains(e.relatedTarget as Node | null)) focused = false;
	}
	function onCardClick(e: MouseEvent) {
		if ((e.target as Element | null)?.closest("button")) return;
		if (ordered.length > 1 && !expanded) {
			pinned = true;
			return;
		}
		// Single toast whose message is clamped past 2 lines: tap reveals the full message.
		if (ordered.length === 1 && !pinned) {
			const msg = (e.currentTarget as HTMLElement | null)?.querySelector<HTMLElement>(".msg");
			if (msg && msg.scrollHeight > msg.clientHeight + 1) pinned = true;
		}
	}
	/** Only the front card of a folded deck takes clicks, so this is always the notice being read: open it on the first tap. */
	function onNoticeClick(n: Notice, e: MouseEvent) {
		app.feedback.dismissNotice(n.id);
		app.openNoticeSession(n.sid, n.server, e.ctrlKey || e.metaKey, n.tone);
	}
	function noticeTitle(n: Notice): string {
		const s = app.sessionAny(n.sid, n.server ?? app.serverId ?? undefined);
		return s ? sessionTitle(s.title) : t("제목 없음");
	}
	function noticeCardTone(tone: Notice["tone"]): Toast["tone"] {
		if (tone === "failed") return "error";
		if (tone === "asking") return "warn";
		return "ok";
	}
	function noticeBadgeState(tone: Notice["tone"]): Activity {
		if (tone === "failed") return "failed";
		if (tone === "asking") return "asking";
		return "done";
	}
	function noticeVerdict(tone: Notice["tone"]): string {
		if (tone === "failed") return t("실패");
		if (tone === "asking") return t("확인 필요");
		if (tone === "restored") return t("복원됨");
		return t("완료");
	}
	function toastAction(item: Toast): Toast["action"] {
		if (item.action) return item.action;
		if (!compact && item.sid && !app.visibleIds.includes(item.sid) && app.session(item.sid)) {
			const target = item.sid;
			return {
				label: t("대화로 이동"),
				run: () => {
					app.dismissOverlaysForNavigation();
					void app.openSession(target);
				},
			};
		}
		return undefined;
	}
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
	class="deck"
	class:bottom={from === "bottom"}
	class:reading={revealFull}
	bind:this={stackEl}
	onpointerenter={onPointerEnter}
	onpointerleave={onPointerLeave}
	onfocusin={() => (focused = true)}
	onfocusout={onFocusOut}
>
	<div
		class="toast-stack"
		class:empty={ordered.length === 0}
		class:bottom={from === "bottom"}
		class:expanded
		class:stacked={ordered.length > 1 && !expanded}
		style:height="{layout.height}px"
	>
		{#if expanded || ordered.length > 1}
			<!-- the edges of the cards behind: a tap there unfolds the deck -->
			<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
			<div class="hit" onclick={() => { if (!expanded) pinned = true; }} style:width={stackW ? `${stackW}px` : null} aria-hidden="true"></div>
		{/if}
		{#each ordered as entry (entry.item.id)}
			{@const slot = slotById.get(entry.item.id)}
			{@const tone = entry.kind === "toast" ? entry.item.tone : noticeCardTone(entry.item.tone)}
			{@const dragX = drag?.id === entry.item.id ? drag.dx : null}
			{#if slot}
				<div
					class="slot"
					inert={slot.behind}
					class:hidden={slot.hidden}
					class:behind={slot.behind}
					style:z-index={slot.z}
					style:opacity={slot.opacity}
					style:transform="translate3d(0, {slot.y}px, 0) scale({slot.scale})"
				>
					<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_noninteractive_element_interactions -->
					<div
						class="card {tone}"
						class:compact
						class:fit
						class:behind={slot.behind}
						class:clickable={entry.kind === "notice" && !slot.behind}
						class:expandable={ordered.length > 1 && !expanded && !slot.behind}
						class:dragging={dragX !== null}
						role={tone === "error" ? "alert" : "status"}
						data-own-swipe
						style:width={slot.behind && frontW ? `${frontW}px` : null}
						style:min-width={slot.behind && frontW ? "0" : null}
						style:height={slot.behind && frontH ? `${frontH}px` : null}
						style:transform={dragX !== null ? `translateX(${dragX}px)` : null}
						style:opacity={dragX !== null ? swipeOpacity(dragX, widths[entry.item.id] ?? 0) : null}
						in:surfaceIn|global={{ y: dyIn }}
						out:leave|global={entry.item.id}
						onpointerdown={(e) => onSwipeDown(entry, e)}
						onpointermove={onSwipeMove}
						onpointerup={(e) => onSwipeEnd(entry, e)}
						onpointercancel={(e) => onSwipeEnd(entry, e)}
						onclickcapture={onClickCapture}
						onclick={onCardClick}
					>
						{#if entry.kind === "toast"}
							{@const item = entry.item}
							{@const act = toastAction(item)}
							<div class="inner" class:plain={from === "top" && !act && (item.count ?? 1) === 1} use:measureCard={item.id}>
								<span class="tone-ic" aria-hidden="true">
									<Icon name={item.icon ?? TONE_ICON[item.tone]} />
								</span>
								<div class="body">
									<span class="msg" class:clamped={!revealFull} use:scrollMessage>{item.text}</span>
									{#if (item.count ?? 1) > 1}
										<!-- keyed on the count: each repeat lands with the same short drop as a new card, no shake -->
										{#key item.count}
											<span class="count" in:surfaceIn={{ y: -4 }}>
												<Badge size="sm" mono tone={item.tone === "error" ? "danger" : item.tone === "info" ? "neutral" : item.tone} title={t("같은 알림 {n}번", { n: item.count ?? 1 })}>×{item.count}</Badge>
											</span>
										{/key}
									{/if}
									{#if act}
										<button
											type="button"
											class="act"
											onclick={() => {
												act.run();
												app.feedback.dismissToast(item.id);
											}}
										>
											{act.label}
										</button>
									{/if}
								</div>
								<!-- a repeat restarts the time left, so the ring starts over with it -->
								{#key item.rank}
									<CountdownClose ms={item.ms} {paused} onclick={() => app.feedback.dismissToast(item.id)} />
								{/key}
							</div>
						{:else}
							{@const notice = entry.item}
							<div class="inner notice-inner" use:measureCard={notice.id}>
								<button type="button" class="go wide" data-tip={noticeTitle(notice)} onclick={(e) => onNoticeClick(notice, e)}>
									<span class="badge-ic" aria-hidden="true">
										<AgentBadge id={notice.sid} state={noticeBadgeState(notice.tone)} size={18} server={notice.server} />
									</span>
									<span class="notice-title">{noticeTitle(notice)}</span>
									<span class="verdict">{noticeVerdict(notice.tone)}</span>
								</button>
								<CountdownClose ms={notice.ms} {paused} onclick={() => app.feedback.dismissNotice(notice.id)} />
							</div>
						{/if}
					</div>
				</div>
			{/if}
		{/each}
	</div>
</div>

<style>
	/* The measured stack keeps its full height. Scroll its viewport from the newest end,
	   including when the tray grows upwards over a modal. */
	.deck {
		position: relative;
		display: flex;
		flex-direction: column;
		min-height: 0;
		container-type: inline-size;
		pointer-events: none;
	}
	.deck.bottom { flex-direction: column-reverse; }
	.deck.reading {
		max-height: min(var(--tray-room, var(--dvh)), calc(var(--dvh) * 0.6));
		overflow-y: auto;
		overscroll-behavior: contain;
		scroll-padding-block: 8px;
	}
	.toast-stack {
		flex: none;
		position: relative;
		width: 100%;
		margin-inline: auto;
		pointer-events: none;
		transition: height var(--motion-normal) var(--ease);
	}
	/* Bridges the 8px gaps between cards while expanded/stacked so moving the pointer down the list never drops hover. */
	.hit {
		position: absolute;
		top: 0;
		bottom: 0;
		inset-inline: 0;
		margin-inline: auto;
		max-width: 100%;
		z-index: 0;
		pointer-events: auto;
	}
	.slot {
		position: absolute;
		top: 0;
		left: 0;
		right: 0;
		display: flex;
		justify-content: center;
		pointer-events: none;
		/* Pin scale to the bottom edge so cards peeking below a tall front card keep an exact 8px reveal regardless of height. */
		transform-origin: center bottom;
		transition:
			transform var(--motion-normal) var(--ease),
			opacity var(--motion-fast) var(--ease);
	}
	.toast-stack.bottom .slot {
		top: auto;
		bottom: 0;
		transform-origin: center top;
	}
	.slot.hidden {
		pointer-events: none;
	}
	.card {
		--tone: var(--text-faint);
		pointer-events: auto;
		/* Keep lines readable and all close targets aligned with the composer. */
		width: min(var(--content-w), 100%);
		max-width: 100%;
		border-radius: var(--radius-panel);
		/* elevated rounded card tinted subtly with its tone */
		background: color-mix(in srgb, var(--tone) 12%, var(--bg-lift));
		border: 1px solid color-mix(in srgb, var(--tone) 28%, var(--border-strong));
		color: var(--text);
		font-size: var(--fs-sm);
		line-height: 20px;
		/* pan-y: a vertical scroll still scrolls the page; sideways moves come to the swipe handlers */
		touch-action: pan-y;
		transition:
			width var(--motion-normal) var(--ease),
			height var(--motion-normal) var(--ease),
			border-color var(--motion-fast) var(--ease),
			transform var(--motion-normal) var(--ease),
			opacity var(--motion-normal) var(--ease);
	}
	/* the card sits under the finger while dragged; letting go springs it back through the transition above */
	.card.dragging {
		transition: none;
		user-select: none;
		cursor: grabbing;
	}
	.count {
		flex: none;
		display: inline-flex;
	}
	/* Over a modal there is no composer to align to: stay compact for short notices (still full-width inside phone gutters)
	   and cap at --content-w so long errors never stretch edge-to-edge across wide viewports. */
	.card.fit {
		width: fit-content;
		min-width: min(var(--modal-w-xs), 100%);
		max-width: min(var(--content-w), 100%);
	}
	.card.expandable {
		cursor: pointer;
	}
	.card.behind {
		overflow: hidden;
		pointer-events: none;
	}
	.card.behind .inner {
		opacity: 0;
	}
	.card.ok {
		--tone: var(--ok);
	}
	.card.warn {
		--tone: var(--warn);
	}
	.card.error {
		--tone: var(--danger);
	}
	.inner {
		display: flex;
		align-items: center;
		gap: 8px;
		min-height: 44px;
		padding: 4px 4px 4px 16px;
		max-width: 100%;
		transition: opacity var(--motion-fast) var(--ease);
	}
	.inner:not(.notice-inner) { align-items: flex-start; }
	/* Balance the 4px inset + 36px close target + 8px gap. Centre the group, not individual lines. */
	.inner.plain {
		padding-left: 48px;
	}
	.plain .tone-ic {
		margin-left: auto;
	}
	.plain .body {
		flex: 0 1 auto;
		margin-right: auto;
	}
	.inner :global(.close:focus-visible) {
		border-radius: var(--radius-control);
		outline-offset: -2px;
	}
	.card.compact .inner {
		min-height: 40px;
	}
	.notice-inner {
		padding: 4px 4px 4px 0;
		gap: 4px;
	}
	.go {
		flex: 1;
		min-width: 0;
		min-height: 36px;
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 0 8px 0 16px;
		border-radius: var(--radius-control);
		text-align: left;
		color: var(--text);
		font-size: var(--fs-sm);
		line-height: 20px;
		cursor: pointer;
	}
	.go:focus-visible { outline-offset: -2px; }
	.card.compact .go {
		min-height: 32px;
	}
	.badge-ic {
		flex: none;
		display: grid;
		place-items: center;
		width: 18px; /* matches AgentBadge size={18} */
		height: 18px; /* matches AgentBadge size={18} */
	}
	.notice-title {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-weight: 600;
		line-height: 20px;
	}
	.reading .notice-title {
		white-space: normal;
		overflow-wrap: anywhere;
	}
	.verdict {
		flex: none;
		font-size: var(--fs-xs);
		line-height: 16px;
		font-weight: 600;
		color: var(--tone);
		white-space: nowrap;
	}
	.tone-ic {
		flex: none;
		margin-top: 10px; /* 16px icon centred on the text and the 36px close target */
		display: grid;
		place-items: center;
		width: 16px;
		height: 16px;
		color: var(--tone);
	}
	.tone-ic :global(svg) {
		width: 16px;
		height: 16px;
	}
	.body {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 0;
	}
	.msg {
		flex: 1;
		min-width: 0;
		overflow-wrap: anywhere;
		word-break: keep-all;
	}
	.msg:not(.clamped) {
		max-height: min(200px, calc(var(--dvh) * 0.32));
		max-height: min(200px, round(down, calc(var(--dvh) * 0.32), 20px));
		overflow-y: auto;
		white-space: pre-wrap;
	}
	.msg.clamped {
		display: -webkit-box;
		-webkit-box-orient: vertical;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		overflow: hidden;
	}
	.act {
		flex: none;
		max-width: 40%;
		overflow-wrap: anywhere;
		margin-block: -4px; /* use the body's padding to enlarge the touch target */
		padding: 4px 8px;
		border-radius: var(--radius-control);
		color: var(--text);
		font-weight: 600;
		line-height: 20px;
		text-decoration: underline;
		text-underline-offset: 2px;
	}
	@media (hover: hover) {
		.act:hover {
			background: color-mix(in srgb, var(--tone) 16%, transparent);
		}
		.card.clickable:hover {
			border-color: color-mix(in srgb, var(--tone) 48%, var(--border-strong));
		}
	}
	@container (max-width: 560px) {
		.reading .go {
			display: grid;
			grid-template-columns: 18px minmax(0, 1fr); /* matches AgentBadge */
			gap: 4px 8px;
			padding-block: 8px;
		}
		.reading .badge-ic { align-self: start; }
		.reading .verdict { grid-column: 2; white-space: normal; overflow-wrap: anywhere; }
		.reading .notice-inner { align-items: flex-start; }
		.body {
			flex-wrap: wrap;
			gap: 8px;
		}
		.act {
			flex-basis: 100%;
			max-width: 100%;
			text-align: left;
			padding-inline: 0;
			min-height: 32px;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.toast-stack,
		.slot,
		.card,
		.inner {
			transition-duration: 0.01ms !important;
		}
	}
</style>
