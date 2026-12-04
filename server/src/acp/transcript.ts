import type { ImageContent, TextContent, ToolCall } from "@earendil-works/pi-ai";
import type { Wire } from "./rpc.ts";

const str = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;
const num = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const object = (value: unknown): Wire => value && typeof value === "object" && !Array.isArray(value) ? value as Wire : {};

export function contentText(value: Wire | undefined): string {
	if (value?.type === "resource_link" && typeof value.uri === "string") return `[${str(value.name) ?? value.uri}](${value.uri})`;
	return value?.type === "text" ? str(value.text) ?? "" : `[${str(value?.type) ?? "content"}]`;
}

export function mapTool(id: string, u: Wire) {
	const kind = str(u.kind) ?? "other", title = str(u.title) ?? "";
	const raw = object(u.rawInput);
	const locations = Array.isArray(u.locations) ? u.locations.flatMap((l: Wire) => {
		if (typeof l?.path !== "string") return [];
		const line = num(l.line);
		return [{ path: l.path as string, ...(line !== undefined ? { line } : {}) }];
	}) : undefined;
	const path = str(raw.file_path) ?? str(raw.path) ?? locations?.[0]?.path;
	const blocks: Wire[] = Array.isArray(u.content) ? u.content : [];
	const diffs = blocks.filter(b => b?.type === "diff" && typeof b.path === "string");
	let name: string, args: ToolCall["arguments"];
	switch (kind) {
		case "execute": {
			const cmd = raw.command ?? raw.cmd ?? raw.args;
			name = "bash"; args = { command: str(cmd) ?? (Array.isArray(cmd) ? cmd.filter((x: unknown) => typeof x === "string").join(" ") : title) }; break;
		}
		case "read": {
			const offset = num(raw.offset), limit = num(raw.limit);
			name = "read"; args = { path: path ?? "", ...(offset !== undefined ? { offset } : {}), ...(limit !== undefined ? { limit } : {}) }; break;
		}
		case "edit": {
			const [first, ...rest] = diffs;
			const texts = (d: Wire) => ({ oldText: str(d.oldText) ?? "", newText: str(d.newText) ?? "" });
			name = first ? "edit" : "write";
			const multiFile = first && rest.some(d => d.path !== first.path);
			args = multiFile ? { edits: diffs.map(d => ({ path: d.path, ...texts(d) })) }
				: first ? { path: first.path, ...texts(first), ...(rest.length ? { edits: rest.map(texts) } : {}) } : { path: path ?? "" }; break;
		}
		case "delete": case "move": name = "edit"; args = { path: path ?? "" }; break;
		case "search": name = "grep"; args = { pattern: str(raw.pattern) ?? str(raw.query) ?? title, ...(path !== undefined ? { path } : {}) }; break;
		case "fetch": name = "fetch"; args = { url: str(raw.url) ?? title }; break;
		default: name = "acp_tool"; args = { ...raw, title };
	}
	const call: ToolCall = { type: "toolCall", id, name, arguments: args };
	const details = { acp: { kind, title, status: str(u.status) ?? "pending", ...(locations ? { locations } : {}) } };
	const content: (TextContent | ImageContent)[] = [];
	let text = "", remaining = 20000;
	const flush = () => { if (text) content.push({ type: "text", text }); text = ""; };
	for (const b of blocks) {
		const c = b?.content;
		if (b?.type === "content" && c?.type === "image" && typeof c.data === "string" && typeof c.mimeType === "string") {
			flush(); content.push({ type: "image", data: c.data, mimeType: c.mimeType }); continue;
		}
		const line = b?.type === "content" ? contentText(c) : b?.type === "diff" ? `diff ${str(b.path) ?? ""}\n${(str(b.newText) ?? "").slice(0, 4000)}`
			: b?.type === "terminal" ? `[terminal ${str(b.terminalId) ?? ""}]` : "";
		const add = (text && line ? `\n${line}` : line).slice(0, remaining);
		remaining -= add.length; text += add;
	}
	flush();
	return { call, details, content: content.length ? content : [{ type: "text" as const, text: "" }] };
}
