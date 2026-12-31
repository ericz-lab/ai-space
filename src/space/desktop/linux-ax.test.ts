import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

// linux_ax.py (Live Desk's accessibility tree on Linux, docs/livedesk.md#the-accessibility-tree) driven
// with fake accessibles by the system Python: the walk, the interactive filter, the ref map, the box
// maths, act and the worker's answers. AT-SPI itself is not here; nothing of this ran on a Linux desktop.

const PYTHON = "/usr/bin/python3";
const DIR = import.meta.dir;
const HAVE_PYTHON = existsSync(PYTHON);

// Fake accessibles are dicts; FakeAdapter answers what AtspiAdapter would.
const DRIVER = String.raw`
import json, sys, threading, time
sys.path.insert(0, sys.argv[1])
import linux_ax as ax

class Fake:
    def __init__(self):
        self.calls = []
        self.hang = 0
    def basic(self, n):
        if n.get("dead"):
            raise RuntimeError("gone")
        if self.hang:
            time.sleep(self.hang)
        return {"role": n.get("role", "filler"), "states": set(n.get("states", ["visible", "enabled"])), "interfaces": set(n.get("ifaces", [])), "actions": n.get("actions", []), "scroll": True}
    def name(self, n): return n.get("name", "")
    def text(self, n): return n.get("text", "")
    def number(self, n): return n.get("range", [None])[0]
    def number_range(self, n): return tuple(n["range"])
    def extents(self, n): return n.get("extents")
    def children(self, n):
        if n.get("vanished"):
            raise RuntimeError("gone")
        return n.get("children", [])
    def alive(self, n, role): return not n.get("dead") and n.get("role", "filler") == role
    def perform(self, n, kind, arg):
        self.calls.append([n.get("name"), kind, arg])
        return not n.get("refuse")
    def active_window(self):
        return ("Editor", WINDOW, WINDOW["name"]) if WINDOW else None
    def find_app(self, name):
        return ("Editor", WINDOW, WINDOW["name"]) if name.lower() == "editor" else None
    def app_of(self, n): return "Editor"

BTN = ["Action", "Component"]
def button(name, **kw):
    d = {"role": "push button", "name": name, "ifaces": BTN, "actions": ["click"], "states": ["visible", "enabled", "focusable", "showing"], "extents": [100, 50, 200, 50]}
    d.update(kw)
    return d

SAVE = button("Save", states=["visible", "enabled", "focusable", "focused"])
BOLD = {"role": "check box", "name": "Bold", "ifaces": BTN, "actions": ["Toggle", "ShowMenu"], "states": ["visible", "enabled"]}
PASSWORD = {"role": "password text", "name": "Password", "ifaces": ["Component", "Text", "EditableText"], "text": "hunter2", "states": ["visible", "enabled", "editable", "focusable"]}
LONG = {"role": "entry", "name": "Notes", "ifaces": ["Text", "EditableText"], "text": "x" * 300 + "\n", "states": ["visible", "enabled", "editable"]}
SLIDER = {"role": "slider", "name": "Volume", "ifaces": ["Value"], "range": [5, 0, 10, 1], "states": ["visible", "enabled"]}
PROGRESS = {"role": "progress bar", "name": "Loading", "ifaces": ["Value"], "range": [0.5, 0, 1, 0]}
LABEL = {"role": "label", "name": "Status", "ifaces": ["Text"], "text": "Ready"}
HIDDEN = button("Hidden", states=["enabled", "focusable"])
OFF = button("Off", extents=[-500, -500, 10, 10], states=["visible"])
OPEN = button("Open", extents=[900, 450, 200, 100])
TOOLBAR = {"role": "panel", "name": "Toolbar", "children": [OPEN, {"role": "separator"}]}
FILLER = {"role": "filler", "children": [SAVE, BOLD, LABEL, HIDDEN, PASSWORD]}
WINDOW = {"role": "frame", "name": "notes.txt - Editor", "ifaces": ["Component"], "extents": [0, 0, 1000, 500], "states": ["visible", "active"], "children": [FILLER, TOOLBAR, LONG, SLIDER, PROGRESS, OFF]}
SCREEN = (0, 0, 1000, 500)

def count(n):
    return 1 + sum(count(c) for c in n.get("children", []))

out = {}
fake = Fake()
store = ax.RefStore()
out["interactive"] = ax.snapshot(fake, store, {"op": "snapshot"}, None, SCREEN)
GONE = {"role": "frame", "name": "w", "states": ["visible", "active"], "children": [SAVE, {"role": "panel", "vanished": True}]}
kept, WINDOW = WINDOW, GONE
out["vanished"] = ax.snapshot(fake, ax.RefStore(), {"op": "snapshot"}, None, SCREEN)
WINDOW = kept
out["noBox"] = ax.snapshot(fake, store, {"op": "snapshot"}, None, None)["tree"]["children"][0]
out["all"] = ax.snapshot(fake, store, {"op": "snapshot", "interactive": False}, None, None)

wide = {"role": "frame", "name": "List", "children": [{"role": "list", "name": "Items", "children": [button("b%d" % i) for i in range(50)]}]}
WINDOW_SAVED = WINDOW
WINDOW = wide
cut = ax.snapshot(fake, store, {"op": "snapshot", "maxNodes": 10}, None, None)
out["cut"] = {"complete": cut["complete"], "nodes": count(cut["tree"]), "refCount": cut["refCount"]}
out["cutList"] = {k: v for k, v in cut["tree"]["children"][0].items() if k != "children"}
out["cutDrill"] = ax.snapshot(fake, store, {"op": "snapshot", "root": cut["tree"]["children"][0]["ref"]}, None, None)["tree"]["role"]
whole = ax.snapshot(fake, store, {"op": "snapshot"}, None, None)
out["whole"] = {"complete": whole["complete"], "nodes": count(whole["tree"])}
WINDOW = WINDOW_SAVED

def code(fn):
    try:
        fn()
        return "ok"
    except ax.AxFail as e:
        return e.code

# The first snapshot (s1) is now one of five: gone. s5 is kept.
out["stale"] = {
    "evicted": code(lambda: ax.act(fake, store, "@s1:e1", "press")),
    "unknownEl": code(lambda: ax.act(fake, store, "@s5:e999", "press")),
    "garbage": code(lambda: ax.act(fake, store, "e1", "press")),
}
s = ax.snapshot(fake, store, {"op": "snapshot"}, None, SCREEN)
refs = {}
def collect(n):
    if "ref" in n:
        refs[n.get("name")] = n["ref"]
    for c in n.get("children", []):
        collect(c)
collect(s["tree"])
out["refs"] = refs
fake.calls = []
out["acts"] = {
    "press": code(lambda: ax.act(fake, store, refs["Bold"], "press")),
    "menu": code(lambda: ax.act(fake, store, refs["Bold"], "showMenu")),
    "focus": code(lambda: ax.act(fake, store, refs["Save"], "focus")),
    "scroll": code(lambda: ax.act(fake, store, refs["Save"], "scrollTo")),
    "set": code(lambda: ax.act(fake, store, refs["Notes"], "setValue", "hello")),
    "setNoValue": code(lambda: ax.act(fake, store, refs["Notes"], "setValue")),
    "inc": code(lambda: ax.act(fake, store, refs["Volume"], "increment")),
    "cannot": code(lambda: ax.act(fake, store, refs["Volume"], "press")),
    "unknown": code(lambda: ax.act(fake, store, refs["Volume"], "explode")),
}
SLIDER["range"] = [0, 0, 10, 0]
out["acts"]["decAtMin"] = code(lambda: ax.act(fake, store, refs["Volume"], "decrement"))
SAVE["refuse"] = True
out["acts"]["refused"] = code(lambda: ax.act(fake, store, refs["Save"], "press"))
SAVE["dead"] = True
out["acts"]["dead"] = code(lambda: ax.act(fake, store, refs["Save"], "press"))
BOLD["role"] = "toggle button"
out["acts"]["changed"] = code(lambda: ax.act(fake, store, refs["Bold"], "press"))
out["calls"] = fake.calls
SAVE.pop("dead"); SAVE.pop("refuse"); BOLD["role"] = "check box"

drill = ax.snapshot(fake, store, {"op": "snapshot", "root": refs["Open"]}, None, None)
out["drill"] = {"app": drill["app"], "role": drill["tree"]["role"], "name": drill["tree"]["name"]}
out["notFound"] = code(lambda: ax.snapshot(fake, store, {"op": "snapshot", "app": "Nope"}))
out["named"] = ax.snapshot(fake, store, {"op": "snapshot", "app": "EDITOR"})["app"]

t = [0.0]
def clock():
    t[0] += 1.0
    return t[0]
out["timeout"] = code(lambda: ax.snapshot(fake, store, {"op": "snapshot"}, 5.0, None, clock))

out["boxes"] = [ax.box_of((250, 125, 500, 250), SCREEN), ax.box_of((900, 450, 200, 100), SCREEN), ax.box_of((-500, -500, 10, 10), SCREEN), ax.box_of((-2147483648, -2147483648, -1, -1), SCREEN), ax.box_of((0, 0, 10, 10), None), ax.box_of(None, SCREEN)]
out["front"] = ax.front(fake)
before = store.n
out["focused"] = ax.focused(fake)
PASSWORD["states"] = ["visible", "enabled", "focused"]
SAVE["states"] = ["visible", "enabled"]
out["focusedSecure"] = ax.focused(fake)
PASSWORD["states"] = ["visible", "enabled", "editable", "focusable"]
out["focusedNone"] = ax.focused(fake)
SAVE["states"] = ["visible", "enabled", "focusable", "focused"]
out["focusedStore"] = store.n == before

# The worker: one answer per id, also when the adapter hangs past the deadline.
got = []
lock = threading.Lock()
def emit(e):
    with lock:
        got.append(e)
svc = ax.AxService(lambda: fake, emit, view_only=True, deadline_s=0.3, backstop_s=0.1)
svc.handle({"type": "ax", "id": "a1", "op": "front"})
svc.handle({"type": "ax", "id": "a2", "op": "act", "ref": "@s1:e1", "action": "press"})
svc.handle({"type": "ax", "id": "a3", "op": "teleport"})
svc.handle({"type": "ax", "op": "front"})
svc.handle({"type": "ax", "id": "a4", "op": "snapshot"})
svc.handle({"type": "ax", "id": "a7", "op": "focused"})
svc.handle({"type": "ax", "id": "a8", "op": "open", "app": "gedit"})
svc.handle({"type": "ax", "id": "a9", "op": "at", "x": 0.5, "y": 0.5})
svc.handle({"type": "ax", "id": "a10", "op": "focused", "pid": 42})
svc.handle({"type": "ax", "id": "a11", "op": "desk", "action": "show_desktop"})
svc.handle({"type": "ax", "id": "a12", "op": "press_at", "x": 0.5, "y": 0.5, "pid": 42})
svc.handle({"type": "ax", "id": "a13", "op": "release"})
svc.handle({"type": "ax", "id": "a14", "op": "find_named", "x": 0.5, "y": 0.5, "pid": 42, "name": "Save"})
svc.handle({"type": "ax", "id": "a15", "op": "click", "road": "borrow", "x": 0.5, "y": 0.5, "pid": 42})
time.sleep(0.3)
fake.hang = 0.6
svc.handle({"type": "ax", "id": "a5", "op": "snapshot"})
time.sleep(1.2)
svc.stop()
none = ax.AxService(None, emit)
none.handle({"type": "ax", "id": "a6", "op": "snapshot"})
out["service"] = [{k: e[k] for k in ("id", "ok", "code") if k in e} for e in got]
out["serviceSnapshot"] = next((e["snapshot"]["refCount"] for e in got if e["id"] == "a4"), None)
out["serviceFocused"] = next((e.get("focused") for e in got if e["id"] == "a7"), None)
print(json.dumps(out))
`;

type Out = Record<string, unknown> & {
  interactive: { id: string; app: string; window?: string; complete: boolean; refCount: number; tree: Node };
  all: { tree: Node; refCount: number };
  noBox: Node;
  vanished: { tree: Node };
};
type Node = { role: string; name?: string; value?: string; ref?: string; actions?: string[]; box?: number[]; focused?: boolean; enabled?: boolean; children?: Node[] };

let cached: Out | undefined;
function run(): Out {
  if (cached) return cached;
  // -B: no __pycache__ beside the sources.
  const p = Bun.spawnSync([PYTHON, "-B", "-c", DRIVER, DIR], { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`the driver failed: ${p.stderr.toString()}`);
  cached = JSON.parse(p.stdout.toString()) as Out;
  return cached;
}

const names = (n: Node): string[] => (n.children ?? []).map((c) => c.name ?? c.role);

describe.skipIf(!HAVE_PYTHON)("Linux accessibility tree (linux_ax.py with fakes)", () => {
  test("an element that vanishes while its children are read does not fail the snapshot", () => {
    expect(names(run().vanished.tree)).toContain("Save");
  });

  test("both Python files compile on the system Python", () => {
    for (const f of ["linux_ax.py", "linux_helper.py"]) {
      const path = join(DIR, f);
      const p = Bun.spawnSync([PYTHON, "-B", "-c", "import sys; compile(open(sys.argv[1]).read(), sys.argv[1], 'exec')", path], { stderr: "pipe" });
      expect(p.stderr.toString()).toBe("");
      expect(p.exitCode).toBe(0);
    }
  });

  test("an interactive snapshot keeps what can be acted on and the named containers leading to it", () => {
    const s = run().interactive;
    expect(s).toMatchObject({ id: "s1", app: "Editor", window: "notes.txt - Editor", complete: true, refCount: 7 });
    const t = s.tree;
    expect(t).toMatchObject({ role: "frame", name: "notes.txt - Editor", box: [0, 0, 1, 1] });
    expect(t.ref).toBeUndefined();
    // The unnamed filler gives its children to the frame; the label (no action), the hidden button,
    // the read-only progress bar and the separator are left out.
    expect(names(t)).toEqual(["Save", "Bold", "Password", "Toolbar", "Notes", "Volume", "Off"]);
    const [save, bold, password, toolbar, notes, volume, off] = t.children ?? [];
    expect(save).toEqual({ role: "push button", name: "Save", ref: "@s1:e1", actions: ["press", "focus", "scrollTo"], box: [0.1, 0.1, 0.2, 0.1], focused: true });
    expect(bold).toEqual({ role: "check box", name: "Bold", ref: "@s1:e2", actions: ["press", "showMenu", "scrollTo"] });
    // Never a password's text.
    expect(password).toEqual({ role: "password text", name: "Password", ref: "@s1:e3", actions: ["focus", "setValue", "scrollTo"] });
    expect(toolbar).toEqual({ role: "panel", name: "Toolbar", children: [{ role: "push button", name: "Open", ref: "@s1:e4", actions: ["press", "focus", "scrollTo"], box: [0.9, 0.9, 0.1, 0.1] }] });
    expect(notes?.value).toBe("x".repeat(200));
    expect(notes?.actions).toEqual(["setValue"]);
    expect(volume).toEqual({ role: "slider", name: "Volume", value: "5", ref: "@s1:e6", actions: ["increment", "decrement"] });
    // Off the screen: no box. No "enabled" state on something that can be acted on: enabled false.
    expect(off).toEqual({ role: "push button", name: "Off", ref: "@s1:e7", actions: ["press", "scrollTo"], enabled: false });
  });

  test("no box where the screen's coordinates are not known (Wayland)", () => {
    expect(run().noBox.box).toBeUndefined();
    expect(run().noBox.name).toBe("Save");
  });

  test("a full snapshot keeps every visible node", () => {
    const { tree, refCount } = run().all;
    expect(names(tree)).toEqual(["filler", "Toolbar", "Notes", "Volume", "Loading", "Off"]);
    expect(names(tree.children?.[0] as Node)).toEqual(["Save", "Bold", "Status", "Password"]);
    expect(tree.children?.[0]?.children?.[2]).toEqual({ role: "label", name: "Status", value: "Ready" });
    expect(refCount).toBe(7);
  });

  test("maxNodes cuts the tree, the containers on the way included, and says so", () => {
    // The list whose buttons were cut gets a ref with no actions, to pass as root.
    expect(run().cut).toEqual({ complete: false, nodes: 10, refCount: 9 });
    expect(run().cutList).toEqual({ role: "list", name: "Items", ref: "@s4:e9" });
    expect(run().cutDrill).toBe("list");
    expect(run().whole).toEqual({ complete: true, nodes: 52 });
  });

  test("refs of the last four snapshots only; anything else is STALE_REF", () => {
    expect(run().stale).toEqual({ evicted: "STALE_REF", unknownEl: "STALE_REF", garbage: "STALE_REF" });
  });

  test("act maps each action onto its AT-SPI call, and says why it cannot", () => {
    const o = run();
    expect(o.acts).toEqual({
      press: "ok",
      menu: "ok",
      focus: "ok",
      scroll: "ok",
      set: "ok",
      setNoValue: "FAILED",
      inc: "ok",
      cannot: "UNSUPPORTED",
      unknown: "UNSUPPORTED",
      decAtMin: "ok",
      refused: "FAILED",
      dead: "STALE_REF",
      changed: "STALE_REF",
    });
    expect(o.calls).toEqual([
      ["Bold", "action", 0],
      ["Bold", "action", 1],
      ["Save", "focus", null],
      ["Save", "scroll", null],
      ["Notes", "text", "hello"],
      ["Volume", "number", 6],
      ["Volume", "number", 0],
      ["Save", "action", 0],
    ]);
  });

  test("root drills into one part; a named app that is not there is NOT_FOUND; past the deadline is TIMEOUT", () => {
    const o = run();
    expect(o.drill).toEqual({ app: "Editor", role: "push button", name: "Open" });
    expect(o.notFound).toBe("NOT_FOUND");
    expect(o.named).toBe("Editor");
    expect(o.timeout).toBe("TIMEOUT");
    expect(o.front).toEqual({ app: "Editor", window: "notes.txt - Editor" });
  });

  test("focused: the focused accessible of the active window, a password field said secure, no snapshot made", () => {
    const o = run();
    expect(o.focused).toEqual({ role: "push button", secure: false, name: "Save" });
    expect(o.focusedSecure).toEqual({ role: "password text", secure: true, name: "Password" });
    expect(o.focusedNone).toBeNull();
    expect(o.focusedStore).toBe(true);
    expect(o.serviceFocused).toEqual({ role: "push button", secure: false, name: "Save" });
  });

  test("boxes are fractions of the screen, cut to it", () => {
    expect(run().boxes).toEqual([[0.25, 0.25, 0.5, 0.5], [0.9, 0.9, 0.1, 0.1], null, null, null, null]);
  });

  test("the worker answers every id once: view only, unknown ops, background ops, a hung app, no AT-SPI", () => {
    const o = run();
    const svc = o.service as { id: string; ok: boolean; code?: string }[];
    expect(svc.filter((e) => e.id === "a2")).toEqual([{ id: "a2", ok: false, code: "NO_PERMISSION" }]);
    expect(svc.filter((e) => e.id === "a3")).toEqual([{ id: "a3", ok: false, code: "UNSUPPORTED" }]);
    expect(svc.filter((e) => e.id === "a1")).toEqual([{ id: "a1", ok: true }]);
    expect(svc.filter((e) => e.id === "a4")).toEqual([{ id: "a4", ok: true }]);
    expect(o.serviceSnapshot).toBe(7);
    // The hung call: TIMEOUT by the deadline inside the walk or by the backstop, never twice.
    expect(svc.filter((e) => e.id === "a5")).toEqual([{ id: "a5", ok: false, code: "TIMEOUT" }]);
    expect(svc.filter((e) => e.id === "a6")).toEqual([{ id: "a6", ok: false, code: "UNSUPPORTED" }]);
    expect(svc.filter((e) => e.id === "a7")).toEqual([{ id: "a7", ok: true }]);
    // Background acting is macOS only (docs/livedesk.md#two-pointers): said so, not taken for the system's focus.
    for (const id of ["a8", "a9", "a10", "a11", "a12", "a13", "a14", "a15"]) expect(svc.filter((e) => e.id === id)).toEqual([{ id, ok: false, code: "UNSUPPORTED" }]);
    expect(svc).toHaveLength(15);
  });
});
