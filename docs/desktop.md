# Desktop: another machine's screen in the panel

Status: rollout steps 1 to 4 are implemented (`src/space/desktop/`, `src/web/Desktop.tsx`). The Linux host was verified against a live GNOME on Wayland screen on 2026-12-07, both from its own panel and through a peer connection over the [mesh](mesh.md): the locked screen unlocked on connect, 1920x1200 video at about 25 fps, and the screen locked again at the end. The macOS host (`macos_helper.swift`, `macos.ts`) and the new viewer were verified together live on 2026-12-07: a Mac's own screen in the panel of a Server started from a terminal (with the terminal's grants, not a LaunchAgent's `bun`): VideoToolbox video and pictures, the scales, quality changes, view only, and input into a scratch window (pointer position exact, click, double and right click, keys with modifiers, ⌘A, wheel direction, a typed paste with a line end and Chinese); and the Linux host from that viewer through a peer connection over the mesh (unlocked on connect, locked again after Disconnect and by "lock and disconnect", the bitrate adapting up to the preset's ceiling). X11 input, Windows and a direct path that goes around the hub are proposed. Off by default. It builds on the [terminal](terminal.md) (same shape, same trust rules) and, for speed across machines, on the [mesh](mesh.md).

## Problem

The terminal gives the operator a shell on any machine the panel knows. Some work needs the screen: a dialog a GUI program shows, a browser that is signed in on that machine, a setting with no command line, an app being tested on the machine that runs it. Today that means a separate remote-desktop product per machine, each with its own account, its own relay and its own idea of who may connect.

The space already has what such a product needs around the screen: one login in front of every machine, a machine picker, a way to reach a peer, and a pattern for opening a live socket to a machine safely. What is missing is the screen itself, sent well enough to use from the other side of an ocean.

## Decision: a video stream, not VNC

Remote desktops send the screen in one of three ways:

| | Changed pixels (VNC/RFB) | Drawing commands (RDP, NX) | Video (H.264 and later codecs) |
| --- | --- | --- | --- |
| Examples | VNC, macOS Screen Sharing (classic) | Windows Remote Desktop, xrdp, NoMachine | Chrome Remote Desktop, RustDesk, Parsec, Moonlight, Selkies |
| Bandwidth when the screen moves (scrolling, video) | high, and it grows with motion | medium | **bounded**: the encoder holds the bitrate it is given |
| Far links (130 ms) | poor | fair | **good** |
| In a browser | noVNC | needs a gateway (guacd) | **WebCodecs decodes H.264 natively** |
| What the machine must do | run a VNC server | run an RDP server | capture and encode |

The machines of a space are far apart (a hub may sit on another continent from its operator), and the path between them can be the connection channel, a TCP path through the hub on which one stream moves at most 16 chunks of 32 KiB per round trip (512 KiB: about 1.6 MiB/s at 300 ms) and shares the link with every other stream ([channel limits](app-packages.md#channel-limits)). Only a stream whose rate the sender controls fits that. So the machine encodes its screen as H.264, sends it on the panel's WebSocket, and the viewer decodes it with the browser's own decoder.

This is the shape others have arrived at: [Selkies](https://docs.linuxserver.io/selkies/developer-guide/protocol/) (one WebSocket, binary H.264 frames and text control, WebCodecs, frame acknowledgements) and [Helix](https://blog.helix.ml/p/we-mass-deployed-15-year-old-screen) (GStreamer, WebSocket, WebCodecs). Their two lessons are built in below: **a stream over TCP must be paced by acknowledgements**, or frames queue in the socket and the picture falls seconds behind; and **on a slow, far path, still pictures (JPEG) beat video**.

Not WebRTC: every path between the operator and a machine passes through the hub, over TCP, so a UDP media path buys nothing until the mesh gives a direct one; it would also need ICE and a TURN relay, the separate network this design avoids. Not RustDesk, Sunshine or gnome-remote-desktop as the host: none has a viewer the panel can embed or fits its login and relay.

## Shape

**ai-space is both ends.** On the machine being viewed (the *host*), ai-space captures the screen, encodes it, and injects the viewer's mouse and keyboard. In the panel (the *viewer*: the web panel or the desktop client), it decodes and draws the stream and sends input and acknowledgements back. Every machine that runs ai-space and turns the desktop on can be viewed; any panel can view it.

```
viewer (panel)                                      host (a machine running ai-space)
  canvas ◄─ VideoDecoder / ImageDecoder ◄─┐          ┌── ai-space ◄── frames ◄── host helper
  pointer, keys, acks ────────────────────┼══ ws ═══ ┤       (paces by acks)        capture → valve → encoder
                                          │          └──► input, hold/go ──────────► input injection
                         one WebSocket, binary frames down, JSON text up
```

The **host helper** is one process per session that owns everything touching the OS: the capture, the encoder, and input injection. One process, because on Wayland the screen and the input belong to the same portal session and the PipeWire stream lives in the process that opened it. ai-space starts it, reads frames from its stdout, writes input and pacing to its stdin, and kills it with the session.

| Host | Helper | Capture | Encoders | Input |
| --- | --- | --- | --- | --- |
| Linux, Wayland (first) | `linux_helper.py` (the system Python with PyGObject and GStreamer) | `xdg-desktop-portal` RemoteDesktop + ScreenCast, `pipewiresrc` | `vah264enc`, `x264enc`, `openh264enc`; `jpegenc` | the same portal session (`NotifyPointerMotionAbsolute`, `NotifyKeyboardKeycode`) |
| Linux, X11 | the same helper | `ximagesrc` | the same | view-only today (XTest input planned) |
| macOS (second) | `macos_helper.swift`, one Swift file compiled by the Xcode Command Line Tools' `swiftc` on first use (below) | ScreenCaptureKit (`SCStream` of the main display, cursor drawn in) | VideoToolbox (H.264 constrained baseline, low-latency rate control, bitrate changed on the running session); JPEG through ImageIO | `CGEvent` at the HID tap; typed text as Unicode key events |
| Windows (later) | a helper started in the user's session | `ddagrab` | Media Foundation, NVENC, QSV, x264 | `SendInput` |

**The macOS helper is built, not shipped.** The Server archive carries source only, so the first probe compiles `macos_helper.swift` with `swiftc -O -swift-version 5` into `<workspace>/run/desktop/macos-helper-<first 16 hex of the source's SHA-256>` (an atomic rename; concurrent callers share one build; a binary of an older source is removed). A Mac without the Command Line Tools reads "the Swift compiler (xcode-select --install)" in the status. The helper's `--probe` answers the permission preflights and the main display without a prompt; `--test-pattern` replaces the screen with synthetic frames through the same encoders and controls, which is what `macos.test.ts` drives. ScreenCaptureKit sends a frame only when the screen changes; while held the newest one is kept, not encoded, and sent on `go`, and a keyframe request or a mode change re-encodes the screen as it is, so a still screen answers them at once.

Between viewer and host the socket takes the paths everything else across machines takes: local (the viewer's panel is the host's own), or through the hub over the connection channel ([Across machines](#across-machines)). Directly over the mesh comes later.

Rules, the terminal's where they apply:

- **The viewer chooses nothing about the host.** Which screen, which encoder, the maximum size and rate come from the host's configuration. The viewer sends input (a paste is typed as keys), acknowledgements, a request for a keyframe, a choice between video and pictures, a quality preset that picks a point under the host's limits, and a request to lock the screen. Nothing else.
- **Off unless turned on**, per machine (`SPACE_DESKTOP_ENABLED=1`). A machine that does not turn it on has no routes and reads "off" in the picker; a peer that leaves it off is not offered to the hub.
- **The host runs in the user's graphical session.** Capture and input need the session the person sees: on Linux a `systemd --user` service with the session bus (how the Local edition already runs), on macOS a LaunchAgent, on Windows a process in the user's session, never a system service. A host started elsewhere says so in the picker.
- **The operating system's permission is the operator's, given at the machine.** Wayland's portal shows its dialog on the machine the first time; macOS asks for Screen Recording and Accessibility. It can never be granted from a browser, and a session that needs it says what to do ([Permissions](#permissions)).
- **No new public port and no new relay.** The stream travels on the WebSocket the panel already uses.
- **Be honest.** The viewer shows the path, the mode, the frame rate, the bitrate and the delay it actually gets, and a session that ends says why.

## The stream

### Two modes

- **Video**: H.264, constrained baseline, no B-frames, one IDR at the start and then only on request. SPS and PPS before every IDR. The SPS carries `bitstream_restriction` with `max_num_reorder_frames=0`: without it a browser's decoder holds several frames before showing the first (measured elsewhere: 267 ms of decode delay down to 2.5 ms).
- **Pictures**: JPEG, each frame whole, at a few frames per second. Bigger per frame than video's P-frames but never needs a keyframe, never accumulates errors, and needs no encoder install. It is the mode for a host without an H.264 encoder, and the viewer's switch for a slow, far path.

Sessions start in video when the host offers it, switch immediately to pictures if the browser lacks WebCodecs, and on peer/channel paths auto-switch once to pictures after five consecutive stats ticks above 150 ms. It never switches back to video by itself (Helix found automatic switching flaps); the operator can.

### Pacing

The host numbers every frame. The viewer acknowledges each one when it has decoded it, with its number and the bytes it received. The host keeps the bytes sent and not yet acknowledged under a budget, **one second of the session's target bitrate**, and never under 128 KB so a keyframe fits:

- While the budget is used up, ai-space tells the helper `hold`: the helper's `valve` before the encoder drops capture frames, so nothing is encoded that cannot be sent, and the reference chain stays whole (a dropped frame was never encoded).
- When acknowledgements free the budget, `go`. On a damage-driven capture (PipeWire sends a frame only when the screen changes) a still screen sends nothing at all.
- The round trip of the acknowledgements is the path's delay, shown in the viewer.

This works through the hub: the queue that matters is wherever the bytes are (the hub's bridge, the channel's credit), and only the far end's acknowledgement sees it. The host's own socket buffer is not consulted.

### Bitrate

The first version fixed the channel path at 1280 pixels and 1 Mbit/s. That was wrong for a channel that runs over a LAN, and there was no way to ask for more or less. Now the viewer picks a **quality preset** when it opens the session, the host's configuration caps it, and the bitrate **adapts** while the session runs.

The preset sets the picture's width, the frame rate, the ceiling and the starting bitrate (`rate.ts`, `plan`), with `SPACE_DESKTOP_MAX_WIDTH`, `SPACE_DESKTOP_FPS` and `SPACE_DESKTOP_BITRATE` as the host's limits:

| Preset | Width | Frame rate | Ceiling | Start, local | Start, channel |
| --- | --- | --- | --- | --- | --- |
| `auto` (absent or unknown) | the host's, at most 1920 | the host's | the host's bitrate | the ceiling | the ceiling, at most 1.5 Mbit/s |
| `sharp` | the host's | the host's | the host's bitrate | the ceiling | the ceiling, at most 3 Mbit/s |
| `balanced` | at most 1600 | the host's | at most 3 Mbit/s | at most 1.5 Mbit/s | at most 1.5 Mbit/s |
| `smooth` | at most 1280 | at most 20 | at most 1.2 Mbit/s | at most 800 kbit/s | at most 800 kbit/s |

The channel starts lower than its ceiling because it may cross an ocean: a 1080p keyframe is 200 to 500 KB, one to two seconds at 1 to 2 Mbit/s; the adaptation finds the rest. The width is fixed for the session (a new size needs a new pipeline); the bitrate is not.

**Adaptation** (`rateStep`), once a second on the stats tick, in video only:

- **Down** to 70% (never under 300 kbit/s) when the helper was held for more than a quarter of the last second, or the smoothed acknowledgement delay is above both 400 ms and three times the lowest delay this session has seen (the path's own delay with nothing queued, so a far path is not mistaken for a full one).
- **Up** by 25%, to the ceiling at most, after four seconds in a row without any hold.
- At most one step every two seconds. The budget follows the target. The helper is told `bitrate` only when the target changes, and every encoder changes it while running (`x264enc` and `vah264enc` in kbit/s, `openh264enc` in bit/s) without a new keyframe.

### Keyframes

Only on request: when a session starts, when the viewer's decoder reports an error or drops a frame, when the mode changes. Never on a timer, since every keyframe is a second of stall on the channel.

### The cursor

Drawn into the picture by the capture (the portal's embedded cursor mode, `ximagesrc show-pointer`). The viewer draws no pointer of its own, which would lag behind as a second one.

## The viewer

The panel's Remote Desktop window (and the desktop client, which shows the same page), laid out as RustDesk lays out its own: a home of machines, then a session in which the picture owns the window. `src/web/Desktop.tsx` holds the data, the requests and the player; `DesktopViews.tsx` draws (props only: `DesktopHome`, `DesktopSession`, `DesktopToolbar`); `desktop-rules.ts` holds what needs no DOM (a machine's state, end reasons in words, the merged recent list, the ⌘ mapping, the picture's size, the remembered choices) with its tests; `desktop-player.ts` decodes, draws and sends input without React.

- **Home.** A card per machine, this one first: the system's glyph (from the status's `platform`), the name, where it is (this machine; on the mesh directly or relayed; through the hub, from the machine's `link`), and its state with a coloured dot: ready; locked and unlocked on connect (`locked` and `unlock`); locked with the line to set (`SPACE_DESKTOP_UNLOCK=1`), still connectable since the host answers `screen locked`; off, with a disclosure showing `SPACE_DESKTOP_ENABLED=1` to copy (on Linux also the optional `SPACE_DESKTOP_UNLOCK=1`; on a Mac the two grants to `bun` and the Swift compiler) and the `missing` list; a system with no desktop host yet (`supported: false`; from an older host without the field, its probe's `no desktop host for …` line), said plainly; offline. Connect is one button (the whole card also connects); a card's options hold the quality (when the host lists `qualities`) and view only. Each peer that is on and up is asked for its own status (`GET /api/peers/<peer>/desktop`) for its system, lock state, passphrase and recent rows; a peer that does not answer just says less. Below, the six most recent sessions of every machine, with when, how long and why they ended in words; a row connects again. An empty state says in two lines how to turn a machine on.
- **Session.** A dark stage with the canvas centred. Scale: fit the window and never enlarge past 1:1 (the default), fill the window, or original size (1:1 in CSS pixels, the stage scrolls). The canvas's CSS box is always the drawn picture (no `object-fit`), so pointer fractions read from its bounding rect are right in every scale. A floating pill at the top: the machine with a status dot and the delay; Display (scale, quality, video or pictures, connection info); Keyboard (Ctrl+Alt+Del, Super, Alt+Tab, Esc, Print Screen, Ctrl+Shift+Esc; "⌘ as Ctrl", offered to a Mac viewer of a host that is not a Mac and on by default, which sends the Command keys as the Control keys and lets every key go when ⌘ is released, since a Mac browser sends no keyup for a key released while ⌘ is down; paste clipboard text, which the host types, at most 2000 characters); view only (the viewer stops sending input); lock and disconnect (`{ type: "lock" }`, offered only where the host says `lockable`: Linux; a host without the field, when it runs Linux); fullscreen; collapse to a handle; Disconnect. In fullscreen the pill steps aside after 2 s without the pointer near the top. Changing the quality opens a new session with it and keeps the last picture with a "Reconnecting…" badge until the new one draws. Connecting, closed (the reason in words, Reconnect and Back) and the passphrase are centred cards, one at a time. While input is on the local cursor is a small ring (the host draws its pointer into the picture), and a hint asks for a click when the canvas lacks the keyboard. The automatic switch to pictures on a slow path shows as a passing chip.
- **Remembered** per machine in `localStorage` (`desktop-prefs`): quality, view only, scale, ⌘ as Ctrl, connection info.
- **Decoding**: video with `VideoDecoder`, `optimizeForLatency: true`, Annex B (no `description`), the codec string read from the stream's SPS; pictures with `createImageBitmap`. Frames are drawn to a canvas as they come, never queued: a decoder that falls behind drops to the next keyframe and asks for one. WebCodecs needs a secure context, which every way the panel is served is (HTTPS, or localhost); a browser without it (Firefox on Android, Safari before 16.4) gets pictures.
- **Input**: pointer events on the canvas, positions as fractions of the picture (0 to 1); the wheel; keys while the canvas has focus, as DOM `code` and `key`; keys held are let go when the canvas loses focus. In fullscreen, `navigator.keyboard.lock()` (Chromium) also takes Escape, Ctrl+W, Alt+Tab; elsewhere those stay the browser's and the Keyboard menu sends them. While the canvas has focus every key goes to the machine; Escape closes a menu only when the menu has the focus.
- The page keeps the panel's language and theme; its footer says that nothing is recorded.
- **Review.** `bun run preview:desktop` serves the same components over fixtures (`desktop-preview.tsx`, `desktop-preview-fixtures.ts`): every home and session state by `?state=`, `theme=`, `lang=`.

- **What the host offers it**: the quality presets (`qualities` in the status, chosen when a session opens), pasting text as typing (`text`), locking the host's screen (`lock`), and the screen's lock state and whether this host unlocks (`locked`, `unlock` in the status), so the viewer can say before opening whether a locked screen will be unlocked or the session refused.

Later: touch as a trackpad on a phone, the terminal's key row, clipboard both ways, native decoding in the phone apps.

## The socket

Opening a session is the terminal's two steps ([terminal.md](terminal.md#opening-a-session)): `POST /api/desktop/sessions` (same-origin, passphrase, cap) with an optional body `{ "quality": "auto" | "sharp" | "balanced" | "smooth" }` answers `{ id, ticket, expiresIn, modes, quality }`, and `GET /api/desktop/ws?ticket=…` upgrades, the ticket redeemed once within 30 seconds. Between the upgrade and the helper's start the host reads its screen lock ([A locked screen](#a-locked-screen)).

| Direction | Frame | Content |
| --- | --- | --- |
| host → viewer | binary | 1 byte kind (`1` H.264 access unit, `2` JPEG), 1 byte flags (bit 0 keyframe), 4 bytes frame number, 8 bytes capture time in host milliseconds (float64), then the payload; big-endian |
| host → viewer | text | `ready` (mode, modes, width, height, encoder, input, idle limit, `quality`, `path` local or channel, `unlocked`: this session unlocked the screen), `stats` (fps, kbps sent, delay, held fraction, `targetKbps`), `mode` (after a change), `pong`, `closed` (reason), `error` |
| viewer → host | text | `ack` (frame number, bytes), `keyframe`, `mode` (video or pictures), `pointer` (x, y, buttons), `wheel` (dx, dy), `key` (code, key, down), `text` (a paste, typed), `lock` (lock the host's screen and end the session), `ping` |

`text` carries at most 2000 characters; line ends become Enter, tabs Tab, and every other control character is dropped. On Linux Wayland each remaining character is typed by its keysym, which the compositor maps onto the session's own keyboard layout (a character the layout has no key for may not arrive); on macOS characters are injected directly as Unicode `CGEvent` key events. It counts as input for the idle limit. `text` and `lock` are ignored on a view-only host.

The reasons a session ends with include `screen locked` (refused: the screen is locked and unlocking is off), `screen locked: unlock failed`, `locked by the viewer`, `closed`, `idle`, `killed`, `shutdown`, and the helper's own (`helper: …`).

A frame over 1 MB (1 MiB) is refused, as on every socket of the panel.

A session ends when the viewer leaves, no input has come for `SPACE_DESKTOP_IDLE` (default 30 minutes; watching is not input, so a forgotten tab does not keep a screen open all night), the helper exits (the screen locked, the portal session closed, the display went away) with its reason, the operator ends it, or ai-space stops.

### Between ai-space and the helper

The helper's stdout carries records of 1 byte kind, 4 bytes length, payload: a frame (its branch, flags, capture time and data; ai-space numbers it) or a JSON event (`ready`, `mode`, `error`, `closed`; Wayland restore tokens are written directly to `--token-file`). Its stdin carries JSON lines: input events cleaned by ai-space (`pointer`, `wheel`, `key`, `text`), `mode`, `hold`, `go`, `keyframe`, `bitrate` (kbps), `quit`. ai-space never interprets a pixel.

## Permissions

- **Wayland.** The first session shows the portal's dialog on the machine ("allow remote interaction and screen sharing"); someone at the machine must answer it. The helper asks with `persist_mode` 2 and keeps the `restore_token` the portal returns in `<workspace>/data/desktop/portal-token`; the token is good once, so each session stores the new one. Later sessions open without a dialog until the operator revokes it in GNOME's settings. A locked screen refuses the screencast ([A locked screen](#a-locked-screen)). The first dialog still needs a person at the machine, unlocking or not: ai-space never answers it.
- **macOS.** Screen Recording and Accessibility are granted to the *responsible* process, the one launchd started: for the Server's LaunchAgent that is `bun` (`~/.bun/bin/bun`, or the `runtime/bun` of a release), not the compiled helper and not a terminal it was set up from; a session started from a terminal uses the terminal's grants. Only the owner grants them, at the machine, in System Settings → Privacy & Security → Screen & System Audio Recording and → Accessibility, and ai-space must be restarted afterwards. A program appears in those lists only after it asked, so the boot probe, when Screen Recording or Accessibility is missing, runs the helper's `--request-permissions` once (macOS shows its prompt the first time and lists `bun`); the status then says what to switch on. Without Screen Recording no session opens. Without Accessibility a session opens view only (`input: false`, `inputNeeds: "accessibility"` in the helper's `ready`). A `bun` that is replaced (an upgrade of Bun or of the release) may lose the grant. macOS 15 and later remind the person every few weeks that the program can record the screen. A locked Mac: whether ScreenCaptureKit delivers the lock screen, so that the viewer could type the password there, is not verified; unlocking (`SPACE_DESKTOP_UNLOCK`) is Linux only, and so is the viewer's lock: a Mac host says `lockable: false`, the viewer does not offer "lock and disconnect", and the host ignores a `lock` rather than end the session as locked while the screen stays open.
- **Windows.** No grant, but no reach into an elevated window, the lock screen or UAC.

## A locked screen

A machine one reaches from elsewhere is nearly always locked, and GNOME's portal refuses a screencast of a locked session (`the portal refused (code 2)`). Before the helper starts, the host reads its lock (Linux: `screen-lock.ts`, through `loginctl`):

- It finds the user's own graphical session among this uid's sessions (`loginctl list-sessions`, then `show-session`: class `user`, not remote, type `wayland` or `x11`, state `active` or `online`); `XDG_SESSION_ID` is not used, since a `systemd --user` service has none. `LockedHint` says whether it is locked. The status shows the reading (cached for five seconds); on another system it is unknown and nothing changes.
- **Unlocking off** (the default): a locked screen ends the session at once with `screen locked`, and the viewer says to unlock it at the machine.
- **Unlocking on** (`SPACE_DESKTOP_UNLOCK=1`): the host runs `loginctl unlock-session` as the same user (no root; logind allows a user to unlock their own session), waits up to five seconds for `LockedHint` to clear, then starts the helper. A failure ends the session with `screen locked: unlock failed`. The `ready` message says `unlocked: true`.
- **Locked again**: when the last open session ends after one of them unlocked the screen (for any reason: the viewer left, idle, the helper exited, ai-space stopped), the host runs `loginctl lock-session`. A ticket not yet redeemed counts as a session about to open: the viewer changing the quality asks for the new session before it closes the old one, so the screen does not lock and unlock in between; a ticket never redeemed expires within 30 seconds and its drop locks the screen then. A screen that was already unlocked when the session came, because someone is using the machine, is never locked by ai-space.
- **The viewer's lock**: `{ "type": "lock" }` locks the screen now and ends the session with `locked by the viewer`, whether or not this session unlocked it.

Why the default stays off: with unlocking on, whoever can open a session reaches the unlocked desktop without the operating system's password. On the operator's own panel that adds no power: when the terminal is on, the same person already has a shell as that user, and `loginctl unlock-session` is one command in it. It does widen who could, through the panel's sign-in or a hub's `desktop` scope, get past the lock screen, so set `SPACE_DESKTOP_PASSPHRASE` with it: the passphrase is the gate the lock screen was. While a session is open, the unlocked screen is visible to anyone in front of the machine.

## Across machines

A peer reached over a [connection](app-packages.md#connected-space-api) serves its desktop to the hub under a new peer scope, `desktop`, with the four routes the terminal has (`GET /api/peer/desktop`, `POST …/sessions`, `DELETE …/sessions/:id`, `GET …/ws`); the hub forwards the two requests and bridges the socket over the channel as a framed stream, as it bridges the terminal's. Full trust includes the scope; `terminal` does not. The acknowledgements pace the stream across the bridge without anything in the hub knowing about video.

**Later, directly over the mesh**: when the hub and the peer are both on the [mesh](mesh.md), the hub dials the peer's mesh listener with the ticket instead of going through the channel ([mesh.md](mesh.md#a-second-listener)). The hub still sits in the middle: a viewer next to the machine it watches still pays the round trip to the hub twice. Going around the hub needs the panel to reach a mesh address from the browser ([Direct open on the mesh](mesh.md#what-this-does-not-decide)).

## Configuration

In `<workspace>/.env`, per machine:

```
SPACE_DESKTOP_ENABLED=1            # off by default
# SPACE_DESKTOP_MODES=video,pictures   # what this host offers; video needs an H.264 encoder
# SPACE_DESKTOP_MAX_WIDTH=1920     # the picture is scaled down to this; every quality preset stays under it
# SPACE_DESKTOP_FPS=30             # most frames per second in video; pictures use at most 5
# SPACE_DESKTOP_BITRATE=8M         # the most video bitrate a session gets; the channel path starts lower and adapts
# SPACE_DESKTOP_VIEW_ONLY=0        # 1 = watch only: input is never injected
# SPACE_DESKTOP_PASSPHRASE=        # typed in the viewer before a session, as for the terminal
# SPACE_DESKTOP_IDLE=30m           # no input for this long ends a session; 0 = never
# SPACE_DESKTOP_MAX_SESSIONS=2     # open sessions plus unredeemed tickets
# SPACE_DESKTOP_UNLOCK=0           # 1 = a session unlocks a locked screen and the last one out locks it again (Linux);
#                                  #     set SPACE_DESKTOP_PASSPHRASE with it (#a-locked-screen)
```

A bad value is reported at boot and replaced by the default. Five wrong passphrases in a minute lock the check for a minute. At boot the host looks for its helper's requirements (on Linux: `/usr/bin/python3` with PyGObject, GStreamer, `pipewiresrc` or `ximagesrc`, and the first of `vah264enc`, `x264enc`, `openh264enc`) and reports what is missing in the status; with no H.264 encoder it offers pictures only. On macOS it builds the helper (the Swift compiler), then reads the Screen Recording and Accessibility answers.

## Trust boundary

Everything in the terminal's [trust boundary](terminal.md#trust-boundary) applies: same-origin on every request that opens or ends a session and on the upgrade, one-time tickets, off by default per machine, the optional passphrase, caps and idle, and audit without recording (one row per session in `desktop_sessions`: start, end, reason, path, mode, frames and bytes sent, the user agent; never a picture or a keystroke).

What the desktop adds:

- **A screen shows more than a shell.** Mail, chats, a password manager left open, notifications. Turn it on only where the panel's operator may see the screen.
- **Someone may be sitting at it.** A session is visible to a person at the machine. GNOME and macOS show their own sharing indicator; desktop notifications on session start and end for X11 and Windows are planned (not yet implemented). `SPACE_DESKTOP_VIEW_ONLY=1` makes a machine watch-only.
- **The OS permissions belong to the ai-space process.** On a Mac, Screen Recording and Accessibility granted to ai-space are usable by anything ai-space runs (an agent's tools, a task). That was already true of a shell under the operator's user; the permission makes it concrete (a `setup` step that explains the grants before opening the panes is planned, not yet implemented). On Wayland the restore token is a standing grant: it sits in the workspace's data directory, readable by the operator's user only.
- **Input goes where the operator's hands would.** The helper injects into the user's session, never into a lock screen or the secure desktop. A paste is typed as keys into whatever has focus, as hands would type it; the host's clipboard is never read or written.
- **Unlocking is the operator's choice, per machine.** Off by default. With `SPACE_DESKTOP_UNLOCK=1` a session unlocks a locked screen without its password and locks it again when the last session ends ([A locked screen](#a-locked-screen)); the passphrase is then the gate the lock screen was. A machine that leaves it off is never unlocked by ai-space. Any viewer allowed input can lock the screen.
- **The `desktop` scope is its own.** [peers.md](peers.md#trust-boundary) says the hub holds a shell on every peer; with this it also holds every screen whose machine enables one.

What the desktop does not do: record, screenshot, transfer files, read the clipboard, carry sound, wake a sleeping machine, answer the portal's first consent dialog, or unlock a locked screen unless the machine's operator turned that on.

## Routes

| Route | Purpose |
| --- | --- |
| `GET /api/desktop` | status (enabled, what is missing, modes, encoder, limits, view-only, passphrase set, `platform` and `supported`, whether this system has a desktop host (Linux, macOS), both given whether or not the desktop is enabled, `locked` true, false or null for unknown, `unlock`, `lockable` (the viewer's lock locks this screen: Linux), `qualities`), the machines with their `enabled` and health and, for a peer, `link` when known (`mesh-direct`, `mesh-relay` or `hub`, from the mesh status and the peer's connection: [mesh.md](mesh.md)), open sessions (with their quality), recent audit rows |
| `POST /api/desktop/sessions` | `{ quality? }` → `{ id, ticket, expiresIn, modes, quality }`; `x-desktop-passphrase` when set; same-origin. Through a peer the body is forwarded unchanged |
| `DELETE /api/desktop/sessions/:id` | end a session; same-origin |
| `GET /api/desktop/ws?ticket=` | the session's socket; same-origin, ticket redeemed once |
| `GET /api/peers/:peer/desktop`, `POST …/sessions`, `DELETE …/sessions/:id`, `GET …/ws` | the same on a peer: forwarded, the socket bridged over the channel |
| `GET /api/peer/desktop`, `POST /api/peer/desktop/sessions`, `DELETE /api/peer/desktop/sessions/:id`, `GET /api/peer/desktop/ws` | this space as a peer, under the `desktop` scope, present only while the desktop is enabled here |

## Module layout

```
src/space/desktop/   index.ts (exports), config.ts (SPACE_DESKTOP_*), helper.ts (the probe of the helper's
                     requirements on this host, start one helper, its record stream, its stdin), linux_helper.py (portal or X11,
                     GStreamer pipeline with a valve, input), macos_helper.swift (ScreenCaptureKit, VideoToolbox,
                     JPEG, CGEvent), macos.ts (compile it on first use, its probe; macos.test.ts),
                     protocol.ts (frame header, shared with the viewer),
                     service.ts (tickets, sessions, cap, idle, passphrase, pacing, the lock around a session),
                     rate.ts (quality presets, bitrate adaptation; rate.test.ts), screen-lock.ts (loginctl;
                     screen-lock.test.ts), store.ts (audit rows),
                     api.ts (routes, the hub bridge), desktop.test.ts (with a fake helper and a fake screen lock)
src/space/peers/scopes.ts   the desktop routes under the new `desktop` scope
src/web/Desktop.tsx, DesktopViews.tsx, desktop-icons.tsx, desktop-rules.ts, desktop-player.ts
                            the viewer (home, session, toolbar; rules; decoders, canvas, input, acknowledgements)
src/web/desktop-preview*.ts(x)   the viewer's local review page over fixtures (`bun run preview:desktop`)
```

## Failure modes considered

- Missing requirements: the probe's list in the status and the picker ("install gstreamer1.0-plugins-ugly for video"); pictures only without an encoder; no session at all without capture.
- The portal dialog is declined, or nobody answers it within 90 seconds: the session ends with that reason.
- The screen is locked when a session opens: refused with `screen locked`, or with unlocking on unlocked first; an unlock that does not take within five seconds ends the session with `screen locked: unlock failed`.
- The screen locks during a session: the portal ends the stream and the helper exits with its reason.
- The viewer leaves while the screen unlocks: the helper is never started, and the screen locks again.
- ai-space stops or crashes after unlocking: a stop locks the screen again; a crash (no stop) leaves it unlocked until someone locks it, the screen's own idle lock included.
- A slow path: the budget fills, the helper holds, the bitrate steps down, the delay shows it; the operator can pick `smooth` or switch to pictures.
- The viewer's decoder errs or falls behind: it asks for a keyframe and drops what it has.
- The helper crashes: the session ends with its last error line.
- ai-space restarts: helpers are sent `{"type":"quit"}` and then terminated with `proc.kill()` after 1500 ms if still running; rows left open are marked `lost` at the next boot.

## What this does not decide

- **Machines without ai-space.** The host side is part of ai-space; a machine that does not run it is reached with an ordinary remote-desktop client, outside the panel.
- **WebRTC**, revisited once the mesh gives a direct path from the viewer, where UDP's loss handling would matter.
- **A resolution ladder** (the width is fixed per session), **sound**, **the clipboard both ways** (a paste is typed; nothing is copied back), **several monitors**, **a virtual desktop on a headless machine** (a cloud hub has no screen), **the phone layout** and **native viewers**: each a later addition on the same socket.

## Rollout

1. **Wayland host, local viewer, pictures**: the portal, the restore token, input, the socket, pacing. Needs no installs.
2. **Video** on the same host: `x264enc`, the SPS check, keyframes on request. Measure the delay locally and behind a 130 ms `tc netem`.
3. **Peers over the channel**: the `desktop` scope, the four peer routes.
4. **macOS host** (implemented): the ScreenCaptureKit and VideoToolbox helper compiled on first use, the permission requests and status. Still open: a session through a viewer with the Server's own `bun` granted, the lock screen, a step in `setup` that explains the grants.
5. **X11 and Windows hosts**, **the mesh path**, the phone layout.
