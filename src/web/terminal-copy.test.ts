import { describe, expect, test } from "bun:test";
import { copiedText, takeClipboardKeys, takeCopies } from "./terminal-copy.ts";

const b64 = (s: string) => Buffer.from(s).toString("base64");

test("the text of a copy, whatever the program calls the clipboard; never an answer to a question", () => {
  expect(copiedText(`c;${b64("héllo 中文\n✅")}`)).toBe("héllo 中文\n✅");
  expect(copiedText(`;${b64("tmux")}`)).toBe("tmux");
  expect(copiedText(`s0;${b64("x")}`)).toBe("x");
  for (const none of ["c;?", "c;", "", "c", `p;${b64("a selection")}`, "c;not base64!"]) expect(copiedText(none)).toBeNull();
});

test("a copy the browser refuses waits for a click, until a newer one goes through", async () => {
  let handler: (data: string) => unknown = () => {};
  let allowed = false;
  const wrote: string[] = [];
  const asked: (string | null)[] = [];
  const term = { parser: { registerOscHandler: (id: number, f: typeof handler) => (expect(id).toBe(52), (handler = f), { dispose() {} }) } };
  takeCopies(term as unknown as Parameters<typeof takeCopies>[0], (text) => asked.push(text), async (text) => (allowed && wrote.push(text), allowed));
  expect(handler("c;?")).toBe(true); // taken: nothing else answers it either
  expect(handler(`c;${b64("one")}`)).toBe(true);
  await Bun.sleep(0);
  allowed = true;
  handler(`c;${b64("two")}`);
  await Bun.sleep(0);
  expect([wrote, asked]).toEqual([["two"], ["one", null]]);
});

describe("Ctrl+C and Ctrl+V", () => {
  function terminal(apple = false, taken = true) {
    let selected = "";
    let handler: ((e: KeyboardEvent) => boolean) | undefined;
    const got = { copied: [] as string[], asked: [] as string[], sent: [] as string[], stopped: 0 };
    const box = new EventTarget();
    const term = { attachCustomKeyEventHandler: (f: typeof handler) => void (handler = f), hasSelection: () => selected !== "", getSelection: () => selected, clearSelection: () => void (selected = ""), input: (s: string) => void got.sent.push(s) };
    takeClipboardKeys(term, (text) => void got.asked.push(text), apple, async (text) => (got.copied.push(text), taken));
    /** Whether xterm goes on with the key, as it did before: Ctrl+C is then ^C. */
    const key = (keyCode: number, more: object = {}) => handler?.({ type: "keydown", ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, repeat: false, keyCode, target: box, preventDefault: () => void got.stopped++, ...more } as unknown as KeyboardEvent) ?? true;
    /** The browser's paste; whether xterm's own listener got it. */
    const paste = (text: string) => {
      let reached = false;
      const own = () => void (reached = true);
      box.addEventListener("paste", own);
      box.dispatchEvent(Object.assign(new Event("paste", { cancelable: true }), { clipboardData: { getData: () => text } }));
      box.removeEventListener("paste", own);
      return reached;
    };
    return { got, key, paste, select: (s: string) => void (selected = s) };
  }

  test("Ctrl+C copies a selection once and takes it away, then interrupts; held down it does not go on to interrupt", async () => {
    const t = terminal();
    expect(t.key(67)).toBe(true);
    t.select("some output");
    expect(t.key(67)).toBe(false);
    expect(t.got.stopped).toBe(1);
    expect(t.key(67, { repeat: true })).toBe(false);
    expect(t.key(67)).toBe(true);
    expect(t.key(67, { repeat: true })).toBe(true);
    await Bun.sleep(0);
    expect(t.got).toMatchObject({ copied: ["some output"], asked: [], sent: [] });
  });

  test("a copy the browser refuses is offered for a click", async () => {
    const t = terminal(false, false);
    t.select("x");
    t.key(67);
    await Bun.sleep(0);
    expect(t.got.asked).toEqual(["x"]);
  });

  test("Ctrl+V leaves the paste to the browser, and so to xterm, once; without text the program gets its ^V", () => {
    const t = terminal();
    expect(t.key(86)).toBe(false);
    expect(t.got.stopped).toBe(0);
    expect(t.paste("text")).toBe(true);
    expect(t.got.sent).toEqual([]);
    t.key(86);
    expect(t.paste("")).toBe(false);
    expect(t.got.sent).toEqual(["\x16"]);
    // One from a menu, with no key before it, is xterm's alone.
    expect(t.paste("")).toBe(true);
    expect(t.got.sent).toHaveLength(1);
  });

  test("other keys, and every key on a Mac, are xterm's", () => {
    const t = terminal();
    t.select("x");
    for (const more of [{ shiftKey: true }, { altKey: true }, { metaKey: true }, { ctrlKey: false }, { type: "keyup" }]) expect([t.key(67, more), t.key(86, more)]).toEqual([true, true]);
    expect(t.key(68)).toBe(true);
    const mac = terminal(true);
    mac.select("x");
    expect([mac.key(67), mac.key(86)]).toEqual([true, true]);
    expect([t.got.copied, mac.got.copied]).toEqual([[], []]);
  });
});
