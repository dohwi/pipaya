import { expect, test } from "bun:test";
import { modelMentions, modelQuery } from "../src/shared/model-mentions.ts";

test("model autocomplete ignores variables, code, escaped sigils and completed tokens", () => {
	for (const text of ["100$", "US$", "^foo$", ".*$", "$1", "$ARGUMENTS", "$HOME", "${", "$(", "\\$", "`echo $deep", "text\n```sh\n$deep", "~~~\n$", "$[a/b]"]) {
		expect(modelQuery(text, text.length)).toBeNull();
	}
	expect(modelQuery("ask $deep later", 9)).toEqual({ start: 4, query: "deep" });
	expect(modelQuery("앞$뒤", 2)).toEqual({ start: 1, query: "" });
	expect(modelQuery("($)", 2)).toEqual({ start: 1, query: "" });
	expect(modelQuery("앞$deep뒤", 6)).toEqual({ start: 1, query: "deep" });
	expect(modelQuery("($deep)", 6)).toEqual({ start: 1, query: "deep" });
	expect(modelQuery("$", 1)).toEqual({ start: 0, query: "" });
});

test("qualified references keep accounts, routers and Korean particles separate, excluding code", () => {
	const text = "$[p/a/b]한테 ` $[ignore/me]`\n~~~sh\n$[ignore/me]\n~~~\n$[acp-x/*/m:1]로 $[p/] $[a/b c]";
	expect(modelMentions(text).map(m => m.ref)).toEqual(["p/a/b", "acp-x/*/m:1"]);
});

test("only $ starts a model search, never a session mention", () => {
	for (const text of ["@", "ask @deep", "@group:dev"]) expect(modelQuery(text, text.length)).toBeNull();
	expect(modelQuery("@dev $deep", 10)).toEqual({ start: 5, query: "deep" });
});
