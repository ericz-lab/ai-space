import { SHELL_KEYS, type ShellKey } from "../shell-keys.ts";
import { choice, fields, integer, string } from "../decode.ts";

/**
 * What passes between a component's frame and the page that shows it (docs/dashboards.md#the-bridge),
 * shared by the Server, which writes the frame, and the page, which checks every message. Pure.
 */

/** How the frame looks: the panel's language, scheme and theme colours, in the frame's address. */
export type FrameLook = { lang: "en" | "zh"; scheme: "light" | "dark"; vars: Record<string, string> };

/** The theme's custom properties a component may use. */
const VARS = ["--text", "--muted", "--accent", "--on-accent", "--link", "--success", "--warning", "--danger", "--hairline", "--solid", "--code-bg"] as const;
const VALUE = /^[#a-z0-9(),.%/ -]{1,80}$/i;

export function lookQuery(look: FrameLook): string {
  const q = new URLSearchParams({ lang: look.lang, scheme: look.scheme });
  for (const k of VARS) if (look.vars[k]) q.set(k.slice(2), look.vars[k]);
  return q.toString();
}

/** The look in a frame's address. What is not a plain colour is left out: it goes into a style sheet. */
export function readLook(q: URLSearchParams): FrameLook {
  const vars: Record<string, string> = {};
  for (const k of VARS) {
    const v = q.get(k.slice(2));
    if (v && VALUE.test(v)) vars[k] = v;
  }
  return { lang: q.get("lang") === "zh" ? "zh" : "en", scheme: q.get("scheme") === "dark" ? "dark" : "light", vars };
}

export type FrameMessage = { type: "ready"; rev: number } | { type: "state"; state: unknown } | { type: "height"; height: number } | { type: "send"; text: string } | { type: "key"; key: ShellKey } | { type: "open"; url: string };

const MAX_SEND = 4000;
const MAX_URL = 2000;

/** A message from a component's frame, or null for anything else. The sender's window is the page's to check. */
export function readFrameMessage(raw: unknown): FrameMessage | null {
  try {
    const m = fields(raw, "message");
    if (m.space !== 1) return null;
    switch (choice(m.type, "type", ["ready", "state", "height", "send", "key", "open"])) {
      case "ready":
        return { type: "ready", rev: integer(m.rev, "rev", 0) };
      case "state":
        return { type: "state", state: m.state ?? null };
      case "height":
        return { type: "height", height: integer(m.height, "height", 0, 100_000) };
      case "key":
        return { type: "key", key: choice(m.key, "key", SHELL_KEYS) };
      case "send": {
        const text = string(m.text, "text").trim();
        return text && text.length <= MAX_SEND ? { type: "send", text } : null;
      }
      case "open": {
        const url = new URL(string(m.url, "url"));
        return /^https?:$/.test(url.protocol) && url.href.length <= MAX_URL ? { type: "open", url: url.href } : null;
      }
    }
  } catch {
    return null;
  }
}
