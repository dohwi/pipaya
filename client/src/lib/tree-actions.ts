import { errorText, type Api, type EntryInfo } from "./api";
import { t } from "./i18n";
import { isAbs, isWinAbs } from "./workdir-path";
import type { WorkspaceEntry } from "./workspace-edits";

export interface TreeScope { api: Api; sid: string; root: string }
export interface TreeSource { path: string; dir: boolean; version: string }
export const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
export const leafOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
export const childOf = (parent: string, name: string) => parent ? `${parent}/${name}` : name;
export const under = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);
export const absolute = (root: string, path: string) => {
	const sep = root.includes("\\") ? "\\" : "/";
	return path ? root.replace(/[\\/]+$/, "") + sep + path.replaceAll("/", sep) : root;
};

/** Map an already decoded link to a tree row, not a filesystem permission check. "" means the root. */
export function treeLinkPath(root: string, path: string): string | null {
	if (!path || !isAbs(root) || /[\x00-\x1f\x7f]/.test(root + path)) return null;
	const win = isWinAbs(root);
	if (win) {
		root = root.replaceAll("\\", "/");
		path = path.replaceAll("\\", "/");
		if (!/^[a-z]:\//i.test(root) || path.startsWith("/")) return null;
	} else if (root.includes("\\") || path.includes("\\")) return null;
	if (root.startsWith("//") || path.includes("//")) return null;
	if (isAbs(path)) {
		const base = root.replace(/\/+$/, "");
		const prefix = path.slice(0, base.length);
		if (win ? prefix.toLowerCase() !== base.toLowerCase() : prefix !== base) return null;
		if (path.length > base.length && path[base.length] !== "/") return null;
		path = path.slice(base.length + 1);
	}
	const parts = path.split("/").filter(p => p && p !== ".");
	if (parts.some(p => p === ".." || p.toLowerCase() === ".git" || p.includes(":"))) return null;
	return parts.join("/");
}

/** Inserts between requests can push the last row onto the next page. Keep keyed rows unique. */
export function mergeEntries(entries: WorkspaceEntry[], more: WorkspaceEntry[]) {
	const all = new Map(entries.map((entry) => [entry.path, entry]));
	for (const entry of more) all.set(entry.path, entry);
	return [...all.values()];
}

export function duplicateName(path: string, n = 1, dir = false) {
	const leaf = leafOf(path);
	const dot = dir ? -1 : leaf.lastIndexOf(".");
	const split = dot <= 0 ? leaf.length : dot;
	return childOf(parentOf(path), `${leaf.slice(0, split)} (${n})${leaf.slice(split)}`);
}

export async function snapshot(scope: TreeScope, path: string, dir: boolean): Promise<EntryInfo> {
	const info = await scope.api.workspaceStat(scope.sid, scope.root, path);
	if (info.dir !== dir) throw new Error(t("파일이 변경되었습니다. 새로고침 후 다시 시도하세요."));
	return info;
}

export function treeError(e: unknown) {
	switch (errorText(e)) {
		case "directory is not empty": return t("이 서버는 아직 이 기능을 지원하지 않습니다. 서버를 업데이트하세요");
		case "trash is on another volume": return t("폴더와 휴지통이 서로 다른 드라이브에 있어 이동할 수 없습니다.");
		case "folder on another volume": return t("다른 드라이브로 옮기려면 폴더를 복사한 뒤 붙여넣으세요.");
		case "folder unavailable": return t("폴더가 사용 중이거나 접근 권한이 없습니다.");
		case "unsupported folder contents": return t("링크나 지원하지 않는 항목이 있어 폴더를 복사하지 못했습니다.");
		case "folder copy too large": return t("한 번에 항목 10,000개, 총 256MB까지 폴더를 복사할 수 있습니다.");
		case "name already exists": return t("같은 이름의 파일이나 폴더가 있습니다.");
		case "workspace changed": case "entry changed": return t("파일이 변경되었습니다. 새로고침 후 다시 시도하세요.");
		case "invalid path": return t("경로가 없거나 지원하지 않는 파일입니다.");
		default: return errorText(e);
	}
}

export async function uploadContent(file: File): Promise<string> {
	if (file.size > 16 * 1024 * 1024) throw new Error(t("16MB 이하의 파일만 업로드할 수 있습니다."));
	return new Promise((resolve, reject) => {
		const r = new FileReader();
		r.onerror = () => reject(r.error);
		r.onload = () => resolve(String(r.result).split(",")[1] ?? "");
		r.readAsDataURL(file);
	});
}
