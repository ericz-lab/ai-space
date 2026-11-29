/**
 * The fake Space's download shapes (`files: true`, the `downloads` flows of dev/screenshots.ts). The
 * app Files runs on an origin of its own (a loopback port, as an app on its own host), and its page
 * offers a file each way a page can start a download; a third server stands in for another site's
 * object storage (a presigned address). Files is a `node:http` server because Bun's own server
 * leaves out a streamed body's Content-Length and ends a broken stream cleanly, and the slow and
 * the breaking downloads need both.
 *
 *   <files>/                     the page: the links and buttons below, each with an id
 *   <files>/get/<name>           an attachment (Content-Disposition), a few KB
 *   <files>/raw/<name>           an inline text file, saved through a link's `download` attribute
 *   <files>/slow/<name>          an attachment of 3 MB sent over about nine seconds (progress, Cancel)
 *   <files>/fail/<name>          an attachment that breaks part way (the first try and Chromium's five
 *                                automatic resumptions: it fails), whole when asked again after (Retry)
 *   <space>/files/<name>         an attachment on the Space's own origin (a link from Files, from
 *                                Decks or from the panel to it), served by dev/fake-space.ts
 *   <storage>/obj/<name>?X-Amz-Signature=…   an attachment on another site
 */
import { createServer, type Server } from "node:http";

export type FakeFiles = { url: string; storage: string; stop(): void };

const attachment = (name: string, size?: number) => ({ "content-disposition": `attachment; filename="${name}"`, "content-type": "application/octet-stream", ...(size !== undefined ? { "content-length": String(size) } : {}) });

export function filesPage(space: string, storage: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Files</title><style>body{font:15px/1.5 system-ui,sans-serif;margin:0;padding:24px 28px;background:#fbfaf6;color:#222}a,button{display:inline-block;font:inherit;margin:0 12px 10px 0;padding:6px 12px;border:1px solid #ccc;border-radius:8px;background:#fff;color:#333;text-decoration:none}@media (prefers-color-scheme:dark){body{background:#1d1f27;color:#eee}a,button{background:#2a2d38;color:#eee;border-color:#444}}</style></head><body>
<h1>Files</h1><p>Each way a page can start a download.</p>
<p><a id="same" href="get/report.pdf">Report (attachment)</a><a id="attr" href="raw/notes.txt" download="notes.txt">Notes (download attribute)</a><a id="blank" href="get/slides.pdf" target="_blank">Slides (new tab)</a><button id="open" onclick="window.open('get/sheet.csv')">Sheet (window.open)</button><button id="blob">Export (blob)</button></p>
<p><a id="space" href="${space}/files/space-report.pdf">On the Space</a><a id="cross" href="${storage}/obj/photo.jpg?X-Amz-Signature=fake-secret-token">Photo (another site)</a><a id="slow" href="slow/big.bin">Big file (slow)</a><a id="fail" href="fail/broken.zip">Backup (breaks once)</a></p>
<script>
document.getElementById("blob").onclick = () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify({ made: "by script" })], { type: "application/json" }));
  a.download = "export.json";
  document.body.append(a);
  a.click();
  a.remove();
};
</script>
</body></html>`;
}

/** The Space-origin route `/files/<name>`, or null for any other path. */
export function spaceFileRoute(path: string): Response | null {
  const m = /^\/files\/([^/]+)$/.exec(path);
  if (!m) return null;
  const name = decodeURIComponent(m[1]!);
  return new Response(new Uint8Array(8 * 1024).fill(0x63), { headers: attachment(name) });
}

/** Bun's `node:http` knows its port as soon as `listen` returns. */
const listen = (s: Server) => (s.listen(0, "127.0.0.1"), (s.address() as { port: number }).port);

export function startFiles(space: () => string): FakeFiles {
  /** How often each breaking file was asked for: the first try and Chromium's 5 automatic resumptions (download_item_impl.cc `kMaxAutoResumeAttempts`) break. */
  const asked = new Map<string, number>();
  const BREAKS = 6;
  const storage = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const name = new URL(req.url).pathname.replace(/^\/obj\//, "") || "object.bin";
      return new Response(`stored ${name}\n`, { headers: attachment(decodeURIComponent(name)) });
    },
  });
  const storageUrl = `http://127.0.0.1:${storage.port}`;
  const files = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return void res.end(filesPage(space(), storageUrl));
    }
    const m = /^\/(get|raw|slow|fail)\/([^/]+)$/.exec(path);
    if (!m) {
      res.writeHead(404);
      return void res.end("not found");
    }
    const kind = m[1]!;
    const name = decodeURIComponent(m[2]!);
    if (kind === "raw") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      return void res.end(`Notes of the fake Space (${name}).\n`);
    }
    if (kind === "get") {
      res.writeHead(200, attachment(name, 8 * 1024));
      return void res.end(new Uint8Array(8 * 1024).fill(0x62));
    }
    // Slow: 3 MB in 64 KB pieces every 190 ms. Fail: 1 MB, cut after 160 KB while it breaks.
    const n = (asked.get(name) ?? 0) + 1;
    if (kind === "fail") asked.set(name, n);
    const breaks = kind === "fail" && n <= BREAKS;
    const size = kind === "slow" ? 3 * 1024 * 1024 : 1024 * 1024;
    const [piece, every] = kind === "slow" ? [64 * 1024, 190] : breaks ? [32 * 1024, 40] : [256 * 1024, 20];
    res.writeHead(200, attachment(name, size));
    let sent = 0;
    const timer = setInterval(() => {
      if (breaks && sent >= 160 * 1024) {
        clearInterval(timer);
        return void res.destroy();
      }
      if (sent >= size) {
        clearInterval(timer);
        return void res.end();
      }
      const n = Math.min(piece, size - sent);
      res.write(new Uint8Array(n).fill(0x61));
      sent += n;
    }, every);
    res.on("close", () => clearInterval(timer));
  });
  const port = listen(files);
  return {
    url: `http://127.0.0.1:${port}/`,
    storage: storageUrl,
    stop: () => {
      storage.stop(true);
      files.closeAllConnections?.();
      files.close();
    },
  };
}
