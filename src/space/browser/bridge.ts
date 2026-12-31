/**
 * What runs inside `ego-browser nodejs` for one task, for as long as the task is open (docs/browser.md#ego).
 * It is sent as text (`bridgeScript`), so it uses nothing from outside itself: ego's own globals, and one
 * socket to the Server that started it. When that socket closes, it ends the task's space.
 */

type Reply = Record<string, unknown>;
type EgoPage = {
  label: string;
  goto(url: string): Promise<unknown>;
  snapshot(o: { scope: string }): Promise<string>;
  click(ref: string): Promise<unknown>;
  mouse: { click(x: number, y: number): Promise<unknown> };
  fill(ref: string, text: string): Promise<unknown>;
  evaluate(js: string): Promise<unknown>;
  /** A PNG file with one pixel per CSS pixel of what is in sight; answers its path. */
  screenshot(): Promise<string>;
  cdp(method: string, params?: Reply): Promise<Reply>;
  events(): Promise<{ method: string; params: Reply }[]>;
};
type EgoTask = { page(label: string): EgoPage; pages(): Promise<EgoPage[]>; finish(o: { keep: string[] }): Promise<unknown> };
declare const createTaskSpace: (name: string, o?: { profileId: string }) => Promise<EgoTask>;

export type BridgeConfig = { socket: string; name: string; profile: string };

async function bridge(config: BridgeConfig): Promise<void> {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const task = await createTaskSpace(config.name, config.profile ? { profileId: config.profile } : undefined);
  let page = task.page("p1");
  let casting: Reply | undefined;
  let lastCast = "", lastSent = "";
  /** What ego wrote beside each number of the last snapshot: `role:button[name="Save"]`. */
  let locators = new Map<string, string>();
  let open = true;
  const ws = new WebSocket(config.socket);
  const say = (m: Reply) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };

  /** Until the document is loaded and has stopped changing for a moment. */
  const settle = async () => {
    let last: unknown = "";
    for (const until = Date.now() + 20_000; Date.now() < until; ) {
      await sleep(300);
      const now = await page.evaluate(`document.readyState === "complete" ? location.href + "|" + document.getElementsByTagName("*").length : ""`).catch(() => "");
      if (now && now === last) return;
      last = now;
    }
  };
  const where = async () => (await page.evaluate("({ url: location.href, title: document.title })")) as Reply;
  /** The locator that starts at `from`: up to a space, a comma or a closing bracket outside its own brackets and quotes. */
  const locatorAt = (text: string, from: number): string => {
    let depth = 0, quoted = false, i = from;
    for (; i < text.length && text[i] !== "\n"; i++) {
      const c = text[i];
      if (c === "\\") i++;
      else if (c === '"') quoted = !quoted;
      else if (quoted) continue;
      else if (c === "[") depth++;
      else if (depth === 0 && (c === " " || c === "]" || (c === "," && text[i + 1] === " "))) break;
      else if (c === "]") depth--;
    }
    return text.slice(from, i);
  };
  /**
   * Every raw CDP call makes ego forget its numbers, and a watched page that moves needs one per picture. The
   * locator then finds the same element, or ego refuses it when it fits several. A new document has none left.
   */
  const onElement = async (ref: string, act: (target: string) => Promise<unknown>) => {
    try {
      await act(ref);
    } catch (e) {
      const locator = locators.get(ref);
      if (!locator || !String((e as Error).message).startsWith("Stale ref")) throw e;
      await act(locator);
    }
  };
  /** A point of the page as the last screenshot shows it. */
  const pointOf = async (m: Reply) => {
    const [x, y] = [Number(m.x), Number(m.y)];
    const [width, height] = (await page.evaluate("[innerWidth, innerHeight]")) as [number, number];
    if (x >= width || y >= height) throw new Error(`${x},${y} is outside what is in sight, ${width} by ${height}`);
    return { x, y };
  };
  const look = async () => {
    await follow();
    // ego 0.6.6.20 writes `[ref=3, …]` where later ones write `@3 […]`; both take @3.
    const text = (await page.snapshot({ scope: "full_page" })).replace(/\[ref=(\d+)(?:, )?/g, "@$1 [");
    locators = new Map([...text.matchAll(/(@\d+) (?:\[loc=)?(?=(?:css|role|href):)/g)].map((m) => [m[1]!, locatorAt(text, m.index + m[0].length)]));
    return { ...(await where()), text: text.length > 20_000 ? `${text.slice(0, 20_000)}\n(the page goes on)` : text };
  };
  /** The newest of the task's pages is the one worked in: a sign-in pop-up, then again what was behind it. */
  const follow = async () => {
    const last = (await task.pages()).at(-1);
    if (!last) return void ws.close();
    if (last.label === page.label) return;
    if (casting) await page.cdp("Page.stopScreencast").catch(() => undefined);
    page = last;
    say({ event: "page" });
  };

  /** A JPEG's width and height, from its frame header. */
  const measure = (jpeg: Buffer): [number, number] => {
    for (let i = 2; i + 9 < jpeg.length; i += 2 + jpeg.readUInt16BE(i + 2)) {
      if (jpeg[i] !== 0xff) break;
      if (jpeg[i + 1]! >= 0xc0 && jpeg[i + 1]! <= 0xc2) return [jpeg.readUInt16BE(i + 7), jpeg.readUInt16BE(i + 5)];
    }
    return [Infinity, Infinity];
  };
  /**
   * The screencast has the pixels of the computer's own screen, whatever scale the page was given: on one at
   * 125 % a phone gets a blurred page. A picture that small only says that something changed; a screenshot is sent.
   */
  const sharp = async (data: string): Promise<string> => {
    const [w, h] = measure(Buffer.from(data, "base64"));
    if (!casting || w > Number(casting.maxWidth) * 0.9 || h > Number(casting.maxHeight) * 0.9) return data;
    return String(((await page.cdp("Page.captureScreenshot", { format: "jpeg", quality: casting.quality })) as Reply).data);
  };

  const ops: Record<string, (m: Reply) => Promise<unknown>> = {
    goto: async (m) => (await page.goto(String(m.url)), look()),
    snapshot: look,
    click: async (m) => {
      if (m.ref) await onElement(String(m.ref), (to) => page.click(to));
      else {
        const { x, y } = await pointOf(m);
        await page.mouse.click(x, y);
      }
      await settle();
      return look();
    },
    fill: async (m) => (await onElement(String(m.ref), (to) => page.fill(to, String(m.text))), {}),
    settle: async () => (await settle(), look()),
    screenshot: async () => {
      const { readFile, rm } = await import("node:fs/promises");
      const file = await page.screenshot();
      const png = await readFile(file, "base64");
      await rm(file, { force: true });
      return { png };
    },
    where,
    evaluate: async (m) => ({ value: await page.evaluate(String(m.js)) }),
    cdp: (m) => page.cdp(String(m.method), m.params as Reply),
    cast: async (m) => {
      await page.cdp("Page.stopScreencast").catch(() => undefined);
      casting = m.params as Reply | undefined;
      lastCast = lastSent = "";
      if (casting) await page.cdp("Page.startScreencast", casting);
      return {};
    },
  };
  ws.onmessage = (e) => {
    const raw: unknown = JSON.parse(String(e.data));
    if (!raw || typeof raw !== "object") return;
    const m: Reply = { ...raw };
    Promise.resolve(ops[String(m.op)]!(m)).then((value) => say({ id: m.id, value }), (err: Error) => say({ id: m.id, error: String(err.message ?? err).slice(0, 500) }));
  };
  ws.onclose = () => { open = false; };
  ws.onerror = () => { open = false; };

  for (let n = 0; open; n++) {
    // Pictures are read often while somebody looks; otherwise only pop-ups and dialogs matter.
    await sleep(casting ? 40 : 400);
    try {
      if (n % (casting ? 12 : 2) === 0) await follow();
      for (const e of await page.events()) {
        if (e.method === "Page.screencastFrame") {
          const m = e.params.metadata as { deviceWidth: number; deviceHeight: number };
          await page.cdp("Page.screencastFrameAck", { sessionId: e.params.sessionId });
          // A screenshot makes the screencast send the same picture again.
          if (e.params.data === lastCast) continue;
          lastCast = String(e.params.data);
          const data = await sharp(lastCast);
          if (data === lastSent) continue;
          lastSent = data;
          say({ event: "frame", data, width: m.deviceWidth, height: m.deviceHeight });
        } else if (e.method === "Page.javascriptDialogOpening") {
          // A native dialog stops the page. A notice is passed; a question is answered no.
          await page.cdp("Page.handleJavaScriptDialog", { accept: e.params.type === "alert" || e.params.type === "beforeunload" });
        } else if (e.method === "Page.loadEventFired" || (e.method === "Page.frameNavigated" && !(e.params.frame as Reply).parentId)) {
          if (e.method === "Page.frameNavigated") locators.clear();
          say({ event: "moved" });
        }
      }
    } catch {
      // The page is changing, or the person took the space in ego's own window: what is asked next says so.
      await sleep(300);
    }
  }
  await page.cdp("Emulation.clearDeviceMetricsOverride").catch(() => undefined);
  await task.finish({ keep: [] });
  process.exit(0);
}

/** `await null` first: ego takes a script for a module only by its syntax, and `await (…)` alone is also a call in a plain script. */
export const bridgeScript = (config: BridgeConfig): string => `await null;\nawait (${bridge.toString()})(${JSON.stringify(config)});\n`;
