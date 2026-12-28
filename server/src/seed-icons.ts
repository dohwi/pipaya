import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { isValidExtensionId } from "./extension-settings.ts";
import { BUILTIN_ICON_TOOLS, readIconFile } from "./item-icons.ts";

const groups = ["mcp", "tools", "client"] as const;
type Group = typeof groups[number];

function validName(group: Group, name: string): boolean {
	if (!name.endsWith(".png")) return false;
	const id = name.slice(0, -4);
	if (group === "client") return isValidExtensionId(id);
	if (group === "tools") return BUILTIN_ICON_TOOLS.includes(id);
	return /^[\w-]+$/.test(id);
}

// In addition to the catalog's signature and dimensions, reject truncated or corrupt chunks before replacing artwork.
function completePng(bytes: Buffer): boolean {
	let data = false;
	for (let pos = 8; pos + 12 <= bytes.length;) {
		const size = bytes.readUInt32BE(pos);
		const end = pos + 8 + size;
		if (end + 4 > bytes.length || crc32(bytes.subarray(pos + 4, end)) !== bytes.readUInt32BE(end)) return false;
		const type = bytes.toString("latin1", pos + 4, pos + 8);
		if (pos === 8 && size !== 13) return false;
		if (type === "IDAT" && size) data = true;
		if (type === "IEND") return data && !size && end + 4 === bytes.length;
		pos = end + 4;
	}
	return false;
}

/** Walk only fixed components below an installation root, never through links. */
export function seedDirectory(root: string, name: string, create: boolean): string | undefined {
	const path = join(root, name);
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (!stat) {
		if (!create) return undefined;
		mkdirSync(path, { mode: 0o700 });
	} else if (!stat.isDirectory()) throw new Error(`Unsafe import directory: ${name}`);
	return path;
}

function iconDir(root: string, group: Group): string {
	return seedDirectory(seedDirectory(root, "icons", true)!, group, true)!;
}

function install(dir: string, group: Group, name: string, bytes: Buffer, backup?: string): boolean {
	const target = join(iconDir(dir, group), name);
	const existing = lstatSync(target, { throwIfNoEntry: false });
	if (existing) {
		if (!existing.isFile()) throw new Error("Unsafe icon target");
		if (!backup) return false;
		const old = readIconFile(target, true);
		if (!old) throw new Error("Cannot back up icon");
		writeFileSync(join(iconDir(backup, group), name), old, { flag: "wx", mode: 0o600 });
	}
	const temp = join(dir, "icons", group, `${randomUUID()}.tmp`);
	try {
		writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
		if (existing) renameSync(temp, target);
		else linkSync(temp, target); // publish atomically without clobbering a concurrent addition
	} finally {
		rmSync(temp, { force: true });
	}
	return true;
}

/** With no destination, count eligible files for the read-only preview. */
export function seedIcons(source: string, destination?: string, backup?: string) {
	const counts = { copied: 0, skipped: 0, errors: 0 };
	let root;
	try { root = seedDirectory(source, "icons", false); }
	catch { counts.errors++; }
	if (!root) return counts;
	for (const group of groups) {
		try {
			const dir = seedDirectory(root, group, false);
			if (!dir) continue;
			for (const name of readdirSync(dir)) {
				if (!validName(group, name)) continue;
				try {
					const bytes = readIconFile(join(dir, name));
					if (!bytes || !completePng(bytes)) counts.errors++;
					else if (!destination || install(destination, group, name, bytes, backup)) counts.copied++;
					else counts.skipped++;
				} catch { counts.errors++; }
			}
		} catch { counts.errors++; }
	}
	return counts;
}
