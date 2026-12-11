<script lang="ts">
	import type { ComponentProps } from "svelte";
	import { Api } from "../../lib/api";
	import { app } from "../../lib/store.svelte";
	import { autoModelFor } from "../../lib/acp-auto";
	import ModelField from "./ModelField.svelte";

	/**
	 * A settings ModelField bound to one server: its icons, its favourites (editable only on the open server, where they
	 * live) and the same "can no longer be used" warning everywhere (the model is gone, or its connection has no key).
	 * Every settings screen that saves a model uses this, so they all behave alike; the composer uses ModelPicker.
	 * `speed` gives the picker its speed row (only where the saved choice keeps a speed).
	 */
	let { serverId, speed = false, invalid, ...rest }: Omit<ComponentProps<typeof ModelField>, "conn" | "favs" | "onfav" | "onmove" | "tierApi" | "variant" | "account" | "pinned"> & {
		serverId: string;
		speed?: boolean;
	} = $props();

	const server = $derived(app.servers.find((s) => s.id === serverId));
	const own = $derived(serverId === app.serverId);
	const info = $derived(rest.value ? rest.models.find((m) => m.provider === rest.value!.provider && m.id === rest.value!.model) : undefined);
	const noKey = $derived(Boolean(rest.value) && (rest.providers ?? []).some((p) => p.id === rest.value!.provider && !p.configured));
	const broken = $derived(invalid ?? (Boolean(rest.value) && (noKey || !info || !info.configured)));
	// one account of a CLI with several, chosen in the picker's account option: the field says which ("any account" says nothing)
	const account = $derived(rest.value && info && autoModelFor(rest.models, rest.value) ? (info.accountName ?? info.account) : undefined);
	const tierApi = $derived(speed && server ? new Api({ baseUrl: server.baseUrl, token: server.token }) : null);
</script>

<ModelField
	{...rest}
	conn={server ? { baseUrl: server.baseUrl, token: server.token } : null}
	favs={own ? app.favModels : []}
	onfav={own ? (p, id) => app.toggleFavModel(p, id) : undefined}
	onmove={own ? (p, id, dir, keys) => app.moveFavModel(p, id, dir, keys) : undefined}
	{tierApi}
	{account}
	invalid={broken}
/>
