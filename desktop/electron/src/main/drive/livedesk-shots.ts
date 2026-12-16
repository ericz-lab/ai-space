/**
 * Live Desk's overlay in pictures (dev/livedesk-shots.ts; docs/electron-desktop.md#live-desk): a
 * session of src/main/livedesk.ts run against a scripted socket, so every step goes the way a real
 * one does (`parseServerMessage`, the session's `handle`, the overlay's page), and the overlay's
 * window saved as a PNG after each. Only in a hidden `--screenshot` run of the developer drive
 * (`AI_SPACE_DEV_DRIVE=1` with `--livedesk-shots=<dir>`).
 *
 * Nothing real is touched: the Space is a stand-in (no status call, no socket opened), no
 * microphone is opened (its start answers at once), the page plays no sound in a shot run, no key
 * is registered, the window is drawn at a fixed 1440x900 at full transparency and never focused.
 */
import { app } from "electron";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ServerMessage } from "../../shared/livedesk.ts";
import { LiveDesk, type LiveDeskKey } from "../livedesk.ts";
import type { LiveDeskOverlay } from "../livedesk-overlay.ts";
import type { SocketLike } from "../voice-flow.ts";

const SHOT_SIZE = { width: 1440, height: 900 };

type Step = { name: string; send: ServerMessage[]; /** How long after the last message the picture is taken. */ wait?: number };

function script(zh: boolean): Step[] {
  const s = (en: string, cn: string) => (zh ? cn : en);
  const said1 = s("Sure, I'll open", "好的，我先打开");
  const said2 = s("Sure, I'll open the airline's site and search", "好的，我先打开航空公司的网站，搜索");
  const said3 = s(
    "Sure, I'll open the airline's site and search for flights on Friday the 19th, then put the cheapest one in your calendar.",
    "好的，我先打开航空公司的网站，搜索 19 号周五的航班，再把最便宜的那一班加到你的日历里。",
  );
  const note1 = s("Cheapest so far: ANA NH 106, 08:40 → 12:55, ¥48,200", "目前最便宜：全日空 NH106，08:40 起飞，12:55 到达，¥48,200，含一件托运行李");
  const note2 = s(
    "Cheapest so far: ANA NH 106, 08:40 → 12:55, ¥48,200. JAL is ¥51,900 for the same morning, with a better seat.",
    "目前最便宜：全日空 NH106，08:40 起飞，12:55 到达，¥48,200，含一件托运行李。日航同一早上的航班是 ¥51,900，座位更宽，但需要在羽田转机一次。",
  );
  return [
    { name: "ready", send: [{ type: "ready", id: "shot", model: "gemini-live", input: true, ax: true, screen: { width: 2880, height: 1800 }, audio: { sampleRate: 24000 } }] },
    { name: "listening", send: [{ type: "state", state: "listening" }] },
    { name: "user-caption", send: [{ type: "caption", role: "user", text: s("Find the cheapest flight to Tokyo next Friday and put it in my calendar", "帮我找下周五去东京最便宜的机票，然后加到日历里"), final: true }] },
    { name: "thinking", send: [{ type: "state", state: "thinking" }] },
    { name: "assistant-1", send: [{ type: "state", state: "speaking" }, { type: "caption", role: "assistant", text: said1, final: false }] },
    { name: "assistant-2", send: [{ type: "caption", role: "assistant", text: said2, final: false }] },
    { name: "assistant-3", send: [{ type: "caption", role: "assistant", text: said3, final: true }] },
    { name: "acting", send: [{ type: "state", state: "acting" }] },
    // The pointer glides to the search field (a fifth from the left, a fifth from the top).
    { name: "pointer", send: [{ type: "action", id: "a1", phase: "start", kind: "pointer", label: "move", at: { x: 0.2, y: 0.2 } }], wait: 900 },
    // A click half way across, 30% down: its ring is drawn from 0.4 s to 1.1 s after.
    { name: "click", send: [{ type: "action", id: "a1", phase: "done", kind: "pointer", label: "move", at: { x: 0.2, y: 0.2 } }, { type: "action", id: "a2", phase: "start", kind: "click", label: "click", at: { x: 0.5, y: 0.3 } }], wait: 650 },
    // An element pressed: its box from (60%, 50%), 20% wide and 10% high, the pointer at its centre.
    {
      name: "element",
      send: [
        { type: "action", id: "a2", phase: "done", kind: "click", label: "click", at: { x: 0.5, y: 0.3 } },
        { type: "action", id: "a3", phase: "start", kind: "element", label: s("press Search flights", "press 搜索航班"), at: { x: 0.7, y: 0.55 }, box: { x: 0.6, y: 0.5, w: 0.2, h: 0.1 } },
      ],
      wait: 900,
    },
    // An element in the bottom right corner: its label above the box, inside the screen.
    {
      name: "element-corner",
      send: [
        { type: "action", id: "a3", phase: "done", kind: "element", label: s("press Search flights", "press 搜索航班"), at: { x: 0.7, y: 0.55 }, box: { x: 0.6, y: 0.5, w: 0.2, h: 0.1 } },
        { type: "action", id: "a4", phase: "start", kind: "element", label: s("setValue Passengers", "setValue 乘客人数"), at: { x: 0.9, y: 0.95 }, box: { x: 0.84, y: 0.92, w: 0.12, h: 0.06 } },
      ],
      wait: 900,
    },
    { name: "typing", send: [{ type: "action", id: "a4", phase: "done", kind: "element", label: "setValue", at: { x: 0.9, y: 0.95 } }, { type: "action", id: "a5", phase: "start", kind: "type", label: "type 12 characters" }], wait: 700 },
    { name: "note-typing", send: [{ type: "action", id: "a5", phase: "done", kind: "type", label: "type 12 characters" }, { type: "note", id: "n1", text: note1 }], wait: 700 },
    { name: "note-typed", send: [], wait: 1800 },
    { name: "note-replaced", send: [{ type: "note", id: "n1", text: note2 }], wait: 800 },
    { name: "note-replaced-typed", send: [], wait: 3000 },
    { name: "confirm", send: [{ type: "confirm", id: "q1", question: s("Add ANA NH 106 on Friday 19th, 08:40, to your calendar?", "要把 19 号周五 08:40 的全日空 NH106 加到你的日历里吗？") }], wait: 500 },
    { name: "paused", send: [{ type: "confirm.done", id: "q1", allow: true, reason: "answer" }, { type: "state", state: "paused" }] },
    { name: "error", send: [{ type: "state", state: "listening" }, { type: "error", code: "unavailable", message: "the realtime model stopped answering; trying again" }] },
    { name: "closed", send: [{ type: "closed", reason: "idle" }] },
  ];
}

export async function liveDeskShots(o: { overlay: LiveDeskOverlay; dir: string; say: (key: LiveDeskKey, vars?: Record<string, string>) => string; zh: boolean; theme: string; out: (line: string) => void }): Promise<void> {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const { overlay } = o;
  const ws: SocketLike = { binaryType: "", onopen: null, onmessage: null, onclose: null, onerror: null, send: () => {}, close: () => {} };
  const desk = new LiveDesk({
    now: () => Date.now(),
    after: (ms, fn) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
    say: o.say,
    space: () => ({ id: "shot", name: "Studio", status: "ready", local: true }),
    status: async () => ({ ok: true, on: true, viewOnly: false, active: false }),
    openSocket: () => ws,
    language: () => "",
    overlay: {
      open: () => void overlay.open(true).then(() => overlay.setSize(SHOT_SIZE.width, SHOT_SIZE.height)),
      push: (i) => void overlay.push(i),
      speaker: () => {},
      // The picture stays the fixed size, whatever display `ready.screen` names.
      place: () => overlay.setSize(SHOT_SIZE.width, SHOT_SIZE.height),
      hide: () => {},
    },
    // No microphone: the session hears it opened, and nothing is recorded.
    mic: { start: (e) => e.open(), stop: () => {} },
    keys: { esc: (on) => o.out(`esc ${on ? "held" : "let go"}`), confirm: (on) => o.out(`confirm keys ${on ? "held" : "let go"}`) },
    log: (l) => o.out(l),
  });
  const shoot = async (n: number, name: string) => {
    const png = await overlay.capture();
    if (!png) return o.out(`fail: no picture of ${name}`);
    const file = join(o.dir, `livedesk-${String(n).padStart(2, "0")}-${name}-${o.theme}${o.zh ? "-zh" : ""}.png`);
    await writeFile(file, png);
    o.out(`shot ${file}`);
  };
  await desk.start();
  // The page loads and draws the starting notice.
  await sleep(1200);
  await shoot(0, "starting");
  ws.onopen?.({});
  const steps = script(o.zh);
  for (const [i, step] of steps.entries()) {
    for (const m of step.send) ws.onmessage?.({ data: JSON.stringify(m) });
    await sleep(step.wait ?? 600);
    await shoot(i + 1, step.name);
  }
  app.exit(0);
}
