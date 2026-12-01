import { describe, expect, test } from "bun:test";
import {
	acceptsSessionDrop,
	insertSessionMention,
	resolveSessionDropName,
	type SessionDropCandidate,
	type SessionDropContext,
} from "../src/lib/composer/session-drop";

const sessions = new Map<string, SessionDropCandidate>([
	["s1", { id: "s1", name: "current" }],
	["s2", { id: "s2", name: "review-bot" }],
	["s3", { id: "s3", name: "서아" }],
	["s-zero", { id: "s-zero", name: "0" }],
	["s-padded", { id: "s-padded", name: "  trimmed  " }],
	["s-empty", { id: "s-empty", name: "" }],
	["s-blank", { id: "s-blank", name: "   \t\n  " }],
	["s-null-name", { id: "s-null-name", name: null }],
	["s-closed", { id: "s-closed", name: "archived", closed: true }],
]);

const makeCtx = (overrides: Partial<SessionDropContext> = {}): SessionDropContext => ({
	paneId: "s1",
	disabled: false,
	readonly: false,
	getSession: (id) => sessions.get(id),
	...overrides,
});

describe("resolveSessionDropName / acceptsSessionDrop", () => {
	test("accepts another active session with a non-empty name", () => {
		const ctx = makeCtx();
		expect(resolveSessionDropName("s2", ctx)).toBe("review-bot");
		expect(acceptsSessionDrop("s2", ctx)).toBe(true);
		expect(resolveSessionDropName("s3", ctx)).toBe("서아");
		expect(resolveSessionDropName("s-zero", ctx)).toBe("0");
		expect(resolveSessionDropName("s-padded", ctx)).toBe("trimmed");
	});

	test("accepts a valid session in a new chat where paneId is null or undefined", () => {
		expect(resolveSessionDropName("s2", makeCtx({ paneId: null }))).toBe("review-bot");
		expect(resolveSessionDropName("s2", makeCtx({ paneId: undefined }))).toBe("review-bot");
	});

	test("rejects dragging the current pane's own session", () => {
		const ctx = makeCtx({ paneId: "s1" });
		expect(resolveSessionDropName("s1", ctx)).toBeNull();
		expect(acceptsSessionDrop("s1", ctx)).toBe(false);
	});

	test("rejects empty, null, undefined, or unknown dragged ids (including terminals and groups)", () => {
		const ctx = makeCtx();
		for (const id of [null, undefined, "", "unknown", "term:1", "grp-1"]) {
			expect(resolveSessionDropName(id, ctx)).toBeNull();
			expect(acceptsSessionDrop(id, ctx)).toBe(false);
		}
	});

	test("rejects sessions with empty, whitespace-only, or missing names, and closed sessions", () => {
		const ctx = makeCtx();
		for (const id of ["s-empty", "s-blank", "s-null-name", "s-closed"]) {
			expect(resolveSessionDropName(id, ctx)).toBeNull();
			expect(acceptsSessionDrop(id, ctx)).toBe(false);
		}
	});

	test("rejects when the composer is disabled or readonly", () => {
		expect(resolveSessionDropName("s2", makeCtx({ disabled: true }))).toBeNull();
		expect(acceptsSessionDrop("s2", makeCtx({ disabled: true }))).toBe(false);
		expect(resolveSessionDropName("s2", makeCtx({ readonly: true }))).toBeNull();
		expect(acceptsSessionDrop("s2", makeCtx({ readonly: true }))).toBe(false);
		expect(resolveSessionDropName("s2", makeCtx({ disabled: true, readonly: true }))).toBeNull();
	});
});

describe("insertSessionMention", () => {
	test("inserts @<name> with trailing space into an empty composer", () => {
		expect(insertSessionMention("", "alpha", { focused: true, caret: 0 })).toEqual({
			text: "@alpha ",
			caret: 7,
		});
		expect(insertSessionMention("", "alpha", { focused: false })).toEqual({
			text: "@alpha ",
			caret: 7,
		});
	});

	test("inserts at the caret in the middle of text and preserves clean spacing", () => {
		expect(insertSessionMention("ask about", "alpha", { focused: true, caret: 4 })).toEqual({
			text: "ask @alpha about",
			caret: 11,
		});
		expect(insertSessionMention("ask about", "alpha", { focused: true, caret: 3 })).toEqual({
			text: "ask @alpha about",
			caret: 10,
		});
	});

	test("pads both sides when inserted directly between non-whitespace characters", () => {
		expect(insertSessionMention("askabout", "alpha", { focused: true, caret: 3 })).toEqual({
			text: "ask @alpha about",
			caret: 11,
		});
	});

	test("respects falsy caret 0 at the start of non-empty text when focused", () => {
		expect(insertSessionMention("hello", "alpha", { focused: true, caret: 0 })).toEqual({
			text: "@alpha hello",
			caret: 7,
		});
	});

	test("appends at the end when the composer is unfocused, ignoring any stale caret", () => {
		expect(insertSessionMention("some draft", "alpha", { focused: false, caret: 2 })).toEqual({
			text: "some draft @alpha ",
			caret: 18,
		});
		expect(insertSessionMention("some draft ", "alpha", { focused: false, caret: 0 })).toEqual({
			text: "some draft @alpha ",
			caret: 18,
		});
	});

	test("handles omitted, null, NaN, and out-of-range caret values safely", () => {
		expect(insertSessionMention("hello", "alpha", { focused: true })).toEqual({
			text: "hello @alpha ",
			caret: 13,
		});
		expect(insertSessionMention("hello", "alpha", { focused: true, caret: null })).toEqual({
			text: "hello @alpha ",
			caret: 13,
		});
		expect(insertSessionMention("hello", "alpha", { focused: true, caret: Number.NaN })).toEqual({
			text: "hello @alpha ",
			caret: 13,
		});
		expect(insertSessionMention("hello", "alpha", { focused: true, caret: -5 })).toEqual({
			text: "@alpha hello",
			caret: 7,
		});
		expect(insertSessionMention("hello", "alpha", { focused: true, caret: 999 })).toEqual({
			text: "hello @alpha ",
			caret: 13,
		});
	});

	test("supports Unicode handles, trims handle whitespace, and chains after existing mentions", () => {
		expect(insertSessionMention("안녕 봐줘", " 서아 ", { focused: true, caret: 3 })).toEqual({
			text: "안녕 @서아 봐줘",
			caret: 7,
		});
		expect(insertSessionMention("@beta ", "alpha", { focused: false })).toEqual({
			text: "@beta @alpha ",
			caret: 13,
		});
	});

	test("returns null for empty or whitespace-only handles", () => {
		expect(insertSessionMention("hello", "", { focused: true, caret: 5 })).toBeNull();
		expect(insertSessionMention("hello", "   ", { focused: false })).toBeNull();
	});
});
