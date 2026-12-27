import { describe, expect, test } from "bun:test";
import { settingsTarget } from "../src/lib/graph-detail";
import { Window } from "happy-dom";
import { byData, findByLabel, flash, focusTargets } from "../src/lib/settings-focus";

const custom = { id: "local", models: [{ id: "qwen" }] } as never;

describe("settingsTarget", () => {
	test("a server opens its info section", () => {
		expect(settingsTarget({ kind: "server", label: "a" }, {})).toEqual({ tab: "info", focus: null });
	});
	test("a provider lands on its own row when it has one, else on the connection list", () => {
		expect(settingsTarget({ kind: "provider", label: "local" }, { custom })).toEqual({ tab: "api", focus: { kind: "provider", provider: "local" } });
		expect(settingsTarget({ kind: "provider", label: "anthropic" }, { builtin: { storedCredential: "oauth" } })).toEqual({ tab: "api", focus: { kind: "provider", provider: "anthropic" } });
		expect(settingsTarget({ kind: "provider", label: "openai" }, { builtin: { storedCredential: null } })).toEqual({ tab: "api", focus: { kind: "connections" } });
	});
	test("a model lands on its row in an added connection's list, else on its connection", () => {
		expect(settingsTarget({ kind: "model", label: "qwen", provider: "local" }, { custom })).toEqual({ tab: "api", focus: { kind: "model", provider: "local", model: "qwen" } });
		expect(settingsTarget({ kind: "model", label: "gone", provider: "local" }, { custom })).toEqual({ tab: "api", focus: { kind: "provider", provider: "local" } });
		expect(settingsTarget({ kind: "model", label: "opus", provider: "anthropic" }, { builtin: { storedCredential: "api_key" } })).toEqual({ tab: "api", focus: { kind: "provider", provider: "anthropic" } });
		expect(settingsTarget({ kind: "model", label: "gpt", provider: "openai" }, {})).toEqual({ tab: "api", focus: { kind: "connections" } });
	});
	test("a role lands on its row; a project role on the list, a made-up one on the delegate settings", () => {
		expect(settingsTarget({ kind: "subagent", label: "explore" }, { roleScope: "global" })).toEqual({ tab: "tools", focus: { kind: "role", name: "explore" } });
		expect(settingsTarget({ kind: "subagent", label: "explore" }, {})).toEqual({ tab: "tools", focus: { kind: "role", name: "explore" } });
		expect(settingsTarget({ kind: "subagent", label: "mine" }, { roleScope: "project" })).toEqual({ tab: "tools", focus: { kind: "roles" } });
		expect(settingsTarget({ kind: "subagent", label: "x", free: true }, {})).toEqual({ tab: "tools", focus: { kind: "delegate" } });
	});
});

describe("focusTargets", () => {
	test("a model prefers its row, then its connection, then the list", () => {
		expect(focusTargets({ kind: "model", provider: "p", model: "a/b" })).toEqual({ want: ['[data-model="p/a/b"]', '[data-provider="p"]'], fallback: '[data-focus="connections"]' });
	});
	test("a role falls back to the role list", () => {
		expect(focusTargets({ kind: "role", name: "r" })).toEqual({ want: ['[data-role="r"]'], fallback: '[data-focus="roles"]' });
	});
	test("quotes in a value are escaped", () => {
		expect(byData("model", 'a"b\\c')).toBe('[data-model="a\\"b\\\\c"]');
	});
});

describe("findByLabel", () => {
	const root = () => {
		const win = new Window();
		const doc = win.document as unknown as Document;
		doc.body.innerHTML = `
			<nav><div class="row"><span class="nl">터미널</span></div></nav>
			<div class="pane" role="tabpanel">
				<section class="set-group" id="term"><div class="head"><div class="section-label">터미널</div></div>
					<div class="row" id="keys"><div class="text"><span>앱 단축키 우선</span><small class="hint">터미널 안에서도</small></div></div>
				</section>
				<section class="set-group" id="upd"><div class="section-label">앱 업데이트</div></section>
				<div class="zoom" id="zoom"><div class="ztext"><span>화면 배율</span></div></div>
				<label class="ff" id="ff"><span class="lab">새 대화 기본 연결</span></label>
			</div>`;
		return doc.body as unknown as Element;
	};
	test("a section heading lands on its whole group, a row label on its row", () => {
		const r = root();
		expect(findByLabel(r, "터미널")?.id).toBe("term");
		expect(findByLabel(r, "앱 단축키 우선")?.id).toBe("keys");
		expect(findByLabel(r, "화면 배율")?.id).toBe("zoom");
		expect(findByLabel(r, "새 대화 기본 연결")?.id).toBe("ff");
	});
	test("a heading that contains the words is the fallback; hints and the nav never match", () => {
		const r = root();
		expect(findByLabel(r, "업데이트")?.id).toBe("upd");
		expect(findByLabel(r, "터미널 안에서도")).toBeNull();
		expect(findByLabel(r, "")).toBeNull();
		expect(findByLabel(r, "없는 설정")).toBeNull();
	});
});

describe("flash", () => {
	test("jumping to a folded group or one of its rows opens only that group before scrolling", () => {
		const win = new Window();
		const before = globalThis.window;
		Object.assign(globalThis, { window: win });
		try {
			const root = win.document.body as unknown as HTMLElement;
			root.innerHTML = `<details class="set-group"><summary><span class="section-label">터미널</span></summary>
				<div class="row"><div class="text"><span>앱 단축키 우선</span></div></div></details>
				<details class="set-group"><summary>Other</summary></details>`;
			const [group, other] = root.querySelectorAll("details");
			for (const label of ["터미널", "앱 단축키 우선"]) {
				group.open = false;
				const el = findByLabel(root, label)!;
				expect(group.open).toBe(false);
				el.scrollIntoView = () => expect(group.open).toBe(true);
				flash(el);
				win.dispatchEvent(new win.Event("wheel"));
				expect(other.open).toBe(false);
			}
		} finally {
			Object.assign(globalThis, { window: before });
		}
	});
	test("a scroll cut short is finished once the row rests, and the user's own scroll ends it", async () => {
		const win = new Window();
		const before = globalThis.window;
		Object.assign(globalThis, { window: win });
		try {
			const el = win.document.createElement("div") as unknown as HTMLElement;
			const calls: unknown[] = [];
			el.scrollIntoView = (o) => void calls.push((o as ScrollIntoViewOptions).behavior);
			flash(el);
			await Bun.sleep(350);
			expect(calls.length).toBeGreaterThan(1);
			expect(calls.at(-1)).toBe("auto");
			win.dispatchEvent(new win.Event("wheel"));
			const n = calls.length;
			await Bun.sleep(250);
			expect(calls.length).toBe(n);
		} finally {
			Object.assign(globalThis, { window: before });
		}
	});
});
