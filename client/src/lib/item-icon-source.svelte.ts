import { writable } from "svelte/store";
import type { Api } from "./api";
import { app } from "./store.svelte";
import { decodeIcons } from "./item-icons";

// All cards in a pane and its dialogs share one request, including refreshes. Drop image data
// with the last view, and never show the previous project's icons while changing folders.
function source(api: Api, cwd?: string | null) {
	const store = writable(new Map<string, string>());
	let generation = 0;
	let revision = "";
	let queued = false;
	return {
		users: 0,
		subscribe: store.subscribe,
		load(next: string, force: boolean) {
			if (revision === next && !force) return;
			revision = next;
			if (queued) return;
			queued = true;
			queueMicrotask(() => { queued = false; });
			const run = ++generation;
			void api.toolIcons(cwd).then(decodeIcons).catch(() => new Map<string, string>()).then((icons) => {
				if (run === generation) store.set(icons);
			});
		},
	};
}
const sources = new WeakMap<Api, Map<string, ReturnType<typeof source>>>();

export function itemIcons(context: () => { serverId: string | null; cwd?: string | null }, refresh?: () => number | undefined) {
	let icons = $state.raw(new Map<string, string>());
	$effect(() => {
		const { serverId, cwd } = context();
		const link = serverId ? app.links[serverId] : undefined;
		icons = new Map();
		if (!link || link.net !== "online") return;
		const api = link.api;
		const folders = sources.get(api) ?? new Map<string, ReturnType<typeof source>>();
		sources.set(api, folders);
		const key = cwd === null ? "server" : `project:${cwd ?? ""}`;
		const entry = folders.get(key) ?? source(api, cwd);
		folders.set(key, entry);
		entry.users++;
		const stop = entry.subscribe((value) => { icons = value; });
		let previous: number | undefined;
		$effect(() => {
			const current = refresh?.();
			const revision = `${app.skillsTick}/${app.mcpTick}/${app.serverExtensionsTick}/${link.itemIconsTick}`;
			if (previous !== undefined && previous !== current) {
				for (const other of folders.values()) other.load(revision, true);
			} else entry.load(revision, false);
			previous = current;
		});
		return () => {
			stop();
			if (!--entry.users) queueMicrotask(() => {
				if (!entry.users) folders.delete(key);
			});
		};
	});
	return () => icons;
}
