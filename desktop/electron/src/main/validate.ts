/**
 * Checks of what the renderer sends over IPC. The renderer is treated as untrusted input: an id
 * is a positive whole number, an approval key a bounded string, answers a small map of strings.
 * No Electron here.
 */
import type { Decision, WindowControl } from "../shared/ipc.ts";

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

export const asListOpts = (v: unknown): { said?: boolean } => (v && typeof v === "object" && (v as { said?: unknown }).said === true ? { said: true } : {});
