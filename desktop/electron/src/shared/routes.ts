/**
 * The renderer's pages, addressed by the location hash so a reload or a link from the main process
 * (a notification, the capsule, a menu) lands on the same page: `#/`, `#/all`, `#/thing/12`,
 * `#/apps`, `#/app/<id>` (an app shown in the window), `#/scheduled`, `#/settings` (and
 * `#/settings/<section>`). Anything unknown is home.
 */

export const SETTINGS_SECTIONS = ["general", "keys", "voice", "look", "device", "advanced", "about"] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

export type Route =
  | { name: "home" }
  | { name: "all" }
  | { name: "thing"; id: number; from: "home" | "all" }
  | { name: "apps" }
  | { name: "app"; id: string }
  | { name: "scheduled" }
  | { name: "settings"; section: SettingsSection };

const SIMPLE = ["all", "apps", "scheduled"] as const;

export function parseRoute(hash: string): Route {
  const raw = hash.replace(/^#/, "").replace(/^\/+/, "");
  const [path = "", query = ""] = raw.split("?");
  const parts = path.split("/").filter(Boolean);
  if (parts[0] === "thing" && parts[1] && /^[1-9]\d{0,9}$/.test(parts[1])) {
    const from = new URLSearchParams(query).get("from") === "all" ? "all" : "home";
    return { name: "thing", id: Number(parts[1]), from };
  }
  if (parts[0] === "settings" && parts.length <= 2) {
    const section = SETTINGS_SECTIONS.find((x) => x === parts[1]) ?? "general";
    return { name: "settings", section };
  }
  if (parts[0] === "app" && parts.length === 2) {
    let id = "";
    try {
      id = decodeURIComponent(parts[1]!);
    } catch {
      id = "";
    }
    // The bridge's app-id rule (main/validate.ts isAppId), with a peer's `machine/app`.
    if (/^[\w.@-]{1,100}(\/[\w.@-]{1,100})?$/.test(id)) return { name: "app", id };
  }
  const simple = SIMPLE.find((s) => s === parts[0]);
  if (simple && parts.length === 1) return { name: simple };
  return { name: "home" };
}

export function routeHash(r: Route): string {
  if (r.name === "home") return "#/";
  if (r.name === "thing") return `#/thing/${r.id}${r.from === "all" ? "?from=all" : ""}`;
  if (r.name === "app") return `#/app/${encodeURIComponent(r.id)}`;
  if (r.name === "settings") return r.section === "general" ? "#/settings" : `#/settings/${r.section}`;
  return `#/${r.name}`;
}
