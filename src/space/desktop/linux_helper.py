#!/usr/bin/python3
"""
The desktop's host helper on Linux (docs/desktop.md#shape): one process per session that owns the
capture, the encoders and input injection.

Wayland: an xdg-desktop-portal RemoteDesktop session with a ScreenCast stream in it, so the screen
and the input belong to one grant; the PipeWire stream is read with `pipewiresrc` on the fd the portal
hands out, and input goes through the same session's Notify* calls. X11: `ximagesrc`, and input through
the X server's XTEST (linux_x11.py), which reaches the lock screen too. `--source mutter`: the virtual
screen of a headless GNOME Shell ai-space started (virtual.ts, docs/desktop.md#a-virtual-desktop),
through Mutter's own RemoteDesktop and ScreenCast D-Bus API (no portal, no dialog); its stream is read
from the user's own PipeWire by node id, and input goes through Mutter's session.

One pipeline, two branches after scaling: video (H.264) and pictures (JPEG); the viewer's mode opens
one valve and closes the other, so changing mode needs no new grant. A `hold` valve before the
branches drops capture frames while the viewer's acknowledgements are behind: nothing is encoded that
cannot be sent, and the H.264 reference chain stays whole. The newest frame is sent again when it was
dropped and the screen then rested (`Resender`).

stdout: records of 1 byte kind, 4 bytes big-endian length, payload.
  kind 1, frame: 1 byte branch (1 video, 2 pictures), 1 byte flags (bit 0 keyframe), 8 bytes capture
          time in milliseconds (float64, big-endian), the encoded data
  kind 2, event: JSON ({"type":"ready",...}, {"type":"error","error":...}, {"type":"closed","reason":...})
stdin: JSON lines: {"type":"pointer","x":0..1,"y":0..1,"buttons":n}, {"type":"wheel","dx","dy"},
  {"type":"key","code","key","down"} (CapsLock with "caps": the state to set), {"type":"text","text"} (typed key by key), {"type":"mode","mode":"video"|"pictures"},
  {"type":"hold"}, {"type":"go"}, {"type":"keyframe"}, {"type":"bitrate","kbps":n} (the running encoder's
  target), {"type":"fps","fps":n} (the most frames per second from now on: the viewer's page hidden, or
  back to the session's own), {"type":"quit"}; any other type is ignored

Live Desk (docs/livedesk.md) adds, beside the stream and whatever its mode or pacing:
  {"type":"snap","id","maxWidth"}: one sharp JPEG of the screen as it is, answered by the event
    {"type":"snap","id","width","height","jpeg":base64} or {"type":"snap","id","error"}
  {"type":"ax","id","op",...}: the accessibility tree over AT-SPI (linux_ax.py), answered by "ax" events
  {"type":"watchInput","on"}: ignored; `ready` says "watchInput": false (no source on Linux sees the
    person's own input without a new privilege: the portal gives none, and XInput2 would need python-xlib)
  {"type":"post","pid","input"}: ignored; `ready` says "targetedInput": false (input for one app that
    leaves the pointer alone is macOS only; the portal's and XTEST's input is the session's own pointer)
  `ready` says "snap": true, "ax" (AT-SPI there), "watchInput" and "targetedInput".

Run by the system Python (PyGObject and GStreamer come from the distribution, never from a virtualenv).
"""

import argparse
import atexit
import base64
import json
import os
import queue
import secrets
import signal
import struct
import sys
import threading
import time

import gi

gi.require_version("Gst", "1.0")
from gi.repository import Gio, GLib, Gst  # noqa: E402

# linux_ax.py, linux_rules.py and linux_x11.py lie beside this file; the system Python puts this file's
# directory first on its path unless told not to (PYTHONSAFEPATH), so say it.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import linux_ax  # noqa: E402
from linux_rules import CapsLock, Pace, caps_led, x11_size  # noqa: E402
from linux_x11 import X11Input, screen_box  # noqa: E402

PORTAL = "org.freedesktop.portal.Desktop"
PORTAL_PATH = "/org/freedesktop/portal/desktop"
RD = "org.freedesktop.portal.RemoteDesktop"
SC = "org.freedesktop.portal.ScreenCast"
REQUEST = "org.freedesktop.portal.Request"
SESSION = "org.freedesktop.portal.Session"
DIALOG_TIMEOUT_S = 90

MUTTER_RD = "org.gnome.Mutter.RemoteDesktop"
MUTTER_RD_PATH = "/org/gnome/Mutter/RemoteDesktop"
MUTTER_RD_SESSION = "org.gnome.Mutter.RemoteDesktop.Session"
MUTTER_SC = "org.gnome.Mutter.ScreenCast"
MUTTER_SC_PATH = "/org/gnome/Mutter/ScreenCast"
MUTTER_SC_SESSION = "org.gnome.Mutter.ScreenCast.Session"
MUTTER_SC_STREAM = "org.gnome.Mutter.ScreenCast.Stream"
PROPERTIES = "org.freedesktop.DBus.Properties"
MUTTER_CALL_MS = 5000
STREAM_TIMEOUT_S = 10

OUT = sys.stdout.buffer
# Records come from the appsinks' streaming threads, the snap worker and the ax worker: one at a time.
OUT_LOCK = threading.Lock()


def record(kind, payload):
    with OUT_LOCK:
        OUT.write(struct.pack(">BI", kind, len(payload)))
        OUT.write(payload)
        OUT.flush()


def event(obj):
    record(2, json.dumps(obj).encode())


def fail(message, code=2):
    event({"type": "error", "error": message})
    sys.exit(code)


# ------------------------------------------------------------------ portal


class Portal:
    """The RemoteDesktop + ScreenCast session, opened through the portal's request/response calls."""

    def __init__(self, loop):
        self.loop = loop
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        self.sender = self.bus.get_unique_name()[1:].replace(".", "_")
        self.session = None
        self.node = None
        self.size = None
        self.devices = 0

    def _request(self, iface, method, args_fn, label):
        """Call a portal method that answers through a Request object, and wait for its Response."""
        token = "space" + secrets.token_hex(6)
        path = f"/org/freedesktop/portal/desktop/request/{self.sender}/{token}"
        result = {}

        def on_response(_c, _s, _p, _i, _sig, params):
            code, results = params.unpack()
            result["code"] = code
            result["results"] = results
            self.loop.quit()

        sub = self.bus.signal_subscribe(PORTAL, REQUEST, "Response", path, None, Gio.DBusSignalFlags.NO_MATCH_RULE, on_response)
        timer = GLib.timeout_add_seconds(DIALOG_TIMEOUT_S, self.loop.quit)
        try:
            self.bus.call_sync(PORTAL, PORTAL_PATH, iface, method, args_fn(token), None, Gio.DBusCallFlags.NONE, -1, None)
            self.loop.run()
        finally:
            self.bus.signal_unsubscribe(sub)
            GLib.source_remove(timer) if "code" in result else None
        if "code" not in result:
            fail(f"{label}: nobody answered the screen-sharing dialog on the machine")
        if result["code"] == 1:
            fail(f"{label}: screen sharing was declined on the machine")
        if result["code"] != 0:
            fail(f"{label}: the portal refused (code {result['code']}); is the screen locked?")
        return result["results"]

    def open(self, token_file, view_only):
        res = self._request(RD, "CreateSession", lambda t: GLib.Variant("(a{sv})", ({"handle_token": GLib.Variant("s", t), "session_handle_token": GLib.Variant("s", "space" + secrets.token_hex(6))},)), "create session")
        self.session = res["session_handle"]

        restore = ""
        try:
            with open(token_file) as f:
                restore = f.read().strip()
        except OSError:
            pass

        def select_devices(t):
            opts = {"handle_token": GLib.Variant("s", t), "types": GLib.Variant("u", 0 if view_only else 3), "persist_mode": GLib.Variant("u", 2)}
            if restore:
                opts["restore_token"] = GLib.Variant("s", restore)
            return GLib.Variant("(oa{sv})", (self.session, opts))

        self._request(RD, "SelectDevices", select_devices, "select devices")
        # Monitor, one, cursor drawn into the picture (2 = embedded).
        self._request(SC, "SelectSources", lambda t: GLib.Variant("(oa{sv})", (self.session, {"handle_token": GLib.Variant("s", t), "types": GLib.Variant("u", 1), "multiple": GLib.Variant("b", False), "cursor_mode": GLib.Variant("u", 2)})), "select sources")
        res = self._request(RD, "Start", lambda t: GLib.Variant("(osa{sv})", (self.session, "", {"handle_token": GLib.Variant("s", t)})), "start")
        streams = res.get("streams") or []
        if not streams:
            fail("the portal gave no screen")
        self.node, props = streams[0]
        self.size = props.get("size")
        self.devices = res.get("devices", 0)
        new_token = res.get("restore_token")
        if new_token:
            # Good once: each session keeps the one the portal handed back.
            os.makedirs(os.path.dirname(token_file), exist_ok=True)
            tmp = token_file + ".tmp"
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w") as f:
                f.write(new_token)
            os.replace(tmp, token_file)

        self.bus.signal_subscribe(PORTAL, SESSION, "Closed", self.session, None, Gio.DBusSignalFlags.NONE, lambda *a: closed("the screen-sharing session was closed on the machine"))

        reply, fds = self.bus.call_with_unix_fd_list_sync(PORTAL, PORTAL_PATH, SC, "OpenPipeWireRemote", GLib.Variant("(oa{sv})", (self.session, {})), GLib.VariantType("(h)"), Gio.DBusCallFlags.NONE, -1, None, None)
        return fds.get(reply.unpack()[0])

    def notify(self, method, fmt, *args):
        if not self.session:
            return
        self.bus.call(PORTAL, PORTAL_PATH, RD, method, GLib.Variant(fmt, (self.session, {}) + args), None, Gio.DBusCallFlags.NONE, -1, None, None, None)

    # Input, as `Input` calls it; the portal's signatures carry the session and an options dict.
    def pointer_to(self, x, y):
        self.notify("NotifyPointerMotionAbsolute", "(oa{sv}udd)", self.node, x, y)

    def button(self, code, down):
        self.notify("NotifyPointerButton", "(oa{sv}iu)", code, 1 if down else 0)

    def axis(self, axis, steps):
        self.notify("NotifyPointerAxisDiscrete", "(oa{sv}ui)", axis, steps)

    def keycode(self, code, down):
        self.notify("NotifyKeyboardKeycode", "(oa{sv}iu)", code, 1 if down else 0)

    def keysym(self, sym, down):
        self.notify("NotifyKeyboardKeysym", "(oa{sv}iu)", sym, 1 if down else 0)

    def caps_on(self):
        # The portal does not say; a keyboard's light does.
        return caps_led()

    def close(self):
        if self.session:
            try:
                self.bus.call_sync(PORTAL, self.session, SESSION, "Close", None, None, Gio.DBusCallFlags.NONE, 2000, None)
            except GLib.Error:
                pass


# ------------------------------------------------------------------ mutter (the virtual screen)


class Mutter:
    """A RemoteDesktop session with a ScreenCast stream of the monitor, straight from Mutter (no portal,
    no dialog, no restore token). Only for the headless GNOME Shell ai-space started: ai-space checks that
    the name on the bus is its own unit's before it starts this helper (virtual.ts)."""

    def __init__(self, loop):
        self.loop = loop
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        self.session = None
        self.stream = None
        self.node = None
        self.size = None
        # Mutter's session takes pointer and keyboard without a device choice; view only is Input's to keep.
        self.devices = 3

    def _call(self, name, path, iface, method, args=None):
        return self.bus.call_sync(name, path, iface, method, args, None, Gio.DBusCallFlags.NONE, MUTTER_CALL_MS, None)

    def _prop(self, name, path, iface, prop):
        return self._call(name, path, PROPERTIES, "Get", GLib.Variant("(ss)", (iface, prop))).unpack()[0]

    def open(self):
        try:
            self.session = self._call(MUTTER_RD, MUTTER_RD_PATH, MUTTER_RD, "CreateSession").unpack()[0]
            sid = self._prop(MUTTER_RD, self.session, MUTTER_RD_SESSION, "SessionId")
            sc = self._call(MUTTER_SC, MUTTER_SC_PATH, MUTTER_SC, "CreateSession", GLib.Variant("(a{sv})", ({"remote-desktop-session-id": GLib.Variant("s", sid)},))).unpack()[0]
            # The monitor ("" = the primary one, the virtual monitor), cursor drawn into the picture (1 = embedded).
            self.stream = self._call(MUTTER_SC, sc, MUTTER_SC_SESSION, "RecordMonitor", GLib.Variant("(sa{sv})", ("", {"cursor-mode": GLib.Variant("u", 1)}))).unpack()[0]
        except GLib.Error as e:
            fail(f"the virtual screen refused a session: {e.message}")

        node = {}

        def on_added(_c, _s, _p, _i, _sig, params):
            node["id"] = params.unpack()[0]
            self.loop.quit()

        sub = self.bus.signal_subscribe(MUTTER_SC, MUTTER_SC_STREAM, "PipeWireStreamAdded", self.stream, None, Gio.DBusSignalFlags.NONE, on_added)
        timer = GLib.timeout_add_seconds(STREAM_TIMEOUT_S, self.loop.quit)
        try:
            # Starting the RemoteDesktop session starts the ScreenCast session tied to it.
            self._call(MUTTER_RD, self.session, MUTTER_RD_SESSION, "Start")
            self.loop.run()
        except GLib.Error as e:
            fail(f"the virtual screen did not start its stream: {e.message}")
        finally:
            self.bus.signal_unsubscribe(sub)
            GLib.source_remove(timer) if "id" in node else None
        if "id" not in node:
            fail("the virtual screen gave no stream")
        self.node = node["id"]
        try:
            size = self._prop(MUTTER_SC, self.stream, MUTTER_SC_STREAM, "Parameters").get("size")
            self.size = (int(size[0]), int(size[1])) if size else None
        except (GLib.Error, TypeError, ValueError, IndexError):
            self.size = None

        self.bus.signal_subscribe(MUTTER_RD, MUTTER_RD_SESSION, "Closed", self.session, None, Gio.DBusSignalFlags.NONE, lambda *a: closed("the virtual screen's session was closed"))

        # The shell going away (its unit stopped, a crash) closes no session: watch its name instead.
        def on_owner(_c, _s, _p, _i, _sig, params):
            _name, _old, new = params.unpack()
            if not new:
                closed("the virtual screen stopped")

        self.bus.signal_subscribe("org.freedesktop.DBus", "org.freedesktop.DBus", "NameOwnerChanged", "/org/freedesktop/DBus", MUTTER_RD, Gio.DBusSignalFlags.NONE, on_owner)
        return self.node

    def _notify(self, method, fmt, *args):
        if not self.session:
            return
        self.bus.call(MUTTER_RD, self.session, MUTTER_RD_SESSION, method, GLib.Variant(fmt, args), None, Gio.DBusCallFlags.NONE, -1, None, None, None)

    # Input, as `Input` calls it; Mutter's signatures carry neither a session handle nor options, and
    # absolute motion names the stream it is relative to.
    def pointer_to(self, x, y):
        self._notify("NotifyPointerMotionAbsolute", "(sdd)", self.stream, x, y)

    def button(self, code, down):
        self._notify("NotifyPointerButton", "(ib)", code, bool(down))

    def axis(self, axis, steps):
        self._notify("NotifyPointerAxisDiscrete", "(ui)", axis, steps)

    def keycode(self, code, down):
        self._notify("NotifyKeyboardKeycode", "(ub)", code, bool(down))

    def keysym(self, sym, down):
        self._notify("NotifyKeyboardKeysym", "(ub)", sym, bool(down))

    def caps_on(self):
        try:
            return bool(self._prop(MUTTER_RD, self.session, MUTTER_RD_SESSION, "CapsLockState"))
        except GLib.Error:
            return None  # a Mutter that does not say

    def close(self):
        if self.session:
            try:
                self._call(MUTTER_RD, self.session, MUTTER_RD_SESSION, "Stop")
            except GLib.Error:
                pass


# ------------------------------------------------------------------ input

# DOM KeyboardEvent.code -> Linux evdev key code (input-event-codes.h).
EVDEV = {
    "Escape": 1, "Digit1": 2, "Digit2": 3, "Digit3": 4, "Digit4": 5, "Digit5": 6, "Digit6": 7, "Digit7": 8, "Digit8": 9, "Digit9": 10, "Digit0": 11,
    "Minus": 12, "Equal": 13, "Backspace": 14, "Tab": 15, "KeyQ": 16, "KeyW": 17, "KeyE": 18, "KeyR": 19, "KeyT": 20, "KeyY": 21, "KeyU": 22,
    "KeyI": 23, "KeyO": 24, "KeyP": 25, "BracketLeft": 26, "BracketRight": 27, "Enter": 28, "ControlLeft": 29, "KeyA": 30, "KeyS": 31,
    "KeyD": 32, "KeyF": 33, "KeyG": 34, "KeyH": 35, "KeyJ": 36, "KeyK": 37, "KeyL": 38, "Semicolon": 39, "Quote": 40, "Backquote": 41,
    "ShiftLeft": 42, "Backslash": 43, "KeyZ": 44, "KeyX": 45, "KeyC": 46, "KeyV": 47, "KeyB": 48, "KeyN": 49, "KeyM": 50, "Comma": 51,
    "Period": 52, "Slash": 53, "ShiftRight": 54, "NumpadMultiply": 55, "AltLeft": 56, "Space": 57, "CapsLock": 58,
    "F1": 59, "F2": 60, "F3": 61, "F4": 62, "F5": 63, "F6": 64, "F7": 65, "F8": 66, "F9": 67, "F10": 68, "NumLock": 69, "ScrollLock": 70,
    "Numpad7": 71, "Numpad8": 72, "Numpad9": 73, "NumpadSubtract": 74, "Numpad4": 75, "Numpad5": 76, "Numpad6": 77, "NumpadAdd": 78,
    "Numpad1": 79, "Numpad2": 80, "Numpad3": 81, "Numpad0": 82, "NumpadDecimal": 83, "IntlBackslash": 86, "F11": 87, "F12": 88,
    "NumpadEnter": 96, "ControlRight": 97, "NumpadDivide": 98, "PrintScreen": 99, "AltRight": 100, "Home": 102, "ArrowUp": 103,
    "PageUp": 104, "ArrowLeft": 105, "ArrowRight": 106, "End": 107, "ArrowDown": 108, "PageDown": 109, "Insert": 110, "Delete": 111,
    "Pause": 119, "MetaLeft": 125, "MetaRight": 126, "ContextMenu": 127,
}
KEY_ENTER, KEY_TAB, KEY_CAPS = 28, 15, 58
# DOM MouseEvent.buttons bits -> BTN_LEFT, BTN_RIGHT, BTN_MIDDLE.
BUTTONS = ((1, 0x110), (2, 0x111), (4, 0x112))


class Input:
    """The viewer's input onto a `Portal` or a `Mutter` session, or an X server (`X11Input`), through their
    pointer_to, button, axis, keycode and keysym (each turns them into its own calls)."""

    def __init__(self, portal, view_only):
        self.portal = portal
        self.view_only = view_only or not (portal.devices & 3)
        self.buttons = 0
        self.caps = CapsLock(portal.caps_on, self._tap_caps)
        self.caps_down = False

    def _tap_caps(self):
        self.portal.keycode(KEY_CAPS, True)
        self.portal.keycode(KEY_CAPS, False)

    def handle(self, m):
        if self.view_only:
            return
        t = m.get("type")
        p = self.portal
        if t == "pointer" and p.size:
            w, h = p.size
            x = min(max(float(m.get("x", 0)), 0.0), 1.0) * (w - 1)
            y = min(max(float(m.get("y", 0)), 0.0), 1.0) * (h - 1)
            p.pointer_to(x, y)
            buttons = int(m.get("buttons", 0))
            for bit, code in BUTTONS:
                if (buttons ^ self.buttons) & bit:
                    p.button(code, bool(buttons & bit))
            self.buttons = buttons
        elif t == "wheel":
            dx, dy = float(m.get("dx", 0)), float(m.get("dy", 0))
            # Discrete steps feel like a mouse wheel in every application; a trackpad's small deltas round to at least one.
            for axis, d in ((0, dy), (1, dx)):
                if d:
                    steps = int(d / 100) or (1 if d > 0 else -1)
                    p.axis(axis, steps)
        elif t == "key":
            down = bool(m.get("down"))
            code = EVDEV.get(str(m.get("code", "")))
            if code == KEY_CAPS:
                if isinstance(m.get("caps"), bool):
                    self.caps.set(m["caps"])
                    return
                # A release without its press: what a viewer lets go of after it set the state.
                if not down and not self.caps_down:
                    return
                if down and not self.caps_down:
                    self.caps.toggled()
                self.caps_down = down
            if code is not None:
                p.keycode(code, down)
                return
            key = str(m.get("key", ""))
            if len(key) == 1:
                p.keysym(keysym_of(key), down)
        elif t == "text":
            # A paste, typed: line ends and tabs as their keys, everything else by keysym, which the
            # compositor maps to a key and the modifiers it needs on the session's own layout.
            for ch in str(m.get("text", ""))[:2000]:
                if ch == "\n" or ch == "\t":
                    code = KEY_ENTER if ch == "\n" else KEY_TAB
                    p.keycode(code, True)
                    p.keycode(code, False)
                elif ord(ch) >= 0x20:
                    keysym = keysym_of(ch)
                    p.keysym(keysym, True)
                    p.keysym(keysym, False)


def keysym_of(ch):
    """Latin-1 characters are their own keysyms; every other code point is 0x01000000 + it (X11's Unicode keysyms)."""
    cp = ord(ch)
    return cp if 0x20 <= cp <= 0x7E or 0xA0 <= cp <= 0xFF else 0x01000000 + cp


# ------------------------------------------------------------------ pipeline


def scaled(size, max_width):
    w, h = size
    if w <= max_width:
        return w - w % 2, h - h % 2
    nh = round(h * max_width / w)
    return max_width - max_width % 2, nh - nh % 2


def pipeline_text(source, width, height, encoder, fps, bitrate_kbps, pictures=None):
    # Named `venc` so the bitrate can be changed while it runs (set_bitrate).
    video = {
        "x264enc": f"x264enc name=venc tune=zerolatency speed-preset=ultrafast bitrate={bitrate_kbps} vbv-buf-capacity=500 key-int-max=100000 bframes=0 byte-stream=true",
        "openh264enc": f"openh264enc name=venc bitrate={bitrate_kbps * 1000} gop-size=100000 complexity=low rate-control=bitrate",
        "vah264enc": f"vah264enc name=venc bitrate={bitrate_kbps} key-int-max=100000 b-frames=0 rate-control=cbr",
    }.get(encoder)
    parts = [
        f"{source} ! valve name=hold drop=false",
        f"! videoconvert ! videoscale ! video/x-raw,format=I420,width={width},height={height},pixel-aspect-ratio=1/1",
        "! tee name=t",
    ]
    if video:
        parts.append(
            "t. ! queue max-size-buffers=1 leaky=downstream ! valve name=vvalve drop=true ! identity name=vrate"
            f" ! {video} ! video/x-h264,profile=constrained-baseline,stream-format=byte-stream,alignment=au"
            " ! appsink name=vsink emit-signals=true sync=false async=false max-buffers=8"
        )
    # Pictures may be narrower than video (`--pictures-max-width`): a JPEG of a large screen can pass
    # what one message carries across a channel.
    shrink = f" ! videoscale ! video/x-raw,width={pictures[0]},height={pictures[1]},pixel-aspect-ratio=1/1" if pictures and pictures != (width, height) else ""
    parts.append(
        "t. ! queue max-size-buffers=1 leaky=downstream ! valve name=pvalve drop=true ! identity name=prate"
        f"{shrink} ! jpegenc quality=70 ! appsink name=psink emit-signals=true sync=false async=false max-buffers=2"
    )
    return " ".join(parts)


def limit_rate(element, pace, dropped):
    """Drop the buffers `pace` refuses, before the encoder, and tell `dropped` of each.

    Not `videorate`: PipeWire's buffers carry no duration (the stream's rate is variable, damage-driven),
    which `videorate` asserts on. A probe that drops buffers changes no caps, so a new rate needs no
    renegotiation and the encoder never notices: a dropped buffer was never encoded.
    """

    def probe(_pad, info):
        if pace.take(info.get_buffer().pts):
            return Gst.PadProbeReturn.OK
        dropped()
        return Gst.PadProbeReturn.DROP

    element.get_static_pad("src").add_probe(Gst.PadProbeType.BUFFER, probe)


class Resender:
    """Sends the newest captured frame again when the encoder in use still lacks it (`Pace.wait`): the
    capture itself sends nothing more until the screen changes. It goes in where the capture's own frames
    do, before the `hold` valve, with the time it is sent at."""

    def __init__(self, pipe, snapper):
        self.pipe, self.snapper = pipe, snapper
        self.hold = pipe.get_by_name("hold")
        self.pace = None  # the encoder in use's
        self.due = float("inf")

    def look(self):
        """From any thread: sees to it that the newest frame goes when it is due."""
        wait = self._wait()
        if wait is not None and time.monotonic() + wait < self.due:
            self.due = time.monotonic() + wait
            GLib.timeout_add(int(wait * 1000) + 1, self._due)

    def _wait(self):
        latest = self.snapper.latest
        # Held, nothing may go; `go` looks again.
        if not latest or self.pace is None or self.hold.get_property("drop"):
            return None
        return self.pace.wait(latest[0].pts)

    def _due(self):
        self.due = float("inf")
        if self._wait() != 0:
            self.look()
            return False
        clock = self.pipe.get_clock()
        if clock:
            newest, all_but_times = self.snapper.latest[0], Gst.BufferCopyFlags.FLAGS | Gst.BufferCopyFlags.META | Gst.BufferCopyFlags.MEMORY
            # Not copy(): newer GStreamer bindings hold what that returns for read-only.
            again = newest.copy_region(all_but_times, 0, newest.get_size())
            again.pts = clock.get_time() - self.pipe.get_base_time()
            # No look after it: it is on its way to the encoder, whose probe tells when it was dropped.
            self.hold.get_static_pad("sink").get_peer().push(again)
        return False


def force_keyframe(pipe):
    """A GstForceKeyUnit event upstream from the video sink (what gst_video_event_new_upstream_force_key_unit builds)."""
    sink = pipe.get_by_name("vsink")
    if not sink:
        return False
    s = Gst.Structure.new_empty("GstForceKeyUnit")
    s.set_value("all-headers", True)
    s.set_value("count", 0)
    # push_event, not send_event: a sink pad sends events on towards the source by pushing them to its peer,
    # and refuses an upstream event sent to itself ("wrong direction"), so the encoder never heard of it.
    return sink.get_static_pad("sink").push_event(Gst.Event.new_custom(Gst.EventType.CUSTOM_UPSTREAM, s))


def set_bitrate(pipe, encoder, kbps):
    """The running encoder's target. x264enc and vah264enc take kbit/s, openh264enc bit/s; all three
    accept it in the PLAYING state (x264enc reconfigures its rate control without a new keyframe)."""
    enc = pipe.get_by_name("venc")
    if enc is None:
        return
    kbps = max(100, min(int(kbps), 100000))
    enc.set_property("bitrate", kbps * 1000 if encoder == "openh264enc" else kbps)


def caps_size(caps):
    """The one size caps name, None when they leave it open."""
    if not caps.get_size() or caps.is_any():
        return None
    s = caps.get_structure(0)
    okw, w = s.get_int("width")
    okh, h = s.get_int("height")
    return (w, h) if okw and okh and w > 0 and h > 0 else None


def source_size(element):
    """What a capture element says of its size before it runs: `ximagesrc` asks the X server, and leaves it open when there is none."""
    element.set_state(Gst.State.READY)
    try:
        return caps_size(element.get_static_pad("src").query_caps(None))
    finally:
        element.set_state(Gst.State.NULL)


SNAP_QUALITY = 90
SNAP_TIMEOUT_S = 3


class Snapper:
    """`snap`: the newest raw frame, taken before the `hold` valve (so neither the mode's valves nor the
    pacing nor the frame-rate probes change it), scaled to the asked width and encoded once to a JPEG in
    a small pipeline of its own, on a worker thread: neither the main loop nor a streaming thread waits
    for it. A damage-driven capture sends no frame while the screen is still, so the newest frame is
    kept (one buffer reference; pipewiresrc's always-copy means it holds back nothing of PipeWire's)."""

    def __init__(self, pad):
        self.latest = None
        self.q = queue.Queue()
        pad.add_probe(Gst.PadProbeType.BUFFER, self._probe)
        threading.Thread(target=self._run, name="snap", daemon=True).start()

    def _probe(self, pad, info):
        # One assignment, atomic under the GIL: the worker reads a whole pair or the previous one.
        self.latest = (info.get_buffer(), pad.get_current_caps())
        return Gst.PadProbeReturn.OK

    def size(self):
        """The captured screen's own size in pixels, from the newest frame's caps; None before one."""
        latest = self.latest
        return caps_size(latest[1]) if latest and latest[1] is not None else None

    def request(self, m):
        rid = m.get("id")
        if not isinstance(rid, str) or not rid or len(rid) > 64:
            return
        try:
            max_width = int(m.get("maxWidth") or 1920)
        except (TypeError, ValueError):
            max_width = 1920
        self.q.put((rid, max(64, min(max_width, 16384))))

    def _run(self):
        while True:
            rid, max_width = self.q.get()
            try:
                w, h, jpeg = self._encode(max_width)
                event({"type": "snap", "id": rid, "width": w, "height": h, "jpeg": base64.b64encode(jpeg).decode("ascii")})
            except Exception as e:  # every request is answered, whatever went wrong; the worker lives on
                event({"type": "snap", "id": rid, "error": str(getattr(e, "message", e))[:200] or e.__class__.__name__})

    def _encode(self, max_width):
        latest = self.latest
        size = self.size()
        if not latest or not size:
            raise RuntimeError("no picture yet")
        buf, caps = latest
        w, h = scaled(size, max_width)
        pipe = Gst.parse_launch(
            "appsrc name=src format=time ! videoconvert ! videoscale"
            f" ! video/x-raw,format=I420,width={w},height={h},pixel-aspect-ratio=1/1"
            f" ! jpegenc quality={SNAP_QUALITY} ! appsink name=sink sync=false max-buffers=1"
        )
        src, sink = pipe.get_by_name("src"), pipe.get_by_name("sink")
        src.set_property("caps", caps)
        try:
            if pipe.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
                raise RuntimeError("cannot start the screenshot encoder")
            src.emit("push-buffer", buf)
            src.emit("end-of-stream")
            sample = sink.emit("try-pull-sample", SNAP_TIMEOUT_S * Gst.SECOND)
            if sample is None:
                raise RuntimeError("the screenshot encoder gave no picture")
            out = sample.get_buffer()
            ok, info = out.map(Gst.MapFlags.READ)
            if not ok:
                raise RuntimeError("cannot read the screenshot")
            try:
                data = bytes(info.data)
            finally:
                out.unmap(info)
        finally:
            pipe.set_state(Gst.State.NULL)
        return w, h, data


def closed(reason):
    event({"type": "closed", "reason": reason})
    os._exit(0)


def die_with_parent():
    """End with ai-space even while waiting on the portal's dialog, when stdin is not yet watched."""
    try:
        import ctypes
        import signal

        ctypes.CDLL("libc.so.6", use_errno=True).prctl(1, signal.SIGTERM)  # PR_SET_PDEATHSIG
    except OSError:
        pass


def main():
    die_with_parent()
    ap = argparse.ArgumentParser()
    ap.add_argument("--token-file", required=True)
    ap.add_argument("--mode", choices=("video", "pictures"), default="video")
    ap.add_argument("--encoder", default="")
    ap.add_argument("--max-width", type=int, default=1920)
    ap.add_argument("--pictures-max-width", type=int, default=0)
    ap.add_argument("--fps", type=int, default=30)
    ap.add_argument("--bitrate", type=int, default=8000, help="kbit/s")
    ap.add_argument("--view-only", action="store_true")
    # auto: the portal on Wayland, else X11; mutter: the virtual screen (SPACE_DESKTOP_VIRTUAL).
    ap.add_argument("--source", choices=("auto", "mutter"), default="auto")
    a = ap.parse_args()

    Gst.init(None)
    loop = GLib.MainLoop()
    portal = None
    xtest = None
    box = (0, 0)
    wayland = os.environ.get("XDG_SESSION_TYPE") == "wayland" or os.environ.get("WAYLAND_DISPLAY") or not os.environ.get("DISPLAY")

    if a.source == "mutter":
        portal = Mutter(loop)
        node = portal.open()
        size = portal.size or (1920, 1080)
        # The user's own PipeWire, by node id: Mutter hands out no fd.
        source = f"pipewiresrc path={node} do-timestamp=true always-copy=true"
    elif wayland:
        portal = Portal(loop)
        fd = portal.open(a.token_file, a.view_only)
        size = portal.size or (1920, 1080)
        source = f"pipewiresrc fd={fd} path={portal.node} do-timestamp=true always-copy=true"
    else:
        root = Gst.ElementFactory.make("ximagesrc")
        if root is None:
            fail("ximagesrc is missing (gstreamer1.0-plugins-good)")
        size = x11_size(source_size(root), os.environ)
        source = "ximagesrc use-damage=false show-pointer=true"
        seen = screen_box()
        if seen and (seen[0] + seen[2] > size[0] or seen[1] + seen[3] > size[1]):
            seen = None  # not within the screen the operator or the server told
        box = seen or (0, 0, *size)
        if box[2:] != tuple(size):
            size = box[2:]
            source += f" startx={box[0]} starty={box[1]} endx={box[0] + box[2] - 1} endy={box[1] + box[3] - 1}"
        if not a.view_only:
            try:
                xtest = X11Input(box)
                # XTEST keeps a key down after the process that pressed it: let go on every way out.
                atexit.register(xtest.close)
            except OSError as e:
                print(f"view only: {e}", file=sys.stderr, flush=True)

    encoder = a.encoder if a.encoder and Gst.ElementFactory.find(a.encoder) else ""
    width, height = scaled(size, a.max_width)
    pictures = scaled((width, height), a.pictures_max_width) if 0 < a.pictures_max_width < width else None
    try:
        pipe = Gst.parse_launch(pipeline_text(source, width, height, encoder, a.fps, a.bitrate, pictures))
    except GLib.Error as e:
        fail(f"cannot build the pipeline: {e.message}")

    def on_sample(sink, branch):
        sample = sink.emit("pull-sample")
        if sample is None:
            return Gst.FlowReturn.EOS
        buf = sample.get_buffer()
        ok, info = buf.map(Gst.MapFlags.READ)
        if not ok:
            return Gst.FlowReturn.OK
        try:
            key = branch == 2 or not buf.has_flags(Gst.BufferFlags.DELTA_UNIT)
            head = struct.pack(">BBd", branch, 1 if key else 0, time.time() * 1000)
            record(1, head + bytes(info.data))
        finally:
            buf.unmap(info)
        return Gst.FlowReturn.OK

    vsink, psink = pipe.get_by_name("vsink"), pipe.get_by_name("psink")
    # Before the pipeline plays, so the first frame is already there for a snap.
    snapper = Snapper(pipe.get_by_name("hold").get_static_pad("sink"))
    resender = Resender(pipe, snapper)
    video_pace, pictures_pace = Pace(a.fps), Pace(min(5, a.fps))
    if vsink:
        limit_rate(pipe.get_by_name("vrate"), video_pace, resender.look)
    limit_rate(pipe.get_by_name("prate"), pictures_pace, resender.look)

    def set_fps(n):
        n = max(1, min(int(n), 120))
        video_pace.set_fps(n)
        pictures_pace.set_fps(min(5, n))
        resender.look()

    def keyframe():
        # The encoder makes one of the next frame it gets, which on a screen at rest is the newest one again.
        force_keyframe(pipe)
        video_pace.want = True
        resender.look()

    if vsink:
        vsink.connect("new-sample", on_sample, 1)
    psink.connect("new-sample", on_sample, 2)

    def set_mode(mode):
        video = mode == "video" and vsink is not None
        if vsink:
            pipe.get_by_name("vvalve").set_property("drop", not video)
        pipe.get_by_name("pvalve").set_property("drop", video)
        resender.pace = video_pace if video else pictures_pace
        if video:
            keyframe()
        else:
            pictures_pace.want = True
            resender.look()
        return "video" if video else "pictures"

    def on_bus(_bus, msg):
        if msg.type == Gst.MessageType.ERROR:
            err, dbg = msg.parse_error()
            fail(f"capture failed: {err.message}")
        elif msg.type == Gst.MessageType.EOS:
            closed("the screen stream ended")
        return True

    bus = pipe.get_bus()
    bus.add_signal_watch()
    bus.connect("message", on_bus)

    mode = set_mode(a.mode)
    if pipe.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
        fail("cannot start the capture pipeline")

    ax_ok = linux_ax.available()
    x11 = portal is None

    def ax_screen():
        # AT-SPI's screen coordinates are the X root window's, of which ximagesrc captures `box`. On Wayland
        # (the portal, the virtual screen) they are not the stream's (often window-relative or zero), so
        # no node gets a box there.
        size = snapper.size() if x11 else None
        return (box[0], box[1], size[0], size[1]) if size else None

    ax = linux_ax.AxService(linux_ax.AtspiAdapter if ax_ok else None, event, view_only=a.view_only, screen=ax_screen)

    target = portal or xtest
    inp = Input(target, a.view_only) if target else None
    event({"type": "ready", "ax": ax_ok, "snap": True, "watchInput": False, "targetedInput": False, "mode": mode, "width": width, "height": height, "encoder": encoder or None, "modes": (["video"] if vsink else []) + ["pictures"], "input": bool(inp and not inp.view_only), "source": "virtual" if a.source == "mutter" else "portal" if portal else "x11", "sourceWidth": int(size[0]), "sourceHeight": int(size[1])})

    hold = pipe.get_by_name("hold")
    pending = b""

    def on_stdin(_ch, cond):
        nonlocal pending, mode
        if cond & (GLib.IOCondition.HUP | GLib.IOCondition.ERR):
            data = b""
        else:
            data = os.read(0, 65536)
        if not data:
            quit_all()
            return False
        pending += data
        while b"\n" in pending:
            line, pending = pending.split(b"\n", 1)
            try:
                m = json.loads(line)
            except ValueError:
                continue
            t = m.get("type")
            if t == "hold":
                hold.set_property("drop", True)
            elif t == "go":
                hold.set_property("drop", False)
                resender.look()
            elif t == "keyframe":
                keyframe()
            elif t == "fps":
                try:
                    set_fps(m.get("fps", 0))
                except (TypeError, ValueError):
                    pass
            elif t == "bitrate":
                try:
                    set_bitrate(pipe, encoder, m.get("kbps", 0))
                except (TypeError, ValueError):
                    pass
            elif t == "mode":
                mode = set_mode(m.get("mode"))
                event({"type": "mode", "mode": mode})
            elif t == "snap":
                snapper.request(m)
            elif t == "ax":
                ax.handle(m)
            elif t == "watchInput":
                pass  # `ready` said watchInput: false (the docstring says why)
            elif t == "post":
                pass  # `ready` said targetedInput: false: never the session's pointer instead
            elif t == "quit":
                quit_all()
                return False
            elif inp:
                try:
                    inp.handle(m)
                except (GLib.Error, ValueError, TypeError):
                    pass
        return True

    def quit_all():
        ax.stop()
        pipe.set_state(Gst.State.NULL)
        if portal:
            portal.close()
        loop.quit()

    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, quit_all)
    GLib.io_add_watch(GLib.IOChannel.unix_new(0), GLib.PRIORITY_DEFAULT, GLib.IOCondition.IN | GLib.IOCondition.HUP | GLib.IOCondition.ERR, on_stdin)
    loop.run()


if __name__ == "__main__":
    try:
        main()
    except BrokenPipeError:
        os._exit(0)
    except KeyboardInterrupt:
        os._exit(0)
