/**
 * The client's settings inside the Settings tab (docs/electron-desktop.md#settings): the panel's
 * own Settings page lists the client's sections as a second group of its navigation and hands the
 * client an empty element for the one picked (src/web/settings-host.ts). This is the client's side
 * of that: `window.__panelHost.settings` with the group (`groups`) and the section drawn into the
 * element the panel gives (`mount`, `unmount`), from the client's state as the window's page gets it.
 *
 * Only the Settings tab's page has the bridge (src/preload/page.ts, given to that tab alone, with
 * the channels of src/shared/client-settings.ts `SETTINGS_TAB_CHANNELS`); in the panel's frame
 * and every other page there is none, so nothing is added and a browser never shows the group.
 */
import { createRoot, type Root } from "react-dom/client";
import { HOST_EVENT } from "../../../../../src/web/settings-host.ts";
import { clientSectionOfKey } from "../../shared/client-settings.ts";
import type { Lang } from "../../shared/i18n.ts";
import type { ClientState } from "../../shared/state.ts";
import { space, StateContext, words } from "../shell/bridge.ts";
import { ClientSectionBody, clientGroup } from "../shell/ClientSettings.tsx";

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
  const shown = new Map<HTMLElement, { root: Root; key: string }>();
  const w = () => words(state?.lang ?? guessLang(), state?.brand ?? "AI Space");
  const draw = (el: HTMLElement) => {
    const m = shown.get(el);
    const id = m && clientSectionOfKey(m.key);
    if (!m || !id) return;
    m.root.render(state ? <StateContext.Provider value={{ s: state, w: w() }}>{<ClientSectionBody id={id} />}</StateContext.Provider> : null);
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
      mount(el, key) {
        const id = clientSectionOfKey(key);
        if (!id || !(el instanceof HTMLElement)) return;
        const was = shown.get(el);
        if (was) setTimeout(() => was.root.unmount(), 0);
        el.classList.add("dk-host");
        shown.set(el, { root: createRoot(el), key });
        draw(el);
        // The main process knows which of the client's sections is on show (voice looks at the system's permissions only then) and remembers it.
        void space.invoke("clientSettings.shown", id);
      },
      unmount(el) {
        const m = shown.get(el);
        if (!m) return;
        shown.delete(el);
        // The panel lets go of the element while it renders itself: a root is not unmounted in the middle of another's render.
        setTimeout(() => m.root.unmount(), 0);
        // Told after the next section (if any) says itself, so a move between sections never reads as none shown.
        setTimeout(() => {
          if (!shown.size) void space.invoke("clientSettings.shown", null);
        }, 0);
      },
    },
  };
}

if (typeof window !== "undefined" && window.space) install();
