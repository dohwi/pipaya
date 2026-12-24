<script lang="ts" module>
	/**
	 * The box the failed part leaves behind. Each keeps the part's own size, tone and hairline, so nothing around it moves.
	 *
	 *  fill       the free area of a pane (messages, terminal, file, graph)
	 *  composer   the message column's width, above the bottom edge
	 *  line       one centred line (the status line)
	 *  header     the 44px title row        tabs  the 38px tab strip
	 *  side       a side panel              rail  a folded one (56px: a retry button only)
	 *  toast      a dialog, or a drawer over the page: nothing is drawn, an ordinary toast says so
	 */
	export type FailedShape = "fill" | "composer" | "line" | "header" | "tabs" | "side" | "rail" | "toast";
</script>

<script lang="ts">
	import { untrack } from "svelte";
	import Button from "./Button.svelte";
	import IconButton from "./IconButton.svelte";
	import { copyText } from "../../lib/clipboard";
	import { crashReport } from "../../lib/crash-report";
	import { t } from "../../lib/i18n";
	import { reportPartFailure } from "../../lib/part-failure";

	/**
	 * What stands in for one part of the window that failed, while the rest keeps working.
	 *
	 *  onretry  draws the part again. Left out when its code could not be fetched (offline, or the app was updated since):
	 *           Chromium remembers a failed import until the page is reloaded, so a reload is offered instead
	 *  end      the panel is on the right edge (its hairline is on the left)
	 *  hidden   a closed drawer: it says nothing until it is opened, and is drawn afresh then
	 */
	let { error, onretry, onclose, shape = "fill", end = false, hidden = false }: {
		error: unknown;
		onretry?: () => void;
		onclose?: () => void;
		shape?: FailedShape;
		end?: boolean;
		hidden?: boolean;
	} = $props();

	const at = Date.now();
	let copied = $state<"" | "ok" | "fail">("");
	async function copy() {
		copied = (await copyText(crashReport(error, { at, url: location.href, userAgent: navigator.userAgent }))) ? "ok" : "fail";
	}

	let wasHidden = false;
	$effect(() => {
		if (shape !== "toast") return;
		if (hidden) return void (wasHidden = true);
		untrack(() => {
			if (wasHidden && onretry) return onretry();
			reportPartFailure({ error, loading: !onretry });
			onclose?.();
		});
	});

	const text = $derived(onretry ? t("화면 일부를 표시하지 못했습니다") : t("화면 일부를 불러오지 못했습니다"));
	const again = $derived(onretry ? t("다시 시도") : t("새로고침"));
	const retry = () => (onretry ? onretry() : location.reload());
	const copyLabel = $derived(copied === "ok" ? t("복사됨") : copied === "fail" ? t("복사하지 못했습니다") : t("오류 정보 복사"));
	const roomy = $derived(shape === "fill" || shape === "side");
</script>

{#if shape === "rail"}
	<div class="part-failed rail" class:end role="alert" aria-label={text}>
		<IconButton icon="retry" size="sm" label={again} title={`${text} · ${again}`} onclick={retry} />
	</div>
{:else if shape !== "toast"}
	<div class="part-failed {shape}" class:end role="alert">
		<span class="text">{text}</span>
		<div class="actions">
			{#if roomy}
				<Button size="sm" onclick={retry}>{again}</Button>
				<Button size="sm" onclick={copy}>{copyLabel}</Button>
				{#if onclose}<Button size="sm" onclick={onclose}>{t("닫기")}</Button>{/if}
			{:else}
				<button type="button" class="link" onclick={retry}>{again}</button>
				<button type="button" class="link" onclick={copy}>{copyLabel}</button>
			{/if}
		</div>
	</div>
{/if}

<style>
	.part-failed {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 4px 12px;
		min-width: 0;
		color: var(--text-dim);
		font-size: var(--fs-sm);
		line-height: 20px;
	}
	.text {
		min-width: 0;
		word-break: keep-all;
		overflow-wrap: anywhere;
	}
	.actions {
		flex: none;
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 12px;
	}
	.link {
		color: var(--text);
		font-size: inherit;
		line-height: inherit;
		white-space: nowrap;
		text-decoration: underline;
		text-underline-offset: 2px;
		cursor: pointer;
	}
	.fill,
	.side {
		flex: 1;
		flex-direction: column;
		gap: 12px;
		min-height: 0;
		padding: 16px;
		text-align: center;
	}
	.fill .actions,
	.side .actions {
		flex-wrap: wrap;
		gap: 8px;
	}
	.side,
	.rail {
		height: 100%;
		background: var(--bg-side);
		border-right: 1px solid var(--border);
	}
	.rail {
		width: 100%;
	}
	.side.end,
	.rail.end {
		border-right: 0;
		border-left: 1px solid var(--border);
	}
	.side.end {
		flex: 0 0 260px; /* the file viewer's default width */
		max-width: 45vw;
	}
	.rail.end {
		flex: 0 0 var(--rail-w);
	}
	/* the composer's own box: same column, corners and hairline */
	.composer {
		flex-wrap: wrap;
		width: calc(100% - 32px);
		max-width: var(--content-w);
		margin: 0 auto calc(12px + var(--sab));
		padding: 16px;
		border: 1px solid var(--border-strong);
		border-radius: calc(var(--radius-panel) * 1.375);
	}
	/* the new-chat screen: the narrower editor under the greeting (Composer .wrap.centered) */
	:global(.pane.centered) .composer {
		max-width: 640px;
		border-radius: var(--radius-panel);
	}
	.line {
		flex-wrap: wrap;
		min-height: 32px;
		padding: 8px 16px 0;
		font-size: var(--fs-xs);
		line-height: 16px;
	}
	.header,
	.tabs {
		flex: none;
		justify-content: flex-start;
		box-sizing: content-box;
		padding: 0 calc(16px + var(--sar)) 0 calc(16px + var(--sal));
		white-space: nowrap;
	}
	.header .text,
	.tabs .text {
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.header {
		height: 44px;
		padding-top: var(--sat);
		border-bottom: 1px solid var(--border);
		background: var(--bg);
	}
	.tabs {
		height: 38px;
		background: var(--bg-tabbar);
		box-shadow: inset 0 -1px var(--tabbar-line);
	}
	/* a phone's strip is page-coloured, like TabBar.svelte */
	@media (max-width: 600px) {
		.tabs {
			background: var(--bg);
			box-shadow: inset 0 -1px var(--border);
		}
	}
	/* one chrome band with the tab strip, like Header.svelte */
	@media (min-width: 601px) {
		:global(.app.has-tabbar) .header {
			border-bottom-color: var(--tabbar-line);
			background: var(--bg-tabbar);
		}
	}
</style>
