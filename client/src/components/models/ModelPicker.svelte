<script lang="ts">
	import { t } from "../../lib/i18n";
	import ModelField from "./ModelField.svelte";
	import { app } from "../../lib/store.svelte";
	import { composerModelScope } from "../../lib/chat-model-options";
	import { getPane } from "../../lib/pane";
	import type { DefaultModelSelection } from "../../lib/types";

	/** The composer's model button: the shared ModelField, wired to this chat's model and the open-picker shortcut. */
	let open = $state(false);

	const pane = getPane();
	const scope = $derived(composerModelScope(app.models, pane.id ? app.session(pane.id) : null));
	const eff = $derived(app.effectiveOf(pane.id));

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
		void app.configure(c, pane.id);
	}
</script>

<ModelField
	variant="inline"
	bind:open
	models={scope.models}
	onhandoff={scope.canHandoff ? () => { if (pane.id) app.askHandoff(pane.id, null, pane.server); } : undefined}
	providers={app.providers}
	value={eff.model ? { provider: eff.provider, model: eff.model } : null}
	level={eff.thinkingLevel}
	tier={eff.serviceTier}
	tierApi={app.api}
	favs={app.favModels}
	label={scope.scoped ? t("이 계정의 모델 선택") : t("모델 선택")}
	onfav={(p, id) => app.toggleFavModel(p, id)}
	onmove={(p, id, dir, keys) => app.moveFavModel(p, id, dir, keys)}
	onmanage={() => (app.openSettings("agent"))}
	onpick={pick}
/>
