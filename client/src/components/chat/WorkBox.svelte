<script lang="ts">
	import { untrack } from "svelte";
	import { workFold } from "../../lib/work-fold";
	import ToolMark from "./ToolMark.svelte";
	import ToolStack from "./ToolStack.svelte";
	import { delegateModelName, delegateModelRef, modelRefName } from "../../lib/model-name";
	import { t } from "../../lib/i18n";
	import { collapseIn, collapseOut, easeEnter, easeExit, fadeIn, fadeOut, ms } from "../../lib/motion";
	import Icon from "../ui/Icon.svelte";
	import Markdown from "./Markdown.svelte";
	import ToolCard from "./ToolCard.svelte";
	import QuestionReply from "./QuestionReply.svelte";
	import { app } from "../../lib/store.svelte";
	import { getPane, paneModels } from "../../lib/pane";
	import { duration, fullTime } from "../../lib/format";
	import { isImageTool, toolLabel, toolSummary } from "../../lib/tools";
	import { workIcon, workSummary } from "../../lib/work-summary";
	import { peekLines } from "../../lib/peek-lines";
	import PaintingCanvas from "./PaintingCanvas.svelte";
	import type { Step, ToolRun } from "../../lib/types";

	/** `live`: the agent is still working and this box is the newest thing in the reply. */
	let { steps, live = false }: { steps: Step[]; live?: boolean } = $props();
	const uid = $props.id();

	function followThought(node: HTMLElement) {
		let following = true;
		let lastTop = 0;
		function onScroll() {
			// A queued scroll from our own write can arrive after the next chunk has grown.
			if (node.scrollTop === lastTop) return;
			lastTop = node.scrollTop;
			following = node.scrollHeight - node.clientHeight - lastTop < 2;
		}
		const resize = new ResizeObserver(() => {
			if (!following) return;
			// A reader can scroll before the browser dispatches the corresponding event.
			if (node.scrollTop < lastTop && node.scrollHeight - node.clientHeight - node.scrollTop >= 2) {
				onScroll();
				return;
			}
			node.scrollTop = node.scrollHeight;
			lastTop = node.scrollTop;
		});
		// The viewport stops growing at its cap, but the Markdown root keeps growing.
		resize.observe(node);
		if (node.firstElementChild) resize.observe(node.firstElementChild);
		node.addEventListener("scroll", onScroll);
		return { destroy() {
			resize.disconnect();
			node.removeEventListener("scroll", onScroll);
		} };
	}

	/** The "now" line's words change by fading in place: no vertical shift, so a new call that looks like the old one (bash after bash) does not wobble. */
	const rollIn = (_: Element) => ({ duration: ms("normal"), easing: easeEnter, css: (t: number) => `opacity:${t.toFixed(3)}` });
	const rollOut = (_: Element) => ({ duration: ms("fast"), easing: easeExit, css: (t: number) => `opacity:${t.toFixed(3)}` });

	const pane = getPane();
	const runOf = (id: string): ToolRun => (id && (pane.chat ?? app.chatOf(pane.id))?.tools[id]) || { state: "pending", output: "" };
	/** Per step: the tool's run state, or null for a thought. */
	const runs = $derived(steps.map((s) => (s.kind === "tool" ? runOf(s.id) : null)));
	const tools = $derived(steps.filter((s) => s.kind === "tool"));
	/**
	 * The name column of the opened rows: as wide as the longest tool name in this box, 4 to 8 characters of the mono font
	 * (bash … delegate, schedule), so every summary starts on one line. A longer name (a skill's) pushes only its own row:
	 * a wider column would eat the commands' room on a phone.
	 */
	const nameCh = $derived(Math.min(8, Math.max(4, ...tools.map((s) => toolLabel(s.name, s.args).length))));

	const awaitingIdx = $derived(runs.findIndex((r) => r?.state === "awaiting_input"));
	const runningIdx = $derived(live ? runs.findIndex((r) => r?.state === "running" || r?.state === "pending") : -1);
	const thinkingIdx = $derived(live ? steps.findIndex((s) => s.kind === "think" && !s.done) : -1);
	/** What the box is about right now: what needs the user, else what is running, else the open thought. */
	const cur = $derived(awaitingIdx >= 0 ? awaitingIdx : runningIdx >= 0 ? runningIdx : thinkingIdx);
	const active = $derived(awaitingIdx >= 0 || live);

	const settled = (r: ToolRun | null) => !!r && r.state !== "pending" && r.state !== "running" && r.state !== "awaiting_input";
	const finished = $derived(runs.filter(settled).length);
	const failed = $derived(runs.filter((r) => r && (r.state === "error" || (r.state === "done" && Number(r.details?.exitCode) > 0))).length);
	const total = $derived(runs.reduce((n, r) => n + (r?.durationMs ?? 0), 0));
	/** When the last call finished: the duration shows how long the work took, hovering it says on which day and at what time. */
	const endedAt = $derived(runs.reduce((n, r) => Math.max(n, r?.endedAt ?? 0), 0));
	const endedTitle = $derived(endedAt ? t("{when} 완료", { when: fullTime(endedAt) }) : undefined);

	/** The quiet line: what the calls did, kind by kind ("명령 4개 실행 및 웹 1회 검색"). While nothing but thoughts came yet, "생각 중". */
	const summary = $derived(active && !tools.length ? t("생각 중") : workSummary(steps));
	/** What kind of work the box holds at a glance: the icon of the kind the summary names first. */
	const icon = $derived(workIcon(steps));
	/** A box of one call (and no thoughts) also names what it touched, the way its card would. */
	const summaryOf = (step: Extract<Step, { kind: "tool" }>) => {
		if (step.name !== "delegate") return toolSummary(step.name, step.args);
		const run = runOf(step.id);
		const model = delegateModelRef(run.details, run.args?.model ?? step.args.model);
		return toolSummary(step.name, step.args, delegateModelName(paneModels(pane), model, run.state === "error", run.details));
	};
	const single = $derived(tools.length === 1 && steps.length === 1 && !active ? summaryOf(tools[0]!) : "");

	/**
	 * Folded by default; opening shows every step in place. The "expand work" setting (Ctrl/⌘+O) opens or folds every
	 * box at once; a box opened or folded by hand keeps that until the setting changes again.
	 */
	let open = $state(app.prefs.expandWork);
	let manual = $state(false);
	$effect.pre(() => {
		open = app.prefs.expandWork;
		manual = false;
	});
	function toggle() {
		manual = true;
		open = !open;
	}

	// A screenful of rows, or Ctrl+O across the transcript: don't measure and animate
	// every box's height. Keep the normal slide for short, individually toggled boxes.
	const slide = () => workFold(manual, steps.length).slide;
	const stepsIn = (node: Element) => slide() ? collapseIn(node) : { duration: 0 };
	const stepsOut = (node: Element) => slide() ? collapseOut(node) : { duration: 0 };

	// Decide only on insertion: finishing a call or crossing the size threshold
	// must not replace an already open result. Once visible, keep it until folded.
	let mounted = $state<boolean[]>([]);
	function defer(index: number) {
		return typeof IntersectionObserver !== "undefined" && index >= workFold(manual, steps.length).eager && settled(runs[index]);
	}
	let observer: IntersectionObserver | undefined;
	function deferCard(node: HTMLElement, index: number) {
		observer ??= new IntersectionObserver((entries) => {
			for (const entry of entries) {
				if (!entry.isIntersecting || !entry.target.isConnected) continue;
				mounted[Number((entry.target as HTMLElement).dataset.step)] = true;
			}
		}, { root: node.closest('[data-part="messages"]'), rootMargin: "480px 0px" });
		const io = observer;
		node.dataset.step = String(index);
		io.observe(node);
		return { destroy: () => io.unobserve(node) };
	}
	$effect(() => {
		if (!open) return;
		return () => {
			observer?.disconnect();
			observer = undefined;
			mounted = [];
		};
	});

	/** The step the "now" line names. Between two steps it stays on the tool that just finished instead of going blank. */
	const shown = $derived(cur >= 0 ? cur : active && steps.at(-1)?.kind === "tool" ? steps.length - 1 : -1);
	const now = $derived.by(() => {
		if (!active || shown < 0) return null;
		const s = steps[shown]!;
		if (s.kind === "think") return { key: `k${shown}`, tool: null, text: t("생각 중"), mono: false };
		return { key: `t${shown}`, tool: s, text: s.id ? summaryOf(s) || s.name : t("준비 중…"), mono: !!s.id };
	});
	/**
	 * Live preview: the last lines of what the box is about right now. Between two steps (nothing running, the
	 * next one not started) it keeps showing the step that just finished, so the preview is never an empty box.
	 */
	const PEEK_LINES = 2;
	const LINE_H = 18;
	/** Natural height of the preview text. Starts null so the first paint uses natural height (capped at PEEK_LINES) instead of 0px. */
	let peekH = $state<number | null>(null);
	const peekWin = $derived(peekH === null ? null : Math.min(peekH, PEEK_LINES * LINE_H));
	// long lines wrap, so keep more than fit; the box clips the top
	const tail = (text: string) => peekLines(text, PEEK_LINES * 3);
	const text = (v: unknown) => (typeof v === "string" ? v : "");
	const peekIdx = $derived(cur >= 0 ? cur : steps.length - 1);
	// A reload between two steps can land on a completed, deferred result. Only the one
	// active preview needs its text; folded history boxes must not hydrate their steps.
	$effect(() => {
		if (!active || open) return;
		const step = steps[peekIdx];
		if (step?.kind === "tool" && step.id && runs[peekIdx]?.deferredText?.status === "idle") {
			void (pane.chat ?? app.chatOf(pane.id))?.loadToolText(step.id).catch(() => {});
		}
	});
	const peek = $derived.by((): { lines: string[]; kind: "out" | "src" | "think" } => {
		const none = { lines: [], kind: "out" as const };
		if (!active) return none;
		const s = steps[peekIdx];
		if (!s) return none;
		if (s.kind === "think") return { lines: tail(s.text), kind: "think" };
		if (!s.id) return none;
		const out = tail(runs[peekIdx]?.output ?? "");
		if (out.length) return { lines: out, kind: "out" };
		const a = s.args;
		const src = s.name === "bash" ? text(a.command) : s.name === "write" ? text(a.content) : s.name === "edit" ? text(a.newText) : "";
		// a tool with nothing to show but its target (read, ls, grep …): say what it touched
		return { lines: tail(src || summaryOf(s)), kind: "src" };
	});
	/**
	 * Between two steps the next one has nothing to show yet (a call still preparing, a thought with no text), so `peek` is
	 * empty for a moment. Closing the preview and reopening it a frame later made the box and everything under it bounce;
	 * keep the last preview on screen until the new one has lines, and drop it only when the box stops being live.
	 */
	let held = $state<{ lines: string[]; kind: "out" | "src" | "think" }>({ lines: [], kind: "out" });
	$effect.pre(() => {
		if (!active) held = { lines: [], kind: "out" };
		else if (peek.lines.length) held = peek;
	});
	const shownPeek = $derived(peek.lines.length ? peek : active ? held : peek);
	/** The picture tool is the step being worked on: the box opens a canvas that fills in, instead of a text preview. */
	const painting = $derived.by(() => {
		if (!active) return false;
		const s = steps[peekIdx];
		return s?.kind === "tool" && isImageTool(s.name) && (runs[peekIdx]?.state === "running" || runs[peekIdx]?.state === "pending");
	});
	/**
	 * The picture of the step that just finished (a read picture, a screenshot, a drawn image), shown under the header
	 * only while the box is live: one at a time, replaced by the next step's. When the box settles it goes away, so
	 * pictures never pile up here; a generated picture reaches the user through the agent's reply.
	 */
	const drawn = $derived.by(() => {
		if (!active) return [];
		for (let i = steps.length - 1; i >= 0; i--) {
			if (steps[i].kind !== "tool") continue;
			// Only the latest tool step counts: a step without a picture (bash) must not bring back an older step's picture.
			return runs[i]?.state === "done" ? (runs[i]?.images ?? []) : [];
		}
		return [];
	});
	/** Who drew them: the image model the tool reports (provider/id), by its name when the server lists it. Shown when hovering the picture. */
	const drawnBy = $derived.by(() => {
		const ref = steps
			.flatMap((s, i) => (s.kind === "tool" && isImageTool(s.name) && runs[i]?.state === "done" ? [runs[i]!] : []))
			.map((r) => (typeof r.details?.model === "string" ? (r.details.model as string) : ""))
			.find(Boolean);
		return ref ? modelRefName(paneModels(pane), ref) : null;
	});
	const awaitingCall = $derived(awaitingIdx >= 0 ? (steps[awaitingIdx] as Extract<Step, { kind: "tool" }>) : null);
	/** The question the waiting call asks the user (ctx.ask); it is answered right here. */
	const question = $derived(awaitingIdx >= 0 ? runs[awaitingIdx]?.question : undefined);

	// Move the same form between the step and the summary so folding preserves draft answers.
	let inlineSlot = $state<HTMLDivElement>();
	function placeQuestion(node: HTMLElement) {
		const summary = node.parentElement!;
		$effect(() => {
			const target = open && inlineSlot ? inlineSlot : summary;
			if (node.parentElement !== target) target.appendChild(node);
		});
		return { destroy: () => node.remove() };
	}
</script>

<div class="work" data-fold class:live={active} class:warn={awaitingIdx >= 0}>
	{#if steps.length}
		<button class="sumrow" data-fold-toggle onclick={toggle} aria-expanded={open} aria-controls={uid}>
			{@render row()}
		</button>
	{:else}
		<div class="sumrow">{@render row()}</div>
	{/if}

	{#if now && !open}
		<!-- the icon stays put while the words fade in place: a new call of the same kind (bash after bash) must not make it blink -->
		<div class="now" aria-live="polite">
			{#if now.tool}<ToolMark id={now.tool.id} name={now.tool.name} args={now.tool.args} />{:else}<Icon name="brain" />{/if}
			<span class="nowwords">
				{#key now.key}
					<span class="nowtext" class:mono={now.mono} in:rollIn out:rollOut>{now.text}</span>
				{/key}
			</span>
		</div>
	{/if}

	{#if open}
		<div class="steps" id={uid} style:--name-w="{nameCh}ch" in:stepsIn out:stepsOut>
			{#each steps as s, i (i)}
				{#if s.kind === "think"}
					{@const thoughtText = s.text.trim()}
					<div class="thought">
						{#if steps.length > 1}<div class="thead"><Icon name="brain" /><span>{s.done ? t("생각 과정") : t("생각 중")}</span></div>{/if}
						{#if thoughtText}<div class="tbody" use:followThought><Markdown text={thoughtText} streaming={!s.done} /></div>{/if}
					</div>
				{:else if s.id}
					{@const lazy = untrack(() => defer(i))}
					{#if lazy && !mounted[i] && i !== awaitingIdx}
						<div class="pending-card" use:deferCard={i}></div>
					{:else}
						<ToolCard id={s.id} name={s.name} args={s.args} externalQuestion={i === awaitingIdx} />
					{/if}
					{#if i === awaitingIdx && question}
						<div class="inline-slot" bind:this={inlineSlot}></div>
					{/if}
				{:else}
					<div class="prep"><span class="dots" aria-hidden="true"><i></i><i></i><i></i></span> {t("도구 호출 준비 중…")}</div>
				{/if}
			{/each}
		</div>
	{:else if painting}
		<div class="canvas" in:collapseIn out:collapseOut><PaintingCanvas /></div>
	{:else if active && shownPeek.lines.length}
		<!-- A mouse shortcut to the same steps the summary line above opens (hidden from assistive tech on purpose). -->
		<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
		<div class="peek mono {shownPeek.kind}" data-fold-toggle onclick={toggle} aria-hidden="true" in:collapseIn out:collapseOut>
			<div class="pin" class:clip={peekH !== null && peekH > PEEK_LINES * LINE_H} style:height={peekWin === null ? undefined : `${peekWin}px`} style:max-height="{PEEK_LINES * LINE_H}px">
				<div class="inner" bind:clientHeight={peekH}>
					{#each shownPeek.lines as l, i (i)}
						<div class="pl">{l}</div>
					{/each}
				</div>
			</div>
		</div>
	{/if}

	{#if drawn.length}
		<div class="drawn" in:collapseIn out:collapseOut>
			{#each drawn as img, i (i)}
				<button class="zoom" onclick={() => app.openImage(drawn.map((m) => ({ src: `data:${m.mimeType};base64,${m.data}`, mimeType: m.mimeType })), i)} aria-label={t("이미지 크게 보기")}>
					<img src={`data:${img.mimeType};base64,${img.data}`} alt={t("이미지")} />
					{#if drawnBy}<span class="by">{drawnBy}</span>{/if}
				</button>
			{/each}
		</div>
	{/if}

	{#if awaitingCall && question}
		<div class="ask" use:placeQuestion in:fadeIn out:fadeOut>{#key `${awaitingCall.id}:${question.requestedAt}`}<QuestionReply id={awaitingCall.id} paneId={pane.id} question={question} />{/key}</div>
	{/if}
</div>

{#snippet row()}
	<span class="kind"><ToolStack calls={tools} fallback={icon} /></span>
	<span class="what" class:shimmer={active && awaitingIdx < 0}>{summary}</span>
	{#if single && !open}<span class="single mono">{single}</span>{/if}
	{#if awaitingIdx >= 0}
		<span class="need">{t("답변 필요")}</span>
	{:else if active}
		<span class="dots" role="status" aria-label={t("작업 중")}><i></i><i></i><i></i></span>
		{#if tools.length > 1}<span class="count mono">{finished}/{tools.length}</span>{/if}
	{:else}
		{#if failed}
			<!-- no check for work that went fine; a failure is only a short word in red, how many when there were several -->
			<span class="fail">{tools.length > 1 ? t("{n}개 실패", { n: failed }) : t("실패")}</span>
		{/if}
		{#if total}
			{#if endedAt}<time class="dur" datetime={new Date(endedAt).toISOString()} data-tip={endedTitle}>{duration(total)}</time>
			{:else}<span class="dur">{duration(total)}</span>{/if}
		{/if}
	{/if}
	{#if steps.length}<span class="chev" class:open><Icon name="chevron-right" /></span>{/if}
{/snippet}

<style>
	/* No card: the work sits in the text column as one quiet line, the way a footnote would */
	.work {
		margin: 8px 0;
	}
	/* as wide as its text (up to the column), starting on the column's left line like the paragraphs around it */
	.sumrow {
		display: flex;
		align-items: center;
		gap: 8px;
		max-width: calc(100% + 16px);
		margin-left: -8px; /* optical: aligns the 16px icon with the text column while giving 8px hover padding */
		padding: 4px 8px;
		border-radius: var(--radius-sm);
		font-size: var(--fs-sm);
		line-height: 20px;
		color: var(--text-dim);
		text-align: left;
		transition: color var(--motion-fast) var(--ease-std), background-color var(--motion-fast) var(--ease-std);
	}
	@media (hover: hover) {
		button.sumrow:hover {
			color: var(--text);
			background-color: var(--bg-hover);
		}
		button.sumrow:hover .chev {
			color: var(--text-dim);
		}
	}
	button.sumrow:is(:active, :global([data-touch-press])):not(:disabled) {
		background-color: var(--bg-press);
	}
	/* the summary keeps its words; only when the column is too narrow for it alone does it shrink to an ellipsis */
	.what {
		flex: 0 1 auto;
		min-width: 0;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
		font-weight: 500;
	}
	/* basis 0: what one call touched takes only the room the summary leaves, so it is the part that gets cut */
	.single {
		flex: 1 1 0;
		min-width: 0;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
		font-size: var(--fs-xs);
		color: var(--text-faint);
	}
	.count,
	/* an even 16px box like the dot (8) and the arrow (16): the 11px text's own 17.05px height is odd */
	.dur {
		flex: none;
		font-size: var(--fs-2xs);
		line-height: 16px;
		font-variant-numeric: tabular-nums;
		color: var(--text-faint);
	}
	.kind,
	.chev {
		flex: none;
		display: grid;
		place-items: center;
		width: 16px;
		height: 16px;
		color: var(--text-faint);
	}
	/* overlapping marks grow the slot to the right; the first one keeps the single icon's place over the guide line */
	.kind {
		width: auto;
		min-width: 16px;
		place-items: center start;
	}
	.kind :global(svg),
	.chev :global(svg) {
		width: 16px;
		height: 16px;
		stroke-width: 2;
	}
	/* the same 16px glyph and stroke as the "now" line's icon right under it, so both sit on the guide line's centre */
	.kind :global(svg) {
		stroke-width: 1.8;
	}
	.chev {
		transition: transform var(--motion-fast) var(--ease);
	}
	.chev.open {
		transform: rotate(90deg);
	}
	/* the light notice on a folded box: a short word, the same size as the time next to it */
	.fail {
		flex: none;
		font-size: var(--fs-2xs);
		line-height: 16px;
		color: var(--danger);
	}
	.need {
		flex: none;
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--warn);
	}
	.dots {
		color: var(--text-faint);
	}

	/* the step being worked on: its icon and one line of what it does, cut short rather than wrapped */
	.now {
		display: flex;
		align-items: center;
		gap: 8px;
		height: 20px;
		min-width: 0;
		color: var(--text-dim);
	}
	.now :global(svg) {
		flex: none;
		width: 16px;
		height: 16px;
		stroke-width: 1.8;
		color: var(--text-faint);
	}
	.warn .now :global(svg) {
		color: var(--warn);
	}
	/* the old and the new words cross-fade on top of each other in this box */
	.nowwords {
		position: relative;
		flex: 1 1 auto;
		min-width: 0;
		height: 20px;
	}
	.nowtext {
		position: absolute;
		inset: 0;
		min-width: 0;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
		font-size: var(--fs-xs);
		line-height: 20px;
	}

	/* the live preview and the opened steps hang off one thin hairline under the 16px icon's centre (8 - 1/2 ≈ 7) */
	.peek,
	.steps {
		margin-left: 7px; /* optical: puts the 1px guide line under the centre of the 16px icon above */
		padding-left: 16px;
		border-left: 1px solid var(--border);
	}
	.peek {
		margin-top: 4px;
		cursor: pointer;
		font-size: var(--fs-xs);
		line-height: 18px;
		color: var(--text-dim);
		overflow: hidden;
	}
	/* as tall as its text, up to two lines, newest at the bottom: past that, older text scrolls off the top under a soft fade */
	.pin {
		display: flex;
		flex-direction: column;
		justify-content: flex-end;
		overflow: hidden;
		/* no height transition: the window follows the streaming text every frame, so a transition restarts constantly and, with the
		   pinned scroll re-placed on each resize, made the whole view shake (WebKit/macOS) */
		contain: layout paint;
	}
	.pin.clip {
		mask-image: linear-gradient(to bottom, transparent 0, #000 12px);
	}
	.inner {
		flex: none;
	}
	.pl {
		flex: none;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.pl:last-child {
		color: var(--text);
	}
	.peek.think {
		font-family: inherit;
		font-style: italic;
	}
	/* even 4px rhythm between thoughts and tool rows under the hairline */
	.steps {
		display: flex;
		flex-direction: column;
		gap: 4px;
		margin-top: 4px;
		margin-bottom: 8px;
	}
	.pending-card {
		height: 28px; /* ToolCard .head: 4 + 20 + 4 */
	}
	.steps > :global(:first-child) {
		margin-top: 0;
	}
	.steps > :global(:last-child) {
		margin-bottom: 0;
	}

	/* a question waiting for the user keeps its warn-tinted frame: the one part of the box that asks for attention */
	.ask {
		margin-top: 8px;
		border: 1px solid var(--warn);
		border-radius: var(--radius);
		overflow: hidden;
	}
	.inline-slot :global(.ask) {
		margin: 0 0 8px 24px;
	}
	.ask :global(.reply) {
		border-top: 0;
	}

	/* the canvas and the latest live picture sit under the summary line, so the box visibly grows to hold them */
	.canvas {
		padding: 8px 0 0;
	}
	.drawn {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		padding: 8px 0 0;
	}
	.drawn .zoom {
		position: relative;
		display: block;
		overflow: hidden;
		padding: 0;
		border-radius: var(--radius);
		cursor: zoom-in;
		animation: develop var(--motion-slow) var(--ease) both;
	}
	.drawn img {
		display: block;
		max-width: 100%;
		max-height: 320px;
		border-radius: var(--radius);
	}
	/* who drew it: a caption over the picture's lower edge, shown while the pointer is on it (always on touch screens, which cannot hover) */
	.drawn .by {
		position: absolute;
		left: 0;
		right: 0;
		bottom: 0;
		padding: 24px 8px 8px;
		background: linear-gradient(to top, rgb(0 0 0 / 0.62), transparent);
		color: #fff;
		font-size: var(--fs-xs);
		line-height: 1.3;
		text-align: left;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		opacity: 0;
		transform: translateY(4px);
		pointer-events: none;
		transition: opacity var(--motion-fast) var(--ease-std), transform var(--motion-fast) var(--ease-std);
	}
	.drawn .zoom:hover .by,
	.drawn .zoom:focus-visible .by {
		opacity: 1;
		transform: none;
	}
	@media (pointer: coarse) {
		.drawn .by {
			opacity: 1;
			transform: none;
		}
	}
	/* the picture develops: it comes in sharp from a soft, slightly zoomed-in state, like the canvas resolving */
	@keyframes develop {
		from {
			opacity: 0;
			filter: blur(14px);
			transform: scale(1.04);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.drawn .zoom {
			animation: none;
		}
	}

	/* a thought is a line like a call (icon, words), its text under it in compact markdown */
	.thought {
		min-width: 0;
	}
	.thead {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 4px 0;
		font-size: var(--fs-xs);
		font-weight: 500;
		line-height: 20px;
		color: var(--text-faint);
	}
	.thead :global(svg) {
		flex: none;
		width: 16px;
		height: 16px;
		stroke-width: 1.8;
		color: var(--text-faint);
	}
	.tbody {
		padding: 0 0 4px 24px; /* 24: under the words, past the 16px icon and its 8px gap */
		color: var(--text-dim);
		font-size: var(--fs-xs);
		line-height: 20px;
		max-height: 300px;
		overflow-x: hidden;
		overflow-y: auto;
	}
	.tbody :global(.md) {
		line-height: 20px;
	}
	.tbody :global(.md p),
	.tbody :global(.md ul),
	.tbody :global(.md ol),
	.tbody :global(.md blockquote) {
		margin: 0 0 8px;
	}
	.tbody :global(.md > :last-child) {
		margin-bottom: 0;
	}
	.tbody :global(.md :not(pre) > code) {
		font-size: var(--fs-2xs);
	}
	/* a call still being written: the same line, three dots in the icon's 16px place */
	.prep {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 4px 0;
		color: var(--text-dim);
		font-size: var(--fs-xs);
		line-height: 20px;
	}
	.prep .dots {
		width: 16px;
		justify-content: center;
	}
</style>
