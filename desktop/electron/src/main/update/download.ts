/**
 * What the update fetches: the latest release's manifest, and one of its files, written to disk while
 * its size and SHA-256 are counted (docs/electron-desktop.md#updates). `fetch` is the caller's: the
 * client gives one without cookies, cache or sign-ins.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { type FileHandle, mkdir, open, rm } from "node:fs/promises";
import { dirname } from "node:path";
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

/**
 * `file` of a release at `to`, whole and as the manifest says, or nothing there. `have`: an older file
 * and how this one is put together from it (core/blockmap.ts), so that only the rest is fetched.
 */
export async function downloadFile(fetch: Fetch, url: string, file: UpdateFile, to: string, onPercent: (n: number) => void, stalledMs = STALLED_MS, have?: { file: string; pieces: Piece[] }): Promise<void> {
  const stall = new AbortController();
  let timer = setTimeout(() => stall.abort(new Error("no answer")), stalledMs);
  let out: FileHandle | undefined;
  let whole = false;
  try {
    const first = have ? undefined : await get(fetch, url, stall);
    try {
      await mkdir(dirname(to), { recursive: true });
      out = await open(to, "w", 0o600);
    } catch (e) {
      throw new UpdateError("disk", (e as Error).message);
    }
    const hash = createHash("sha256");
    let got = 0;
    let said = -1;
    const take = async (from: AsyncIterable<Uint8Array>) => {
      for await (const chunk of from) {
        clearTimeout(timer);
        timer = setTimeout(() => stall.abort(new Error("the download stopped")), stalledMs);
        got += chunk.byteLength;
        if (got > file.size) throw new UpdateError("size", `more than the ${file.size} bytes of the release`);
        hash.update(chunk);
        await out!.write(chunk).catch((e: Error) => {
          throw new UpdateError("disk", e.message);
        });
        const percent = Math.floor((got / file.size) * 100);
        if (percent !== said) onPercent((said = percent));
      }
    };
    if (first) await take(first.body as unknown as AsyncIterable<Uint8Array>);
    for (const p of have?.pieces ?? []) {
      if (p.from === undefined) await take((await part(fetch, url, stall, p, file.size)).body as unknown as AsyncIterable<Uint8Array>);
      else await take(createReadStream(have!.file, { start: p.from, end: p.from + p.size - 1 }));
    }
    if (got !== file.size) throw new UpdateError("size", `${got} of ${file.size} bytes`);
    const sum = hash.digest("hex");
    if (sum !== file.sha256) throw new UpdateError("sum", `SHA-256 ${sum}, the release says ${file.sha256}`);
    whole = true;
  } catch (e) {
    throw asProblem(e);
  } finally {
    clearTimeout(timer);
    await out?.close().catch(() => {});
    if (!whole) {
      stall.abort();
      await rm(to, { force: true }).catch(() => {});
    }
  }
}
