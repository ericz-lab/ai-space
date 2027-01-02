"""
Input on an X11 screen for the Linux helper (linux_helper.py), through the X server's XTEST extension:
the calls `Input` makes on a portal or a Mutter session, as fake events of the session's own pointer and
keyboard. Xlib and libXtst are called with ctypes, so the system Python needs no package for it.

Unlike a compositor's session, XTEST reaches the lock screen too, so a viewer can type the password there,
and nothing lets go of a key when the process ends: `close` releases what is still held.

Used from the helper's main thread only.
"""

import ctypes
import ctypes.util
import time

# evdev button codes -> X buttons (linux_helper.py BUTTONS).
X_BUTTONS = {0x110: 1, 0x111: 3, 0x112: 2}
# An X server on evdev numbers a key 8 above its evdev code.
EVDEV_OFFSET = 8
KEY_LEFTSHIFT = 42 + EVDEV_OFFSET
SHIFT, LOCK = 1 << 0, 1 << 1
XKB_USE_CORE_KBD = 0x0100
NO_SYMBOL = 0
# A spare key given a new character again this soon may still be read with its old one by an application.
REUSE_S = 0.05


class XkbState(ctypes.Structure):
    _fields_ = [
        ("group", ctypes.c_ubyte), ("locked_group", ctypes.c_ubyte),
        ("base_group", ctypes.c_ushort), ("latched_group", ctypes.c_ushort),
        ("mods", ctypes.c_ubyte), ("base_mods", ctypes.c_ubyte), ("latched_mods", ctypes.c_ubyte), ("locked_mods", ctypes.c_ubyte),
        ("compat_state", ctypes.c_ubyte), ("grab_mods", ctypes.c_ubyte), ("compat_grab_mods", ctypes.c_ubyte),
        ("lookup_mods", ctypes.c_ubyte), ("compat_lookup_mods", ctypes.c_ubyte),
        ("ptr_buttons", ctypes.c_ushort),
    ]


class MonitorInfo(ctypes.Structure):
    _fields_ = [
        ("name", ctypes.c_ulong), ("primary", ctypes.c_int), ("automatic", ctypes.c_int), ("noutput", ctypes.c_int),
        ("x", ctypes.c_int), ("y", ctypes.c_int), ("width", ctypes.c_int), ("height", ctypes.c_int),
        ("mwidth", ctypes.c_int), ("mheight", ctypes.c_int), ("outputs", ctypes.c_void_p),
    ]


def bounds(monitors):
    """(x, y, width, height) around every monitor (the same four each); None without one."""
    lit = [m for m in monitors if m[2] > 0 and m[3] > 0]
    if not lit:
        return None
    x, y = min(m[0] for m in lit), min(m[1] for m in lit)
    return x, y, max(m[0] + m[2] for m in lit) - x, max(m[1] + m[3] for m in lit) - y


def screen_box():
    """The part of the X screen its monitors show. The screen itself can be larger: an output that is
    connected but off keeps its space, which nothing draws. None when RandR does not say."""
    names = [ctypes.util.find_library(n) for n in ("X11", "Xrandr")]
    if not all(names):
        return None
    x, rr = (ctypes.CDLL(n) for n in names)
    x.XOpenDisplay.restype, x.XOpenDisplay.argtypes = ctypes.c_void_p, [ctypes.c_char_p]
    x.XDefaultRootWindow.restype, x.XDefaultRootWindow.argtypes = ctypes.c_ulong, [ctypes.c_void_p]
    x.XCloseDisplay.argtypes = [ctypes.c_void_p]
    try:
        get, free = rr.XRRGetMonitors, rr.XRRFreeMonitors
    except AttributeError:
        return None
    get.restype, get.argtypes = ctypes.POINTER(MonitorInfo), [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_void_p]
    free.argtypes = [ctypes.c_void_p]
    dpy = x.XOpenDisplay(None)
    if not dpy:
        return None
    try:
        n = ctypes.c_int()
        got = get(dpy, x.XDefaultRootWindow(dpy), 1, ctypes.byref(n))
        if not got:
            return None
        box = bounds([(m.x, m.y, m.width, m.height) for m in got[:n.value]])
        free(got)
        return box
    finally:
        x.XCloseDisplay(dpy)


def wheel_button(axis, steps):
    """The X button a wheel step presses: 4 up, 5 down, 6 left, 7 right."""
    return (5 if steps > 0 else 4) if axis == 0 else (7 if steps > 0 else 6)


def find_key(table, sym, group, caps):
    """(index, shift) of the key that types `sym` in this layout group, or None.

    `table` has a row per key, as XGetKeyboardMapping gives it: the first two columns are the first
    group's plain and shifted symbols, the next two the second group's. Caps Lock swaps the two of a letter."""
    col = 2 * group
    for shift in (False, True):
        for i, row in enumerate(table):
            if len(row) < col + 2:
                continue
            plain, shifted = row[col], row[col + 1]
            if (shifted or plain if shift else plain) != sym:
                continue
            letter = 0x61 <= plain <= 0x7A and shifted == plain - 0x20
            return i, shift != (caps and letter)
    return None


class X11Input:
    """XTEST on the display of the environment, its pointer placed within `box` (x, y, width, height: what
    the viewer sees). Raises OSError when it cannot be used (no library, no display, no XTEST)."""

    devices = 3

    def __init__(self, box):
        names = [ctypes.util.find_library(n) for n in ("X11", "Xtst")]
        if not all(names):
            raise OSError("libX11 or libXtst is missing")
        self.x, self.t = (ctypes.CDLL(n) for n in names)
        self._declare()
        self.dpy = self.x.XOpenDisplay(None)
        if not self.dpy:
            raise OSError("cannot open the X display")
        n = ctypes.c_int()
        if not self.t.XTestQueryExtension(self.dpy, *(ctypes.byref(n) for _ in range(4))):
            raise OSError("the X server has no XTEST")
        # Xlib's own handler ends the process on any error (a key the server refuses).
        self._on_error = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)(lambda _d, _e: 0)
        self.x.XSetErrorHandler(self._on_error)
        # A grab by another client (an open menu) does not hold these events back.
        self.t.XTestGrabControl(self.dpy, 1)
        self.origin, self.size = box[:2], box[2:]
        self.keys, self.buttons = set(), set()
        # keysym -> (key, whether shift was pressed for it), while it is down.
        self.syms = {}
        # Keys without a symbol, lent to characters the layout lacks: key -> (keysym, when); oldest first.
        self.lent = {}

    def _declare(self):
        x, t, p, i, ul = self.x, self.t, ctypes.c_void_p, ctypes.c_int, ctypes.c_ulong
        x.XOpenDisplay.restype, x.XOpenDisplay.argtypes = p, [ctypes.c_char_p]
        for name in ("XFlush", "XCloseDisplay"):
            getattr(x, name).argtypes = [p]
        x.XSync.argtypes = [p, i]
        x.XDisplayKeycodes.argtypes = [p, p, p]
        x.XGetKeyboardMapping.restype, x.XGetKeyboardMapping.argtypes = ctypes.POINTER(ul), [p, ctypes.c_ubyte, i, p]
        x.XChangeKeyboardMapping.argtypes = [p, i, i, ctypes.POINTER(ul), i]
        x.XFree.argtypes = [p]
        x.XSetErrorHandler.restype, x.XSetErrorHandler.argtypes = p, [p]
        x.XkbGetState.argtypes = [p, ctypes.c_uint, ctypes.POINTER(XkbState)]
        t.XTestQueryExtension.argtypes = [p] * 5
        t.XTestGrabControl.argtypes = [p, i]
        t.XTestFakeMotionEvent.argtypes = [p, i, i, i, ul]
        t.XTestFakeButtonEvent.argtypes = t.XTestFakeKeyEvent.argtypes = [p, ctypes.c_uint, i, ul]

    def _key(self, key, down):
        self.t.XTestFakeKeyEvent(self.dpy, key, 1 if down else 0, 0)
        (self.keys.add if down else self.keys.discard)(key)

    def _state(self):
        st = XkbState()
        self.x.XkbGetState(self.dpy, XKB_USE_CORE_KBD, ctypes.byref(st))
        return st

    def _table(self):
        """(the first key's number, a row of symbols per key), read from the server each time: a layout may have changed."""
        lo, hi, per = ctypes.c_int(), ctypes.c_int(), ctypes.c_int()
        self.x.XDisplayKeycodes(self.dpy, ctypes.byref(lo), ctypes.byref(hi))
        count = hi.value - lo.value + 1
        got = self.x.XGetKeyboardMapping(self.dpy, lo.value, count, ctypes.byref(per))
        if not got:
            return lo.value, []
        n = per.value
        rows = [got[k * n:(k + 1) * n] for k in range(count)]
        self.x.XFree(got)
        return lo.value, rows

    def _map(self, key, sym):
        self.x.XChangeKeyboardMapping(self.dpy, key, 2, (ctypes.c_ulong * 2)(sym, sym), 1)
        self.x.XSync(self.dpy, 0)

    def _lend(self, sym, first, rows):
        """A key for a character the layout has none for; None when every key is taken."""
        for key, (had, _at) in self.lent.items():
            if had == sym:
                return key
        free = next((first + i for i, row in enumerate(rows) if not any(row) and first + i not in self.lent), None)
        if free is None:
            down = {key for key, _shift in self.syms.values()}
            free = next((key for key in self.lent if key not in down), None)
            if free is None:
                return None
            left = self.lent.pop(free)[1] + REUSE_S - time.monotonic()
            if left > 0:
                self.x.XFlush(self.dpy)
                time.sleep(left)
        self._map(free, sym)
        self.lent[free] = (sym, time.monotonic())
        return free

    # Input, as `Input` calls it.
    def pointer_to(self, x, y):
        self.t.XTestFakeMotionEvent(self.dpy, -1, self.origin[0] + round(x), self.origin[1] + round(y), 0)
        self.x.XFlush(self.dpy)

    def button(self, code, down):
        b = X_BUTTONS.get(code)
        if b is None:
            return
        self.t.XTestFakeButtonEvent(self.dpy, b, 1 if down else 0, 0)
        (self.buttons.add if down else self.buttons.discard)(b)
        self.x.XFlush(self.dpy)

    def axis(self, axis, steps):
        b = wheel_button(axis, steps)
        for _ in range(min(abs(steps), 50)):
            self.t.XTestFakeButtonEvent(self.dpy, b, 1, 0)
            self.t.XTestFakeButtonEvent(self.dpy, b, 0, 0)
        self.x.XFlush(self.dpy)

    def keycode(self, code, down):
        self._key(code + EVDEV_OFFSET, down)
        self.x.XFlush(self.dpy)

    def keysym(self, sym, down):
        if not down:
            key, shift = self.syms.pop(sym, (None, False))
            if key is not None:
                self._key(key, False)
                if shift:
                    self._key(KEY_LEFTSHIFT, False)
                self.x.XFlush(self.dpy)
            return
        if sym in self.syms:
            return
        st = self._state()
        first, rows = self._table()
        # The keys lent out are found again below, not by their place in a group.
        own = [[] if first + i in self.lent else row for i, row in enumerate(rows)]
        found = find_key(own, sym, st.group, bool(st.locked_mods & LOCK))
        if found:
            key, shift = first + found[0], found[1] and not st.mods & SHIFT
        else:
            key, shift = self._lend(sym, first, rows), False
        if key is None:
            return
        if shift:
            self._key(KEY_LEFTSHIFT, True)
        self._key(key, True)
        self.syms[sym] = (key, shift)
        self.x.XFlush(self.dpy)

    def caps_on(self):
        return bool(self._state().locked_mods & LOCK)

    def close(self):
        if not self.dpy:
            return
        for key in list(self.keys):
            self._key(key, False)
        for b in self.buttons:
            self.t.XTestFakeButtonEvent(self.dpy, b, 0, 0)
        self.x.XSync(self.dpy, 0)
        if self.lent:
            # An application may still be reading the last characters typed.
            time.sleep(REUSE_S)
            for key in self.lent:
                self._map(key, NO_SYMBOL)
        self.x.XCloseDisplay(self.dpy)
        self.dpy = None
