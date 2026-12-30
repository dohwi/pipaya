<script lang="ts">
	import { app } from "../../../lib/store.svelte";
	import { workDir, type DirBlock } from "../../../lib/nav";
	import { projectIcons, tileOf, type IconSource } from "../../../lib/project-icons.svelte";
	import { loadIconImage, peekIconImage } from "../../../lib/model-icon-image";
	import type { SidebarIcon } from "@shared/sidebar-icons";
	import Icon from "../../ui/Icon.svelte";

	/** The icon the user chose (`custom`), else the folder's `.agents/icon.png`, else a project's (or a lone folder's) own logo from its repository, else a tile with the first letter of `name` (without one: the line icon `fallback`). */
	let { server, id, dirs, name = "", seed = name, fallback, custom, size = 16 }: { server: string; id: string; dirs: readonly DirBlock[]; name?: string; seed?: string; fallback: "repo" | "folder" | "fork"; custom?: SidebarIcon; size?: number } = $props();

	const key = $derived(`${server}\u0000${id}`);
	const tile = $derived(name || custom?.text ? tileOf(name, seed, custom) : null);
	const icon = $derived(custom?.text || custom?.color ? undefined : projectIcons.of(key));
	/** The chosen picture; until it arrives, or when it cannot be read, the automatic icon stands in */
	let picture = $state<string | null>(null);
	$effect.pre(() => {
		const link = app.links[server];
		const conn = link?.api.connection;
		const image = custom?.image;
		picture = conn && image ? peekIconImage(conn, image) : null;
		if (!conn || !image || picture || !link?.online) return;
		// A warm reconnect may never transition through offline, and the image ID can stay the same.
		void link.folderIconsTick;
		let live = true;
		void loadIconImage(conn, image).then((url) => { if (live) picture = url; });
		return () => { live = false; };
	});
	/** Where the icon file may be: the main checkout (or the folder itself); a bare repository has none, so its checkouts */
	$effect(() => {
		const link = app.links[server];
		if (custom || !dirs.length || !link?.online || link.cached || dirs.some((d) => link.repos?.[d.path] === undefined)) return;
		const bare = dirs.flatMap((d) => (link.repos[d.path]?.bare ? [link.repos[d.path]!.top] : []));
		void projectIcons.loadFile(key, link.api, bare.length ? [...new Set(bare)].slice(0, 3) : [id], link.folderIconsTick);
	});
	$effect(() => {
		const link = app.links[server];
		if (icon || !projectIcons.noFile(key) || custom || !link?.online || link.cached || dirs.some((d) => link.repos?.[d.path] === undefined)) return; // wait until the server said which folders are repositories
		const sources = dirs.flatMap<IconSource>((d) => {
			for (const t of d.tabs) {
				const s = t.kind === "session" ? t.session : t.kind === "group" ? t.members.map((m) => link.sessionById.get(m.id)).find(Boolean) : undefined;
				if (s && workDir(s) === d.path) return [{ session: s.id, dir: d.path, repo: Boolean(link.repos?.[d.path]) }];
			}
			return [];
		});
		projectIcons.load(key, link.api, sources);
	});
</script>

{#if picture}<img class="pmark" src={picture} alt="" style:width="{size}px" style:height="{size}px" draggable="false" />{:else if icon}<img class="pmark" class:plate={icon.dark} src={icon.url} alt="" style:width="{size}px" style:height="{size}px" draggable="false" />{:else if tile}<span class="tile" class:plain={tile.plain} style:--hue={tile.hue} style:--chroma={tile.chroma} style:width="{size}px" style:height="{size}px" style:font-size="{Math.round(size * (tile.plain ? 0.8 : 0.6))}px" aria-hidden="true">{tile.text}</span>{:else}<Icon name={fallback} />{/if}

<style>
	.tile {
		display: grid;
		place-items: center;
		flex: none;
		border-radius: var(--radius-xs);
		background: oklch(0.52 var(--chroma) var(--hue));
		color: white;
		font-weight: 700;
		line-height: 1;
	}
	.tile.plain {
		background: none;
		color: var(--text);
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
