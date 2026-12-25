/**
 * A project's own icon for the sidebar: the favicon (or logo) kept in its repository, read through a conversation that
 * works there. Nothing of it is stored: found once per app run. Shown first: an icon the user chose
 * (`@shared/sidebar-icons`), then the folder's own `.agents/icon.png` (re-read when it changes), then the logo found here,
 * then a letter tile.
 */
import { SvelteMap } from "svelte/reactivity";
import { autoTone, ICON_COLORS, type SidebarIcon } from "@shared/sidebar-icons";
import type { Api } from "./api";
import { leafName } from "./sidebar-model";

export interface ProjectIcon {
	url: string;
	/** Drawn in near-black only: needs a light plate on the dark theme */
	dark: boolean;
}
/** A folder to look in, and a conversation whose files include it. */
export interface IconSource {
	session: string;
	dir: string;
	/** The folder is in a git repository. Outside one, a deep match belongs to some project further down. */
	repo: boolean;
}

const TYPES: Record<string, string> = { svg: "image/svg+xml", png: "image/png", webp: "image/webp", ico: "image/x-icon" };
const MAX_BYTES = 512 * 1024;
/** Files opened per folder before giving up on it: the best match may be too big, or no picture at all */
const MAX_TRIES = 3;
const extOf = (path: string) => path.slice(path.lastIndexOf(".") + 1).toLowerCase();

/** The possible project icons among `paths`, likeliest first: a plain favicon near the top, not a variant kept for tests or a preview channel. */
export function rankIcons(paths: readonly string[]): string[] {
	const score = (path: string) => {
		const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
		const m = /^(favicon|icon|logo|app-icon)(?:[-_.@]?(\d+)(?:x\d+)?)?\.(svg|png|webp|ico)$/.exec(name);
		if (!m) return Infinity;
		const size = m[2] ? Number(m[2]) : 64;
		return (
			path.split("/").length * 2 +
			(m[1] === "favicon" ? 0 : 6) +
			(m[3] === "ico" ? 3 : 0) +
			(size < 32 ? 3 : size > 256 ? 2 : 0) +
			(/(^|[/_-])(canary|beta|dev|tests?|fixtures?|examples?|vendor|tmp|out)([/_-]|$)/i.test(path) ? 20 : 0)
		);
	};
	return [...new Set(paths)]
		.map((path) => ({ path, s: score(path) }))
		.filter((c) => c.s < Infinity)
		.sort((a, b) => a.s - b.s)
		.map((c) => c.path);
}

/** Whether the picture's visible pixels are all but black. */
async function isDark(url: string): Promise<boolean> {
	const img = new Image();
	img.src = url;
	await img.decode();
	const c = document.createElement("canvas");
	c.width = c.height = 16;
	const g = c.getContext("2d", { willReadFrequently: true });
	if (!g) return false;
	g.drawImage(img, 0, 0, 16, 16);
	const px = g.getImageData(0, 0, 16, 16).data;
	let sum = 0;
	let seen = 0;
	for (let i = 0; i < px.length; i += 4) {
		if (px[i + 3]! < 128) continue;
		sum += Math.max(px[i]!, px[i + 1]!, px[i + 2]!);
		seen++;
	}
	return seen > 0 && sum / seen < 70;
}

/** The letter tile of a project without an icon: the first letter of `name`, and a hue from `seed` (the same on every server). */
export function letterMark(name: string, seed = name): { letter: string; hue: number } {
	// NFC: macOS may hand over a Korean folder name as separate jamo
	return { letter: (/[\p{L}\p{N}]/u.exec(name.normalize("NFC"))?.[0] ?? "·").toUpperCase(), hue: autoTone(seed).hue };
}

/**
 * What a mark stands for: the repository when there is one, so a folder keeps its icon, letter and colour when a second
 * folder of the same repository opens and the two are grouped under a project header.
 */
export function markOf(path: string, root: string | undefined, home: string | undefined, rename: (path: string) => string | undefined): { id: string; name: string; seed: string } {
	const id = root ?? path;
	const seed = leafName(id, home);
	// a name the user gave this very folder wins; the hue stays with the real folder name, so renaming keeps the colour
	return { id, name: rename(path) ?? rename(id) ?? seed, seed };
}

/** The tile to draw: what the user chose of it, the rest from the automatic letter. An emoji without a colour stands on no tile. */
export function tileOf(name: string, seed: string, custom?: SidebarIcon): { text: string; hue: number; chroma: number; plain: boolean } {
	const auto = letterMark(name, seed);
	const color = custom?.color ? ICON_COLORS[custom.color] : { ...autoTone(seed) };
	return { text: custom?.text ?? auto.letter, ...color, plain: !custom?.color && /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(custom?.text ?? "") };
}

class ProjectIcons {
	private found = new SvelteMap<string, ProjectIcon>();
	/** Icon files (`.agents/icon.png`): null when the folder has none, missing until the server answered */
	private files = new SvelteMap<string, ProjectIcon | null>();
	private bytes = new Map<string, Uint8Array>();
	private fileAsked = new Map<string, string>();
	private asked = new Set<string>();
	/** One look-up at a time: the first one in a folder makes the server walk it */
	private queue: Promise<void> = Promise.resolve();

	of(key: string): ProjectIcon | undefined {
		return this.files.get(key) ?? this.found.get(key);
	}

	/** Whether the server said this one has no icon file, so its logo is worth looking for. */
	noFile(key: string): boolean {
		return this.files.get(key) === null;
	}

	/** Read the icon file of the first of `dirs` that has one, once per `revision`. */
	async loadFile(key: string, api: Pick<Api, "folderIconFile">, dirs: readonly string[], revision: number): Promise<void> {
		const ask = [revision, ...dirs].join("\u0000");
		if (this.fileAsked.get(key) === ask) return;
		this.fileAsked.set(key, ask);
		let blob: Blob | null = null;
		try {
			for (const dir of dirs) if ((blob = await api.folderIconFile(dir))) break;
		} catch {
			// an older server, a folder it may not read, or a lost connection: keep what is shown, a reconnect asks again
			if (this.fileAsked.get(key) === ask && !this.files.has(key)) this.files.set(key, null);
			return;
		}
		const data = blob && new Uint8Array(await blob.arrayBuffer());
		if (this.fileAsked.get(key) !== ask) return; // a newer read is on its way
		const old = this.files.get(key);
		const had = this.bytes.get(key);
		if (old && data && had?.length === data.length && had.every((b, i) => b === data[i])) return;
		let icon: ProjectIcon | null = null;
		if (blob && data) {
			const url = URL.createObjectURL(blob);
			try {
				icon = { url, dark: await isDark(url) };
			} catch {
				URL.revokeObjectURL(url);
			}
			if (this.fileAsked.get(key) !== ask) {
				if (icon) URL.revokeObjectURL(url);
				return;
			}
		}
		if (icon && data) this.bytes.set(key, data);
		else this.bytes.delete(key);
		this.files.set(key, icon);
		if (old) URL.revokeObjectURL(old.url);
	}

	load(key: string, api: Pick<Api, "listFiles" | "fetchFile">, sources: readonly IconSource[]) {
		// asked once per set of folders: a project that gains a folder may find the icon its first one did not have
		const ask = [key, ...sources.map((s) => s.dir).sort()].join("\u0000");
		if (!sources.length || this.asked.has(ask)) return;
		this.asked.add(ask);
		this.queue = this.queue.then(() => (this.found.has(key) ? undefined : this.look(key, api, sources))).catch(() => {});
	}

	private async look(key: string, api: Pick<Api, "listFiles" | "fetchFile">, sources: readonly IconSource[]) {
		for (const { session, dir, repo } of sources.slice(0, 3)) {
			let paths: string[];
			try {
				// every name before choosing: a favicon deep in an example must not beat the logo at the top. The server walks the folder once for all three
				const lists = await Promise.all(["favicon", "icon", "logo"].map((q) => api.listFiles(dir, q)));
				paths = lists.flatMap((l) => l.entries.filter((e) => !e.dir && (repo || e.path.split("/").length <= 2)).map((e) => e.path));
			} catch {
				continue; // this folder cannot be read (gone, or outside the workspace): try the next one
			}
			for (const path of rankIcons(paths).slice(0, MAX_TRIES)) {
				let url: string | undefined;
				try {
					const raw = await api.fetchFile(session, path);
					if (raw.size > MAX_BYTES) continue;
					// the server may label an SVG as text; an <img> never runs what is inside one
					url = URL.createObjectURL(new Blob([raw], { type: TYPES[extOf(path)] }));
					this.found.set(key, { url, dark: await isDark(url) });
					return;
				} catch {
					if (url) URL.revokeObjectURL(url); // unreadable, or not a picture after all: try the next best
				}
			}
		}
	}
}

export const projectIcons = new ProjectIcons();
