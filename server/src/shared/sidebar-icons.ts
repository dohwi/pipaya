/**
 * Icons the user chose for sidebar projects and folders: what one is, what it belongs to, and which one a row shows.
 * The client and the server's `sidebar` agent tool share these rules. Shown first: the chosen icon, then the logo found
 * in the repository, then a tile with the first letter.
 */

import { ICON_SHAPES, ICON_SHAPE_NAMES, type IconShape } from "./icon-shapes";

/** Tile colours by name, as hue and chroma: the lightness is fixed, so a white letter stays readable on each. */
export const ICON_COLORS = {
	gray: { hue: 260, chroma: 0.015 },
	red: { hue: 22, chroma: 0.14 },
	orange: { hue: 50, chroma: 0.11 },
	yellow: { hue: 85, chroma: 0.1 },
	green: { hue: 148, chroma: 0.11 },
	teal: { hue: 190, chroma: 0.09 },
	blue: { hue: 255, chroma: 0.13 },
	purple: { hue: 300, chroma: 0.13 },
	pink: { hue: 350, chroma: 0.13 },
} as const;
export type IconColor = keyof typeof ICON_COLORS;
export const ICON_COLOR_NAMES = Object.keys(ICON_COLORS) as IconColor[];
/** A colour name an agent gave, checked; left out stays automatic. */
export function colorOf(name: string | undefined): IconColor | undefined {
	if (name !== undefined && !Object.hasOwn(ICON_COLORS, name)) throw new Error(`color must be one of ${ICON_COLOR_NAMES.join(", ")}`);
	return name as IconColor | undefined;
}

/** The colour of an icon nobody chose one for: always the same for the same name. */
export function autoTone(seed: string): { hue: number; chroma: number } {
	let h = 0;
	for (const c of seed.normalize("NFC")) h = (h * 31 + c.codePointAt(0)!) >>> 0;
	return { hue: (h % 12) * 30, chroma: 0.1 };
}

/**
 * An uploaded picture (`img:<id>`), or a tile: one letter or emoji and a colour, either left out to keep the automatic
 * one. A picture drawn from a gallery shape keeps that shape and its colour, so the gallery shows them chosen again.
 */
export interface SidebarIcon {
	image?: string;
	shape?: IconShape;
	color?: IconColor;
	text?: string;
}
/** By folder path, repository root, or `manual:<id>` of a hand-made project. */
export type SidebarIconMap = Record<string, SidebarIcon>;

/** One visible character as people count them (an emoji family is one), or null. */
export function oneCharacter(raw: string): string | null {
	const s = raw.trim().normalize("NFC");
	if (!s || s.length > 40 || !/[\p{L}\p{N}\p{P}\p{S}]/u.test(s)) return null;
	return [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(s)].length === 1 ? s : null;
}

/** The icon with only its known fields, or what is wrong with it. */
export function checkIcon(raw: unknown): { icon: SidebarIcon } | { problem: string } {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { problem: "an icon must be an object" };
	const o = raw as Record<string, unknown>;
	if (Object.keys(o).some((k) => k !== "image" && k !== "shape" && k !== "text" && k !== "color")) return { problem: "an icon only has image, shape, text and color" };
	if (o.shape !== undefined && (typeof o.shape !== "string" || !Object.hasOwn(ICON_SHAPES, o.shape))) return { problem: `shape must be one of ${ICON_SHAPE_NAMES.join(", ")}` };
	if (o.color !== undefined && (typeof o.color !== "string" || !Object.hasOwn(ICON_COLORS, o.color))) return { problem: `color must be one of ${ICON_COLOR_NAMES.join(", ")}` };
	const shape = o.shape as IconShape | undefined;
	const color = o.color as IconColor | undefined;
	if (o.image !== undefined) {
		if (o.text !== undefined) return { problem: "an icon is either an image or a text/color tile" };
		if (color !== undefined && shape === undefined) return { problem: "color comes with shape: an uploaded picture already has its colour" };
		if (typeof o.image !== "string" || !/^img:[0-9a-f]{16}$/.test(o.image)) return { problem: "image must be an uploaded picture (img:<id>)" };
		return { icon: { image: o.image, ...(shape ? { shape } : {}), ...(color ? { color } : {}) } };
	}
	if (shape !== undefined) return { problem: "shape comes with an image: a built-in icon is drawn into a picture" };
	const icon: SidebarIcon = {};
	if (o.text !== undefined) {
		const text = typeof o.text === "string" ? oneCharacter(o.text) : null;
		if (!text) return { problem: "text must be one letter or emoji" };
		icon.text = text;
	}
	if (color !== undefined) icon.color = color;
	return icon.text || icon.color ? { icon } : { problem: "an icon needs an image, text or color" };
}

type Repo = { root: string; top: string; main?: boolean } | null | undefined;

/** What a folder's icon is stored under: a repository's main checkout shares its project's, any other folder has its own. */
export const folderIconKey = (path: string, repo: Repo): string => (repo && path === repo.top && (repo.main ?? repo.top === repo.root) ? repo.root : path);

/** The icon a folder row shows: its own, else the one of its repository. */
export function folderIcon(icons: SidebarIconMap, path: string, repo: Repo): SidebarIcon | undefined {
	const own = folderIconKey(path, repo);
	if (Object.hasOwn(icons, own)) return icons[own];
	return repo && Object.hasOwn(icons, repo.root) ? icons[repo.root] : undefined;
}
