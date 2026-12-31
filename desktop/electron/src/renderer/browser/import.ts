/** The sheet "Import from Chrome": a profile, its sites to tick, and what came of it. Drawn from src/main/browser/chrome-import.ts's view. */
import { type ImportAct, type ImportView, NEW_PROFILE } from "../../shared/browser.ts";

const bridge = (window as unknown as { browserImport: { onView(fn: (v: ImportView) => void): void; act(a: ImportAct): void } }).browserImport;
const at = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const search = at<HTMLInputElement>("search");
const profile = at<HTMLSelectElement>("profile");
const into = at<HTMLSelectElement>("into");
let view: ImportView | undefined;
let listed = "";
let target = "";
const ticked = new Set<string>();

const found = () => view?.sites.filter((s) => s.site.includes(search.value.trim().toLowerCase())) ?? [];

function buttons(): void {
  if (!view) return;
  const go = at<HTMLButtonElement>("import");
  go.textContent = view.busy && view.sites.length ? view.words.importing : `${view.words.import}${ticked.size ? ` (${ticked.size})` : ""}`;
  go.disabled = view.busy || !ticked.size;
}

function list(): void {
  if (!view) return;
  const rows = found().map((s) => {
    const box = Object.assign(document.createElement("input"), { type: "checkbox", checked: ticked.has(s.site), disabled: view!.busy });
    box.onchange = () => {
      if (box.checked) ticked.add(s.site);
      else ticked.delete(s.site);
      buttons();
    };
    const row = document.createElement("label");
    row.append(box, s.site);
    return row;
  });
  at("sites").replaceChildren(...(rows.length || view.busy ? rows : [Object.assign(document.createElement("p"), { textContent: view.words.empty })]));
  buttons();
}

bridge.onView((v) => {
  view = v;
  const w = v.words;
  document.documentElement.classList.toggle("dark", v.dark);
  document.title = document.querySelector("h1")!.textContent = w.title;
  at("body").textContent = w.body;
  document.querySelector("label[for=profile]")!.textContent = w.profile;
  document.querySelector("label[for=into]")!.textContent = w.into;
  search.placeholder = w.search;
  search.setAttribute("aria-label", w.search);
  at("all").textContent = w.all;
  at("close").textContent = v.done ? w.close : w.cancel;
  for (const id of ["folder", "allow"] as const) {
    at(id).textContent = w[id];
    at(id).hidden = v.problem !== "denied";
  }
  profile.replaceChildren(...v.profiles.map((p) => new Option(p.name, p.dir, false, p.dir === v.profile)));
  profile.disabled = v.busy;
  // The person's pick stays while the sheet says the same; another Chrome profile, or an import, names its own.
  const picked = target === `${v.profile} ${v.into}` ? into.value : v.into;
  target = `${v.profile} ${v.into}`;
  into.replaceChildren(new Option(w.intoNew, NEW_PROFILE), ...v.targets.map((p) => new Option(p.name, p.id)));
  into.value = picked;
  into.disabled = v.busy;
  const say = at("say");
  say.className = v.problem ? "bad" : v.done ? "good" : "";
  say.textContent = v.problem ? w[v.problem] : v.done ?? "";
  // Another profile's list, or this one's first: what was brought last time is ticked. Ticks made since stay.
  const now = v.sites.length ? v.profile : "";
  if (now !== listed) {
    listed = now;
    ticked.clear();
    for (const s of v.chosen) if (v.sites.some((x) => x.site === s)) ticked.add(s);
  }
  list();
});

search.oninput = list;
profile.onchange = () => bridge.act({ do: "profile", dir: profile.value });
// All of those on show, or none of them when they all are ticked.
at("all").onclick = () => {
  const shown = found();
  const every = shown.every((s) => ticked.has(s.site));
  for (const s of shown) if (every) ticked.delete(s.site); else ticked.add(s.site);
  list();
};
at("import").onclick = () => bridge.act({ do: "import", sites: [...ticked], into: into.value });
at("folder").onclick = () => bridge.act({ do: "folder" });
at("allow").onclick = () => bridge.act({ do: "allow" });
at("close").onclick = () => bridge.act({ do: "close" });
document.onkeydown = (e) => { if (e.key === "Escape") bridge.act({ do: "close" }); };
