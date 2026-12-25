/**
 * The page a window is shown as (docs/panel.md#built-in-pages): in a browser's tab, the address's
 * (`PAGE`, its query); inside a host's running panel, the host page it is mounted in
 * (host-pages.ts), given by App.tsx around it. Null for a window floating over the launcher. A
 * window shown as a page takes no Escape (it is a tab of its own) and reads what its address says.
 */
import { type ReactNode, createContext, useContext } from "react";
import { PAGE, type PanelPage } from "./panel-link.ts";

/** `search`: a host page's query; none in a browser's tab, whose address (`location.search`) is read where it is needed. */
/** `embedded`: the window is drawn inside a region of the shell (docs/unified-shell.md): no scrim, no focus trap, no close button, no Escape of its own. `icon`: its entry's, for its head, as an app's head has one. */
export type PageInfo = { page: PanelPage | "chat" | null; search?: string; embedded?: true; icon?: ReactNode };

export const PageContext = createContext<PageInfo>({ page: PAGE });

export const usePage = () => useContext(PageContext);

/**
 * Whether a key pressed on `target` is not this window's: embedded, it shares the document with the
 * shell's rail and right pane, whose keys its document-wide listener must leave alone. With the
 * focus nowhere (the body) they stay the window's.
 */
export const keyIsElsewhere = (info: PageInfo, root: Pick<Element, "contains"> | null, target: EventTarget | null): boolean =>
  !!info.embedded && target instanceof Element && target !== target.ownerDocument.body && !root?.contains(target);
