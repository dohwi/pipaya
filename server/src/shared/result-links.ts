/** A Markdown link or image: `<…>` or a plain target with backslash escapes, plus an optional title. */
const LINK = /\]\(\s*(?:<([^<>\n]+)>|((?:[^\s()\\]|\\.|\([^\s()]*\))+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
const CODE_FENCE = /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|$(?![\s\S]))/gm;
const CODE_SPAN = /(`+)(?!`)[^\n]*?[^`\n]\1(?!`)/g;

/** Same rule as the client's `filePathOf`: no scheme, query or fragment, decoded. Null for anything that is not a server file. */
export function localPath(href: string): string | null {
	let bare = href.replace(/^file:\/\/(?=\/)/i, "").replace(/[?#].*$/, "").replace(/^\.\//, "");
	if (/^\/[a-z]:[\\/]/i.test(bare)) bare = bare.slice(1);
	const drive = /^[a-z]:[\\/]/i.test(bare);
	if (!bare || bare.startsWith("//") || (!drive && /^[a-z][a-z0-9+.-]*:/i.test(bare))) return null;
	if (!drive && !bare.startsWith("/") && bare.split("/").includes("..")) return null;
	try { return decodeURIComponent(bare); } catch { return bare; }
}

/** A reply's own words: fenced blocks and code spans removed, so examples are never read as links. */
function proseOf(text: string): string {
	return text.replace(CODE_FENCE, "").replace(CODE_SPAN, "");
}

/** Markdown link and image targets in prose, in order, with backslash escapes resolved (`out/x\\(1\\).png` → `out/x(1).png`). */
export function* targetsOf(text: string) {
	if (!text.includes("](") || !text.includes("[")) return;
	for (const m of proseOf(text).matchAll(LINK)) yield m[1] ?? m[2]!.replace(/\\([()])/g, "$1");
}

/** A target the session's folder or its server disk can resolve, folders included. `#L42`, the query and percent-encoding stay for the client. */
function isLocalLink(href: string): boolean {
	if (href.length > 8192) return false;
	const bare = href.replace(/[?#].*$/, "");
	if (bare === "." || bare === "./") return true; // the session's own folder
	const path = localPath(href);
	return !!path && !/[\x00-\x1f\x7f]/.test(path);
}

/** Local files and folders a reply links to, in display order, retaining the original href for line targets and percent escapes. */
export function* resultLinks(text: string) {
	for (const href of targetsOf(text)) if (isLocalLink(href)) yield href;
}
