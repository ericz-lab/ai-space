#!/usr/bin/env bun
/**
 * A stand-in for `ego-browser nodejs`: it runs the script on stdin with ego's globals over a page that is
 * only a few fields, so the hand-over is tested without a browser (browser.test.ts). The page: a code
 * field at y < 50, a password below it, a sign-in button at y >= 100; the right code opens the drafts.
 * What the mouse and a finger do is posted to the page's address when that is on this machine; at /busy the first release fails.
 */
const state = { url: "", code: "", password: "secret-value", field: "", signedIn: false, saved: false, cast: false, frames: 0, width: 1728, height: 941, scale: 1, fresh: false, refused: false };

const tell = async (...what: unknown[]) => {
  if (state.url.startsWith("http://127.0.0.1")) await fetch(state.url, { method: "POST", body: what.join(" ") });
};

const page = {
  label: "p1",
  goto: async (url: string) => { if (url.includes("refused")) throw new Error("net::ERR_CONNECTION_REFUSED"); state.url = url; },
  snapshot: async () => ((state.fresh = true), state.signedIn ? `h1 "${state.saved ? "Saved" : "Drafts"}"\n@1 role:button[name="Save \\"it\\", now"] [focused]` : `textbox @1 [value=${state.code}]\ntextbox @2 [type=password, filled]\n@3 button "Sign in"`),
  click: async (ref: string) => {
    if (ref.startsWith("@") && !state.fresh) throw new Error(`Stale ref: ${ref}; take a new snapshot`);
    if (state.signedIn && (ref === "@1" || ref === 'role:button[name="Save \\"it\\", now"]')) state.saved = true; else if (ref !== "@3") throw new Error(`no ${ref} on this page`);
  },
  hover: async (ref: string) => tell("hover", ref),
  mouse: {
    click: async (x: number, y: number) => tell("click", x, y),
    move: async (x: number, y: number) => tell("move", x, y),
    down: async () => tell("down"),
    up: async () => {
      if (state.url.endsWith("/busy") && !state.refused) throw ((state.refused = true), new Error("the space is with the user"));
      await tell("up");
    },
  },
  screenshot: async () => {
    const file = `${process.env.TMPDIR ?? "/tmp"}/testing-ego-${process.pid}.png`;
    await Bun.write(file, "a picture");
    return file;
  },
  fill: async (_ref: string, text: string) => { state.code = text; },
  evaluate: async (js: string) => (js === "[innerWidth, innerHeight]" ? [state.width, state.height] : js.includes("return s.at") ? (state.url.endsWith("/frame") ? null : { x: 50, y: 20 }) : js.includes("readyState") ? state.url : js.includes("document.title") ? { url: state.url, title: "Shop" } : js.includes("activeElement") ? state.field : null),
  cdp: async (method: string, params: Record<string, unknown> = {}) => {
    state.fresh = false;
    if (method === "Page.startScreencast") Object.assign(state, { cast: true, frames: 1 });
    if (method === "Emulation.setDeviceMetricsOverride") Object.assign(state, { width: params.width, height: params.height, scale: params.deviceScaleFactor });
    if (method === "Emulation.clearDeviceMetricsOverride") Object.assign(state, { width: 1728, height: 941 });
    if (method === "Input.dispatchTouchEvent") await tell(params.type, JSON.stringify(params.touchPoints));
    if (method === "Input.insertText" && state.field === "text") state.code += String(params.text);
    if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
      const y = Number(params.y);
      // The far bottom loses the size the page was given, as ego once did.
      if (y > 500) Object.assign(state, { width: 1728, height: 941, frames: 1 });
      state.field = y < 50 ? "text" : y < 100 ? "password" : "";
      if (y >= 100 && state.code === "2468") state.signedIn = true;
    }
    return {};
  },
  events: async () => (state.frames-- > 0 ? [{ method: "Page.screencastFrame", params: { sessionId: 1, metadata: { deviceWidth: state.width, deviceHeight: state.height }, data: Buffer.from(`${state.width}`.padEnd(state.url.includes("heavy") ? 600_000 * Number(state.scale) : 0)).toString("base64") } }] : []),
};
Object.assign(globalThis, {
  profiles: async () => [{ id: "Profile 1", name: "shop", isDefault: true }],
  createTaskSpace: async () => ({ page: () => page, pages: async () => [page], finish: async () => {} }),
});
await new Function(`return (async () => { ${await Bun.stdin.text()} })()`)();
