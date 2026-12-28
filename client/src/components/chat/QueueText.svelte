<script lang="ts">
	import { t } from "../../lib/i18n";
	import Icon from "../ui/Icon.svelte";
	import TokenText from "./TokenText.svelte";
	import { app } from "../../lib/store.svelte";
	import { hideMentionHover, scheduleMentionHoverHide, showMentionHover } from "../../lib/mention-hover.svelte";
	import { openMentionMenu } from "../../lib/mention-menu";
	import { parsePeer } from "../../lib/peers";
	import { extensions } from "../../lib/extensions/host.svelte";
	import { FILE_TOKEN } from "../../lib/composer-text";
	import { splitFilePath } from "../../lib/files";
	import { queuedShown } from "../../lib/queue";

	/**
	 * A waiting message's text, the way its bubble will read: a message from another session (or a server report, or a
	 * header an extension recognises) shows its sender as a small amber label instead of the raw `[from @name, …]` line.
	 *
	 *  full  the whole text under the label (queue dialog detail); otherwise one cut line beside it (lists)
	 */
	let { text: raw, full = false }: { text: string; full?: boolean } = $props();
	const text = $derived(queuedShown(raw));
	const head = $derived(parsePeer(text) ?? extensions.headerOf(text));
	const body = $derived(head ? head.body : text);
	// A leading #path can consume a whole preview before the filename even starts.
	const file = $derived.by(() => {
		if (full || !body.startsWith("#")) return null;
		const path = body.slice(1).split(/\s/, 1)[0]!;
		return FILE_TOKEN.test(path) ? splitFilePath(path) : null;
	});
	const server = $derived(!!head && "server" in head && !!head.server);
	const headTarget = $derived.by(() => {
		if (!full || !head || server || !head.from.startsWith("@")) return undefined;
		return app.mentionIndex.resolve(head.from);
	});
	const openHeadTarget = (e: MouseEvent) => {
		if (!headTarget) return;
		hideMentionHover();
		app.openMention(headTarget, { mod: e.ctrlKey || e.metaKey });
	};
</script>

{#if full}
	{#if head}
		<p class="from">
			<Icon name={server ? "server" : "chat"} />
			{#if headTarget}
				<button
					type="button"
					class="from-link"
					aria-label={headTarget.kind === "group" ? t("{name} 그룹 열기", { name: head.from }) : headTarget.closed ? t("{name} 닫은 대화 보기", { name: head.from }) : app.prefs.mentionClick === "open" ? t("{name} 대화 열기", { name: head.from }) : t("{name} 대화 미리 보기", { name: head.from })}
					onclick={openHeadTarget}
					oncontextmenu={(e) => openMentionMenu(e, headTarget, { label: head.from })}
					onpointerenter={(e) => { if (e.pointerType === "mouse") showMentionHover(e.currentTarget, headTarget, head.from); }}
					onpointerleave={(e) => { if (e.pointerType === "mouse") scheduleMentionHoverHide(); }}
				>{head.from}</button>
			{:else}
				<span>{head.from}</span>
			{/if}
		</p>
	{/if}
	<p class="full"><TokenText text={body} sessionId={app.queueDialog} /></p>
{:else}
	<span class="line">
		{#if head}<span class="from" data-tip={head.from}><Icon name={server ? "server" : "chat"} /><span class="who">{head.from}</span></span>{/if}
		{#if file}
			<span class="qt file-preview" data-tip={body}><span class="dir">#{file.dir}</span><span class="tail">{body.slice(file.dir.length + 1)}</span></span>
		{:else}
			<span class="qt">{body}</span>
		{/if}
	</span>
{/if}

<style>
	.line {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 8px;
	}
	/* The sender in the bubble's peer colour, so a queued peer message reads like the bubble it becomes. */
	.from {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		flex: none;
		max-width: 40%;
		margin: 0;
		font-weight: 600;
		color: var(--mark-header);
	}
	.from :global(svg) {
		flex: none;
		width: 12px;
		height: 12px;
		stroke-width: 2;
	}
	.who {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.from-link {
		text-align: left;
		overflow-wrap: anywhere;
		font: inherit;
		color: inherit;
		text-underline-offset: 3px;
	}
	@media (hover: hover) {
		.from-link:hover {
			text-decoration: underline;
		}
	}
	.qt { flex: 1; }
	.file-preview {
		display: flex;
	}
	.dir {
		max-width: 30%;
		flex: none;
	}
	.qt, .dir, .tail {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	/* Detail view: the label on its own line above the whole text, like the bubble header. */
	p.from {
		display: flex;
		max-width: none;
		overflow-wrap: anywhere;
		margin: 0 0 4px;
		font-size: var(--fs-sm);
		line-height: 20px;
	}
	p.from :global(svg) {
		width: 14px;
		height: 14px;
		stroke-width: 1.8;
	}
	/* Unlike the one-line preview, the detail must expose the complete mention or command. */
	.full :global(.tok .tlabel) {
		white-space: normal;
		overflow-wrap: anywhere;
	}
	/* The whole message as it will be sent: line breaks kept, long words and paths wrapped instead of widening the dialog. */
	.full {
		margin: 0;
		font-size: var(--fs-md);
		line-height: 20px;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		user-select: text;
	}
</style>
