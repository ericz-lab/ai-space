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
  fill(ref: string, text: string): Promise<unknown>;
  evaluate(js: string): Promise<unknown>;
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
  const look = async () => {
    await follow();
    const text = await page.snapshot({ scope: "full_page" });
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

  const ops: Record<string, (m: Reply) => Promise<unknown>> = {
    goto: async (m) => (await page.goto(String(m.url)), look()),
    snapshot: look,
    click: async (m) => (await page.click(String(m.ref)), await settle(), look()),
    fill: async (m) => (await page.fill(String(m.ref), String(m.text)), {}),
    settle: async () => (await settle(), look()),
    where,
    evaluate: async (m) => ({ value: await page.evaluate(String(m.js)) }),
    cdp: (m) => page.cdp(String(m.method), m.params as Reply),
    cast: async (m) => {
      await page.cdp("Page.stopScreencast").catch(() => undefined);
      casting = m.params as Reply | undefined;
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
          say({ event: "frame", data: e.params.data, width: m.deviceWidth, height: m.deviceHeight });
          await page.cdp("Page.screencastFrameAck", { sessionId: e.params.sessionId });
        } else if (e.method === "Page.javascriptDialogOpening") {
          // A native dialog stops the page. A notice is passed; a question is answered no.
          await page.cdp("Page.handleJavaScriptDialog", { accept: e.params.type === "alert" || e.params.type === "beforeunload" });
        } else if (e.method === "Page.loadEventFired" || (e.method === "Page.frameNavigated" && !(e.params.frame as Reply).parentId)) say({ event: "moved" });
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
