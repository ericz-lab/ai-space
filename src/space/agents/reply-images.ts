import { stat } from "node:fs/promises";
import { isAbsolute, normalize } from "node:path";

/**
 * A picture an agent named in its reply by its path on the machine it runs on
 * (`![map](/home/me/work/map.png)`), served so a chat client elsewhere can show it
 * (docs/panel.md#chat): `GET /api/agents/:app/:agent/sessions/:sid/image?path=`.
 *
 * Only a picture (by its extension), only by an absolute path, and only one the agent's own
 * replies in that conversation named: the route reads no other file.
 */
export const REPLY_IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

export const MAX_REPLY_IMAGE_BYTES = 30 * 1024 * 1024;

/** Windows takes `C:/a.png` for `C:\a.png`, and `normalize` writes the second. */
const slashed = (path: string) => path.replaceAll("\\", "/");

/** The picture's media type when `path` is one an agent may show; null otherwise. */
export function replyImageType(path: string): string | null {
  if (!path || path.length > 1024 || path.includes("\0") || !isAbsolute(path) || slashed(normalize(path)) !== slashed(path)) return null;
  const ext = /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase();
  return ext ? (REPLY_IMAGE_TYPES[ext] ?? null) : null;
}

/** Whether `text` (a reply, or a run's raw JSON event line) names `path`, as it is or as an address spells it (`a%20b.png`). */
export function namesPath(text: string, path: string): boolean {
  return text.includes(path) || text.includes(JSON.stringify(path).slice(1, -1)) || text.includes(encodeURI(path));
}

/** The picture at `path` as a response, or the error the route answers. */
export async function replyImage(path: string): Promise<Response> {
  const type = replyImageType(path);
  if (!type) return Response.json({ ok: false, error: "not a picture path" }, { status: 400 });
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) return Response.json({ ok: false, error: "picture not found" }, { status: 404 });
  if (info.size > MAX_REPLY_IMAGE_BYTES) return Response.json({ ok: false, error: `picture larger than ${MAX_REPLY_IMAGE_BYTES} bytes` }, { status: 413 });
  return new Response(Bun.file(path), {
    headers: {
      "content-type": type,
      "content-length": String(info.size),
      "cache-control": "private, max-age=300",
      "x-content-type-options": "nosniff",
    },
  });
}
