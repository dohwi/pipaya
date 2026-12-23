<script lang="ts">
	import { app } from "../../../lib/store.svelte";
	import { workDir, type DirBlock } from "../../../lib/nav";
	import { letterMark, projectIcons, type IconSource } from "../../../lib/project-icons.svelte";
	import Icon from "../../ui/Icon.svelte";

	/** A project's (or a lone folder's) own icon from its repository, else a tile with the first letter of `name` (without one: the line icon `fallback`). */
	let { server, id, dirs, name = "", seed = name, fallback, size = 16 }: { server: string; id: string; dirs: readonly DirBlock[]; name?: string; seed?: string; fallback: "repo" | "folder" | "fork"; size?: number } = $props();

	const key = $derived(`${server}\u0000${id}`);
	const tile = $derived(name ? letterMark(name, seed) : null);
	const icon = $derived(projectIcons.of(key));
	$effect(() => {
		const link = app.links[server];
		if (icon || !link?.online || link.cached || dirs.some((d) => link.repos?.[d.path] === undefined)) return; // wait until the server said which folders are repositories
		const sources = dirs.flatMap<IconSource>((d) => {
			for (const t of d.tabs) {
				const s = t.kind === "session" ? t.session : t.kind === "group" ? t.members.map((m) => link.sessionById.get(m.id)).find(Boolean) : undefined;
				if (s) return [{ session: s.id, dir: workDir(s), repo: Boolean(link.repos?.[d.path]) }];
			}
			return [];
		});
		projectIcons.load(key, link.api, sources);
	});
</script>

{#if icon}<img class="pmark" class:plate={icon.dark} src={icon.url} alt="" style:width="{size}px" style:height="{size}px" draggable="false" />{:else if tile}<span class="tile" style:--hue={tile.hue} style:width="{size}px" style:height="{size}px" style:font-size="{Math.round(size * 0.6)}px" aria-hidden="true">{tile.letter}</span>{:else}<Icon name={fallback} />{/if}

<style>
	.tile {
		display: grid;
		place-items: center;
		flex: none;
		border-radius: var(--radius-xs);
		background: oklch(0.52 0.1 var(--hue));
		color: white;
		font-weight: 700;
		line-height: 1;
	}
	.pmark {
		display: block;
		flex: none;
		object-fit: contain;
		border-radius: var(--radius-xs);
	}
	/* a black-only logo disappears on the dark theme */
	:global(:root[data-theme="dark"]) .pmark.plate {
		padding: 1px;
		background: #f4f4f5;
	}
</style>
