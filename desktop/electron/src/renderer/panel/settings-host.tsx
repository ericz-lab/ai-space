/**
 * The client's settings inside the panel's Settings page (docs/electron-desktop.md#settings): the
 * panel's own Settings page lists one item of the client's, "Desktop Client", after its own sections
 * and hands the client an empty element for it (src/web/settings-host.ts); it also hands the client
 * an element under the pet row of its General (`slots`, `PET_SLOT`) for the desk pet's rows. This is
 * the client's side of that: `window.__panelHost.settings` with the item (`groups`), the slot
 * (`slots`), and what is drawn into the elements the panel gives (`mount`, `unmount`), from the
 * client's state as the window's page gets it.
 *
 * The bridge is frame-bridge.ts (messages to the window's page, which passes only the channels of
 * src/shared/client-settings.ts `SETTINGS_TAB_CHANNELS`); a page without one (a browser) never
 * shows the group.
 */
import { createRoot, type Root } from "react-dom/client";
import { HOST_EVENT } from "../../../../../src/web/settings-host.ts";
import { CLIENT_PAGE_KEY, clientSectionOfKey, PET_SLOT } from "../../shared/client-settings.ts";
import type { Lang } from "../../shared/i18n.ts";
import type { ClientState } from "../../shared/state.ts";
import { space, StateContext, words } from "../shell/bridge.ts";
import { ClientPage, clientGroup, DeskPetRows } from "../shell/ClientSettings.tsx";

/** The page's language until the client's state says it: the panel's saved one (the client's, when it names one). */
function guessLang(): Lang {
  try {
    const saved = localStorage.getItem("panel-lang");
    if (saved === "zh" || saved === "en") return saved;
  } catch {}
  return /^zh\b/i.test(navigator.language) ? "zh" : "en";
}

function install(): void {
  let state: ClientState | null = null;
  const shown = new Map<HTMLElement, { root: Root; key: string; asked?: string }>();
  const w = () => words(state?.lang ?? guessLang(), state?.brand ?? "AI Space");
  const draw = (el: HTMLElement) => {
    const m = shown.get(el);
    if (!m) return;
    const body = m.key === CLIENT_PAGE_KEY ? <ClientPage focus={m.asked ? clientSectionOfKey(m.asked) : null} /> : <DeskPetRows />;
    m.root.render(state ? <StateContext.Provider value={{ s: state, w: w() }}>{body}</StateContext.Provider> : null);
  };
  const take = (s: ClientState) => {
    const was = state?.lang;
    state = s;
    for (const el of shown.keys()) draw(el);
    // The group's words follow the client's language: the panel reads them again.
    if (was !== s.lang) window.dispatchEvent(new Event(HOST_EVENT));
  };
  space.on("state", take);
  void space.invoke("state.get").then(take);

  window.__panelHost = {
    ...window.__panelHost,
    settings: {
      groups: () => [clientGroup(w())],
      slots: () => [PET_SLOT],
      mount(el, key, asked) {
        const page = key === CLIENT_PAGE_KEY;
        if ((!page && key !== `+${PET_SLOT}`) || !(el instanceof HTMLElement)) return;
        const was = shown.get(el);
        if (was) setTimeout(() => was.root.unmount(), 0);
        el.classList.add("dk-host");
        // A box of its own per mount: the last root's unmount, a moment later, must not clear the new one's (the panel mounts the same element again for another part).
        const box = document.createElement("div");
        box.className = "dk-host-box";
        el.replaceChildren(box);
        shown.set(el, { root: createRoot(box), key, ...(asked ? { asked } : {}) });
        draw(el);
        // The main process knows the client's page is on show (voice looks at the system's permissions only then) and remembers the part asked for.
        if (page) void space.invoke("clientSettings.shown", (asked && clientSectionOfKey(asked)) || "connections");
      },
      unmount(el) {
        const m = shown.get(el);
        if (!m) return;
        shown.delete(el);
        const page = m.key === CLIENT_PAGE_KEY;
        // The panel lets go of the element while it renders itself: a root is not unmounted in the middle of another's render.
        setTimeout(() => m.root.unmount(), 0);
        // Told after the next section (if any) says itself, so a move between sections never reads as none shown.
        setTimeout(() => {
          if (page && ![...shown.values()].some((x) => x.key === CLIENT_PAGE_KEY)) void space.invoke("clientSettings.shown", null);
        }, 0);
      },
    },
  };
}

if (typeof window !== "undefined" && window.space) install();
