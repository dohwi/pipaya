<script lang="ts">
	import { untrack } from "svelte";
	import { t } from "../../lib/i18n";
	import Lazy from "../ui/Lazy.svelte";
	import { localPresets } from "../../lib/connection-form";
	import ModelField from "./ModelField.svelte";
	import { app } from "../../lib/store.svelte";
	import { modelConnectionTab } from "../../lib/settings-search";
	import { isAcpProvider } from "../../lib/agent-family";
	import { autoModelFor, isAutoModelId } from "../../lib/acp-auto";
	import { getPane } from "../../lib/pane";
	import type { DefaultModelSelection } from "../../lib/types";

	/** The composer's model button: the shared ModelField, wired to this chat's model and the open-picker shortcut. */
	let { locked }: { locked: boolean } = $props();
	let open = $state(false);
	let adding = $state<{ serverId: string; taken: Set<string> } | null>(null);
	const loadConnect = () => import("../server/ConnectModal.svelte");
	async function addConnection() {
		const serverId = app.serverId;
		if (!serverId || !link) return;
		try {
			const config = await link.api.configuration();
			if (link === app.link) adding = { serverId, taken: new Set(config.providers.map(p => p.id)) };
		} catch {
			if (link === app.link) app.openSettings("api");
		}
	}

	// Composer keys this picker by link and session. Queued saves can outlive the component.
	const link = app.link;
	const pane = getPane();
	const id = pane.id;
	const models = $derived(app.models.filter(m => !m.imageGeneration));
	const pending = $derived(app.nextConnection(id));
	const eff = $derived(app.effectiveOf(id));

	// A bare ACP model id routes to an account; its label is not the model running in this conversation.
	const route = $derived(models.find(m => m.provider === eff.provider && m.id === eff.model));
	const implicit = $derived((isAcpProvider(eff.provider) || route?.api === "acp") && !eff.model.includes("/"));
	const reported = $derived((id ? app.chatOf(id)?.acp?.model : undefined) ?? route?.cliDefaultModel);
	const selectedId = $derived(implicit && reported && reported.id !== "default" ? `${eff.model}/${reported.id}` : eff.model);
	// a CLI with several accounts: which one this chat runs on (an "any account" draft has none yet)
	const accountTag = $derived.by(() => {
		if (!isAcpProvider(eff.provider) || isAutoModelId(eff.model) || !autoModelFor(models, { provider: eff.provider, model: selectedId })) return undefined;
		const own = models.find(m => m.provider === eff.provider && m.id === selectedId) ?? models.find(m => m.provider === eff.provider && m.id === eff.model.split("/", 1)[0]);
		return own?.accountName ?? own?.account;
	});

	$effect(() => {
		if (open) untrack(() => { void link?.refreshPickerModels(); });
	});

	let lastTick = app.modelPickerTick;
	$effect(() => {
		const tick = app.modelPickerTick;
		if (tick === lastTick) return;
		lastTick = tick;
		if (pane.focused && !locked) open = true;
	});

	function pick(c: Partial<DefaultModelSelection> | null) {
		if (!c) return;
		// The model and its strength are one choice: send both together so the chat never holds a mismatched pair.
		if (app.link !== link || (id === null && pane.id !== null)) return false;
		return app.chooseChatModel(c, id);
	}
</script>

<div class="model-slot">
	<ModelField
		variant="inline"
		bind:open
		{models}
		providers={app.providers}
		value={eff.model ? { provider: eff.provider, model: selectedId } : null}
		pinned={!!eff.accountPinned}
		account={accountTag}
		shownName={implicit ? reported?.name ?? t("CLI 기본 모델") : undefined}
		nextTurn={!!id && !!app.running[id]}
		retrying={!!app.chatOf(id)?.retrying}
		nextConnection={!!pending}
		level={eff.thinkingLevel}
		tier={eff.serviceTier}
		tierApi={app.api}
		favs={app.favModels}
		label={t("모델 선택")}
		onfav={(p, id) => app.toggleFavModel(p, id)}
		onmove={(p, id, dir, keys) => app.moveFavModel(p, id, dir, keys)}
		onadd={addConnection}
		onmanage={(provider) => app.openSettings(modelConnectionTab(provider, app.providers), null, null, () => (open = true))}
		onpick={pick}
		onoption={pick}
	/>
</div>

{#if adding && adding.serverId === app.serverId}
	<Lazy load={loadConnect} serverId={adding.serverId} locals={localPresets} taken={adding.taken}
		onclose={() => (adding = null)} onsaved={() => { adding = null; void app.refreshProviders(); }} />
{/if}

<style>
	/* Query the room left after attach, voice, lock and the current send actions, not the pane. */
	.model-slot {
		container: model-slot / inline-size;
		line-height: 20px;
		flex: 1;
		min-width: 0;
	}
	/* Leave room for the model name before adding quick options. The full picker
	   still offers every option when the running controls take most of the row. */
	@container model-slot (max-width: 199px) {
		.model-slot > :global(.trigger.inline) {
			min-width: min(36px, 100%); /* keep short model names tappable without pushing send */
			padding-inline: 0;
		}
		.model-slot > :global(.trigger.inline .tag) {
			padding-inline: 4px;
		}
	}
	@container model-slot (max-width: 99px) {
		.model-slot > :global(.trigger.inline .mlogo) {
			display: none;
		}
	}
	@container model-slot (min-width: 132px) and (max-width: 159px) {
		:global(.tools:not(.busy-tools)) .model-slot > :global(.trigger.inline:has(.think)) {
			padding-left: 0;
		}
		:global(.tools:not(.busy-tools)) .model-slot > :global(.trigger.inline:has(.think) .mlogo) {
			display: none;
		}
	}
	@container model-slot (min-width: 216px) {
		.model-slot > :global(.trigger.inline .chev) {
			display: grid;
		}
	}
	@container model-slot (min-width: 132px) {
		.model-slot > :global(.trigger.inline .tag.think) {
			display: inline-flex;
		}
	}
	/* Match the action pitch whenever the logo is visible; don't indent a text-only trigger. */
	@container model-slot (min-width: 100px) {
		.model-slot > :global(.trigger.inline:has(.mlogo)) {
			padding-left: var(--composer-logo-inset);
		}
	}
	@container model-slot (min-width: 200px) {
		.model-slot > :global(.trigger.inline .tag.speed) {
			display: inline-flex;
		}
	}
	@container model-slot (max-width: 399px) {
		.model-slot > :global(.trigger.inline .tag.acct) {
			display: none;
		}
	}
	/* A narrow toolbar shows at most one shortcut, and none next to the queue controls. */
	:global(.compact-tools) .model-slot > :global(.trigger.inline :is(.chev, .speed, .acct)),
	:global(.compact-tools.busy-tools) .model-slot > :global(.trigger.inline .think) {
		display: none;
	}
</style>
