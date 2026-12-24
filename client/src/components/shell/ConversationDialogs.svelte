<script lang="ts">
	import { app } from "../../lib/store.svelte";
	import Lazy from "../ui/Lazy.svelte";
	import MentionHoverCard from "../chat/MentionHoverCard.svelte";
	import Palette from "./Palette.svelte";
	import RowMenu from "../ui/RowMenu.svelte";
	import { registerContextMenu } from "../../lib/context-menu";
	import RewindDialog from "../chat/RewindDialog.svelte";

	const load = {
		skills: () => import("../agent/SkillsDialog.svelte"),
		templates: () => import("../agent/TemplatesDialog.svelte"),
		commands: () => import("../agent/CommandFamiliesDialog.svelte"),
		mcp: () => import("../agent/McpDialog.svelte"),
		schedules: () => import("../agent/SchedulesDialog.svelte"),
		subagents: () => import("../agent/SubagentsDialog.svelte"),
		lightbox: () => import("../chat/Lightbox.svelte"),
		queue: () => import("../chat/QueueModal.svelte"),
		sessionSettings: () => import("../agent/SessionSettingsDialog.svelte"),
		media: () => import("../chat/ChatMediaDialog.svelte"),
		goal: () => import("../agent/GoalDialog.svelte"),
		filePreview: () => import("../chat/FilePreview.svelte"),
		chatPeek: () => import("./SessionQuickModal.svelte"),
	};
	/** The shared context menu of the rail, pane title bars and the phone's pane strip (lib/context-menu). */
	let contextMenu: ReturnType<typeof RowMenu> | undefined = $state();
	$effect(() => {
		registerContextMenu(contextMenu);
		return () => registerContextMenu(undefined);
	});
</script>

{#if app.skillsDialog && app.api}
	{#key app.serverId}<Lazy load={load.skills} dialog={app.skillsDialog} api={app.api} onclose={() => (app.skillsDialog = null)} />{/key}
{/if}
{#if app.mcpDialog && app.api}
	{#key app.serverId}<Lazy load={load.mcp} api={app.api} onclose={() => (app.mcpDialog = false)} />{/key}
{/if}
{#if app.schedulesDialog && app.serverId}
	{#key app.serverId}<Lazy load={load.schedules} serverId={app.serverId} onclose={() => (app.schedulesDialog = false)} />{/key}
{/if}
{#if app.subagentsDialog && app.api}
	{#key app.serverId}<Lazy load={load.subagents} dialog={app.subagentsDialog} api={app.api} onclose={() => (app.subagentsDialog = null)} />{/key}
{/if}
{#if app.commandsDialog && app.api}
	{#key app.serverId}<Lazy load={load.commands} dialog={app.commandsDialog} api={app.api} onclose={() => (app.commandsDialog = null)} />{/key}
{/if}
{#if app.templatesDialog && app.api}
	{#key app.serverId}<Lazy load={load.templates} dialog={app.templatesDialog} api={app.api} onclose={() => (app.templatesDialog = null)} />{/key}
{/if}
{#if !app.graphOpen && app.chatPeek && app.sessionAny(app.chatPeek.session, app.chatPeek.server)}
	<Lazy load={load.chatPeek} server={app.chatPeek.server} session={app.chatPeek.session} mode="chat" onclose={() => app.closeChatPeek()} />
{/if}
{#if app.viewer}
	<Lazy load={load.lightbox} onclose={() => (app.viewer = null)} />
{/if}

{#if app.filePreview}
	<Lazy load={load.filePreview} ondismiss={() => (app.filePreview = null)} />
{/if}

{#if app.queueDialog}
	{#key app.chatOf(app.queueDialog)}<Lazy load={load.queue} ondismiss={() => (app.queueDialog = null)} />{/key}
{/if}

{#if app.ui.sessionSettings}
	{#key app.ui.sessionSettings}<Lazy load={load.sessionSettings} target={app.ui.sessionSettings} ondismiss={() => (app.ui.sessionSettings = null)} />{/key}
{/if}
{#if app.ui.mediaDialog}
	{#key app.ui.mediaDialog}<Lazy load={load.media} target={app.ui.mediaDialog} onclose={() => (app.ui.mediaDialog = null)} />{/key}
{/if}
{#if app.goalDialog}
	{#key app.goalDialog}<Lazy load={load.goal} ondismiss={() => (app.goalDialog = null)} />{/key}
{/if}

<Palette />
<RowMenu bind:this={contextMenu} />
<MentionHoverCard />
<RewindDialog />
