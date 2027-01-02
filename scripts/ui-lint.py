#!/usr/bin/env python3
"""Static design lint for client styles (DESIGN.md). No server, no browser: run it before every UI commit.

  python3 scripts/ui-lint.py            # check client/src/**/*.svelte <style> and client/src/app.css
  python3 scripts/ui-lint.py --all      # also list the exceptions that carry a comment

Flags, unless the same line or the line above carries a /* comment */ that says why:
  toast     centred message lines in ToastStrip instead of a centred stack
  spacing   margin / padding / gap / inset values off the 4px scale (0, 1, 4, 8, 12, 16, 20, 24, … ; 1px hairlines allowed)
  em-space  margin / padding / gap in em (scales with the font: 0.85em of 15px = 12.75px)
  z-index   a raw number above 9 (use a --z-* token from app.css; 0-9 inside one component is fine)
  nudge     margin-left/right/top: -Npx used to centre or nudge (fix the box instead)
  hover     a :hover rule that only tints (background / border / color) outside @media (hover: hover): it sticks on touch
  radius    a literal px corner above 3 (use a --radius-* token, or calc() / min() of one, so an extension theme reaches it)
  glow      a box-shadow / drop-shadow with a blur and a colour from a token or color-mix (a decorative halo; grey
            elevation tokens like var(--shadow) and hard focus spreads `0 0 0 3px` pass)
  shadow    box-shadow: var(--shadow | --shadow-soft | --shadow-sm | --shadow-up) or a literal elevation: hybrid zero-shadow, the only
            elevation is var(--shadow-overlay) on a light non-modal overlay (a hairline `inset 0 0 0 1px` ring is not elevation)
  quiet-ui  neutral routine feedback and controls
  working   activity uses blue, except for thinking-level borders; neither follows the device accent
  activity  working status stays blue regardless of the device accent
  info-ring an information or primary outline used as selection or focus instead of a neutral control state
  halo      a focus halo `0 0 0 Npx var(--accent-soft | --danger-soft)`: focus is `outline: 2px solid` (offset -1px on bordered fields)
  disabled  `opacity` in a :disabled / .disabled rule (blanket fade): use --disabled-bg / --disabled-border / --disabled-fg
  motion    --ease-spring, a `shake` / `ping` keyframe, or box-shadow in a transition (use --motion-* tokens)
  press     a scoped touch-press selector that Svelte prunes (use :global([data-touch-press]))
  tooltip   a native title on an HTML control (use data-tip and keep the accessible name)
  token     `var(--name)` whose custom property is never defined anywhere in `client/src` (even with a fallback, unless commented)
  hangul    UI, input and code must share the Korean fallback stack after their primary face
  grip      window splitter grips must use the shared responsive length
  paneframe split panes reserve a neutral focus border; the header shows live activity and unread completion
  noticefit  stacked chat recovery actions use the shared Notice layout and their available width
  workdir   distinguish working folder changes from tool rows even when paths wrap
  rowfit    session branch / parent label shrink together; preserve sidebar depth; work-status logos span both lines
  draftfit  share the action gap except beside the compact model label; Mic replaces folded Send
  footerfit center the footer group by default; empty metrics must not push the button to the edge
  viewport  raw `100vw`, `100vh`, or `NNdvh` outside `app.css`; raw `vw` on drawers and Settings: use `var(--vw)` / `var(--dvh)` so `--ui-zoom` scales it
  sheet     hand-made mobile bottom sheet (`position: fixed` + `bottom: 0` inside `@media (max-width: 640px)`) without `Modal` / `data-sheet-root` / `sheetPull`
  picker    the picker list uses verticalFade inside its own .vfade host, separate from the search and footer.
            Model options and short scale questions share the Segmented scale control.
  scope     scoped management lists share the initial Project / Global selection rule
  detail    list details share one Back arrow and a detail title via ListBack.
  opener    keep leading artwork inside the single detail button, switches outside.
  facts     outline badges side by side: use InlineFacts instead of boxing each detail.
  chip      markup `class="chip …"`: a hand-made state pill (use Badge; a toggle is a Switch, one-of-N a Segmented).
            Allowed when the element carries `data-lint-ok` or the line holds a <!-- comment --> saying why
Exit code 1 when something is flagged.
"""
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = ROOT / "client/src"
QUIET_UI = {
    "VoiceRecording.svelte", "VoiceInput.svelte", "StatusLine.svelte", "ToastStrip.svelte",
    "ReadonlyPane.svelte", "QuestionReply.svelte", "BtwPopover.svelte", "ExtensionRow.svelte",
    "SlotWaitNotice.svelte", "RunningUnder.svelte", "AcpPlan.svelte",
}
SPACE = re.compile(r"(?<![-\w])(margin|padding|gap|row-gap|column-gap|inset|top|right|bottom|left)(-(?:top|right|bottom|left|inline|block)(?:-start|-end)?)?\s*:\s*([^;{}]+);")
Z = re.compile(r"(?<![-\w])z-index\s*:\s*(-?\d+)")
RADIUS = re.compile(r"(?<![-\w])border(?:-(?:top|bottom|start|end)-(?:left|right|start|end))?-radius\s*:\s*([^;{}]+);")
PX = re.compile(r"(-?\d*\.?\d+)px")
EM = re.compile(r"(-?\d*\.?\d+)em\b")
# the PinMark hosts (PinMark.svelte's :where list): a rule reaching every svg inside them also hits the mark's own pin
PIN_HOSTS = ("lead", "dicon", "ico", "agent", "grprail", "fico", "rail-mark")
PINHOST = re.compile(r"\.(" + "|".join(PIN_HOSTS) + r")\s+(?::global\()?svg\b")
# properties a hover may change and still be "only a tint"; anything else (opacity, display, transform) reveals or moves something
# a blurred coloured shadow: `0 0 <blur>px …` (any blur > 0 with a 0 offset) in a colour, not an elevation token
GLOW = re.compile(r"^0(?:px)?\s+0(?:px)?\s+([1-9]\d*(?:\.\d+)?)px\b.*(?:var\(--(?!shadow)|color-mix|#|rgb)")


def layers(value: str):
    """The comma-separated layers of a shadow, not split inside color-mix( … , … )."""
    out, depth, cur = [], 0, ""
    for c in value:
        depth += (c == "(") - (c == ")")
        if c == "," and depth == 0:
            out.append(cur.strip())
            cur = ""
        else:
            cur += c
    return out + [cur.strip()]
ELEVATION = re.compile(r"var\(--shadow(?:-soft|-sm|-up)?\)|^0(?:px)?\s+[1-9]\d*(?:px)?\s+[1-9]\d*px")
HALO = re.compile(r"0(?:px)?\s+0(?:px)?\s+(?:0(?:px)?\s+)?[1-9]\d*px\s+var\(--(?:accent|danger)-soft\)")
GLOW_FILTER = re.compile(r"drop-shadow\(")
# a hand-made pill in markup (the global .chip): states are a Badge, toggles a Switch
CHIP = re.compile(r'class="(?:[^"]*\s)?chip(?:\s[^"]*)?"')
# the model button's level / speed labels: part of a control (they size with the trigger and shrink in a narrow pane), not a state badge
CHIP_OK = {"client/src/components/models/ModelField.svelte"}
TINT = re.compile(r"^(background(-color|-image)?|color|border(-\w+)?-color|box-shadow|text-decoration(-\w+)?|outline(-color)?|filter|stroke|fill|--[\w-]+)$")
VAR_USE = re.compile(r"var\(\s*(--[a-zA-Z0-9_-]+)\s*(,)?")
RAW_VP = re.compile(r"(?<![-\w])(?:100v[wh]|\d+(?:\.\d+)?dvh)\b")
TPL_Z = re.compile(r"style:z-index\s*=\s*(?:\{\s*([0-9]+)\b|['\"]([0-9]+)['\"])")
TS_Z = re.compile(r"\bzIndex\s*:\s*['\"]?([0-9]+)['\"]?")


def collect_defined_tokens() -> set[str]:
    """Every CSS custom property defined in client/src styles, Svelte `style:--x=`, or TS `setProperty('--x', …)`."""
    defined: set[str] = set()
    for p in list(SRC.rglob("*.css")) + list(SRC.rglob("*.svelte")) + list(SRC.rglob("*.ts")):
        txt = p.read_text(encoding="utf-8", errors="ignore")
        for m in re.finditer(r"(--[a-zA-Z0-9_-]+)\s*:", txt):
            defined.add(m.group(1))
        for m in re.finditer(r"setProperty\(\s*['\"](--[a-zA-Z0-9_-]+)['\"]", txt):
            defined.add(m.group(1))
        for m in re.finditer(r"style:(--[a-zA-Z0-9_-]+)=", txt):
            defined.add(m.group(1))
    return defined


def bare_hovers(css: str):
    """(line index, selector) of every :hover rule that only tints and is not inside @media (hover: hover)."""
    css_nc = re.sub(r"/\*.*?\*/", lambda m: re.sub(r"[^\n]", " ", m.group(0)), css, flags=re.S)
    stack, start = [], 0
    for j, c in enumerate(css_nc):
        if c == "{":
            stack.append((css_nc[start:j].strip(), j))
            start = j + 1
        elif c == "}":
            if not stack:
                start = j + 1
                continue
            sel, at = stack.pop()
            start = j + 1
            if sel.startswith("@") or ":hover" not in sel:
                continue
            if any(s.startswith("@media") and re.search(r"hover:\s*hover", s) for s, _ in stack):
                continue
            props = [p.split(":", 1)[0].strip() for p in css_nc[at + 1 : j].split(";") if ":" in p]
            if props and all(TINT.match(p) for p in props):
                yield css_nc[:at].count("\n"), " ".join(sel.split())


def style_blocks(path: pathlib.Path):
    text = path.read_text(encoding="utf-8")
    if path.suffix == ".css":
        yield 0, text
        return
    for m in re.finditer(r"<style[^>]*>(.*?)</style>", text, re.S):
        yield text[: m.start(1)].count("\n"), m.group(1)


def commented(lines, i):
    """A comment on the line, or in the same rule just above it (up to 4 lines back, not past the previous rule's end)."""
    if "/*" in lines[i]:
        return True
    for j in range(i - 1, max(-1, i - 5), -1):
        s = lines[j]
        if "*/" in s or "/*" in s:
            return True
        if "}" in s:
            return False
    return False


def on_scale(v: float) -> bool:
    v = abs(v)
    return v in (0, 1) or (v.is_integer() and v % 4 == 0)


def main():
    show_all = "--all" in sys.argv
    files = sorted(SRC.rglob("*.svelte")) + [SRC / "app.css"]
    defined_tokens = collect_defined_tokens()
    hits, allowed = [], []
    footer = SRC / "lib/footer-prefs.ts"
    if not re.search(r'DEFAULT_FOOTER[^=]*=\s*\{[^}]*\balign:\s*"center"', footer.read_text(encoding="utf-8")):
        hits.append((str(footer.relative_to(ROOT)), "footerfit", "Center readings and More together by default"))
    app_css = (SRC / "app.css").read_text(encoding="utf-8")
    if not re.search(r"\.glow-working\s*\{[^{}]*--glow:\s*var\(--lv,\s*var\(--working\)\)", app_css):
        hits.append(("client/src/app.css", "working", "Tint working borders with --lv, falling back to --working"))
    for block in re.findall(r'\[data-accent-color[^{}]*\{([^{}]*)\}', app_css):
        if re.search(r"--info(?:-soft)?\s*:", block):
            hits.append(("client/src/app.css", "activity", "Change --primary, not working status blue"))
    for token in ("--font", "--font-input", "--mono"):
        if not re.search(rf"^\s*{token}:\s*[^,;]+,\s*var\(--font-ko\)", app_css, re.M):
            hits.append((f"client/src/app.css ({token})", "hangul", "Use var(--font-ko) after the primary face"))
    for f in files:
        has_pin = "pinmark" in f.read_text(encoding="utf-8").lower()
        for offset, css in style_blocks(f):
            if f.name == "ToastStrip.svelte" and re.search(r"\.msg\b[^{}]*\{[^{}]*text-align\s*:\s*center\b", css):
                hits.append((str(f.relative_to(ROOT)), "toast", "Centre the stack, not message text"))
            lines = css.split("\n")
            for i, line in enumerate(lines):
                where = f"{f.relative_to(ROOT)}:{offset + i + 1}"
                ok = commented(lines, i)
                for m in SPACE.finditer(line):
                    prop, val = m.group(1) + (m.group(2) or ""), m.group(3)
                    if prop in ("top", "right", "bottom", "left", "inset") and "%" in val:
                        continue
                    pos = prop in ("top", "right", "bottom", "left") or prop.startswith("inset")
                    if "calc(" not in val and "var(" not in val:
                        bad = [float(x) for x in PX.findall(val) if not on_scale(float(x))]
                        if bad and not pos:
                            (allowed if ok else hits).append((where, "spacing", f"{prop}: {val.strip()}"))
                        if prop.startswith("margin") and any(float(x) < -1 for x in PX.findall(val)) and not ok:
                            hits.append((where, "nudge", f"{prop}: {val.strip()}"))
                    if not pos and EM.search(val) and "calc(" not in val:
                        (allowed if ok else hits).append((where, "em-space", f"{prop}: {val.strip()}"))
                if has_pin and PINHOST.search(line.split("/*")[0]):
                    hits.append((where, "pinhost", line.strip()))
                for m in RADIUS.finditer(line):
                    if "var(" not in m.group(1) and any(float(x) > 3 for x in PX.findall(m.group(1))):
                        (allowed if ok else hits).append((where, "radius", f"border-radius: {m.group(1).strip()}"))
                for m in Z.finditer(line):
                    if abs(int(m.group(1))) > 9:
                        (allowed if ok else hits).append((where, "z-index", line.strip()))
            nc = re.sub(r"/\*.*?\*/", lambda m: re.sub(r"[^\n]", " ", m.group(0)), css, flags=re.S)
            for m in re.finditer(r'''(?:\.(?:[\w-]+-)?working\b|\[data-activity=["']working["']\])[^{}]*\{([^{}]*)\}''', nc):
                if re.search(r"var\(--(?:info|accent|primary)(?:-soft)?\)", m[1]):
                    line_no = offset + nc[:m.start()].count("\n") + 1
                    hits.append((f"{f.relative_to(ROOT)}:{line_no}", "working", "Use --working, not the device accent"))
            # Blocking dialogs share the global scrim, including its reduced-transparency fallback.
            if f.suffix == ".svelte" and re.search(r"\bbackdrop-filter\s*:\s*blur\(", nc) and f.name != "Lightbox.svelte":
                hits.append((str(f.relative_to(ROOT)), "backdrop", "use the shared .modal-scrim for blocking dialogs"))
            if f.name in {"App.svelte", "WorkspaceFileTree.svelte", "ExtensionDock.svelte", "GroupView.svelte"}:
                for m in re.finditer(r"\.(grip|edge|div\.row|div\.col)::before\s*\{([^{}]*)\}", nc):
                    axis = "width" if m[1] == "div.col" else "height"
                    if re.search(rf"\b{axis}\s*:", m[2]) and "var(--split-grip-length)" not in m[2]:
                        hits.append((str(f.relative_to(ROOT)), "grip", f"Use --split-grip-length for {m[1]} {axis}"))
            if f.name == "Pane.svelte":
                if not re.search(r"\.pane\.grouped\s*\{[^{}]*\bborder:\s*1px solid\b", nc) or not re.search(
                    r"\.pane\.focused\s*\{[^{}]*\bborder-color:\s*var\(--accent-hover\)", nc
                ):
                    hits.append((str(f.relative_to(ROOT)), "paneframe", "Keep split frames at 1px with neutral focus above activity"))
                if re.search(r'\.pane\.focused\s+\.bar\s*\{[^{}]*var\(--ok(?:-soft)?\)', nc):
                    hits.append((str(f.relative_to(ROOT)), "paneframe", "Only unread completion, never focus, gives the header its success tint"))
                for state, tone in (("working", "working"), ("asking", "warn"), ("done", "ok"), ("failed", "danger")):
                    header = rf'\[data-activity="{state}"\]\s+\.bar\s*\{{[^{{}}]*background:\s*var\(--{tone}-soft\)'
                    if not re.search(header, nc):
                        hits.append((str(f.relative_to(ROOT)), "paneframe", f"Keep --{tone}-soft on the {state} header regardless of focus"))
            if f.name in {"AssistantMessage.svelte", "MessageList.svelte"}:
                row = "interrupt" if f.name == "AssistantMessage.svelte" else "notice-row"
                if not re.search(rf"\.{row}\s*\{{[^{{}}]*container:\s*notice-actions\s*/\s*inline-size", nc):
                    hits.append((str(f.relative_to(ROOT)), "noticefit", f"Use the shared notice-actions container on .{row}"))
            if f.name == "MessageList.svelte":
                marker = re.search(r"\.change-summary\s*\{([^{}]+)\}", nc)
                if not marker or not all(rule in marker[1] for rule in ("flex-wrap: wrap", "padding: 4px 8px")):
                    hits.append((str(f.relative_to(ROOT)), "workdir", "Keep transcript changes compact with room to wrap"))
                for kind, tone in (("workdir", "info-soft"), ("settings", "bg-hover")):
                    if not re.search(rf"\.{kind}\s+\.change-summary\s*\{{[^{{}}]*background:[^;{{}}]*var\(--{tone}\)", nc):
                        hits.append((str(f.relative_to(ROOT)), "workdir", f"Keep {kind} markers on their --{tone} surface"))
                narrow = re.search(r"@container\s+folder-change\b[^{}]*\{((?:[^{}]|\{[^{}]*\})*)\}", nc)
                if not narrow or not re.search(r"\.change-summary\s*\{[^{}]*flex-direction:\s*column", narrow[1]):
                    hits.append((str(f.relative_to(ROOT)), "workdir", "Stack paths below the action at narrow chat widths"))
            if f.name in QUIET_UI:
                for selector, rule in re.findall(r"([^{}]+)\{([^{}]*)\}", nc):
                    if re.search(r"var\(--primary(?:-[a-z]+)?\)", rule) and not (
                        (f.name == "VoiceRecording.svelte" and selector.strip().startswith(".done")) or
                        (f.name == "QuestionReply.svelte" and selector.strip().startswith(".go"))
                    ):
                        hits.append((str(f.relative_to(ROOT)), "quiet-ui", "Reserve primary for the main action"))
            if f.name == "StatusItem.svelte":
                base = re.search(r"\.b\s*\{([^{}]+)\}", nc)
                if not base or not all(rule in base[1] for rule in ("padding: 4px 8px", "background: var(--bg-group)", "border-radius:")):
                    hits.append((str(f.relative_to(ROOT)), "footerfit", "Group each metric on a padded badge even before hover"))
            if f.name == "StatusLine.svelte" and re.search(r'\[data-align[^]]*\]\s+\.metrics:not\(:has\(', nc):
                hits.append((str(f.relative_to(ROOT)), "footerfit", "Collapse empty metrics independently of footer alignment"))
            if f.name == "Composer.svelte":
                if not re.search(r"\.tools,\s*\.send-slot,\s*\.end-actions\s*\{[^{}]*\bgap:\s*var\(--composer-action-gap\)", nc):
                    hits.append((str(f.relative_to(ROOT)), "draftfit", "Match the standalone action gaps on both sides"))
                if not re.search(r"\.tools\.compact-tools\s*\{[^{}]*\bgap:\s*4px;", nc):
                    hits.append((str(f.relative_to(ROOT)), "draftfit", "Keep Attach 4px from the adjacent model picker"))
                for m in re.finditer(r"\.slot\.folded[^{}]*\.voice\)\s*\{([^{}]*)\}", nc):
                    if not re.search(r"translate:\s*calc\(100%\s*\+\s*var\(--composer-action-gap\)\)", m[1]):
                        hits.append((str(f.relative_to(ROOT)), "draftfit", "Move Mic across its full gap into folded Send"))
            if f.name == "SendControls.svelte":
                for m in re.finditer(r"\.slot\.folded\s*\{([^{}]*)\}", nc):
                    if re.search(r"\b(?:display|position|(?:min-|max-)?(?:width|inline-size)|flex(?:-basis)?|padding[\w-]*|margin[\w-]*)\s*:", m[1]):
                        line_no = offset + nc[:m.start()].count("\n") + 1
                        hits.append((f"{f.relative_to(ROOT)}:{line_no}", "draftfit", "Fade Send without resizing its slot"))
            if f.name == "Palette.svelte":
                logo = re.search(r"\.task\s+\.hit\s*>\s*:global\(\.agent\)\s*\{([^}]*)\}", nc)
                if not logo or not re.search(r"grid-(?:area:\s*1\s*/\s*1\s*/\s*3\s*/\s*2|row:\s*1\s*/\s*3)\s*;", logo[1]):
                    hits.append((str(f.relative_to(ROOT)), "rowfit", "Center each work-status logo across the title and metadata rows"))
            if f.name in {"DirBlock.svelte", "ProjectBlock.svelte"}:
                # One inset for the child heading and its whole list, never one per path component.
                if f.name == "DirBlock.svelte" and not re.search(r"\.dirblock:not\(:last-child\)\s*>\s*\.fold\s*\{[^{}]*padding-bottom:\s*4px\s*;", nc):
                    hits.append((str(f.relative_to(ROOT)), "rowfit", "Separate an open folder from its next sibling inside the fold"))
                if f.name == "DirBlock.svelte" and not re.search(r"\.relative\s+\.leaf\s*\{[^{}]*flex-shrink:\s*0\s*;", nc):
                    hits.append((str(f.relative_to(ROOT)), "rowfit", "Shorten the parent path before the folder name"))
                if f.name == "DirBlock.svelte" and not re.search(r"\.dirblock\.subhead\s*\{[^{}]*margin-left:\s*20px\s*;", nc):
                    hits.append((str(f.relative_to(ROOT)), "rowfit", "Inset the entire child folder by one 20px step"))
                if re.search(r"(?:\.dirblock|\.projdirs|\.single-tabs|\.fold)\s*\{[^{}]*(?:margin|padding)-(?:left|inline-start)\s*:\s*(?!0\s*;)[^;]+;", nc):
                    hits.append((str(f.relative_to(ROOT)), "rowfit", "Do not indent the tab list again inside a child folder"))
            if f.name == "ServerBlock.svelte":
                if re.search(r"\.srv\.band\s*\{[^{}]*(?:background|border|border-radius)\s*:", nc):
                    hits.append((str(f.relative_to(ROOT)), "rowfit", "Separate servers without enclosing each in a card"))
                if not re.search(r"\.srvhead\s*\{[^{}]*position:\s*sticky\s*;", nc):
                    hits.append((str(f.relative_to(ROOT)), "rowfit", "Keep the server heading pinned above its tree"))
            if f.name == "Sidebar.svelte":
                if not re.search(r"\.list\s*\{[^{}]*scrollbar-width:\s*none\s*;", nc) or not re.search(r"\.scroll-thumb\s*\{", nc):
                    hits.append((str(f.relative_to(ROOT)), "rowfit", "Overlay the mouse scrollbar so sticky headers reach the sidebar edge"))
                if not re.search(r"\.trunk\)\s*\{[^{}]*left:\s*31px;[^{}]*border-left:\s*1px solid", nc):
                    hits.append((str(f.relative_to(ROOT)), "rowfit", "Start folder guides under the folder icon, not the chevron"))
                if not re.search(r"\.fold > \.item > \.selection::before\)\s*\{[^{}]*bottom:\s*50%;[^{}]*width:\s*8px;[^{}]*border-bottom-left-radius:", nc):
                    hits.append((str(f.relative_to(ROOT)), "rowfit", "Curve each direct tab branch to its row centre, 4px before the icon"))
                if not re.search(r"\.fold > \.item\.active > \.selection::before\)\s*\{[^{}]*width:\s*4px;", nc):
                    hits.append((str(f.relative_to(ROOT)), "rowfit", "Retract only the selected folder branch to 4px, clear of the fill"))
                if ".fold > .item:has(+ .item) > .selection::after" not in nc:
                    hits.append((str(f.relative_to(ROOT)), "rowfit", "End direct tab guides at the elbow before a split or peer group"))
                # Project headers expose the same creation action as folder rows, even with one child.
                if not re.search(r"\.dir\b[^{}]*\[data-hovered\][^{}]*\.dirnew\b[^{}]*\{[^{}]*opacity:\s*1\s*;", nc):
                    hits.append((str(f.relative_to(ROOT)), "rowfit", "Reveal folder and project actions on header hover"))
                if re.search(r"\.list:not\(\[data-indicator-ready\]\)[^{}]*\.item\.active\s*[,)]", nc):
                    hits.append((str(f.relative_to(ROOT)), "rowfit", "Keep the tab selection clear of the tree gutter during folder reflow"))
                # Compact drawers can trim gutters, never move individual tab columns.
                for m in re.finditer(r"@container\s+sidebar-list\b[^{}]*\{((?:[^{}]|\{[^{}]*\})*)\}", nc):
                    if re.search(r"--project-step\s*:|(?:\.(?:item|branch|grprail|gfold|tree-path)\b)[^{}]*\{[^{}]*(?:left|padding-inline-start|margin-inline-start)\s*:", m[1]):
                        hits.append((str(f.relative_to(ROOT)), "rowfit", "Keep sidebar rows on the same grid at every zoom"))
            if f.name == "SessionRow.svelte":
                for m in re.finditer(r"\.workdir\s*\{([^{}]*)\}", nc):
                    if re.search(r"(?:^|;)\s*(?:min-)?width\s*:", m[1]):
                        hits.append((str(f.relative_to(ROOT)), "rowfit", "Use the shared status column for the working folder mark"))
                for m in re.finditer(r"\.from(?:\.place)?\s*\{([^{}]*)\}", nc):
                    if re.search(r"\b(?:flex-shrink\s*:\s*0|flex\s*:\s*(?:none|\d+\s+0))\b", m[1]):
                        line_no = offset + nc[:m.start()].count("\n") + 1
                        hits.append((f"{f.relative_to(ROOT)}:{line_no}", "rowfit", "Let branch and parent labels shrink"))
            for i, line in enumerate(nc.split("\n")):
                where = f"{f.relative_to(ROOT)}:{offset + i + 1}"
                if re.search(r"\boutline(?:-color)?\s*:[^;{}]*var\(--(?:info|primary)\)", line) and not re.search(r"\boutline\s*:[^;{}]*\bdashed\b[^;{}]*var\(--(?:info|primary)\)", line):
                    hits.append((where, "info-ring", "Use a neutral control outline; reserve dashed primary outlines for drop targets"))
                if f.name in QUIET_UI and re.search(r"var\(--info(?:-soft)?\)", line):
                    hits.append((where, "quiet-ui", "Keep routine feedback and controls neutral"))
                for m in VAR_USE.finditer(line):
                    if m.group(1) not in defined_tokens:
                        (allowed if commented(lines, i) else hits).append((where, "token", f"undefined var({m.group(1)})"))
                if f.name in {"App.svelte", "Settings.svelte", "WorkspaceFileTree.svelte"}:
                    if re.search(r"\b(?:min-|max-)?width\s*:[^;{}]*?\b(?:[1-9]\d?(?:\.\d+)?)vw\b", line):
                        hits.append((where, "viewport", "Size panels with --vw, not a second CSS zoom"))
                if f != SRC / "app.css":
                    for m in RAW_VP.finditer(line):
                        (allowed if commented(lines, i) else hits).append((where, "viewport", f"raw {m.group(0)} (use --vw / --dvh)"))
            if f.suffix == ".svelte":
                raw_text = f.read_text(encoding="utf-8")
                uses_sheet_infra = f.name == "Modal.svelte" or any(k in raw_text for k in ("data-sheet-root", "sheetPull"))
                if not uses_sheet_infra:
                    for m in re.finditer(r"@media\s*\(\s*max-width\s*:\s*640px\s*\)\s*\{", nc):
                        depth, pos = 1, m.end()
                        while pos < len(nc) and depth > 0:
                            if nc[pos] == "{":
                                depth += 1
                            elif nc[pos] == "}":
                                depth -= 1
                            pos += 1
                        block = nc[m.end() : pos - 1]
                        for rm in re.finditer(r"([^{}]+)\{([^{}]*)\}", block):
                            body = rm.group(2)
                            is_bottom_sheet = (
                                re.search(r"position\s*:\s*fixed\b", body)
                                and re.search(r"(?<![-\w])bottom\s*:\s*0(?:px)?\b", body)
                                and not re.search(r"(?<![-\w])top\s*:\s*0(?:px)?\b", body)
                            )
                            if is_bottom_sheet:
                                i = nc[: m.end() + rm.start(1)].count("\n")
                                (allowed if commented(lines, i) else hits).append((f"{f.relative_to(ROOT)}:{offset + i + 1}", "sheet", f"hand-made mobile bottom sheet: {' '.join(rm.group(1).split())[:60]}"))
            for m in re.finditer(r"(?<![-\w])box-shadow\s*:([^;{}]+);", nc):
                i = nc[: m.start()].count("\n")
                if any(GLOW.search(x) for x in layers(" ".join(m.group(1).split()))):
                    (allowed if commented(lines, i) else hits).append((f"{f.relative_to(ROOT)}:{offset + i + 1}", "glow", " ".join(m.group(0).split())[:90]))
            for m in re.finditer(r"(?<![-\w])box-shadow\s*:([^;{}]+);", nc):
                i = nc[: m.start()].count("\n")
                val = " ".join(m.group(1).split())
                where = f"{f.relative_to(ROOT)}:{offset + i + 1}"
                if HALO.search(val):
                    (allowed if commented(lines, i) else hits).append((where, "halo", val[:90]))
                elif any(ELEVATION.search(x) for x in layers(val)) and "--shadow-overlay" not in val:
                    (allowed if commented(lines, i) else hits).append((where, "shadow", val[:90]))
            for m in re.finditer(r"(?<![-\w])transition\s*:[^;{}]*box-shadow[^;{}]*;", nc):
                i = nc[: m.start()].count("\n")
                (allowed if commented(lines, i) else hits).append((f"{f.relative_to(ROOT)}:{offset + i + 1}", "motion", "transition: … box-shadow"))
            for m in re.finditer(r"--ease-spring|@keyframes\s+(?:shake|[\w-]*ping)\b", nc):
                i = nc[: m.start()].count("\n")
                (allowed if commented(lines, i) else hits).append((f"{f.relative_to(ROOT)}:{offset + i + 1}", "motion", m.group(0)))
            for m in re.finditer(r"([^{}]+)\{([^{}]*)\}", nc):
                if re.search(r":disabled|\.disabled\b", m.group(1)) and re.search(r"(?<![-\w])opacity\s*:\s*(?!0\s*(?:;|$))\S", m.group(2)):
                    i = nc[: m.start(2)].count("\n")
                    (allowed if commented(lines, i) else hits).append((f"{f.relative_to(ROOT)}:{offset + i + 1}", "disabled", " ".join(m.group(1).split())[:90]))
            for m in GLOW_FILTER.finditer(nc):
                i = nc[: m.start()].count("\n")
                (allowed if commented(lines, i) else hits).append((f"{f.relative_to(ROOT)}:{offset + i + 1}", "glow", lines[i].strip()[:90]))
            # Svelte otherwise prunes the attribute installed by touch-press.ts, leaving only mouse feedback.
            if f.suffix == ".svelte":
                for m in re.finditer(r"\[data-touch-press\]", nc):
                    i = nc[:m.start()].count("\n")
                    prefix = nc[nc.rfind("{", 0, m.start()) + 1:m.start()].rpartition(":global(")
                    if not prefix[1] or prefix[2].count(")") > prefix[2].count("("):
                        hits.append((f"{f.relative_to(ROOT)}:{offset + i + 1}", "press", "Use :global([data-touch-press])"))
            for i, sel in bare_hovers(css):
                (allowed if commented(lines, i) else hits).append((f"{f.relative_to(ROOT)}:{offset + i + 1}", "hover", sel[:90]))
    for f in files:
        if f.suffix != ".svelte":
            continue
        if f.name in ("SessionRow.svelte", "TabBar.svelte"):
            if not re.search(r"<AgentBadge\b[^>]*\bselected=", f.read_text(encoding="utf-8")):
                hits.append((str(f.relative_to(ROOT)), "rowfit", "Keep the selected conversation's agent logo visible"))
        if f.name in ("AssistantMessage.svelte", "UserMessage.svelte", "BtwPopover.svelte"):
            source = f.read_text()
            group = {"AssistantMessage.svelte": "acts", "UserMessage.svelte": "actions", "BtwPopover.svelte": "btw-actions"}[f.name]
            local_gap = re.search(rf'\.{group}\s*\{{[^{{}}]*\bgap:', source)
            override = re.search(r'\.iconbtn[^{}]*\{[^{}]*(?:margin-(?:inline|left|right):\s*-|(?:width|height):\s*44px)', source)
            if f'class="{group} chat-actions"' not in source or local_gap or override:
                hits.append((str(f.relative_to(ROOT)), "chat-actions", "Use adjacent sm buttons without local pitch overrides"))
        if f.name == "Segmented.svelte":
            # Inactive or unavailable speed choices must not look selected.
            for selector in re.findall(r'\.seg\.scale[^{}]*?\[data-tone="(?:text-dim|info|primary|ok|warn)"\][^{}]*?(?=\{)', f.read_text()):
                if '.on' not in selector or ':not(:disabled)' not in selector:
                    hits.append((str(f.relative_to(ROOT)), "picker", "Colour only enabled, selected speed choices"))
        text = re.sub(r"<style[^>]*>.*?</style>", lambda m: "\n" * m.group(0).count("\n"), f.read_text(encoding="utf-8"), flags=re.S)
        if re.search(r"\blabel:\s*(\w+),\s*level:\s*\1\b", text):
            hits.append((str(f.relative_to(ROOT)), "picker", "Use thinkingLabel for reasoning options, not the raw level ID"))
        for tag in re.finditer(r"<[a-z][\w-]*\s+(?:=>|[^>])*>", text):
            if not tag[0].startswith("<iframe ") and re.search(r"\s(?:title=|\{title\})", tag[0]):
                line = text.count("\n", 0, tag.start()) + 1
                hits.append((f"{f.relative_to(ROOT)}:{line}", "tooltip", "Use data-tip, not native title, on HTML controls"))
        if f.name in ("ModelPickerModal.svelte", "TierOptions.svelte", "AcpModelSheet.svelte", "ModelPage.svelte", "QuestionReply.svelte"):
            markup = re.sub(r'<!--.*?-->', '', text, flags=re.S)
            if not re.search(r"<Segmented\s+[^>]*?\bscale\b", markup) or "<Ladder" in markup:
                hits.append((str(f.relative_to(ROOT)), "picker", "Use Segmented scale for model choices and ordered answers"))
        if f.name == "ModelPickerModal.svelte":
            rows = re.findall(r"\.model-rows\s*\{([^}]*)\}", f.read_text(encoding="utf-8"))
            if 'min(var(--modal-w-l), 560px)' not in text or len(rows) != 1 or "flex-direction: column;" not in rows[0]:
                hits.append((str(f.relative_to(ROOT)), "picker", "Keep the model picker compact with one model per row"))
        if f.name == "ModelPickerModal.svelte" and re.search(r"(?<![-\w])height:\s*[^;]*(?:--sheet-max|--modal-max-h)", text):
            hits.append((str(f.relative_to(ROOT)), "picker", "Fit the model list up to the shared height cap"))
        if f.name in {"Select.svelte", "PickerOption.svelte", "Palette.svelte", "ExtensionDialog.svelte", "QuestionReply.svelte"}:
            if "choice-inset" not in text:
                hits.append((str(f.relative_to(ROOT)), "picker", "Mark the current single choice with the shared inset fill"))
            if f.name in {"Select.svelte", "PickerOption.svelte", "Palette.svelte"} and re.search(r'<Icon\s+name="check"', text):
                hits.append((str(f.relative_to(ROOT)), "picker", "Do not reserve a check column for the current choice"))
        if f.name == "QuestionReply.svelte":
            answer = re.search(r"\.btn\.opt\.choice-inset\)\s*\{([^}]+)", f.read_text(encoding="utf-8"))
            if not answer or "border-color: transparent" not in answer[1] or re.search(r"(?:^|;)\s*(?:color|background(?:-color)?|box-shadow)\s*:", answer[1]):
                hits.append((str(f.relative_to(ROOT)), "picker", "Keep the shared neutral inset for single answers"))
        if f.name == "ModelField.svelte":
            level = re.search(r'<Select\s+[^>]*\banchor=\{quick\?\.el', text)
            if level and not re.search(r'\bcenterMenu\b', level[0]):
                hits.append((str(f.relative_to(ROOT)), "picker", "Center the reasoning menu on its tag"))
        if f.name == "Settings.svelte" and "serverPicker" in text:
            scope = re.search(r'<Select\s+[^>]*\boptions=\{serverOptions\}', text)
            if scope and not all(re.search(rf'\b{prop}\b', scope[0]) for prop in ("centered", "centerMenu")):
                hits.append((str(f.relative_to(ROOT)), "picker", "Center the settings server selector and its menu together"))
        if f.name == "StatusCard.svelte" and not re.search(r"<Modal\s+(?=[^>]*\bsheet=\{false\})(?=[^>]*\bkeepCentred(?=[\s>]))", text):
            hits.append((str(f.relative_to(ROOT)), "sheet", "Keep status cards centered as their steps change height"))
        if f.name == "ConfirmDialog.svelte" and not re.search(r"\bsheet\s*=\s*false\b", text):
            hits.append((str(f.relative_to(ROOT)), "sheet", "Keep confirmations centered by default"))
        if f.name == "ConfirmDialog.svelte":
            for spacer in re.findall(r'<span\b[^>]*class="spacer"[^>]*>', text):
                if 'aria-hidden="true"' not in spacer:
                    hits.append((str(f.relative_to(ROOT)), "dialog", "Hide alternate sizing text from the accessible name"))
        if f.name == "FileChip.svelte":
            if not re.search(r'\.meta\s*\{[^}]*white-space:\s*nowrap', f.read_text(encoding="utf-8")) or not re.search(r'<span class="suffix">\{suffix\}</span>', text):
                hits.append((str(f.relative_to(ROOT)), "chip", "Keep the file suffix in its own box and both metadata rows unwrapped"))
        if f.name == "PickerModal.svelte" and not re.search(r"<Modal\s+[^>]*\broomy\b", text):
            hits.append((str(f.relative_to(ROOT)), "sheet", "Use the shared roomy sheet for searchable lists"))
        if f.name == "PickerModal.svelte":
            markup = re.sub(r'<!--.*?-->', '', text, flags=re.S)
            scroller = re.search(r'<div\b[^>]*class="[^"]*\bvfade\b[^"]*"[^>]*>\s*(<div\b[^>]*class="pk-list"[^>]*>)', markup)
            if not scroller or 'use:verticalFade' not in scroller[1]:
                hits.append((str(f.relative_to(ROOT)), "picker", "Fade the scrolling picker list inside a dedicated .vfade host"))
        if f.name in ("SubagentsPanel.svelte", "TemplatesPanel.svelte") and not re.search(r"^\s*\w+\s*\?\?=\s*initialListScope\s*\(", text, re.M):
            hits.append((str(f.relative_to(ROOT)), "scope", "Use initialListScope on first load, counting all rows"))
        if "<ListBack" in text:
            for back in re.finditer(r"<ListBack\b((?:=>|[^>])*)>", text):
                if not re.search(r"\btitle=", back[1]):
                    hits.append((str(f.relative_to(ROOT)), "detail", "Give ListBack the detail title, not a separate list label"))
            if re.search(r'<(?:IconButton|Icon)\b[^>]*(?:icon|name)="chevron-left"', text):
                hits.append((str(f.relative_to(ROOT)), "detail", "Keep the only Back arrow in ListBack"))
        if f.name in ("ListItem.svelte", "ExtensionRow.svelte"):
            opener = re.search(r'<button\b[^>]*class="expand\b[^>]*>(.*?)</button>', text, re.S)
            lead = "{@render lead()}" if f.name == "ListItem.svelte" else "<ItemIcon"
            if not opener or lead not in opener[1] or re.search(r'<Switch\b|\{@render (?:trail|control|actions)', opener[1]):
                hits.append((str(f.relative_to(ROOT)), "opener", "Include the icon, not the switch, in the open button"))
        # Multiple outline badges in a title wrap like independent buttons on small screens.
        for title in re.finditer(r"\{#snippet title\(\)\}(.*?)\{/snippet\}", text, re.S):
            if len(re.findall(r'<Badge\b[^>]*variant="outline"', title.group(1))) > 1:
                line_num = text.count("\n", 0, title.start()) + 1
                hits.append((f"{f.relative_to(ROOT)}:{line_num}", "facts", "Group plain metadata with InlineFacts"))
        tlines = text.split("\n")
        for i, line in enumerate(tlines):
            if f.name in ("ItemIcon.svelte", "ToolMark.svelte") and re.search(r"<(?:button|input|IconButton|Modal)\b|\bonclick=", line):
                hits.append((f"{f.relative_to(ROOT)}:{i + 1}", "read-only-icon", line.strip()[:90]))
            if CHIP.search(line):
                ok = "data-lint-ok" in line or "<!--" in line or str(f.relative_to(ROOT)) in CHIP_OK
                (allowed if ok else hits).append((f"{f.relative_to(ROOT)}:{i + 1}", "chip", line.strip()[:90]))
            for m in TPL_Z.finditer(line):
                zv = int(m.group(1) or m.group(2))
                if zv > 9:
                    ok = "<!--" in line or "/*" in line or "//" in line
                    (allowed if ok else hits).append((f"{f.relative_to(ROOT)}:{i + 1}", "z-index", line.strip()[:90]))
    for f in sorted(SRC.rglob("*.ts")):
        tlines = f.read_text(encoding="utf-8", errors="ignore").split("\n")
        for i, line in enumerate(tlines):
            for m in TS_Z.finditer(line):
                if int(m.group(1)) > 9:
                    ok = "//" in line or "/*" in line
                    (allowed if ok else hits).append((f"{f.relative_to(ROOT)}:{i + 1}", "z-index", line.strip()[:90]))
    seen = set()
    for where, kind, what in hits:
        if (where, kind) in seen:
            continue
        seen.add((where, kind))
        print(f"{where}  {kind:8s} {what}")
    if show_all:
        print(f"\n-- {len(allowed)} commented exceptions --")
        for where, kind, what in allowed:
            print(f"{where}  {kind:8s} {what}")
    print(f"\nui-lint: {len(seen)} problem(s)" + ("" if seen else " — clean"))
    sys.exit(1 if seen else 0)


if __name__ == "__main__":
    main()
