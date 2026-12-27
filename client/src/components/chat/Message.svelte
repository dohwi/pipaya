<script lang="ts">
	import { app } from "../../lib/store.svelte";
	import { getPane } from "../../lib/pane";
	import UserMessage from "./UserMessage.svelte";
	import AssistantMessage from "./AssistantMessage.svelte";
	import ExtensionMount from "../extensions/ExtensionMount.svelte";
	import ExtensionPart from "../extensions/ExtensionPart.svelte";
	import type { AssistantItem, UserItem } from "../../lib/types";
	import type { PromptDuration } from "../../lib/prompt-duration";

	/**
	 * One row of the transcript. `turn`: for an assistant row, every consecutive assistant message answering one prompt
	 * (one LLM call each); they render as a single reply. `live`: the agent is still on this turn. `working`: this is the
	 * prompt it is busy answering. Replying hands the text to the composer as a badge, so the next prompt answers it.
	 */
	let {
		item,
		turn = [],
		sameModel = false,
		last = false,
		live = false,
		working = false,
		elapsed,
	}: { item: UserItem | AssistantItem; turn?: AssistantItem[]; sameModel?: boolean; last?: boolean; live?: boolean; working?: boolean; elapsed?: PromptDuration } = $props();

	const pane = getPane();
	const session = $derived(app.sessionAny(pane.id, pane.server));
	/** The thinking colour of the bubble while the agent works on it: only a model that reasons has one. */
	const level = $derived(app.effectiveModelOf(pane.id)?.reasoning ? app.effectiveOf(pane.id).thinkingLevel : undefined);
</script>

{#if item.kind === "user"}
	<ExtensionPart part="message.user" props={{ item, working, paneId: pane.id }}>
		<UserMessage {item} {session} {working} {level} {elapsed} onreply={(text, who) => (app.replyTo = { text, who })} />
	</ExtensionPart>
	<ExtensionMount slot="message.user.after" props={{ item, paneId: pane.id }} />
{:else}
	<ExtensionPart part="message.assistant" props={{ item, turn, last, live, paneId: pane.id }}>
		<AssistantMessage {item} {turn} {sameModel} {last} {live} {session} paneId={pane.id} onreply={(text) => (app.replyTo = { text })} />
	</ExtensionPart>
	<ExtensionMount slot="message.assistant.after" props={{ item, turn, last, live, paneId: pane.id }} />
{/if}
