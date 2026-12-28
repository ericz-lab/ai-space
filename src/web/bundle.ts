import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants } from "node:zlib";
import { accepts, varies } from "../space/compress.ts";

/**
 * The page and its files as the Server sends them (docs/panel.md#compressed-answers). Bun's HTML import
 * bundles them too, but serves them only as they are: a phone then waits for two megabytes. So the same
 * bundler is run here, once as the Server starts, and each file is kept packed as well.
 */

const brotli = promisify(brotliCompress);

/** One built file, in the forms it is sent in; the smallest is made beside the Server's start and takes a few seconds. */
export class Packed {
  private readonly gzip: Uint8Array<ArrayBuffer>;
  private brotli: Uint8Array<ArrayBuffer> | null = null;
  readonly ready: Promise<void>;
  private readonly etag: string;

  constructor(readonly bytes: Uint8Array<ArrayBuffer>, private readonly type: string, private readonly cacheControl: string) {
    this.etag = `W/"${Bun.hash(bytes).toString(16)}"`;
    this.gzip = Bun.gzipSync(bytes);
    this.ready = brotli(bytes, { params: { [constants.BROTLI_PARAM_SIZE_HINT]: bytes.byteLength } }).then((b) => void (this.brotli = new Uint8Array(b)), () => {});
  }

  /** A part of it is never sent: a `Range` gets the whole, as it always did. */
  answer(req: Request): Response {
    const headers = varies(new Headers({ "content-type": this.type, "cache-control": this.cacheControl, etag: this.etag }));
    const seen = req.headers.get("if-none-match")?.split(",").map((tag) => tag.trim().replace(/^W\//, ""));
    if (seen?.some((tag) => tag === "*" || `W/${tag}` === this.etag)) return new Response(null, { status: 304, headers });
    const [encoding, body] = this.brotli && accepts(req, "br") ? (["br", this.brotli] as const) : accepts(req, "gzip") ? (["gzip", this.gzip] as const) : ([null, this.bytes] as const);
    if (encoding) headers.set("content-encoding", encoding);
    headers.set("content-length", String(body.byteLength));
    return new Response(req.method === "HEAD" ? null : body, { headers });
  }
}

/** A built file is named by its content, so what has it never asks again; the page itself is asked for each time. */
const FOREVER = "public, max-age=31536000, immutable";
/** Text the browser unpacks; a picture is packed already. */
const TEXT = /^(?:text\/|application\/(?:javascript|json|manifest\+json)|image\/svg\+xml)/;

/** What the page is made of: `page` answers its address, `files` each file by its path. */
type Built = { page: (req: Request) => Response; files: Record<string, (req: Request) => Response>; /** All of it is in its smallest form. */ ready: Promise<unknown> };

/** Bundle an HTML page as Bun's own HTML import does in production. Throws with the bundler's words. */
export async function buildPage(html: string): Promise<Built> {
  const built = await Bun.build({
    entrypoints: [html],
    target: "browser",
    minify: true,
    splitting: true,
    publicPath: "/",
    // The names an open page knows a newer build by (shell/build-watch.ts).
    naming: { entry: "chunk-[hash].[ext]", chunk: "chunk-[hash].[ext]", asset: "chunk-[name]-[hash].[ext]" },
    define: { "process.env.NODE_ENV": '"production"' },
    throw: false,
  });
  if (!built.success) throw new Error(built.logs.map(String).join("\n"));
  const files: Built["files"] = {};
  const ready: Promise<unknown>[] = [];
  let page: Built["page"] | undefined;
  for (const out of built.outputs) {
    const bytes = new Uint8Array(await out.arrayBuffer());
    if (!TEXT.test(out.type)) {
      files[`/${out.path.replace(/^\.\//, "")}`] = () => new Response(bytes, { headers: { "content-type": out.type, "cache-control": FOREVER } });
      continue;
    }
    const isPage = out.type.startsWith("text/html");
    const packed = new Packed(bytes, out.type, isPage ? "no-cache" : FOREVER);
    ready.push(packed.ready);
    if (isPage) page = (req) => packed.answer(req);
    else files[`/${out.path.replace(/^\.\//, "")}`] = (req) => packed.answer(req);
  }
  if (!page) throw new Error(`${html} built no page`);
  return { page, files, ready: Promise.all(ready) };
}

/** The Server's two pages, built. */
export async function buildPages(): Promise<{ panel: Built; pages: Built }> {
  const [panel, pages] = await Promise.all(["index.html", "pages/index.html"].map((html) => buildPage(join(import.meta.dir, html))));
  return { panel: panel!, pages: pages! };
}
