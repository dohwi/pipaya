import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { Zip, ZipDeflate, ZipPassThrough } from "fflate";
import { conflict, HttpError } from "./errors.ts";
import { MAX_FILE_BYTES } from "./uploads.ts";

// Emit only portable paths, never links, devices, Git internals or duplicate extraction targets.
function portable(name: string) {
	return name === name.trim() && !name.endsWith(".") && !/[\x00-\x1f<>:"/\\|?*\ufffd]/.test(name)
		&& !/^(?:\.git$|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);
}
const tooLarge = () => new HttpError(413, "too_large", "folder too large");
const changed = () => conflict("entry changed");
const unsupported = () => conflict("unsupported folder contents");

/** Read-only, no staging files. Keep only the bounded ZIP until the last validation succeeds. */
export async function folderZip(root: string, cancelled: () => boolean) {
	const chunks: Uint8Array[] = [];
	let size = 0, bytes = 0, metadata = 0;
	const names = new Set<string>();
	const archive = new Zip((err, chunk) => {
		if (err) throw err;
		if ((size += chunk.length) > MAX_FILE_BYTES) throw tooLarge();
		chunks.push(chunk);
	});
	const check = () => { if (cancelled()) throw changed(); };
	async function add(path: string, key: string, depth: number) {
		check();
		if (depth > 64 || names.size >= 2000 || Buffer.byteLength(key) > 4096 || (metadata += Buffer.byteLength(key)) > 1024 * 1024) throw tooLarge();
		const folded = key.normalize("NFC").toLowerCase();
		if (!portable(basename(path)) || names.has(folded)) throw unsupported();
		names.add(folded);
		const st = await lstat(path, { bigint: true });
		if (st.isSymbolicLink() || relative(path, await realpath(path))) throw unsupported();
		if (st.isDirectory()) {
			const entry = new ZipPassThrough(`${key}/`);
			archive.add(entry);
			entry.push(new Uint8Array(), true);
			for await (const child of await opendir(path)) await add(join(path, child.name), `${key}/${child.name}`, depth + 1);
		} else {
			if (!st.isFile() || st.nlink !== 1n) throw unsupported();
			const len = Number(st.size);
			if ((bytes += len) > MAX_FILE_BYTES) throw tooLarge();
			const fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
			try {
				const pinned = await fd.stat({ bigint: true });
				if (!pinned.isFile() || pinned.dev !== st.dev || pinned.ino !== st.ino || relative(path, await realpath(path))) throw changed();
				const entry = new ZipDeflate(key, { level: 1 });
				archive.add(entry);
				const buffer = Buffer.allocUnsafe(Math.min(128 * 1024, len));
				if (!len) entry.push(buffer, true);
				for (let offset = 0; offset < len;) {
					check();
					const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, len - offset), offset);
					if (!bytesRead) throw changed();
					offset += bytesRead;
					entry.push(buffer.subarray(0, bytesRead), offset === len);
				}
				if ((await fd.stat({ bigint: true })).ctimeNs !== st.ctimeNs) throw changed();
			} finally { await fd.close(); }
		}
		const now = await lstat(path, { bigint: true });
		if (now.dev !== st.dev || now.ino !== st.ino || now.ctimeNs !== st.ctimeNs || relative(path, await realpath(path))) throw changed();
	}
	try {
		await add(root, basename(root), 0);
		check();
		archive.end();
		return Buffer.concat(chunks, size);
	} catch (e) {
		archive.terminate();
		throw e instanceof HttpError ? e : conflict("folder unavailable");
	}
}
