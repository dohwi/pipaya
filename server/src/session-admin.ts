import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { badRequest, conflict } from "./errors.ts";
import type { SessionRecord } from "./store.ts";
import { absolute, workDirOf } from "./work-tree.ts";

export interface SessionEdit { title?: string; cwd?: string }

/** Values displayed for confirmation must not be able to add lines or reverse the prompt. */
const invisible = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
export const quoted = (value: string) => JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, c => `\\u{${c.codePointAt(0)!.toString(16)}}`);

/** Unlike creation, a permanent move never creates folders. Bind consent to an existing real directory. */
export function homeTarget(input: string, allowed: (path: string) => boolean, remote?: { base: string; home: string }) {
	// Check the raw path before resolution can erase a traversal. Only remote creation accepts relative paths.
	if (!input || (!remote && !isAbsolute(input)) || input !== input.trim() || invisible.test(input) || input.length > 4096 || input.split(process.platform === "win32" ? /[\\/]/ : "/").includes("..")) {
		throw badRequest("use an absolute cwd without .. or control characters");
	}
	const dir = remote ? absolute(input, remote.base, remote.home) : resolve(input);
	if (!allowed(dir)) throw badRequest("cwd is outside the allowed workspace");
	try {
		const cwd = realpathSync(dir);
		if (!allowed(cwd) || invisible.test(cwd)) throw new Error();
		const info = statSync(cwd, { bigint: true });
		if (!info.isDirectory()) throw new Error();
		accessSync(cwd, constants.R_OK | constants.X_OK);
		return { cwd, identity: `${info.dev}:${info.ino}` };
	} catch {
		throw badRequest("cwd must be an existing, accessible folder inside the allowed workspace (use its real path)");
	}
}

export function displayTitle(input: string): string {
	if (!input.trim() || invisible.test(input) || input.length > 100) throw badRequest("title must be one visible line (1–100 characters)");
	return input.trim();
}

/** Keep the result narrow: no prompts, transcript, credentials or tool contents. */
export function sessionSettings(r: SessionRecord, busy: boolean) {
	const { id, name, title, purpose, cwd, activeDir, provider, model, thinkingLevel, scheduled } = r;
	return JSON.stringify({ id, name, title, titlePinned: !!r.titlePinned, purpose, cwd, activeDir: activeDir ?? null, workDir: workDirOf(r), provider, model, thinkingLevel, serviceTier: r.serviceTier ?? "auto", scheduled, busy });
}

export function assertUnchanged(before: unknown, after: unknown) {
	if (JSON.stringify(before) !== JSON.stringify(after)) throw conflict("session or destination changed during confirmation; inspect again before requesting a new change");
}
