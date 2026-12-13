import { callImage } from "./item-icons";
import { toolIcon, type ToolIcon } from "./tools";

export type StackCall = { id: string; name: string; args: Record<string, unknown> };
export type StackMark = { key: string; src?: string; glyph: ToolIcon };

/**
 * The marks a work box's summary line overlaps: one per different look (a role's or MCP server's picture, else the
 * tool's glyph), in the order the calls first used it, at most `max`. Eight bash calls are one terminal; bash, a
 * subagent with its own picture and a plain subagent are three. A picture that failed to load counts as its glyph.
 */
export function stackMarks(
	calls: readonly StackCall[],
	icons: Map<string, string>,
	acpOf: (id: string) => unknown,
	broken: ReadonlySet<string>,
	max: number,
): StackMark[] {
	const out: StackMark[] = [];
	const seen = new Set<string>();
	for (const c of calls) {
		if (out.length >= max) break;
		const glyph = toolIcon(c.name, c.args);
		let src = callImage(icons, c.name, c.args, c.name === "acp_tool" ? acpOf(c.id) : undefined);
		if (src && broken.has(src)) src = undefined;
		const key = src ? `i:${src}` : `g:${glyph}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(src ? { key, src, glyph } : { key, glyph });
	}
	return out;
}
