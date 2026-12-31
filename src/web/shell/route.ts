/**
 * Where the shell is (docs/unified-shell.md#the-shell), kept in the address's fragment (`#/…`), so back,
 * forward, a reload and a link work. Pure functions; Shell.tsx keeps the state.
 */
import { sectionNow } from "../settings-host.ts";

/** The built-in pages that open as they are, inside the shell. */
export const TOOLS = ["store", "orders", "develop", "pages", "shortcuts", "terminal", "desktop", "tasks"] as const;
export type Tool = (typeof TOOLS)[number];

export type Route =
  /** A new conversation: with whom, and about which app. */
  | { at: "start"; agent?: string; machine?: string }
  | { at: "talk"; id: string }
  | { at: "app"; id: string }
  | { at: "dashboard"; id: string }
  | { at: "all" }
  | { at: "inbox" }
  /** The work on every machine, or what one conversation asks (docs/work.md). */
  | { at: "work"; id?: string }
  | { at: "settings"; section?: string }
  | { at: "tool"; name: Tool; ref?: string };

/** A tab of the right pane. */
export type PaneTab =
  | { kind: "app"; id: string }
  /** A new conversation about the app of this id, which is the page beside it. */
  | { kind: "start"; id: string }
  | { kind: "component"; id: string }
  | { kind: "talk"; id: string }
  /** A page published on this machine (docs/pages.md), by its name. */
  | { kind: "page"; id: string }
  | { kind: "changes" | "files" | "terminal" | "preview"; session: number };

const enc = encodeURIComponent;

export function routeHash(r: Route): string {
  switch (r.at) {
    case "start": {
      const q = new URLSearchParams();
      if (r.agent) q.set("agent", r.agent);
      if (r.machine) q.set("machine", r.machine);
      return `#/${q.size ? `?${q}` : ""}`;
    }
    case "talk":
    case "app":
    case "dashboard":
      return `#/${r.at}/${enc(r.id)}`;
    case "work":
      return r.id ? `#/work/${enc(r.id)}` : "#/work";
    case "settings":
      return r.section ? `#/settings/${enc(r.section)}` : "#/settings";
    case "tool":
      return `#/tool/${r.name}${r.ref ? `/${enc(r.ref)}` : ""}`;
    default:
      return `#/${r.at}`;
  }
}

const dec = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** The route a fragment names; null for one that is not the shell's (`#order=12`, an anchor). */
export function parseRoute(hash: string): Route | null {
  if (hash === "" || hash === "#") return { at: "start" };
  if (!hash.startsWith("#/")) return null;
  const [path = "", query = ""] = hash.slice(2).split("?", 2);
  const [head = "", a, b] = path.split("/");
  const id = a ? dec(a) : "";
  if (head === "") {
    const q = new URLSearchParams(query);
    const agent = q.get("agent"), machine = q.get("machine");
    return { at: "start", ...(agent ? { agent } : {}), ...(machine ? { machine } : {}) };
  }
  if ((head === "talk" || head === "app" || head === "dashboard") && id) return { at: head, id };
  if (head === "all" || head === "inbox") return { at: head };
  if (head === "work") return { at: "work", ...(id ? { id } : {}) };
  if (head === "settings") return { at: "settings", ...(id ? { section: sectionNow(id) } : {}) };
  const tool = TOOLS.find((x) => x === id);
  if (head === "tool" && tool) return { at: "tool", name: tool, ...(b ? { ref: dec(b) } : {}) };
  return { at: "start" };
}
