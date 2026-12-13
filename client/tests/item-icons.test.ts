import { describe, expect, test } from "bun:test";
import { builtinSkillIcon, callImage, decodeIcons } from "../src/lib/item-icons";
import { isExtensionForbiddenClientPath } from "../src/lib/api";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
describe("file-backed item icons", () => {
	test("only bounded PNG data is used, never an external image URL or emoji", () => {
		const result = decodeIcons({ images: [png, "https://example.org/logo.png", "🌐", png.repeat(1000)], keys: { good: 0, url: 1, emoji: 2, large: 3, missing: 4 } });
		expect([...result]).toEqual([["good", `data:image/png;base64,${png}`]]);
		expect(isExtensionForbiddenClientPath("GET", "/tool-icons")).toBe(true);
	});
	test("role, skill and tool images have separate namespaces", () => {
		const icons = new Map([["role:review", "role"], ["skill-dir:review", "skill"], ["tool:review", "tool"], ["role:global/review", "global"]]);
		for (const name of ["delegate", "subagent"]) expect(callImage(icons, name, { role: "review" })).toBe("role");
		expect(callImage(icons, "delegate", { role: "global/review" })).toBeUndefined();
		expect(callImage(icons, "read", { path: "C:\\skills\\review\\SKILL.md" })).toBe("skill");
		expect(callImage(icons, "review", {})).toBe("tool");
		expect(callImage(icons, "bash", {})).toBeUndefined();
	});
	test("an MCP tool with known ownership never borrows a prefix match", () => {
		const icons = decodeIcons({ images: [png], keys: { "mcp:web_hub": 0 }, owners: { mcp_web_hub_search: "web" } });
		expect(callImage(icons, "mcp_web_hub_search", {})).toBeUndefined();
		expect(callImage(icons, "acp_tool", {}, { mcpServer: "web_hub" })).toBe(`data:image/png;base64,${png}`);
		expect(callImage(icons, "acp_tool", { acpTitle: "web_hub: search" })).toBeUndefined();
	});
	test("exact names win over MCP prefixes, including underscores and ACP names", () => {
		const icons = new Map([["mcp:web", "w"], ["mcp:web_hub", "hub"], ["tool:mcp_web_hub_search", "specific"]]);
		expect(callImage(icons, "mcp_web_hub_search", {})).toBe("specific");
		expect(callImage(icons, "mcp_web_hub_fetch_page", {})).toBe("hub");
		expect(callImage(icons, "mcp__web_hub__fetch_page", {})).toBe("hub");
		expect(callImage(icons, "mcp_webster_read", {})).toBeUndefined();
	});
});

test("bundled skill art is local, limited to built-ins and respects installed icons", async () => {
	for (const id of ["pipaya-usage", "pipaya-peer", "pipaya-client-extensions", "pipaya-server-extensions"]) {
		const url = builtinSkillIcon(id);
		expect(url).toBe(`/skills/${id}.png`);
		expect(await Bun.file(`${import.meta.dir}/../public${url}`).exists()).toBe(true);
		const path = `server/builtin-skills/${id}/SKILL.md`;
		expect(callImage(new Map(), "read", { path: path.replaceAll("/", "\\") })).toBe(url);
		expect(callImage(new Map([[`path:${path}`, "custom"]]), "read", { path })).toBe("custom");
		expect(callImage(new Map(), "read", { path: `.agents/skills/${id}/SKILL.md` })).toBeUndefined();
	}
	expect(builtinSkillIcon("../pipaya-peer")).toBeUndefined();
});
