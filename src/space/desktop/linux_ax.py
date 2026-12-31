"""
Live Desk's accessibility tree on Linux (docs/livedesk.md#the-accessibility-tree), for linux_helper.py's
`ax` command: AT-SPI over the accessibility bus, read and acted on from one worker thread of its own,
never on GStreamer's streaming threads nor on the main loop that reads stdin (`hold` and `go` must not
wait behind a slow application).

The walk, the interactive filter, the ref map and the box maths take plain objects through an adapter
(`basic`, `name`, `text`, `number`, `extents`, `children`, ...), so linux-ax.test.ts drives them with
fake accessibles on a machine without AT-SPI. Only `AtspiAdapter` touches gi, and only when built.

Wire (docs/desktop.md#between-ai-space-and-the-helper):
  in  {"type":"ax","id","op":"snapshot","app"?,"interactive"?,"root"?,"maxNodes"?}
  out {"type":"ax","id","ok":true,"snapshot":{id, app, window?, complete, refCount, tree}}
  in  {"type":"ax","id","op":"act","ref","action","value"?}   out {"type":"ax","id","ok":true}
  in  {"type":"ax","id","op":"front"}   out {"type":"ax","id","ok":true,"front":{"app","window"?}}
  in  {"type":"ax","id","op":"focused"}   out {"type":"ax","id","ok":true,"focused":{"role","secure","name"?}|null}
  any failure: {"type":"ax","id","ok":false,"code","message"}

Kept to Python 3.8: the oldest system Python a supported distribution ships.
"""

import collections
import queue
import re
import threading
import time

DEADLINE_S = 4.0
# A D-Bus call that hangs past the deadline still gets an answer: the backstop answers TIMEOUT.
BACKSTOP_S = 0.5
MAX_NODES = 400
MAX_NODES_CAP = 5000
KEEP_SNAPSHOTS = 4
VALUE_MAX = 200
NAME_MAX = 200
SET_VALUE_MAX = 10000
# A node with more children than this (a long list, a spreadsheet) is cut, and the snapshot says so.
CHILD_LIMIT = 500
ACTION_LIMIT = 16
ID_MAX = 64

AX_ACTIONS = ("press", "focus", "setValue", "showMenu", "increment", "decrement", "scrollTo")
# Action interface names, lowercased with everything but letters dropped (GTK "click", Qt "Press",
# "Toggle", "ShowMenu", Firefox's links "jump", GTK 4 "activate").
ACTION_NAMES = {
    "click": "press", "press": "press", "activate": "press", "jump": "press", "toggle": "press",
    "showmenu": "showMenu", "menu": "showMenu", "popup": "showMenu", "contextmenu": "showMenu",
    "increase": "increment", "increment": "increment",
    "decrease": "decrement", "decrement": "decrement",
}
# A Value these roles carry is a reading, not a control.
READ_ONLY_VALUE_ROLES = {"progress bar", "level bar"}
PASSWORD_ROLES = {"password text"}

REF_RE = re.compile(r"^@(s\d{1,9}):(e\d{1,9})$")
CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]+")
SPACES_RE = re.compile(r"\s+")


class AxFail(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


def norm_action(raw):
    return re.sub(r"[^a-z]", "", str(raw).lower())


def clean(text, limit):
    """One line, no control characters, at most `limit` characters."""
    if not isinstance(text, str):
        return ""
    return SPACES_RE.sub(" ", CONTROL_RE.sub(" ", text)).strip()[:limit]


def plan_actions(b):
    """What a node can do, from its `basic` facts: {AxAction: how}, in AX_ACTIONS order. `how` is what
    `perform` is asked: ("action", index), ("focus",), ("text",), ("value", +1 | -1), ("scroll",)."""
    found = {}
    for i, raw in enumerate((b.get("actions") or [])[:ACTION_LIMIT]):
        a = ACTION_NAMES.get(norm_action(raw))
        if a and a not in found:
            found[a] = ("action", i)
    ifaces = b.get("interfaces") or set()
    states = b.get("states") or set()
    if "Component" in ifaces and "focusable" in states:
        found.setdefault("focus", ("focus",))
    # An app that reports no states at all is taken at its interfaces.
    if "EditableText" in ifaces and ("editable" in states or not states):
        found.setdefault("setValue", ("text",))
    if "Value" in ifaces and b.get("role") not in READ_ONLY_VALUE_ROLES:
        found.setdefault("increment", ("value", 1))
        found.setdefault("decrement", ("value", -1))
    # Scrolling into view is offered only beside a real action: on its own every node would have it,
    # and the interactive filter would keep everything.
    if found and "Component" in ifaces and b.get("scroll"):
        found["scrollTo"] = ("scroll",)
    return collections.OrderedDict((a, found[a]) for a in AX_ACTIONS if a in found)


def box_of(extents, screen):
    """[x, y, w, h] as fractions of the captured screen, the part on it only; None when either is
    unknown, empty or the node is off it (AT-SPI says -2^31 for unknown)."""
    if not extents or not screen:
        return None
    try:
        x, y, w, h = (float(v) for v in extents)
        sx, sy, sw, sh = (float(v) for v in screen)
    except (TypeError, ValueError):
        return None
    if w <= 0 or h <= 0 or sw <= 0 or sh <= 0:
        return None
    x0, y0 = max(x, sx), max(y, sy)
    x1, y1 = min(x + w, sx + sw), min(y + h, sy + sh)
    if x1 <= x0 or y1 <= y0:
        return None
    return [round((x0 - sx) / sw, 4), round((y0 - sy) / sh, 4), round((x1 - x0) / sw, 4), round((y1 - y0) / sh, 4)]


def format_number(n):
    try:
        f = float(n)
    except (TypeError, ValueError):
        return ""
    if f != f or f in (float("inf"), float("-inf")):
        return ""
    return "%g" % f


def walk(adapter, root, snap_id, interactive=True, max_nodes=MAX_NODES, deadline=None, screen=None, clock=time.monotonic):
    """The tree below `root` as AxNode dicts. Returns (tree, refs, complete); refs maps "e<n>" to
    (node, role, plan) for the ref store.

    interactive: only nodes that can be acted on and the containers that lead to them; an unnamed
    container (a filler, a plain panel) gives its children to its parent instead of a level of its own.
    At most `max_nodes` nodes: a container's slot is decided only after its children, so a slot is held
    back for every container still open on the way down. A node listed whose children were cut gets a
    ref even with nothing to act on (no "actions"): the model passes it as `root` to read that part.
    Nodes that are not visible are left out, with what is below them. Past the deadline the whole
    snapshot is a TIMEOUT."""
    refs = collections.OrderedDict()
    st = {"count": 0, "pending": 0, "visited": 0, "complete": True}
    visit_cap = max(2000, max_nodes * 10)

    def full():
        return st["count"] + 1 + st["pending"] > max_nodes

    def safe(fn, node, default):
        # One property that fails (the node went away between two calls) costs that property only.
        try:
            return fn(node)
        except Exception:
            return default

    def name_of(node):
        return clean(safe(adapter.name, node, ""), NAME_MAX)

    def describe(node, b, plan, name):
        role = clean(b.get("role") or "unknown", 64).lower() or "unknown"
        out = collections.OrderedDict()
        out["role"] = role
        if name:
            out["name"] = name
        value = ""
        ifaces = b.get("interfaces") or set()
        if role not in PASSWORD_ROLES:
            if "Text" in ifaces:
                value = clean(safe(adapter.text, node, ""), VALUE_MAX)
            if not value and "Value" in ifaces:
                value = format_number(safe(adapter.number, node, None))
        if value and value != name:
            out["value"] = value
        states = b.get("states") or set()
        if plan:
            give_ref(out, node, b, plan)
        if screen and "Component" in ifaces:
            box = box_of(safe(adapter.extents, node, None), screen)
            if box:
                out["box"] = box
        if "focused" in states:
            out["focused"] = True
        # Only said when false, and only of something that can be acted on: many containers carry no
        # "enabled" state at all.
        if plan and states and "enabled" not in states:
            out["enabled"] = False
        return out

    def give_ref(out, node, b, plan):
        ref = "e%d" % (len(refs) + 1)
        refs[ref] = (node, b.get("role"), plan)
        out["ref"] = "@%s:%s" % (snap_id, ref)
        if plan:
            out["actions"] = list(plan.keys())

    def kids_of(node):
        try:
            kids = adapter.children(node)
        except Exception:
            return [], False
        cut = len(kids) > CHILD_LIMIT
        if cut:
            st["complete"] = False
            kids = kids[:CHILD_LIMIT]
        return kids, cut

    def visit(node, is_root):
        if deadline is not None and clock() > deadline:
            raise AxFail("TIMEOUT", "the accessibility tree took longer than %g s" % DEADLINE_S)
        st["visited"] += 1
        if is_root:
            b = adapter.basic(node)
        else:
            try:
                b = adapter.basic(node)
            except Exception:
                # Gone while we walked: not an error of the snapshot.
                return []
        states = b.get("states") or set()
        if not is_root and (states and "visible" not in states or "defunct" in states):
            return []
        plan = plan_actions(b)

        def children():
            """What is kept below `node`, and whether some of it was cut."""
            out = []
            kids, cut = kids_of(node)
            for c in kids:
                if full() or st["visited"] >= visit_cap:
                    st["complete"] = False
                    cut = True
                    break
                out.extend(visit(c, False))
            return out, cut

        if plan or not interactive:
            if full() and not is_root:
                st["complete"] = False
                return []
            st["count"] += 1
            me = describe(node, b, plan, name_of(node))
            kids, cut = children()
            if cut and "ref" not in me:
                give_ref(me, node, b, plan)
            if kids:
                me["children"] = kids
            return [me]
        st["pending"] += 1
        kids, cut = children()
        st["pending"] -= 1
        if not kids and not is_root:
            return []
        name = name_of(node)
        # A nameless container gives its children to its parent, unless they were cut: then it is kept,
        # with a ref to read the rest.
        if not is_root and not name and not cut:
            return kids
        st["count"] += 1
        me = describe(node, b, plan, name)
        if cut:
            give_ref(me, node, b, plan)
        if kids:
            me["children"] = kids
        return [me]

    tree = visit(root, True)[0]
    return tree, refs, st["complete"]


class RefStore:
    """The ref maps of the last KEEP_SNAPSHOTS snapshots; an older ref is STALE_REF."""

    def __init__(self, keep=KEEP_SNAPSHOTS):
        self.keep = keep
        self.snaps = collections.OrderedDict()
        self.n = 0

    def next_id(self):
        self.n += 1
        return "s%d" % self.n

    def put(self, sid, refs):
        self.snaps[sid] = refs
        while len(self.snaps) > self.keep:
            self.snaps.popitem(last=False)

    def get(self, ref):
        m = REF_RE.match(ref) if isinstance(ref, str) else None
        entry = self.snaps.get(m.group(1), {}).get(m.group(2)) if m else None
        if entry is None:
            raise AxFail("STALE_REF", "%s is not a ref of the last %d snapshots; take a new snapshot" % (str(ref)[:40], self.keep))
        return entry


def alive_or_stale(adapter, node, role, ref):
    try:
        ok = adapter.alive(node, role)
    except Exception:
        ok = False
    if not ok:
        raise AxFail("STALE_REF", "%s is gone or changed; take a new snapshot" % ref)


def act(adapter, store, ref, action, value=None):
    node, role, plan = store.get(ref)
    if action not in AX_ACTIONS:
        raise AxFail("UNSUPPORTED", "unknown action %s" % str(action)[:40])
    alive_or_stale(adapter, node, role, ref)
    how = plan.get(action)
    if how is None:
        raise AxFail("UNSUPPORTED", "%s cannot %s (it can %s)" % (ref, action, ", ".join(plan.keys()) or "nothing"))
    kind = how[0]
    if kind == "text":
        if not isinstance(value, str):
            raise AxFail("FAILED", "setValue needs a value")
        ok = adapter.perform(node, "text", value[:SET_VALUE_MAX])
    elif kind == "value":
        cur, lo, hi, step = adapter.number_range(node)
        if not step or step <= 0:
            step = (hi - lo) / 10.0 if hi > lo else 1.0
        new = cur + how[1] * step
        if hi > lo:
            new = min(max(new, lo), hi)
        ok = adapter.perform(node, "number", new)
    elif kind == "action":
        ok = adapter.perform(node, "action", how[1])
    else:
        ok = adapter.perform(node, kind, None)
    if not ok:
        raise AxFail("FAILED", "the app refused %s on %s" % (action, ref))


def snapshot(adapter, store, msg, deadline=None, screen=None, clock=time.monotonic):
    interactive = msg.get("interactive") is not False
    try:
        max_nodes = int(msg.get("maxNodes") or MAX_NODES)
    except (TypeError, ValueError):
        max_nodes = MAX_NODES
    max_nodes = max(1, min(max_nodes, MAX_NODES_CAP))
    window = None
    root_ref = msg.get("root")
    if root_ref is not None:
        node, role, _plan = store.get(root_ref)
        alive_or_stale(adapter, node, role, root_ref)
        app = adapter.app_of(node)
    else:
        name = msg.get("app")
        found = adapter.find_app(clean(name, 200)) if isinstance(name, str) and name.strip() else adapter.active_window()
        if not found:
            raise AxFail("NOT_FOUND", "no app named %s has an accessible window" % clean(name, 80) if isinstance(name, str) and name.strip() else "no window is active")
        app, node, window = found
    sid = store.next_id()
    try:
        tree, refs, complete = walk(adapter, node, sid, interactive, max_nodes, deadline, screen, clock)
    except AxFail:
        raise
    except Exception as e:
        raise AxFail("STALE_REF" if root_ref is not None else "FAILED", "cannot read the tree: %s" % clean(str(e), 200))
    store.put(sid, refs)
    out = collections.OrderedDict([("id", sid), ("app", clean(app, NAME_MAX) or "unknown")])
    window = clean(window, NAME_MAX)
    if window:
        out["window"] = window
    out["complete"] = complete
    out["refCount"] = len(refs)
    out["tree"] = tree
    return out


def front(adapter):
    found = adapter.active_window()
    if not found:
        raise AxFail("NOT_FOUND", "no window is active")
    app, _node, window = found
    out = {"app": clean(app, NAME_MAX) or "unknown"}
    window = clean(window, NAME_MAX)
    if window:
        out["window"] = window
    return out


FOCUS_VISIT_CAP = 3000


def focused(adapter, deadline=None, clock=time.monotonic):
    """The accessible with the keyboard focus in the active window: {"role", "secure", "name"?}, or None
    when nothing there has it. AT-SPI has no call for it, so the window's visible nodes are searched
    (at most FOCUS_VISIT_CAP); no snapshot is made and the ref store is not touched."""
    found = adapter.active_window()
    if not found:
        return None
    _app, win, _title = found
    stack = [win]
    seen = 0
    while stack:
        if deadline is not None and clock() > deadline:
            raise AxFail("TIMEOUT", "finding the focused element took longer than %g s" % DEADLINE_S)
        node = stack.pop()
        seen += 1
        if seen > FOCUS_VISIT_CAP:
            return None
        try:
            b = adapter.basic(node)
        except Exception:
            continue
        states = b.get("states") or set()
        if node is not win and (states and "visible" not in states or "defunct" in states):
            continue
        if "focused" in states:
            role = clean(b.get("role") or "unknown", 64).lower() or "unknown"
            out = {"role": role, "secure": role in PASSWORD_ROLES}
            try:
                name = clean(adapter.name(node), NAME_MAX)
            except Exception:
                name = ""
            if name:
                out["name"] = name
            return out
        try:
            kids = adapter.children(node)
        except Exception:
            kids = []
        stack.extend(reversed(kids[:CHILD_LIMIT]))
    return None


class AxService:
    """Takes `ax` commands from the helper's main loop and answers each exactly once through `emit`,
    from one worker thread that owns the adapter (AT-SPI is not used from any other thread).

    factory: builds the adapter in the worker thread; None when AT-SPI is not there (every command is
    then UNSUPPORTED). screen: returns the captured screen as (x, y, w, h) in AT-SPI's screen
    coordinates, or None when they do not match (Wayland): then no node has a box."""

    def __init__(self, factory, emit, view_only=False, screen=lambda: None, deadline_s=DEADLINE_S, backstop_s=BACKSTOP_S, clock=time.monotonic):
        self.factory = factory
        self.emit = emit
        self.view_only = view_only
        self.screen = screen
        self.deadline_s = deadline_s
        self.backstop_s = backstop_s
        self.clock = clock
        self.q = queue.Queue()
        self.lock = threading.Lock()
        self.thread = None
        self.store = RefStore()

    def handle(self, msg):
        rid = msg.get("id")
        if not isinstance(rid, str) or not rid or len(rid) > ID_MAX:
            return
        ticket = {"id": rid, "done": False, "timer": None}
        op = msg.get("op")
        if self.factory is None:
            return self._reply(ticket, fail("UNSUPPORTED", "AT-SPI (gir1.2-atspi-2.0) is not available to the system Python"))
        if op in ("open", "at", "desk", "press_at", "release", "find_named", "click") or (op == "focused" and msg.get("pid") is not None):
            # Live Desk's background acting (docs/livedesk.md#two-pointers) is macOS only: no app is
            # launched unseen, no window is looked up by point, no app's own focus is asked here, and no
            # element is pressed, found by name or clicked by a later rung of the click ladder (`press_at`,
            # `find_named`, `click`: `computer` runs in the background only where `targetedInput` is, which
            # this helper never says). Nor are the system-level desk actions done
            # (no wmctrl or compositor API is relied on): `ready` offers none.
            return self._reply(ticket, fail("UNSUPPORTED", "%s is not available on Linux" % ("focused by pid" if op == "focused" else "desk %s" % clean(str(msg.get("action")), 40) if op == "desk" else op)))
        if op not in ("snapshot", "act", "front", "focused"):
            return self._reply(ticket, fail("UNSUPPORTED", "unknown ax op %s" % clean(str(op), 40)))
        if op == "act" and self.view_only:
            return self._reply(ticket, fail("NO_PERMISSION", "this desktop is view only: nothing is acted on"))
        if self.thread is None:
            self.thread = threading.Thread(target=self._run, name="ax", daemon=True)
            self.thread.start()
        timer = threading.Timer(self.deadline_s + self.backstop_s, lambda: self._reply(ticket, fail("TIMEOUT", "the accessibility call did not answer in %g s" % self.deadline_s)))
        timer.daemon = True
        ticket["timer"] = timer
        timer.start()
        self.q.put((msg, ticket, self.clock() + self.deadline_s))

    def stop(self):
        self.q.put(None)

    def _reply(self, ticket, body):
        with self.lock:
            if ticket["done"]:
                return
            ticket["done"] = True
            if ticket["timer"] is not None:
                ticket["timer"].cancel()
        out = {"type": "ax", "id": ticket["id"]}
        out.update(body)
        self.emit(out)

    def _run(self):
        adapter, why = None, ""
        try:
            adapter = self.factory()
        except Exception as e:
            why = clean(str(e), 200)
        while True:
            item = self.q.get()
            if item is None:
                return
            msg, ticket, deadline = item
            if ticket["done"]:
                continue
            if self.clock() > deadline:
                self._reply(ticket, fail("TIMEOUT", "waited too long behind another accessibility call"))
                continue
            if adapter is None:
                self._reply(ticket, fail("FAILED", "the accessibility bus is not reachable: %s" % why))
                continue
            try:
                body = self._dispatch(adapter, msg, deadline)
            except AxFail as e:
                body = fail(e.code, e.message)
            except Exception as e:
                body = fail("FAILED", clean(str(e), 200) or e.__class__.__name__)
            self._reply(ticket, body)
            idle = getattr(adapter, "idle", None)
            if idle:
                try:
                    idle()
                except Exception:
                    pass

    def _dispatch(self, adapter, msg, deadline):
        op = msg.get("op")
        if op == "snapshot":
            return {"ok": True, "snapshot": snapshot(adapter, self.store, msg, deadline, self.screen(), self.clock)}
        if op == "act":
            act(adapter, self.store, msg.get("ref"), msg.get("action"), msg.get("value"))
            return {"ok": True}
        if op == "focused":
            return {"ok": True, "focused": focused(adapter, deadline, self.clock)}
        return {"ok": True, "front": front(adapter)}


def fail(code, message):
    return {"ok": False, "code": code, "message": message}


# ------------------------------------------------------------------ AT-SPI


def available():
    """Whether the system Python has AT-SPI's introspection data; nothing is started."""
    try:
        import gi

        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi  # noqa: F401
    except (ImportError, ValueError):
        return False
    return True


class AtspiAdapter:
    """The adapter over libatspi. Built in the AxService worker: AT-SPI's own D-Bus messages are
    dispatched on a main context of that thread (`idle`), not on the helper's main loop."""

    def __init__(self):
        import gi

        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi, GLib

        self.A = Atspi
        Atspi.init()
        self.ctx = GLib.MainContext.new()
        if hasattr(Atspi, "set_main_context"):
            Atspi.set_main_context(self.ctx)
        self.scroll = hasattr(Atspi.Component, "scroll_to")

    def idle(self):
        for _ in range(200):
            if not self.ctx.iteration(False):
                break

    def basic(self, acc):
        A = self.A
        states = {s.value_nick for s in acc.get_state_set().get_states()}
        ifaces = set(acc.get_interfaces() or [])
        actions = []
        if "Action" in ifaces:
            n = A.Action.get_n_actions(acc)
            actions = [A.Action.get_action_name(acc, i) or "" for i in range(min(n, ACTION_LIMIT))]
        return {"role": (acc.get_role_name() or "unknown").lower(), "states": states, "interfaces": ifaces, "actions": actions, "scroll": self.scroll}

    def name(self, acc):
        return acc.get_name() or ""

    def text(self, acc):
        n = self.A.Text.get_character_count(acc)
        return self.A.Text.get_text(acc, 0, min(n, VALUE_MAX + 1)) if n > 0 else ""

    def number(self, acc):
        return self.A.Value.get_current_value(acc)

    def number_range(self, acc):
        V = self.A.Value
        return (V.get_current_value(acc), V.get_minimum_value(acc), V.get_maximum_value(acc), V.get_minimum_increment(acc))

    def extents(self, acc):
        r = self.A.Component.get_extents(acc, self.A.CoordType.SCREEN)
        return (r.x, r.y, r.width, r.height)

    def children(self, acc):
        n = acc.get_child_count()
        out = []
        for i in range(min(n, CHILD_LIMIT + 1)):
            c = acc.get_child_at_index(i)
            if c is not None:
                out.append(c)
        return out

    def alive(self, acc, role):
        b = self.basic(acc)
        return "defunct" not in b["states"] and b["role"] == role

    def perform(self, acc, kind, arg):
        A = self.A
        if kind == "action":
            return bool(A.Action.do_action(acc, arg))
        if kind == "focus":
            return bool(A.Component.grab_focus(acc))
        if kind == "text":
            return bool(A.EditableText.set_text_contents(acc, arg))
        if kind == "number":
            return bool(A.Value.set_current_value(acc, float(arg)))
        if kind == "scroll":
            return bool(A.Component.scroll_to(acc, A.ScrollType.ANYWHERE))
        return False

    def _apps(self):
        desktop = self.A.get_desktop(0)
        return self.children(desktop)

    def _windows(self, app):
        try:
            return self.children(app)[:50]
        except Exception:
            return []

    def _states(self, acc):
        try:
            return {s.value_nick for s in acc.get_state_set().get_states()}
        except Exception:
            return set()

    def active_window(self):
        for app in self._apps():
            for w in self._windows(app):
                if "active" in self._states(w):
                    # A fresh read: libatspi's cache may hold names and children from before.
                    if hasattr(w, "clear_cache"):
                        w.clear_cache()
                    return (app.get_name() or "", w, w.get_name() or "")
        return None

    def find_app(self, name):
        want = name.lower()
        for app in self._apps():
            try:
                if (app.get_name() or "").lower() != want:
                    continue
            except Exception:
                continue
            windows = self._windows(app)
            pick = next((w for w in windows if "active" in self._states(w)), None)
            pick = pick or next((w for w in windows if "showing" in self._states(w)), None)
            pick = pick or (windows[0] if windows else app)
            if hasattr(pick, "clear_cache"):
                pick.clear_cache()
            return (app.get_name() or name, pick, (pick.get_name() or "") if pick is not app else "")
        return None

    def app_of(self, acc):
        app = acc.get_application()
        return (app.get_name() if app else "") or ""
