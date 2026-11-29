/**
 * `bun dev/desktop-selftest.ts [--wayland] [--packaged=<executable>] [--electron-arg=<switch>…]`: the
 * floating ball and the spoken note's key checked in the running client on this system
 * (src/main/features/desktop-selftest.ts says what), against the fake Space, in a throwaway
 * `--user-data`, with real input where this system lets a program make it:
 *
 *   Linux (X11, or XWayland)  XTest: Right Alt held, the pointer moved, clicks (dev/input/x11.ts);
 *                             xprop for the window's state. Run it on a display of its own (xvfb-run).
 *   Linux `--wayland`         the same pointer, and the note's key as a portal shortcut: the harness
 *                             starts a private session bus with the real xdg-desktop-portal and a
 *                             stand-in desktop backend (dev/fake-portal.ts) that presses it. Needs a
 *                             Wayland compositor of its own in WAYLAND_DISPLAY (headless weston) with
 *                             XWayland in DISPLAY.
 *   Windows                   SendInput: Right Alt, then AltGr's Left Ctrl + Right Alt, the pointer and
 *                             clicks; the window's extended styles (dev/input/windows.ps1).
 *   macOS                     no input (that needs Accessibility, not asked of a test run): the key is
 *                             fed to the hook's rules; the window server's list for the window's level
 *                             (dev/input/macos.ts).
 *
 * The microphone is a WAV file; nothing is pasted. Prints `[desktop] ok|fail …` and exits non-zero on
 * any failure. Only the processes it started are stopped.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pcm16FromFloat } from "../src/shared/audio.ts";
import { wav } from "../src/core/voice.ts";
import { buildElectron } from "../build.ts";
import { startFakeSpace } from "./fake-space.ts";

const HERE = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
// Electron's own switches: `--electron-arg=--no-sandbox` (Bun keeps a bare `--` for itself).
const own = argv;
const extra = argv.filter((a) => a.startsWith("--electron-arg=")).map((a) => a.slice("--electron-arg=".length));
const packaged = own.find((a) => a.startsWith("--packaged="))?.slice(11);
const wayland = own.includes("--wayland");
const CONN = "5F0E8C2A-1B7D-4E2A-9C61-0D6A3B9E7F10";
const os = process.platform;

let failed = false;
const say = (ok: boolean, name: string, detail: string) => {
  if (!ok) failed = true;
  console.log(`[desktop] ${ok ? "ok" : "fail"} ${name}: ${detail}`);
};

// Under --wayland: a private session bus first, with the real portal and the stand-in backend in it.
if (wayland && os === "linux" && !own.includes("--inner")) {
  const dir = await mkdtemp(join(tmpdir(), "ai-space-desktop-bus-"));
  const p = Bun.spawn(["dbus-run-session", "--", process.execPath, resolve(import.meta.path), ...own, "--inner", `--dir=${dir}`], { stdout: "inherit", stderr: "inherit", stdin: "inherit", env: { ...process.env, XDG_RUNTIME_DIR_OUTER: process.env.XDG_RUNTIME_DIR ?? "", DBUS_SESSION_BUS_ADDRESS: "" } });
  const code = await p.exited;
  for (let i = 0; i < 30; i++) {
    try {
      await rm(dir, { recursive: true, force: true });
      break;
    } catch {
      await Bun.sleep(200);
    }
  }
  process.exit(code);
}

if (!packaged) await buildElectron({ minify: false });
// Electron's own binary, not its `.bin` wrapper (whose Node relay would sit between the harness and the client's standard input); fetched on first use, as the wrapper does.
const electron = packaged ? [packaged, ...extra] : [String(require(join(HERE, "node_modules", "electron", "index.js"))), ...extra, HERE];

// The portal (Wayland only).
let backend: Awaited<ReturnType<typeof import("./fake-portal.ts").startFakeBackend>> | undefined;
let portalProc: ReturnType<typeof Bun.spawn> | undefined;
let busEnv: Record<string, string> = {};
if (wayland) {
  const fp = await import("./fake-portal.ts");
  const dir = own.find((a) => a.startsWith("--dir="))!.slice(6);
  busEnv = await fp.backendConfig(dir);
  const env = { ...process.env, ...busEnv };
  backend = await fp.startFakeBackend(env);
  const exe = fp.portalExecutable();
  if (!exe) {
    say(false, "xdg-desktop-portal", "not installed");
    process.exit(1);
  }
  // Its document portal mounts in XDG_RUNTIME_DIR: one of our own, never the person's (the compositor's socket is reached by WAYLAND_DISPLAY's path).
  portalProc = Bun.spawn([exe, "--replace"], { stdout: "ignore", stderr: "ignore", env: { ...env, XDG_RUNTIME_DIR: dir } });
  say(await fp.waitForName("org.freedesktop.portal.Desktop", 10_000, env), "xdg-desktop-portal on a private bus", exe);
}

// Two seconds of a voice-like tone as the microphone.
const tmp = await mkdtemp(join(tmpdir(), "ai-space-desktop-"));
const wavFile = join(tmp, "speech.wav");
{
  const rate = 16_000;
  const f = new Float32Array(rate * 2);
  for (let i = 0; i < f.length; i++) f[i] = 0.25 * Math.sin((2 * Math.PI * 180 * i) / rate) * (0.6 + 0.4 * Math.sin((2 * Math.PI * 3 * i) / rate));
  await Bun.write(wavFile, wav(pcm16FromFloat(f), rate));
}

const fake = startFakeSpace();
const userData = join(tmp, "user-data");
await Bun.write(join(userData, "config", "connections.json"), JSON.stringify([{ id: CONN, name: "Studio", url: fake.url, isDefault: true }]));
await Bun.write(join(userData, "config", "desktop-settings.json"), JSON.stringify({ menuBar: false, features: { floatingBall: { enabled: true }, voice: { notes: true, screenshot: false } } }));

// ---------------------------------------------------------------- the system's input and window checks

const ps = async (...args: string[]) => {
  const p = Bun.spawn(["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(HERE, "dev", "input", "windows.ps1"), ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = [await new Response(p.stdout).text(), await new Response(p.stderr).text(), await p.exited];
  if (code !== 0) throw new Error(`windows.ps1 ${args[0]}: ${err.trim() || code}`);
  return out.trim();
};
const x11 = os === "linux" && !!process.env.DISPLAY ? await import("./input/x11.ts") : undefined;

type Cue = Record<string, unknown>;
const noteCount = { seen: 0 };

async function answer(name: string, d: Cue): Promise<Cue> {
  const scale = Number(d.scale ?? 1);
  switch (name) {
    case "native": {
      if (os === "darwin") {
        const r = await (await import("./input/macos.ts")).inspect(Number(d.pid), d.bounds as { x: number; y: number; width: number; height: number });
        say(r.ok, "native ball window (the window server's list)", r.detail);
      } else if (os === "win32") {
        const out = await ps("inspect", String(d.window));
        const ok = /topmost True/.test(out) && /toolwindow True/.test(out) && /noactivate True/.test(out) && /appwindow False/.test(out) && /visible True/.test(out) && /foreground False/.test(out);
        say(ok, "native ball window (extended styles)", out);
      } else if (x11) {
        const r = await x11.inspect(Number(d.window));
        if (r.unverified) console.log(`[desktop] unverified: ${r.unverified}`);
        else say(r.ok, "native ball window (X properties)", r.detail);
      }
      return { done: true };
    }
    case "pointer":
    case "click": {
      const x = Math.round(Number(d.x) * scale);
      const y = Math.round(Number(d.y) * scale);
      if (x11) {
        await x11.pointer(x, y, name === "click");
        if (name === "click" && process.env.AI_SPACE_SELFTEST_DEBUG) console.log((await new Response(Bun.spawn(["xwininfo", "-root", "-children"], { stdout: "pipe" }).stdout).text()).split("\n").filter((l) => /0x/.test(l)).slice(0, 8).join("\n"));
      }
      else if (os === "win32") await ps("pointer", String(x), String(y), name === "click" ? "click" : "");
      else return { skip: "no input is posted on macOS (Accessibility)" };
      await Bun.sleep(300);
      return { done: true };
    }
    case "wm": {
      // A bare X server (Xvfb, a rootful XWayland) has no window manager: nothing keeps a window above another…
      if (x11) {
        // …and weston's XWayland window manager keeps none above (it supports no _NET_WM_STATE_ABOVE).
        const p = Bun.spawn(["xprop", "-root", "_NET_SUPPORTED"], { stdout: "pipe", stderr: "ignore" });
        const out = await new Response(p.stdout).text();
        await p.exited;
        return { wm: /_NET_WM_STATE_ABOVE/.test(out) };
      }
      return { wm: true };
    }
    case "key-hold":
    case "key-hold-altgr": {
      const ms = Number(d.ms ?? 1500);
      if (d.mechanism === "drive") return { skip: "no native key hook in this run" };
      if (x11 && name === "key-hold") await x11.keyHold([String(d.key)], ms);
      else if (os === "win32") console.log(`[desktop] windows.ps1: ${await ps("key-hold", String(ms), name === "key-hold-altgr" ? "altgr" : "")}`);
      else return { skip: `no way to press ${String(d.key)} here` };
      return { done: true };
    }
    case "portal-hold": {
      if (!backend) return { skip: "no portal backend" };
      backend.press(String(d.id), true);
      await Bun.sleep(Number(d.ms ?? 1500));
      backend.press(String(d.id), false);
      return { done: true };
    }
    case "note-check": {
      for (let i = 0; i < 40 && fake.voice.notes.length <= noteCount.seen; i++) await Bun.sleep(100);
      const fresh = fake.voice.notes.slice(noteCount.seen);
      noteCount.seen = fake.voice.notes.length;
      const n = fresh.at(-1);
      say(fresh.length === 1 && n?.to === "space/order" && n.via === "voice" && n.text.length > 0, `the note (${String(d.via)}) reached the fake Space, in Orders`, n ? `${fresh.length} note(s): ${n.route} to ${n.to}: "${n.text}" via ${n.via}` : "no note");
      return { done: true };
    }
  }
  return { skip: `unknown cue ${name}` };
}

// ---------------------------------------------------------------- the run

// The client's cues come here (src/main/features/desktop-selftest.ts `cue`), each answered once it is done.
const cues = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  routes: {
    "/cue/:name": {
      POST: async (req) => {
        const name = req.params.name;
        let reply: Cue;
        try {
          reply = await answer(name, (await req.json()) as Cue);
        } catch (e) {
          say(false, `cue ${name}`, (e as Error).message);
          reply = { skip: (e as Error).message };
        }
        return Response.json(reply);
      },
    },
  },
});

const env = { ...process.env, ...busEnv, AI_SPACE_DEV_DRIVE: "1", AI_SPACE_LOGIN_DRY: "1", AI_SPACE_SELFTEST_CUES: `http://127.0.0.1:${cues.port}`, ...(wayland ? { XDG_SESSION_TYPE: "wayland" } : {}) };
const args = [...electron, `--user-data=${userData}`, "--hidden", "--desktop-selftest", `--voice-wav=${wavFile}`];
console.log(`[desktop] ${os}${wayland ? " (Wayland: the portal's shortcut)" : x11 ? ` (X11 display ${process.env.DISPLAY})` : ""}: ${args.slice(-4).join(" ")}`);

async function launch(): Promise<{ code: number; done: boolean; started: boolean }> {
  const p = Bun.spawn(args, { stdin: "ignore", stdout: "pipe", stderr: "pipe", env });
  const killer = setTimeout(() => {
    console.log("[desktop] fail: timed out; stopping the client");
    failed = true;
    p.kill();
  }, 180_000);
  let done = false;
  let started = false;
  const reader = p.stdout.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  const errText = new Response(p.stderr).text();
  for (;;) {
    const { done: end, value } = await reader.read();
    if (end) break;
    const lines = (rest + decoder.decode(value)).split("\n");
    rest = lines.pop() ?? "";
    for (const l of lines) {
      if (l.startsWith("[voice]")) console.log(`  ${l}`);
      if (!l.startsWith("[desktop]")) continue;
      started = true;
      // A cue as it is asked (answered over HTTP, see `cues`); one that got no answer is printed.
      if (l.startsWith("[desktop] cue ") && !l.includes(": no answer")) continue;
      console.log(l);
      if (l.startsWith("[desktop] fail")) failed = true;
      if (l.startsWith("[desktop] done")) done = true;
    }
  }
  const code = await p.exited;
  clearTimeout(killer);
  if (code !== 0 || !done) console.log((await errText).split("\n").filter((l) => !/dbus|Gtk|gpu_|viz_|GLES|vaapi|libva/i.test(l)).slice(-25).join("\n"));
  return { code, done, started };
}

let r = await launch();
// Retried once only when the client never started (an Electron that did not come up); a check that failed is not retried.
if (!r.started) {
  console.log("[desktop] the client did not start; once more");
  r = await launch();
}
say(r.code === 0 && r.done, "the client ran the self-test and quit", `exit code ${r.code}, finished ${r.done}`);

cues.stop(true);
fake.stop();
backend?.close();
portalProc?.kill();
await rm(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
