/**
 * Checks of what the renderer sends over IPC. The renderer is treated as untrusted input: an id
 * is a positive whole number, an approval key a bounded string, answers a small map of strings.
 * No Electron here.
 */
import type { AppCommand, Rect } from "../shared/app-view.ts";
import type { Decision, Place, SpaceInput, WindowControl } from "../shared/ipc.ts";

export const isId = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0 && v < 2 ** 31;

export const isKey = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 512;

export const isDecision = (v: unknown): v is Decision => v === "allow" || v === "deny";

export const isWindowControl = (v: unknown): v is WindowControl => v === "minimize" || v === "maximize" || v === "close";

/** `{ [question id]: string[] }`, at most 20 questions and 20 answers of 2,000 characters each. */
export function asAnswers(v: unknown): Record<string, string[]> | undefined | false {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object" || Array.isArray(v)) return false;
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > 20) return false;
  const out: Record<string, string[]> = {};
  for (const [k, list] of entries) {
    if (k.length > 512 || !Array.isArray(list) || list.length > 20) return false;
    if (!list.every((s) => typeof s === "string" && s.length <= 2000)) return false;
    out[k] = list as string[];
  }
  return out;
}

/** A scheduler task's id (a UUID on today's Spaces). */
export const isTaskId = (v: unknown): v is string => typeof v === "string" && /^[\w.:-]{1,128}$/.test(v);

/** An app's id as `/api/apps` lists it: a name, or `<peer>/<name>`. */
export const isAppId = (v: unknown): v is string => typeof v === "string" && /^[\w.@-]{1,100}(\/[\w.@-]{1,100})?$/.test(v);

export const isPlace = (v: unknown): v is Place => typeof v === "string" && ["accessibility", "microphone", "logs", "console", "licence", "store"].includes(v);

/** Settings → 设备: this computer, or an address with an optional new credential. Checked again by the settings. */
export function asSpaceInput(v: unknown): SpaceInput | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (o.kind === "local") return { kind: "local" };
  if (o.kind !== "remote" || typeof o.url !== "string" || o.url.length > 2048) return null;
  if (o.credential !== undefined && (typeof o.credential !== "string" || o.credential.length > 512)) return null;
  return { kind: "remote", url: o.url, ...(typeof o.credential === "string" && o.credential.trim() ? { credential: o.credential.trim() } : {}), keepCredential: o.keepCredential === true };
}

export const asListOpts =(v: unknown): { said?: boolean } => (v && typeof v === "object" && (v as { said?: unknown }).said === true ? { said: true } : {});

export const isAppCommand = (v: unknown): v is AppCommand => typeof v === "string" && ["back", "forward", "reload", "browser"].includes(v);

/** The app view's rectangle from the page: four finite numbers within a sane window size, else null (hide). */
export function asRect(v: unknown): Rect | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const n = [o.x, o.y, o.width, o.height];
  if (!n.every((x) => typeof x === "number" && Number.isFinite(x) && Math.abs(x) < 100_000)) return null;
  return { x: o.x as number, y: o.y as number, width: o.width as number, height: o.height as number };
}
