import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type Browser, findChrome, launch } from "../../../skills/app-fix/cdp.ts";

// The button stepping aside in a real page (docs/feedback.md#out-of-the-way). Launches headless Chrome,
// like verify-app's end-to-end tests: VERIFY_APP_E2E=1 HOME=$(mktemp -d) bun test ./src/web/dock/dock.test.ts
describe.skipIf(process.env.VERIFY_APP_E2E !== "1")("the dock in Chrome", () => {
  let server: ReturnType<typeof Bun.serve>;
  let browser: Browser;

  beforeAll(async () => {
    const built = await Bun.build({ entrypoints: [join(import.meta.dir, "dock.ts")], target: "browser", format: "esm", loader: { ".css": "text" } });
    if (!built.success) throw new Error(built.logs.map((l) => l.message).join("; "));
    const js = await built.outputs[0]!.text();
    // A composer bar along the bottom with its send button in the corner, the way the apps that complained had it.
    const page = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><style>
      body { margin: 0; height: 100vh; }
      .bar { position: fixed; left: 0; right: 0; bottom: 0; height: 64px; display: flex; align-items: center; gap: 8px; padding: 0 12px; border-top: 1px solid #ccc; }
      .bar input { flex: 1; } #send { width: 44px; height: 44px; }
      .toast { position: fixed; right: 12px; bottom: 80px; width: 220px; padding: 12px; background: #222; color: #fff; }
    </style></head><body><div class="bar"><input placeholder="Message"><button id="send">Send</button></div><script type="module">import { spaceDock } from "/dock.js";
      // The dock's shadow root is closed: kept here for the tests to reach the button.
      const attach = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function (init) { return (window.dockRoot = attach.call(this, init)); };
      window.opened = 0;
      // One action, registered the way Fix this does.
      spaceDock().register({ id: "fix", icon: "<svg></svg>", label: () => "Fix this", priority: 1, open() { window.opened++; }, close() {}, isOpen: () => false }, { app: "e2e" });
    </script></body></html>`;
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => new URL(req.url).pathname === "/dock.js" ? new Response(js, { headers: { "content-type": "text/javascript" } }) : new Response(page, { headers: { "content-type": "text/html" } }) });
    browser = await launch((await findChrome())!);
  }, 30_000);
  afterAll(async () => {
    await browser?.close();
    server?.stop(true);
  });

  /** Opens the page at a width and gives back an evaluator in it. */
  const open = async (width: number, height: number) => {
    const { targetId } = await browser.cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await browser.cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    await browser.cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 768 }, sessionId);
    await browser.cdp.send("Page.navigate", { url: `http://127.0.0.1:${server.port}/` }, sessionId);
    const evaluate = async <T>(expression: string): Promise<T> =>
      (await browser.cdp.send<{ result: { value: T } }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)).result.value;
    await evaluate(`new Promise((r) => { const t = () => window.__spaceDock?.anchor() ? setTimeout(r, 400) : setTimeout(t, 50); t(); })`);
    const input = (method: string, params: Record<string, unknown>) => browser.cdp.send(method, params, sessionId);
    return Object.assign(evaluate, { input });
  };
  // What the button covers: the page element under its centre (the dock's own host when it covers nothing of the page's).
  const probe = `(() => { const a = window.__spaceDock.anchor(); const x = innerWidth - a.right - a.size / 2, y = innerHeight - a.bottom - a.size / 2;
    const send = document.getElementById("send").getBoundingClientRect();
    const box = { left: innerWidth - a.right - a.size, top: innerHeight - a.bottom - a.size, right: innerWidth - a.right, bottom: innerHeight - a.bottom };
    const overlaps = (r) => !(r.right <= box.left || r.left >= box.right || r.bottom <= box.top || r.top >= box.bottom);
    const toast = document.querySelector(".toast")?.getBoundingClientRect();
    return { bottom: a.bottom, coversSend: overlaps(send), coversToast: toast ? overlaps(toast) : false, under: document.elementsFromPoint(x, y)[0]?.tagName }; })()`;

  for (const [w, h] of [[375, 812], [1440, 900]] as const) {
    test(`${w} px: above the send button, above a toast that comes, back down when it goes`, async () => {
      const evaluate = await open(w, h);
      const first = await evaluate<{ bottom: number; coversSend: boolean; under: string }>(probe);
      expect(first.coversSend).toBe(false);
      expect(first.bottom).toBeGreaterThanOrEqual(54 + 8); // the send button's top, and the gap
      expect(first.under).toBe("SPACE-DOCK");

      await evaluate(`(() => { const t = document.createElement("div"); t.className = "toast"; t.setAttribute("role", "status"); t.textContent = "Saved"; document.body.append(t); return new Promise((r) => setTimeout(r, 400)); })()`);
      const withToast = await evaluate<{ bottom: number; coversSend: boolean; coversToast: boolean }>(probe);
      expect(withToast).toMatchObject({ coversSend: false, coversToast: false });
      expect(withToast.bottom).toBeGreaterThan(first.bottom);

      await evaluate(`(() => { document.querySelector(".toast").remove(); return new Promise((r) => setTimeout(r, 400)); })()`);
      expect((await evaluate<{ bottom: number }>(probe)).bottom).toBe(first.bottom);
    }, 30_000);
  }

  test("a mouse press, a tap, a key and a bare click each open it once", async () => {
    const page = await open(1440, 900);
    const { x, y } = await page<{ x: number; y: number }>(`(() => { const a = window.__spaceDock.anchor(); return { x: innerWidth - a.right - a.size / 2, y: innerHeight - a.bottom - a.size / 2 }; })()`);
    const opened = async () => { await Bun.sleep(100); return page<number>("window.opened"); };

    await page(`window.dockRoot.querySelector(".fab").click()`);
    expect(await opened()).toBe(1);
    for (const type of ["mousePressed", "mouseReleased"]) await page.input("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    expect(await opened()).toBe(2);
    await page.input("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await page.input("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await Bun.sleep(400);
    expect(await opened()).toBe(3);
    await page(`window.dockRoot.querySelector(".fab").focus()`);
    for (const type of ["keyDown", "keyUp"]) await page.input("Input.dispatchKeyEvent", { type, key: " ", code: "Space", text: type === "keyDown" ? " " : undefined, windowsVirtualKeyCode: 32 });
    expect(await opened()).toBe(4);
  }, 30_000);

  test("a spot the person dragged it to is kept, controls or not", async () => {
    const evaluate = await open(375, 812);
    await evaluate(`(() => { localStorage.setItem("space-feedback.pos.e2e", JSON.stringify({ right: 16, bottom: 16 })); location.reload(); })()`);
    await Bun.sleep(300);
    await evaluate(`new Promise((r) => { const t = () => window.__spaceDock?.anchor() ? setTimeout(r, 400) : setTimeout(t, 50); t(); })`);
    expect(await evaluate<{ bottom: number; coversSend: boolean }>(probe)).toMatchObject({ bottom: 16, coversSend: true });
  }, 30_000);
});
