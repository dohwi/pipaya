import { errorText, type Api, type EntryInfo } from "./api";
import { t } from "./i18n";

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

export function duplicateName(path: string, n = 1) {
	const leaf = leafOf(path);
	const dot = leaf.lastIndexOf(".");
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
		case "directory is not empty": return t("빈 폴더만 삭제할 수 있습니다.");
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
