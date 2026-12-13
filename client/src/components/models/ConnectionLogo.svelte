<script lang="ts">
	import ModelLogo from "./ModelLogo.svelte";
	import { PIPAYA_ICON } from "../../lib/brand";
	import type { ProviderInfo } from "../../lib/types";

	/**
	 * A connection's own logo, beside its name (connection cards, edit forms, agent CLI headers), never on a model
	 * row or picker group heading: models show their maker. An agent CLI shows its official logo, a custom connection
	 * the one chosen for it (an uploaded image or a mark), a built-in provider its maker's mark (Anthropic, OpenAI, …),
	 * anything else the pipaya mark. Drawn in its own colours, the one coloured logo of its block.
	 */
	let {
		provider,
		icon,
		conn,
		size = 16,
	}: {
		/** The connection as listed by GET /providers (its `icon`, whether it is built in); or just its id. */
		provider?: Pick<ProviderInfo, "id" | "icon" | "builtin"> | null;
		/** A logo chosen here (a form preview); wins over the provider's own. */
		icon?: string | null;
		conn?: { baseUrl: string; token: string } | null;
		size?: number;
	} = $props();

	const shown = $derived(icon || provider?.icon || (provider?.builtin ? undefined : PIPAYA_ICON));
</script>

<span class="clogo" aria-hidden="true"><ModelLogo {conn} icon={shown} provider={provider?.id} {size} colored /></span>

<style>
	.clogo {
		flex: none;
		display: inline-flex;
	}
</style>
