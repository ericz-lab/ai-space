/** The browser window's bar: the spaces, the tabs of the one on show, the address, and the strip that says who has a task's page. Drawn from src/main/browser/window.ts's view. */
import type { BrowserAct, BrowserView } from "../../shared/browser.ts";

const bar = (window as unknown as { browserBar: { onView(fn: (v: BrowserView) => void): void; act(a: BrowserAct): void } }).browserBar;
const at = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const spaces = at("spaces");
const tabs = at("tabs");
const address = at<HTMLInputElement>("address");
const strip = at("strip");
const CROSS = "M4 4l8 8M12 4l-8 8";
const PLUS = "M8 3v10M3 8h10";
const DOTS = "M3.5 8h.01M8 8h.01M12.5 8h.01";
let shown = -1;
/** The person is typing an address: the page's own does not replace it. */
let typing = false;
/** The profile whose name is being typed: the spaces are not drawn again under it. */
let naming: string | undefined;

function icon(path: string, label: string, act: BrowserAct): HTMLButtonElement {
  const b = document.createElement("button");
  b.className = "icon";
  b.title = label;
  b.setAttribute("aria-label", label);
  b.innerHTML = `<svg viewBox="0 0 16 16"><path d="${path}"/></svg>`;
  b.onclick = () => bar.act(act);
  return b;
}

function nameBox(id: string, name: string, label: string): HTMLInputElement {
  const box = Object.assign(document.createElement("input"), { className: "naming", value: name, maxLength: 40 });
  box.setAttribute("aria-label", label);
  const end = (text: string) => {
    if (naming !== id) return;
    naming = undefined;
    bar.act({ do: "name", space: id, text });
  };
  box.onkeydown = (e) => {
    if (e.isComposing) return;
    if (e.key === "Enter") end(box.value);
    else if (e.key === "Escape") end("");
  };
  box.onblur = () => end(box.value);
  return box;
}

for (const id of ["back", "forward", "reload", "import"] as const) at(id).onclick = () => bar.act({ do: id });
address.onfocus = () => address.select();
address.oninput = () => { typing = true; };
address.onblur = () => { typing = false; };
address.onkeydown = (e) => {
  // Enter that ends an input method's word is not the address's.
  if (e.key !== "Enter" || e.isComposing) return;
  bar.act({ do: "go", text: address.value });
  typing = false;
  address.blur();
};

/** The profiles, "+" for another, and after them the agents' tasks. */
function drawSpaces(v: BrowserView): void {
  if (naming !== undefined && naming === v.naming) return;
  naming = v.naming;
  spaces.setAttribute("aria-label", v.words.spaces);
  const chip = (s: BrowserView["spaces"][number]) => {
    const box = document.createElement("div");
    box.className = "space";
    if (s.id === v.naming) {
      box.append(nameBox(s.id, s.name, v.words.profileName));
      return box;
    }
    const on = s.id === v.space;
    const go = Object.assign(document.createElement("button"), { className: "title", title: s.profile ? `${s.name} · ${s.profile}` : s.name });
    go.setAttribute("aria-pressed", String(on));
    if (s.who) go.append(Object.assign(document.createElement("i"), { className: `dot ${s.who}` }));
    go.append(s.name);
    // Said only where there is a choice.
    if (s.agents && v.spaces.filter((x) => !x.who).length > 1) go.append(Object.assign(document.createElement("span"), { className: "ai", textContent: "AI", title: v.words.forAgents }));
    go.onclick = () => bar.act({ do: "space", space: s.id });
    if (!s.who) box.oncontextmenu = () => bar.act({ do: "menu", space: s.id });
    box.append(go, ...(on ? [s.who ? icon(CROSS, v.words.endTask, { do: "end", space: s.id }) : icon(DOTS, v.words.profileMenu, { do: "menu", space: s.id })] : []));
    return box;
  };
  spaces.replaceChildren(...v.spaces.filter((s) => !s.who).map(chip), icon(PLUS, v.words.newProfile, { do: "newProfile" }), ...v.spaces.filter((s) => s.who).map(chip));
  const box = spaces.querySelector<HTMLInputElement>(".naming");
  box?.focus();
  box?.select();
}

bar.onView((v) => {
  document.documentElement.classList.toggle("dark", v.dark);
  tabs.replaceChildren(
    ...v.tabs.map((t) => {
      const tab = document.createElement("div");
      tab.className = "tab";
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", String(t.id === v.active));
      const title = Object.assign(document.createElement("button"), { className: "title", textContent: t.title || v.words.newTab, title: t.title });
      title.onclick = () => bar.act({ do: "tab", id: t.id });
      tab.append(title, icon(CROSS, v.words.closeTab, { do: "close", id: t.id }));
      return tab;
    }),
    // A task's pages are its own: a new tab is the person's, and is made among a profile's.
    ...(v.task ? [] : [icon(PLUS, v.words.newTab, { do: "new" })]),
  );
  drawSpaces(v);
  for (const id of ["back", "forward", "reload"] as const) {
    const b = at<HTMLButtonElement>(id);
    b.title = v.words[id];
    b.setAttribute("aria-label", v.words[id]);
  }
  at<HTMLButtonElement>("back").disabled = !v.back;
  at<HTMLButtonElement>("forward").disabled = !v.forward;
  at("import").textContent = v.words.import;
  at("import").hidden = !v.imports;
  address.placeholder = v.words.address;
  address.setAttribute("aria-label", v.words.address);
  if (shown !== v.active) typing = false;
  if (!typing) address.value = v.url;
  if (shown !== v.active && !v.url && v.naming === undefined) address.focus();
  shown = v.active;
  strip.hidden = !v.task;
  if (!v.task) return;
  const person = v.task.who === "person";
  strip.className = person ? "person" : "";
  strip.querySelector("span")!.textContent = [person ? v.words.personHas : v.words.agentHas, v.task.reason || v.task.name].filter(Boolean).join(" · ");
  const press = strip.querySelector("button")!;
  press.textContent = person ? v.words.give : v.words.take;
  press.onclick = () => bar.act({ do: person ? "give" : "take" });
});
