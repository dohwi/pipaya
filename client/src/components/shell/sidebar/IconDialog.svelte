<script lang="ts">
	import { untrack } from "svelte";
	import { t } from "../../../lib/i18n";
	import { tileToPng } from "../../../lib/icon-tile";
	import { app } from "../../../lib/store.svelte";
	import IconChooser, { type IconChoice } from "../../ui/IconChooser.svelte";
	import ProjectMark from "./ProjectMark.svelte";

	/**
	 * Choose the icon of a sidebar project or folder. Kept by the server under `key`, so every device and the agents'
	 * `sidebar` tool see the same one.
	 */
	let { server, key, title, face, onclose }: { server: string; key: string; title: string; face: { id: string; name: string; seed: string }; onclose: () => void } = $props();

	const link = untrack(() => app.links[server]);
	const saved = untrack(() => link?.sidebarIcons?.[key]);

	async function save(choice: IconChoice) {
		if (!link) return;
		if (choice.kind === "auto") return link.setSidebarIcon(key, null);
		if (choice.kind === "tile") return link.setSidebarIcon(key, { ...(choice.text ? { text: choice.text } : {}), ...(choice.color ? { color: choice.color } : {}) });
		if (choice.kind === "glyph" && choice.shape === saved?.shape && choice.color === saved.color) return;
		const { icon } = await link.api.uploadIcon(choice.kind === "image" ? choice.picture : tileToPng(choice.tile));
		await link.setSidebarIcon(key, choice.kind === "glyph" ? { image: icon, shape: choice.shape, color: choice.color } : { image: icon });
	}
</script>

<IconChooser {title} name={face.name} seed={face.seed} saved={saved && { image: !!saved.image && !saved.shape, shape: saved.shape, text: saved.text, color: saved.color }} autoNote={t("폴더의 .agents/icon.png나 저장소의 로고를 쓰고, 없으면 이름의 첫 글자를 보여 줍니다")} onsave={save} {onclose}>
	{#snippet current(which)}<ProjectMark {server} id={face.id} name={face.name} seed={face.seed} dirs={[]} fallback="folder" custom={which === "saved" ? saved : undefined} size={40} />{/snippet}
</IconChooser>
