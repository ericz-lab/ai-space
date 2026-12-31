/** The sheet "Import from Chrome": Chrome's profiles, one press imports one or all of them, and what came of it. Drawn from src/main/browser/chrome-import.ts's view. */
import type { ImportAct, ImportView } from "../../shared/browser.ts";

const bridge = (window as unknown as { browserImport: { onView(fn: (v: ImportView) => void): void; act(a: ImportAct): void } }).browserImport;
const at = (id: string) => document.getElementById(id)!;

bridge.onView((v) => {
  const w = v.words;
  document.documentElement.classList.toggle("dark", v.dark);
  document.title = document.querySelector("h1")!.textContent = w.title;
  at("body").textContent = w.body;
  at("close").textContent = v.done ? w.close : w.cancel;
  for (const id of ["folder", "allow"] as const) {
    at(id).textContent = w[id];
    at(id).hidden = v.problem !== "denied";
  }
  const all = at("all") as HTMLButtonElement;
  all.textContent = w.all;
  all.disabled = v.busy;
  all.hidden = v.profiles.length < 2 || !!v.done;
  at("profiles").replaceChildren(...v.profiles.map((p) => {
    const row = Object.assign(document.createElement("button"), { disabled: v.busy });
    row.append(
      Object.assign(document.createElement("b"), { textContent: p.name }),
      Object.assign(document.createElement("span"), { textContent: p.dir === v.importing ? w.importing : p.again ? w.again : w.import }),
    );
    row.onclick = () => bridge.act({ do: "import", dir: p.dir });
    return row;
  }));
  const say = at("say");
  say.className = v.problem ? "bad" : v.done ? "good" : "";
  say.textContent = v.problem ? w[v.problem] : v.done ?? "";
});

for (const id of ["all", "folder", "allow", "close"] as const) at(id).onclick = () => bridge.act({ do: id });
document.onkeydown = (e) => { if (e.key === "Escape") bridge.act({ do: "close" }); };
