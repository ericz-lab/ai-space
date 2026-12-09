/**
 * A dashboard on the pages port: the dashboard alone, in any browser (served by src/kinds/data
 * through src/shell.ts), with a print button. `#block-<id>` scrolls to that block.
 */
import type { DashData } from "../../../../space/pages/kinds/data/engine.ts";
import { publicLang, readData } from "../../shared/public.ts";
import { Dashboard } from "./dash.ts";
import { STRINGS } from "./strings.ts";

const lang = publicLang();
const words = STRINGS[lang];
const t = (key: string, vars?: Record<string, string | number>) => {
  const k = vars?.n === 1 && `${key}.one` in words ? `${key}.one` : key;
  const s = words[k] ?? STRINGS.en[k] ?? key;
  return vars ? s.replace(/\{(\w+)\}/g, (m, n: string) => (n in vars ? String(vars[n]) : m)) : s;
};

const view = new Dashboard({ host: document.getElementById("app")!, data: readData<DashData>(), lang, t, href: (p) => p, standalone: true });

const show = () => {
  const id = /^#block-([A-Za-z0-9_-]{1,40})$/.exec(location.hash)?.[1];
  const el = id ? view.blockEl(id) : undefined;
  if (el) view.reveal(el);
};
if (location.hash) requestAnimationFrame(() => requestAnimationFrame(show));
window.addEventListener("hashchange", show);
