/**
 * Real input on an X11 display for dev/desktop-selftest.ts, through the XTEST extension (libXtst,
 * which every Electron on Linux needs anyway, so nothing is installed for it): key presses and
 * releases, pointer moves and clicks, as the X server's own input. libuiohook's X11 hook (XRecord)
 * sees them as it sees a keyboard's. Only for the display in `DISPLAY`: the harness runs on a display
 * of its own (Xvfb, or XWayland of a headless compositor), never the person's.
 *
 * The window checks read `xprop` and `xwininfo` (x11-utils) when they are there.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";

const KEYSYM: Record<string, number> = { rightAlt: 0xffea, rightCtrl: 0xffe4, leftCtrl: 0xffe3, rightSuper: 0xffec, menu: 0xff67, pause: 0xff13, scrollLock: 0xff14 };

function open() {
  const x = dlopen("libX11.so.6", {
    XOpenDisplay: { args: [FFIType.ptr], returns: FFIType.ptr },
    XCloseDisplay: { args: [FFIType.ptr], returns: FFIType.i32 },
    XKeysymToKeycode: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.u8 },
    XSync: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  });
  const t = dlopen("libXtst.so.6", {
    XTestFakeKeyEvent: { args: [FFIType.ptr, FFIType.u32, FFIType.i32, FFIType.u64], returns: FFIType.i32 },
    XTestFakeMotionEvent: { args: [FFIType.ptr, FFIType.i32, FFIType.i32, FFIType.i32, FFIType.u64], returns: FFIType.i32 },
    XTestFakeButtonEvent: { args: [FFIType.ptr, FFIType.u32, FFIType.i32, FFIType.u64], returns: FFIType.i32 },
  });
  const name = Buffer.from(`${process.env.DISPLAY ?? ""}\0`);
  const d = x.symbols.XOpenDisplay(ptr(name));
  if (!d) throw new Error(`cannot open the X display ${process.env.DISPLAY}`);
  return { x: x.symbols, t: t.symbols, d, close: () => (x.symbols.XCloseDisplay(d), x.close(), t.close()) };
}

export async function keyHold(keys: string[], ms: number): Promise<void> {
  const o = open();
  try {
    const codes = keys.map((k) => {
      const c = o.x.XKeysymToKeycode(o.d, KEYSYM[k] ?? 0);
      if (!c) throw new Error(`no keycode for ${k}`);
      return c;
    });
    for (const c of codes) o.t.XTestFakeKeyEvent(o.d, c, 1, 0);
    o.x.XSync(o.d, 0);
    await Bun.sleep(ms);
    for (const c of [...codes].reverse()) o.t.XTestFakeKeyEvent(o.d, c, 0, 0);
    o.x.XSync(o.d, 0);
  } finally {
    o.close();
  }
}

export async function pointer(x: number, y: number, click = false): Promise<void> {
  const o = open();
  try {
    o.t.XTestFakeMotionEvent(o.d, -1, Math.round(x), Math.round(y), 0);
    o.x.XSync(o.d, 0);
    if (click) {
      await Bun.sleep(300);
      o.t.XTestFakeButtonEvent(o.d, 1, 1, 0);
      o.x.XSync(o.d, 0);
      await Bun.sleep(80);
      o.t.XTestFakeButtonEvent(o.d, 1, 0, 0);
      o.x.XSync(o.d, 0);
    }
  } finally {
    o.close();
  }
}

/**
 * The window's X properties that make it an ornament: above, out of the taskbar, never taking the keyboard.
 *
 * Chromium creates a window that may not be activated (`focusable: false`) override-redirect ("an
 * in-activatable window should not interact with the system wm", ui/ozone/platform/x11/x11_window.cc):
 * no window manager manages it, so it carries no _NET_WM_STATE at all, is in no task list
 * (_NET_CLIENT_LIST), and is never given the focus; a window manager stacks the windows it manages
 * under it. For such a window the checks are those: unmanaged, mapped, not in _NET_CLIENT_LIST. That
 * it stays above a window the window manager raises later is checked with real clicks (the `click` cues).
 */
export async function inspect(window: number): Promise<{ ok: boolean; detail: string; unverified?: string }> {
  const run = async (cmd: string[]) => {
    try {
      const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
      const out = await new Response(p.stdout).text();
      return (await p.exited) === 0 ? out : null;
    } catch {
      return null;
    }
  };
  const id = `0x${window.toString(16)}`;
  if (!Bun.which("xprop")) return { ok: true, detail: "xprop not found", unverified: "the window's X properties (install x11-utils)" };
  const props = await run(["xprop", "-id", id]);
  // Not a window of this X display: the client is not on X11 (under Wayland it should have moved itself to XWayland).
  if (props === null) return { ok: false, detail: `${id} is no window on the X display ${process.env.DISPLAY}` };
  // What the window manager says it supports: a WM without _NET_WM_STATE_ABOVE (weston's XWayland) keeps no window above.
  const supported = (await run(["xprop", "-root", "_NET_SUPPORTED", "_NET_SUPPORTING_WM_CHECK"])) ?? "";
  const above = /_NET_WM_STATE_ABOVE/.test(props);
  const skip = /_NET_WM_STATE_SKIP_TASKBAR/.test(props);
  const noInput = /Client accepts input or input focus: False/.test(props);
  const info = (await run(["xwininfo", "-id", id])) ?? "";
  const geo = info.match(/Absolute upper-left X:\s+(-?\d+)[\s\S]*?Absolute upper-left Y:\s+(-?\d+)[\s\S]*?Width:\s+(\d+)[\s\S]*?Height:\s+(\d+)[\s\S]*?Map State:\s+(\w+)/);
  const unmanaged = /Override Redirect State:\s+yes/.test(info);
  const mapped = geo?.[5] === "IsViewable";
  const flat = props.split("\n").filter((l) => /_NET_WM_STATE|_NET_WM_WINDOW_TYPE|WM_HINTS|input|_NET_WM_USER_TIME|WM_TRANSIENT|_MOTIF/.test(l)).join(" ").replace(/\s+/g, " ").trim();
  const wmAbove = /_NET_WM_STATE_ABOVE/.test(supported);
  const where = `${geo ? `at ${geo[1]},${geo[2]} ${geo[3]}x${geo[4]} ${geo[5]}` : "no geometry"}; ${flat.slice(0, 400)}`;
  if (unmanaged) {
    // The task list a taskbar shows: the windows the window manager manages.
    const list = (await run(["xprop", "-root", "_NET_CLIENT_LIST"])) ?? "";
    const listed = (list.match(/0x[0-9a-f]+/gi) ?? []).some((w) => Number.parseInt(w, 16) === window);
    const detail = `override-redirect (no window manager manages it, so no _NET_WM_STATE and never focused), in the task list ${listed}; ${where}`;
    if (!wmAbove) return { ok: true, detail, unverified: `the window manager supports no _NET_WM_STATE_ABOVE (${supported.replace(/\s+/g, " ").slice(0, 200)}); ${detail}` };
    return { ok: mapped && !listed, detail };
  }
  const detail = `managed: above ${above}, skip taskbar ${skip}, takes no input focus ${noInput}; ${where}`;
  if (!wmAbove) return { ok: true, detail, unverified: `the window manager supports no _NET_WM_STATE_ABOVE (${supported.replace(/\s+/g, " ").slice(0, 200)}); ${detail}` };
  return { ok: above && skip && mapped, detail };
}
