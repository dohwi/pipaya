import { COMBO } from "@shared/device-prefs";
import { marked } from "marked";
import { ACTIONS, canonCombo, fixedActionFor, isActionId, MAX_KEYS, type ActionId } from "./keys";
import { read, write } from "./persist";

export function lastCode(markdown: string) {
  let code = "";
  marked.walkTokens(marked.lexer(markdown), token => {
    if (token.type === "code" && token.text.trim()) code = token.text;
  });
  return code;
}

export function profile(value: unknown, modEnter: boolean): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const seen = new Set<string>();
  const out: Record<string, string> = {};
  for (const [id, combo] of Object.entries(value)) {
    if (!isActionId(id) || ACTIONS.find(a => a.id === id)?.fixed || typeof combo !== "string") return null;
    if (combo) {
      if (!COMBO.test(combo)) return null;
      const keys = combo.replace(/^(Mod\+)?(Alt\+)?(Shift\+)?/, "").split("+");
      if (keys.length > MAX_KEYS || keys.some(k => !/^(?:[A-Z0-9]|F(?:[1-9]|1\d|2[0-4])|Arrow(?:Left|Right|Up|Down)|Home|End|PageUp|PageDown|Tab|Space|Enter|Backspace|Delete|Insert|Backquote|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Comma|Period|Slash|Intl\w+|Numpad\w+)$/.test(k))) return null;
      if (fixedActionFor(combo) || (modEnter && combo === "Mod+Enter") || seen.has(canonCombo(combo))) return null;
      seen.add(canonCombo(combo));
    }
    out[id] = combo;
  }
  return Object.keys(out).length ? out : null;
}

type Usage = Partial<Record<ActionId, { count: number; time: number }>>;
export const usage = () => read<Usage>("pipaya.shortcutUsage", {}) ?? {};
export function remember(id: ActionId) {
  const stats = usage();
  stats[id] = { count: (stats[id]?.count ?? 0) + 1, time: Date.now() };
  write("pipaya.shortcutUsage", stats);
}
