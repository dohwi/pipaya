/**
 * Should a pane that just became the focused one move the keyboard into its input box?
 * Yes, except while the user is walking the tab strip with the arrow keys (that walk opens each tab in turn, and taking the
 * focus on the first step would end it after one press), and while focus is in a dialog or menu: the conversation restored
 * just after the page loads used to pull the keyboard out of a search box opened meanwhile. The sidebar's tree is walked
 * the same way (Enter on a row opens it and the arrows go on), so it keeps the focus too.
 */
export function shouldTakeFocus(active: Pick<Element, "closest"> | null | undefined): boolean {
  return !active?.closest('[role="tablist"], [role="dialog"], [role="alertdialog"], [role="menu"], dialog[open], [data-part="sidebar"] nav, [data-part="rail"] .agents, [data-part="workspace-file-pane"], [data-part="workspace-tree"] input');
}

// Clicking plain file text (or a button in WebKit) leaves keyboard events on body. Remember
// the surface, not the line: highlighting can replace its contents before the next key.
const fileSurface = (target: EventTarget | null) =>
  (target as Element | null)?.closest?.('[data-part="workspace-file-pane"], [data-part="workspace-tree"]');
let lastFileSurface: Element | null = null;

export function noteFileFocus(e: Pick<Event, "target">) {
  lastFileSurface = fileSurface(e.target) ?? null;
}

export function fileKeyTarget(target: EventTarget | null) {
  const el = (target as Element | null)?.tagName === "BODY" ? lastFileSurface : fileSurface(target);
  if (!el?.isConnected || el.closest("[inert]")) return null;
  return el.matches('[data-part="workspace-file-pane"]') ? "viewer" : "tree";
}
