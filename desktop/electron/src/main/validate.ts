/**
 * Checks of what the renderer sends over IPC. The renderer is treated as untrusted input: an id
 * is a positive whole number, an approval key a bounded string, answers a small map of strings.
 * No Electron here.
 */
import type { AppCommand, Rect } from "../shared/app-view.ts";
import { checkImage, MAX_COMPOSER_IMAGE, MAX_COMPOSER_TEXT } from "../shared/composer.ts";
import type { Decision, FollowUp, Place, SpaceInput, WindowControl } from "../shared/ipc.ts";
import type { StopTarget } from "../shared/thread.ts";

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

/** 停下's target: a Director run (its id, a UUID on today's Spaces) or a delegation's number. */
export function asStopTarget(v: unknown): StopTarget | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (o.kind === "run" && typeof o.runId === "string" && /^[\w-]{1,100}$/.test(o.runId)) return { kind: "run", runId: o.runId };
  if (o.kind === "delegation" && isId(o.id)) return { kind: "delegation", id: o.id };
  return null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The composer's message: a thing's id, words (at most the Space's limit), a UUID, and at most one
 * PNG or JPEG of at most 4 MB, as base64 whose bytes say what it is (not what the page claims).
 */
export function asFollowUp(v: unknown): FollowUp | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!isId(o.topicId) || typeof o.text !== "string" || !o.text.trim() || o.text.length > MAX_COMPOSER_TEXT) return null;
  if (typeof o.id !== "string" || !UUID.test(o.id)) return null;
  if (o.image === undefined || o.image === null) return { topicId: o.topicId, text: o.text, id: o.id };
  const img = o.image as Record<string, unknown>;
  if (typeof img.data !== "string" || img.data.length > Math.ceil(MAX_COMPOSER_IMAGE / 3) * 4 + 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(img.data)) return null;
  const check = checkImage(new Uint8Array(Buffer.from(img.data, "base64")));
  if (!check.ok || check.mime !== img.mime) return null;
  return { topicId: o.topicId, text: o.text, id: o.id, image: { mime: check.mime, data: img.data } };
}

export const isAppCommand = (v: unknown): v is AppCommand => typeof v === "string" && ["back", "forward", "reload", "browser"].includes(v);

/** The app view's rectangle from the page: four finite numbers within a sane window size, else null (hide). */
export function asRect(v: unknown): Rect | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const n = [o.x, o.y, o.width, o.height];
  if (!n.every((x) => typeof x === "number" && Number.isFinite(x) && Math.abs(x) < 100_000)) return null;
  return { x: o.x as number, y: o.y as number, width: o.width as number, height: o.height as number };
}
