import { afterEach, expect, test } from "bun:test";
import { copiedClock } from "./clipboard.ts";
import { copyText } from "./copy-text.ts";

// No DOM in the tests: just enough of window, navigator and document for copyText's two paths.
type Fake = { written: string[]; execs: string[]; appended: { value: string; removed: boolean }[] };
const g = globalThis as Record<string, unknown>;
const saved = { window: g.window, navigator: g.navigator, document: g.document };
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete g[k];
    else Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
  }
});

function page(opts: { secure: boolean; clipboard?: "ok" | "throws" | "missing"; exec?: boolean }): Fake {
  const fake: Fake = { written: [], execs: [], appended: [] };
  const clipboard =
    opts.clipboard === "missing"
      ? undefined
      : { writeText: async (t: string) => { if (opts.clipboard === "throws") throw new Error("denied"); fake.written.push(t); } };
  let selected = "";
  const set = (k: string, v: unknown) => Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
  set("window", { isSecureContext: opts.secure });
  set("navigator", { clipboard });
  set("document", {
    activeElement: null,
    body: { appendChild: (el: { value: string; removed: boolean }) => void fake.appended.push(el) },
    createElement: () => {
      const el = { value: "", removed: false, style: { cssText: "" }, setAttribute() {}, select() { selected = el.value; }, remove() { el.removed = true; } };
      return el;
    },
    execCommand: (cmd: string) => {
      fake.execs.push(`${cmd}:${selected}`);
      return opts.exec ?? true;
    },
  });
  return fake;
}

test("a secure page writes through navigator.clipboard", async () => {
  const fake = page({ secure: true, clipboard: "ok" });
  expect(await copyText("hello")).toBe(true);
  expect(fake.written).toEqual(["hello"]);
  expect(fake.execs).toEqual([]);
});

test("plain http (no secure context, no navigator.clipboard) copies through a hidden textarea", async () => {
  const fake = page({ secure: false, clipboard: "missing" });
  expect(await copyText("over http")).toBe(true);
  expect(fake.execs).toEqual(["copy:over http"]);
  expect(fake.appended).toHaveLength(1);
  expect(fake.appended[0]!.removed).toBe(true);
});

test("a clipboard API that refuses falls back too; a refused execCommand reports false", async () => {
  const refused = page({ secure: true, clipboard: "throws" });
  expect(await copyText("x")).toBe(true);
  expect(refused.execs).toEqual(["copy:x"]);
  page({ secure: false, clipboard: "missing", exec: false });
  expect(await copyText("y")).toBe(false);
});

test("copiedClock: says copied for its time, restarts on a newer copy, says nothing when the copy failed", async () => {
  const seen: (string | null)[] = [];
  let ok = true;
  const clock = copiedClock((v) => seen.push(v), 200, async () => ok);
  expect(await clock.copy("a")).toBe(true);
  await Bun.sleep(100);
  expect(await clock.copy("b")).toBe(true);
  await Bun.sleep(150); // past a's 200 ms, inside b's: the clock was restarted, so nothing was cleared
  expect(seen).toEqual(["a", "b"]);
  await Bun.sleep(150);
  expect(seen).toEqual(["a", "b", null]);
  ok = false;
  expect(await clock.copy("c")).toBe(false);
  await Bun.sleep(250);
  expect(seen).toEqual(["a", "b", null]);
});

test("copiedClock: stop drops a pending clear (the button went away)", async () => {
  const seen: (string | null)[] = [];
  const clock = copiedClock((v) => seen.push(v), 20, async () => true);
  await clock.copy("a");
  clock.stop();
  await Bun.sleep(60);
  expect(seen).toEqual(["a"]);
});

test("what the panel copies is copied over plain http too: every writeText has the other way beside it", async () => {
  // A program in a terminal copies without a click, where the other way would take the terminal's focus: its
  // notice offers that way on a click instead.
  const elsewhere: Record<string, string> = { "terminal-copy.ts": "TerminalNotice.tsx" };
  for (const notice of Object.values(elsewhere)) expect(await Bun.file(`${import.meta.dir}/${notice}`).text()).toContain("copyText(");
  const alone: string[] = [];
  for (const file of new Bun.Glob("**/*.{ts,tsx}").scanSync(import.meta.dir)) {
    if (file.includes(".test.") || file in elsewhere) continue;
    const text = await Bun.file(`${import.meta.dir}/${file}`).text();
    if (/clipboard\??\.writeText\(/.test(text) && !text.includes('execCommand("copy")')) alone.push(file);
  }
  expect(alone).toEqual([]);
});
