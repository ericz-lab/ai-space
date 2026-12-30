import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { type Fields, fieldsOrNull } from "../decode.ts";

/**
 * Where Codex keeps its conversations, for everything here that reads one:
 *
 *   $CODEX_HOME/sessions/<date>/rollout-<time>-<sid>.jsonl      a conversation in use
 *   $CODEX_HOME/sessions/<date>/rollout-<time>-<sid>.jsonl.zst  the same once idle for about a week
 *   $CODEX_HOME/archived_sessions/rollout-<time>-<sid>.jsonl[.zst]  one put away with `codex archive`
 *   …/rollout-<time>-<sid>_<segment>.jsonl[.zst]             where it went on after going back to an earlier point
 *
 * A segment's `session_meta` says from where (`history_base.end_ordinal_exclusive`): the lines before it, by their
 * `ordinal`, stay, the later ones were left behind, and the segment's own follow (seen in a file of Codex 0.160).
 *
 * Checked against Codex 0.175.0: it resumes and forks a compressed rollout by itself (and writes the
 * plain file back when it resumes one), and refuses an archived one until `codex unarchive <sid>`.
 */

export const codexHome = (): string => process.env.CODEX_HOME || join(homedir(), ".codex");

const ZST = ".zst";
const ROLLOUT_RE = /^rollout-.+\.jsonl(?:\.zst)?$/;

export const isRollout = (name: string): boolean => ROLLOUT_RE.test(name);

/** `segments`: the conversation's later files, oldest first; `rolloutText` puts them together. */
export type Rollout = { path: string; archived: boolean; segments: string[] };

/** The rollouts of conversation `sid` (a checked id), the best to read first: one in use before an archived one, the plain file before its compressed twin. */
export async function findRollouts(sid: string, home = codexHome()): Promise<Rollout[]> {
  const found: Rollout[] = [];
  const segments = new Map<string, string>();
  for (const [dir, archived] of [["sessions", false], ["archived_sessions", true]] as const) {
    if (!existsSync(join(home, dir))) continue;
    for await (const path of new Bun.Glob(`${dir}/**/rollout-*-${sid}{,_*}.jsonl*`).scan({ cwd: home, absolute: true, onlyFiles: true })) {
      const name = basename(path);
      if (!isRollout(name)) continue;
      if (!name.includes(`${sid}_`)) {
        found.push({ path, archived, segments: [] });
        continue;
      }
      // Its plain file before its compressed twin; one in use before an archived one, which is found later.
      const plain = name.replace(/\.zst$/, "");
      if (!segments.has(plain) || (!archived && name === plain)) segments.set(plain, path);
    }
  }
  // The name begins with the time.
  const later = [...segments].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, path]) => path);
  for (const r of found) r.segments = later;
  const rank = (r: Rollout) => (r.archived ? 2 : 0) + (r.path.endsWith(ZST) ? 1 : 0);
  return found.sort((a, b) => rank(a) - rank(b));
}

/** Whether Codex has the conversation in its archive only: it can be read, and Codex refuses to go on with it. */
export async function isArchivedRollout(sid: string, home = codexHome()): Promise<boolean> {
  return (await findRollouts(sid, home))[0]?.archived ?? false;
}

/** A rollout's bytes, decompressed as they are read, so the compressed file is never held beside its text. */
function plainStream(path: string): ReadableStream<Uint8Array> {
  const file = Bun.file(path).stream();
  // Bun's own format, which the DOM's type of the constructor does not name.
  return path.endsWith(ZST) ? file.pipeThrough(new DecompressionStream("zstd" as CompressionFormat)) : file;
}

/** The whole text of a conversation's rollout, its segments put in; null when the rollout cannot be read. */
export async function rolloutText(rollout: Pick<Rollout, "path" | "segments">): Promise<string | null> {
  let text = await fileText(rollout.path);
  for (const path of text === null ? [] : rollout.segments) {
    const segment = await fileText(path);
    if (segment !== null) text = `${linesBefore(text!, segmentStart(segment))}${segment}`;
  }
  return text;
}

/** The ordinal a segment goes on from; everything before it stays when it does not say. */
function segmentStart(segment: string): number {
  const meta = lineFields(segment.slice(0, segment.indexOf("\n") + 1 || undefined));
  const end = fieldsOrNull(fieldsOrNull(meta?.payload)?.history_base)?.end_ordinal_exclusive;
  return typeof end === "number" ? end : Infinity;
}

function linesBefore(text: string, end: number): string {
  return text.split("\n").filter((line) => line && !(Number(lineFields(line)?.ordinal ?? -1) >= end)).map((line) => `${line}\n`).join("");
}

function lineFields(line: string): Fields | null {
  try {
    return fieldsOrNull(JSON.parse(line));
  } catch {
    return null; // a torn line
  }
}

async function fileText(path: string): Promise<string | null> {
  // Codex may compress the file, or write it back, between finding and reading it: then its twin is there.
  const twin = path.endsWith(ZST) ? path.slice(0, -ZST.length) : path + ZST;
  for (const p of [path, twin]) {
    if (!existsSync(p)) continue;
    try {
      return await new Response(plainStream(p)).text();
    } catch (e) {
      console.error(`[codex] ${basename(p)} could not be read: ${(e as Error).message}`);
    }
  }
  return null;
}

/** The first line of a rollout, read no further than `max` bytes; "" when it cannot be read. */
export async function rolloutFirstLine(path: string, max = 256 * 1024): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    const reader = plainStream(path).getReader();
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      size += r.value.length;
      text += decoder.decode(r.value, { stream: true });
      if (size >= max || text.includes("\n")) break;
    }
    // The rest is not read; a stream already at its end has nothing to cancel.
    await reader.cancel();
  } catch {
    return "";
  }
  return text.split("\n")[0] ?? "";
}
