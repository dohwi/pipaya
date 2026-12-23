<script lang="ts">
	import { untrack, type Snippet } from "svelte";
	import { t } from "../../lib/i18n";
	import { itemIcons } from "../../lib/item-icon-source.svelte";
	import { tileToPng } from "../../lib/icon-tile";
	import { app } from "../../lib/store.svelte";
	import IconChooser, { type IconChoice } from "./IconChooser.svelte";
	import ItemIcon from "./ItemIcon.svelte";

	/**
	 * Choose the icon of an MCP server, skill or subagent role (`id` as in `ItemIcon`: a role is `<scope>/<name>`).
	 * Whatever is chosen becomes the item's own PNG file on the server, so chats, other devices and server sync use it too.
	 */
	let { serverId, kind, id, cwd, placeholder, onclose }: { serverId: string | null; kind: "mcp" | "skill" | "role"; id: string; cwd?: string; placeholder?: Snippet; onclose: () => void } = $props();

	const name = $derived(id.slice(id.indexOf("/") + 1));
	const icons = itemIcons(() => ({ serverId, cwd: kind === "mcp" ? null : cwd }));
	const own = $derived(icons().has(`${kind}:${id}`));

	async function save(choice: IconChoice) {
		const link = untrack(() => (serverId ? app.links[serverId] : undefined));
		if (!link) throw new Error(t("서버에 연결되어 있지 않습니다"));
		await link.api.setItemIcon({ kind, id, ...(cwd && kind !== "mcp" ? { cwd } : {}), data: choice.kind === "auto" ? null : choice.kind === "image" ? choice.picture : tileToPng(choice.tile) });
		link.itemIconsTick++;
	}
</script>

<IconChooser title={name} {name} saved={own ? { image: true } : undefined} autoNote={kind === "role" ? t("모델 로고나 이름에 어울리는 기본 아이콘을 자동으로 보여 줍니다") : t("이름에 어울리는 기본 아이콘을 자동으로 보여 줍니다")} onsave={save} {onclose}>
	{#snippet current(which)}<ItemIcon {serverId} {kind} {id} {cwd} {placeholder} automatic={which === "auto"} large />{/snippet}
</IconChooser>
