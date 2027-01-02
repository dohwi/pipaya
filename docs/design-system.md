# Design system: spacing, grid and measuring

Source of truth for how the client is laid out. The values here are the ones the sidebar already uses
(`client/src/components/shell/Sidebar.svelte`, `shell/sidebar/*.svelte`); everything else is being moved onto the same rules.
Tokens live in `client/src/app.css` (`:root`); read it before adding a value.

> 한국어 요약은 맨 아래. The short, enforceable rules are in [`DESIGN.md`](../DESIGN.md) (read it first; `python3 scripts/ui-lint.py` checks them); this file has the reasons and the exact numbers.

## 1. One spacing scale

Use **4 / 8 / 12 / 16 / 24** (and 32+ for page-level gaps). Anything else needs a comment saying why.

| Step | Use |
|---|---|
| 4 | inside a control, between an icon and its label, a card's inner edge |
| 8 | between sibling rows or controls, the gap under a header |
| 12 | between blocks of a list, the padding of a search/tools strip |
| 16 | a panel's bottom edge, space around a section |
| 24 | the side gutter of the sidebar (left and right), a dialog's outer gutter (`--modal-gutter`) |

Allowed exceptions (write the reason next to the value):

- **1px** hairlines, the 1px between two rows (see 3), and borders. A 1px that exists only to nudge an icon onto a column is a bug: move the column instead.
- **Odd values that come from a measured alignment** (an icon's optical centre). Comment them with the column they serve.
- **Safe-area insets** (`var(--sat)`, `--sab`, `--sal`, `--sar`) are added on top of the scale, never replace it: `calc(8px + var(--sab))`.

Never mix 10 / 6 / 14 / 22 into new code. Audit history: 554 declarations in 119 files were off-scale; after the dialog and whole-app pass about 36 remain, all of them
deliberate (1px hairlines, `calc()` with safe areas, fractional optical centres) and commented. Moving a value onto the scale
needs a look at the element: 10 → 8 or 12, 6 → 4 or 8, 14 → 12 or 16 depends on what it spaces.

## 1b. Dialogs (one set of tokens)

Every dialog, sheet and settings page takes its edges from `app.css` tokens, so a field, a footer button and the close button
share one left and one right line. Never write a raw side padding in a dialog; use the token.

| Token | Value | Use |
|---|---|---|
| `--dlg-px` | 24 (16 on phones, `max-width: 640px`) | left / right padding of header, body, footer, search strip |
| `--dlg-gap` | 16 | between fields and sections in a body |
| `--dlg-gap-sm` | 8 | label to field, chips, buttons in a row |
| `--dlg-head-t` / `--dlg-head-b` | 16 / 12 | header top / bottom |
| `--dlg-body-t` / `--dlg-body-b` | 16 / 24 (16 on phones) | body top / bottom |
| `--dlg-foot-t` / `--dlg-foot-b` | 12 / 16 (+ `--sab`) | footer top / bottom |

- The close button is a 38px circle holding a 19px glyph (9.5px from its edge). The header's right padding is
  `calc(var(--dlg-px) - 9.5px)`, which puts the glyph on the body's right edge. Centre an inline subtitle on the title line, not on its baseline.
- Use layout px for portal positions, panel widths and scroll offsets. `cssZoom()` converts DOM rects from viewport px; native and meta zoom need no extra correction. Keep floating controls within `popupViewport()` and size drawers with `--vw`. Swipe distances and drawer rects stay in viewport px; use the fraction for translation.
- At 710px or less **inside** Settings, replace the side column with a horizontal strip. Phones still have the two-step list. Keep the selected section visible after resizing. On compact touch tabs, retain the 44px vertical close target but stop its horizontal extension inside the title gap (27–29px total) to avoid accidental closes. Full-width underline tabs share space equally until a label needs more; scroll rather than clip it.
- A label above a field uses a whole-pixel line box (`line-height: 20px`, class `.lbl` in `app.css`): label 20 + gap 8 + field 40 = **68px**,
  so a form stacks on 16px steps. The body's `line-height: 1.55` would give 68.1 and drift.
- Search fields: icon at 12px from the left, 16px wide, text at 36px (`SearchField`, `ConnectModal`).
- A list of bordered cards (`SessionsPanel`): the card's 1px border sits inside the buttons' right edge (`margin: 0 -1px`), checkbox column x = 12 in the header and in every row.
- A header action row that can be too wide for a phone wraps (`flex-wrap`), it never overlaps the name (bulk buttons of the conversation list).

### Which control (toggle, choice, state)

- **On / off is a `Switch`** (in a `SettingRow`, a `ListItem` `trail` slot, an `ExtensionRow`, or a switch row). Never a chip or pill that stays pressed.
- **Every choice of a few is one quiet framed bar of cells** (`Segmented`, including ordered scales): a 1px
  `--border` frame with `--radius-control`, no fill of its own, equal cells side by side with a short 16px hairline
  between them (gone beside the chosen cell), each label centred in 13px; the chosen cell fills (`--bg-active`, a
  strength’s label in its own `data-level` colour) and the fill slides. 32px tall (md), so a choice never
  outweighs the field or text beside it. `sm` is the settings-row size: 34px, 14px labels, `--border-strong` frame on
  `--bg`, exactly like the `Select` / `Button` `sm` in the rows above and below it (28px with a faint see-through frame
  read as a different control under a dropdown). `toolbar` is the compact mode switch beside icon actions:
  28px tall, 12px labels and 8px horizontal padding per cell (file preview/source). Focus rings sit inside the
  cell (`outline-offset: -2px`). In narrow settings rows allow extra lines instead of cutting a label at the frame; keep the controls the same height within a bar.
  - **One of a few is `Segmented`** (`fill` for a mode or a setting, `cards` for a card choice). A list of many is a
    picker (`PickerOption`). In single-select lists, dropdowns, extension radio dialogs and single-answer choices,
    use `.choice-inset` (a persistent active fill and an inset hairline) instead of a trailing check or spacer.
    Single answers keep the same neutral inset as model pickers. Reserve green for progress and multiple-selection marks.
    Keep the current value distinct from the keyboard cursor, including in the command palette. Keep checkboxes
    for multiple selections, and preserve marks on colour swatches and completion indicators.
  - **Ordered choices use `Segmented scale size="sm"`** in the picker, model settings and short scale questions.
    Use the full line, quiet unselected labels and the same edges for every row. Colour selected strength labels
    by `data-level` and paid speeds with `--warn`. Dense rows can borrow width from shorter labels, then wrap.
    On touch screens, each scale cell is at least 44px tall inside the frame.
    A single choice has one Tab stop and a sliding fill. An array of choices is a set of independent toggles:
    each is a Tab stop with its own static fill. Keep a short separator between adjacent active cells.
  - **A one-of list in an extension's `select` dialog** stays a list of rows, drawn like `PickerOption`: no frame per row,
    the chosen row fills (`--bg-active`), the hovered one tints. For inline questions see the question block below.
  - **`PickerModal`** keeps the rows and their keyboard focus ring on the search field's edges, with the scrollbar in
    the gutter. Use `verticalFade` on the list inside a `.vfade` host: fade only the ends hiding more results, never
    the search field or the options. Re-centre the dialog when filtering changes its height (phones stay bottom sheets).
  - **In the model picker**, cap the desktop width at 560px and fit the filtered list up to the default dialog height cap. Preserve favourite order, then group CLI connections before APIs, configured first within each family. Show one model per row at every width, including favourites. ↑/↓ navigate the list; Alt+↑/↓ reorder favourites by one position. Reveal the current model on open, not after the user scrolls. On touch, move favourites in reorder mode. Open with options visible. Fold them on downward list scroll; reveal on upward scroll, search or model selection. Keep cost warnings visible. Choices save immediately, so the header closes the picker.
    Put the model options under one hairline. Use two `Segmented sm` bars for strength and
    speed and a `Select sm` for account. Align stacked controls with 8px between rows. Use 40px controls and 14px labels. Preserve touch minima and compact dense scales. Centre labels beside controls, excluding hints; stack them above on the narrowest screens.
    Only the selected level and speed are coloured. Use muted gray for Auto, the accent for standard, green for flex and amber for fast and ultrafast. Keep disabled options muted. Explain speed on the label's tooltip and show the price hint
    under the control only for a costly choice.
    Display reasoning levels with `thinkingLabel` (Off, Minimal, Low, Medium, High, XHigh, Max). Keep the lowercase IDs for values and `data-level`.
    The composer's model button carries the same options as tags, including Auto after thinking when speed is supported. Speed tags use the same soft fill as thinking (Auto gray, standard accent, flex green, paid speeds amber); a tag opens its own short menu (or the picker with that option focused).
    Center the reasoning and speed menus on their tags within viewport limits. Center each label across the full row; keep explanatory notes start-aligned.
    In the composer, reserve room for all active controls first. As the model button runs out of room, hide the account, chevron, speed and then thinking shortcuts. Omit the logo when it would crowd the model name. Hidden options remain available in the model picker. Keep the model picker and the stop button reachable.
    At composer widths up to 420px the running actions share one touch target with two circles overlapping horizontally by 10px (8px for 32px circles). The primary sits in front and the secondary highlights on press. A tap follows the configured primary action. Holding the bolt queues directly; holding a primary list opens the chooser instead of interrupting. Keep the secondary action available to screen readers and show its full button on keyboard focus.
- **A state worth emphasizing is a `Badge`** (`tone`: neutral, ok, warn, danger, accent, info; `--radius-xs` 4px rounded corners, not a round pill). No hand-made
  `.chip` / `.pill` / `.tag` spans with their own colours, no leading dot inside the badge (the tone already says it). Pass `title` directly on `<Badge>` instead of wrapping it in a bare `<span>`, which breaks flex centring.
- Chips that stay pressed are only for filters and multi-pick from a long list (`FilterChip`: quick folders, a role's tools).
  The settings server switcher sits above the server sections (plain name for one server, otherwise a `Select`) plus an `IconButton` ("서버 추가"); there is no global `.chip` class any more. Toolbar toggles (mic, source view, a terminal modifier, favourite star) are icon
  buttons with `aria-pressed`, not chips.
- **Hybrid zero-shadow.** No `box-shadow` elevation on content, cards, rows, dim-backed modals (`Modal`, `Palette`, `NoServer`), toasts
  and notices, nor anywhere in dark mode: `--shadow`, `--shadow-soft`, `--shadow-sm`, `--shadow-up`, `--shadow-overlay` are all `none` there, and
  layers split by luminance steps (`--bg` #101012 → `--bg-side` #161619 → `--bg-elev` #1c1c21 → `--bg-active` #222227) plus crisp 1px borders
  (`--border` #2b2b30, `--border-strong` #3f3f46). The one exception is `--shadow-overlay` (a light-mode whisper) on a **non-modal** floating
  layer over content: `Select`, `RowMenu`, `SlashMenu`, `SendControls`, `FindBar`, `ExtensionFloating`, `SkillPicker`, `.app-tooltip`. A hairline `inset 0 0 0 1px` ring is not elevation.
  `ui-lint` flags `shadow` and `halo`.
- **Display → Accent color**: six device presets and an anchored custom color popover (saturation/brightness, hue and hex; Apply saves, dismissal discards) drive `--primary` and `--primary-soft` (blue by default). Show theme-specific swatches with a check and the selected name. Show the exact custom swatch and hex value, adjusting only the applied color for theme contrast. Use the selection for primary buttons (including send, the default queue/steer action and answer submission), links, streaming carets, upload and extension progress, and file, mention and split drop targets. Pair solid fills with `--primary-fg` through hover and press. Keep general activity indicators blue (`--working`), secondary controls and focus neutral (`--accent`), and `--ok`, `--warn`, `--danger`, brand and syntax palettes independent.
- **Ordinary selection and expansion are neutral.** Use surface, weight or neutral stroke, not `--primary` or `--info`. In account limits, tint the open meter, not the read-only card it came from. Keep activity, links, drop destinations and provider colours distinct.
- **Focus is an outline, never a halo.** `:focus-visible { outline: 2px solid var(--accent) }`; `outline-offset: 2px` on buttons and switches,
  `-1px` on a bordered input, select, textarea or row (the ring sits on the border: no double border, never clipped by a scrolling parent).
  `input/textarea/select` no longer reset `outline`. No `0 0 0 3px var(--accent-soft)`.
  Exception: the composer box draws no ring. The caret and a 1px `--text-faint` border show focus; while working it keeps the
  same `.glow-working` border as when unfocused. Buttons inside it keep their own rings.
- **Only the user closes the on-screen keyboard.** While it is up, pressing a composer control or a `RowMenu` item keeps the
  text field focused (`use:keepKeyboard`, `lib/focus.ts`), and a script does not move focus to a button (`typingOnTouch`). A closed
  keyboard stays closed. Dialogs still take focus, and the system file picker and camera hide the keyboard themselves.
- **A jump target flashes.** Opening settings at a setting (search hit, "입력에서 열기", a problem's link) adds `.flash`:
  a whole card, list item or connection gets a 2px `--accent` outline that fades; a single row inside a card (`.row`, `.ff`,
  `.zoom`) in a `.set-group` gets an `--accent-soft` band across the card's full inner width (square, 6px past the row's
  top and bottom, behind its content) that fades. A ring, a rounded tint or a side bar around a row inside a bordered card
  read as a box in a box.
- **Disabled is explicit.** `--disabled-bg` / `--disabled-border` / `--disabled-fg` (dark #161619 / #26262d / #63636d, light #f5f5f7 / #e4e4e7 / #8f8f99).
  No blanket `opacity` on a `:disabled` / `.disabled` rule (`ui-lint` `disabled`): on dark it made controls vanish.
- **Hairline tinted groups, no box-in-box.** `.set-group`, `SessionsPanel .group`, and dialog-level `ListItem` / `EmptyState.card` surfaces are tinted groups with a subtle outer `1px solid var(--border)` hairline (`--radius-sm` 8px; light `#e4e4e7`, dark `#2b2b30`), and sidebars carry a `1px solid var(--border)` boundary hairline. Inside a bordered `.set-group`, `--item-bg` (`var(--bg)`) and `--item-border: transparent` keep inner rows/cards (`ListItem`, `EmptyState`, `ModelPage .capsw`, `ExtensionView` cards/lists) borderless or separated by `1px` dividers only — never a bordered card inside another bordered card. A selected row is a Hairline Inset Fill (`--bg-active` + 1px `--border-strong`, `--radius-xs`/6px); inactive siblings carry `1px solid transparent` so selecting never moves the layout.
- **Status is a Badge or a quieter name**, never a decorative leading dot (the settings nav's live state is a `Badge`, off is `--text-faint`).
- **Press is not selection.** Reserve `--bg-active` for selection; use `--bg-hover` on fine-pointer hover and `--bg-press` for a transient press. Pair `:active` with `:global([data-touch-press])` in scoped Svelte styles. Wide rows stay still. When a parent paints the whole row, set `--row-press: transparent` on its button. Keep disabled controls quiet and adjacent hit boxes separate.
- **Motion is restrained.** `--motion-feedback/fast/normal/slow` = 80 / 100 / 140 / 220ms for colour and press, exits, entrances and larger movements.
  `lib/motion.ts` keeps centred dialogs, menus and pane changes within 4px without scaling text. Sheets and swipes follow the gesture.
  Honour both reduced-motion preferences. Use `--ease` for a calm ease-out; no `--ease-spring`, no idle shake, no expanding
  ping ring, no `box-shadow` in a `transition`. "Working" is a steady tinted border (`.glow-working`, no loop) and the logo / pin opacity breath.
  The composer and active user bubble tint their borders with the thinking level (`--lv`), falling back to `--working` for models without reasoning. During compaction the composer uses `--warn`.
  `ui-lint` flags `motion`.

### Shared dialog parts (use these, do not re-write the CSS)

- `DialogBody`: the scrolling body of a dialog (`--dlg-px` gutters, body top/bottom, rule under the header). Skills, commands, MCP and the context view (`SessionContext`) all use it.
- `DialogFooter`: the button row at the bottom of a dialog (`--dlg-px` gutters, `--dlg-foot-t` / `--dlg-foot-b`, `start` slot on the left, actions on the right; `rule`, `safe`, `compact`, `wrap`). Server form, folder picker, pickers, import and extension dialogs use it.
- `ItemIcon` and `ToolMark` are read-only images, not buttons. Use the same [file-backed PNG](tool-icons.md) at 40px on the list and 16px in chat. If absent, a list shows `autoTile` (a gallery shape that fits the name, else its first letter; extensions keep their glyph) and chat a quiet category glyph. Only the head of a detail view is editable: `ItemIconButton` opens `IconChooser`, the one icon dialog, shared with sidebar folders. Keep the icon and switch vertically centred on the header, including wrapped badges.
- `InlineFacts`: routine metadata (counts, scope, transport, plan, schedule cadence, included features) reads as plain `--text-faint` text, 16px line box with middle dots. Keep related facts together and let them wrap under a long name; do not stack outline badges in a row title. Preserve explicit labels for errors, warnings and actions. Long account labels get priority over status, and a switch remains independently operable at the right.
- `ListItem`: one card row (12px padding, 12px gap): optional leading `ItemIcon` (`large`, 40px), identity column (`title` + optional `sub`, normally 20 + 4 + 16 = 40px; pass `onopen` to make the row clickable with a trailing chevron so edit/delete live inside its detail view instead of cluttering the list), optional trailing actions (`actions`), optional far-right `Switch` (`trail`), and full-width detail lines underneath (separated by a 1px hairline when `lead` is present; empty body collapses). The header row shares one centre line (40px with a large icon, 34px with action buttons, 22px with a switch only; on a phone the actions drop below while the icon and switch stay on the header row). Animate the keyed `<li>` around it (`animate:reflow in:rowIn out:rowOut`).
- `ListItem` with `onopen` and `ExtensionRow`: one native `.expand` button (at least 44px tall) wraps the decorative icon, identity and chevron. The switch and any other actions remain siblings, never nested. On clickable `ListItem` cards with an icon and switch, wrap long subtitles instead of clipping them. On narrow cards, let the subtitle span the opener, keeping its hit area clear of the switch; centre the switch on the title and icon, not on the combined height. Keep the icon at 40px and extend the hit area into the padding rather than enlarging the row.
- `initialListScope`: for scoped lists (subagent roles and prompt templates), keep the fixed Project / Global tab order with both tabs selectable. Apply only on the first successful load: default to Project unless only Global has rows, counting all rows including disabled and overridden items. Preserve restored drafts and the active tab across refreshes or deletions.
- `listDetail`: for a list replaced in place, key the edit/add buttons by stable identity, not array index. Use `ListBack` for one Back arrow beside the detail title, in place of the parent heading and summary. It renders inline in a settings pane; phone settings and standalone list dialogs use the same action in `ModalHeader` instead. Start the detail at the top with focus on that arrow. Restore the opener and list scroll on return without stealing focus from a keyboard user moving between sidebar tabs. The list's `ExtrasIntro` does not repeat above the form; keep essential guidance at the relevant field.
- `.editor-scroll` with `.form-actions`: keep the save row visible on short desktop panes as well as phones. The scrolling body gives the footer its bottom padding; reserve the button height plus 32px of scroll padding so Tab does not put a control under the footer. `scripts/ui-focus.py` checks the overlap as well as clipping by ancestors.
- `Notice`: the one boxed message. Flat by default (a tinted fill of its tone, no border). Add `raised` when it stands **on a tinted settings group** (`.set-group`): the fill is then an opaque mix of the tone over `--bg-lift` (one step above `--bg-set`, so the box reads as above the card, not painted on it), with a 1px ring of its own colour and `--shadow-soft`. The ring is a shadow, never a `border`, so the text keeps the flat notice's 12px inset and the box its height. A failed load that can be tried again passes `onretry` (a "다시 시도" link at the end) instead of writing the button.
  Chat interruptions and resumable transcript notices use a `notice-actions` inline-size container. Keep the recovery button neutral, even for a red error. At 520px or less, center the icon and short message together above a full-width button; longer messages wrap under the first word. Keep the single row when the pane is wider. Empty action slots and retry links do not trigger this layout.
- `FormField`: label (20px line) + 8px + control = 68px with a 40px field. `group` for a control that is not one input (`Segmented`).
- Saved secret in a field: never sent back, so show `savedSecretMask(hint)` as the placeholder with class `saved-secret` (dots in the text colour, faded on focus). Do not put the mask in the value.
- `StatusItem`: one item under the input (icon or mark + value + tooltip), a 24px `--bg-group` badge with 8px horizontal padding, a 4px inner gap and 8px between badges on the same line. Hover highlights the entire button with `--bg-active` without changing its bounds, keeping warning and danger ink. A button when it has `onclick` (add `empty` when there is nothing to show, `level` for warn/danger).
  **Its marks are an even size: 12px (10px in a narrow pane), the context ring too.** A 13px mark centred on the 16px line
  sat on a half pixel, so its ink landed 1–2.6px off the value depending on the string (`2개` −2.6, `—` +2.6); an even mark
  keeps it on whole pixels and every item measures within 0.7px at 1x, 2x and 4x. Do not go back to an odd size, and do not
  nudge a mark with a margin.
- `EmptyState`: the one "nothing here" / "불러오는 중…" line in a list or panel (`card`, `plain`, `dashed`).
- `Guard`: an error boundary around one region of the window (sidebar, header, messages, composer), so a render error there leaves the rest usable.
  `Lazy` has one built in and also catches a chunk that could not be fetched; pass `inline` when the part has a place in the page, nothing for a dialog.
  Both show `PartFailed`, whose `shape` keeps the failed part's own box (side panel, rail, header, tab strip, composer, status line, or the free area of a pane), so nothing around it moves.
  A dialog has no box in the page: it closes and an ordinary error toast says so (`lib/part-failure.ts`), never a strip of its own. While that toast is up, Esc puts it away before it stops the agent. One that takes no `onclose` needs `ondismiss` on its `Lazy`.
- Composer attachments: `ComposerStrip` (the sideways-scrolling row, 16px / 12px narrow gutters) and `RemoveBadge` (the 22px "x" hanging over an item's corner), shared by the image thumbnails and the file chips. At heights up to 480px both strips share a row above the editor. Fit images inside 48px previews (36px at heights up to 360px) and keep the action bar outside the scrolling draft. Collapse the empty greeting, not the folder selector.
- `FileChip` is shared by drafts and sent bubbles. Do not inherit prose wrapping for metadata. Keep the suffix intact and ellipsize the stem first. Budget a 20px name and 16px detail line in the 48px card (16px each in the 36px landscape draft). Check the text rectangles, not just the button. Preserve the full name for assistive technology.
- Keep backup options on the group’s content rails. In narrow search results align keycaps at the end and retain the shortcut context for unassigned keys. Mobile numeric inputs use the same 16px minimum as editable selectors.
- Align tree selection and rename highlights with their own nesting level. For a long close confirmation, show edge fades and make the list keyboard-scrollable only when it overflows.
- `.sr-only` (`app.css`): text for a screen reader only.
- Check by measuring: every item in a row must have the same top, height and icon/text centre (`getBoundingClientRect`), at 1440, 820 and 390.

### Text inside badges and pills (measure the ink, not the box)

- Share `--font-ko` across UI, composer and monospace stacks, after the Latin face. Use the [complete Wanted Sans variable font](https://github.com/wanteddev/wanted-sans/tree/v1.0.3/packages/wanted-sans/fonts) with its OFL notice: intermediate Korean input such as `앶`, `숮`, `슽` and `쳌` needs all 11,172 modern syllables. Only the Korean UI preloads it; other locales load it on demand.
- A box can be centred and its text still look off: measure at 8x on Hangul, Latin and digits. In the original badge measurements, centred text sat **+1.0px low at 11px** (Badge, `.chip`), +0.66 at 12px, +0.3 at 13px, ~0 in mono.
- The composer (textarea, its mirror and hint) uses `--font-input`, a second Manrope face trimmed to ascent/descent 96.6% / 20% (1.166em, was 1.366em): Manrope's own metrics drew the text caret 22px at 16px, 2.5x a lowercase letter; now 18px, and the `#image`/`@name` highlights hug the text the same way. Keep ascent − descent at 76.6% so the text stays put. Do not move the override onto `--font`: Chromium rounds ascent and descent to whole pixels separately, so at 12, 18 and 28px every fixed line box shifted its text 1px.
- So `Badge` and `.chip` carry `padding: 0 8px 1px` (a 1px lift). A new badge or pill style gets its own measured value, never a guess.
- Dialogs sit on whole pixels (`Modal` places the panel by pixel offsets, not `top: 50%` + `translate`), otherwise a panel with the other parity than the window lands on x.5 and its badges are painted 0.5px higher than in the next dialog. Header title/subtitle have whole-pixel line boxes (28 / 18).
- A small label next to bigger text in a centred row (the `@name` handle and the parent mark beside a conversation title, the time on a graph card, a dialog title's sub line, a settings search hit's location) is aligned on the **centre line**, not the baseline: no nudge, just a whole-pixel line box (16px) centred by the row against the title's (20px). Measured on the Hangul ink, label centre − title centre is 0 at 1x and within ±0.5px at 1.5x / 2x. (It was lowered 1px onto the baseline in #135/#139; that left the handle's centre 1px below the title's.) Rows that put a small sub beside a big title use `align-items: center`, not `baseline` (the connection dialog's `연결 수정  fake` sat 2.5px low on the baseline).
- An icon beside a label in a flex row is centred by the row, not nudged: the queued row's sender icon once carried `top: -1px` from a 4x measurement and sat 1px high at 1x.
- Never add asymmetric vertical padding (`padding-bottom: 2px`) to text items inside an `align-items: center` flex row to lift lowercase x-height: it grows those text boxes (20 → 22px) and drops sibling icons/logos (`ModelLogo`, `IconButton`) 1px below Hangul and capitalised names (`2분 전 · ✦ Gemini 4 Neon`). Give the row a whole-pixel `line-height` (`16px` / `20px`) with zero asymmetric padding so every sibling shares one centre line; audit with `python3 scripts/ui-pairs.py --seed`.
- An extension's horizontal `stack` aligns its items on the baseline (badge included), so a status badge and the small text after it read as one line (measured: ink centres equal at 1440/820/390; `flex-start` left the text 4px high).
- The `@name` handle is one component, `Handle` (`text`, `state`), everywhere it appears (sidebar row, tab, group chip inside the group box, a row of the chats dialog; the split tab's title bar keeps its own bolder label): 11px
  `--fs-2xs`, weight 600, `--text-faint` while idle and the agent badge's state colour otherwise (working, asking, done, failed; badge and handle always match), on a 16px line box so it centres on the 28px tab / 22px chip and never inherits the body's 1.55.
  It sits between the agent badge and the title (4px gaps, the row's own), never after the title. It does not shrink (`flex: none`): a tab
  too narrow for both shows the handle whole and ellipsises the title, while constrained rows (tabs, group chips, sidebar rows, chats dialog) cap it with `--handle-max: 128px` and ellipsis so an unusually long `@name` never overflows its pill.
  It also carries the activity colour (`working` `--working`, `asking` `--warn`, `done` `--ok`, `failed` `--danger`, idle `--text-faint`) in
  all four places, so a running conversation uses blue in the tab bar exactly as in the sidebar row; a group chip shows its own state even
  while its group is not the open tab.
  General activity status uses theme blue (`--working`, `--working-soft`), never the device accent. This includes handles beside logos, state labels, dots, counts, active goals and graph card rings.
  In a split tab, selection changes only the 1px frame: white on dark, charcoal on light, otherwise the normal border. Keep activity visible in the title bar even when focused. Give the title and handle the same activity colour and use its soft tint behind them. Working uses theme blue regardless of accent or thinking level. Opening a completed pane marks it read and clears the completion tint and badge immediately, just like the tab strip. Opening a failed pane also marks it read, but keeps the failure visible in the header until the user leaves the pane or new activity starts. Keep paths, actions, idle headers and terminals neutral.
  The graph view keeps full activity colours on its larger name lines (a chat card's 14px name, a dialog row's 13px name): a
  chat's `@name` takes its state colour on the card, in the detail dialog's chat and call rows, and a running subagent card names its
  caller in `--working` on its live line. A subagent card is one role on one model (the same role on two models is two cards, stacked
  together, the model used last on top), so the line from a chat says which model its subagent ran on. 
  What is at rest steps back, one rule for every card (`quietCards`): an idle chat (not working, not asking, nothing new), a
  provider or model with only idle chats under it, a role that runs nothing and is called only by resting chats, a role's card on a
  model it moved off (not running, last call over an hour ago, a newer card of the same role exists; its dialog row adds when it was
  last used), and every card of an offline server. Such a card is at 80% and a line touching it at 70%; hovering or keyboard-selecting it, or
  a card it belongs with, brings it back. An online server card never fades. A chat without a name shows its title once, centred beside its mark.
  The graph header names the view; aggregate activity belongs to Work status. A working chat or role adds one unboxed
  20px line, 4px below its identity. Show the current tool or up to three distinct overlapping ToolStack marks with the
  concurrent call count. Start the activity icon or stack at the name's left edge, with 4px to its label. Graph stacks
  use 12px circles at a 10px step. The clock stays at the trailing edge, after any queue count. On phones, centre the
  focused chat column when it is the only one in focus. Waiting for an answer replaces tool marks and elapsed time.
  On resting chat cards, right-align the server and group opposite the handle and the last activity time opposite
  the title. Reserve the wider of these labels while busy too, so a run ending does not move the column.
  A model's running count is its own working chats, not delegate calls. The elapsed clock belongs on the live row only, outside width measurement. At overview zoom,
  prioritise names, live state and model load over secondary metadata without changing card bounds. A pin on a moved card's
  mark restores just that card; Home does the same for the keyboard selection.
  Graph lines use horizontal and vertical runs with small rounded turns. Packets follow the same paths.
  Graph lines keep five distinct roles: active compute (`working`) runs solid `--ok` with sparks (`asking` paths stay calm solid `--text-dim`
  without sparks so user-blocked chats never read as computing), subagent calls run `--info` (resting callers' delegate hairlines hide until
  hovered), parent→child lineage stays quiet dashed `--text-faint`, and transient peer-to-peer handoffs pulse briefly in `--peer` (violet,
  used only for transient conversation pulses and never for card state so it never collides with `--warn` asking).
- Audit: render at `device_scale_factor` 4-8 with `scripts/ui-ink.py`, find the painted pixels inside each pill and compare their centre with the box centre; flag anything over 0.5px. Differences up to 0.5px represent the physical half-pixel grid limit of an odd-pixel glyph in an even-content box.

## 2. Vertical rhythm

| Thing | Value |
|---|---|
| Row height (list rows, tabs, folder headers, tree rows) | **32px**, **40px** in a coarse-pointer sidebar. Touch header controls have separate 36×40px targets (28×40px on the server row below 212px). |
| Compact control | `--control-h-sm` 34px; normal control `--control-h` 40px |
| Gap between two rows of one block | **1px** (the row's own `margin: 1px 0`) |
| Gap between blocks (a server header and its first folder) | **4px** |
| Gap after the last chat in an open folder | **4px** before the next child heading, **8px** before the next top-level heading, in addition to the 1px row margin. Put the first 4px inside `.fold` so closing a folder leaves no extra gap or break in the guide. Do not add space between chats. |
| Brand row | 44px + 1px hairline (matches the header capsule and the graph view's head) |
| Search strip | 12px above and below a 34px field |
| Sticky server heading | 36px (44px on touch), flush with the top of the list |
| Open section bottom padding | 8px (+1px row margin); none when folded |
| List bottom padding | 16px |

Keep all tree rows the same height below the sticky heading (the sidebar once had 28 / 30 / 32 mixed). If a row needs more room, the content
grows, not the row's declared height.

## 3. Horizontal grid (sidebar, 288px wide)

Columns are **centres**, measured from the sidebar's left edge. The table describes top-level rows; child folders shift the leading columns only. Neighbouring columns are **20px** apart.

```
 x=28     48        68                                   236      256    288
  │chevron │folder   │tab icon   … name (flexible) …       │list    │+ ⋯ ↺ │
  28       20        20                  168               20        32
```

| Column | x (centre) | Holds |
|---|---|---|
| chevron | 28 | folder fold arrows |
| folder icon | 48 | folder icon; the group chevron |
| status slot | 68 | agent logo with activity, pin or goal, terminal and group icons |
| pane icon | 68 | members of an open split tab, in the tabs' own column; the line that ties them stands on x 48 (`GroupBlock`) |
| fold all | 216 | a server header's "collapse / expand all" (its projects, folders and split tabs; hidden while folded) |
| list button | 236 | the conversation-list button of a server or folder |
| action | 256 | `+`, `⋯`, restore ↺ |

- **Sections** (`ProjectBlock`, `DirBlock`, `lib/projects.ts`): use two folder levels, parent and child. The outermost listed plain folder heads a section; its own tabs come first. List each other real folder once, in saved order, with a folder glyph and relative subheading (`lab/icons`). Inset the entire child block by one 20px step. Run a quiet 1px guide below each folder icon, including standalone folders and single-checkout projects. Curve an 8px branch to each direct tab, ending 4px before its icon. Shorten only the selected elbow to 4px, leaving 2px before the fill. Restore the previous elbow on the selection marker’s timing and easing; keep the vertical guide, icon and label fixed. Continue the parent line on the child chevron axis with a gap around each arrow, stopping at the last heading rather than its last chat. A child folder owns its own branches. When a split rail or peer fold takes over the same column, end the preceding run at its last tab’s elbow, not at the row edge. Keep split brackets at full `--tree-line` contrast so they stand out against the quieter folder branches. Keep the stroke above hover washes but below drag markers. Lead with a muted relative parent and emphasize the folder name. Normally keep just the nearest parent (`icons/tools`); add path segments only to distinguish peers in the same section. Keep the full path available on hover and to screen readers. A deeper path never adds another indent. A section folds together; its subheadings only fold their own tabs. Keep each folder’s `+`, history, drag target, pin, alias and custom icon. Edge drops reorder peers; a centre drop can still create a project.
- **Projects**: show a sole checkout’s branch alongside the repository name, not as a second header. The branch opens the folder menu and drags the folder; the project title keeps the project menu and moves the whole project. `+` and history target the displayed checkout. With multiple worktrees or a distinct subdirectory, preserve the project home and per-folder controls; show each branch or manual member as a small subheading. `FolderTabs` keeps conversation icons at x 68 in top-level folders and x 88 in child folders, including peers and split panes. Right-side actions never move. Show `+` on hover, keyboard focus and touch, including when folded. A folder's menu also offers "프로젝트로 묶기…" (a picker: an existing project, or another folder to start one with) and "프로젝트에서 빼기"; a hand-made project (`sidebar.projects`, shared through the server) wins over the git grouping, keeps its folders' own labels, and its header menu renames or undoes it. Those context menus carry only what has no visible control on the row: no new chat or terminal (the row's `+`), no fold or unfold (its chevron), no "모두 펼치기 / 접기" (the server header's fold-all button). A folder keeps pin, rename, icon, its place in a project, its worktrees and its path; a project keeps rename, icon, its main folder, its worktrees, its path and undoing it, in that order. A server header has nothing left, so a right click or long press there opens nothing. The rail's tiles have no `+`, so their menus do carry the new chat and terminal (first). Precedence: hand-made > explicitly separate > git repository > listed folder hierarchy. Unresolved paths and paths without a usable parent stay standalone. A hand-made project stays listed until it is undone, with no pin of its own: with no folder to show it is a lone header (no chevron, `+` still starts in its main folder), at the place it had (`withEmptyProjects`; `placeProjects` keeps its root in the saved folder order).
- **Back goes one step at a time.** When a dialog swaps its content for another page (a tab, a list's form, the next folder or file), register it with `backTrail` or `backSteps` (`lib/back-steps.svelte.ts`): Back returns to the page before, and closes the dialog only from the first one. Choices and filters inside a page are not steps. A menu, dropdown or pinned popover opened by a click has a step of its own, so Back closes it before the dialog behind it (one that only follows the hover has none); its outside-press handler ignores the mouse Back button (`e.button > 2`). A window opened from another opens over it, or reopens it on Back. A form left with Back keeps what was typed (`ParkedForms`).
- **Long menus** (`foldMenu` in `lib/row-menu.ts`, drawn by `RowMenu`): over six entries, those marked `extra` move behind "더 보기", with a trailing chevron. Hover, click, tap or Right opens the extra actions alongside the parent (right first, then left); allow diagonal pointer travel. Left returns focus to More. If neither side fits, swap the list in place ("뒤로" returns). It follows all ordinary actions, including copying a path or leaving a group. A hairline separates the final `footer` actions (close or dissolve), even in short menus. Mark what is used now and then as `extra`; a conversation keeps rename, settings, pin (a pane: leaving its group) and close in front. Every menu passes its full list and leaves the folding to `RowMenu`.
- **Parent mark** (`parentLabel`, icon `fork` + `@parent`, read as "forked from"): a conversation another open session made (`peer create`, a fork) shows its maker after the title, a 12px fork icon then 11px mono `--text-faint`, centred like `.who`. It was the `↳` character once: none of the bundled fonts (JetBrains Mono, Wanted Sans, Manrope) has it, so the browser drew it from a system fallback (Noto Sans Math on Linux), and any corner arrow reads as a Hangul `ㄴ` before a name (`ㄴ @영희`); the fork icon does not. It sits in the sidebar row (capped at 72px, it gives way first) and on the active tab in the tab bar (capped at 96px with ellipsis on `.fn`, inside a widened 304px / 328px active pill so handle, title, parent and status marks all fit without overflowing).
- **Made by an agent** (`NestBlock`, `Session.listedUnder`, laid out in `lib/nav.ts`): conversations made with `peer create` hang under their maker on a connector in the fold column (chevron and line 48, all logos 68), whatever folder they work in; always one level. Such a row shows where it works (`placeMark`: fork icon + the branch's last part, middle-cut to 9 characters, or the folder) instead of the parent mark. Folded, the maker's row carries the count, tinted by the most urgent state. All chats keep their sidebar home when switching working folders. Away from home, use a single fork mark in the existing trailing status column instead of a branch label; its tooltip gives the branch and path. The header folder picker shows the working folder and offers return or explicit home change. On a switch within the visible chat, briefly highlight the picker without moving it (skip for reduced motion). Use a quiet blue transcript separator for the lasting change or return, not a toast. Confirmed app settings changes use the same layout with a neutral gray surface, gear and divider lines. Keep the new values in strong text. Pinning one, or putting it in a split tab, places it by hand; "따로 두기" clears the link. Forks and scheduled chats are not nested.
- **Session row fit** (`SessionRow`): reserve the status slot, actions and status marks, then fit the handle (ellipsis, at most 128px). A handle alone may use the unused metadata gap and end padding (20px); when the menu button appears, keep its left edge fixed and leave 4px before the button. Use the space left in the row, not sidebar breakpoints: hide a title below 40px when there is a handle, and hide the whole branch or parent mark below 52px (128px without a handle, so the title comes first). A zoomed drawer must keep the same **20px step at every depth**. Shrink the section gutters together instead of moving a child onto its parent’s column. Use the space before the fold for status marks when the handle would be squeezed. The open button keeps the full tooltip; inline rename takes the text area. A branch must shrink with its label, never leave a lone glyph or spill into the next column.
- **Conversation hierarchy**: use flat server sections. Pin the current section heading to the top of the scrolling list until the next section pushes it out. An opaque neutral strip and one bottom hairline replace the top fade. Keep focused and revealed rows clear of the pinned heading. Top-level titles take priority over muted child headings. Every conversation keeps its 16px agent logo in the sidebar and tab strip. Idle logos use `--text-dim`, selected idle logos `--text`. Activity colours take precedence over selection; pins and goals stay on the badge.
- **An open split tab has no header row** (`GroupBlock`): its panes stand in the tabs' column, tied by a bracket line on x 48. The line is the split tab's handle: a click folds it, a drag moves it, a right click, long press or the menu key opens its menu, its tooltip is the name. Folded, or while it is renamed, it is a header row with its name and count.
- **Leaf folders start folded** (`SidebarState.openDirs`): the tab bar lists the open folder's tabs (on a phone, the whole git or hand-made project), so the sidebar is a list of places. The chevron is its own button (opens the tab list); the rest of the row opens the folder. The open folder's row carries the selection marker while it is folded (`OPEN_ROW` in `Sidebar.svelte`). **Listed parent folders start open** (`branchKey`): the arrow folds their own tabs and all descendants together, without changing child folds. **New folders under a project start open** (`SidebarState.foldedProjectDirs` preserves manual folds and the previous state of newly grouped rows): the project header already folds them all, so the tabs are one click away. The header's chevron folds the project, and the server header's fold-all button folds every folder under it. **Project mark** (`ProjectMark`, `lib/project-icons`): a project or lone folder shows its `.agents/icon.png` (a repository's main checkout; followed live), else the favicon found in its repository, else a tile with its first letter (same name, same hue on every server; taken from the repository, so it stays the same when a lone folder becomes a project); folders inside a git project keep the branch icon, subheadings in a plain section or hand-made project show the folder glyph, unless the user chose an icon for that folder, and its header shows the letter of its name: only the header carries a mark. Renaming a folder changes the letter, not the hue. A chosen icon (`@shared/sidebar-icons`: a picture, or one letter / emoji and a colour) goes before the logo, which goes before the letter; it is set from the row's menu ("아이콘 바꾸기", `IconDialog`) or by the `sidebar` tool. Every form keeps the same 16px box, and an emoji without a colour stands on no tile. The nine tile colours share one lightness (0.52) so the white letter reads on all of them.
- **Work status** (`작업 현황`) is the first of the bottom buttons, in the sidebar as in the rail. The sidebar, the rail and the shortcut open the same list, with idle chats hidden until the filter shows them. The sidebar row carries one 20px-high glyph + count per state (tinted with slightly rounded corners; 2px between the 12px glyph box and number, 4px between states) (`ACTIVITY_ICON`, the same glyphs head the list's groups), most urgent first and idle last. The row is the badges' alone (graph view, scheduled tasks and settings share the one under it). The four states worth a look never drop out: short of room the idle badge goes first, then the row's name; shrink glyphs to 10px before hiding them as a last resort (`workFit`). Graph, scheduled tasks (where supported) and settings share the full hit area of the row below, aligned to the outer edges above. Keep the schedule count 4px from its name; switch to icons and the count when the translated labels won't fit. Tooltips and accessible names keep the exact counts. Where the sidebar is a drawer (<= 860px), the header button that opens it carries a `Pin` dot while another chat asks or failed. Its list and the recent chats draw an open conversation like its sidebar row: `AgentBadge`, then the `@name` handle, both in the activity colour. A status heading's count is a tinted `.cbadge`, and rows under it do not repeat the state. Resumable failures come first within their group, newest first within each set. The toolbar action follows the filtered list and sits outside the listbox. Cap the work list at 600px on desktop. Center the logo across both lines. Pair the title and location on the left with the model name and timestamp on the right. A failure reason or scheduled-only badge takes the outer end of the first line; long model names truncate before it. The scrollbar uses the outer gutter, and an incomplete-list notice has 8px above and below. With a precise pointer the hover background hugs each navigation label and icon, without changing the hit area or divider positions.
- Mouse buttons in the right-hand columns are **20px** squares with **no margin**, so they sit edge to edge on the 20px grid. On touch, keep the server list button and put folder history in the folder’s `+` menu after chat and terminal, filtered by absolute folder. Touch buttons have a 36px pitch, keeping `+` centred on the same axis as on desktop. A **selected tab** keeps its full hit area. Start its fill 6px before the icon for direct tabs with folder branches (8px otherwise), clear of the ancestor guide, and extend it through the `⋯` column even when the menu button is hidden. Keep these bounds during folder reflow, hover and keyboard focus. The **tab row's highlights** (hover, open, drag) and a folded **folder or project row's** selection and drop still run **8px past** the content edge (`margin-right: -8px` with `padding-right: 8px`), so `⋯` / count / `+` stays on x 256. The drop line ends 16px before the row's edge for the same reason. **A pin is one component, `PinMark`**, set into its host icon's bottom-right corner so the pinned icon reads as one new icon: an inline 24x24 svg silhouette (a cap flaring into a flange, corners rounded by its stroke, a 2.4-unit needle with a round end) drawn solid in `currentColor` (an outlined pin's hollow breaks into specks at 1x), slanted 35deg, optically centred on 12,12, in a 9px box that ends 1px past a line icon's corner (`--pinmark-out: 1px`, icons in 3..21 of 24u) or 2px past a full-bleed brand logo's (`--pinmark-out: 2px`, logos in 1..23) so the ink sits on the same visual corner (whole pixels, crisp at 1x). The notch follows the **pin silhouette**: `pin-notch.svg` repeats the pin paths with 1px of extra stroke on each side. Its 15px mask is centred over the 9px pin and subtracted from the icon, never a background plate. Keep both paths in sync. The top-right status dot (`Pin`) is not masked. Every pinned thing uses it, the same size everywhere: sidebar folders (plain and a project's branch folders), lone tabs, split-tab headers and terminals, the same tabs in the tab strip and the cards of the tab overview, and workspace tree files and folders. A pinned account has no host icon: `PinMark inline` sits beside its name. Menu actions keep their command icons. The same corner carries one other mark, `PinMark kind="goal"` (a ring at a 2.3 stroke with a filled centre), drawn by `AgentBadge` for a conversation with a goal, wherever its logo is: its notch is the ring's own round outline, 0.9px wider (4.11px on the 9px mark). An icon carries one mark only: a pinned conversation with a goal shows the goal's (it stays in its pinned place). A goal that rests (paused, achieved) draws its mark `quiet`, in `--text-dim`. In `AgentBadge` the cut is on a still wrapper (`.cut`) around the logo, so the logo's pulse, swell and shake play under a fixed hole instead of carrying it with them. A host whose glyph is smaller than its box sets `--pinmark-inset`. Pictures, letter tiles and file icons use the logo offset. An open split group's bracket uses the same pin and notch centred on its vertical stroke. A 16px mark in a folder or project header widens its `.dicon` to 16px (with `margin-inline: -1px`, so the icon centre and name both stay in their columns): in a 14px box the mark and its notch land 2px apart. A host's icon rule targets its own glyph only (`.lead > svg`, `.dicon > svg`, `.ico > svg`): a descendant `svg` rule also resizes the mark's pin (the sidebar folders once drew a 14px pin this way), and `ui-lint` flags it as `pinhost`. It never moves with the title and never collides with the `+` / list buttons / `⋯`. On an idle/neutral icon its colour is `--pinned` (white on dark, black on light); on a coloured activity state (`working`, `asking`, `done`, `failed`) it takes `color-mix(in srgb, var(--<tone>) 72%, var(--pinned))` so it shares the logo's and `@name`'s hue while staying crisper on dark and deeper on light.
- **Dragging a row or tab.** The neighbours step aside: a **24px** gap opens on the side where it would land (sidebar rows get `margin` 25 = 24 + the usual 1px, tabs 20 + the strip's 4px gap), with the 2px `--accent` line in its middle. No gap opens where letting go would change nothing (right beside the carried row) or across the pinned border (pinned tabs always lead their folder). The carried row stays in place at 0.45 opacity (a split tab with its panes). The copy that follows the pointer is the row itself: same icon and title positions, the row's own corner, opaque on `--bg-lift` with `--shadow` and a 1px `--border-strong` ring, hanging 24px below a mouse pointer (clear of the line in the gap) (above a finger on touch) so the target and the line stay visible. **Dragging a folder** temporarily hides session lists in that server so drops resolve cleanly between folder and project headers; its insertion line starts with a 6px left cap at the target nesting column (`x 0` top-level vs `x 20` inside a project), and dropping inside a project softly tints and frames the whole project block (`--accent-soft` + subtle `--accent` outline, solid `--accent` on direct merge) to distinguish project membership from top-level placement between blocks.
- **Dropping files.** Files from outside the app attach wherever they are dropped: to the pane under the pointer, or to the focused pane from the sidebar, header and tabs. `DropZone pane` covers that one pane. The file tree keeps its own drop (upload to the folder), and nothing attaches behind a dialog. A workspace file, or an image dragged inside the page, attaches only on the input box; a workspace file dropped on the conversation opens in a split. The rules live in `lib/composer/file-drop.ts`.
- Server headings span the list without framing the tree. With a mouse, overlay the draggable scrollbar in the right gutter, clear of the resize grip, so overflow never shortens the headings or shifts the action columns. Keep the native scrollbar on touch and in forced colours. Start the 16px server icon at x 16, the 14px name at x 40, and place the fold arrow after the name only when available. Keep the last action 32px from the right edge. The current online icon uses `--text`, others `--text-dim`; only a problem colours the icon (red offline, amber token refused / update needed) and adds the reason in words after the name (`.sstat`, 11px, same colour). A folded count is a bare number (muted while idle, coloured for working/done); only states needing attention (`asking`, `failed`) take a tinted circle. A folder in the sidebar shows its own final name (`leafName`, while project headers, the tab bar and the rail keep `shortName`) at weight 600 (500 for subheadings; 700 when current), with an inline parent path only for duplicate names. Automatic project headers follow the same rule. Hover for the path, or long-press/right-click for the full copy target above the menu actions. Empty folders hide their chevron while keeping the column, and never open an empty fold block. A folder's pin shows whenever it is pinned. The open tab is a wash with no outline.
- Search box and fold button share the section's left and right edges (8px from the sidebar edge).
- The search strip is a 44px box with no hairline under it (the list starts right below) and a 32px field centred in it (touch: the shared 34px field). The bottom buttons are two 32px rows (40px on touch): work status, then graph view, scheduled tasks and settings side by side under short names (13px). The work status glyph aligns with the search magnifier (x 28). The second row uses equal-width targets with a 1×12px hairline between cells. Graph and settings align with the outer edges of the work row; scheduled tasks stay centred. The schedule count sits 4px from its label or clock. If the widest action cannot fit its cell, all labels hide together.
- **Do not let a spacing clean-up touch these.** Values on the sidebar's column path are alignment values, not spacing: `.dirtoggle`
  `gap: 6px` (a 14px chevron + 6 = the 20px step), `.gfold` left offset 21, `.item .open` `padding-left: 39`, group member `59`. A 4px
  sweep once moved them to 4 and shifted the folder / tab icons to 42 / 66; `python3 scripts/ui-rulers.py x --seed` must still print 28 / 48 / 68 / 88 / 236 / 256.
- A 14px icon inside a 16px column is centred in it (`place-items: center`), never nudged with a margin.
- Folded rows (`.dir.folded`, `.srvhead.folded`, a folded split tab) hide the list button and put their count in the column the row's button does not need. **On a mouse** the count sits on x 256 and the `+` (folders, servers) or `⋯` (split tab) comes back over it on hover. **On touch** the buttons stay visible on x 256, so the count moves onto the list button's column, x 236 (268 on the 320px phone drawer) — measured, never on a third x beside them. The badge is 20px wide like those buttons, so one and two digits both centre on the column. A split tab's `⋯` only appears while the tab is open, so on touch its count is pinned (`position: absolute`, `right: 28`, `inset-block: 0`, `margin-block: auto`) to that same column with or without the button, and the toggle keeps 40px of room for it.

When you add an icon or a button to a sidebar row: pick the column it belongs to, give it that column's box, and **measure** (section 6) instead of eyeballing.

## 4. Other tokens (already in `app.css`)

- Radius: `--radius-xs` 4, `--radius-sm` 8 (rows), `--radius-control` 10, `--radius` 12 (card), `--radius-panel` 16, `--radius-pill`.
  Corners come from these tokens only (an extension theme sets them): a size off the scale is a `calc()` of one (the composer box
  `calc(var(--radius-panel) * 1.375)` = 22, so 0 stays square, a card's inner header `var(--radius) - 1px`), a pill on a fixed box `min(var(--radius-pill), half its height)`.
  `scripts/ui-lint.py` flags a literal px radius above 3.
  Containers step up (10 → 12 → 16) so nested corners stay concentric.
- Type: `--fs-2xs` 11 … `--fs-2xl` 20. Inputs are at least `--fs-lg` 16 on iOS (smaller zooms the page).
- Dialog widths: `--modal-w-xs/s/m/l/xl/2xl/3xl` = 360 / 420 / 480 / 560 / 720 / 920 / 1080, with `--modal-gutter` 24 to the screen edge.
  Grow L through 3XL by viewport width, including short laptops: ≥960 → 640 / 840 / 920 / 1080, ≥1200 → 680 / 896 / 1000 / 1120,
  ≥1440 → 744 / 976 / 1152 / 1280, ≥1680 → 800 / 1080 / 1280 / 1440. At ≥960 wide, height caps scale independently at 860px (×1.15) and 1040px (×1.3).
  Forms (XS–M) keep their width. Use L for lists, XL for dense or multi-column pickers and editors.
  Settings is the exception: `min(2xl, 960px)` (a 680px pane beside the 220px nav), since its rows are a label and a right-aligned control and a wider pane only adds blank room between them.
- Center all palettes, including search and commands, on both axes. At ≤640px keep them as bottom sheets.
- Blocking dialogs and palettes share `.modal-scrim`: dim plus 4px backdrop blur, dim only with reduced transparency. Keep drawers and anchored menus separate.
- Stacking: page layers `--z-popover` 20, `--z-dock` 25, `--z-droplayer` 30, `--z-notice` 40 (a pane's own toasts), `--z-drawer-scrim` / `--z-drawer` 49 / 50;
  dialogs `--z-scrim-1..5` / `--z-modal-1..5`; above them `--z-toast` 100 (the global toast strip), `--z-dropdown` 110, `--z-lightbox` 120, `--z-tooltip` 130.
  Anything that crosses components uses a token; a raw 0-9 stays inside one component (`ui-lint` flags anything higher without a comment).

### Model logos and connection logos (two marks, never mixed)

- **A model shows its maker** (`ModelLogo`): picked from the model id (`@shared/model-maker`, shared with the server), whichever
  connection runs it, so agy's Claude, a CLIProxy Claude and Claude Code all show the same Claude mark. List rows (the model
  picker), settings fields and the model page draw it in the text colour. In colour only where it stands for one model alone:
  the composer's chip, the icon picker, a reply's model line and the graph view's model cards.
- **A connection shows its own logo** (`ConnectionLogo`), beside its name where the connection itself is the subject: a
  connection card, its edit form, and an agent CLI's account header. Agent CLIs use their official logos (`TOOL_MARKS` /
  `COLOR_MARKS`: antigravity, claude-code, codex); a custom connection uses the one picked in its form (a mark or an uploaded
  image), else the pipaya mark; a built-in provider falls back to its maker. Drawn in its own colours, the one coloured mark
  of its block. In the model picker, group headings and favourite `via` labels stay plain text separated by hairlines so
  connection icons never stack directly above model-row icons and blur section boundaries.
- Never put a connection's logo on a model row, nor tint a maker's mark by connection: the name text and group say where it runs.

### Loading skeletons

- **Few blunt blocks, never a stack of hairlines.** One bone per thing that is coming (a row, a bubble, a line of the reply), at least 16px thick:
  sidebar rows 16px, reply lines 24px, the question bubble 40px. Two lines of a reply are enough; more reads as content.
- Corners: `.skeleton-bar` is `--radius-xs` 4; a 24px line takes `--radius-sm` 8, a bubble the real bubble's `--radius` 12. No pills.
- **Each bone sits where the real thing lands** (measured, not guessed): sidebar bones start on the folder-icon column (x 41) centred in a 32px row (40 on touch);
  the chat's bubble top and first reply line match the loaded transcript (`ChatSkeleton`: bubble at the first bubble's top, the first bar around the reply's first line).
  The swap then changes colour, not layout.
- Colour and motion come from `app.css` only (`.skeleton-bar`, `--sk-i` for the sweep's order, `.skeleton-in` / `.skeleton-out`, held by `skeletonGate`).
  A new skeleton reuses them and gets its own component when it is more than a row (`ChatSkeleton.svelte`).

### Question and tool-call blocks (chat)

Applies to `ToolCard`, `QuestionReply` and the work box. Measured on 320 / 390 / 820 px; all values below are on the 4/8/12/16 scale.

- **A tool call is a line, not a card.** It is built like the work box's summary line above it: 16px kind icon, the tool's name (mono, faint), what it did (mono, dim, the part that is cut), then the time and chevron on the right. Rows are 28px (4 + 20 + 4), icons on the guide line's 24px column, every summary in a box starts on one line (the name column is as wide as the box's longest tool name, 4 to 8ch, `--name-w`; a longer skill name pushes only its own row), and times are right-aligned in a 5ch box so the word before them ends on one line too. No pills, no frames, no tinted badges: the icon says the kind.
- **The summary's icon shows what the box used.** A box whose calls look different (a role's or MCP server's picture, else the tool's glyph) overlaps up to 3 of those looks in first-use order (`ToolStack`): 16px circles 12px apart, the first on top and on the single icon's place over the guide line, glyphs 11px on `--bg-active`, a 1.5px moat cut out of the next circle (a mask, so it reads on hover too). One look (eight bash calls, one subagent) stays the plain 16px icon; the words already count the rest, so there is no "+N".
- **One red word, no marks.** No check for work that went fine, no cross for a failure. A folded box says a failure once: a red "실패" / "N개 실패" in the time's size after its summary . Opened, a failed call keeps its colours and says how it ended in a short red word by its time ("종료 코드 2", "실패"; a skipped call says "실행 안 됨" in the faint colour); its output is not tinted. A waiting call turns icon and name to the warn colour and its question is the one framed block (warn border) under it. Running is three dots. A shell summary drops a leading `cd <dir> &&` (`splitCd`), hovering it says the whole line.
- **Opened**, a call's body (command, diff, output) hangs 24px in, under the name, 8px above the next line. Show the full target or command once, in the body, instead of repeating the summary. Do not present edit offsets as file line numbers. A failed edit leads with the error and labels the neutral diff as an attempt. A thought on its own uses the box title; in a mixed box it has a brain icon. Its text uses the dim colour (no italic: Hangul has no italic face).
- **Question block** (`.reply`): keep the waiting frame amber, the surface neutral. Padding 12, groups 12 apart, left and right edges of the question, options and input all on the same 12px line. Show sending and failure status outside the inert controls.
- **Short ordered answers** (2–8 steps, up to 10 characters each, no descriptions) use the scale bar above. Keep the recommendation sparkle independent of selection. For questions, arrow keys only move focus; Enter or Space confirms.
- **Other options** are equal-width buttons, at least 40px high (44 on touch). Two or three short answers (8 characters or fewer, the recommended one counts 2 more) share a row, four short ones make a 2x2, anything else is one per row. Stack three columns at 400px of available space or less, two at 300px. Align checkboxes with the first line above descriptions.
- **Recommended** answer: a 14px sparkle leading its text, in the warn colour. The button itself looks like the others, so it never reads as "already chosen". **Chosen** answer: a green hairline, light tint and check.
- **Input**: 40px high with the send arrow *inside* its right end (32px, 4px inset on three sides), hidden until there is text. The same control for typing and for "save" (check icon) in a multi-question block.
- **Steps** (several questions): up to 4 are numbered 28px circles joined by 16x2px lines, centred; answered = green outline and check, current = filled neutral (green with a check if answered), ahead = grey outline. From 5 questions on it is `‹ 3 / 8 ›` between two 28px arrows. Every circle and arrow carries `.tap`. The row is 28px and 12px above the question. Arrow keys move between tabs. Advancing after an answer focuses the new question, not an option.
- **Input space.** In a multi-question block with free text, a question without an input holds the input's 40px. Allow the height to grow with the options and descriptions.
- **Answers can be given in any order**: after an answer the block goes to the next unanswered question, else the first unanswered one before it; it sends only when every question has an answer.
- **Follow-up suggestions**: plus to fill the composer, standard icon button with an arrow to send directly. Both have separate 44px touch targets. **Side questions** (`/btw`): give the question a full row up to 600px pane width. It scrolls after three lines, separately from the answer, which follows rendered content until the reader scrolls up.
- **Composer footer** (`StatusLine`): when no readings are visible, center the lone setup button under its own input. Keep the row height and hit area stable. With readings, center the badges and visible setup circle as one group by default. Keep explicit start alignment.
- **Chat actions** (`.chat-actions`): message footers and side-question headers use contiguous 32px `sm` buttons on every device. No extra gap or overlapping targets. Keep 14px glyphs beside message metadata and 16px in the header. Bleed only a trailing glyph to the content edge, never a timestamp. Match the side-question card to the composer’s 16px gutters and narrow the inner padding to 12px at 420px.

## 5. Breakpoints and touch

| Query | Meaning |
|---|---|
| `max-width: 860px` | sidebar becomes a drawer, groups show one session at a time (`lib/viewport.svelte.ts`) |
| `max-width: 640px` | phone layout of dialogs and panels |
| `pointer: coarse` | touch: action buttons are always visible, `.tap` adds an invisible 44px hit area |

**Hints belong to the control.** Keep the accessible name or visible label; add `tip` or a more specific `title` on
`IconButton`, `title` on `Button`, or `data-tip` on plain HTML. `ui-lint` rejects native `title` on HTML controls, including `{title}` shorthand. Keep iframe names accessible. `lib/tooltip.ts`
shows one non-interactive text hint after 420ms (90ms for keyboard navigation or a neighbouring control), separates
shortcut keys and flips at the viewport edge. Mouse hints use the last pointer position before opening and stay still; keyboard hints use the focused control. Escape dismisses the hint first. Keep `use:tapTitle` for touch readouts
and dedicated hover cards for rich content. Do not add hints to an already open popup trigger.

**Hover tints only where a pointer hovers.** A `:hover` that only changes a colour (background, border, text) goes inside
`@media (hover: hover)`. On a touch screen the browser keeps `:hover` on the last tapped element, so a bare `:hover` tint
stays on that row and reads as "selected" (it did on the settings nav and the context sheet). Hovers that *reveal*
something (`opacity`, `display` of actions) stay as they are: touch shows those through `pointer: coarse` rules. `ui-lint` flags it as `hover`.

A control smaller than 44px stays visually small but must carry `.tap` (`app.css`), except for contiguous `.chat-actions` where expanding adjacent targets would overlap. Check every change at **1440×900**, **820×1180** (tablet) and **390×844** (phone).

### Mobile bottom sheets (`<= 640px`)

- Choose the phone presentation by task. Keep confirmations (`ConfirmDialog`), status alerts and short single-field prompts centered (`sheet={false}`), content-sized, scrollable if needed, without pull or home-indicator padding. For a paired close or delete confirmation, put the safe action first and give it focus. When a switch changes the consequences, reserve space for both states and expose only the current text to assistive technology. `StatusCard` uses `Modal`’s `keepCentred` so each update or connection step stays centred as its height changes. Expandable forms keep their top edge instead.
- Use bottom sheets for browsing or working (`bottom: 0`, `width: var(--vw)`, top corners `--radius-panel`). Compact actions fit content up to `--sheet-max`; lists, pickers, `Palette` and substantial forms use `roomy` (`--sheet-min` to `--sheet-max`, 60–85% of the zoom-adjusted viewport). Fixed-height dialogs such as Settings use the 85% cap as their height. Keep the footer at the bottom. Keep dropdowns and compact anchored menus (`RowMenu`, `Select`, `SlashMenu`, `SendControls` quick menu, `FindBar`) anchored near their trigger (avoid stacking a second bottom sheet over drawers or settings sheets), and keep `TabOverview` / `Lightbox` full-screen.
- Every bottom sheet (`sheet={true}` and not `full`) carries the shared top grabber bar (`.sheet-handle::before`, `38×4px`, `top: 6px`, `--border-strong`) and pull-down-to-dismiss (`use:sheetPull` in `lib/sheet.ts`, supporting `<dialog>`, `[role="dialog"]`, `[role="alertdialog"]`, and `[data-sheet-root]`). Desktop (`> 640px`) and full-screen `100dvh` sheets (`full`) hide the grabber (`pull={sheet && !full}`).
- Every bottom sheet clears the home indicator via `safeArea` on `<Modal>`, `<DialogFooter safe>`, or explicit `calc(... + var(--sab))` on its lowest band — never double-padded when embedded inside a `safeArea` modal. Full-screen overlays (`Lightbox`, `full` sheets) also clear `--sat` at the top.

## 6. How to measure (do not guess)

Eyeballing a screenshot hides 1–2px errors. Measure the DOM, then draw rulers on a plain screenshot.

1. Start the worktree's own pair: `.agents/bin/dev-up.sh` (never a fixed port or someone else's server).
2. Seed data so every row type exists (a folder with a conversation, a closed one, a terminal, a split tab with two panes).
3. Make hover-only controls visible for the shot:
   `.side .dirnew,.side .listbtn{opacity:1!important} .side .acts{display:flex!important}`
4. Read centres with `getBoundingClientRect()` on the **svg/img** inside the control (`left + width/2`), not on the button. Compare columns; they must agree to the pixel.
5. Draw: vertical lines at each column centre, a top ruler with the gap between neighbours, a left ruler with element heights (teal) and spaces (magenta).
   `python3 scripts/ui-rulers.py <name> [--seed]` does steps 3–5 for the sidebar and prints the numbers (`--seed` creates the sample rows).
6. Report BEFORE / AFTER side by side, plain (no guides) **and** with rulers, with the numbers.

For a clean dev client, `memcap -- python3 scripts/ui_capture.py entry` takes the six desktop, tablet and phone PNGs
(light and dark) in `tmp/shots/`. Use `--theme light --size phone` for a single case. `--click` is repeatable; set
`--ready` to a selector that appears **only after the target data has rendered**. A stable empty shell is not proof of readiness.
For a connected fixture, import `capture` with `PYTHONPATH=scripts` and call `capture(page, path, selector)` on the
existing Playwright page. Reuse the browser, use a fresh context for independent fixtures and avoid fixed sleeps.
The helper waits for fonts and stable geometry and masks password, token, pairing-code and `[data-capture-mask]` controls;
use only synthetic data and pass additional Playwright locators via `mask=[...]` for any other sensitive fields.
When several worktrees share a heavy-job lock, hold it for the browser batch only, not image annotation. Rerun just the
changed screens with `scripts/ui-pairs.py --only main,graph` before the integrated audit. Never reuse a prior frame as a fresh check.

### Left/right margin audit

Every dialog band (header, search strip, body, footer, list rows) must start and end at the gutter: **24 (phone 16) + the modal's 1px border**.
Popovers that are lists (`Palette`, queue) use a fixed **16**: their rows start at 16, so the title and the close glyph do too. A settings window's body starts
after its nav column (nav right edge + the same gutter); the nav's icons and group labels start on the window's gutter too (nav 12 + row 12 + 1px border = 25, the title's and search field's line). Measure the content (text range or control box), not a scroller: a scroller that gives 4px of focus-ring room
and takes it back with `margin: 0 -4px` still has its content on the gutter. Ellipsised and wrapped text is judged by its box.
Checked at 1440 / 820 / 390, light and dark: 223 bands over 29 screens, 0 off-rule sides (extension dialogs and panels included, all routed through the shared `<Modal>`).

### The conversation column (main screen)

Before the first message, center the greeting and the single real composer together (640px box maximum, 16px side gutters; no hero logo). Once a transcript is present, the same composer docks below it on the usual conversation column.

Header title, the first tab's label, the conversation text, the composer box and the status line share **one left and one right line**: 16px from the pane
(on a wide pane the column is 760px, centred, so the line is wherever the column starts). Do not give the composer or the status line its own narrower side
padding in a narrow pane (it used to step down to 8 and stood 8px out from the text). The tab strip pads 8px and a tab 8px, so the first icon is at 16.
**One top row** (wider than 600px): the tab strip is drawn inside the header's 44px row (`Header` `merged`), and the row says nothing twice. The title is on the open tab only, which therefore stays up to 240px wide while the others shrink
(`TAB_OPEN_MIN`), and is renamed there. At the right stay the count and the folder's own name (at most 240px or 24% of the row, the whole path in its tooltip), or a split tab's name. A phone keeps two rows, the title and path above the strip.
The tab strip (wider than 600px) is a browser's: the bar is `--bg-tabbar`, a step below the page, and the header above it takes the same tone (one chrome band,
like a browser's title bar over its tabs; a white header over a grey strip read as three stacked tones). One `--tabbar-line` hairline closes
the row, running from under the sidebar's brand row to the window's right edge at the same height. The tabs are 28px pills (8px corners) centred in it, 4px apart. The front tab is a grey pill set into the strip:
`--bg-tabbar-on` (the strip mixed 12% toward `--text`), no ring or shadow, clear of the strip's bottom hairline; filled, never outlined. A group is a tray on the tabs' own row: 28px, 8px corners, a faint `--bg-tabbar-group` fill (the strip 5% toward `--text`, under hover's 8%), no ring. Its chips are tabs in all but name (28px, 8px padding, edge to edge, no inset), so the open one is the same `--bg-tabbar-on` pill as a lone front tab; one sliding marker covers the tabs and the chips (`.tab.on, .gchip.on`), so moving into or out of a group slides like moving between tabs and the group's icons and text share the tabs' top, bottom and baseline (a ring or an inset box set the group 2px taller and its chips 4px shorter, and read as a misfit). The other tabs have no fill, and hover fills the same pill with `--bg-tabbar-hover` (8% toward `--text`, a step short of the front tab). The × is a round 20px target. Each tab is as wide as its content (icon, handle, title; no minimum, up to 200px, the title ellipsised past that), so the tabs sit
edge to edge. The × appears at the tab's right end while the pointer is on the tab (also with its menu open or the × focused), its glyph 8px in from the pill's edge like the icon on the left, over the end of the title on a backing of the pill's own colour with a 24px fade (`--xbg`), so it needs no room of its own and the icon never turns into a close button: a short title makes a short tab, a tab never changes width on hover, and `+` after the last tab sits against the title instead of past a blank the width of a hidden ×. On touch the × stays after the title, always shown. On a phone-width strip with a mouse, only the active tab keeps that slot; inactive tabs overlay the × on hover or focus as on desktop. A chip inside a group has no ×: in the same place and the same way it shows "그룹에서 빼기" (`unlink`, as on a pane's title bar), which takes the pane out into a tab of its own; on touch and the phone strip that is only in the chip's long-press menu. The strip scrolls when they do not fit. **`+` follows the last tab** (a browser's new-tab button, 8px after the last pill; once the tabs overflow it stays at the strip's
visible edge) and **the tab count is pinned to the bar's right end**, its square on the 16px gutter (both `TabControls`, `part="add"` / `part="count"`). On a phone the strip lists the open tab's whole project, whatever the sidebar has folded, keeps its bar for a single tab (it folds away only with nothing at all to list) and centres the open tab in the strip (a split group's open chip, not its tray): scrolls re-centre on every tab change there, while a wider strip only brings the tab into view (`nearest`), and `prefers-reduced-motion` or the setting makes both jump instead of glide. The same cluster sits at the header's right end, with no gap and both buttons 28px wide (not the header's 32), so the `+` ink and the count's square stand 12px apart and read as one pair.
Inside messages: quote text starts 16px from the column edge (4px neutral rule + 12px inset), a list's text 24px from the column, a user bubble 16px inside. Code and tables fill the column, scrolling inside it rather than widening it. Check
with `tmp`-style scripts that measure each pane's own box, not the window (a split group has one column per pane).

### Things that sit on the conversation column (or on the composer's text line)

- **Toast stacks** centre a shared 400px column within the pane or modal viewport, leaving at least 16px on either side. Left-align messages, keep repeat counts beside the text and trailing controls aligned. Use a neutral countdown ring and a tinted action without an underline.
- **Split panes**: a neutral border marks the active pane; the accent marks the drop destination; a completed pane keeps its green title. Dividers have a 12px hit area centred on the gutter. The centred 4px grip on pane and side dividers scales with its own span (`--split-grip-length`), capped at half the segment. At a T junction, the continuous divider owns the intersection.
- **Terminal**: the screen's text and the key bar's first key start at 16, like the tab label above.
  Its scrollbar is the app's 8px one in `--border-strong` (not xterm's 14px). What floats over the screen stays inside `.view`, above the key bar: the 36px jump-to-bottom button as in a conversation (bottom 12, every screen size) and the connection note (top 12, one wording for the whole outage; a first connection is named only after 400ms). While the connection is lost the helper keys are dimmed and send nothing. An ended shell normally closes its own tab; when that event is late or lost, a strip in the key bar's place says so and offers "터미널 닫기", never a box over the last output.
  On touch screens, hold a word and drag to extend the selection, or adjust either handle after lifting. Copy, line and select-all actions replace the helper keys at the same height so the grid does not reflow. Paste stays beside the arrows. If clipboard access is unavailable, use the system paste menu in the editable preview; the paste button also opens this preview for line breaks and control characters before they reach the shell.
- **Composer**: the text line is 16 (12 in a narrow pane) from the box's inner edge; the reply badge, the file and image strips, the placeholder
  hint and the slash menu's text all start on that same line. Keep Attach centered in its 38px target, as far from the left edge as the rightmost action’s center is from the right edge. Match standalone action centers at 42px with a mouse and 46px on touch (36px / 44px for 32px actions). When Lock is in the attachment menu, leave 4px between Attach and the model picker. Keep the picker’s compact padding rather than spacing its logo like a separate action. With Lock visible, align the visible logo to the action grid. Keep the joined hold control intact. In tight model slots hide the logo before sacrificing the name. Reserve both Mic and Send slots even when Send is hidden. Only the mic moves into the empty slot: typing or clearing the draft must not move Attach, Lock or the model picker, or change which shortcuts fit.
- **Status line**: use `--text-dim` for routine readings. Reserve colour for context usage (80% amber, 95% red) and failed MCP servers (red). Cache and speed colours belong only in the context dialog. In an empty chat, omit context, cache and speed until each has a reading (zero context tokens do not count; positive shares below 0.1% read `<0.1%`); keep the status line, setup button and failure indication in place so the first readings do not shift the composer. What a chat was set up with (instructions, skills, servers, roles, templates, commands) is listed by count under the sliders button (`기타`), outside the scrolling metrics. Use neutral `--text` on `--bg-active` for the open sliders button. Measure the centered group from the first badge to the visible edge of the sliders circle, not its larger hit area. With start alignment, metrics start on the left and the button stays at the right edge.
- **Empty input**: the hint names the keys, never the last prompt (it read as an unsent draft); Up brings that back. At 480px or narrower, Lock is the last entry in the attachment menu. Keep the model immediately after Attach, showing only the reasoning shortcut when idle and no shortcuts while running. The mic stays visible but disabled until voice input is ready. Wider composers keep the padlock beside Attach, away from Send.
- **An answer's foot** (`AssistantMessage`, `transcriptRows` `sameModel`): the model is named on the last answer of a run by the same model and level, so also on the last one before a model or account switch. While an answer is being written it has no foot, and the one before it keeps the name. Time, tokens, cost and buttons wait for hover, focus or a tap.
- **Routine feedback**: keep informational toasts (including repeat counts), queue notices, CLI plan steps and running tool labels neutral. Use neutral ink for read-only labels, side question badges and footers (keep the live caret accented), pending replies, CLI setup badges and extension spinners. On update cards only the progress bar needs the accent. Use weight, arrows and counters for progress; keep success, warning and failure colours.
- **Voice and upload**: keep the toolbar height stable. Use neutral ink for the waveform, pending mic and transcription spinner and label. The red dot identifies live recording. Both voice input and audio attachment use a primary check to finish, not success green. The accent marks only the upload bar, not the percentage. Never draw a zero percent upload as an indeterminate one. Under reduced motion, use a static pattern for unknown progress.
- **Locked composer**: keep the queue interactive above an inset hairline. A single scheduled task needs no index; keep its cadence and next run visible as its title shortens. Keep the draft’s footprint, including attachments, so locking never moves the queue. Center the lock icon and status in the editor; the surface unlocks on press, except for the separate stop target. Only upload and compaction progress need a separate row. Session rows and tabs show the lock alongside the schedule clock, even for the active conversation.
- **Menus that open from the composer** (slash / mention, the held send button, attach, the schedule sheet) share its outer edges, width and corners (`--composer-radius`)
  and start their content on its text line (`--composer-line`: 16, 12 in a narrow pane). While the input has not really grown (the caret's line within 56px of the box's top, the toolbar row
  within 76px: an empty new-chat input, or up to two lines) they keep sitting
  8px above the box. Once the input has grown they open 8px above the place they belong to — the caret's line, the toolbar row, the attach button — covering the input instead of
  climbing above a tall box and being cut off by the pane (`composerPopup`). With less room above than they want (capped at 160px) and more below the anchor, they open 8px below it;
  their height never drops under 96px, so they scroll past that. Backgrounds are opaque, since they cover text.
- **Schedule sheet** (`ScheduleSheet`): one screen for "when". The clock stays folded until the time is pressed; from 560px it opens beside the fields, below that it takes the
  quick choices' place with its numbers beside the dial. The button names the result ("내일 오전 9:00에 예약"). It opens from the toolbar and scrolls inside the room it
  finds there, with the button always in reach.

### Strips, banners and cards that are not a column

Full-width banners (version notice, the connection banner "서버에 다시 연결하는 중…" / "토큰 거부") have **16px** side padding, so a wrapped line keeps its
distance from the edge (the banner had 12). A centred card (update card, confirmations, link card) is judged on being **centred** (left == right within 1.5px) and on its full-width
rows (switch row, progress bar) ending at the dialog gutter. Image and file strips in the composer scroll sideways when they overflow; they never change the box width.
Dark and light are checked the same way (the theme must be confirmed from `data-theme` on every measurement, an unconfirmed theme is not counted).

### Right-edge rule (one line, never two close ones)

Everything you read in a dialog ends on **one** right line and starts on **one** left line. Two edges 2 to 16px apart are always a mistake
(a refresh button at 25 and a delete button at 38 in the same list).
- A control that sits inside a bordered box (card, list, row) ends one padding step inside the box, and **all** controls in that box end on the same line.
  A toolbar above such cards sits on the cards' inner line, not the dialog gutter (`SessionsPanel .row.head`).
- A row of controls that wraps (bulk buttons) wraps; it never overlaps and never leaves one button on a different edge.
- Slider rows use one grid (`RangeField`): track, a 48px value column, and an 88px action column only when there is an action, so the value
  or the action is the row's right edge like a switch.
- A close button's hit box is wider than what you see: measure the glyph. Header padding is `calc(var(--dlg-px) - 9.5px)` so the glyph lands on the body's right edge.

### Icon buttons (one size set, one gap, one bleed)

- **Sizes.** `IconButton` `md` is 38px with a 19px glyph (headers, drawers, modals); `sm` is 32px with a 16px glyph (inline and compact rows).
  A glyph is always an even size in an even box (14 in 20, 16 in 32, 19 in 38); never 13, 15 or 17.
  Do not write a custom 30/32 square for a close button: use `IconButton`.
- **Gap.** Adjacent icon buttons in a header or toolbar sit **4px** apart (`ModalHeader` wraps `actions` and the close button in `.mh-acts` for this;
  the 8px gap between the title and the buttons stays).
- **Right gutter.** The glyph, not the box, lands on the gutter: `md` bleeds `margin-right: -9.5px`, `sm` bleeds `-8px`, each with a comment naming the line it lands on.
  A bleeding button draws its focus ring inside (`outline-offset: -2px`).
- **Touch.** A custom button under 44px gets `.tap` (an invisible 44px hit box on coarse pointers). Not on `.iconbtn`: it is `overflow: hidden` for the ripple, which would clip the box. The status line setup button makes its overflow visible and disables the ripple to keep its 44px target.
- A topbar is 44px + 1px hairline everywhere (app header, sidebar brand row, graph head, extension dock), so the lines meet.

### Extra facts in a tooltip

Facts that only some rows have (a model's abilities and context size) go in the row's native `title`, like the status line's readouts, not in the row and not in a custom popup. A row stays a name and its controls.

### Icon/label pairs (`scripts/ui-pairs.py`)

The sibling check for "an icon and one line of text": every row that puts a line icon beside a label, measured on the painted ink at
device_scale_factor 4 over every screen (`main`, the settings sections, the server tabs, the conversation list, the folder picker, the
model picker, a row menu) at 1440 / 820 / 390. From **1px** apart it is a bug; 0.5px is the half-pixel limit. Two labels are exempt and
reported separately as *light glyph*: their ink has no height of its own (`..`, `—`, a lone `.`), so a centred box still paints low.
Rows whose label inherits the body's 1.55 line box are listed as
*fractional line box*: that is what once put the working-directory path 1.5px below its folder glyph, so give the label a whole-pixel
`line-height` (`16px` / `20px` / `24px`, including shared `.btn`, `.section-label`, `.hint`) before hunting anywhere else. Every icon
`<svg>` sets `display: block` (`Icon.svelte` `:where(.ic)` and `.btn svg`) so an icon wrapped in a non-flex `<span>` never rides on the
inline baseline strut; every path in `client/src/lib/icons.ts` is centred on `(12, 12)` in its 24×24 viewBox (`getBBox()` ±0.25); icons
beside text inside even-height controls use even sizes (`12`/`14`/`16`/`18px`); and fixed-height underline tabs mirror `border-bottom: 2px`
with `border-top: 2px solid transparent`. The script measures both element children and bare `TEXT_NODE`s (`Range.getBoundingClientRect()`)
against the inner `<svg>`/`<img>` rect (not its wrapper `<span>`), seeds a favourite model with `--seed`, and opens `dir-picker` before a
chat session so no screen is skipped. A label made only of a light glyph is rewritten rather than exempted: the folder picker's up row reads
"상위 폴더" beside its arrow, with `..` as the faint hint on the right. Only the label right after the icon is compared (a trailing unit
such as `tps` is not beside the glyph), and ink is the rows that reach half of the crop's peak contrast, so the faint background grid
does not count. The script exits 1 when a pair is 1px or more off. Audit result at the time of writing: 224 pairs over every screen at
1440 / 820 / 390, worst 0.88px, none at 1px or more.

### Focus rings (`scripts/ui-focus.py`)

Tabs through every screen (home, a conversation, the tab overview, settings, the model picker, the conversation list) at
1440 / 820 / 390 and checks each focused element's ring: its border box grown by `outline-offset + outline-width` (or a
`box-shadow` ring's spread) against the padding box of every ancestor that clips (`overflow` other than `visible`,
`contain: paint`) and the window. A cut of 0.5px or more is a bug; the script prints the element, the clipping parent and the
sides, saves a screenshot and exits 1. An item that fills a scroll box edge to edge (a strip tab or a group chip)
draws its ring inside (`outline-offset: -2px`); a grid of cards gets padding in its scroll box the ring fits in
(the tab overview's `.body` pads 8px on top for the 2px focus outline + 4px offset). A strip that scrolls brings a
focused item into view itself (`TabBar` `reveal`): a chip inside a nested scroll box is not scrolled to by the browser.
`--seed` adds the conversations, a terminal and a split tab the screens need (`--echo` also runs a tool call, for the work box
and the answer's foot); `--only` picks screens, `--theme light` spot-checks the light theme. Each screen starts with fresh browser storage and must reach an identifiable element on the
intended surface. A missing screen, an exhausted Tab budget or no measured rings fails the run, not just a clipped ring.
Coverage includes all settings panes and search, nested server/connection/model forms, icon and catalog grids, unsaved
changes, MCP/role/schedule forms, extension settings and marketplace, graph details and chat preview, and context source rows.
Use `--seed --echo` for the tool transcript as well; `--seed` alone does not create it.

### Alignment lint (finds the misses by itself)

Walk each screen and compare the **edges** of everything that has a border or fill (inputs, buttons, cards, rows):

- two edges that differ by 1 to 8px (e.g. a search field ending at 1445 and a form ending at 1419) are a misalignment;
- a vertical gap between two stacked boxes that is not a multiple of 4 (ignoring a 1px hairline) is off the scale.

Run it for every screen at 1440 / 820 / 390 and treat any hit as a bug. A **right-edge cluster** check also runs: collect the right edge of every visible control and text, merge edges within 1px, and report any pair 2 to 16px apart. Scroll-strips of chips and switches are exempt (they have no shared edge).
Screens to cover: every settings tab, the server form (add / edit), conversation list (all / folder / selected),
skills, commands, folder picker, palette, confirmations (close, link, extension confirm / input / select), queue, file preview,
sidebar, header, tab bar, composer, status line, messages, terminal, split tab.

## 7. Process rules

- A spacing change is a UI change: follow "결과물 이미지" in `AGENTS.md` (before/after images, all three viewports when it touches shared components).
- Change a **shared component** (`Modal`, `Button`, `SettingRow`, `SearchField`, `Segmented`, …) only together with a check of every screen that uses it. Prefer fixing the token or the component over per-screen overrides.
- Do not fix a misalignment with `margin-left: -1px` or `translate`. Find the box that is the wrong size and fix that. If a nudge is unavoidable, comment what it aligns to.
- New values go into this file when they become a rule.
- Markdown in messages: blocks are **12px** apart, a heading **24px above / 8px below**, list items 4px; all in px (em values gave 12.75 / 14.25 / 23.8 / 9.1px).
- Tokens in a sent message (`TokenText`: `$[provider/model]`, `@name`, `#imageN`, `#path`, `/skill:x`, `/prompt:x`) and inside the composer (`ComposerEditor`) share one atomic inline chip shape: `0.88em`, `--radius-xs` (4px), `1px 0.4em` padding, a 1px inset ring of their hue, and `line-height: 18px` (20px box). Model chips keep the picker’s coloured `ModelLogo` at 12px in both places. Show the model name without the `$` search trigger. Session mentions keep `@` beside the current agent’s coloured logo (14px in search, 12px in chips); groups and extension mentions have no model mark. `@name` uses a calm neutral chip (`--mark-mention`, weight 600) so activity dots read cleanly without clashing with a coloured fill; image, file, skill and prompt chips carry a 12px dimmed icon (`image`/`file` drop the leading `#`). At 0.88em the 20px chip stays under the 24px line box of both `UserMessage .txt` and `ComposerEditor`, so chips on wrapped lines never touch. A file chip in a sent message or a reply (`.tok.file`, `.wd-file`) is an inline `<span role="button">`, not an atomic box: its path continues the line and breaks at the right edge (`word-break: break-all`, sliced fragments) instead of jumping whole to the next line. Message bodies (`.md`, `.bubble`) use `word-break: normal` so Korean fills the line rather than wrapping a whole word early (app.css `keep-all` stays for UI copy).
- Text rows whose height adds up (conversation list, settings rows) use a whole-pixel `line-height` (20px), so a row is 36 + 1px hairline, never 37.14.
- Run `python3 scripts/ui-lint.py` before committing a style change; it must print `clean` (enforces spacing, radius, z-index including template/TS literals, defined CSS tokens even with fallbacks, `--vw`/`--dvh` viewport tokens instead of raw `100vw`/`100vh`/`NNdvh`, and shared `Modal`/sheet infrastructure instead of hand-made mobile bottom sheets).
- Standalone file/media/empty stages (`WorkspaceFilePane .stage`) sit on an optical 2:3 vertical grid (`minmax(0, 2fr) auto minmax(0, 3fr)`) so cards rest slightly above geometric midpoint on both desktop and phones, and loading/error/content states appear on the same vertical line without jumping. Mobile comment/action sheets always route through `<Modal sheet>` + `<DialogFooter>` rather than hand-made fixed drawers.
- **Settings groups** (`SettingGroup.svelte`): lead with the everyday controls and the new-chat model. Collapse secondary preferences and task-specific models into native disclosures with a 48px summary. Show hover and press on the chevron without tinting the hit area; keep the keyboard focus outline. Keep fields mounted for drafts and label jumps, index search independently, and reveal the target before measuring its scroll position. A broken model or failed save opens its group.
- **Settings nav** (`SettingsNav.svelte`): device sections are direct rows, with one divider before the server picker. Start the server selector at the section icons and fill the space up to the add button. Center the server name, open list and option labels on the selector, with alerts and the chevron at the trailing edge of the trigger. The picker marks the open server in its list. The header badge names the actual settings target on server pages, including phone detail pages where the picker is hidden. A monitor identifies the bundled server and a server icon identifies other connections. Desktop search sits beside the title; phone search is below it. Every section row and tree row is **32px** (38px for a touch tab on a phone), one line, no description under the label (the pane header shows it; the row's tooltip repeats it). A section with children has one fold button at the row's right end, a 24x24 box around a centred 14px chevron (chevron centre 19px from the row's edge, like the 19px icon's 12px inset on the left), so its focus ring is a small square around the glyph: **down = open, right = folded**, the same chevron as the sidebar's folders. The count of a folded section is a quiet `.cbadge` in a fixed 20px column right before the arrow (same column rule as the sidebar's counts), display only (`pointer-events: none`, not a control, so it is never focused and a click on it reaches the section button): badge centre 46px and arrow centre 19px from the row's right edge on every row, with or without a badge, one or two digits. MCP and 확장 start folded (`lib/settings-fold.ts`). Keep the parent tab selected and reachable when its child is hidden; the 601–760px tab strip omits the tree from arrow-key navigation.

## 한국어 요약

- 간격은 **4 / 8 / 12 / 16 / 24**만 씁니다. 그 밖의 값(10, 6, 14, 22 …)은 이유를 주석으로 남깁니다. 1px(구분선, 행 사이)과 측정으로 정한 정렬 값, 안전 영역(`--sat` 등)은 예외입니다.
- 행 높이는 **32px**, 같은 블록 안 행 사이는 **1px**, 블록 사이는 **4px**, 폴더 사이는 **12px**입니다.
- 사이드바(288px)는 열의 **중심** 기준으로 **20px** 간격입니다: 화살표 28, 폴더 아이콘 48, 탭·하위 대화·분할 패널 아이콘 68(하위 폴더 안에서는 88), 목록 버튼 236, `+`/`⋯`/↺ 256. 카드는 사이드바 끝에서 8px, 카드 안쪽 첫 열·끝 열은 카드 끝에서 12px입니다. 우측 버튼은 20px, 마진 없음입니다.
- 설정은 자주 쓰는 항목과 새 대화 기본 모델을 먼저 표시합니다. 세부 옵션은 48px 요약 행으로 접되 초안과 검색을 유지하고, 바로가기·검색 결과·모델 오류가 가리키는 항목은 펼칩니다.
- 설정 왼쪽 내비: 모든 행 32px 한 줄(설명은 목록 제목 옆과 툴팁에만, 상세에서는 뒤로 화살표와 상세 제목 한 줄로 교체), 접기 버튼은 14px 화살표를 감싼 24x24(포커스 링은 화살표 둘레 정사각형, 화살표 중심 오른쪽에서 19px)이고 방향은 펼침 아래 v, 접힘 오른쪽 >(사이드바 폴더와 같음), 접힌 섹션의 개수는 화살표 바로 앞 20px 칸의 약한 배지입니다(표시 전용, 포커스·클릭 대상 아님, 배지 중심 오른쪽에서 46px, 화살표 19px 고정).
- 눈대중으로 맞추지 말고 DOM의 아이콘 중심을 재서 맞춥니다(6장). 결과 보고는 수정 전/후를 가이드 있는 것과 없는 것으로 나란히, 숫자와 함께 냅니다.
- 공용 컴포넌트를 바꿀 때는 그것을 쓰는 모든 화면을 확인하고, 데스크톱 1440 · 태블릿 820 · 모바일 390 세 크기에서 확인합니다.
- 맞춤용 `margin: -1px`이나 `translate`로 땜질하지 않습니다. 크기가 틀린 박스를 고칩니다.
- 모델 로고(`ModelLogo`)는 연결과 관계없이 모델을 만든 회사의 로고를 씁니다. 목록에서는 글자색으로 표시합니다. 연결 로고(`ConnectionLogo`)는 연결 자체가 주인공인 자리(연결 카드·편집 폼·CLI 계정 헤더)의 연결 이름 옆에만 표시합니다. 모델 선택 모달의 그룹 헤더와 즐겨찾기 연결명은 아이콘 없이 텍스트와 구분선으로 나눠 모델 행 아이콘과 겹치지 않게 합니다. CLI 연결에는 공식 로고를, 직접 만든 연결에는 사용자가 고른 로고를 씁니다. 로고를 고르지 않은 연결에는 pipaya 로고를 씁니다. 모델 행에 연결 로고를 붙이거나 연결마다 모델 로고의 색을 바꾸지 않습니다.
- 색만 바꾸는 `:hover`는 `@media (hover: hover)` 안에 둡니다. 터치에서는 마지막으로 탭한 행에 hover가 남아 선택된 것처럼 보입니다(`ui-lint`의 `hover`).
- 펼친 카드·그룹 카드 안쪽은 위·아래·좌우 여백을 같게 하고, 안쪽 행 사이 간격은 바깥 카드 사이와 같게 합니다. 부모가 `gap`을 주면 자식은 마진을 더하지 않습니다.
- 로딩 스켈레톤: 얇은 선 여러 줄 대신 굵은 블록 몇 개(사이드바 16px, 답변 줄 24px 두 줄, 질문 버블 40px)를 씁니다. 모서리는 4 / 8 / 12, 알약 모양은 쓰지 않습니다. 각 블록은 실제 내용이 놓일 자리에 재서 맞추고(사이드바 x 41, 버블 위치·첫 답변 줄), 색·움직임은 `app.css`의 `.skeleton-bar`만 씁니다.
- 질문·도구 호출 블록: 상태는 색으로 말하고 칩은 쓰지 않습니다(실행 중·준비 중·실행 안 됨만 칩). 실패는 빨간 테두리와 빨간 글씨, 대기는 주황 테두리. 짧은 단계형 보기는 `Segmented` 선택 막대, 나머지 보기는 같은 폭의 최소 40px 버튼(터치 44px), 추천은 글자 앞 반짝이, 고른 답은 초록 테두리와 체크, 입력창 안에 보내기 화살표. 여러 질문은 28px 번호 원(4개까지)을 선으로 이은 단계 표시, 5개부터는 `‹ 3 / 8 ›`. 직접 입력이 없는 탭에서도 입력창 자리를 유지합니다.

## Rail projects (collapsed sidebar)

The rail reads `app.blocksByServer` (so pinned-only servers and empty hand-made projects stay). A standalone folder is a 44px tile (`.agent.dir`, the sidebar’s `ProjectMark` at 24px). An open project is a hairline tray `.proj-group` (48px, 4px padding and gap, `--radius` around 8px tiles): a 28px header with the same mark at 20px, then one 38px tile per folder (git members by branch, hand-made members by chosen icon at 20px or by name). A folded project is one 44px tile with a centred 24px project mark and a stacked-card bar. Pinned folders use `PinMark` at the centred glyph’s corner, anchored to a shrink-wrapped `.rail-mark` rather than the surrounding button. The active bar sits on the rail edge: `left: -6px` (tile), `-7px` (folded, 1px border), `-9px` (inside the tray). Initials use whole code points (`rail-model.ts`), `?` when blank. Members without a custom name use the branch or folder leaf, with two initials for hyphenated ASCII names so `shop-web` and `shop-api` stay distinct.
