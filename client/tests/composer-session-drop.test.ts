import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Window } from "happy-dom";
import { compileModule } from "svelte/compiler";
import ts from "typescript";
import { mentionAt } from "../src/lib/composer-text";
import {
	acceptsSessionDrop,
	insertSessionMention,
	resolveSessionDropName,
	SESSION_DROP_ORIGIN,
	type SessionDropCandidate,
	type SessionDropContext,
} from "../src/lib/composer/session-drop";
import type { DropOpts, drag as DragInstance, dropTarget as DropTargetFn } from "../src/lib/dnd.svelte";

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
	origin: SESSION_DROP_ORIGIN,
	disabled: false,
	readonly: false,
	getSession: (id) => sessions.get(id),
	...overrides,
});

describe("resolveSessionDropName / acceptsSessionDrop", () => {
	test("accepts another active sidebar-dragged session with a non-empty name", () => {
		const ctx = makeCtx();
		expect(resolveSessionDropName("s2", ctx)).toBe("review-bot");
		expect(acceptsSessionDrop("s2", ctx)).toBe(true);
		expect(resolveSessionDropName("s3", ctx)).toBe("서아");
		expect(resolveSessionDropName("s-zero", ctx)).toBe("0");
		expect(resolveSessionDropName("s-padded", ctx)).toBe("trimmed");
	});

	test("accepts a valid sidebar session in a new chat where paneId is null or undefined", () => {
		expect(resolveSessionDropName("s2", makeCtx({ paneId: null }))).toBe("review-bot");
		expect(resolveSessionDropName("s2", makeCtx({ paneId: undefined }))).toBe("review-bot");
	});

	test("rejects drags that did not originate from the sidebar (tab, pane header, untagged)", () => {
		for (const origin of [undefined, null, "", "tab", "pane-header", "overview"]) {
			expect(resolveSessionDropName("s2", makeCtx({ origin }))).toBeNull();
			expect(acceptsSessionDrop("s2", makeCtx({ origin }))).toBe(false);
		}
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
		const r1 = insertSessionMention("", "alpha", { focused: true, selectionCaret: 0, caret: 0 });
		expect(r1).toEqual({ text: "@alpha ", caret: 7 });
		expect(mentionAt("at", r1!.text, r1!.caret)).toBeNull();

		const r2 = insertSessionMention("", "alpha", { focused: false });
		expect(r2).toEqual({ text: "@alpha ", caret: 7 });
		expect(mentionAt("at", r2!.text, r2!.caret)).toBeNull();
	});

	test("prefers live selectionCaret over stale remembered caret when focused (including falsy 0)", () => {
		expect(insertSessionMention("ask about", "alpha", { focused: true, selectionCaret: 4, caret: 9 })).toEqual({
			text: "ask @alpha about",
			caret: 11,
		});
		expect(insertSessionMention("hello", "alpha", { focused: true, selectionCaret: 0, caret: 5 })).toEqual({
			text: "@alpha hello",
			caret: 7,
		});
	});

	test("preserves remembered caret when grabbing a sidebar row blurred the editor (including falsy 0)", () => {
		expect(insertSessionMention("ask about", "alpha", { focused: false, caret: 4 })).toEqual({
			text: "ask @alpha about",
			caret: 11,
		});
		expect(insertSessionMention("hello", "alpha", { focused: false, caret: 0 })).toEqual({
			text: "@alpha hello",
			caret: 7,
		});
	});

	test("steps past following whitespace or adds space before newline so @ mention menu does not pop open", () => {
		const beforeSpace = insertSessionMention("ask about", "alpha", { focused: false, caret: 3 });
		expect(beforeSpace).toEqual({ text: "ask @alpha about", caret: 11 });
		expect(mentionAt("at", beforeSpace!.text, beforeSpace!.caret)).toBeNull();

		const beforeTab = insertSessionMention("ask\tabout", "alpha", { focused: true, selectionCaret: 3 });
		expect(beforeTab).toEqual({ text: "ask @alpha\tabout", caret: 11 });
		expect(mentionAt("at", beforeTab!.text, beforeTab!.caret)).toBeNull();

		const beforeNewline = insertSessionMention("hello\nworld", "alpha", { focused: false, caret: 5 });
		expect(beforeNewline).toEqual({ text: "hello @alpha \nworld", caret: 13 });
		expect(mentionAt("at", beforeNewline!.text, beforeNewline!.caret)).toBeNull();

		const beforeKoreanSpace = insertSessionMention("안녕 봐줘", "서아", { focused: false, caret: 2 });
		expect(beforeKoreanSpace).toEqual({ text: "안녕 @서아 봐줘", caret: 7 });
		expect(mentionAt("at", beforeKoreanSpace!.text, beforeKoreanSpace!.caret)).toBeNull();
	});

	test("pads both sides when inserted directly between non-whitespace characters", () => {
		const res = insertSessionMention("askabout", "alpha", { focused: true, selectionCaret: 3 });
		expect(res).toEqual({ text: "ask @alpha about", caret: 11 });
		expect(mentionAt("at", res!.text, res!.caret)).toBeNull();
	});

	test("appends at the end when no valid caret is known (untouched draft, omitted, null, NaN)", () => {
		for (const opts of [
			{},
			{ focused: false },
			{ focused: false, caret: null },
			{ focused: false, caret: Number.NaN },
			{ focused: true, selectionCaret: null, caret: undefined },
		]) {
			const res = insertSessionMention("some draft", "alpha", opts);
			expect(res).toEqual({ text: "some draft @alpha ", caret: 18 });
			expect(mentionAt("at", res!.text, res!.caret)).toBeNull();
		}
		expect(insertSessionMention("some draft ", "alpha", { focused: false })).toEqual({
			text: "some draft @alpha ",
			caret: 18,
		});
	});

	test("clamps out-of-range caret values safely", () => {
		expect(insertSessionMention("hello", "alpha", { focused: false, caret: -5 })).toEqual({
			text: "@alpha hello",
			caret: 7,
		});
		expect(insertSessionMention("hello", "alpha", { focused: false, caret: 999 })).toEqual({
			text: "hello @alpha ",
			caret: 13,
		});
	});

	test("supports Unicode handles, trims handle whitespace, and chains after existing mentions", () => {
		expect(insertSessionMention("안녕 봐줘", " 서아 ", { focused: false, caret: 3 })).toEqual({
			text: "안녕 @서아 봐줘",
			caret: 7,
		});
		expect(insertSessionMention("@beta ", "alpha", { focused: false })).toEqual({
			text: "@beta @alpha ",
			caret: 13,
		});
	});

	test("returns null for empty or whitespace-only handles", () => {
		expect(insertSessionMention("hello", "", { focused: true, selectionCaret: 5 })).toBeNull();
		expect(insertSessionMention("hello", "   ", { focused: false, caret: 2 })).toBeNull();
	});
});

describe("dnd origin + hover/drop/cancel flow", () => {
	let dir: string;
	let drag: typeof DragInstance;
	let dropTarget: typeof DropTargetFn;
	const savedGlobals: Record<string, unknown> = {};
	let win: Window;

	beforeAll(async () => {
		dir = await mkdtemp(join(process.cwd(), "tests", ".dnd-session-drop-"));
		const dndPath = resolve("src/lib/dnd.svelte.ts");
		const compiled = await Bun.build({
			entrypoints: [dndPath],
			target: "browser",
			format: "esm",
			external: ["svelte", "svelte/internal/client"],
			plugins: [
				{
					name: "svelte-ts",
					setup(builder) {
						builder.onLoad({ filter: /\.svelte\.ts$/ }, async ({ path }) => {
							const js = ts.transpileModule(await Bun.file(path).text(), {
								compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
							}).outputText;
							return {
								contents: compileModule(js, { filename: path.replace(/\.ts$/, ".js"), generate: "client" }).js.code,
								loader: "js",
							};
						});
					},
				},
			],
		});
		if (!compiled.success) throw new Error(compiled.logs.map((l) => l.message).join("\n"));
		const outFile = join(dir, "dnd.mjs");
		await writeFile(outFile, await compiled.outputs[0]!.text());

		win = new Window({ url: "http://localhost/" });
		for (const key of ["window", "document", "Element", "HTMLElement", "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle"]) {
			savedGlobals[key] = (globalThis as Record<string, unknown>)[key];
		}
		Object.assign(globalThis, {
			window: win,
			document: win.document,
			Element: win.Element,
			HTMLElement: win.HTMLElement,
			requestAnimationFrame: () => 1,
			cancelAnimationFrame: () => {},
			getComputedStyle: win.getComputedStyle.bind(win),
		});

		({ drag, dropTarget } = await import(outFile));
	});

	afterAll(async () => {
		drag?.end(false);
		for (const [key, val] of Object.entries(savedGlobals)) {
			if (val === undefined) delete (globalThis as Record<string, unknown>)[key];
			else (globalThis as Record<string, unknown>)[key] = val;
		}
		await win?.happyDOM?.close();
		if (dir) await rm(dir, { recursive: true, force: true });
	});

	test("sidebar drag hovers and drops onto composer with origin, non-sidebar falls through, cancel and mid-drag disable clean up", () => {
		const pane = win.document.createElement("div") as unknown as HTMLElement;
		const composer = win.document.createElement("div") as unknown as HTMLElement;
		const source = win.document.createElement("div") as unknown as HTMLElement;
		pane.appendChild(composer);
		win.document.body.appendChild(pane);
		win.document.body.appendChild(source);

		let hitEl: Element | null = composer as unknown as Element;
		(win.document as unknown as { elementFromPoint: (x: number, y: number) => Element | null }).elementFromPoint = () => hitEl;

		let disabled = false;
		let composerHover = false;
		let paneHover = false;
		const droppedOnComposer: Array<{ id: string; origin: string | null | undefined }> = [];
		const droppedOnPane: string[] = [];

		const ctx: SessionDropContext = {
			paneId: "s1",
			get origin() { return drag.origin; },
			get disabled() { return disabled; },
			get readonly() { return false; },
			getSession: (id) => sessions.get(id),
		};

		const paneTarget = dropTarget(pane, {
			hover: (pt) => { paneHover = pt !== null; },
			drop: (id) => { droppedOnPane.push(id); },
		});
		const composerOpts: DropOpts = {
			accepts: (id) => acceptsSessionDrop(id, ctx),
			hover: (pt) => { composerHover = pt !== null && acceptsSessionDrop(drag.id, ctx); },
			drop: (id, _pt, origin) => {
				composerHover = false;
				if (resolveSessionDropName(id, { ...ctx, origin })) droppedOnComposer.push({ id, origin });
			},
		};
		const composerTarget = dropTarget(composer, composerOpts);

		try {
			// 1. Valid sidebar drag: composer captures hover and drop (with origin preserved after drag clears)
			drag.begin("s2", source, 10, 10, false, { x: 10, y: 10 }, SESSION_DROP_ORIGIN);
			expect(drag.origin).toBe(SESSION_DROP_ORIGIN);
			expect(composerHover).toBe(true);
			expect(paneHover).toBe(false);
			drag.end(true);
			expect(drag.id).toBeNull();
			expect(drag.origin).toBeNull();
			expect(composerHover).toBe(false);
			expect(droppedOnComposer).toEqual([{ id: "s2", origin: SESSION_DROP_ORIGIN }]);
			expect(droppedOnPane).toEqual([]);

			// 2. Non-sidebar drag (tab/pane header, origin=null): composer rejects, pane DropLayer catches it
			drag.begin("s2", source, 10, 10, false, { x: 10, y: 10 }, null);
			expect(composerHover).toBe(false);
			expect(paneHover).toBe(true);
			drag.end(true);
			expect(paneHover).toBe(false);
			expect(droppedOnPane).toEqual(["s2"]);
			expect(droppedOnComposer).toHaveLength(1);

			// 3. Cancel (Esc / end(false)): hover and origin clean up without dropping
			drag.begin("s2", source, 10, 10, false, { x: 10, y: 10 }, SESSION_DROP_ORIGIN);
			expect(composerHover).toBe(true);
			drag.end(false);
			expect(composerHover).toBe(false);
			expect(drag.origin).toBeNull();
			expect(droppedOnComposer).toHaveLength(1);

			// 4. Mid-drag composer becomes disabled (offline): next move drops hover and falls through
			drag.begin("s2", source, 10, 10, false, { x: 10, y: 10 }, SESSION_DROP_ORIGIN);
			expect(composerHover).toBe(true);
			disabled = true;
			drag.move(12, 12);
			expect(composerHover).toBe(false);
			expect(paneHover).toBe(true);
			drag.end(false);
			expect(paneHover).toBe(false);
		} finally {
			composerTarget.destroy();
			paneTarget.destroy();
			pane.remove();
			source.remove();
			hitEl = null;
		}
	});
});
