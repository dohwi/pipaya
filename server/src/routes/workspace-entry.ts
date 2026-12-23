import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, copyFileSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { FastifyInstance } from "fastify";
import Type from "typebox";
import { badRequest, conflict } from "../errors.ts";
import { withPathLock } from "../tools.ts";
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
	if (typeof path !== "string" || typeof dir !== "boolean" || typeof time !== "number") throw invalid();
	return { id, path, dir, time };
}

export function registerWorkspaceEntry(server: FastifyInstance, workDirFor: (id: string) => string, dataDir: string, rewinding?: (id: string) => boolean) {
	server.withTypeProvider<TypeBoxProvider>().post("/sessions/:id/workspace/entry", {
		bodyLimit: 23 * 1024 * 1024,
		schema: {
			params: Type.Object({ id: Type.String() }),
			body: Type.Object({
				workDir: Type.String(), path: Type.String(), action: Type.Union(actions.map((a) => Type.Literal(a))),
				name: Type.Optional(Type.String()), version: Type.Optional(Type.String()),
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
				try {
					const item = record(bin, f.slice(0, -5));
					return item.dir || lstatSync(join(bin, item.id), { throwIfNoEntry: false })?.isFile() ? [item] : [];
				} catch { return []; }
			});
			return { entries: entries.sort((a, b) => b.time - a.time) };
		}
		const abs = target(root, path);
		if (action === "stat") return inspect(abs);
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
					const item = record(bin, name ?? "");
					if (item.path !== path) throw invalid();
					const source = join(bin, item.id);
					if (item.dir) mkdirSync(abs);
					else {
						if (!lstatSync(source, { throwIfNoEntry: false })?.isFile()) throw invalid();
						moveFile(source, abs, inspect(source).version);
					}
					unlinkSync(`${source}.json`);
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
			if (action === "delete" || action === "rmdir") {
				if (st.dir && readdirSync(abs).length) throw conflict("directory is not empty");
				const bin = binFor(dataDir, root);
				const item = { id: randomUUID(), path, dir: st.dir, time: Date.now() };
				const source = join(bin, item.id);
				vacant(source);
				createFile(`${source}.json`, JSON.stringify(item), 0o600);
				try {
					if (inspect(abs).version !== version) throw conflict("entry changed");
					if (st.dir) rmdirSync(abs);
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
				if (action === "copy" || dest.startsWith(abs + sep)) throw invalid();
				renameSync(abs, dest);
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
