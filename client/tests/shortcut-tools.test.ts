import { expect, test } from "bun:test";
import { lastCode, profile } from "../src/lib/shortcut-tools";
import { ACTIONS, bindingsFrom, actionFor } from "../src/lib/keys";
import { menuYieldsArrow, enterPlan, recallLastPrompt } from "../src/lib/composer/input-keys";

test("shortcut presets round trip and reject conflicts and malformed input", () => {
  const base = Object.fromEntries(ACTIONS.filter(a => !a.fixed).map(a => [a.id, a.default]));
  expect(profile(base,true)).toEqual(base);
  for (const invalid of [null, [], {}, {wrong:"F3"}, {stop:""}, {settings:"Mod+Enter"}, {settings:"F2"}, {settings:"Mod+Mod+K"}, {settings:"A+B+C+D"}, {settings:"X+Y",newChat:"Y+X"}]) expect(profile(invalid,true)).toBeNull();
  expect(profile({settings:"Mod+Enter"},false)).toEqual({settings:"Mod+Enter"});
});
test("own binding wins over a reverse-order default; exact order wins for legacy maps", () => {
  const b = bindingsFrom({settings:"Mod+V+B"});
  expect(b.splitRight).toBe("");
  expect(actionFor("Mod+V+B",{...b,splitRight:"Mod+B+V"},true)).toBe("settings");
});
test("last code skips inline spans and reads nested fences", () => {
  expect(lastCode("`hello`")).toBe("");
  expect(lastCode("```js\none\n```\n\n> ~~~ts\n> two\n> ~~~")).toBe("two");
});
test("composer protects drafts and the configured send key; menus yield bound arrows", () => {
  expect(recallLastPrompt(["first","second"],"")).toBe("second");
  expect(recallLastPrompt(["first"]," ")).toBeNull();
  const e = {key:"ArrowUp",code:"ArrowUp",altKey:true,ctrlKey:false,shiftKey:false,metaKey:false};
  expect(menuYieldsArrow(e,{})).toBe(false);
  expect(menuYieldsArrow(e,{prevRow:"Alt+ArrowUp"})).toBe(true);
  expect(menuYieldsArrow({...e,ctrlKey:true},{prevWorkspace:"Mod+Alt+ArrowUp"})).toBe(true);
  expect(enterPlan({running:false,combo:"Mod+Enter",scheduleCombo:"Mod+Enter",queueCombo:undefined,shift:false,isCommand:false,sendKey:"mod-enter"})).toBe("send");
});
