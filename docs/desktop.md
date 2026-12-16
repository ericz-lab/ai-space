# Desktop: another machine's screen in the panel

Status: rollout steps 1 to 4 are implemented (`src/space/desktop/`, `src/web/remote-desktop/Desktop.tsx`). The Linux host was verified against a live GNOME on Wayland screen on 2026-12-07, both from its own panel and through a peer connection over the [mesh](mesh.md): the locked screen unlocked on connect, 1920x1200 video at about 25 fps, and the screen locked again at the end. The macOS host (`macos_helper.swift`, `macos.ts`) and the new viewer were verified together live on 2026-12-07: a Mac's own screen in the panel of a Server started from a terminal (with the terminal's grants, not a LaunchAgent's `bun`): VideoToolbox video and pictures, the scales, quality changes, view only, and input into a scratch window (pointer position exact, click, double and right click, keys with modifiers, ⌘A, wheel direction, a typed paste with a line end and Chinese); and the Linux host from that viewer through a peer connection over the mesh (unlocked on connect, locked again after Disconnect and by "lock and disconnect", the bitrate adapting up to the preset's ceiling). The `full` preset, the background rate of a hidden page, the relock grace after a dropped connection and the "this is the screen you are looking at" card were added on 2026-12-08 and are verified by the service's tests with the fake helper and in the viewer's preview; the Linux helper's `fps` command and narrower pictures branch, and a native-resolution session on a HiDPI screen, still need a live Linux and macOS host. Also on 2026-12-08 the macOS helper became an app of its own, "AI Space Screen", that holds Screen Recording and Accessibility instead of `bun` ([The helper's own identity](#the-helpers-own-identity-on-macos)), and the viewer can pick another display or one window of a Mac ([Sources](#sources)); the helper's side of both was verified without any grant (the disclaim by the permission preflights, sources with `--test-pattern --fake-sources`), the service and the viewer with the fake helper and the preview. On 2026-12-08 the viewer began drawing the host's pointer itself ([The cursor](#the-cursor)): verified against this Mac's real screen in a view-only session (the picture without the pointer, the viewer's image of it at the host's position, in every scale) and, for input, with the macOS helper's test pattern standing in for the screen; a session with real input needs Accessibility, which no program on that Mac had. Not verified, because it needs the owner at the Mac: that macOS lists "AI Space Screen" when it asks, that a session captures and takes input after both grants are given to it, real display and window capture, and input into a window. Also on 2026-12-08 the video got a UDP path, off by default ([The UDP path](#the-udp-path)): a WebRTC data channel between the viewer and the host, the socket staying the fallback; verified between the panel's viewer and this Mac's own screen over the LAN address (the frames on the channel, the fallback when the channel closes and when it never opens), not yet across machines, through a hub, through NAT with STUN, nor on a Linux host. On 2026-12-09 a Linux machine with nobody logged in got a screen of its own ([A virtual desktop](#a-virtual-desktop), `SPACE_DESKTOP_VIRTUAL=1`): a headless GNOME Shell with one virtual monitor, started on demand as the service's user, captured and driven through Mutter's own D-Bus API. Its pieces were tried by hand on an Ubuntu 24.04 server with only the GDM greeter (the shell under `systemd-run --user` with no seat, Mutter's RemoteDesktop and ScreenCast sessions, 1920x1080 frames from `pipewiresrc` by node id, the pointer moved); the unit's start and reuse, the refusal next to a real session, the probe and the service are verified by tests with a scripted `systemctl`/`busctl` and the fake helper, and the helper's Mutter path not yet end to end. X11 input and Windows are proposed. Off by default. It builds on the [terminal](terminal.md) (same shape, same trust rules) and, for speed across machines, on the [mesh](mesh.md).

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

Not WebRTC media as the transport: the first version kept every path on TCP through the hub, where a UDP media path bought nothing, and WebRTC's media track would have replaced the decoder and pacing below with the browser's. The video now has an optional UDP path beside the socket, a WebRTC data channel that carries the same frames ([The UDP path](#the-udp-path)); without a TURN relay, where the two ends cannot reach each other it stays on the socket. Not RustDesk, Sunshine or gnome-remote-desktop as the host: none has a viewer the panel can embed or fits its login and relay.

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
| Linux, headless (`SPACE_DESKTOP_VIRTUAL=1`) | the same helper, `--source mutter` | a headless GNOME Shell's virtual monitor ai-space starts ([A virtual desktop](#a-virtual-desktop)): Mutter's own `org.gnome.Mutter.RemoteDesktop` + `ScreenCast` (`RecordMonitor`), `pipewiresrc path=<node>` on the user's PipeWire | the same | the same Mutter session (`NotifyPointerMotionAbsolute` on the stream, `NotifyKeyboardKeycode`) |
| macOS (second) | `macos_helper.swift`, one Swift file compiled by the Xcode Command Line Tools' `swiftc` on first use into the app bundle "AI Space Screen" (below) | ScreenCaptureKit (`SCStream` of a display, the main one by default, or of one window; the cursor drawn in, or left out and sent as shape and position: [The cursor](#the-cursor)) | VideoToolbox (H.264 constrained baseline up to 1080p, constrained high above; low-latency rate control, bitrate and frame rate changed on the running session); JPEG through ImageIO | `CGEvent` at the HID tap; typed text as Unicode key events |
| Windows (later) | a helper started in the user's session | `ddagrab` | Media Foundation, NVENC, QSV, x264 | `SendInput` |

**The macOS helper is built, not shipped.** The Server archive carries source only, so the first probe compiles `macos_helper.swift` with `swiftc -O -swift-version 5` (the Command Line Tools suffice) into an app bundle at one fixed path, `<workspace>/run/desktop/AI Space Screen.app`:

```
AI Space Screen.app/Contents/Info.plist      CFBundleIdentifier dev.ai-space.screen, CFBundleName and
                                             CFBundleDisplayName "AI Space Screen", LSUIElement (no Dock icon),
                                             SpaceSourceHash (first 16 hex of the source's SHA-256),
                                             SpaceSignIdentity, purpose strings
AI Space Screen.app/Contents/MacOS/ai-space-screen
AI Space Screen.app/Contents/PkgInfo
AI Space Screen.app/Contents/_CodeSignature/
```

- **One fixed path.** macOS's privacy database (TCC) lists a program by its bundle, and ad hoc signed code by path and code hash, so the path carries no hash. A changed source (or a changed signing identity) builds and signs a new bundle in `run/desktop/.build-<pid>-<random>/`, sets the old bundle aside (`.old-<random>.app`), renames the new one in and removes the old one; only between the two renames is the path free. Concurrent callers in one process share one build. An unchanged source leaves the bundle as it is, with the same signature and so the same grants, across Server restarts and `bun` upgrades. Bundles set aside, half-finished builds and the bare `macos-helper-<hash>` binaries of earlier releases are removed.
- **Signing.** `codesign --force --sign <identity> --identifier dev.ai-space.screen <bundle>`, the identity being `SPACE_DESKTOP_SIGN_IDENTITY` when set, else ad hoc (`-`). With a real identity (an Apple Development or Developer ID certificate in the login keychain) the designated requirement is the identifier plus the certificate, so a rebuilt helper should keep its grants; the keychain may ask once to let `codesign` use the key. Signed ad hoc, the requirement is the code's hash: every rebuild needs the grants again.
- **"The helper was updated".** When an ad hoc bundle replaces an older build, `run/desktop/screen-updated` is written. While it is there and a grant is missing, the status says *"the helper was updated; allow AI Space Screen again in System Settings → Privacy & Security → Screen & System Audio Recording (switch it off and on again; if it stays off, remove it with − so that ai-space asks again), then restart ai-space"*, and the same for Accessibility. The file is removed once a probe sees both grants.
- **Purpose strings.** `NSScreenCaptureUsageDescription` and `NSAccessibilityUsageDescription` are in the Info.plist, though Apple documents neither for macOS and macOS's prompts for these two grants show none; they do no harm.

A Mac without the Command Line Tools reads "the Swift compiler (xcode-select --install)" in the status. The helper's `--probe` answers the permission preflights, the main display (`pixelWidth`, `pixelHeight`, `pointWidth`, `pointHeight`) and its identity without a prompt; `--list-sources` prints the displays and windows once; `--test-pattern` replaces the screen with synthetic frames through the same encoders and controls, and with `--fake-sources` it stands in for two displays and two windows, with `--test-input` it says input is on and moves a drawn stand-in for the pointer (an arrow over the left half, an I-beam over the right) by the viewer's pointer messages: this is what `macos.test.ts` drives. ScreenCaptureKit sends a frame only when the screen changes; while held the newest one is kept, not encoded, and sent on `go`, and a keyframe request or a mode change re-encodes the screen as it is, so a still screen answers them at once.

**A native-width picture on a Mac.** `--max-width` (up to 16384) is the only width limit the helper takes, and a source's size is its **pixel** size (the display mode's `pixelWidth`, not `SCDisplay.width`, which is in points), so `full` gets a Retina screen's own 2880 or 3456 pixels. VideoToolbox's H.264 encoder opens a session for a 5120-wide picture but then fails on every frame (`-12915`), so the picture is also kept within level 5.1/5.2's frame size: at most 4096 wide and 36,864 macroblocks (a 5K display becomes 4096×2304); an encoder that still fails before its first frame switches the session to pictures (a `mode` event) instead of going silent. Up to 1080p (8160 macroblocks) the profile stays constrained baseline, which every decoder takes; above it is **constrained high** (High with constraint_set4 and 5: no B-frames, frame reordering off, `has_b_frames=0`), whose keyframes are less than half the size at the same bitrate. Measured with the test pattern (random 16-pixel blocks every frame, the worst case) at 8 Mbit/s and 30 fps:

| Picture | Profile (SPS) | Keyframe size |
| --- | --- | --- |
| 2880×1800 | constrained baseline, level 5.1 (`42c033`) | ~220 KB |
| 2880×1800 | constrained high, level 5.1 (`640c33`) | ~93 KB |
| 3456×2234 | constrained high, level 5.1 (`640c33`) | ~128 KB |
| 4096×2304 (a 5K display) | constrained high, level 5.2 (`640c34`) | ~146 KB |

The viewer reads the codec string from the SPS, so `avc1.640c33` needs nothing more there. `kVTCompressionPropertyKey_DataRateLimits` holds two limits: twice the average bitrate per second, and at most 900 KB in any quarter second, so even a keyframe at a high bitrate fits one channel message; as a last guard the helper drops an access unit over 3.5 MB and makes the next picture a keyframe (none was dropped in testing). `--pictures-max-width` scales each JPEG down (CoreGraphics), video keeping the full width.

Between viewer and host the socket takes the paths everything else across machines takes: local (the viewer's panel is the host's own), or through the hub over the connection channel ([Across machines](#across-machines)). The video alone may also take a UDP path set up through that socket, direct between the viewer and the host where the network allows ([The UDP path](#the-udp-path)).

Rules, the terminal's where they apply:

- **The viewer chooses only among what the host offers.** The encoder, the maximum size and rate come from the host's configuration, and so does what may be watched: the main display, plus the other displays and single windows where the host offers them (`SPACE_DESKTOP_SOURCES`, [Sources](#sources)). The viewer sends input (a paste is typed as keys), acknowledgements, a request for a keyframe, a choice between video and pictures, a quality preset that picks a point under the host's limits, a pick among the offered sources, and a request to lock the screen. Nothing else.
- **Off unless turned on**, per machine (`SPACE_DESKTOP_ENABLED=1`). A machine that does not turn it on has no routes and reads "off" in the picker; a peer that leaves it off is not offered to the hub.
- **The host runs in the user's graphical session.** Capture and input need the session the person sees: on Linux a `systemd --user` service with the session bus (how the Local edition already runs), on macOS a LaunchAgent, on Windows a process in the user's session, never a system service. A host started elsewhere says so in the picker. The one exception is a Linux machine where nobody is logged in: there ai-space makes a screen of its own ([A virtual desktop](#a-virtual-desktop)).
- **The operating system's permission is the operator's, given at the machine.** Wayland's portal shows its dialog on the machine the first time; macOS asks for Screen Recording and Accessibility. It can never be granted from a browser, and a session that needs it says what to do ([Permissions](#permissions)).
- **No new public port and no new relay.** The stream travels on the WebSocket the panel already uses, or, where the host turns it on and the network lets the two ends reach each other, on a UDP path set up through that socket ([The UDP path](#the-udp-path)).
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
| `full` | the screen's own, at most 3840; an explicit `SPACE_DESKTOP_MAX_WIDTH` caps it | the host's | the host's bitrate | the ceiling | the ceiling, at most 3 Mbit/s |
| `sharp` | the host's | the host's | the host's bitrate | the ceiling | the ceiling, at most 3 Mbit/s |
| `balanced` | at most 1600 | the host's | at most 3 Mbit/s | at most 1.5 Mbit/s | at most 1.5 Mbit/s |
| `smooth` | at most 1280 | at most 20 | at most 1.2 Mbit/s | at most 800 kbit/s | at most 800 kbit/s |

The channel starts lower than its ceiling because it may cross an ocean: a 1080p keyframe is 200 to 500 KB, one to two seconds at 1 to 2 Mbit/s; the adaptation finds the rest. The width is fixed for the session (a new size needs a new pipeline); the bitrate is not.

**`full`, the screen's own pixels.** Every other preset stays under `SPACE_DESKTOP_MAX_WIDTH`, 1920 when unset, so a HiDPI screen (a Retina Mac at 2880x1800) is always scaled down and its text is soft. `full` sends the screen as it is. The host's configuration still caps everything, but only a width the operator wrote: `widthCap` in `config.ts` is `SPACE_DESKTOP_MAX_WIDTH` as set, or none; unset, `full` is capped only by 3840 (`FULL_MAX_WIDTH`), the widest picture whose 16:10 frame fits H.264's largest frame at the levels browsers decode (36,864 macroblocks: 3840x2400; a 5K screen is scaled down to it). The host offers `full` in `qualities` only when it would send more than `sharp`: a screen wider than `sharp`'s width under a cap that lets more through. A Mac knows its screen at boot (the helper's `--probe`); a Linux host learns it from the first session's `ready` (the portal says the stream's size only once a session opens), so `full` appears in its status after one session since ai-space started. A viewer that asks for `full` where it is not offered gets what the screen has: the helper never scales up. The default bitrate stays 8 Mbit/s: a desktop is mostly still, and H.264 spends its bits on what changes, so 8 Mbit/s at 30 fps keeps 2880x1800 text sharp; the usual range for that size is 8 to 12 Mbit/s, and a host on a fast LAN can raise `SPACE_DESKTOP_BITRATE`.

**Frame size.** A channel carries at most 1 MiB per socket message (`packages/socket.ts`) and the panel's own socket 4 MB, so the host never sends a frame over the path's limit (`MAX_FRAME_BYTES`): a picture over it is skipped, a video frame over it is dropped with the deltas after it, the bitrate halves (300 kbit/s at least) and a keyframe is asked for. A keyframe still over it at 300 kbit/s switches the session to pictures, and the viewer says why ("the video was too large for this path"); a host without pictures, or 25 pictures in a row over the limit, ends the session with `frames too large for the path`. A session never sits sending nothing while it asks for keyframes. Two things keep all this rare. Pictures are never wider than 1920 (`PICTURES_MAX_WIDTH`; the helper's `--pictures-max-width`, passed only when the session is wider): a JPEG of a native screen can pass a megabyte, and pictures are the mode for a slow path anyway. A video keyframe is bounded by the encoder's rate control: x264's `vbv-buf-capacity` of 500 ms holds one to half a second of the target (about 500 KB at 8 Mbit/s).

**Adaptation** (`rateStep`), once a second on the stats tick, in video only:

- **Down** to 70% (never under 300 kbit/s) when the helper was held for more than a quarter of the last second, or the smoothed acknowledgement delay is above both 400 ms and three times the lowest delay this session has seen (the path's own delay with nothing queued, so a far path is not mistaken for a full one).
- **Up** by 25%, to the ceiling at most, after four seconds in a row without any hold.
- At most one step every two seconds. The budget follows the target. The helper is told `bitrate` only when the target changes, and every encoder changes it while running (`x264enc` and `vah264enc` in kbit/s, `openh264enc` in bit/s) without a new keyframe.

### A hidden page

When the viewer's page is hidden (`document.visibilityState`: a tab in the background, a minimised window) nobody is looking, so the viewer says `{ "type": "visible", "visible": false }` and the host caps the helper at 2 frames per second (`HIDDEN_FPS`) with `{"type":"fps","fps":2}` on its stdin; `visible: true` restores the session's own rate and asks for a keyframe, so the picture is current at once (in pictures mode the next one comes within a fifth of a second). Ticks of the stats taken while hidden do not move the bitrate: two frames a second say nothing about the path. Watching is not input, so a hidden page counts towards the idle limit exactly as a visible one does.

The Linux helper drops buffers by time in a pad probe before each encoder, the same one that already held video to the session's frame rate and pictures to five a second; `fps` changes its gap while the pipeline plays. That was chosen over a `videorate` element or a caps change, which renegotiate a running pipeline (and `videorate` asserts on PipeWire's buffers, which carry no duration), and over pulsing the hold valve from ai-space, which would add timer jitter and a round trip of stdin per frame: a dropped buffer was never encoded, so the encoder and the reference chain do not notice. A helper that does not know `fps` ignores it (both helpers ignore every unknown stdin type) and keeps its rate, and a host older than this ignores `visible`.

### Sources

By default a session shows the host's main display. Where the host's helper can switch what it captures (macOS today; the status says `sources` only there), the viewer may pick another display or one window, among what the host offers: `SPACE_DESKTOP_SOURCES` is `displays,windows` by default; `displays` leaves windows out, `windows` leaves the other displays out (the main display stays, the way back), and an empty value means the main display only. Linux has no sources yet: its portal session is tied to the screen the person chose in its dialog.

- **The list is the helper's.** Asked for with `{ "type": "sources" }` (at most once a second per session), answered with the displays (CoreGraphics: id, name, size in points and pixels, the main one marked; no permission needed) and the windows (ScreenCaptureKit, which needs Screen Recording: without it the list is empty with `windowsNeed: "screen"`, and macOS is not asked). Windows listed: layer 0, at least 100×60 points, on screen or titled, not the helper's own, not the system's chrome (Dock, Window Manager, Control Center, menu extras, Notification Center, Spotlight, wallpaper, login window, screenshot UI, input menus). The service passes on only the kinds the host offers, at most 16 displays and 200 windows, names cut to 80 characters and titles to 200, control characters dropped.
- **Window titles are sensitive.** They go only to the viewer that asked for the list; the host never logs them nor stores them in the audit row, which names neither the source nor a switch. The log says `now window 4213`, an id.
- **A switch** is `{ "type": "source", "display": id }` or `{ "type": "source", "window": id }`: ids are whole numbers from the list, of a kind the host offers, at most one switch every 250 ms; anything else is ignored. The helper stops its stream, starts one with the new filter, rebuilds the encoder for the new size and answers `{ "type": "source", "display" | "window": id, width, height, sourceWidth, sourceHeight, reason? }`; the next frame is a keyframe. Pacing and the bitrate carry on through it. The viewer sets its decoder up afresh at that keyframe (a new SPS, even with the same codec string), the canvas takes the new size, and pointer fractions stay right because they are fractions of the picture drawn.
- **A switch the host makes by itself** carries `reason`: `window closed` (a window source is checked once a second; gone, the capture falls back to the main display), `no window ID` or `no display ID` (what was asked for does not exist: the main display instead), `resized` (the same window at a new size), or a capture that stopped or did not start. A window closing is not an `error`, which would end the session. The viewer shows the reason in words as a passing chip, except `resized`.
- **Input follows the source.** Pointer fractions map onto the chosen display's frame, or onto the window's frame as the window server reports it at that event, so a window that moved is still hit. With a window as the source, the first click, key or paste after a switch brings its app to the front and raises that window (Accessibility: `AXFrontmost`, `AXRaise`, then `NSRunningApplication.activate`), so keys go to it. A display that disappears falls back to the main display; only the main display's stream stopping ends the session.
- **A session can begin on a source**: the session's request may carry `display` or `window` (an id of a kind the host offers; the helper's `--display` and `--window`). The viewer asks for the display last picked on that machine, remembered in `desktop-prefs` (not windows: a window's id does not outlive it); one that no longer exists falls back to the main display without a word. A reconnection or a quality change asks for the source the session was showing.
- **A view-only session may switch too.** Picking what to watch is not input: a switch injects nothing, and a window is raised only by input, which a view-only session never sends. A window source can show what a display does not (a window covered by another, or on another Space), which is why the operator who wants the viewer to see only the screen as it is sets `SPACE_DESKTOP_SOURCES=` (empty) or `displays`.
- **Across machines** nothing changes: the hub forwards the session's request body unchanged and bridges the socket frame by frame (`bridgeTo`), so a peer's sources work through a hub that knows nothing of them (tested through a hub in `desktop.test.ts`). An older host ignores `sources` and `source` (it ignores every message type it does not know) and its status has no `sources`, so the viewer offers nothing; an older helper ignores the stdin commands.

### Keyframes

Only on request: when a session starts, when the viewer's decoder reports an error or drops a frame, when the mode changes, when a hidden page shows again, when a frame was too big to send, when the source changes (the helper's own, with the new size). Never on a timer, since every keyframe is a second of stall on the channel.

### The cursor

A pointer drawn into the picture moves only when the picture comes back: the viewer's hand moves, the input crosses to the host, the host moves its pointer, captures, encodes and sends a frame, and only then does the pointer on the viewer's screen move. One full round trip behind the hand, plus a frame, and on a far path that is what makes a remote desktop feel slow. So where the host can, **the viewer draws the pointer itself**:

- **The host says it can.** A helper that can leave the pointer out of the picture and report it says `cursor: true` in its `ready`, and ai-space passes that on in the session's `ready`. Today that is the macOS helper. The Linux helper does not: the portal's metadata cursor mode puts the pointer in PipeWire's `spa_meta_cursor`, which GStreamer's `pipewiresrc` does not hand to the pipeline, and `ximagesrc` has no such mode; both keep the pointer embedded, as before.
- **The viewer asks.** A viewer that sees `cursor` sends `{ "type": "cursor", "local": true }`; the host passes it to the helper, which stops drawing the pointer into the picture (ScreenCaptureKit's `showsCursor`, changed on the running stream) and from then on sends, 30 times a second at most and only on change:
  - `cursor`: the pointer's shape whenever it changes (arrow, I-beam, hand, resize…: whatever macOS shows, `NSCursor.currentSystem`), as a PNG at the source's own pixels per point (a Retina arrow is 46×44), with its size and hot spot in the picture's pixels. Each shape has an `id` (a hash of its pixels); its image is sent once, and a shape seen before comes back by its id alone.
  - `cursorAt`: where the pointer is, as fractions of the picture (outside 0 to 1 when it is on another display or outside the window being watched). A position the viewer's own `pointer` message put it at is not sent back.
  `{ "type": "cursor", "local": false }` puts the pointer back into the picture. A helper that did not say `cursor` is never sent it, and an older host ignores it.
- **The viewer draws it where the hand is.** While input is on, the shape is the canvas's CSS cursor (`-webkit-image-set` at the PNG's resolution, so it is sharp on a HiDPI screen, with its hot spot), drawn by the browser at the viewer's own pointer with no round trip and no extra frame. Its size is the size the picture shows it at (`cursorBox`: the picture's pixels times the canvas's CSS pixels per picture pixel, so it follows fit, fill and 1:1), never under 12 or over 96 CSS pixels. The shape follows what the host shows under the pointer, one round trip later; the position does not wait.
- **The host's position, where the viewer is not steering.** An image over the canvas (`.desk-cursor`, placed by the player) shows the host's pointer at the host's `cursorAt` when the viewer's own pointer is not the one moving it: view only (the viewer's or the host's), the viewer's pointer outside the canvas (the host's pointer stays where the viewer left it, and is drawn there), or the host's pointer moved by someone else since the viewer last moved (a person at the machine, a program that moves the pointer). The next move of the viewer's pointer brings the host's back under it and the image goes. In view only the host's pointer therefore moves at 30 positions a second whatever the frame rate, also in pictures mode and while the pacing holds the video.
- **Fallback.** A host without `cursor` (an older host, Linux, X11) keeps the pointer in the picture and the viewer shows a small ring as before; an older viewer never asks, so a new host keeps drawing the pointer into the picture for it. Before the first shape arrives the ring stands in.

What a person sees differently: a pointer an app hides (macOS hides it while typing, a video player in full screen) is still drawn by the viewer, since no public macOS call says whether the pointer is hidden system-wide; and a pointer that leaves the captured display or window is not drawn.

## The viewer

The panel's Remote Desktop window (and the desktop client, which shows the same page), laid out as RustDesk lays out its own: a home of machines, then a session in which the picture owns the window. `src/web/remote-desktop/Desktop.tsx` holds the data, the requests and the player; `DesktopViews.tsx` draws (props only: `DesktopHome`, `DesktopSession`, `DesktopToolbar`); `desktop-rules.ts` holds what needs no DOM (a machine's state, end reasons in words, the merged recent list, the ⌘ mapping, the picture's size, the remembered choices) with its tests; `desktop-player.ts` decodes, draws and sends input without React.

- **Home.** A card per machine, this one first: the system's glyph (from the status's `platform`), the name, where it is (this machine; on the mesh directly or relayed; through the hub, from the machine's `link`), and its state with a coloured dot: ready; locked and unlocked on connect (`locked` and `unlock`); locked with the line to set (`SPACE_DESKTOP_UNLOCK=1`), still connectable since the host answers `screen locked`; off, with a disclosure showing `SPACE_DESKTOP_ENABLED=1` to copy (on Linux also the optional `SPACE_DESKTOP_UNLOCK=1`; on a Mac the two grants to the program the status names, `program`: "AI Space Screen", or `bun` for an older host without the field, and the Swift compiler) and the `missing` list; a system with no desktop host yet (`supported: false`; from an older host without the field, its probe's `no desktop host for …` line), said plainly; offline. Connect is one button (the whole card also connects); a card's options hold the quality (when the host lists `qualities`) and view only. When the panel is on this very machine (`here` in the status), this machine's card says "This is the screen you are looking at": connecting would show the screen inside itself, so the card no longer connects on a click and its button is a plain "Connect anyway" (a second monitor or a test is still a reason to). Each peer that is on and up is asked for its own status (`GET /api/peers/<peer>/desktop`) for its system, lock state, passphrase and recent rows; a peer that does not answer just says less. Below, the six most recent sessions of every machine, with when, how long and why they ended in words; a row connects again. An empty state says in two lines how to turn a machine on.
- **Session.** A dark stage with the canvas centred. Scale: fit the window and never enlarge past 1:1 (the default), fill the window, or original size (1:1 in CSS pixels, the stage scrolls). The canvas's CSS box is always the drawn picture (no `object-fit`), so pointer fractions read from its bounding rect are right in every scale. A floating pill at the top: the machine with a status dot and the delay; Display (scale, quality, video or pictures, connection info); Keyboard (Ctrl+Alt+Del, Super, Alt+Tab, Esc, Print Screen, Ctrl+Shift+Esc; "⌘ as Ctrl", offered to a Mac viewer of a host that is not a Mac and on by default, which sends the Command keys as the Control keys and lets every key go when ⌘ is released, since a Mac browser sends no keyup for a key released while ⌘ is down; paste clipboard text, which the host types, at most 2000 characters); view only (the viewer stops sending input); lock and disconnect (`{ type: "lock" }`, offered only where the host says `lockable`: Linux; a host without the field, when it runs Linux); fullscreen; collapse to a handle; Disconnect. In fullscreen the pill steps aside after 2 s without the pointer near the top. Where the host offers sources, the Display menu's first group is Source: the displays (name, pixels, the main one marked) and "Windows…", which asks for the list each time it opens and shows app and title rows (cut with an ellipsis, the whole as the tooltip; scrolling; an empty state that names the program needing Screen Recording when the host says `windowsNeed`); the current source is checked ([Sources](#sources)). Changing the quality opens a new session with it and keeps the last picture with a "Reconnecting…" badge until the new one draws. A session that drops (the socket closed with no `closed` or `error` from the host and no leave by the viewer: the network went away, a bridge on the way failed) is opened again the same way, after 1, 2, 4 and 8 s, well inside the host's 30 s relock grace; after the last attempt the closed card says why. A reason that is the host's answer (`screen locked`, `locked by the viewer`, `idle`, `killed`, `shutdown`, a passphrase, the helper's own words) is never tried again. Disconnect, Back, a quality change and the page going away (`pagehide`, best effort) send `{ "type": "bye" }` before the socket closes, so the host knows the leave was deliberate. Connecting, closed (the reason in words, Reconnect and Back) and the passphrase are centred cards, one at a time. While input is on, the local cursor is the host's own pointer shape where the host sends it, else a small ring (the host draws its pointer into the picture) ([The cursor](#the-cursor)), and a hint asks for a click when the canvas lacks the keyboard. The automatic switch to pictures on a slow path shows as a passing chip. The connection info (Display → Show connection info) is what the viewer gets, not what was asked for: the screen's own size and the size that arrives when the host scaled it (`2880×1800 → 1920×1200`), the preset, the mode and encoder, the pictures drawn per second here (measured between the host's stats; the host's count of frames sent until the first measure), the bitrate, the delay and the path.
- **Remembered** per machine in `localStorage` (`desktop-prefs`): quality, view only, scale, ⌘ as Ctrl, connection info, the display last picked.
- **Decoding**: video with `VideoDecoder`, `optimizeForLatency: true`, Annex B (no `description`), the codec string read from the stream's SPS; pictures with `createImageBitmap`. Frames are drawn to a canvas as they come, never queued: a decoder that falls behind drops to the next keyframe and asks for one. WebCodecs needs a secure context, which every way the panel is served is (HTTPS, or localhost); a browser without it (Firefox on Android, Safari before 16.4) gets pictures.
- **Input**: pointer events on the canvas, positions as fractions of the picture (0 to 1); the wheel; keys while the canvas has focus, as DOM `code` and `key`; keys held are let go when the canvas loses focus. In fullscreen, `navigator.keyboard.lock()` (Chromium) also takes Escape, Ctrl+W, Alt+Tab; elsewhere those stay the browser's and the Keyboard menu sends them. While the canvas has focus every key goes to the machine; Escape closes a menu only when the menu has the focus.
- The page keeps the panel's language and theme; its footer says that nothing is recorded.
- **Review.** `bun run preview:desktop` serves the same components over fixtures (`desktop-preview.tsx`, `desktop-preview-fixtures.ts`): every home and session state by `?state=`, `theme=`, `lang=`.

- **What the host offers it**: the quality presets (`qualities` in the status, chosen when a session opens; the toolbar also lists the session's own when the host did not, such as `full` asked for on a Linux host before its first session), the sources (`sources`), pasting text as typing (`text`), locking the host's screen (`lock`), and the screen's lock state and whether this host unlocks (`locked`, `unlock` in the status), so the viewer can say before opening whether a locked screen will be unlocked or the session refused.

The iPhone and Android apps each have their own viewer with native decoding (VideoToolbox, `MediaCodec`), touch and trackpad pointer modes and a key row ([mobile/ios/README.md](../mobile/ios/README.md), [mobile/android/README.md](../mobile/android/README.md)). Later: clipboard both ways.

## The socket

Opening a session is the terminal's two steps ([terminal.md](terminal.md#opening-a-session)): `POST /api/desktop/sessions` (same-origin, passphrase, cap) with an optional body `{ "quality": "auto" | "full" | "sharp" | "balanced" | "smooth", "display"?: id, "window"?: id }` answers `{ id, ticket, expiresIn, modes, quality }`, and `GET /api/desktop/ws?ticket=…` upgrades, the ticket redeemed once within 30 seconds. Between the upgrade and the helper's start the host reads its screen lock ([A locked screen](#a-locked-screen)).

| Direction | Frame | Content |
| --- | --- | --- |
| host → viewer, on the UDP path | binary, on the data channel | chunks of the frame below: 4 bytes frame number, 2 bytes chunk index, 2 bytes chunk count, then that part of the frame ([The UDP path](#the-udp-path)); the viewer's acknowledgements come back on the channel as text |
| host → viewer | binary | 1 byte kind (`1` H.264 access unit, `2` JPEG), 1 byte flags (bit 0 keyframe), 4 bytes frame number, 8 bytes capture time in host milliseconds (float64), then the payload; big-endian |
| host → viewer | text | `ready` (mode, modes, width, height, encoder, input, idle limit, `quality`, `path` local or channel, `unlocked`: this session unlocked the screen, `udp`: the host offers the UDP path, with the STUN servers to use, `sourceWidth` and `sourceHeight`: the screen's own size, when the helper says; `display` or `window`: what is captured, where the host offers sources; `cursor`: the host can leave the pointer out of the picture), `stats` (fps, kbps sent, delay, held fraction, `targetKbps`), `mode` (after a change; `reason` when the host changed it by itself), `pong`, `sources` (the host's displays and windows, on request), `rtc` (the answer to the viewer's offer for the UDP path), `via` (`ws` or `udp`: what carries the frames from now on; `reason` when the UDP path is not used), `source` (what is captured now and the new size, `reason` when the host switched by itself), `cursor` (the pointer's shape: `id`, `width`, `height`, `hotX`, `hotY` in picture pixels; `image`, a base64 PNG of `imageWidth` by `imageHeight` pixels, the first time an id is sent), `cursorAt` (`x`, `y`: the pointer's position as fractions of the picture), `closed` (reason), `error` |
| viewer → host | text | `ack` (frame number, bytes), `keyframe`, `mode` (video or pictures), `pointer` (x, y, buttons), `wheel` (dx, dy), `key` (code, key, down), `text` (a paste, typed), `lock` (lock the host's screen and end the session), `visible` (`visible`: false while the page is hidden, [A hidden page](#a-hidden-page)), `bye` (the viewer leaves on purpose; sent before it closes the socket), `sources` (ask for the list), `source` (`display` or `window`: an id from the list), `cursor` (`local`: the viewer draws the pointer; only to a host whose `ready` says `cursor`), `rtc` (`sdp`: an offer for the UDP path, once per session), `ping` |

A host ignores a message type it does not know, so an older host ignores `visible`, `bye`, `sources`, `source`, `cursor` and `rtc`: it encodes at the full rate for a hidden page, locks at once on every leave and shows its main display, as before.

`text` carries at most 2000 characters; line ends become Enter, tabs Tab, and every other control character is dropped. On Linux Wayland each remaining character is typed by its keysym, which the compositor maps onto the session's own keyboard layout (a character the layout has no key for may not arrive); on macOS characters are injected directly as Unicode `CGEvent` key events. It counts as input for the idle limit. `text` and `lock` are ignored on a view-only host.

The reasons a session ends with include `screen locked` (refused: the screen is locked and unlocking is off), `screen locked: unlock failed`, `locked by the viewer`, `closed` (the viewer left after `bye`), `dropped` (the socket closed without `bye`), `frames too large for the path`, `idle`, `killed`, `shutdown`, and the helper's own (`helper: …`).

The host never sends a frame over the path's limit: 1 MiB on a channel, 4 MB on the panel's own socket ([Frame size](#bitrate)).

A session ends when the viewer leaves, no input has come for `SPACE_DESKTOP_IDLE` (default 30 minutes; watching is not input, so a forgotten tab does not keep a screen open all night), the helper exits (the screen locked, the portal session closed, the display went away) with its reason, the operator ends it, or ai-space stops.

### Between ai-space and the helper

The helper's stdout carries records of 1 byte kind, 4 bytes length, payload: a frame (its branch, flags, capture time and data; ai-space numbers it) or a JSON event (`ready`, `mode`, `source`, `sources`, `cursor`, `cursorAt`, `error`, `closed`; ai-space passes `cursor` and `cursorAt` on only from a helper whose `ready` said `cursor`, with finite numbers in range, a hex id and a base64 image under 128 KB; Wayland restore tokens are written directly to `--token-file`). Its stdin carries JSON lines: input events cleaned by ai-space (`pointer`, `wheel`, `key`, `text`), `mode`, `hold`, `go`, `keyframe`, `bitrate` (kbps), `fps` (1 to 120: the most frames per second from now on; the session's own rate restores it), `sources` (answered by the `sources` event), `source` (`{"display": id}` or `{"window": id}`: switch; answered by a `source` event), `cursor` (`{"local": true}`: leave the pointer out of the picture and send `cursor` and `cursorAt`; false: draw it in again), `quit`; a helper ignores a type it does not know, and values out of range. Its arguments include `--max-width`, `--fps`, `--bitrate`, when the pictures branch must be narrower than the video `--pictures-max-width`, and on macOS `--display ID` or `--window ID` (what to capture first). Its `ready` says the picture's `width` and `height` and, when it knows, the source's own `sourceWidth` and `sourceHeight`; the macOS helper's also carries `cursor: true`, `display` or `window`, `identity`, `profile` (`constrained-baseline` or `constrained-high`) and `sourceReason` when the first source asked for was not found. ai-space never interprets a pixel.

On macOS `fps` acts in two layers: ScreenCaptureKit's `minimumFrameInterval` is changed on the running stream (`updateConfiguration`; a refusal is a line on stderr and nothing else), and the pipeline's own pacing, which already spaced frames by `1/fps`, follows it, so every source honours it, the test pattern included; the encoder's expected frame rate follows too. Pictures stay capped at 5 a second.

### Live Desk commands

[Live Desk](livedesk.md) uses one helper for its session and adds three commands. A desktop session never sends them, so they change nothing there. The macOS helper's `ready` carries `snap: true`, `ax` (the Accessibility grant, read with `AXIsProcessTrusted`, which never prompts) and `watchInput` (the input watch could be set up); its `display` (the captured display's CGDirectDisplayID) is passed on to the client as `ready.display`, so the overlay covers that display. None of them runs on the capture's queue, so frames keep coming while they work.

- **`snap`** `{id, maxWidth}` → `{type: "snap", id, width, height, jpeg}` (base64) or `{id, error}`. This is one sharp JPEG (quality 0.85) of what is being captured, at most `maxWidth` wide. It ignores `hold`, the mode and the pacing. On macOS 14 and later the real screen is grabbed again at its own pixels (`SCScreenshotManager` with the stream's filter). The test pattern, or an older macOS, gives the stream's newest picture, which is never scaled up. A JPEG over 9 MB is encoded again at lower quality.
- **`ax`** `{id, op, …}` → `{type: "ax", id, ok: true, …}` or `{id, ok: false, code, message}`. The codes are `AxErrorCode` in `src/space/livedesk/types.ts`. Without the grant every op answers `NO_PERMISSION` and nothing is asked of macOS.
  - `snapshot` (`app`, `interactive`, `root`, `maxNodes`) returns an `AxSnapshot`. Its tree is the app's node (the frontmost app is read from the system-wide element, since this process runs no run loop that would keep NSWorkspace current), then the focused window's tree, then the menu bar as one node with a ref and no children. Pass that ref as `root` to read the menus. Attributes come in one `AXUIElementCopyMultipleAttributeValues` per element, plus the action names and what can be set. Every element gets a 1.5 s messaging timeout. A whole snapshot stops at 4 s with `TIMEOUT`. A child that is gone or does not answer is left out.
  - Roles lose the `AX` prefix and are lowercased. A secure text field is `securetextfield` and never shows its value. Values are strings and numbers, at most 200 characters.
  - Actions come from `AXPress`, a settable `AXFocused` or `AXValue`, `AXShowMenu`, `AXIncrement`, `AXDecrement` and `AXScrollToVisible`. `interactive` keeps the nodes with an action other than `scrollTo`, plus the containers that lead to them, and a nameless container with one child gives way to that child.
  - `box` is the part of the element inside the captured display or window, as fractions of it. An element entirely outside has no `box`. `focused` appears only when true, `enabled` only when false.
  - `maxNodes` (default 400, at most 5000) stops the walk with `complete: false`. The nodes on the path already started are still listed, so the count can pass it by the tree's depth. A node listed whose children were cut gets a ref with no `actions` (and is not collapsed into its one child): passed as `root`, it reads the rest.
  - Refs are numbered in document order. The helper keeps the ref maps of its last four snapshots.
  - `act` (`ref`, `action`, `value`) first checks that the ref is known, the element is alive and its role and subrole are what the snapshot saw (else `STALE_REF`), and that the snapshot offered that action (else `UNSUPPORTED`). It then performs the AX action or sets `AXFocused` or `AXValue`. A number field's value is set as a number. A secure text field's value is never set (`UNSUPPORTED`), and `--view-only` refuses every `act`. An app that does not answer in time gives `TIMEOUT`, because the action may still have happened (a modal sheet).
  - `front` returns `{app, bundle, window}`.
  - `focused` returns `{focused: {role, secure, name?}}`, or `focused: null` when nothing has the keyboard focus: the system-wide `AXFocusedUIElement`, its role and subrole (`secure` for `AXSecureTextField`) and its title. It makes no snapshot, so no ref is given out and the last four snapshots stay as they were. Live Desk asks it before every typed line.
- **`watchInput`** `{on}` turns a listen-only `CGEventTap` at the session level on or off (default off). The tap sees mouse moves, clicks, drags, scrolls and key downs, and it emits `{type: "userInput", kind: "pointer" | "key"}` at most 4 times a second. Every event the helper posts carries a mark in its event source's user data, and events with that mark, or from the helper's own pid, are skipped. The tap is created disabled at start, only when `CGPreflightListenEventAccess` or `AXIsProcessTrusted` says that creating it will not prompt. Otherwise `ready` says `watchInput: false`.

`--test-pattern --fake-ax` answers `ax` from a fixed tree of a stand-in "Test App" (and a "Slow App" whose elements take 0.4 s each, for the deadline). No app is read or touched. `--fake-ax-denied` answers as if the grant were missing. `macos.test.ts` drives both. **Not verified:** the real tree, `act`, `front` and the input watch against real apps. On 2026-12-15 the ad hoc helper and its parent had no Accessibility grant, so the real path answered `NO_PERMISSION`. Also not verified: `SCScreenshotManager` on a real screen (it needs Screen Recording), and whether the tap's pid and user-data checks skip the helper's own posted events.

## Permissions

- **Wayland.** The first session shows the portal's dialog on the machine ("allow remote interaction and screen sharing"); someone at the machine must answer it. The helper asks with `persist_mode` 2 and keeps the `restore_token` the portal returns in `<workspace>/data/desktop/portal-token`; the token is good once, so each session stores the new one. Later sessions open without a dialog until the operator revokes it in GNOME's settings. A locked screen refuses the screencast ([A locked screen](#a-locked-screen)). The first dialog still needs a person at the machine, unlocking or not: ai-space never answers it.
- **macOS.** Screen Recording and Accessibility are granted to the *responsible* process. A process `bun` spawns would be attributed to `bun`, so the helper disclaims that responsibility and holds the grants itself as "AI Space Screen" ([below](#the-helpers-own-identity-on-macos)); where it cannot, they stay with the Server's `bun` (`~/.bun/bin/bun`, or the `runtime/bun` of a release), as before this change. Only the owner grants them, at the machine, in System Settings → Privacy & Security → Screen & System Audio Recording and → Accessibility, and ai-space must be restarted afterwards. A program appears in those lists only after it asked, so the boot probe, when Screen Recording or Accessibility is missing, runs the helper's `--request-permissions` once (macOS shows its prompt the first time); the status then says what to switch on and for which program (`program`: "AI Space Screen", or `bun` when the identity is `"parent"`). Without Screen Recording no session opens. Without Accessibility a session opens view only (`input: false`, `inputNeeds: "accessibility"` in the helper's `ready`). An ad hoc signed helper loses its grants on every rebuild (a new source after an upgrade), and the status says so; `SPACE_DESKTOP_SIGN_IDENTITY` is meant to keep them. macOS 15 and later remind the person every few weeks that the program can record the screen. A locked Mac: whether ScreenCaptureKit delivers the lock screen, so that the viewer could type the password there, is not verified; unlocking (`SPACE_DESKTOP_UNLOCK`) is Linux only, and so is the viewer's lock: a Mac host says `lockable: false`, the viewer does not offer "lock and disconnect", and the host ignores a `lock` rather than end the session as locked while the screen stays open.
- **A virtual desktop.** No dialog and no restore token: the shell is ai-space's own, started as the same user, and Mutter's API needs no grant on the session bus of that user ([A virtual desktop](#a-virtual-desktop)).
- **Windows.** No grant, but no reach into an elevated window, the lock screen or UAC.

### The helper's own identity on macOS

Being a bundle is not enough: a process `bun` spawns is still attributed to `bun`. On start, before anything else, the helper looks for `SPACE_HELPER_DISCLAIMED` in its environment. When it is absent, the helper re-executes its own executable in place: `posix_spawn` with `POSIX_SPAWN_SETEXEC` and `responsibility_spawnattrs_setdisclaim(&attr, 1)`, with `SPACE_HELPER_DISCLAIMED=1` set in the new environment. SETEXEC makes `posix_spawn` behave as `exec`: the pid, the parent, the process group and the stdin, stdout and stderr pipes stay the same, so ai-space keeps talking to the same process and its process-group kill still works. The function is private but stable, found with `dlsym(RTLD_DEFAULT, …)` as LLDB (`PosixSpawnResponsible.h`), Chromium (`base/process/launch_mac.cc`), Qt Creator and iTerm2 find it (iTerm2 uses the same SETEXEC form). If the symbol is missing or the re-exec fails, the helper carries on and the parent's grants count.

The helper then asks `responsibility_get_pid_responsible_for_pid(getpid())` (also private, found the same way): its own pid means identity `"helper"`, another `"parent"`; without that symbol it trusts the marker. `--probe`, `--request-permissions` and `ready` carry `identity`; the probe gives the Server `identity`, `program` and `helperApp` (`HostProbe` in `helper.ts`), and the status gives the viewer `program`.

Verified on a MacBook Pro running macOS 27.0 on 2026-12-08, by preflight only (`CGPreflightScreenCaptureAccess`, `AXIsProcessTrusted`), without prompts, `tccutil` or `sudo`:

| Run | `responsible` pid | Preflights (screen / input) |
| --- | --- | --- |
| A test binary started from a terminal, not disclaiming | the terminal's | true / true (the terminal's grants) |
| The same binary, disclaimed | its own | false / false (its own, never granted) |
| The bundle's `--probe`, spawned by `bun -e` | its own (`identity: "helper"`, `bundle: "dev.ai-space.screen"`) | false / false |
| The same with `SPACE_HELPER_DISCLAIMED=1` preset | the parent's (`identity: "parent"`) | true / true |

`codesign -dv` on the bundle reads `Identifier=dev.ai-space.screen`, `Format=app bundle with Mach-O thin (arm64)`, `Signature=adhoc`, and `codesign --verify --strict` passes. **Not verified, and only the owner at the Mac can:** that `--request-permissions` lists "AI Space Screen" rather than `bun` in both lists; that after granting both a session captures and its input works, from the LaunchAgent's Server; how System Settings treats a rebuilt ad hoc bundle (whether switching it off and on is enough, or it must be removed and added again); whether a real `SPACE_DESKTOP_SIGN_IDENTITY` keeps the grants across a rebuild.

## A locked screen

A machine one reaches from elsewhere is nearly always locked, and GNOME's portal refuses a screencast of a locked session (`the portal refused (code 2)`). Before the helper starts, the host reads its lock (Linux: `screen-lock.ts`, through `loginctl`):

- It finds the user's own graphical session among this uid's sessions (`loginctl list-sessions`, then `show-session`: class `user`, not remote, type `wayland` or `x11`, state `active` or `online`); `XDG_SESSION_ID` is not used, since a `systemd --user` service has none. `LockedHint` says whether it is locked. The status shows the reading (cached for five seconds); on another system it is unknown and nothing changes.
- **Unlocking off** (the default): a locked screen ends the session at once with `screen locked`, and the viewer says to unlock it at the machine.
- **Unlocking on** (`SPACE_DESKTOP_UNLOCK=1`): the host runs `loginctl unlock-session` as the same user (no root; logind allows a user to unlock their own session), waits up to five seconds for `LockedHint` to clear, then starts the helper. A failure ends the session with `screen locked: unlock failed`. The `ready` message says `unlocked: true`.
- **Locked again**: when the last open session ends after one of them unlocked the screen, the host runs `loginctl lock-session`. How soon depends on how it ended:
  - **A deliberate end locks at once**: the viewer said `bye` (Disconnect, Back, the page closed cleanly, a quality change), "lock and disconnect", the operator ended it, idle, the helper exited, a session refused, ai-space stopping.
  - **A dropped connection waits a grace** (`SPACE_DESKTOP_RELOCK_GRACE`, default 30 s; 0 locks at once): the socket closed without `bye`, which is what a viewer's network going away or a hub's bridge or channel failing looks like from the host. A viewer that comes back within the grace asks for a new session, and that request (its ticket) cancels the pending lock; when the new session ends, the same rule applies to it. Without the grace every dropped Wi-Fi meant lock, then unlock again on the reconnection. ai-space stopping during the grace locks at once; a crash during it leaves the screen unlocked, as a crash always did ([Failure modes](#failure-modes-considered)). A viewer older than `bye` gets the grace on every leave.

  A ticket not yet redeemed counts as a session about to open: the viewer changing the quality asks for the new session before it closes the old one, so the screen does not lock and unlock in between; a ticket never redeemed expires within 30 seconds and its drop locks the screen then. A screen that was already unlocked when the session came, because someone is using the machine, is never locked by ai-space.
- **The viewer's lock**: `{ "type": "lock" }` locks the screen now and ends the session with `locked by the viewer`, whether or not this session unlocked it.

Why the default stays off: with unlocking on, whoever can open a session reaches the unlocked desktop without the operating system's password. The grace adds a window of at most `SPACE_DESKTOP_RELOCK_GRACE` (10 minutes at most; shorter values under 10 s count as 10 s) after a drop in which the screen stays unlocked with nobody watching it remotely; set it to 0 where that matters more than a flaky network. On the operator's own panel that adds no power: when the terminal is on, the same person already has a shell as that user, and `loginctl unlock-session` is one command in it. It does widen who could, through the panel's sign-in or a hub's `desktop` scope, get past the lock screen, so set `SPACE_DESKTOP_PASSPHRASE` with it: the passphrase is the gate the lock screen was. While a session is open, the unlocked screen is visible to anyone in front of the machine.

## A virtual desktop

A server in a rack, or a workstation nobody is logged in to, has no screen to share: GNOME shows only its login greeter (GDM), there is no graphical session of the user, and the portal is not running. With `SPACE_DESKTOP_VIRTUAL=1` (Linux only; elsewhere a warning at boot and the setting is ignored) ai-space gives such a machine a screen of its own.

- **What it is.** A headless GNOME Shell with one virtual monitor of `SPACE_DESKTOP_VIRTUAL_SIZE` (default `1920x1080`; each side even, from 640x480 to 7680x4320, a bad value warned about and replaced by the default), running as the user the Server runs as, with the software renderer when there is no GPU. Not the machine's physical screen, and not a full GNOME session: GNOME Shell alone, without `gnome-session`, so no settings daemon (no keyring unlocked at login, no automatic display, power or input settings); apps started from its overview or a terminal run as usual. X11 apps run through Xwayland when it is installed; without it the shell is started with `--no-x11`.
- **Its lifetime.** A transient `systemd --user` unit of a fixed name, `ai-space-virtual-desktop.service`, started by the first session that needs it: `systemd-run --user --unit=ai-space-virtual-desktop.service --collect -p Environment=XDG_SESSION_TYPE=wayland /usr/bin/gnome-shell --headless --virtual-monitor WxH --wayland-display wayland-ai-space` (a Wayland socket name of its own, so it cannot take a person's `wayland-0`). The session waits, at most 15 seconds, for the shell to put `org.gnome.Mutter.RemoteDesktop` on the session bus. A machine that is merely enabled runs nothing until someone connects. The unit is left running after the session: the windows a person opened are there for the next session, and they outlive an ai-space restart or deploy, as the unit is not ai-space's child. `systemctl --user stop ai-space-virtual-desktop` ends it (and every app on it); a new size takes effect from the next start. The service's user needs lingering (`loginctl enable-linger`), as the Server's own unit already does.
- **Never a person's session.** Before a session uses Mutter's API, ai-space checks that the process owning `org.gnome.Mutter.RemoteDesktop` is its own unit's main process. When the name belongs to something else (this user is logged in to GNOME at the machine), no second shell is started and the session ends with *"this machine has a real GNOME session for this user …; turn SPACE_DESKTOP_VIRTUAL off to share that screen instead"*: that screen goes through the portal, as everywhere else.
- **Capture and input.** The helper (`linux_helper.py --source mutter`) opens a session with Mutter directly: `RemoteDesktop.CreateSession`, its `SessionId`, `ScreenCast.CreateSession` tied to it, `RecordMonitor` of the virtual monitor with the pointer drawn in, `Start`, and the stream's PipeWire node from `PipeWireStreamAdded`, read with `pipewiresrc path=<node>` from the user's own PipeWire (Mutter hands out no fd). Input goes through the same Mutter session, whose calls carry no session handle and no options (`NotifyPointerMotionAbsolute` takes the stream's object path and stream pixels; buttons, keys and keysyms take a boolean). Everything after the capture (pipeline, pacing, modes, bitrate) is the portal path's. The helper's `ready` says `source: "virtual"`, and so does the status; the viewer's card and connection info say "Virtual desktop", and a panel on that very machine is not told it is looking at this screen.
- **No lock.** The virtual screen has no lock screen: the status says `locked: null`, `unlock: false` and `lockable: false`, nothing is read, unlocked or locked around a session, and `SPACE_DESKTOP_UNLOCK=1` is ignored with a warning at boot. The viewer does not offer "lock and disconnect".
- **Requirements**, checked at boot (the portal is not asked): the system Python with PyGObject and GStreamer and the elements every Linux host needs, `pipewiresrc` (gstreamer1.0-pipewire), `/usr/bin/gnome-shell`, and `systemd-run`.

## Across machines

A peer reached over a [connection](app-packages.md#connected-space-api) serves its desktop to the hub under a new peer scope, `desktop`, with the four routes the terminal has (`GET /api/peer/desktop`, `POST …/sessions`, `DELETE …/sessions/:id`, `GET …/ws`); the hub forwards the two requests and bridges the socket over the channel as a framed stream, as it bridges the terminal's. Full trust includes the scope; `terminal` does not. The acknowledgements pace the stream across the bridge without anything in the hub knowing about video.

**Later, directly over the mesh**: when the hub and the peer are both on the [mesh](mesh.md), the hub dials the peer's mesh listener with the ticket instead of going through the channel ([mesh.md](mesh.md#a-second-listener)). The hub still sits in the middle: a viewer next to the machine it watches still pays the round trip to the hub twice. Going around the hub needs the panel to reach a mesh address from the browser ([Direct open on the mesh](mesh.md#what-this-does-not-decide)). For the video, the [UDP path](#the-udp-path) already goes around the hub where the viewer's machine can reach the host (the same network, or the viewer's own machine on the mesh); the socket and the input stay on this path.

## The UDP path

The socket is TCP, and through a hub it is TCP twice. One lost packet stops every byte behind it until it is sent again: on a lossy path the picture freezes for a round trip or more each time, and frames that were already captured arrive late together. The UDP path gives the video a way around that: a WebRTC data channel between the viewer and the host, direct where the network allows, carrying the same frames. Off by default (`SPACE_DESKTOP_UDP=1` on the host).

### Decision: a WebRTC data channel, answered by ai-space

| | WebRTC data channel | WebRTC media track (RTP) | WebTransport (QUIC) |
| --- | --- | --- | --- |
| In the viewer (browser, Electron) | everywhere the panel runs | everywhere | Chromium and Firefox; Safari partly |
| Through NAT, to a host that has no public port | **yes**: ICE, with STUN for each end's public address | yes | **no**: the browser dials a server's address and port, so the host needs one it can reach, which is a new listening port, and no hole punching |
| The pipeline that exists (WebCodecs, acknowledgements, pacing, pictures mode) | **kept**: the same frames in chunks | replaced by the `<video>` element's jitter buffer and the browser's congestion control; pictures mode does not fit | kept |
| On the host | one stack in ai-space for every host | the same, plus RTP packetisation per codec | an HTTP/3 server: Bun has none, so a native library or a binary of its own on every machine |
| Loss | per message: ordered, each message given up after a lifetime | NACK, PLI, FEC | per stream or datagram |

WebTransport would need a reachable listening port on every host, a new dependency of its own, and the viewer's browser to reach that address, which it cannot do through NAT or to a mesh address. A media track would throw away the pipeline this design is built around for a jitter buffer that adds delay. The data channel keeps all of that, crosses NAT with ICE, and needs nothing on the helpers.

**Where WebRTC lives: in ai-space, not in the helpers.** The frames already pass through ai-space (it numbers and paces them), so the answering peer is there, once for every host: `udp.ts`, on [werift](https://github.com/shinyoh/werift-webrtc), a WebRTC stack in pure TypeScript (ICE, DTLS, SCTP), version pinned in `package.json`. It runs wherever Bun runs and passes the release's pure-JavaScript rule; it is loaded only when a viewer offers the path to a host that turned it on. It adds about 32 MB to `node_modules` (werift 20 MB, its media library 12 MB). Neither helper changes: GStreamer's `webrtcbin` would need `libnice` and the bad plugins on every Linux host, and a Mac has no WebRTC without Google's framework.

### How a session moves to it

1. The host's `ready` carries `udp: { iceServers }`: the STUN servers from `SPACE_DESKTOP_STUN`, none by default. A host without the setting says nothing, and an older viewer ignores the field.
2. The viewer makes an `RTCPeerConnection` with those servers and a data channel `desktop`, **ordered, `maxPacketLifeTime` 300 ms**. It gathers its candidates (at most 1.5 s) and sends the offer on the socket: `{ "type": "rtc", "sdp": … }`. One offer per session; anything more is ignored.
3. ai-space answers (werift, its candidates gathered, at most 3 s) with `{ "type": "rtc", "sdp": … }` on the socket. There is no trickling: both descriptions carry all their candidates.
4. When the channel opens, the host says `{ "type": "via", "via": "udp" }` on the socket and sends every frame from then on as chunks on the channel. A chunk is 4 bytes frame number, 2 bytes index, 2 bytes count, then up to 60,000 bytes of the frame as the socket would have carried it (`chunkFrame` in `protocol.ts`). The first frame is a keyframe. The viewer puts chunks back together (`Reassembler`) and acknowledges on the channel, so the delay it measures is the UDP path's.
5. A message the path could not deliver within its lifetime is given up, so a lost frame does not stall the ones after it. The viewer sees a gap in the frame numbers, and for video asks for a keyframe and waits for it (pictures need nothing). Each frame is still acknowledged up to the newest, so pacing goes on.

Input, the cursor's messages (`cursor`, `cursorAt`), `ping`, `keyframe`, quality, sources and everything else stay on the socket. Only frames go down the channel, and only acknowledgements come back on it: any other message on the channel is ignored.

### Back to the socket, without the person doing anything

The host moves the frames back to the socket, says `{ "type": "via", "via": "ws", "reason": "udp: …" }`, and starts again from a keyframe when:

- the channel or the connection closes or fails (`the data channel closed`, `the path disconnected`);
- the path stalls: on the stats tick, a frame unacknowledged for 2.5 s, or more than four budgets queued in the channel (`udp: stalled`, `udp: the channel backed up`).

Until the channel opens the frames are on the socket anyway. A channel that has not opened after 10 s is given up (`udp: the data channel did not open`), and so is an offer werift refuses. The session does not try UDP again; a new session does. A frame still on its way on the path just left is older than the newest the viewer has, and is dropped. The connection info (Display → Show connection info) says which path carries the video: "Video over UDP" with the pair of addresses from the browser's own statistics, or "Video over the socket" with the reason when the UDP path was offered and is not used.

### Where it is direct

ICE pairs the viewer's candidates with the host's, and the path is one of these or nothing:

- **The same network**: the host's interface addresses. Chrome names its own host candidates with mDNS (`….local`); werift resolves them by joining the mDNS group on UDP 5353 while a path is set up. When it cannot, the host still learns the viewer's address from the viewer's first check.
- **The viewer's machine on the mesh**: the host's mesh address (`100.64.x.x`) is one of its interface addresses, so a laptop that runs the Tailscale client reaches it directly over WireGuard, also across the internet.
- **Across NAT** with `SPACE_DESKTOP_STUN` set, for instance to the mesh's STUN at the hub, UDP 3478 ([mesh.md](mesh.md)): each end learns its public address and the NATs may let the two through. Not verified. A symmetric NAT on either side does not pass.
- **Otherwise the socket.** There is no TURN relay: a relay would be a new service, and the hub's bridge already is the relay, over TCP.

Through a hub nothing changes for the hub: the offer, the answer and `via` are text frames on the bridged socket. The UDP path, if any, goes between the viewer's browser and the peer, around the hub. This is not verified yet.

### Trust

- **The viewer chooses nothing about the host.** The host decides whether the path is offered and which STUN servers both ends use. The viewer's offer only says how its own end can be reached and what channel it opened.
- **Only that viewer.** The offer and the answer travel on the session's socket, which needed the same-origin check, the ticket and the passphrase. They carry each end's DTLS fingerprint, so only the browser that made the offer completes the handshake. The channel is encrypted (DTLS) like any WebRTC channel.
- **No port to dial.** ai-space opens UDP sockets for the session's candidates (an ephemeral port per interface) and closes them with the session. They answer only ICE checks carrying the session's credentials. There is no fixed listener and no new public port; a firewall that drops them leaves the video on the socket.
- **The audit is unchanged**: the row's `path` stays `local` or `channel`. The log says when a session's video went to the UDP path, with its addresses, and when it came back.

### Not built

A TURN relay (a new service at the hub: the operator's decision), a second try after a fallback, a media track with the browser's own jitter buffer and congestion control, the hub sharing its STUN address by itself (`SPACE_DESKTOP_STUN` is set by hand), and the mobile clients.

## Configuration

In `<workspace>/.env`, per machine:

```
SPACE_DESKTOP_ENABLED=1            # off by default
# SPACE_DESKTOP_MODES=video,pictures   # what this host offers; video needs an H.264 encoder
# SPACE_DESKTOP_MAX_WIDTH=1920     # the picture is scaled down to this; every preset stays under it, `full` only when set
# SPACE_DESKTOP_FPS=30             # most frames per second in video; pictures use at most 5
# SPACE_DESKTOP_BITRATE=8M         # the most video bitrate a session gets; the channel path starts lower and adapts
# SPACE_DESKTOP_VIEW_ONLY=0        # 1 = watch only: input is never injected
# SPACE_DESKTOP_PASSPHRASE=        # typed in the viewer before a session, as for the terminal
# SPACE_DESKTOP_IDLE=30m           # no input for this long ends a session; 0 = never
# SPACE_DESKTOP_MAX_SESSIONS=2     # open sessions plus unredeemed tickets
# SPACE_DESKTOP_UNLOCK=0           # 1 = a session unlocks a locked screen and the last one out locks it again (Linux);
#                                  #     set SPACE_DESKTOP_PASSPHRASE with it (#a-locked-screen)
# SPACE_DESKTOP_RELOCK_GRACE=30s   # after a dropped connection the screen stays unlocked this long for a reconnection; 0 = lock at once
# SPACE_DESKTOP_SOURCES=displays,windows   # what a viewer may pick besides the main display, where the helper can switch (macOS);
#                                  #     empty = the main display only (#sources)
# SPACE_DESKTOP_SIGN_IDENTITY=     # macOS: the codesign identity for the helper (an Apple Development or Developer ID
#                                  #     certificate in the login keychain); unset = ad hoc, every rebuild needs the grants again
# SPACE_DESKTOP_UDP=0              # 1 = offer the video a UDP path (WebRTC data channel), the socket staying the fallback (#the-udp-path)
# SPACE_DESKTOP_STUN=              # STUN servers for that path, comma separated (stun:host:3478, at most four); unset = this
#                                  #     machine's own addresses only: the same network or the mesh
# SPACE_DESKTOP_VIRTUAL=0          # 1 = Linux with nobody logged in: share a headless GNOME Shell's virtual screen, started on
#                                  #     demand as this user, instead of the machine's own; SPACE_DESKTOP_UNLOCK is ignored (#a-virtual-desktop)
# SPACE_DESKTOP_VIRTUAL_SIZE=1920x1080   # that virtual screen's size, from 640x480 to 7680x4320
```

A bad value is reported at boot and replaced by the default. Five wrong passphrases in a minute lock the check for a minute. At boot the host looks for its helper's requirements (on Linux: `/usr/bin/python3` with PyGObject, GStreamer, `pipewiresrc` or `ximagesrc`, and the first of `vah264enc`, `x264enc`, `openh264enc`; with `SPACE_DESKTOP_VIRTUAL` also `/usr/bin/gnome-shell` and `systemd-run`, and not the portal) and reports what is missing in the status; with no H.264 encoder it offers pictures only. On macOS it builds and signs the helper's bundle (the Swift compiler, `codesign`), then reads the Screen Recording and Accessibility answers and whose grants count.

## Trust boundary

Everything in the terminal's [trust boundary](terminal.md#trust-boundary) applies: same-origin on every request that opens or ends a session and on the upgrade, one-time tickets, off by default per machine, the optional passphrase, caps and idle, and audit without recording (one row per session in `desktop_sessions`: start, end, reason, path, mode, frames and bytes sent, the user agent; never a picture or a keystroke).

What the desktop adds:

- **A screen shows more than a shell.** Mail, chats, a password manager left open, notifications. Turn it on only where the panel's operator may see the screen.
- **Someone may be sitting at it.** A session is visible to a person at the machine. GNOME and macOS show their own sharing indicator; desktop notifications on session start and end for X11 and Windows are planned (not yet implemented). `SPACE_DESKTOP_VIEW_ONLY=1` makes a machine watch-only.
- **On a Mac the OS permissions belong to the helper, not to `bun`.** With identity `"helper"` Screen Recording and Accessibility are granted to "AI Space Screen", one program that only captures, encodes and injects the viewer's input; the agents' tools and tasks that `bun` runs no longer inherit them through the desktop. Grants given to `bun` before this change still apply to `bun` (the owner can switch them off), and where the helper cannot disclaim (identity `"parent"`) they are `bun`'s again and usable by anything ai-space runs, as before. A real `SPACE_DESKTOP_SIGN_IDENTITY` ties the grants to that certificate and the bundle id: whoever can sign with it can make a program that inherits them. On Wayland the restore token is a standing grant: it sits in the workspace's data directory, readable by the operator's user only.
- **A window source shows what the screen may not.** A window covered by another, or on another Space, can be captured; titles of every window are listed to the viewer that asks. Both go only to a viewer the host already lets see its screen, and never into a log or the audit row; `SPACE_DESKTOP_SOURCES` narrows them ([Sources](#sources)).
- **Input goes where the operator's hands would.** The helper injects into the user's session, never into a lock screen or the secure desktop. A paste is typed as keys into whatever has focus, as hands would type it; the host's clipboard is never read or written.
- **Unlocking is the operator's choice, per machine.** Off by default. With `SPACE_DESKTOP_UNLOCK=1` a session unlocks a locked screen without its password and locks it again when the last session ends, after the relock grace when that session dropped ([A locked screen](#a-locked-screen)); the passphrase is then the gate the lock screen was. A machine that leaves it off is never unlocked by ai-space. Any viewer allowed input can lock the screen.
- **The UDP path is set up only through the session's socket** and carries only frames and acknowledgements; its trust rules are in [The UDP path](#trust).
- **A virtual desktop is a desktop running as the Server's user.** Whoever may open a session (the same gates as any: the panel's sign-in or a hub's `desktop` scope, same origin, ticket, passphrase) gets a graphical session as that user, with that user's files and programs: the same power the [terminal](terminal.md) gives, through a screen. It has no lock screen to stand in the way, so `SPACE_DESKTOP_PASSPHRASE` is the gate there too. Nobody at the machine sees it: it is not on any physical screen, and GNOME's sharing indicator is drawn only on the virtual one. Its apps keep running between sessions until the unit is stopped.
- **The `desktop` scope is its own.** [peers.md](peers.md#trust-boundary) says the hub holds a shell on every peer; with this it also holds every screen whose machine enables one.

What the desktop does not do: record, screenshot, transfer files, read the clipboard, carry sound, wake a sleeping machine, answer the portal's first consent dialog, or unlock a locked screen unless the machine's operator turned that on.

## Routes

| Route | Purpose |
| --- | --- |
| `GET /api/desktop` | status (`here`: the panel asking is on this very machine, by the same test that opens apps on loopback (`hosts.ts` `localViewer`: a loopback peer, no proxy's forwarding header, a person's client, not a `/api/peer/*` call), whether or not `SPACE_LOCAL_OPEN` hands out loopback addresses; false through a tunnel, a hub or a peer; enabled, what is missing, modes, encoder, limits, view-only, passphrase set, `platform` and `supported`, whether this system has a desktop host (Linux, macOS), both given whether or not the desktop is enabled, `locked` true, false or null for unknown, `unlock`, `lockable` (the viewer's lock locks this screen: Linux), `qualities` (`full` only where it sends more than `sharp`), `sources` where the helper can switch and the operator offers some, `program` on a Mac), the machines with their `enabled` and health and, for a peer, `link` when known (`mesh-direct`, `mesh-relay` or `hub`, from the mesh status and the peer's connection: [mesh.md](mesh.md)), open sessions (with their quality), recent audit rows |
| `POST /api/desktop/sessions` | `{ quality?, display? \| window? }` → `{ id, ticket, expiresIn, modes, quality }`; `x-desktop-passphrase` when set; same-origin. Through a peer the body is forwarded unchanged |
| `DELETE /api/desktop/sessions/:id` | end a session; same-origin |
| `GET /api/desktop/ws?ticket=` | the session's socket; same-origin, ticket redeemed once |
| `GET /api/peers/:peer/desktop`, `POST …/sessions`, `DELETE …/sessions/:id`, `GET …/ws` | the same on a peer: forwarded, the socket bridged over the channel |
| `GET /api/peer/desktop`, `POST /api/peer/desktop/sessions`, `DELETE /api/peer/desktop/sessions/:id`, `GET /api/peer/desktop/ws` | this space as a peer, under the `desktop` scope, present only while the desktop is enabled here |

## Module layout

```
src/space/desktop/   index.ts (exports), config.ts (SPACE_DESKTOP_*), helper.ts (the probe of the helper's
                     requirements on this host, start one helper, its record stream, its stdin), linux_helper.py (portal or X11,
                     GStreamer pipeline with a valve, input), macos_helper.swift (ScreenCaptureKit, VideoToolbox,
                     JPEG, CGEvent, disclaiming its parent, sources), macos.ts (compile it into the "AI Space Screen"
                     bundle on first use and sign it, its probe; macos.test.ts),
                     protocol.ts (frame header, shared with the viewer),
                     service.ts (sessions, cap, idle, pacing, the lock around a session and
                     its grace after a drop, the background rate of a hidden page, the frame size limit, sources),
                     rate.ts (quality presets, bitrate adaptation; rate.test.ts), udp.ts (the UDP path: werift's answer
                     to the viewer's offer, the data channel), screen-lock.ts (loginctl;
                     screen-lock.test.ts), virtual.ts (the headless GNOME Shell's unit for SPACE_DESKTOP_VIRTUAL;
                     virtual.test.ts, which also covers the Linux probe), store.ts (audit rows),
                     api.ts (routes, the hub bridge), desktop.test.ts (with fake_helper.ts, which also stands in for
                     the sources contract, and a fake screen lock)
src/space/peers/scopes.ts   the desktop routes under the new `desktop` scope
src/web/remote-desktop/Desktop.tsx, DesktopViews.tsx, desktop-icons.tsx, desktop-rules.ts, desktop-player.ts
                            the viewer (home, session, toolbar; rules; decoders, canvas, input, acknowledgements)
src/web/remote-desktop/desktop-preview*.ts(x)   the viewer's local review page over fixtures (`bun run preview:desktop`)
```

## Failure modes considered

- Missing requirements: the probe's list in the status and the picker ("install gstreamer1.0-plugins-ugly for video"); pictures only without an encoder; no session at all without capture.
- The portal dialog is declined, or nobody answers it within 90 seconds: the session ends with that reason.
- The screen is locked when a session opens: refused with `screen locked`, or with unlocking on unlocked first; an unlock that does not take within five seconds ends the session with `screen locked: unlock failed`.
- The screen locks during a session: the portal ends the stream and the helper exits with its reason.
- The viewer leaves while the screen unlocks: the helper is never started, and the screen locks again (after the grace when the socket dropped).
- The viewer's network drops: the host keeps an unlocked screen unlocked for the grace and the viewer reopens the session within it, keeping its last picture; a viewer that does not come back leaves the screen to lock when the grace runs out.
- The viewer's page is hidden for hours: the helper runs at 2 fps, nothing more; the idle limit ends the session as for a visible page.
- A frame too big for the path (a native keyframe of a busy screen at a high bitrate, a large JPEG): never sent; the bitrate halves and a keyframe is asked for; at the floor, pictures, and where those do not fit either, the end with `frames too large for the path`.
- A window source closes, or a display goes away: the capture falls back to the main display and the viewer says so; the session goes on.
- A Mac's helper is rebuilt with an ad hoc signature: its grants are gone; the status says "the helper was updated" and what to switch off and on.
- The helper cannot disclaim its parent (the private symbol is missing on a later macOS): it runs as before, under `bun`'s grants, and the status names `bun`.
- ai-space stops or crashes after unlocking: a stop locks the screen again; a crash (no stop) leaves it unlocked until someone locks it, the screen's own idle lock included.
- A slow path: the budget fills, the helper holds, the bitrate steps down, the delay shows it; the operator can pick `smooth` or switch to pictures.
- The viewer's decoder errs or falls behind: it asks for a keyframe and drops what it has.
- The helper crashes: the session ends with its last error line.
- A virtual desktop next to a person's GNOME session of the same user: refused with words that say to turn `SPACE_DESKTOP_VIRTUAL` off; no second shell starts.
- The virtual screen does not start (`systemd-run` fails, the shell exits, no name within 15 s): the session ends with that reason and the unit's journal to read (`journalctl --user -u ai-space-virtual-desktop`); a shell still starting is waited for by the next session, not started twice.
- The virtual screen's shell stops during a session (the unit stopped, a crash): the helper sees its name leave the bus and the session ends with `the virtual screen stopped`; the next session starts it again, without the windows that were open.
- ai-space restarts: helpers are sent `{"type":"quit"}` and then terminated with `proc.kill()` after 1500 ms if still running; rows left open are marked `lost` at the next boot.
- The UDP path never comes up (a firewall, NATs that do not pass, a browser without WebRTC), closes or stalls: the frames are on the socket, or go back to it from a keyframe, and the connection info says why ([The UDP path](#the-udp-path)).

## What this does not decide

- **Machines without ai-space.** The host side is part of ai-space; a machine that does not run it is reached with an ordinary remote-desktop client, outside the panel.
- **A TURN relay and a WebRTC media track** for the UDP path ([Not built](#not-built)).
- **A resolution ladder** (the width is fixed per session), **sound**, **the clipboard both ways** (a paste is typed; nothing is copied back), **several monitors at once** (one source at a time is built, [Sources](#sources)), **sources on Linux**, **the phone layout** and **native viewers**: each a later addition on the same socket.

### A virtual display on a Mac (not built)

Linux has one ([A virtual desktop](#a-virtual-desktop)). On a Mac, a virtual display is a screen that exists only in software: macOS lays windows out on it and ScreenCaptureKit captures it like any other display. It would give a headless Mac or a closed lid a real desktop of a chosen size, a screen shaped like the viewer's window (nothing letterboxed, text drawn at the viewer's density), and a private workspace off the physical screen. What it takes: a private API (`CGVirtualDisplay`, `CGVirtualDisplayDescriptor`, `CGVirtualDisplayMode`, `CGVirtualDisplaySettings` in CoreGraphics since macOS 11, no headers; declared by hand; changed between releases, so `#available` paths and a fallback to the main display), used by Apple for Sidecar and AirPlay to Mac and by BetterDisplay and DeskPad (open source, a good reference). The display lives as long as the object that made it, so it would belong to a process that outlives sessions (the Server or a small agent of its own), not the per-session helper. Costs: a display left behind after a crash until its process dies, macOS rearranging windows when it comes and goes, private-API risk on every macOS update (a Mac App Store build could not use it; ai-space does not ship there). The hardware alternative is an HDMI dummy plug. If built, the same contract carries it: a `sources` entry with `"virtual": true` and `{"type":"source","display":<its id>}`.

## Rollout

1. **Wayland host, local viewer, pictures**: the portal, the restore token, input, the socket, pacing. Needs no installs.
2. **Video** on the same host: `x264enc`, the SPS check, keyframes on request. Measure the delay locally and behind a 130 ms `tc netem`.
3. **Peers over the channel**: the `desktop` scope, the four peer routes.
4. **macOS host** (implemented): the ScreenCaptureKit and VideoToolbox helper compiled on first use into its own app bundle, the permission requests and status, sources. Still open: a session from the LaunchAgent's Server with "AI Space Screen" granted, real window capture and input into a window, the lock screen, a step in `setup` that explains the grants.
5. **The UDP path** (implemented, off by default): same network and the viewer's own machine verified; across NAT, through a hub and on Linux still open.
6. **X11 and Windows hosts**, **the mesh path**, the phone layout.
