#!/usr/bin/env python3
"""Pseudo-terminal wrapper, preferred to Bun.Terminal, which gives no controlling terminal.

Runs the command given on the command line inside a new PTY. stdin carries
frames: one byte kind, four bytes big-endian length, payload. Kind 0 is
keystrokes for the PTY, kind 1 is a resize (two big-endian uint16: cols,
rows). stdout is the raw PTY output.

Input the command does not take yet waits here, in order, and is written when
the PTY has room, so its output is read all the while: a program that echoes a
long paste must get its echo read before it takes more. Resizes do not wait,
nor does a key that the terminal turns into a signal (Ctrl-C): it is sent at
once and drops the input still waiting, as the kernel does with its own. When
MAX_PENDING waits already, further input is refused with a bell.

When stdin closes the child gets SIGHUP,
then SIGKILL two seconds later if it is still there. The exit status is the
child's (128 + signal when it was killed).
"""
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios
import time


MAX_PENDING = 8 * 1024 * 1024
# "Send this signal to the terminal's foreground process group", from the PTY's master side.
TIOCSIG = 0x2000745F if sys.platform == "darwin" else 0x40045436


def env_int(name, default):
    try:
        return max(1, min(1000, int(os.environ.get(name, "") or default)))
    except ValueError:
        return default


cols = env_int("PTY_COLS", 80)
rows = env_int("PTY_ROWS", 24)
cmd = sys.argv[1:]
if not cmd:
    sys.stderr.write("usage: pty_helper.py <command> [args...]\n")
    sys.exit(2)

pid, fd = pty.fork()
if pid == 0:
    # Python ignores these two at its start, and a command keeps what is ignored: `yes | head -1` would
    # print "Broken pipe" instead of ending.
    signal.signal(signal.SIGPIPE, signal.SIG_DFL)
    signal.signal(signal.SIGXFSZ, signal.SIG_DFL)
    try:
        os.execvp(cmd[0], cmd)
    except OSError as e:
        sys.stderr.write("exec %s failed: %s\n" % (cmd[0], e))
        os._exit(127)


def set_size(c, r):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
        os.kill(pid, signal.SIGWINCH)
    except OSError:
        pass


def write_all(target, data):
    while data:
        try:
            n = os.write(target, data)
        except BlockingIOError:
            select.select([], [target], [])
            continue
        except OSError:
            return
        data = data[n:]


pending = bytearray()


def write_pending():
    """Hand the PTY what it takes now; the rest waits for select to say there is room."""
    if not pending:
        return
    try:
        n = os.write(fd, bytes(pending[:65536]))
    except (BlockingIOError, InterruptedError):
        return
    except OSError:
        n = len(pending)  # the command's side is closed: nobody will read it
    del pending[:n]


def signal_of(key):
    """The signal the terminal makes of a key now, or None: a program in raw mode gets the byte."""
    try:
        attrs = termios.tcgetattr(fd)
    except termios.error:
        return None
    if key in (b"", b"\0", b"\xff") or not attrs[3] & termios.ISIG:
        return None
    chars = attrs[6]
    if key == chars[termios.VINTR]:
        return signal.SIGINT
    if key == chars[termios.VQUIT]:
        return signal.SIGQUIT
    if key == chars[termios.VSUSP]:
        return signal.SIGTSTP
    return None


def keystrokes(data):
    if len(pending) + len(data) > MAX_PENDING:
        # A signal still gets through: it empties the queue below.
        if signal_of(data[:1]) is None:
            write_all(1, b"\a")
            return
    write_pending()
    if pending or not select.select([], [fd], [], 0)[1]:
        sig = signal_of(data[:1])
        if sig is not None:
            try:
                fcntl.ioctl(fd, TIOCSIG, int(sig))
                pending.clear()
                data = data[1:]
            except OSError:
                pass
    pending.extend(data)
    write_pending()


set_size(cols, rows)
os.set_blocking(fd, False)
buf = b""
stdin_open = True
hangup_at = None
exit_status = None

while True:
    if hangup_at is not None:
        done, status = os.waitpid(pid, os.WNOHANG)
        if done:
            exit_status = status
            break
        if time.monotonic() - hangup_at > 2.0:
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass
            hangup_at = time.monotonic() + 60  # do not kill twice
    watch = [fd] + ([0] if stdin_open else [])
    try:
        ready, writable, _ = select.select(watch, [fd] if pending else [], [], 0.2 if hangup_at is not None else None)
    except InterruptedError:
        continue
    if writable:
        write_pending()
    if 0 in ready:
        try:
            chunk = os.read(0, 65536)
        except OSError:
            chunk = b""
        if not chunk:
            stdin_open = False
            pending.clear()
            hangup_at = time.monotonic()
            try:
                os.kill(pid, signal.SIGHUP)
            except OSError:
                pass
        else:
            buf += chunk
            while len(buf) >= 5:
                kind = buf[0]
                n = struct.unpack(">I", buf[1:5])[0]
                if len(buf) < 5 + n:
                    break
                payload = buf[5:5 + n]
                buf = buf[5 + n:]
                if kind == 0:
                    keystrokes(payload)
                elif kind == 1 and n >= 4:
                    c, r = struct.unpack(">HH", payload[:4])
                    set_size(c, r)
    if fd in ready:
        try:
            data = os.read(fd, 65536)
        except (BlockingIOError, InterruptedError):
            continue
        except OSError:
            data = b""
        if not data:
            break
        write_all(1, data)

if exit_status is None:
    _, exit_status = os.waitpid(pid, 0)
if os.WIFEXITED(exit_status):
    code = os.WEXITSTATUS(exit_status)
else:
    code = 128 + os.WTERMSIG(exit_status)
sys.exit(code)
