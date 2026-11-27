/**
 * The renderer's pages, addressed by the location hash so a reload or a link from the main process
 * (a notification, the capsule, a menu) lands on the same page: `#/`, `#/all`, `#/thing/12`,
 * `#/apps`, `#/scheduled`, `#/settings`. Phase 2 replaces the three placeholders with real pages
 * and may add names here; anything unknown is home.
 */

export type Route =
  | { name: "home" }
  | { name: "all" }
  | { name: "thing"; id: number; from: "home" | "all" }
  | { name: "apps" }
  | { name: "scheduled" }
  | { name: "settings" };

const SIMPLE = ["all", "apps", "scheduled", "settings"] as const;

export function parseRoute(hash: string): Route {
  const raw = hash.replace(/^#/, "").replace(/^\/+/, "");
  const [path = "", query = ""] = raw.split("?");
  const parts = path.split("/").filter(Boolean);
  if (parts[0] === "thing" && parts[1] && /^[1-9]\d{0,9}$/.test(parts[1])) {
    const from = new URLSearchParams(query).get("from") === "all" ? "all" : "home";
    return { name: "thing", id: Number(parts[1]), from };
  }
  const simple = SIMPLE.find((s) => s === parts[0]);
  if (simple && parts.length === 1) return { name: simple };
  return { name: "home" };
}

export function routeHash(r: Route): string {
  if (r.name === "home") return "#/";
  if (r.name === "thing") return `#/thing/${r.id}${r.from === "all" ? "?from=all" : ""}`;
  return `#/${r.name}`;
}
