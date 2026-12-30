/**
 * What the update fetches: the latest release's manifest, and one of its files, written to disk while
 * its size and SHA-256 are counted (docs/electron-desktop.md#updates). `fetch` is the caller's: the
 * client gives one without cookies, cache or sign-ins.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { type FileHandle, mkdir, open, readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Piece } from "../../core/blockmap.ts";
import { mayFetch, readRelease, type Source, type UpdateFile, type UpdateRelease } from "../../core/update.ts";
import { UpdateError } from "./errors.ts";

export type Fetch = (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) => Promise<Response>;

const MANIFEST_MAX = 1024 * 1024;
/** Neither an answer nor a byte in this long: the connection is given up. */
const STALLED_MS = 60_000;

async function get(fetch: Fetch, url: string, stall: AbortController, headers: Record<string, string> = {}): Promise<Response> {
  const res = await fetch(url, { signal: stall.signal, headers });
  if (res.url && !mayFetch(res.url)) throw new UpdateError("answer", "led to an address that is not https");
  if (!res.ok || !res.body) throw new UpdateError(res.status >= 500 ? "offline" : "answer", `HTTP ${res.status}`);
  return res;
}

const asProblem = (e: unknown) => (e instanceof UpdateError ? e : new UpdateError("offline", e instanceof Error ? e.message : String(e)));

/** The latest release, from the first source that has one. */
export async function latestRelease(fetch: Fetch, sources: Source[], stalledMs = STALLED_MS): Promise<{ release: UpdateRelease; source: Source }> {
  let last = new UpdateError("offline", "no source");
  for (const source of sources) {
    const stall = new AbortController();
    const timer = setTimeout(() => stall.abort(new Error("no answer")), stalledMs);
    try {
      const body = await (await get(fetch, source.latest, stall)).text();
      const release = body.length <= MANIFEST_MAX ? readRelease(JSON.parse(body)) : null;
      if (!release) throw new UpdateError("answer", "not a release's manifest");
      return { release, source };
    } catch (e) {
      last = e instanceof SyntaxError ? new UpdateError("answer", "not a release's manifest") : asProblem(e);
    } finally {
      clearTimeout(timer);
    }
  }
  throw last;
}

/** One part of a file on the host: exactly that, or an error. */
async function part(fetch: Fetch, url: string, stall: AbortController, p: Piece, size: number): Promise<Response> {
  const range = `${p.at}-${p.at + p.size - 1}`;
  const res = await get(fetch, url, stall, { range: `bytes=${range}` });
  if (res.status !== 206 || res.headers.get("content-range") !== `bytes ${range}/${size}`) throw new UpdateError("answer", "the host does not serve parts of a file");
  return res;
}

/** What is left to put together once the first `kept` bytes stand. */
export function rest(pieces: Piece[], kept: number): Piece[] {
  return pieces.flatMap((p) => {
    const cut = Math.max(0, kept - p.at);
    return cut >= p.size ? [] : [{ at: p.at + cut, size: p.size - cut, ...(p.from === undefined ? {} : { from: p.from + cut }) }];
  });
}

/**
 * `file` of a release at `to`, whole and as the manifest says. `have`: an older file and how this one is
 * put together from it (core/blockmap.ts), so that only the rest is fetched. When the connection breaks,
 * what came stays at `to`, the beginning of the file, and the next call goes on after it; `to` is
 * therefore a name of this very file's (`partName`). After any other failure nothing is there.
 */
export async function downloadFile(fetch: Fetch, url: string, file: UpdateFile, to: string, onPercent: (n: number) => void, stalledMs = STALLED_MS, have?: { file: string; pieces: Piece[] }): Promise<void> {
  const kept = await stat(to).then((s) => s.size, () => 0);
  if (kept > 0) {
    try {
      return await fill(fetch, url, file, to, onPercent, stalledMs, have, kept);
    } catch (e) {
      // The part was not this file's, or the host serves no parts: from the start.
      if (!(e instanceof UpdateError) || e.why === "offline" || e.why === "disk") throw e;
    }
  }
  await fill(fetch, url, file, to, onPercent, stalledMs, have, 0);
}

/** `kept`: how much of the file stands at `to` already. It is read again, for the sum is the whole file's. */
async function fill(fetch: Fetch, url: string, file: UpdateFile, to: string, onPercent: (n: number) => void, stalledMs: number, have: { file: string; pieces: Piece[] } | undefined, kept: number): Promise<void> {
  const stall = new AbortController();
  let timer = setTimeout(() => stall.abort(new Error("no answer")), stalledMs);
  let out: FileHandle | undefined;
  let stays = kept > 0;
  try {
    const first = have || kept ? undefined : await get(fetch, url, stall);
    try {
      await mkdir(dirname(to), { recursive: true });
      out = await open(to, kept ? "a" : "w", 0o600);
    } catch (e) {
      throw new UpdateError("disk", (e as Error).message);
    }
    const hash = createHash("sha256");
    let got = 0;
    let said = -1;
    const take = async (from: AsyncIterable<Uint8Array>, there = false) => {
      for await (const chunk of from) {
        clearTimeout(timer);
        timer = setTimeout(() => stall.abort(new Error("the download stopped")), stalledMs);
        got += chunk.byteLength;
        if (got > file.size) throw new UpdateError("size", `more than the ${file.size} bytes of the release`);
        hash.update(chunk);
        if (there) continue;
        await out!.write(chunk).catch((e: Error) => {
          throw new UpdateError("disk", e.message);
        });
        const percent = Math.floor((got / file.size) * 100);
        if (percent !== said) onPercent((said = percent));
      }
    };
    if (kept) await take(createReadStream(to), true);
    if (first) await take(first.body as unknown as AsyncIterable<Uint8Array>);
    for (const p of first ? [] : rest(have?.pieces ?? [{ at: 0, size: file.size }], kept)) {
      if (p.from === undefined) await take((await part(fetch, url, stall, p, file.size)).body as unknown as AsyncIterable<Uint8Array>);
      else await take(createReadStream(have!.file, { start: p.from, end: p.from + p.size - 1 }));
    }
    if (got !== file.size) throw new UpdateError("size", `${got} of ${file.size} bytes`);
    const sum = hash.digest("hex");
    if (sum !== file.sha256) throw new UpdateError("sum", `SHA-256 ${sum}, the release says ${file.sha256}`);
    stays = true;
  } catch (e) {
    const p = asProblem(e);
    stays = p.why === "offline";
    throw p;
  } finally {
    clearTimeout(timer);
    await out?.close().catch(() => {});
    if (!stays) await rm(to, { force: true }).catch(() => {});
    stall.abort();
  }
}

const PART = "part-";
/** Days a part is worth keeping when nobody goes on with it. */
const PART_DAYS = 7;
/** Where a file is fetched to: named by its sum, so a part is only ever gone on with as the same file. */
export const partName = (file: UpdateFile): string => `${PART}${file.sha256}`;

/** Removes the parts in `folder`, but `keep`, and with `old` only those nobody went on with for days. How many stay. */
export async function dropParts(folder: string, o: { keep?: string; old?: boolean } = {}): Promise<number> {
  let left = 0;
  for (const n of await readdir(folder).catch(() => [] as string[])) {
    if (!n.startsWith(PART)) continue;
    const at = join(folder, n);
    const since = o.old ? await stat(at).then((s) => s.mtimeMs, () => 0) : 0;
    if (n === o.keep || Date.now() - since <= PART_DAYS * 86_400_000) left++;
    else await rm(at, { force: true }).catch(() => {});
  }
  return left;
}
