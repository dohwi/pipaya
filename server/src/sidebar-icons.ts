import type { Database } from "bun:sqlite";
import { constants, existsSync, readdirSync, statSync } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { badRequest } from "./errors.ts";
import { resizeImage } from "./image-resize.ts";
import { checkPicture, type ModelIcons } from "./model-icons.ts";
import { checkIcon, type SidebarIcon, type SidebarIconMap } from "./shared/sidebar-icons.ts";
import { isManualRoot, manualRoot } from "./shared/sidebar-projects.ts";

const ROW = "sidebar_icons";
export const MAX_SIDEBAR_ICONS = 500;
/** A picture an agent points at; it is shrunk before it is stored. */
const MAX_SOURCE_BYTES = 10 * 1024 * 1024;
const ICON_PX = 128;
/** The icon a folder brings along, next to its skills and roles. Shown unless the user chose another one. */
export const FOLDER_ICON_FILE = join(".agents", "icon.png");

/** Gone for good: its parent still lists other things. An empty parent may be a disk that is not mounted now. */
function removed(path: string): boolean {
	if (existsSync(path)) return false;
	try {
		return readdirSync(dirname(path)).length > 0;
	} catch {
		return false;
	}
}

/** The real place of a picture an agent points at; `inside` judges it after symlinks. */
export async function pictureFile(file: string, inside: (real: string) => boolean): Promise<string> {
	const real = await realpath(file).catch(() => null);
	if (!real) throw badRequest("image file not found");
	if (!inside(real)) throw badRequest("the image must be inside this session's working folder or its repository");
	return real;
}

/** The bytes of a picture file (`real`: no symlink), checked to be a raster image of a sane size. */
export async function readPicture(real: string): Promise<Buffer> {
	const fh = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const st = await fh.stat();
		if (!st.isFile()) throw badRequest("image is not a file");
		if (st.size > MAX_SOURCE_BYTES) throw badRequest(`image is larger than ${MAX_SOURCE_BYTES / 1024 / 1024} MB`);
		const data = await fh.readFile();
		checkPicture(data);
		return data;
	} finally {
		await fh.close();
	}
}

export interface Picture {
	mime: string;
	data: Buffer;
}

/**
 * Icons chosen for sidebar projects and folders. Kept apart from the `sidebar` client setting, which clients replace as
 * a whole: an app from before icons would erase them. Each entry is written alone, by the app and the `sidebar` tool alike.
 */
export class SidebarIcons {
	private projects: Set<string>;
	/** Shrunk icon files by real path, so an unchanged one is decoded once. */
	private files = new Map<string, { version: string; picture: Picture | null }>();

	constructor(
		private db: Database,
		private images: ModelIcons,
		private opts: { allowedDir: (dir: string) => boolean; allowedFile: (real: string) => boolean; onChange: () => void; projects: () => readonly string[] },
	) {
		this.projects = new Set(opts.projects());
		const all = this.read();
		const live = Object.fromEntries(Object.entries(all).filter(([k]) => !isManualRoot(k) || this.projects.has(k.slice(manualRoot("").length))));
		if (Object.keys(live).length !== Object.keys(all).length) this.write(live);
	}

	private read(): SidebarIconMap {
		const row = this.db.query("SELECT data FROM settings WHERE key = $key").get({ key: ROW }) as { data: string } | null;
		return row ? (JSON.parse(row.data) as SidebarIconMap) : {};
	}

	private write(icons: SidebarIconMap): void {
		this.db.query("INSERT INTO settings (key, data) VALUES ($key, $data) ON CONFLICT(key) DO UPDATE SET data = $data").run({ key: ROW, data: JSON.stringify(icons) });
	}

	/** The icons in use. Those of deleted folders are forgotten, so a new folder at the same path starts plain. */
	list(): SidebarIconMap {
		const all = this.read();
		const live = Object.fromEntries(Object.entries(all).filter(([k]) => isManualRoot(k) || !removed(k)));
		if (Object.keys(live).length !== Object.keys(all).length) this.write(live);
		return live;
	}

	/** Set one icon; null goes back to the automatic one. */
	set(key: string, raw: unknown): SidebarIconMap {
		const icons = this.list();
		if (raw === null) {
			if (!Object.hasOwn(icons, key)) return icons;
			delete icons[key];
		} else {
			if (isManualRoot(key)) {
				if (!/^manual:[\w-]{1,64}$/.test(key)) throw badRequest("invalid project id");
			} else {
				if (!isAbsolute(key) || resolve(key) !== key) throw badRequest("key must be an absolute folder path or manual:<project id>");
				if (!this.opts.allowedDir(key)) throw badRequest("the folder is outside the workspace this server allows");
				if (!statSync(key, { throwIfNoEntry: false })?.isDirectory()) throw badRequest("the folder does not exist");
			}
			const res = checkIcon(raw);
			if ("problem" in res) throw badRequest(res.problem);
			if (res.icon.image && !this.images.has(res.icon.image)) throw badRequest("icon image not found: upload it first");
			if (!Object.hasOwn(icons, key) && Object.keys(icons).length >= MAX_SIDEBAR_ICONS) throw badRequest(`at most ${MAX_SIDEBAR_ICONS} icons`);
			icons[key] = res.icon;
		}
		this.write(icons);
		this.opts.onChange();
		return icons;
	}

	/** The `sidebar` setting changed: icons of hand-made projects that went away go with them. */
	projectsChanged(): void {
		const now = new Set(this.opts.projects());
		const gone = [...this.projects].filter((id) => !now.has(id)).map(manualRoot);
		this.projects = now;
		const icons = this.read();
		const drop = gone.filter((k) => Object.hasOwn(icons, k));
		if (!drop.length) return;
		for (const k of drop) delete icons[k];
		this.write(icons);
		this.opts.onChange();
	}

	/** Uploaded pictures the icons use. */
	pictures(): string[] {
		return Object.values(this.read()).flatMap((i: SidebarIcon) => (i.image ? [i.image] : []));
	}

	/** Store the picture in `file` as a small icon. `inside` judges the real location, after symlinks. */
	async addFile(file: string, inside: (real: string) => boolean): Promise<string> {
		return this.images.add((await this.shrink(await pictureFile(file, inside))).data);
	}

	/** Store a drawn icon. */
	addPng(png: Buffer): string {
		return this.images.add(png);
	}

	/** The picture in `dir`'s own icon file; null without one, or when it is not a usable picture. */
	async folderFile(dir: string): Promise<Picture | null> {
		if (!isAbsolute(dir) || resolve(dir) !== dir) throw badRequest("dir must be an absolute folder path");
		if (!this.opts.allowedDir(dir)) throw badRequest("the folder is outside the workspace this server allows");
		const real = await realpath(join(dir, FOLDER_ICON_FILE)).catch(() => null);
		if (!real || !this.opts.allowedFile(real)) return null;
		const st = statSync(real, { throwIfNoEntry: false });
		if (!st?.isFile()) return null;
		const version = `${st.mtimeMs}-${st.ctimeMs}-${st.ino}-${st.size}`;
		const known = this.files.get(real);
		if (known?.version === version) return known.picture;
		const picture = await this.shrink(real).catch(() => null);
		if (this.files.size >= MAX_SIDEBAR_ICONS) this.files.clear();
		this.files.set(real, { version, picture });
		return picture;
	}

	private async shrink(real: string): Promise<Picture> {
		const small = await resizeImage(await readPicture(real), { maxWidth: ICON_PX, maxHeight: ICON_PX, maxBytes: 256 * 1024 });
		if (!small) throw badRequest("the image cannot be read");
		return { mime: small.mimeType, data: Buffer.from(small.data, "base64") };
	}
}
