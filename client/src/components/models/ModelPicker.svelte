<script lang="ts">
	import { t } from "../../lib/i18n";
	import ModelField from "./ModelField.svelte";
	import { app } from "../../lib/store.svelte";
	import { modelConnectionTab } from "../../lib/settings-search";
	import { isAcpProvider } from "../../lib/agent-family";
	import { autoModelFor, isAutoModelId } from "../../lib/acp-auto";
	import { getPane } from "../../lib/pane";
	import type { DefaultModelSelection } from "../../lib/types";

	/** The composer's model button: the shared ModelField, wired to this chat's model and the open-picker shortcut. */
	let open = $state(false);

	const pane = getPane();
	const models = $derived(app.models.filter(m => !m.imageGeneration));
	const pending = $derived(app.nextConnection(pane.id));
	const eff = $derived(app.effectiveOf(pane.id));

	// A bare ACP model id routes to an account; its label is not the model running in this conversation.
	const route = $derived(models.find(m => m.provider === eff.provider && m.id === eff.model));
	const implicit = $derived((isAcpProvider(eff.provider) || route?.api === "acp") && !eff.model.includes("/"));
	const reported = $derived((pane.id ? app.chatOf(pane.id)?.acp?.model : undefined) ?? route?.cliDefaultModel);
	const selectedId = $derived(implicit && reported && reported.id !== "default" ? `${eff.model}/${reported.id}` : eff.model);
	// a CLI with several accounts: which one this chat runs on (an "any account" draft has none yet)
	const accountTag = $derived.by(() => {
		if (!isAcpProvider(eff.provider) || isAutoModelId(eff.model) || !autoModelFor(models, { provider: eff.provider, model: selectedId })) return undefined;
		const own = models.find(m => m.provider === eff.provider && m.id === selectedId) ?? models.find(m => m.provider === eff.provider && m.id === eff.model.split("/", 1)[0]);
		return own?.accountName ?? own?.account;
	});

	let lastTick = app.modelPickerTick;
	$effect(() => {
		const tick = app.modelPickerTick;
		if (tick === lastTick) return;
		lastTick = tick;
		if (pane.focused) open = true;
	});

	function pick(c: DefaultModelSelection | null) {
		if (!c) return;
		// The model and its strength are one choice: send both together so the chat never holds a mismatched pair.
		return app.chooseChatModel(c, pane.id);
	}
</script>

<ModelField
	variant="inline"
	bind:open
	{models}
	providers={app.providers}
	value={eff.model ? { provider: eff.provider, model: selectedId } : null}
	pinned={!!eff.accountPinned}
	account={accountTag}
	shownName={implicit ? reported?.name ?? t("CLI 기본 모델") : undefined}
	nextTurn={!!pane.id && !!app.running[pane.id]}
	retrying={!!app.chatOf(pane.id)?.retrying}
	nextConnection={!!pending}
	level={eff.thinkingLevel}
	tier={eff.serviceTier}
	tierApi={app.api}
	favs={app.favModels}
	label={t("모델 선택")}
	onfav={(p, id) => app.toggleFavModel(p, id)}
	onmove={(p, id, dir, keys) => app.moveFavModel(p, id, dir, keys)}
	onmanage={(provider) => app.openSettings(modelConnectionTab(provider, app.providers))}
	onpick={pick}
	onoption={(patch) => app.chooseChatModel(patch, pane.id)}
/>
