/**
 * The centre's tabs and its one split, without React (docs/develop.md#the-centre, Orca's tab row and
 * split; step 3 of docs/develop.md#taken-from-orca). A session's centre holds its conversation
 * (always there, never closed), and the terminal and the preview once opened; it shows one of them,
 * or two side by side. There is no nesting: at most two panes, left and right.
 */

export type CentreTab = "chat" | "terminal" | "preview";
export type Pane = "left" | "right";
/** `open` in the strip's order (the conversation first); `right` is the split's second pane or null; `focus` the pane a tab picked in the strip goes to. */
export type Centre = { open: CentreTab[]; left: CentreTab; right: CentreTab | null; focus: Pane };

export const CENTRE_TABS: readonly CentreTab[] = ["chat", "terminal", "preview"];
/** The split's share of the left pane, kept within these bounds. */
export const SPLIT = { min: 0.25, max: 0.75, initial: 0.5 } as const;

export const initialCentre = (): Centre => ({ open: ["chat"], left: "chat", right: null, focus: "left" });

const isTab = (v: unknown): v is CentreTab => typeof v === "string" && (CENTRE_TABS as readonly string[]).includes(v);

/** A stored centre read back: anything that does not hold together starts over. */
export function readCentre(raw: unknown): Centre {
  if (!raw || typeof raw !== "object") return initialCentre();
  const r = raw as Record<string, unknown>;
  const listed = Array.isArray(r.open) ? r.open.filter(isTab) : [];
  const open = CENTRE_TABS.filter((x) => x === "chat" || listed.includes(x));
  const left = isTab(r.left) && open.includes(r.left) ? r.left : "chat";
  const right = isTab(r.right) && open.includes(r.right) && r.right !== left ? r.right : null;
  const focus: Pane = r.focus === "right" && right ? "right" : "left";
  return { open, left, right, focus };
}

/** The pane a tab is shown in, or null. */
export const paneOf = (c: Centre, tab: CentreTab): Pane | null => (c.left === tab ? "left" : c.right === tab ? "right" : null);

/**
 * Show a tab, opening it when it is not. Shown already: its pane takes the focus. Otherwise it goes
 * to the pane that does not hold the conversation when the centre is split (so asking for the
 * terminal from the conversation keeps the conversation in view), else to the focused pane.
 */
export function showTab(c: Centre, tab: CentreTab): Centre {
  const open = c.open.includes(tab) ? c.open : CENTRE_TABS.filter((x) => c.open.includes(x) || x === tab);
  const at = paneOf(c, tab);
  if (at) return { ...c, open, focus: at };
  if (c.right === null) return { ...c, open, left: tab, focus: "left" };
  const pane: Pane = c.left === "chat" ? "right" : c.right === "chat" ? "left" : c.focus;
  return pane === "left" ? { ...c, open, left: tab, focus: "left" } : { ...c, open, right: tab, focus: "right" };
}

/** Close a tab (never the conversation): a pane that showed it shows the conversation, or the split closes. */
export function closeTab(c: Centre, tab: CentreTab): Centre {
  if (tab === "chat" || !c.open.includes(tab)) return c;
  const open = c.open.filter((x) => x !== tab);
  if (c.right === tab) return { open, left: c.left, right: null, focus: "left" };
  if (c.left === tab) {
    // The other pane stays; the left one takes what is not shown in it.
    if (c.right !== null) {
      const left = c.right === "chat" ? (open.find((x) => x !== "chat") ?? "chat") : "chat";
      return left === c.right ? { open, left, right: null, focus: "left" } : { open, left, right: c.right, focus: "left" };
    }
    return { open, left: "chat", right: null, focus: "left" };
  }
  return { ...c, open };
}

/**
 * Split or join. Splitting puts the conversation on the left and beside it the tab shown (or the
 * first other open tab, or a new terminal when the conversation is all there is), focused. Joining
 * keeps the focused pane's tab.
 */
export function toggleSplit(c: Centre): Centre {
  if (c.right !== null) return { ...c, left: c.focus === "right" ? c.right : c.left, right: null, focus: "left" };
  const other: CentreTab = c.left !== "chat" ? c.left : (c.open.find((x) => x !== "chat") ?? "terminal");
  const open = CENTRE_TABS.filter((x) => c.open.includes(x) || x === other);
  return { open, left: "chat", right: other, focus: "right" };
}

/** A tab picked in the strip: shown in the focused pane, or its own pane focused when it shows already. */
export function pickTab(c: Centre, tab: CentreTab): Centre {
  const at = paneOf(c, tab);
  if (at) return { ...c, focus: at };
  return c.focus === "right" && c.right !== null ? { ...c, right: tab } : { ...c, left: tab };
}

/** The split's share kept within its bounds. */
export const clampSplit = (f: number): number => (Number.isFinite(f) ? Math.min(SPLIT.max, Math.max(SPLIT.min, f)) : SPLIT.initial);

/** Each session's centre, kept in this browser: at most `cap` sessions, the highest ids (the newest sessions; an object's number keys run in order). */
export function keepCentre(all: Record<string, Centre>, id: number, c: Centre, cap = 40): Record<string, Centre> {
  const next: Record<string, Centre> = { ...all };
  delete next[String(id)];
  const plain = c.open.length === 1 && c.right === null;
  if (!plain) next[String(id)] = c;
  const keys = Object.keys(next);
  for (const k of keys.slice(0, Math.max(0, keys.length - cap))) delete next[k];
  return next;
}
