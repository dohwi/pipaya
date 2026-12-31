import { describe, expect, test } from "bun:test";
import { recoverPrefill, applyRestoredMessages, dropAttachmentToken, dropImageToken, extractSkillNames, mergeReturned, shiftAttachmentTokens, insertToken, knownMention, mentionAt, mirrorHtml, promptInputText, replaceMention, slashAt, splitTokens, tokenizeComposer } from "../src/lib/composer-text";

describe("mentionAt", () => {
	test("finds the token that ends at the caret", () => {
		expect(mentionAt("file", "look at #src/comp", 17)).toEqual({ query: "src/comp", start: 8 });
		expect(mentionAt("at", "@mi", 3)).toEqual({ query: "mi", start: 0 });
		expect(mentionAt("at", "ask @미나", 7)).toEqual({ query: "미나", start: 4 });
	});
	test("needs a space (or the start) before the sigil, and nothing after it before the caret", () => {
		expect(mentionAt("file", "a#b", 3)).toBeNull();
		expect(mentionAt("file", "#src done", 9)).toBeNull();
		expect(mentionAt("at", "mail@host", 9)).toBeNull();
	});
	test("reads only up to the caret", () => {
		expect(mentionAt("file", "#abc rest", 2)).toEqual({ query: "a", start: 0 });
	});
});

describe("slashAt", () => {
	test("finds a slash token at the start, with or without trailing draft text", () => {
		expect(slashAt("/", 1)).toEqual({ query: "", start: 0, atStart: true, hasTrailing: false });
		expect(slashAt("/comp", 5)).toEqual({ query: "comp", start: 0, atStart: true, hasTrailing: false });
		expect(slashAt("  /skill:rel", 12)).toEqual({ query: "skill:rel", start: 2, atStart: true, hasTrailing: false });
		expect(slashAt("/추가적으로 고쳐줘", 1)).toEqual({ query: "", start: 0, atStart: true, hasTrailing: true });
		expect(slashAt("/fix this bug", 1)).toEqual({ query: "", start: 0, atStart: true, hasTrailing: true });
		expect(slashAt("/orch추가적으로", 5)).toEqual({ query: "orch", start: 0, atStart: true, hasTrailing: true });
		expect(slashAt("/orch 추가적으로", 5)).toEqual({ query: "orch", start: 0, atStart: true, hasTrailing: true });
		expect(slashAt("/comp   ", 5)).toEqual({ query: "comp", start: 0, atStart: true, hasTrailing: false });
	});
	test("does not split an existing ASCII slash token when clicking in the middle of it", () => {
		expect(slashAt("/model gpt", 3)).toBeNull();
		expect(slashAt("/skill:orchestrate", 9)).toBeNull();
		expect(slashAt("fix /skill:orchestrate now", 13)).toBeNull();
	});
	test("finds an inline slash token after whitespace or a newline", () => {
		expect(slashAt("fix this /", 10)).toEqual({ query: "", start: 9, atStart: false, hasTrailing: false });
		expect(slashAt("fix this /orch", 14)).toEqual({ query: "orch", start: 9, atStart: false, hasTrailing: false });
		expect(slashAt("line1\n/skill:a", 14)).toEqual({ query: "skill:a", start: 6, atStart: false, hasTrailing: false });
		expect(slashAt("before /orch after", 12)).toEqual({ query: "orch", start: 7, atStart: false, hasTrailing: true });
		expect(slashAt("/skill:a /b", 11)).toEqual({ query: "b", start: 9, atStart: false, hasTrailing: false });
	});
	test("ignores paths, URLs, numbers, completed arguments, and mid-word slashes", () => {
		for (const [text, caret] of [
			["", 0],
			["/comp", 0],
			["a/b", 3],
			["http://example.com", 7],
			["/src/file.ts", 12],
			["/README.md", 10],
			["/123", 4],
			["/compact instructions", 21],
			["fix /src/a.ts", 13],
			["#src/", 5],
		] as const) {
			expect(slashAt(text, caret)).toBeNull();
		}
	});
	test("clamps out-of-range carets safely", () => {
		expect(slashAt("/orch", 99)).toEqual({ query: "orch", start: 0, atStart: true, hasTrailing: false });
		expect(slashAt("/orch", -5)).toBeNull();
	});
	test("splices cleanly with replaceMention while preserving surrounding text", () => {
		const lead = slashAt("/orch추가적으로", 5)!;
		expect(replaceMention("/orch추가적으로", 5, lead, "/skill:orchestrate ")).toEqual({
			text: "/skill:orchestrate 추가적으로",
			caret: 19,
		});
		const leadSpaced = slashAt("/orch 추가적으로", 5)!;
		expect(replaceMention("/orch 추가적으로", 5, leadSpaced, "/skill:orchestrate ")).toEqual({
			text: "/skill:orchestrate 추가적으로",
			caret: 19,
		});
		const mid = slashAt("앞 /orch 뒤", 7)!;
		expect(replaceMention("앞 /orch 뒤", 7, mid, "/skill:orchestrate ")).toEqual({
			text: "앞 /skill:orchestrate 뒤",
			caret: 21,
		});
	});
});

describe("replaceMention", () => {
	test("swaps the token for the pick and folds a following space into it", () => {
		const text = "see #sr more";
		const r = replaceMention(text, 7, { query: "sr", start: 4 }, "#src/a.ts ");
		expect(r).toEqual({ text: "see #src/a.ts more", caret: 14 });
	});
	test("a folder pick keeps the space so the menu stays open on the folder", () => {
		const r = replaceMention("#sr x", 3, { query: "sr", start: 0 }, "#src/", true);
		expect(r).toEqual({ text: "#src/ x", caret: 5 });
	});
});

describe("insertToken", () => {
	test("pads with spaces only where it would touch a word", () => {
		expect(insertToken("ab", 2, "#image1")).toEqual({ text: "ab #image1 ", caret: 11 });
		expect(insertToken("a b", 2, "#image1")).toEqual({ text: "a #image1 b", caret: 10 });
		expect(insertToken("", 0, "#image1")).toEqual({ text: "#image1 ", caret: 8 });
	});
	test("leaves the caret past the token, so its menu stays closed", () => {
		for (const [text, pos] of [["a b", 1], ["a\nb", 1], ["\nb", 0]] as const) {
			const next = insertToken(text, pos, "#file1");
			expect(mentionAt("file", next.text, next.caret)).toBeNull();
		}
		expect(insertToken("a b", 1, "#file1")).toEqual({ text: "a #file1 b", caret: 9 });
		expect(insertToken("a\nb", 1, "#file1")).toEqual({ text: "a #file1 \nb", caret: 9 });
	});
});

describe("knownMention", () => {
	test("takes the longest name and lets a Korean particle follow", () => {
		expect(knownMention("맥북/A1", ["맥", "맥북", "A1"])).toBeNull();
		expect(knownMention("맥북/A1한테", ["맥북", "맥북/A1"])).toBe("맥북/A1");
		expect(knownMention("미나랑", ["철수", "미나"])).toBe("미나");
		expect(knownMention("미나2랑", ["미나", "미나2"])).toBe("미나2");
		expect(knownMention("bobby", ["bob"])).toBeNull();
		expect(knownMention("Bob", ["bob"])).toBe("bob");
	});
});

describe("splitTokens", () => {
	const known = { names: ["미나", "철수", "mina"], images: 2 };
	test("cuts known @names out of the text, with a particle left as text", () => {
		expect(splitTokens("@미나랑 @철수 봐 줘", known)).toEqual([{ text: "@미나", kind: "mention", name: "미나" }, { text: "랑 " }, { text: "@철수", kind: "mention", name: "철수" }, { text: " 봐 줘" }]);
		expect(splitTokens("줄\n@Mina", known)).toEqual([{ text: "줄\n" }, { text: "@Mina", kind: "mention", name: "mina" }]);
	});
	test("marks attached images and path-like # tokens, trailing punctuation stays text", () => {
		expect(splitTokens("#image2 랑 #src/a.ts, 비교", known)).toEqual([{ text: "#image2", kind: "image", name: "2" }, { text: " 랑 " }, { text: "#src/a.ts", kind: "file", name: "src/a.ts" }, { text: ", 비교" }]);
		expect(splitTokens("#README.md 봐", known)[0]).toEqual({ text: "#README.md", kind: "file", name: "README.md" });
	});
	test("marks attached files as #fileN up to the count, and never as a path", () => {
		const withFiles = { ...known, files: 2 };
		expect(splitTokens("#file2 영상과 #image1, 비교", withFiles)).toEqual([
			{ text: "#file2", kind: "attachment", name: "2" },
			{ text: " 영상과 " },
			{ text: "#image1", kind: "image", name: "1" },
			{ text: ", 비교" },
		]);
		for (const t of ["#file3", "#file0", "#file1x"]) expect(splitTokens(t, withFiles)).toEqual([{ text: t }]);
		expect(splitTokens("#file1", known)).toEqual([{ text: "#file1" }]);
		expect(splitTokens("#file1.ts", withFiles)).toEqual([{ text: "#file1.ts", kind: "file", name: "file1.ts" }]);
	});
	test("leaves unknown names, e-mail addresses, missing images, issue numbers and words alone", () => {
		for (const t of ["@누구 a@미나.com https://x.com/@미나 @@미나", "#image3", "PR #96 병합", "#main 브랜치", "hello"]) expect(splitTokens(t, known)).toEqual([{ text: t }]);
		expect(splitTokens("@미나", { names: [] })).toEqual([{ text: "@미나" }]);
	});
	test("matches mentions and skills wrapped in parentheses or quotes", () => {
		const withSkills = { ...known, skills: ["review"] };
		expect(splitTokens("세션(@미나, @철수)과 (/skill:review) 및 (/prompt:daily-check)", withSkills)).toEqual([
			{ text: "세션(" },
			{ text: "@미나", kind: "mention", name: "미나" },
			{ text: ", " },
			{ text: "@철수", kind: "mention", name: "철수" },
			{ text: ")과 (" },
			{ text: "/skill:review", kind: "skill", name: "review" },
			{ text: ") 및 (" },
			{ text: "/prompt:daily-check", kind: "prompt", name: "daily-check" },
			{ text: ")" },
		]);
		expect(splitTokens("@미나,@철수 #src/a.ts:42-50 #v1.5", known)).toEqual([
			{ text: "@미나", kind: "mention", name: "미나" },
			{ text: "," },
			{ text: "@철수", kind: "mention", name: "철수" },
			{ text: " " },
			{ text: "#src/a.ts:42-50", kind: "file", name: "src/a.ts:42-50" },
			{ text: " #v1.5" },
		]);
	});
	test("marks confirmed /skill:name tokens and keeps Korean particles or punctuation outside", () => {
		const withSkills = { ...known, skills: ["review", "my-skill"] };
		expect(splitTokens("/skill:review로 @미나랑 /skill:my-skill.", withSkills)).toEqual([
			{ text: "/skill:review", kind: "skill", name: "review" },
			{ text: "로 " },
			{ text: "@미나", kind: "mention", name: "미나" },
			{ text: "랑 " },
			{ text: "/skill:my-skill", kind: "skill", name: "my-skill" },
			{ text: "." },
		]);
		expect(splitTokens("/skill:review-extra /skill:unknown /skill:review_x foo/skill:review", withSkills)).toEqual([
			{ text: "/skill:review-extra /skill:unknown /skill:review_x foo/skill:review" },
		]);
		expect(splitTokens("/skill:review", known)).toEqual([{ text: "/skill:review" }]);
	});
});

describe("tokenizeComposer", () => {
	const known = { commands: ["prompt:daily", "snip:fix"], skills: [{ name: "review" }], mentions: ["미나"], images: 2, paths: ["LICENSE", "src/a.ts"] };
	test("MCP picks keep surrounding text and mark only connected IDs alongside other tokens", () => {
		const text = "이걸 /mcp:Br 확인";
		const caret = text.indexOf(" 확인");
		const picked = replaceMention(text, caret, slashAt(text, caret)!, "/mcp:Browser_2 ");
		expect(picked.text).toBe("이걸 /mcp:Browser_2 확인");
		const raw = "/mcp:Browser_2로 $[p/m] /mcp:gone ` /mcp:Browser_2 ` /skill:review";
		const parts = tokenizeComposer(raw, { ...known, mcpServers: [{ name: "Browser_2" }] });
		expect(parts.map(p => p.text).join("")).toBe(raw);
		expect(parts.filter(p => p.kind !== "text").map(p => p.kind)).toEqual(["mcp", "model", "skill"]);
		expect(parts[0]).toEqual({ kind: "mcp", name: "Browser_2", text: "/mcp:Browser_2" });
	});
	test("splits all known token kinds, keeps particles outside, and distinguishes prompts from skills", () => {
		expect(tokenizeComposer("#image1 #LICENSE #src/b.ts @미나랑 /skill:review로 /prompt:daily /snip:fix #nope", known)).toEqual([
			{ kind: "image", text: "#image1", name: "1" },
			{ kind: "text", text: " " },
			{ kind: "file", text: "#LICENSE", name: "LICENSE" },
			{ kind: "text", text: " " },
			{ kind: "file", text: "#src/b.ts", name: "src/b.ts" },
			{ kind: "text", text: " " },
			{ kind: "mention", text: "@미나", name: "미나" },
			{ kind: "text", text: "랑 " },
			{ kind: "skill", text: "/skill:review", name: "review" },
			{ kind: "text", text: "로 " },
			{ kind: "prompt", text: "/prompt:daily", name: "daily" },
			{ kind: "text", text: " " },
			{ kind: "skill", text: "/snip:fix", name: "snip:fix" },
			{ kind: "text", text: " #nope" },
		]);
	});
	test("returns empty array for empty text", () => {
		expect(tokenizeComposer("", known)).toEqual([]);
	});
	test("marks #fileN for attached files only, beside #imageN", () => {
		expect(tokenizeComposer("#file1 #image2 #file2", { ...known, files: 1 })).toEqual([
			{ kind: "attachment", text: "#file1", name: "1" },
			{ kind: "text", text: " " },
			{ kind: "image", text: "#image2", name: "2" },
			{ kind: "text", text: " #file2" },
		]);
		expect(tokenizeComposer("#file1", known)).toEqual([{ kind: "text", text: "#file1" }]);
		expect(tokenizeComposer("#image3", known)).toEqual([{ kind: "text", text: "#image3" }]);
		expect(mirrorHtml("#file1", { ...known, files: 1 })).toBe('<mark class="attachment">#file1</mark>\n');
	});
});

describe("tokenizeComposer slash commands", () => {
	const base = { commands: ["prompt:daily", "snip:fix"], skills: [{ name: "review" }], mentions: ["미나"], images: 2, paths: ["LICENSE"] };
	const known = { ...base, slashCommands: ["goal", "compact", "rm"] };
	const cmd = (text: string, name: string) => ({ kind: "command", text, name });

	test("chips a leading command", () => {
		expect(tokenizeComposer("/goal", known)).toEqual([cmd("/goal", "goal")]);
		expect(tokenizeComposer("/goal pause", known)).toEqual([cmd("/goal", "goal"), { kind: "text", text: " pause" }]);
	});
	test("keeps leading spaces outside the chip", () => {
		expect(tokenizeComposer("  /goal pause", known)).toEqual([{ kind: "text", text: "  " }, cmd("/goal", "goal"), { kind: "text", text: " pause" }]);
	});
	test("multiline body", () => {
		expect(tokenizeComposer("/goal\nbody", known)).toEqual([cmd("/goal", "goal"), { kind: "text", text: "\nbody" }]);
	});
	test("preserves raw casing and alias spelling", () => {
		expect(tokenizeComposer("/GOAL x", known)[0]).toEqual(cmd("/GOAL", "goal"));
		expect(tokenizeComposer("/rm", known)).toEqual([cmd("/rm", "rm")]);
	});
	test("only at the very start", () => {
		expect(tokenizeComposer("hello /goal", known)).toEqual([{ kind: "text", text: "hello /goal" }]);
		expect(tokenizeComposer("line1\n/goal", known)).toEqual([{ kind: "text", text: "line1\n/goal" }]);
	});
	test("requires a word boundary", () => {
		for (const t of ["/goalx", "/goal을", "/goal/sub", "/goal.md", "/goal:x"]) {
			expect(tokenizeComposer(t, known).some((p) => p.kind === "command")).toBe(false);
		}
	});
	test("unknown command is plain text", () => {
		expect(tokenizeComposer("/nope", known)).toEqual([{ kind: "text", text: "/nope" }]);
	});
	test("tokens in the arguments still tokenize", () => {
		expect(tokenizeComposer("/goal #image1 #LICENSE @미나 /skill:review", known)).toEqual([
			cmd("/goal", "goal"),
			{ kind: "text", text: " " },
			{ kind: "image", text: "#image1", name: "1" },
			{ kind: "text", text: " " },
			{ kind: "file", text: "#LICENSE", name: "LICENSE" },
			{ kind: "text", text: " " },
			{ kind: "mention", text: "@미나", name: "미나" },
			{ kind: "text", text: " " },
			{ kind: "skill", text: "/skill:review", name: "review" },
		]);
	});
	test("a known finite argument joins the command in one chip", () => {
		const withArgs = { ...base, slashCommands: ["model", "goal"], slashArgs: ["claude-opus-5.5", "clear"] };
		expect(tokenizeComposer("/model claude-opus-5.5", withArgs)).toEqual([cmd("/model claude-opus-5.5", "model")]);
		expect(tokenizeComposer("/model Claude-Opus-5.5 ", withArgs)).toEqual([cmd("/model Claude-Opus-5.5", "model"), { kind: "text", text: " " }]);
		expect(tokenizeComposer("  /model\tclaude-opus-5.5", withArgs)).toEqual([{ kind: "text", text: "  " }, cmd("/model\tclaude-opus-5.5", "model")]);
		// partial, unknown, or followed by more words: the command alone is the chip
		expect(tokenizeComposer("/model claude-op", withArgs)).toEqual([cmd("/model", "model"), { kind: "text", text: " claude-op" }]);
		expect(tokenizeComposer("/goal clear the bugs", withArgs)).toEqual([cmd("/goal", "goal"), { kind: "text", text: " clear the bugs" }]);
		expect(tokenizeComposer("/goal clear", withArgs)).toEqual([cmd("/goal clear", "goal")]);
		expect(tokenizeComposer("clear", withArgs)).toEqual([{ kind: "text", text: "clear" }]);
		expect(tokenizeComposer("/model claude-opus-5.5", { ...withArgs, slashArgs: [] })).toEqual([cmd("/model", "model"), { kind: "text", text: " claude-opus-5.5" }]);
	});
	test("omitted or empty slashCommands add no chips", () => {
		expect(tokenizeComposer("/goal", base)).toEqual([{ kind: "text", text: "/goal" }]);
		expect(tokenizeComposer("/goal", { ...base, slashCommands: [] })).toEqual([{ kind: "text", text: "/goal" }]);
	});
	test("/prompt:name and /prefix:name are unaffected", () => {
		expect(tokenizeComposer("/prompt:daily", known)).toEqual([{ kind: "prompt", text: "/prompt:daily", name: "daily" }]);
		expect(tokenizeComposer("/snip:fix", known)).toEqual([{ kind: "skill", text: "/snip:fix", name: "snip:fix" }]);
	});
	test("/prompt:name mid-message keeps a particle outside the chip and rejects longer names", () => {
		expect(tokenizeComposer("고치고 /prompt:daily로 정리", known)).toEqual([
			{ kind: "text", text: "고치고 " },
			{ kind: "prompt", text: "/prompt:daily", name: "daily" },
			{ kind: "text", text: "로 정리" },
		]);
		expect(tokenizeComposer("a /prompt:daily-x /prompt:nope", known)).toEqual([{ kind: "text", text: "a /prompt:daily-x /prompt:nope" }]);
	});
	test("mirrorHtml marks the command", () => {
		expect(mirrorHtml("/goal x", known)).toBe('<mark class="command">/goal</mark> x\n');
	});
});

describe("mirrorHtml", () => {
	const known = { commands: ["snip:fix"], skills: [{ name: "review" }], mentions: ["미나"], images: 1, paths: ["src/a.ts"] };
	test("marks only tokens that refer to something real", () => {
		const html = mirrorHtml("#src/a.ts #nope $explore #image1 #image2 @미나랑 @철수 /skill:review /skill:review로 /skill:review-2 /skill:review_x /snip:fix", known);
		expect(html).toContain('<mark class="file">#src/a.ts</mark>');
		expect(html).not.toContain('<mark class="file">#nope');
		expect(html).not.toContain("ghost</mark>");
		expect(html).not.toContain("$explore</mark>");
		expect(html).toContain('<mark class="img">#image1</mark>');
		expect(html).not.toContain("#image2</mark>");
		expect(html).toContain('<mark class="mention">@미나</mark>랑');
		expect(html).not.toContain("@철수</mark>");
		expect(html).toContain('<mark class="skill">/skill:review</mark>');
		expect(html).toContain('<mark class="skill">/skill:review</mark>로');
		expect(html).not.toContain("/skill:review-2</mark>");
		expect(html).not.toContain("/skill:review_x</mark>");
		expect(html).toContain('<mark class="skill">/snip:fix</mark>');
	});
	test("escapes the text and ends with a newline (keeps the layer as tall as the textarea)", () => {
		expect(mirrorHtml("<b>&", known)).toBe("&lt;b&gt;&amp;\n");
	});
});

describe("mirrorHtml mentions", () => {
	const known = { commands: [], skills: [], mentions: ["미나", "결제-개편"], images: 0, paths: [] };
	test("marks an extension mention, particle left outside", () => {
		expect(mirrorHtml("@결제-개편에 PR 해", known)).toContain('<mark class="mention">@결제-개편</mark>에');
		expect(mirrorHtml("@미나 와 @nobody", known)).toContain('<mark class="mention">@미나</mark>');
		expect(mirrorHtml("@nobody", known)).not.toContain("<mark");
	});

});

describe("dropImageToken", () => {
	test("removes the token with the space before it and renumbers the later ones", () => {
		expect(dropImageToken("compare #image1 #image2 #image3", 2)).toBe("compare #image1 #image2");
		expect(dropImageToken("see #image1", 1)).toBe("see");
	});
	test("leaves earlier tokens and unrelated text alone", () => {
		expect(dropImageToken("#image1 and #image2", 2)).toBe("#image1 and");
		expect(dropImageToken("no tokens, #image10x", 1)).toBe("no tokens, #image10x");
	});
	test("a token with a longer number is not mistaken for the removed one", () => {
		expect(dropImageToken("a #image1 #image10", 1)).toBe("a #image9");
	});
});

describe("attachment tokens", () => {
	test("dropping a file renumbers only #fileN, images keep their numbers", () => {
		expect(dropAttachmentToken("see #file1 #image2 #file2 #file3", "file", 2)).toBe("see #file1 #image2 #file2");
		expect(dropAttachmentToken("#image1 #file1", "image", 1)).toBe(" #file1");
		expect(dropAttachmentToken("#file1.ts stays", "file", 1)).toBe("#file1.ts stays");
	});
	test("shifting moves only the message's own tokens of that kind", () => {
		expect(shiftAttachmentTokens("#file1 #file2 #file5 #image1", "file", 3, 2)).toBe("#file4 #file5 #file5 #image1");
		expect(shiftAttachmentTokens("#file1", "file", 0, 1)).toBe("#file1");
	});
	test("a returned message's #fileN follows the files already attached", () => {
		expect(mergeReturned("now #file1", 1, { text: "was #file1 #image1", images: 1, files: 1 }, 2)).toBe("was #file3 #image2\nnow #file1");
		const res = applyRestoredMessages("typed #file1", 0, null, [
			{ text: "a #file1", images: 0, files: 1 },
			{ text: "b #file1 #file2", images: 0, files: 2 },
		], 1);
		expect(res.text).toBe("a #file2\nb #file3 #file4\ntyped #file1");
	});
});

describe("extractSkillNames", () => {
	test("finds multiple skills in order without duplicates", () => {
		expect(extractSkillNames("/skill:alpha /skill:beta로 확인해줘 /skill:alpha")).toEqual(["alpha", "beta"]);
		expect(extractSkillNames("hello /skill:alpha /skill:unknown", ["alpha", "beta"])).toEqual(["alpha"]);
		expect(extractSkillNames("no skills here")).toEqual([]);
	});
});


test("CLI send preserves the complete draft, including leading and trailing whitespace", () => {
	const text = "  /review  branch\n  ";
	expect(promptInputText(text, true)).toBe(text);
	expect(promptInputText(text)).toBe("/review  branch");
});

test("rewind restores text even in a locked composer without taking focus", () => {
	expect(recoverPrefill("draft ", "rewound", true)).toEqual({ text: "draft\nrewound", caret: 13, focus: false });
	expect(recoverPrefill("", "rewound", false)).toEqual({ text: "rewound", caret: 7, focus: true });
});

test("model references render in sent messages next to @ and #, without interpreting shell names", () => {
	const text = "@a $[router/a/m]한테 #image1 $HOME";
	const parts = splitTokens(text, { names: ["a"], images: 1 });
	expect(parts.map(p => p.text).join("")).toBe(text);
	expect(parts.filter(p => p.kind).map(p => p.kind)).toEqual(["mention", "model", "image"]);
});

test("splice model references at the caret, even inside Korean prose or next to skills and punctuation", () => {
	const { text, caret } = replaceMention("앞$de뒤", 4, { start: 1, query: "de" }, "$[a/m] ");
	expect({ text, caret }).toEqual({ text: "앞$[a/m] 뒤", caret: 8 });
	const adjacent = tokenizeComposer("$[a/m]/skill:check", { commands: [], skills: [{ name: "check" }], mentions: [], images: 0, paths: [] });
	expect(adjacent.map(p => p.kind)).toEqual(["model", "text"]);
	const raw = "/skill:check 앞$[a/m]한테($[b/n],$[c/o]) 검토 /skill:check";
	const parts = tokenizeComposer(raw, { commands: [], skills: [{ name: "check" }], mentions: [], images: 0, paths: [] });
	expect(parts.map(p => p.text).join("")).toBe(raw);
	expect(parts.filter(p => p.kind !== "text").map(p => p.kind)).toEqual(["skill", "model", "model", "model", "skill"]);
	expect(splitTokens(raw, { names: [], skills: ["check"] }).filter(p => p.kind).map(p => p.kind)).toEqual(["skill", "model", "model", "model", "skill"]);
});
