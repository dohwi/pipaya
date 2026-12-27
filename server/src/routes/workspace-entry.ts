import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, copyFileSync, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { FastifyInstance } from "fastify";
import Type from "typebox";
import { badRequest, conflict } from "../errors.ts";
import { clientGone } from "../client-gone.ts";
import { folderZip } from "../folder-zip.ts";
import { isInside, withPathLock } from "../tools.ts";
import type { TypeBoxProvider } from "../typebox-provider.ts";

const uploadLimit = 16 * 1024 * 1024;
const actions = ["stat", "trash", "restore", "create", "mkdir", "rename", "move", "copy", "delete", "rmdir", "upload"] as const;
const valid = (part: string) => !!part && part === part.trim() && !part.endsWith(".") && !/[\\/:\0]/.test(part) && part.toLowerCase() !== ".git";
const invalid = () => badRequest("invalid path");
function target(root: string, path: string) {
	if (!path.split("/").every(valid)) throw invalid();
	const abs = join(root, path);
	const rel = relative(root, abs);
	if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) throw invalid();
	// Reject intermediate links, including ones that turn back into the workspace.
	for (let parent = dirname(abs); parent !== root; parent = dirname(parent)) {
		if (dirname(parent) === parent || !lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) throw invalid();
	}
	return abs;
}

type Identity = { dev: bigint; ino: bigint };
function sameFile(path: string, original: Identity) {
	const now = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	return now?.isFile() && now.dev === original.dev && now.ino === original.ino;
}

/** Reserve the final name with wx. On write failure clean up our partial file, never a replacement. */
function createFile(path: string, bytes: string | Buffer, mode = 0o666) {
	const fd = openSync(path, "wx", mode);
	let original: Identity | undefined;
	try {
		try {
			original = fstatSync(fd, { bigint: true });
			writeFileSync(fd, bytes);
		} finally { closeSync(fd); }
	} catch (e) {
		if (original && sameFile(path, original)) unlinkSync(path);
		throw e;
	}
}

function inspect(abs: string) {
	const st = lstatSync(abs, { bigint: true, throwIfNoEntry: false });
	if (!st || !(st.isFile() || st.isDirectory())) throw invalid();
	const version = [st.dev, st.ino, st.birthtimeNs, st.ctimeNs, st.mtimeNs, st.size].join(":");
	return { version, dir: st.isDirectory(), size: Number(st.size), modified: Number(st.mtimeMs) };
}

function vacant(dest: string) {
	if (lstatSync(dest, { throwIfNoEntry: false })) throw conflict("name already exists");
}

/** Use an exclusive link or copy, including for trash on another volume. A failed copy must not
 * move the original into a hidden staging file. Roll back only the destination that we created. */
export function moveFile(from: string, to: string, version: string, ops = { linkSync, copyFileSync, unlinkSync }) {
	const original = lstatSync(from, { bigint: true });
	if (!original.isFile() || inspect(from).version !== version) throw conflict("entry changed");
	let copied = false;
	try { ops.linkSync(from, to); }
	catch (e) {
		if (!["EXDEV", "ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
		ops.copyFileSync(from, to, constants.COPYFILE_EXCL);
		copied = true;
	}
	const created = lstatSync(to, { bigint: true });
	// Linking changes ctime; a copy does not, so we can check its entire version after a slow copy.
	if (!created.isFile() || (!copied && (original.dev !== created.dev || original.ino !== created.ino))) throw conflict("entry changed");
	try {
		if (!sameFile(from, original) || !sameFile(to, created) || (copied && inspect(from).version !== version)) throw conflict("entry changed");
		ops.unlinkSync(from);
	} catch (e) {
		// If the source vanished or was replaced, the new link may be its last remaining copy.
		if (sameFile(from, original) && sameFile(to, created)) ops.unlinkSync(to);
		throw e;
	}
}

/** Move the directory itself, never walk its contents or follow child links. A recursive
 * copy followed by removal could lose concurrent writes or leave half a tree behind. */
function moveTree(from: string, to: string, trash = true) {
	try { renameSync(from, to); }
	catch (e) {
		const code = (e as NodeJS.ErrnoException).code;
		if (code === "EXDEV") throw conflict(trash ? "trash is on another volume" : "folder on another volume");
		if (code === "EACCES" || code === "EPERM" || code === "EBUSY") throw conflict("folder unavailable");
		if (code === "EEXIST" || code === "ENOTEMPTY") throw conflict("name already exists");
		throw e;
	}
}

/** Build a private sibling first. Never merge into a destination or traverse links,
 * even inside a nested folder. Bound synchronous work on the server's request thread. */
function copyTree(from: string, to: string, version: string) {
	let stage: string;
	try { stage = mkdtempSync(join(dirname(to), ".pipaya-copy-")); }
	catch (e) {
		if (["EACCES", "EPERM", "EROFS"].includes((e as NodeJS.ErrnoException).code ?? "")) throw conflict("folder unavailable");
		throw e;
	}
	const owner = lstatSync(stage, { bigint: true });
	let remaining = 10_000;
	let bytes = 256 * 1024 * 1024;
	const buffer = Buffer.allocUnsafe(128 * 1024);
	const modes: { path: string; mode: number; identity: Identity }[] = [];
	const mask = 0o777 & ~process.umask();
	const setMode = ({ path, mode, identity }: (typeof modes)[number], restore = false) => {
		const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | (constants.O_NOFOLLOW ?? 0));
		try {
			const dir = fstatSync(fd, { bigint: true });
			if (dir.dev !== identity.dev || dir.ino !== identity.ino) throw conflict("entry changed");
			fchmodSync(fd, restore ? 0o700 : mode);
		} finally { closeSync(fd); }
	};
	const copy = (src: string, dest: string) => {
		const before = inspect(src);
		const mode = lstatSync(src).mode & mask;
		const identity = lstatSync(dest, { bigint: true });
		if (!before.dir || relative(src, realpathSync(src)) || relative(dest, realpathSync(dest))) throw invalid();
		const names = readdirSync(src);
		if ((remaining -= names.length) < 0) throw conflict("folder copy too large");
		for (const name of names) {
			if (!valid(name)) throw conflict("unsupported folder contents");
			const file = join(src, name), next = join(dest, name);
			const st = lstatSync(file, { bigint: true });
			if (st.isDirectory()) {
				mkdirSync(next, { mode: 0o700 });
				copy(file, next);
				continue;
			}
			if (!st.isFile()) throw conflict("unsupported folder contents");
			const size = Number(st.size);
			if ((bytes -= size) < 0) throw conflict("folder copy too large");
			// Pin the source to the inspected regular file and never read past its initial size.
			const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
			try {
				const opened = fstatSync(fd, { bigint: true });
				if (!opened.isFile() || opened.dev !== st.dev || opened.ino !== st.ino || relative(file, realpathSync(file))) throw conflict("entry changed");
				const out = openSync(next, "wx", Number(st.mode) & 0o777);
				try {
					for (let offset = 0; offset < size;) {
						const n = readSync(fd, buffer, 0, Math.min(size - offset, buffer.length), offset);
						if (!n) throw conflict("entry changed");
						writeFileSync(out, buffer.subarray(0, n));
						offset += n;
					}
				} finally { closeSync(out); }
				const after = fstatSync(fd, { bigint: true });
				if (after.ctimeNs !== st.ctimeNs || after.size !== st.size || !sameFile(file, st)) throw conflict("entry changed");
			} finally { closeSync(fd); }
		}
		if (inspect(src).version !== before.version) throw conflict("entry changed");
		if (process.platform !== "win32") modes.push({ path: dest, mode, identity });
	};
	try {
		if (isInside(from, stage)) throw invalid();
		copy(from, stage);
		// Keep the staging root private until its descendants have their final permissions.
		for (const dir of modes) setMode(dir);
		const ready = lstatSync(stage, { bigint: true });
		if (ready.dev !== owner.dev || ready.ino !== owner.ino || inspect(from).version !== version) throw conflict("entry changed");
		vacant(to);
		moveTree(stage, to, false);
	} catch (e) {
		const now = lstatSync(stage, { bigint: true, throwIfNoEntry: false });
		if (now?.isDirectory() && now.dev === owner.dev && now.ino === owner.ino) {
			// Publishing can fail after read-only modes were applied. Reopen parents first.
			for (const dir of modes.reverse()) setMode(dir, true);
			rmSync(stage, { recursive: true });
		}
		const code = (e as NodeJS.ErrnoException).code;
		if (code === "EACCES" || code === "EPERM" || code === "EBUSY") throw conflict("folder unavailable");
		throw e;
	}
}

// Keep recoverable files outside the repository, scoped to the canonical workspace.
function binFor(dataDir: string, root: string) {
	const base = realpathSync(dataDir);
	const key = createHash("sha256").update(root).digest("hex");
	let bin = base;
	for (const part of ["workspace-trash", key]) {
		bin = join(bin, part);
		if (!lstatSync(bin, { throwIfNoEntry: false })) mkdirSync(bin, { mode: 0o700 });
		if (!lstatSync(bin).isDirectory()) throw invalid();
	}
	return bin;
}

function record(bin: string, id: string) {
	if (!/^[a-f0-9-]{36}$/.test(id)) throw invalid();
	const meta = join(bin, `${id}.json`);
	if (!lstatSync(meta, { throwIfNoEntry: false })?.isFile()) throw invalid();
	const { path, dir, time } = JSON.parse(readFileSync(meta, "utf8"));
	// Boolean true is a metadata-only empty folder. Older servers reject "tree" rather
	// than silently restoring an empty directory and dropping the payload's record.
	if (typeof path !== "string" || (typeof dir !== "boolean" && dir !== "tree") || typeof time !== "number") throw invalid();
	const source = join(bin, id);
	const payload = lstatSync(source, { throwIfNoEntry: false });
	if (dir === "tree" && !payload?.isDirectory()) throw invalid();
	if (dir === false && !payload?.isFile()) throw invalid();
	if (dir === true && payload) throw invalid();
	return { item: { id, path, dir: dir !== false, time }, tree: dir === "tree", source, meta };
}

export function registerWorkspaceEntry(server: FastifyInstance, workDirFor: (id: string) => string, dataDir: string, rewinding?: (id: string) => boolean) {
	// Only an explicit, versioned subfolder of this session. Never archive the entire working directory.
	let exporting = false;
	server.withTypeProvider<TypeBoxProvider>().post("/sessions/:id/workspace/folder.zip", {
		schema: {
			params: Type.Object({ id: Type.String() }),
			body: Type.Object({ workDir: Type.String(), path: Type.String({ maxLength: 4096 }), version: Type.String() }),
		},
	}, async (req, reply) => {
		const { params: { id }, body: { workDir, path, version } } = req;
		if (workDirFor(id) !== workDir) throw conflict("workspace changed");
		const root = realpathSync(workDir);
		const abs = target(root, path);
		const verify = () => {
			if (rewinding?.(id) || workDirFor(id) !== workDir || realpathSync(workDir) !== root) throw conflict("workspace changed");
			const entry = inspect(target(root, path));
			if (!entry.dir || entry.version !== version) throw conflict("entry changed");
		};
		if (exporting) throw conflict("folder export in progress");
		exporting = true;
		try {
			const gone = clientGone(req, reply);
			const data = await withPathLock(abs, async () => {
				verify();
				const zip = await folderZip(abs, () => gone.aborted || reply.raw.destroyed);
				verify();
				return zip;
			});
			return reply.header("cache-control", "no-store").header("content-disposition", "attachment").type("application/zip").send(data);
		} finally { exporting = false; }
	});
	server.withTypeProvider<TypeBoxProvider>().post("/sessions/:id/workspace/entry", {
		bodyLimit: 23 * 1024 * 1024,
		schema: {
			params: Type.Object({ id: Type.String() }),
			body: Type.Object({
				workDir: Type.String(), path: Type.String(), action: Type.Union(actions.map((a) => Type.Literal(a))),
				name: Type.Optional(Type.String()), version: Type.Optional(Type.String()), recursive: Type.Optional(Type.Boolean()),
				content: Type.Optional(Type.String({ maxLength: Math.ceil(uploadLimit / 3) * 4 })),
			}),
		},
	}, async ({ params: { id }, body }) => {
		const { workDir, action, path, name, version, content } = body;
		if (workDirFor(id) !== workDir) throw conflict("workspace changed");
		const root = realpathSync(workDir);
		if (action === "trash") {
			const bin = binFor(dataDir, root);
			const entries = readdirSync(bin).filter((f) => f.endsWith(".json")).flatMap((f) => {
				try { return [record(bin, f.slice(0, -5)).item]; }
				catch { return []; }
			});
			return { entries: entries.sort((a, b) => b.time - a.time) };
		}
		const abs = target(root, path);
		if (action === "stat") {
			const entry = inspect(abs);
			return entry.dir ? { ...entry, zip: true } : entry;
		}
		if (action === "rename" && (!name || !valid(name))) throw invalid();
		const dest = action === "rename" ? join(dirname(abs), name!)
			: action === "move" || action === "copy" ? target(root, name ?? "") : abs;
		const mutate = async () => {
			if (rewinding?.(id) || workDirFor(id) !== workDir || realpathSync(workDir) !== root) throw conflict("workspace changed");
			target(root, path);
			if (action === "copy" || action === "move") target(root, name!);
			if (action === "create" || action === "upload" || action === "mkdir" || action === "restore") {
				vacant(abs);
				if (action === "mkdir") mkdirSync(abs);
				else if (action === "restore") {
					const bin = binFor(dataDir, root);
					const { item, tree, source, meta } = record(bin, name ?? "");
					if (item.path !== path) throw invalid();
					if (tree) moveTree(source, abs);
					else if (item.dir) mkdirSync(abs);
					else moveFile(source, abs, inspect(source).version);
					unlinkSync(meta);
				} else {
					if (action === "upload" && content === undefined) throw invalid();
					const bytes = Buffer.from(action === "upload" ? content! : "", "base64");
					if (bytes.length > uploadLimit || (action === "upload" && bytes.toString("base64") !== content)) throw badRequest("invalid upload");
					createFile(abs, bytes);
				}
				return { ok: true };
			}
			const st = inspect(abs);
			if (action === "delete" && st.dir || action === "rmdir" && !st.dir) throw invalid();
			if (!version || st.version !== version) throw conflict("entry changed");
			if (st.dir) {
				const base = realpathSync(dataDir);
				const trash = join(base, "workspace-trash");
				if (isInside(abs, base) || isInside(trash, abs) || isInside(trash, dest)) throw invalid();
			}
			if (action === "delete" || action === "rmdir") {
				const tree = st.dir && readdirSync(abs).length > 0;
				// Old clients only confirmed deletion of an empty folder.
				if (tree && !body.recursive) throw conflict("directory is not empty");
				const bin = binFor(dataDir, root);
				const item = { id: randomUUID(), path, dir: st.dir, time: Date.now() };
				const source = join(bin, item.id);
				vacant(source);
				createFile(`${source}.json`, JSON.stringify(tree ? { ...item, dir: "tree" } : item), 0o600);
				try {
					if (inspect(abs).version !== version) throw conflict("entry changed");
					if (tree) moveTree(abs, source);
					else if (st.dir) rmdirSync(abs);
					else moveFile(abs, source, version);
				} catch (e) {
					// If cleanup itself failed, leave the remaining trash payload recoverable.
					if (!lstatSync(source, { throwIfNoEntry: false })) unlinkSync(`${source}.json`);
					throw e;
				}
				return { item };
			}
			vacant(dest);
			if (st.dir) {
				if (isInside(abs, dest)) throw invalid();
				if (action === "copy") copyTree(abs, dest, version);
				else moveTree(abs, dest, false);
			} else if (action === "copy") {
				copyFileSync(abs, dest, constants.COPYFILE_EXCL);
			} else {
				moveFile(abs, dest, version);
			}
			return { ok: true };
		};
		const [first, second] = [abs, dest].sort();
		return withPathLock(first!, () => first === second ? mutate() : withPathLock(second!, mutate));
	});
}
