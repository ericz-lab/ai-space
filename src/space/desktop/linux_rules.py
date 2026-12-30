"""
The Linux helper's decisions that need neither GStreamer nor D-Bus (linux_helper.py), so that they are
tested wherever there is a Python (linux-rules.test.ts).
"""

import glob
import os
import time

# A frame that came too soon is sent once the screen has rested this much longer than the gap: while it
# moves, a newer one is on its way and is the better picture.
REST_S = 0.05


class Pace:
    """One encoder's frames: at most one per 1/fps, and never without the newest one for good.

    The capture sends a frame only when the screen changes, so a frame that is dropped (it came too soon,
    the viewer was behind, the other mode was on) may be the last for a long time. `take` answers whether a
    frame that arrived goes to the encoder; `wait` when the newest one captured has to be sent again. A
    frame is told by its timestamp."""

    def __init__(self, fps, now=time.monotonic):
        self.now = now
        self.last = float("-inf")
        self.shown = None
        # The next frame goes whatever the gap, and the newest one again though it was shown: a keyframe was
        # asked for, or this encoder's mode was just turned on.
        self.want = False
        self.set_fps(fps)

    def set_fps(self, fps):
        self.gap = 1.0 / max(fps, 1)

    def take(self, frame):
        now = self.now()
        if not self.want and now - self.last < self.gap * 0.9:
            return False
        self.last, self.shown, self.want = now, frame, False
        return True

    def wait(self, newest):
        """Seconds until `newest` has to be sent again (0: now); None when it was, or there is none."""
        if newest is None:
            return None
        if self.want:
            return 0.0
        if newest == self.shown:
            return None
        return max(0.0, self.last + self.gap + min(self.gap / 2, REST_S) - self.now())


class CapsLock:
    """The machine's Caps Lock, whose key only toggles it, set to a state (the viewer's `caps`).

    `read` answers whether it is on, or None when that cannot be told: then it is taken to be as this
    session left it, off at the start. `tap` presses and releases the key."""

    def __init__(self, read, tap):
        self.read, self.tap = read, tap
        self.known = None

    def set(self, on):
        if on == self.known:
            return
        now = self.read()
        if (self.known or False) != on if now is None else now != on:
            self.tap()
        self.known = on

    def toggled(self):
        """A viewer without `caps` pressed the key: what it is now has to be read again, or followed."""
        now = self.read()
        self.known = not (self.known or False) if now is None else None


def caps_led(root="/sys/class/leds"):
    """Whether the Caps Lock light of a keyboard on this machine is on (the compositor keeps it so); None without one."""
    lights = glob.glob(os.path.join(root, "*::capslock", "brightness"))
    seen = []
    for path in lights:
        try:
            with open(path) as f:
                seen.append(int(f.read().strip()) > 0)
        except (OSError, ValueError):
            pass
    return any(seen) if seen else None


def x11_size(asked, env):
    """The X11 screen's size: what the operator wrote, else what the X server says (`asked`), else 1920x1080."""
    out = []
    for name, said in zip(("SPACE_DESKTOP_X11_WIDTH", "SPACE_DESKTOP_X11_HEIGHT"), asked or (1920, 1080)):
        try:
            wrote = int(env.get(name) or 0)
        except ValueError:
            wrote = 0
        out.append(wrote if wrote > 0 else said)
    return tuple(out)
