import { afterAll, expect, test } from "bun:test";
import { letterOf } from "./letter-key.ts";
import { passShellKeys, type ShellKey } from "./shell-keys.ts";

/** A page's window: its listeners in order, and one press through capture, then bubble. */
function page(platform: string, there = true) {
  const told: ShellKey[] = [];
  const all: { fn: (e: never) => void; capture: boolean }[] = [];
  const window = {
    addEventListener: (_: string, fn: (e: never) => void, capture = false) => void (all.some((l) => l.fn === fn && l.capture === capture) || all.push({ fn, capture })),
    removeEventListener: (_: string, fn: (e: never) => void) => void all.splice(0, all.length, ...all.filter((l) => l.fn !== fn || l.capture)),
  };
  Object.assign(globalThis, { window, HTMLElement: Editor });
  Object.defineProperty(globalThis, "navigator", { value: { platform }, configurable: true });
  passShellKeys((k) => (told.push(k), there), letterOf);
  const press = (over: object, on?: object) => {
    const e = { key: "k", code: "KeyK", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isTrusted: true, isComposing: false, keyCode: 75, repeat: false, defaultPrevented: false, preventDefault: () => void (e.defaultPrevented = true), composedPath: () => [on], ...over };
    for (const capture of [true, false]) for (const l of all.filter((x) => x.capture === capture)) l.fn(e as never);
    return e.defaultPrevented;
  };
  return { told, press, window };
}
class Editor {
  isContentEditable = true;
}
const real = { window: globalThis.window, HTMLElement: globalThis.HTMLElement, navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator") };
afterAll(() => {
  Object.assign(globalThis, { window: real.window, HTMLElement: real.HTMLElement });
  if (real.navigator) Object.defineProperty(globalThis, "navigator", real.navigator);
});

test("the platform's own key with K or B is told to the shell, on any layout, and nothing else is", () => {
  const mac = page("MacIntel");
  expect(mac.press({ metaKey: true })).toBe(true);
  expect(mac.press({ metaKey: true, key: "и", code: "KeyB" })).toBe(true);
  // A Mac's Ctrl+K deletes to the end of the line.
  for (const other of [{ ctrlKey: true }, {}, { metaKey: true, shiftKey: true }, { metaKey: true, key: "j", code: "KeyJ" }, { metaKey: true, isTrusted: false }, { metaKey: true, repeat: true }, { metaKey: true, isComposing: true }]) expect(mac.press(other)).toBe(false);
  expect(mac.told).toEqual(["k", "b"]);
  const other = page("Win32");
  other.press({ ctrlKey: true });
  other.press({ metaKey: true });
  expect(other.told).toEqual(["k"]);
});

test("a key the page handled stays the page's, even by a listener added after ours", () => {
  const p = page("Win32");
  p.press({ ctrlKey: true });
  p.window.addEventListener("keydown", (e: { preventDefault: () => void }) => e.preventDefault());
  p.press({ ctrlKey: true });
  expect(p.told).toEqual(["k"]);
});

test("Ctrl+B makes bold in an editor; Ctrl+K has no use of its own there", () => {
  const p = page("Win32");
  p.press({ ctrlKey: true, key: "b", code: "KeyB" }, new Editor());
  p.press({ ctrlKey: true }, new Editor());
  expect(p.told).toEqual(["k"]);
});

test("without a shell the browser keeps its key", () => {
  expect(page("Win32", false).press({ ctrlKey: true })).toBe(false);
});
