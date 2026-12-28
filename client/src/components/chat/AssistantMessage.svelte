<script lang="ts">
	import { resultLinks } from "@shared/result-links";
	import IconButton from "../ui/IconButton.svelte";
	import { isAcpChat } from "../../lib/agent-family";
	import { localeTag, t } from "../../lib/i18n";
	import Markdown from "./Markdown.svelte";
	import QuestionReply from "./QuestionReply.svelte";
	import ToolCard from "./ToolCard.svelte";
	import WorkBox from "./WorkBox.svelte";
	import RunningUnder from "./RunningUnder.svelte";
	import ModelLogo from "../models/ModelLogo.svelte";
	import Notice from "../ui/Notice.svelte";
	import Button from "../ui/Button.svelte";
	import { app } from "../../lib/store.svelte";
	import { getPane } from "../../lib/pane";
	import { reveal } from "../../lib/reveal.svelte";
	import { CopyFlag } from "../../lib/copy-flag.svelte";
	import { onDestroy } from "svelte";
	import { compact, duration, formatCost, fullTime, shortDateTime, timeOfDay } from "../../lib/format";
	import { liveMessageTime } from "../../lib/minute-clock.svelte";
	import { formatRunError } from "../../lib/chat.svelte";
	import { canContinueRun, liveSegment, plainTextOf, replyActions, runningUnderText, segmentsOf, type Segment } from "../../lib/reply-blocks";
	import { modelDisplayName, modelRefHint } from "../../lib/model-name";
	import { replySpeed, tierLabel } from "../../lib/service-tier";
	import type { AssistantItem, Session } from "../../lib/types";
	import { tapTitle } from "../../lib/touch-hints";

	/**
	 * An answer: its text and work boxes in order, then (when it is done) copy / reply / branch / retry buttons and a
	 * line of stats. Several consecutive assistant messages answering one prompt (`turn`) read as one answer.
	 *
	 *  live  the agent is still writing it
	 *  sameModel  the next answer is by the same model and names it: this foot stays empty until hovered
	 *  last  the newest answer (the only one that can be retried or continued)
	 */
	let {
		item,
		turn = [],
		sameModel = false,
		last = false,
		live = false,
		session,
		paneId,
		onreply,
	}: { item: AssistantItem; turn?: AssistantItem[]; sameModel?: boolean; last?: boolean; live?: boolean; session: Session | undefined; paneId: string | null; onreply: (text: string) => void } = $props();

	const parts = $derived<AssistantItem[]>(turn.length ? turn : [item]);
	const tail = $derived(parts[parts.length - 1]);
	const plainText = $derived(plainTextOf(parts.flatMap((p) => p.blocks)));
	const reply = () => onreply(plainText);

	const copied = new CopyFlag();
	onDestroy(() => copied.dispose());

	/** Thoughts and tool calls between two pieces of text share one work box; text keeps its place around it. */
	// The last result goes back in, so the segments that did not change keep their identity (see segmentsOf).
	let lastSegments: Segment[] = [];
	const segments = $derived((lastSegments = segmentsOf(parts.flatMap((p) => p.blocks), live, lastSegments)));
	/** One box of a streaming reply is live: the newest, or the one whose call still runs under text written meanwhile. */
	const isRunning = (id: string) => {
		const s = chat?.tools[id]?.state;
		return s === "running" || s === "pending";
	};
	const liveSeg = $derived(liveSegment(segments, live, isRunning));
	/** Calls still running above the reply's closing text: named under it, so the reply does not look stopped. */
	const runningBelow = $derived(runningUnderText(segments, live, isRunning));
	/** When each block was written: the time its message (one model call) started. A text the reply went on from (a
	 *  progress note between tool calls) shows it underneath; the closing text has it in the foot. */
	const blockTs = $derived(parts.flatMap((p) => p.blocks.map(() => p.ts)));
	/** When a call started: seen live, else (a page opened mid-call) the start of the message that made it, a few seconds early at most. */
	const callStart = (id: string) => chat?.tools[id]?.startedAt ?? parts.find((p) => p.blocks.some((b) => b.type === "tool" && b.id === id))?.ts;
	const pane = getPane();
	const chat = $derived(pane.chat ?? app.chatOf(paneId));
	const canContinue = $derived(
		!pane.readonly &&
			!isAcpChat(session) &&
			canContinueRun({
				ready: chat?.ready ?? true,
				running: chat?.running ?? false,
				retrying: Boolean(chat?.retrying),
				compacting: chat?.compacting ?? false,
				closed: Boolean(session?.closed),
			}),
	);
	const actions = $derived(replyActions(tail, last, live, canContinue));
	/** The account's usage limit stopped this reply and no other account took over: offer to go on with another model. */
	const limitStop = $derived(!!tail?.limit && last && !live && !pane.readonly && !session?.closed && !(chat?.running ?? false));
	/** Another model is already chosen for this chat's next message (it goes there when the person sends). */
	const prepared = $derived(limitStop && !!app.nextConnection(session?.id ?? null));
	const ranTools = $derived(!!tail?.limit?.ranTools);
	/** "오후 3:37" today, "12월 13일 오후 3:37" on another day. */
	const resetLabel = (ts: number) => (new Date(ts).toDateString() === new Date().toDateString() ? timeOfDay(ts) : shortDateTime(ts));
	const resetsAt = $derived(tail?.limit?.resetsAt && tail.limit.resetsAt > Date.now() ? tail.limit.resetsAt : undefined);
	/** A model that cannot think shows "off" instead of the session's level, which it ignores. */
	const tailModel = $derived(tail ? app.models.find((m) => m.provider === tail.provider && m.id === tail.model) : undefined);
	/** The name the model is registered under on this server ("Echo"), else its id as the reply recorded it ("echo-model"). */
	const modelName = $derived(modelDisplayName(app.models, tail?.provider, tail?.model));
	const tokens = $derived(parts.reduce((n, p) => n + (p.tokens ?? 0), 0));
	const turnCost = $derived(parts.reduce((n, p) => n + (p.usage?.cost?.total ?? 0), 0));
	const costLabel = $derived(formatCost(turnCost));
	const took = $derived(parts.reduce((n, p) => n + (p.durationMs ?? 0), 0));
	/** The reasoning level the reply ran at: "off" for a model that cannot think (it ignores the session's level). */
	const level = $derived(tailModel && !tailModel.reasoning ? "off" : (tail?.thinkingLevel ?? ""));
	/** Speed label when non-default (or when OpenRouter fell back to another tier than requested). */
	const speed = $derived(replySpeed(parts, tail));
	const hasSpeed = $derived(speed.kind !== "none");
	/** "1.2k 토큰 · $0.0042 · 3.4s", each part only when known: the details the line shows only with the buttons. */
	const statsMore = $derived([tokens ? t("{n} 토큰", { n: compact(tokens) }) : "", costLabel, took ? duration(took) : ""].filter(Boolean).join(" · "));
	// an agent CLI model is told apart by its account ("<CLI> - me@x.com"), never by its id (it holds the account's internal id)
	const ref = $derived(tail?.model ? modelRefHint(tail.provider, tail.model) || tailModel?.account || "" : "");
	/** The full line on hover, with the provider and the exact token count, for when the pane cuts it short. */
	const statsTitle = $derived(
		[
			// the registered name with the exact provider/id it stands for, so the tooltip still tells two same-named models apart
			tail?.model ? (!ref ? modelName : modelName !== tail.model ? `${modelName} (${ref})` : ref) : "",
			level ? `${t("추론 강도")} ${level}` : "",
			speed.kind === "fell"
				? t("요청한 속도 {asked}, 실제 처리 {served}", { asked: tierLabel(speed.asked), served: tierLabel(speed.served) })
				: speed.kind === "tier"
					? speed.confirmed
						? t("처리 속도 {tier}", { tier: speed.label })
						: t("요청한 속도 {tier}", { tier: speed.label })
					: "",
			tokens ? t("{n} 토큰", { n: tokens.toLocaleString(localeTag()) }) : "",
			costLabel,
			took ? duration(took) : "",
		]
			.filter(Boolean)
			.join(" · "),
	);
</script>

<!-- a tap shows this answer's buttons on a touch screen (reveal.svelte.ts); the buttons themselves are reachable on their own -->
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="row assistant" data-part="message.assistant" class:fresh={parts[0]?.fresh} class:shown={last || reveal.key === item.key} onclick={(e) => reveal.tap(e, item.key)}>
	<div class="content reply-card">
		{#each segments as seg, n (seg.i)}
			{#if seg.kind === "work"}
				<WorkBox steps={seg.steps} live={n === liveSeg} />
			{:else if seg.kind === "subagent"}
				<ToolCard id={seg.call.id} name={seg.call.name} args={seg.call.args}>
					{#each seg.children as child (child.id)}
						<ToolCard id={child.id} name={child.name} args={child.args} externalQuestion />
					{/each}
				</ToolCard>
				{#each seg.children as child (child.id)}
					{#if chat?.tools[child.id]?.state === "awaiting_input" && chat.tools[child.id]?.question}
						{#key chat.tools[child.id]!.question!.requestedAt}<QuestionReply id={child.id} {paneId} question={chat.tools[child.id]!.question!} />{/key}
					{/if}
				{/each}
			{:else}
				<!-- no caret when the line under it says what still runs: the text itself is done -->
				<Markdown text={seg.text} streaming={live && n === segments.length - 1 && !runningBelow.length} sessionId={session?.id ?? null} mentions />
				{#if segments[n + 1]?.kind === "work" && blockTs[seg.i]}
					{@const ts = blockTs[seg.i]!}
					<time class="note-when" use:tapTitle datetime={new Date(ts).toISOString()} data-tip={fullTime(ts)}>{liveMessageTime(ts)}</time>
				{/if}
			{/if}
		{/each}

		{#if runningBelow.length}
			<RunningUnder calls={runningBelow} since={callStart} />
		{/if}

		{#snippet continueBtn()}
			{#if limitStop}
				{#if prepared}
					<Button size="sm" disabled={app.isSending(paneId)} onclick={() => app.modelPickerTick++}>{t("모델 다시 고르기")}</Button>
				{:else}
					<Button size="sm" disabled={app.isSending(paneId)} onclick={() => session && app.prepareContinueElsewhere(session.id, ranTools)}>{t("다른 모델로 이어가기")}</Button>
				{/if}
			{:else if actions.retry}
				<Button size="sm" disabled={app.isSending(paneId)} onclick={() => void app.retry(paneId)}>{t("이어서 진행하기")}</Button>
			{/if}
		{/snippet}

		{#if actions.interrupt === "error" && tail}
			<div class="interrupt">
				<Notice tone="danger" role="alert" action={continueBtn}>
					{#if limitStop}
						{ranTools ? t("사용량 한도로 작업 도중 멈췄습니다. 이미 실행된 단계가 있어 자동으로 다시 시도하지 않았습니다.") : t("사용량 한도에 도달했고 전환할 계정이 없습니다.")}
						{#if resetsAt}{t("{time}에 다시 사용할 수 있습니다.", { time: resetLabel(resetsAt) })}{/if}
						{#if prepared}{t("입력창에서 대상 모델과 내용을 확인한 뒤 보내세요.")}{/if}
					{:else}
						{tail.error ? formatRunError(tail.error) : t("오류로 작업이 중단되었습니다.")}
					{/if}
				</Notice>
			</div>
		{:else if actions.interrupt === "aborted"}
			<div class="interrupt">
				<Notice tone="warn" role="status" action={continueBtn}>
					{t("작업이 중지되었습니다.")}
				</Notice>
			</div>
		{:else if actions.interrupt === "incomplete"}
			<div class="interrupt">
				<Notice tone="warn" role="status" action={continueBtn}>
					{t("작업이 끝나기 전에 중단되었습니다.")}
				</Notice>
			</div>
		{:else if actions.cut}
			{@const reasoningOnly = actions.interrupt === "reasoningCut"}
			<div class="interrupt">
				<Notice tone="warn" role="status">
					{reasoningOnly ? t("추론 중에 출력 한도에 도달해 답변을 작성하지 못했습니다. 추론 강도를 낮춰 보세요.") : t("최대 출력 길이에 도달해 답변이 중간에 끊겼습니다.")}
					{#snippet action()}
						{#if actions.resume}
							<Button size="sm" disabled={app.isSending(paneId)} onclick={() => void app.continueCut(paneId, reasoningOnly)}>{reasoningOnly ? t("답변 작성") : t("이어서 작성")}</Button>
						{/if}
					{/snippet}
				</Notice>
			</div>
		{:else if tail && !live && tail.error}
			<div class="interrupt">
				<Notice tone="danger" role="alert">{formatRunError(tail.error)}</Notice>
			</div>
		{/if}

		{#if tail && !live}
			<div class="foot" class:quiet={sameModel && !hasSpeed}>
				<!-- the quiet line on the text's left line: who wrote it (at rest only on the last answer before the model changes), then what it cost
				     and when, with the buttons -->
				<span class="stats" class:same={sameModel && !hasSpeed} data-tip={statsTitle || undefined} use:tapTitle>
					{#if tail.model}<span class="slogo"><ModelLogo icon={tailModel?.icon} provider={tail.provider} model={tail.model} size={14} colored /></span>{/if}
					<!-- at rest: model, thinking level, and non-default speed (dot-separated); tokens and duration come with the buttons (hover, focus, or a tap on touch) -->
					{#if modelName || level || hasSpeed || statsMore}<span class="stext">{modelName}{#if level || hasSpeed}{modelName ? " · " : ""}{level}{#if level && hasSpeed}{" · "}{/if}{#if speed.kind === "fell"}<!-- a fallback stays slightly brighter: the reply was billed at a speed other than the one chosen --><span class="fell">{speed.label}</span>{:else if speed.kind === "tier"}{speed.label}{/if}{/if}{#if statsMore}<span class="more">{modelName || level || hasSpeed ? " · " : ""}{statsMore}</span>{/if}</span>{/if}
					{#if tail.ts}<span class="when">{#if tail.model || level || hasSpeed || statsMore}<span class="sep" aria-hidden="true">·</span>{/if}<time use:tapTitle datetime={new Date(tail.ts).toISOString()} data-tip={fullTime(tail.ts)}>{liveMessageTime(tail.ts)}</time></span>{/if}
				</span>
				<span class="acts">
					<IconButton icon={copied.done ? "check" : "copy"} label={t("답변 복사")} tip size="sm" onclick={() => void copied.copy(plainText)} disabled={!plainText} />
					{#if !pane.readonly}
						{#if paneId && !app.chatPeek && !resultLinks(plainText).next().done}
							<IconButton icon="folder" label={t("결과물 모아보기")} tip size="sm" onclick={() => app.openResults(paneId!)} />
						{/if}
						<IconButton icon="reply" label={t("답장")} tip size="sm" onclick={reply} disabled={!plainText} />
						{#if tail.seq !== null && session && (tail.stopReason === "stop" || tail.stopReason === "length")}
							{@const state = app.forkState(session.id, tail.seq)}
							{@const pending = state === "pending"}
							<IconButton icon={pending ? "clock" : "fork"} label={pending ? t("분기 중…") : t("여기서 분기")} disabled={!!state} aria-busy={pending} tip size="sm" onclick={() => app.fork(session.id, tail.seq!)} />
						{/if}
					{/if}
				</span>
			</div>
		{/if}
	</div>
</div>

<style>
	.row {
		display: flex;
		gap: 12px;
		padding: 8px 0;
	}
	.fresh {
		animation: rise var(--motion-normal) var(--ease) both;
	}
	@keyframes rise {
		from {
			opacity: 0;
			transform: translateY(4px);
		}
	}
	@media (max-width: 640px) {
		.row {
			gap: 8px;
		}
	}

	/* assistant: the reply fills the full width */
	.row.assistant {
		position: relative;
		flex-direction: column;
		align-items: stretch;
		gap: 8px;
	}
	.content {
		flex: none;
		min-width: 0;
		width: 100%;
	}
	/* one prompt -> one answer: the turn's steps and text flow as plain content, no box */
	.reply-card {
		padding: 4px 0 0;
	}

	/* interrupted / cut-off notice closing the answer */
	.interrupt {
		margin-top: 8px;
	}
	@media (max-width: 640px) {
		.interrupt :global(.notice:has(> .action .btn)) {
			flex-wrap: wrap;
			align-items: flex-start;
			padding: 8px 12px;
		}
		.interrupt :global(.notice:has(> .action .btn) > svg) {
			margin-top: 2px; /* 16px icon centred on the 20px first line: (20 - 16) / 2 = 2px */
		}
		.interrupt :global(.notice:has(> .action .btn) > .text) {
			flex: 1 1 0; /* keeps the icon on the text line; only the button wraps */
		}
		.interrupt :global(.notice:has(> .action .btn) > .action) {
			flex-basis: 100%;
		}
		.interrupt :global(.notice:has(> .action .btn) > .action .btn) {
			width: 100%;
		}
	}

	/* 32px tall like every action row; starts on the text's left line (the stats text comes first, so no bleed) */
	.foot {
		display: flex;
		align-items: center;
		gap: 0;
		height: 32px;
		margin-top: 4px;
	}
	/* empty until hovered: half of it runs into the gap to the next message, so no blank line shows at rest */
	.foot.quiet {
		margin-bottom: -16px;
	}
	/* A 16px glyph in a 32px box leaves 8px of air on each side, so side by side boxes read 20px apart and the icons look
	   scattered. The boxes overlap 2px instead: a 28px pitch, the spacing the action rows had before they shared a size. */
	.foot :global(.iconbtn) {
		margin-inline: -2px;
	}
	/* copy / reply / branch are lighter than the app's other buttons: a 14px glyph at 1.75 in the stats line's faint colour,
	   so they read as part of that quiet line instead of three dark marks after it (16px at stroke 2 did). Hover brings the text colour */
	.foot :global(.iconbtn) {
		color: var(--text-faint);
	}
	.foot :global(.iconbtn svg) {
		width: 14px;
		height: 14px;
		stroke-width: 1.75;
	}
	@media (hover: hover) {
		.foot :global(.iconbtn:hover:not(:disabled)) {
			color: var(--text);
		}
	}
	/* keyboard focus reads like hover: the glyph brightens with the ring instead of only the row fading in */
	.foot :global(.iconbtn:focus-visible) {
		color: var(--text);
	}
	.acts {
		display: flex;
		flex: none;
		align-items: center;
	}
	/* copy / reply / branch show while the answer is hovered or one of them has keyboard focus, like the question's own
	   actions (UserMessage.svelte); they keep their room, so nothing moves when they appear */
	.acts :global(.iconbtn) {
		opacity: 0;
	}
	.acts:has(:global(:focus-visible)) :global(.iconbtn) {
		opacity: 1;
	}
	/* hover only where it is a real pointer: a tap leaves :hover stuck on the row, and the buttons showed without taking taps */
	@media (hover: hover) {
		.row:hover .acts :global(.iconbtn) {
			opacity: 1;
		}
	}
	/* no hover on a touch screen: the newest answer keeps its buttons on, an older one shows them when tapped. Hidden ones
	   take no taps, so a tap where they sit reveals them instead of copying blind */
	@media (pointer: coarse) {
		.acts :global(.iconbtn) {
			pointer-events: none;
		}
		.row.shown .acts :global(.iconbtn) {
			opacity: 1;
			pointer-events: auto;
		}
	}
	/* "Ultrafast → Fast": one step brighter than the line it sits in, no warning colour (nothing failed, it was billed at the served speed) */
	.fell {
		color: var(--text-dim);
	}
	/* at rest the line is "model · level · speed", and nothing at all when the next answer has the same; tokens, duration
	   and the time show with the buttons. Nothing to their left moves when they appear */
	.more {
		display: none;
	}
	.foot:has(:global(:focus-visible)) .more {
		display: inline;
	}
	@media (hover: hover) {
		.row:hover .more {
			display: inline;
		}
	}
	@media (pointer: coarse) {
		.row.shown .more {
			display: inline;
		}
	}
	/* when a progress note was written: with the buttons, at the right end of the work row under it, so it takes no line of its own */
	.note-when {
		position: absolute; /* no top: it stays where the flow put it, right under the note */
		right: 0;
		z-index: 1;
		margin-top: 14px; /* the work row's 8px margin and 28px height: 8 + (28 - 16) / 2 */
		padding-left: 8px;
		background: var(--bg);
		font-size: var(--fs-2xs);
		line-height: 16px;
		color: var(--text-faint);
	}
	/* when the answer was written: last in the stats line, never cut */
	.when {
		flex: none;
	}
	.when,
	.note-when,
	.stats.same {
		opacity: 0;
		transition: opacity var(--motion-feedback) var(--ease-std);
	}
	.foot:has(:global(:focus-visible)) :is(.when, .stats.same) {
		opacity: 1;
	}
	@media (hover: hover) {
		.row:hover :is(.when, .note-when, .stats.same) {
			opacity: 1;
		}
	}
	@media (pointer: coarse) {
		.row.shown :is(.when, .note-when, .stats.same) {
			opacity: 1;
		}
	}
	/* the same "·" the stats text uses between its parts, with the 4px the logo keeps on its own right */
	.sep {
		flex: none;
		margin-inline: 4px;
	}
	.slogo {
		display: flex;
		flex: none;
		align-items: center;
		margin-right: 4px;
	}
	.slogo :global(.model) {
		display: block;
	}
	.stext {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	/* whole-pixel 20px line box centred with .slogo and the 32px action row (DESIGN.md rule 3):
	   no per-child padding-bottom lift, which grew the text boxes to 22px and dropped the 14px logo 1px low */
	.stats {
		display: flex;
		flex: 0 1 auto;
		align-items: center;
		min-width: 0;
		font-variant-numeric: tabular-nums;
		margin-right: 4px; /* the next box overlaps 2px and holds its 14px glyph 9px in: 11px to the ink */
		font-size: var(--fs-2xs);
		line-height: 20px;
		color: var(--text-faint);
		white-space: nowrap;
		overflow: hidden;
	}
</style>
