# Desktop on macOS: the helper's own identity, frame rate, native width, sources

Notes for merging into [desktop.md](desktop.md). They describe what `macos_helper.swift`, `macos.ts` and `helper.ts` do on the branch `feat/desktop-mac-helper`. The service and viewer wiring for sources and `fps` is a later step.

## The helper is its own program for macOS's permissions

Before, Screen Recording and Accessibility were granted to `bun`, because the helper was a child of the Server and macOS (TCC) checks the *responsible process*. A `bun` that was replaced lost the grants, and every program `bun` ran inherited them. Now the helper is an app of its own, and macOS checks the grants against it.

**The bundle.** The first probe compiles `macos_helper.swift` (`swiftc -O -swift-version 5`, as before; the Command Line Tools suffice) into `<workspace>/run/desktop/AI Space Screen.app`:

```
AI Space Screen.app/Contents/Info.plist      CFBundleIdentifier dev.ai-space.screen, CFBundleName and
                                             CFBundleDisplayName "AI Space Screen", LSUIElement (no Dock icon),
                                             SpaceSourceHash (first 16 hex of the source's SHA-256),
                                             SpaceSignIdentity, purpose strings
AI Space Screen.app/Contents/MacOS/ai-space-screen
AI Space Screen.app/Contents/PkgInfo
AI Space Screen.app/Contents/_CodeSignature/
```

- **One fixed path.** TCC lists a program by its bundle, and ad hoc signed code by path and code hash, so the path carries no hash. A changed source (or a changed signing identity) builds and signs a new bundle in `run/desktop/.build-<pid>-<random>/`, sets the old bundle aside (`.old-<random>.app`), renames the new one in and removes the old one. Only between the two renames is the path free. Concurrent callers in one process share one build. An unchanged source leaves the bundle as it is, with the same signature and so the same grants, across Server restarts and `bun` upgrades. Bundles set aside, half-finished builds and the bare `macos-helper-<hash>` binaries of earlier releases are removed.
- **Signing.** `codesign --force --sign <identity> --identifier dev.ai-space.screen <bundle>`, where the identity is `SPACE_DESKTOP_SIGN_IDENTITY` when set (read from the Server's environment by `probeHost`; `config.ts` does not list it yet), else ad hoc (`-`). With a real identity (an Apple Development or Developer ID certificate in the login keychain) the designated requirement is the identifier plus the certificate, so a rebuilt helper keeps its grants. Signed ad hoc, the requirement is the code's hash: every rebuild needs the grants again. The keychain may ask once to let `codesign` use the key.
- **"The helper was updated".** When an ad hoc bundle replaces an older build, `run/desktop/screen-updated` is written. While it is there and a grant is missing, the status says *"the helper was updated; allow AI Space Screen again in System Settings → Privacy & Security → Screen & System Audio Recording (switch it off and on again; if it stays off, remove it with − so that ai-space asks again), then restart ai-space"* (and the same for Accessibility). The file is removed once a probe sees both grants.
- **Purpose strings.** `NSScreenCaptureUsageDescription` and `NSAccessibilityUsageDescription` are in the Info.plist, but Apple documents neither for macOS, and macOS's prompts for these two grants show no purpose string. They do no harm and may be read by later systems.

**The responsible process.** Being a bundle is not enough: a process that `bun` spawns is still attributed to `bun`. On start, and before anything else, the helper checks for `SPACE_HELPER_DISCLAIMED` in its environment. When the variable is absent, the helper re-executes its own executable in place: `posix_spawn` with `POSIX_SPAWN_SETEXEC` and `responsibility_spawnattrs_setdisclaim(&attr, 1)`, with `SPACE_HELPER_DISCLAIMED=1` set in the new environment. SETEXEC makes `posix_spawn` behave as `exec`. The pid, the parent, the process group and the stdin, stdout and stderr pipes stay the same, so ai-space keeps talking to the same process and its process-group kill still works. The function is private but stable. It is found with `dlsym(RTLD_DEFAULT, …)`, as LLDB (`PosixSpawnResponsible.h`), Chromium (`base/process/launch_mac.cc`), Qt Creator and iTerm2 find it (iTerm2 uses the same SETEXEC form). If the symbol is missing or the re-exec fails, the helper carries on as before, and the parent's grants count.

The helper then asks `responsibility_get_pid_responsible_for_pid(getpid())` (also private, found the same way). If the answer is its own pid, its identity is `"helper"`; otherwise `"parent"`. Without that symbol it trusts the marker. `--probe`, `--request-permissions` and `ready` carry `identity`, and the status names the program to grant: "AI Space Screen" for `"helper"`, `bun` for `"parent"`.

**Verified on a MacBook Pro running macOS 27.0 (2026-12-08), without prompts, `tccutil` or `sudo`:**

| Run | pid seen by the parent | `responsible` pid | `CGPreflightScreenCaptureAccess` / `AXIsProcessTrusted` |
| --- | --- | --- | --- |
| A test binary started from a terminal, without disclaiming | n/a | the terminal's | true / true (the terminal's grants) |
| The same binary, disclaimed | n/a | its own pid | false / false (its own, never granted) |
| The helper bundle's `--probe`, spawned by `bun -e` | 26497 | 26497 (`identity: "helper"`, `bundle: "dev.ai-space.screen"`) | false / false |
| The same, with `SPACE_HELPER_DISCLAIMED=1` preset | n/a | the parent's (`identity: "parent"`) | true / true |

`codesign -dv` on the bundle reads `Identifier=dev.ai-space.screen`, `Format=app bundle with Mach-O thin (arm64)`, `Signature=adhoc`, `Info.plist entries=13`, and `codesign --verify --strict` passes.

**Only the owner can confirm, at the Mac:**

- that `--request-permissions` (run by the boot probe when a grant is missing) lists "AI Space Screen" rather than `bun` in both Privacy & Security lists;
- that after granting both, a session captures and its input works, from the LaunchAgent's Server;
- how System Settings treats a rebuilt ad hoc bundle: whether switching it off and on is enough, or it must be removed and added again;
- whether a real `SPACE_DESKTOP_SIGN_IDENTITY` keeps the grants across a rebuild.

**The trust boundary changes for the better.** The grants now belong to one program that only captures, encodes and injects input. Agents' tools and tasks run by `bun` no longer inherit Screen Recording or Accessibility through the desktop. Grants given to `bun` earlier still apply to `bun`: the owner can switch them off.

## `fps`: a lower frame rate on a running session

The service sends `fps` 2 while the viewer's page is hidden, then the session's own rate followed by a `keyframe` when it shows again.

stdin: `{"type":"fps","fps":N}` with N from 1 to 120. From then on the helper delivers at most N pictures a second; a later `fps` with the session's own rate restores it. There are two layers. ScreenCaptureKit's `minimumFrameInterval` is changed on the running stream (`updateConfiguration`; if that is refused, a line goes to stderr and nothing else changes). The pipeline's own pacing, which already spaced frames by `1/fps`, follows N as well, so every source honours it, the test pattern included. The encoder's expected frame rate follows too. Pictures stay capped at 5 a second. Values that are not numbers, or are out of range, are ignored, as is any unknown command.

## A native-width picture

`--max-width` (from `helper.ts`, up to 16384) is the only width limit the helper takes, and the source's size is its **pixel** size (the display mode's `pixelWidth`, not `SCDisplay.width`, which is in points). A "full" preset can therefore ask for the display's own width, such as 2880 on a 15-inch Retina MacBook Pro or 3456 on a 16-inch MacBook Pro. `--probe` gives `pixelWidth`, `pixelHeight`, `pointWidth` and `pointHeight` for the main display (`width` and `height` keep their meaning: pixels). `probeHost` passes them on as `display: { width, height, pixelWidth, pixelHeight }`. The same pixel size is in the probe and in `HostProbe` as `screenWidth` and `screenHeight`: the names helper.ts reads to decide whether to offer the `full` preset.

`ready` and every `source` event carry `sourceWidth` and `sourceHeight`: the captured source's own size in pixels, before scaling, next to `width` and `height` of the picture sent.

**Pictures stay small.** `--pictures-max-width N` (`HelperOptions.picturesMaxWidth`) scales each JPEG to at most N pixels wide (CoreGraphics, medium interpolation); video keeps the full width. The service passes it when the video width is larger (typically 1920), so a picture fits a channel message (1 MiB). At 2880×1800 with N = 1920 the test pattern's JPEG is 1920×1200 and under 1 MiB.

One limit the encoder sets: VideoToolbox's H.264 encoder creates a session for a 5120-wide picture, but then fails on every frame (`-12915`). The picture is therefore also kept within level 5.1/5.2's frame size: at most 4096 pixels wide and 36864 macroblocks (a 5K display becomes 4096×2304, which encodes at level 5.2). If an encoder still fails before its first frame, the session switches to pictures (a `mode` event) instead of going silent.

**Profile.** Up to 1080p (8160 macroblocks) the profile stays constrained baseline, which every decoder takes, as before. Above that it is **constrained high**: High profile with constraint_set4 and constraint_set5, which means no B-frames. Frame reordering stays off, and ffprobe reads `has_b_frames=0`, the low-latency decode the viewer depends on. The level is automatic. Measured with the test pattern (random 16-pixel blocks every frame, the worst case) at 8 Mbit/s and 30 fps:

| Picture | Profile (SPS) | Keyframe size |
| --- | --- | --- |
| 2880×1800 | constrained baseline, level 5.1 (`42c033`) | ~220 KB |
| 2880×1800 | constrained high, level 5.1 (`640c33`) | ~93 KB |
| 3456×2234 | constrained high, level 5.1 (`640c33`) | ~128 KB |
| 4096×2304 (a 5K display) | constrained high, level 5.2 (`640c34`) | ~146 KB |

VideoToolbox accepts constrained baseline at these sizes too, but its keyframes are more than twice as big at the same bitrate. Those are the seconds of stall on the channel that desktop.md warns about. The viewer reads the codec string from the SPS, so `avc1.640c33` needs no change there.

**Frame size.** A channel message holds at most 1 MiB, and the local socket 4 MB. `kVTCompressionPropertyKey_DataRateLimits` now holds two limits: twice the average bitrate per second, as before, and at most 900 KB in any quarter second, so even a keyframe at a high bitrate fits one channel message. At the channel's starting 3 Mbit/s the per-second limit is 750 KB anyway; the first keyframe at 2880×1800 measured about 93 KB at 8 Mbit/s with the worst-case pattern. As a last guard an access unit over 3.5 MB is dropped before stdout and the next picture made a keyframe (the service also drops an oversized frame, halves the bitrate and asks for a keyframe); none was dropped in testing. With real screen content (text, flat areas) keyframes are smaller than with the random pattern.

## Sources: more than the main display

The helper can capture any display or one window. The contract:

| | |
| --- | --- |
| `--list-sources` | one JSON line, the same body as the `sources` event below, then exit. No prompt. |
| stdin `{"type":"sources"}` | answered by the event `{"type":"sources","displays":[{id,name,width,height,pixelWidth,pixelHeight,main}],"windows":[{id,app,title,width,height,onScreen}]}`. Displays come from CoreGraphics (no permission needed); `width` and `height` are points. Windows come from `SCShareableContent` and need Screen Recording: without it, `windows` is `[]` and `"windowsNeed":"screen"`, and macOS is not asked. If the listing fails, `windowsError` says why. Windows listed: layer 0, at least 100×60 points, on screen or titled, not the helper's own, not the system's chrome (Dock, Window Manager, Control Center, menu extras, Notification Center, Spotlight, wallpaper, login window, screenshot UI, input menus). |
| `--display ID` / `--window ID` | what to capture first (`helper.ts`: `capture: { display } \| { window }`); default the main display. |
| stdin `{"type":"source","display":ID}` / `{"type":"source","window":ID}` | switch on the running session. |
| event `{"type":"source","display":ID \| "window":ID,"width":W,"height":H,"sourceWidth":SW,"sourceHeight":SH,"reason"?:…}` | after every switch: what is captured now, and the picture's new size. The encoder was rebuilt for that size, and the next frame is a keyframe. `reason` appears when the source is not what was asked for, or changed by itself: `no display ID`, `no window ID` (the main display instead), `window closed`, `resized` (the window changed size: same window, new size), or a capture that stopped or did not start. |
| `ready` | now also carries `display` or `window` (the first source), `sourceWidth` and `sourceHeight`, `identity`, `profile` (`constrained-baseline` or `constrained-high`), and `sourceReason` when the first source asked for was not found. |

A window closing is **not** an `error` event, because the service ends the session on `error`. It is a `source` event with `reason: "window closed"`, and the session goes on with the main display. The service can show the reason in words ("the window closed").

**Input follows the source.** Pointer fractions (0 to 1) map onto the chosen display's global frame (`CGDisplayBounds`), or onto the window's frame as the window server reports it at that event (`CGWindowListCopyWindowInfo`), so a window that moved is still hit. With a window as the source, the first click, key press or paste after a switch brings its app to the front and raises that window (Accessibility: the app's `AXFrontmost`, the matching window's `AXRaise`; then `NSRunningApplication.activate`), so keys go to it. A window source is checked once a second: when it is gone, the capture falls back to the main display; when its size changed, the capture restarts at the new size. A display that disappears (its stream stops) also falls back to the main display; only the main display's stream stopping ends the session.

**Implementation.** A switch stops the `SCStream` and starts one with the new filter: `SCContentFilter(display:excludingWindows: [])` or `SCContentFilter(desktopIndependentWindow:)`. A window's pixel size is its frame times the filter's `pointPixelScale` on macOS 14 and later, and the main display's scale before that. Pictures of the old size still in flight are dropped.

**Tested without Screen Recording** (`macos.test.ts`): `--test-pattern --fake-sources` stands in for two displays (1: 1920×1080, main; 2: 1440×900 points, 2880×1800 pixels) and two windows (101 "Notes" 800×600; 102 "Closes soon", which closes 1.5 s after it is chosen). The tests cover the list (CLI and event), start on a window, switches to a display and to a window, an unknown id, the window closing, the keyframe and SPS size after each switch, and no `error` along the way. **Not verified, because it needs the grant:** real window and display capture, window listing, input mapping onto a window, the raise, the resize restart, and a real window closing.

## A virtual display (not built)

A virtual display is a screen that exists only in software: macOS lays windows out on it and ScreenCaptureKit captures it like any other display. What it buys:

- **A headless Mac, or a closed lid.** A Mac mini with no monitor, or a MacBook with its lid shut and no external display, has no usable screen to capture. Today the session shows a small default framebuffer, or nothing. A virtual display gives it a real desktop of a chosen size.
- **A screen shaped like the viewer.** The display's size and scale could follow the viewer's window (a 16:10 laptop viewing a 21:9 host, a phone in portrait), so nothing is letterboxed and text is drawn at the viewer's density rather than scaled down.
- **A private workspace.** Windows moved to the virtual display are not on the physical screen in front of someone else.

What it takes:

- The API is private: `CGVirtualDisplay`, `CGVirtualDisplayDescriptor`, `CGVirtualDisplayMode` and `CGVirtualDisplaySettings` in CoreGraphics, since macOS 11, with no headers. They are declared by hand, in Objective-C or in Swift through `@objc` protocols and `NSClassFromString`. Apple uses them for Sidecar and AirPlay to Mac. They have changed between releases (`applySettings:` and HiDPI flags), so the helper needs `#available` paths and a fallback to the main display.
- The display lives as long as the object that created it, so it would belong to a process that outlives the sessions: the Server or a small agent of its own, not the per-session helper. Otherwise each session would make windows jump between displays.
- Who already does it: BetterDisplay and DeskPad (DeskPad is open source Swift and a good reference for the declarations); some remote-desktop hosts offer headless resolutions the same way. The hardware alternative is an HDMI dummy plug.
- Costs: a display that remains after a crash until the process dies; macOS rearranging windows when it appears and disappears; private-API risk on every macOS update. A Mac App Store build could not use it, but ai-space does not ship through the store.

Recommendation: decide after sources are wired, since the same `source` contract would carry it (`{"type":"source","display":<virtual id>}`) and a `sources` entry with `"virtual": true`.

## For the integrator

- `HostProbe` (`helper.ts`) gained optional `identity`, `program`, `helperApp` and `display`; nothing existing changed meaning. The service can show `program` in the Mac's "off" disclosure ("switch on AI Space Screen") in place of today's text about granting `bun`.
- `SPACE_DESKTOP_SIGN_IDENTITY` is read by `probeHost` from the Server's environment; `config.ts` and the configuration block in desktop.md may want to list it.
- desktop.md's lines about `bun` holding the grants ("Shape", "Permissions → macOS", "Trust boundary", the viewer's "off" disclosure) need the new wording above. The bullet "Not to `bun` any more" belongs in the trust boundary.
- `HelperOptions.capture` and the stdin commands `fps`, `source` and `sources` are ready for the service; the helper ignores any command it does not know, so an older service is unaffected.
