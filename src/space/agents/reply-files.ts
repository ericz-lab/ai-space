import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, normalize, relative } from "node:path";
import { within } from "../develop/paths.ts";
import { fileDownload } from "../file-download.ts";
import { error, json } from "../http.ts";
import { holdsPrivateKey, leftOutPath, maybeKey } from "../pages/left-out.ts";
import { ChatSteps } from "./steps.ts";

/**
 * A file an agent linked in its reply by its path on the machine it runs on
 * (`[report](/home/me/work/report.pdf)`), to save where the person is (docs/panel.md#chat):
 * `GET /api/agents/:app/:agent/sessions/:sid/file?path=`.
 *
 * Only a path the agent's replies in that conversation name as a link, as they write it (a picture's
 * route takes any mention of a whole path; here every kind of file is within reach, so a command's output or a path in
 * passing is not enough), and never a hidden file, a secret or the Space's own state.
 */

/** Why a file is not sent, for the page to say in words: it is no longer there, it is never sent, or it is a folder. */
export type FileRefusal = "gone" | "refused" | "folder";
const refuse = (status: number, reason: FileRefusal, message: string) => json({ ok: false, error: message, reason }, status);

const slashed = (path: string) => path.replaceAll("\\", "/");

/** Whether `path` may be asked for at all: absolute and plain, without `..` or NUL. */
export const plainPath = (path: string): boolean => !!path && path.length <= 1024 && !path.includes("\0") && isAbsolute(path) && slashed(normalize(path)) === slashed(path);

/**
 * The whole path a reply means by `said`: from the home after `~/`, from the directory the conversation works
 * in when it is relative; null when it is no path to ask for. `linksTo` is asked about `said` itself, `heldBack` about this.
 */
export function wholePath(said: string, cwd: string, home: string): string | null {
  if (!said || said.length > 1024 || said.includes("\0")) return null;
  const path = isAbsolute(said) ? said : /^~[\\/]/.test(said) ? join(home, said.slice(2)) : join(cwd, said);
  return plainPath(path) ? path : null;
}

/** Where a Markdown link or picture leads: in angle brackets anything, else up to the parenthesis that closes it, spaces too (chat-markdown.ts draws the same ones). */
const LINK_TARGET = /\]\((?:<([^<>\n]+)>|((?:[^()\s]|\((?:[^()\s]|\([^()\s]*\))*\))+)((?:[ \t]+(?:[^()\s]|\((?:[^()\s]|\([^()\s]*\))*\))+)*))/g;
const TITLE = /[ \t]+(?:"[^"\n]*"|'[^'\n]*')$/;
const LINE = /(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/;

const HEADING = /(\.[a-z\d]+)#[^/#]+$/i;

/** The ways a link's target may be read as a path: `file:` left out, `%20` a space, escaped characters, a line's number or a heading behind it. */
function pathsOf(target: string): string[] {
  const bare = target.replace(/^file:\/\/(?:(?:localhost)?\/(?=[a-z]:[\\/])|(?=[a-z]:[\\/])|(?:localhost)?(?=\/))/i, "");
  const read = [bare, bare.replace(/\\([\\`*{}_[\]()#+.!|>~-])/g, "$1")].flatMap((p) => {
    try {
      return [p, decodeURIComponent(p)];
    } catch {
      return [p];
    }
  });
  return read.flatMap((p) => [p, p.replace(LINE, ""), p.replace(HEADING, "$1")]);
}

/** Whether `reply` (Markdown) links to the file at `path`. */
export function linksTo(reply: string, path: string): boolean {
  const wanted = slashed(path);
  const targets = [...reply.matchAll(LINK_TARGET)].flatMap(([, quoted, first, rest]) => (quoted ? [quoted] : rest ? [first!, (first! + rest).replace(TITLE, "")] : [first!]));
  return targets.some((t) => pathsOf(t).some((p) => slashed(p) === wanted));
}

/** What a run's reply says, from its event lines: its texts, without what its tools read or printed. */
export function replyTexts(lines: Iterable<string>): string[] {
  const steps = new ChatSteps();
  for (const line of lines) {
    try {
      const event = JSON.parse(line);
      if (typeof event?.type === "string") steps.apply(event);
    } catch {
      // Not an event.
    }
  }
  return steps.steps.flatMap((s) => (s.kind === "text" ? [s.text] : []));
}

/** Of the Space's own directory: keys, the router's and the packages' working files, backups, what lies in `data/` itself (`space.db`), and a database beside it. */
const SPACE_STATE = /^(?:(?:run|remote|backups)(?:\/|$)|data\/[^/]+$|[^/]+\.db(?:-wal|-shm|-journal)?$)/i;

/** What a conversation's files are judged by. `home`: the Space's directory; `bases`: where the conversation works; `db`: the Space's database, which may lie elsewhere (SPACE_DB). */
export type FilePlaces = { home: string; bases: string[]; db?: string };

/**
 * Whether the file at `path` is one that is never sent. A hidden folder an agent works in (`~/.ai-space`,
 * `.claude/worktrees/x`) hides nothing below it: `bases` are the directories this conversation works in and
 * the Space's home, and only what is hidden inside them counts.
 */
export function heldBack(path: string, { home, bases, db }: FilePlaces): boolean {
  const below = (base: string) => slashed(relative(base, path));
  if (within(home, path) && SPACE_STATE.test(below(home))) return true;
  if (db && ["", "-wal", "-shm", "-journal"].some((end) => path === db + end)) return true;
  const readings = [slashed(path), ...[home, ...bases].filter((b) => within(b, path)).map(below)];
  return readings.every((p) => leftOutPath(p) !== null);
}

/** The file at `path` to save, or why not. */
export async function replyFile(req: Request, path: string, places: FilePlaces): Promise<Response> {
  const real = await realpath(path).catch(() => null);
  if (!real) return refuse(404, "gone", "the file is no longer there");
  const realOf = (p: string) => realpath(p).catch(() => p);
  const db = places.db && await realOf(places.db);
  const realPlaces: FilePlaces = { home: await realOf(places.home), bases: await Promise.all(places.bases.map(realOf)), ...(db ? { db } : {}) };
  // By its name and by where it leads: a link of a harmless name may point to a key.
  const held = heldBack(path, places) || heldBack(real, realPlaces);
  if (held || (maybeKey(real) && holdsPrivateKey(new Uint8Array(await Bun.file(real).slice(0, 65_536).arrayBuffer().catch(() => new ArrayBuffer(0)))))) {
    return refuse(403, "refused", "hidden files and secrets are not sent");
  }
  if ((await stat(real).catch(() => null))?.isDirectory()) return refuse(400, "folder", "that is a folder, not a file");
  return (await fileDownload(req, real, basename(path))) ?? error(404, "that is not a file");
}
