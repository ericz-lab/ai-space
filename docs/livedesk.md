# Live Desk: an assistant that hears, sees and acts on this screen

## Problem

The assistant today is turn based: the person speaks or types, a model answers, tools run one after another while everything waits. Working at a computer is not like that. The person wants to keep talking while the assistant works, correct it halfway, and see what it is doing on the screen itself.

## Decision: one realtime model on a standing connection

One realtime multimodal model (Gemini Live first) takes the microphone's audio and the screen's pictures as they come, speaks back in audio, and calls tools **without waiting for them**. The person can speak over it at any time; what it was saying and doing is dropped.

Three conditions, each checked in the tests of the part that owns it:

1. **Continuous input.** Audio goes up as recorded; the screen goes up as low-rate frames whenever the picture changes, not once per step.
2. **Native audio.** No speech-to-text step in front of the model, no text-to-speech behind it.
3. **Nothing blocks.** The session's event loop never awaits a tool. Tools run in an action queue beside it; each result goes back when its tool ends, mostly `when_idle` ([Tools](#tools)).

## Shape

```
client (Electron)                         Server on the same machine                         vendor
  mic 16 kHz PCM ─────────┐               ┌─ session core (src/space/livedesk/session.ts)
  speaker ◄── PCM ────────┼═ WS /api/     │    event loop: never awaits a tool
  overlay: captions,      │  livedesk/    │    action queue: serial lane + background lane ══ RealtimeSession ══ Gemini Live
   pointer, boxes, notes ◄┘  live ════════┤    interrupts: speech, hotkey, the person's own input      (through the gateway's
  hotkeys: start, stop                    │                                                             realtime kind)
                                          └─ DeskHost (src/space/livedesk/host.ts)
                                               the desktop helper (docs/desktop.md): frames, screenshots,
                                               input, accessibility tree
```

The contract between the parts is `src/space/livedesk/types.ts`. Nothing else is shared.

## Reading the screen: three layers

| Layer | What | When | Why |
| --- | --- | --- | --- |
| Continuous | JPEG frames, at most one a second, only when the picture changed, about 1024 px wide | always, except while the model works through a task ([Speed](#speed)) | the model keeps watching |
| Sharp | one JPEG screenshot at 1280 px (`SHARP_WIDTH`) | after each batch of actions, once the screen settled, or when the model asks | coordinates from low-rate frames miss small targets |
| Structure | the accessibility tree of the frontmost app, or of a named one behind it | when the model asks (`ui_snapshot`) | exact targets without guessing pixels; acting through it moves no pointer |

The sharp screenshot is 1280 px wide: menu and button text stays readable at that width (the first run read a flight number off such a frame), and it is about half the bytes of 1920 px, which the model resamples to its own token budget anyway. How it goes up is `SHARP_VIA` in session.ts:

- `video` (the default): as one full-size frame of the realtime video stream (`sendFrame`), right before the results it carries. Realtime input never cuts the model off, so it waits for no quiet and opens no client turn; so after an action the newest video frame is the sharp one. The cost: realtime input is not ordered against the tool response, so the model may read the frame a moment after the result, and each result says the frame was sent. The `turn` mode was the likely reason, in the run of 2026-12-15, that the model sat 18 to 35 s after `when_idle` results: Google's reference says a client turn with `turnComplete: false` makes the server wait for more before it generates.
- `turn`: as a client turn with a line of text (`sendImage`). On Google's Live API a client turn cuts off what the model is generating, so a screenshot ready while the model speaks waits until there has been no speech for 300 ms (`QUIET_MS`) or its turn completed, at most 1.5 s (`QUIET_CAP_MS`), then goes anyway.

After a batch that acted on the screen (input, an element action, `open_app`; in the background as in the foreground), the screenshot first waits for the screen to settle: until no low-rate frame has come for 800 ms (`SETTLE_MS`, a frame comes only when the picture changed), at most 1.5 s from the batch's end (`SETTLE_MAX_MS`). `screenshot()` alone is taken at once. A screenshot not taken within 3 s (`SHOT_TIMEOUT_MS`) lets its held results go with a note that there is no screenshot. An older connection's waiting pictures are dropped. The low-rate frames are never held. The screenshot never makes the model answer by itself: what makes it go on is the tool result sent right after it ([Tools](#tools)).

### The accessibility tree

Follows the snapshot → ref → act → snapshot again loop of [agent-desktop](https://github.com/vercel-labs/agent-desktop):

- A snapshot lists the frontmost app's tree. By default only nodes that can be acted on, and the containers that lead to them. At most 400 nodes; `complete: false` says it was cut, and `root` drills into one part.
- Every node that can be acted on gets a ref `@<snapshot id>:e<n>`. So does every container listed whose children were cut, with no `actions`: such a ref is only for `root` (`ui_act` on it says so). A ref belongs to its snapshot. The host keeps the last four snapshots; an older or changed target answers `STALE_REF`, and the model takes a new snapshot.
- The focused element has a query of its own (`DeskHost.axFocused`, the helper's `ax` op `focused`) that makes no snapshot: it is asked before every typed line, and must not push the model's own snapshots out of the last four.
- `ui_act` uses the accessibility action itself (macOS `AXPress`, `AXValue`, `AXFocused`, `AXShowMenu`; Linux AT-SPI `Action`, `EditableText`, `Value`). No pointer moves and no window is brought forward.
- An app whose tree is empty or useless (a canvas, many Electron apps before they are asked) falls back to the sharp screenshot and `computer`.
- macOS: `AXUIElement` in the desktop helper, which already holds the Accessibility grant for input. Linux: AT-SPI over the session bus. Windows has no desktop helper yet, so no Live Desk.

## Two pointers

The person keeps working while Live Desk acts. Their mouse pointer and their keyboard focus stay theirs; the assistant has a pointer of its own, which only the overlay draws (from `ActionEvent.at`). The first real run (2026-12-15) did the opposite: the model opened TextEdit with cmd+space, typed into Spotlight and pressed Return through the HID event tap, taking the person's keyboard, and any click would have moved their pointer. The owner's rule since: "there must be two pointers; it must not take my mouse".

**Background** is the default. It means: nothing goes through the system's own pointer or keyboard focus. In order of preference, as the prompt tells the model:

1. `open_app(name)` opens or finds an app without activating it (macOS `NSWorkspace.openApplication` with `activates = false`; an app already running is only looked up). Never Spotlight, the Dock or Launchpad. The app becomes the session's target app.
2. `ui_snapshot(app=…)` reads that app's tree while it stays behind the person's, and `ui_act` acts on its refs (`AXPress`, `AXValue`, `AXFocused`, `AXSelected` or `AXPick`, `AXConfirm`, `AXRaise`…): no pointer moves, no app is activated.
3. `computer(commands, app?)` for what the tree cannot do: every line goes to that one app's process (`CGEvent.postToPid`), its location set on the event and the window it is for in the event's window fields (`kCGMouseEventWindowUnderMousePointer`, `…ThatCanHandleThisEvent`), but the cursor is not warped and nothing is posted at the HID tap. The target is `app`, else the app `open_app` opened, else the app in front. Coordinates are still the 0 to 1000 grid of the screen as the screenshots show it. Before each pointer line the window at that point is asked (`DeskHost.windowAt`): it must be one of the target's own windows, visible there (not minimised, not covered by another app's window, the menu bar or the Dock), or nothing is sent and the model is told why. Text is typed only after the target's own focused element (`axFocusedIn`, not the system's) was checked not to be a password field; a host that cannot ask fails closed. The deny list is checked against the target app.
4. When none of these can do a step, the model says so and asks the person.

**By request.** Some things the person asks for are not input for one app at all: "go to the desktop", "switch to Safari", "hide this window", "put it on the left half". In the first voice session through the client (2026-12-16) the person said "回到桌面" (go to the desktop); the model sent `key f11` with `computer`, which in the background went to the frontmost app's pid (the Claude app), did nothing, and answered ok; the model then told the person that "system permission limits" stopped it, which no result had said. Two rules since:

- Changing what is in front, when the person asked for exactly that, is not taking their pointer: it is the request. `desk(action, app?)` does it, without `SPACE_LIVEDESK_FOREGROUND`, by one system API in the helper each time (no keystroke, the pointer never moves): `show_desktop` (every ordinary app with a window on screen is hidden, `NSRunningApplication.hide`, except the Finder and the AI Space client, whose overlay Live Desk draws; then the Finder is activated), `activate` (bring an app to the front, launching it when it is not running), `hide`, `unhide`, `minimize` / `unminimize` (`AXMinimized`), `fullscreen` / `exit_fullscreen` (`AXFullScreen`), `place` (`AXPosition`, `AXSize`: left, right, top or bottom half, maximize or center within the screen's visible area), `close_window` (the window's `AXCloseButton`) and `quit` (`terminate`, never forced). The last two may lose work, so the tool asks the person itself (`ctx.confirm`, in the model's words when it gives them) and does nothing without a yes. The tool's description says to call it only when the person asked for exactly this, never as a step of another task (`open_app` stays the way to work in an app behind theirs). The deny list applies to the app named, or to the app in front when none is. `show_desktop` names no app. The person's own input does not pause it; a pause they asked for does.
- `computer` in the background refuses a batch with a system shortcut before anything is sent (`SYSTEM_CHORDS` in tools/computer.ts): the result says what it is and names the `desk` action that does it, or says there is none and the model should tell the person plainly. Media, volume and brightness keys are not keys of the language at all. Every result that says something did not take ends with "do not guess at a reason, and do not tell the person it is a permission problem unless a result says NO_PERMISSION", and the prompt says the same: say what the result said, and what the person can do themself.

| Refused in the background | What it is | `desk` |
| --- | --- | --- |
| `cmd+space`, `cmd+alt+space` | Spotlight, a Finder search | none |
| `ctrl+space`, `ctrl+alt+space` | the input source | none |
| `cmd+tab`, `cmd+shift+tab` | the app switcher | `activate` with the app |
| `ctrl+up`, `ctrl+down`, `ctrl+left`, `ctrl+right`, `f3` | Mission Control, App Exposé, Spaces | none |
| `f11`, `cmd+f3` | Show Desktop | `show_desktop` |
| `ctrl+f2`, `ctrl+f3` | the focus to the menu bar or the Dock | none (the menu bar is in `ui_snapshot`) |
| `cmd+shift+3`, `4`, `5`, `6` | system screenshots | none (`screenshot` is the model's own) |
| `cmd+alt+esc`, `ctrl+cmd+q`, `cmd+alt+d` | Force Quit, lock screen, the Dock's hiding | none |
| `cmd+q` | the app's own, but it quits without asking the person | `quit` (asks first) |

App-level chords (`cmd+h`, `cmd+m`, `cmd+w`, `ctrl+cmd+f`) are the app's own menu items and still go to the app. Other function keys go too (an app may use them). In the foreground, with the person's leave, nothing is refused: the real keyboard reaches the system.

**Foreground** (today's HID input: the real pointer moves, the app comes forward) only with the person's leave, `SPACE_LIVEDESK_FOREGROUND=1`, and then only when the model asks with `computer(..., foreground: true)`, or on a machine with no background input at all (Linux). Without the leave, `foreground: true` is refused with a result that tells the model to stay in the background or ask the person; nothing silently takes the mouse.

Each run tells the session core how it touches the screen (`ToolContext.inputMode`: `background` or `foreground`, kept per call, `foreground` until the tool says otherwise; `open_app`, `ui_act` and `computer` by pid say `background`). The person's own mouse and keyboard pause only foreground actions: while the serial call running is a background one, their input holds nothing, and the gate in front of the host never holds input with a `target` or an `axAct` for it. So the person keeps working while the assistant works in an app behind theirs. A pause the person asks for (the client's `pause`) still holds background work too, and Esc, the hotkey and speaking over the model stop it as they stop any action: the call is aborted, and only the releases of keys and buttons it holds down go out. Every `DeskHost` member is required, and the session's wrapper of the host passes each on (a test lists them against the interface): the first background build lost `openApp`, `windowAt` and `axFocusedIn` in that wrapper, and the tools silently had no background.

### The click ladder

A background `click` reaches an app by one of four rungs, tried in this order; the owner's rule (2026-12-16) is "private interface first, borrow the pointer if that fails". The helper cannot know whether a click took, so a rung that delivered a click ends it: the screenshot says whether it took, and the result names the next rung (`from: "private"` or `from: "borrow"`) for the model to send the same click once more. A rung that cannot run here (switched off, not on this macOS) passes to the next and says why (`clicks[].why`). The result carries `rung` and, per click line, `clicks: [{line, rung, pressed?, element?, restored?, why?}]`.

1. **Accessibility** (`DeskHost.axPressAt`, the helper's `ax` `press_at`): the element at the point, or its nearest ancestor that still holds the point (up to six levels, never past a window, a web area or a scroll area), is pressed (`AXPress`), a text field focused (`AXFocused`), a menu item picked (`AXPick`). No event is sent at all. A disabled control ends the batch (FAILED); an app that does not answer in time ends it too (TIMEOUT: the press may still have happened). This rung is for native controls only: inside an `AXWebArea` nothing is performed, the element is only located (`action: "locate"`, `web: true`) and the click goes to its centre by rung 3, because AXPress on a Chromium page's button answers success without running the page's click handler (OPENDIVE's notes, and Chromium's AXPress is a synthesized default action, not a pointer event).
2. **Event** (`send` with a target, the helper's `post`): `CGEvent.postToPid`, as described above, where nothing can be pressed (a canvas, a custom view).
3. **Private** (`DeskHost.clickBy("private")`, the helper's `ax` `click` with `road: "private"`): a Chromium or Electron app (`CHROMIUM_BUNDLES` in tools/computer.ts) starts here, and so does a click on web content located by rung 1. The recipe is cua-driver's ([source](https://github.com/trycua/cua/tree/main/libs/cua-driver/rust/crates/platform-macos/src/input), [write-up](https://cua.ai/blog/inside-macos-window-internals)): the events go through SkyLight's `SLEventPostToPid`, which takes the system's activity path that the public `CGEvent.postToPid` skips (Chromium's renderer drops what comes by the public one); a decoy press and release at (-1, -1), outside every window, comes first, which Chromium discards but counts for its user-activation gate; the press and release at the point follow 100 ms later; every event carries the target window in fields 51, 91 and 92 (`kCGMouseEventWindowUnderMousePointer…`), the pid in field 40, one gesture id in 58, and the window-local point (`CGEventSetWindowLocation`). Around it, focus without raise (yabai's `window_manager_focus_window_without_raise`, as cua-driver does it): AppKit's application-activated record (248 bytes, type `0x0d`, the window id at `0x3c`, subtype `0x8a` = 1) goes to the target's process only through `SLPSPostEventRecordTo`, and the deactivated record (subtype 2) after the click, so the target's AppKit counts itself active for the click while the window server's front app, the window order and the person's key focus stay as they are. No pointer moves, no window comes forward.
4. **Borrow** (`DeskHost.clickBy("borrow")`): the person's real pointer, for one click, and only while they are not using it: their pointer and keys must have rested 0.6 s (`CGEventSource.secondsSinceLastEventType` on the HID state, and the input watch's last sighting of the person when it is on; the helper's own last borrowed click does not count), no mouse button and no modifier key may be down, and the target must be the app in front with its window on top at the point. A covered window or an app behind answers COVERED, "desk activate it first", and the batch ends: a click there would raise the app, which is never done silently. A busy person answers BUSY and the batch ends too. Otherwise the pointer position is remembered, a press and release are posted at the HID tap at the point (marked with `injectedMark` in `eventSourceUserData`, so the input watch skips them), and the pointer is warped back after 8 ms unless the person moved it meanwhile (`restored`). About 25 ms all told (12 ms between press and release), under the 80 ms target. It needs no `SPACE_LIVEDESK_FOREGROUND`: it is one click, not the person's pointer for a task.

When both later rungs are off or not there, the click goes as events by pid, and for a Chromium or Electron app the result warns that it most likely did not take and sends the model to `ui_snapshot` + `ui_act` before it may ask the person.

**The private API risk.** SkyLight is a private framework: `SLEventPostToPid`, `SLEventSetIntegerValueField`, `SLPSPostEventRecordTo`, `SLSMainConnectionID`, `SLSGetWindowOwner`, `SLSGetConnectionPSN` and the fields 40, 51, 58, 91, 92 are not documented, and a macOS update may remove, rename or change any of them. They are looked up at run time (`dlopen` + `dlsym`, no link-time dependency): a missing required one makes the rung answer UNSUPPORTED and the ladder goes on to borrowing the pointer; the focus records are optional. All of them resolved on macOS 27.0 (26A428) on 2026-12-16. The helper can be built without the rung (`privateInputBuilt` in macos_helper.swift), and `SPACE_LIVEDESK_PRIVATE_INPUT=0` keeps Live Desk off it; `SPACE_LIVEDESK_BORROW_POINTER=0` keeps it off the person's pointer.

**Limits** (cua-driver's, not checked here): Chromium turns a synthetic right-click on web content into a left one, so `right` and `double` stay on the event rung; canvas apps (Blender, Unity, games) need to be active; some background drags and scrolls fail. Only `click` goes down the ladder.

**A click names what it clicks.** `click 470 175 "Show 70 posts"`: the tool asks the helper (`DeskHost.axFindNamed`, `ax` `find_named`) for the visible element of that app whose name is that (case, spaces and quotes aside; else one whose name contains it), the web area included and nothing below the fold, nearest to the point and within 240 points; one that can be acted on wins over a text with the same words. The click goes to its centre. When none is near, the click is refused once, saying what is at the point and where a far match is (freefall's and Rikinshah's rule: the element under the point must be the target); the same line sent again goes to the point as given. The prompt tells the model to always give the name.

**The web tree.** A Chromium or Electron app builds the accessibility tree of its web content only when asked. The helper asks once per pid when it first reads that app's tree, hit-tests it or finds a name in it, and waits up to 2.5 s for an `AXWebArea` with children. It never sets what was already on, and it restores what it set on `ax` `release` and when it exits.

| App | Attribute set on its application element | Source |
| --- | --- | --- |
| Chrome, Chromium, Edge, Brave, Vivaldi, Arc, Opera (bundle id prefixes) | `AXEnhancedUserInterface` | Chromium's `chrome_browser_application_mac.mm` handles only this one in `accessibilitySetValue:forAttribute:`; its browser test sets it and expects the web tree; it is debounced (the mode turns on about 2 s after the requests settle, a brief on and off is ignored) and ignored while VoiceOver runs. Chrome does not handle `AXManualAccessibility`. |
| Electron apps (an `Electron Framework.framework` in the bundle) | `AXManualAccessibility` | Electron's `shell/browser/mac/electron_application.mm` handles it and `AXEnhancedUserInterface`; the [Electron accessibility guide](https://www.electronjs.org/docs/latest/tutorial/accessibility) names it for assistive tools; [electron#38102](https://github.com/electron/electron/pull/38102) fixed a misleading error on setting it. |

Side effects: `AXEnhancedUserInterface` makes window managers' moves and resizes of that app animate or misbehave (an [Apple forum thread](https://developer.apple.com/forums/thread/659755), the 2020-09 accessibility-dev list thread, [Hammerspoon#3224](https://github.com/Hammerspoon/hammerspoon/issues/3224), [Loop#146](https://github.com/MrKai77/Loop/issues/146)), so `desk place` turns it off around its own move and on again; and a complete web tree costs the renderer memory and time, which is why it is released.

**What a snapshot reads of a page.** Inside a web area an interactive snapshot leaves out what lies wholly outside the captured display (a timeline is thousands of nodes below the fold), and does not count Chromium's show-menu and scroll-to, which every web node offers, as actions. Past its deadline a snapshot is cut, as at its node budget, instead of failing: only a root that could not be read at all answers TIMEOUT.

What delivery by pid (rung 2) is known to do (from others' reports; none of it was run against a real app here):

- Keys and text posted to a pid reach most AppKit apps that are not in front. Some apps route keys only to their key window and ignore them while inactive; a dialog or sheet of a background app may ignore posted events (an [Apple forum thread](https://developer.apple.com/forums/thread/724835) on Logic Pro got no answer).
- Clicks posted to a pid work in many native apps but not all: some discard a click unless their window is key or main ([bridge.surf](https://bridge.surf/blog/macos-can-support-two-cursors-at-the-same-time) primes the window with an `appKitDefined` activation event first, as the private rung does). Apple's own stance is that a synthetic click is not meant to reach a window covered by another app's, which is why the window at the point is checked first.
- Chromium and Electron drop clicks posted by pid to their web content: the renderer treats them as untrusted ([Cua's write-up](https://cua.ai/blog/inside-macos-window-internals)). Their keys work. Hence rung 3.
- So a background click that the app ignored shows no change on the screenshot; the result says so (`check`) and names the next rung.

## Tools

| Tool | Lane | Result | What |
| --- | --- | --- | --- |
| `open_app(name)` | serial | a sharp screenshot, then the result when idle | opens or finds an app without bringing it forward; it becomes the target app. Says whether it was launched, how many windows it has, and what to read next |
| `computer(commands, app?, from?, foreground?)` | serial | a sharp screenshot, then the result when idle | lines on a 0 to 1000 grid: `click x y "name"`, `double x y "name"`, `right x y "name"` (the name of what is clicked), `move x y`, `drag x1 y1 x2 y2`, `scroll x y dx dy`, `type "text"`, `key cmd+s`, `wait ms`; in the background to one app ([Two pointers](#two-pointers)), a click down [the click ladder](#the-click-ladder) (`from`: start at a later rung); `foreground` only offered when the person allowed it |
| `ui_snapshot(app?, root?)` | serial | when idle | the accessibility tree, as compact text; the result says it is a read and that content already there is not the model's work |
| `ui_act(ref, action, value?)` | serial | a sharp screenshot, then the result when idle | act on a ref: `press`, `focus`, `setValue`, `showMenu`, `increment`, `decrement`, `scrollTo`, `select`, `confirm`, `raise` (`AxAction` in types.ts is the one list). `setValue` answers the value read back (its length and whether it equals the text, never the text) when the helper gives it, else that it could not be read back; `press` that what it did shows on the screenshot |
| `desk(action, app?, place?, question?)` | serial | a sharp screenshot, then the result when idle | system-level actions the person asked for, by system APIs ([Two pointers](#two-pointers), "by request"): `show_desktop`, `activate`, `hide`, `unhide`, `minimize`, `unminimize`, `fullscreen`, `exit_fullscreen`, `place` (`left`, `right`, `top`, `bottom`, `maximize`, `center`), `close_window` and `quit` (both ask the person first, with `question`). `DESK_ACTIONS` in types.ts is the one list. The result says whether anything `changed` (false: it was already so), what `show_desktop` hid, and the helper's `detail` (a fallback it took, an app that kept its own size) |
| `screenshot()` | serial | the sharp screenshot, then the result when idle | a sharp screenshot now |
| `note(text, x?, y?, id?)` / `clear_notes()` | serial | silent | writes on the overlay, typed out letter by letter |
| `confirm(question)` | serial | interrupt | asks the person before something that cannot be undone; answered with the card's keys or aloud |
| `delegate(task)` | background | when idle | hands slow work to an AI runtime; the conversation goes on |

How results are scheduled decides whether the model goes on. A `silent` result is added to the conversation but gives the model no turn, so after a silent `ui_snapshot` it waits mute until the person speaks again, and a task of more than one step stalls after the first. So everything the model goes on from is `when_idle`: what it asked to read (`ui_snapshot`, `screenshot`) and every action (`computer`, `ui_act`), whose outcome it must see before the next step. Only notes stay `silent`. A failure is never silent. A call cut off (the person spoke over it) is answered `cancelled`, silent: the person speaks next.

The order matters for tools that ask for a screenshot (`open_app`, `computer`, `ui_act`, `screenshot`): the model must have the sharp screenshot before the result that makes it go on, or it plans the next step on a stale view. So the session core holds those tools' results until the batch has ended and its one screenshot was taken and sent ([Reading the screen](#reading-the-screen-three-layers)), then sends them in call order. Results of other tools go out as each ends. A screenshot that cannot be taken (the capture failed, the host is gone) lets the held results go anyway, each with a note that no screenshot could be taken. An interrupt while results are held answers them `cancelled` and sends no screenshot; a held call the model withdraws is dropped unanswered. None of this is awaited by the event loop.

The model has been seen to stop after a batch's results without saying whether it is done. So when it neither speaks nor calls a tool for 20 s after a batch's results went out (`NUDGE_AFTER_MS`), while the person is silent, nothing is paused and no question is open, it is sent one line, once per batch: "If the task is done, say so in one sentence; otherwise carry on." It is never sent twice without a tool call in between.

Since every action makes the model go on, one unattended chain is capped: after 25 serial tool calls with no word from the person (`MAX_UNATTENDED_CALLS`; speech, a typed line or a confirm answer reset it), the next call is not run, and its result tells the model to stop, say where it is and ask the person how to go on. The prompt asks the model to say one short sentence before a batch of actions, carry on after each result without being asked, and stop when the task is done or the same step failed twice.

## The claim check

In the run of 2026-12-16 the model was asked to create a new TextEdit document and type a line. It called `open_app` (TextEdit was already running: nothing launched) and `ui_snapshot` (which showed an older Untitled document holding a similar line), then said it had created the document and typed the text. It had changed nothing. The words sounded normal. So the session checks a finished turn against what was actually done, rather than trusting the prompt.

- **The ledger.** A request starts at each instruction of the person: a typed `text`, or a final line of theirs that did not answer an open question. Every tool run after it goes in its ledger (a run counts for the request it was called in): its name, its outcome (`ok`, `failed` when it threw or answered `ok: false` or an `error`, `refused` by the runaway guard or an unknown name, `cancelled`; a call the model withdrew is no run), and its effect. Each tool declares its effect (`Tool.effect`, types.ts), and a run says its own when it differs (`ToolContext.effect`): `none` for `ui_snapshot`, `screenshot`, `confirm`, `open_app` that found the app running, `ui_act` `focus`/`scrollTo`/`raise`, and `computer` lines that only `move` or `wait`; `opened` for `open_app` that launched the app; `overlay` for `note`, `clear_notes`; `screen` for the other `ui_act` actions, `computer` lines and `desk` actions that changed something (one that found things already so is `none`); `work` for `delegate`. Only an `ok` run of `screen` or `work` counts as a change: opening an app is the first step of most tasks and was the step before the false claim, and a note is on the overlay, not in an app.
- **The check.** When the model ends a spoken turn that called no tool, and no results went out while that turn was under way, a timer of 4 s starts (`CHECK_AFTER_MS`): the model has been seen to speak one turn and call its next tool in a turn of its own seconds later. Any speech or call of the model, the person's words, an interrupt or a pause call it off. When it fires, with nothing queued, running, held for a screenshot, a question open or actions paused, and the request ran at least one tool but changed nothing, the model is sent the facts once per request (`checkLine`): nothing in any app was changed, the tools it ran and what each did; make the change now with the tools and say done only after a tool result shows it; if it said it is done, correct that in one sentence; if it was about to do it, go on; if the person only asked a question or to open an app or write a note, say nothing more. The client gets `check` and the overlay says so. The trace has `task` and `claim.check` (the runs, their outcomes and effects). Never in a view-only session.
- **Why this and not a `done` tool.** A required `done(summary, changed)` call that the session verifies needs the model's cooperation, which is what failed: a speech-to-speech model says "done" aloud before or instead of any call, and the vendor gives no way to hold its speech until a tool is called. Each action task would also cost one more round trip. The check works on what the session itself sees (the turn's end, the ledger), whatever the model says, in any language.
- **What it cannot do.** It proves only that nothing was done, never that the right thing was: a `setValue` into the wrong field, a press on the wrong button, or a change that the app ignored (a click it dropped in the background) all count as changes. It does not read the words, so a question answered from a `ui_snapshot` gets the facts once too (worded so the model leaves its answer alone, but it may say a word more), while a "done" said with no tool run at all is not checked (a question answered from the live view runs none). A check that came early (the model's next call more than 4 s after its words) uses up the one check of that request. The read-back after `setValue` needs the desktop helper to send it (`readBack` on the `ax` `act` answer, read by host.ts); the helpers do not send it yet, so the result says it could not be read back and points at the screenshot.

## Speed

Measured on 2026-12-16 against `gemini-4-live` (free tier) with a probe of our own: the adapter in `gemini.ts`, the session's prompt, fake tools answered by the probe (`open_app`, `ui_snapshot`, `ui_act`, …, a sharp frame before each acting result), a typed task of three to five steps, silent 16 kHz PCM in 100 ms chunks and one frame a second, as the client sends them. One session per row, so the numbers are rough. "Gap" is the time from a result going out to the model's next tool call.

| Variant | Gaps (ms) | Median | Thought tokens a step |
| --- | --- | --- | --- |
| Frames that never change, default setup | 2354, 1345 | 1345 | 30 to 340 |
| Same, `thinkingLevel: MINIMAL` set | 3421, 3707 | 3421 | 60 to 190 |
| The target app behind another app (the screen does not show it) | 3618, 4106 | 3618 | 20 to 180 |
| Real-size frames (1024 px) that change every second (a clock), zh-CN, eight tools | 2857, 6297, 9546, 14253, then 28 s to "done" | 6297 | 30 to 340 |
| Same frames, but the same one resent each second | 1653, 1133, 2424, 864, then 1.2 s to "done" | 1133 | 30 to 160 |
| Changing frames, `turnCoverage: TURN_INCLUDES_ONLY_ACTIVITY` | 2558, 1307, 2151, 1527 | 1527 | similar |
| Changing frames, `mediaResolution: MEDIA_RESOLUTION_LOW` | 2956, 1816, 110 | 1816 | similar |

What it showed:

- Thinking is not where the time goes. The default (no `thinkingConfig`) is `MINIMAL` on `gemini-4-live`, and it still thinks a little (the vendor bills thoughts as output: that is most of the 150 to 460 output tokens per short turn in the traced run). Setting `MINIMAL` explicitly was not faster. `LOW` and above make function response scheduling an error on this model.
- The screen changing every second is. The traced run of the same day (TextEdit, five steps) had frames every second (the real screen's picture changed each second) and gaps of 4.5, 10.7, 19, 37 and 28 s, growing with the session; the probe reproduced the growth only with changing frames. With the same frame resent, with only the speech in the turn (`TURN_INCLUDES_ONLY_ACTIVITY`) or with low media resolution it stayed at one to three seconds.
- So the session core holds the low-rate frames back from a serial tool call until 8 s after the last results went out with no call since (`FRAMES_WHILE_WORKING`, `FRAMES_RESUME_MS` in session.ts; at most 30 s, `FRAMES_HOLD_MAX_MS`). The sharp screenshot after each action still goes up as a frame, the settle still counts the held frames, the newest held one goes up when they resume, and the person speaking or typing resumes them at once. The two setup fields stay off (`LIVE_TUNING` in gemini.ts, sent per the model table): with `TURN_INCLUDES_ONLY_ACTIVITY` frames sent while the person is silent, the sharp one among them, are left out of the turn; whether small text stays readable at `MEDIA_RESOLUTION_LOW` was not checked.
- Scheduling and the silent audio stream were not the cause: with frames that do not change, `WHEN_IDLE` results were answered in one to four seconds while the silence streamed.
- The traced run's 35 `model.audio.start` against six transcripts: the model's audio came in bursts with gaps over 300 ms (`QUIET_MS`), so the trace cut one sentence into several spans; no empty audio was seen (a few tiny chunks of 4 bytes or less at a turn's start, as Google's best-practices page warns). The same run's "the task is done", said again three times over 80 s after the nudges, came with no nudge before the last three: the model spoke by itself (proactive audio cannot be turned off on `gemini-4-live`), most likely prompted by the changing frames.

## Interrupts and safety

- The person speaks: the model says `interrupted`; queued speech is flushed, the serial lane is cleared, the running tool is aborted.
- The person moves the mouse or types: foreground actions pause, and resume when the person says so or after they have been idle for 3 s and the model is told what changed. Background actions go on: they do not share the person's pointer or focus ([Two pointers](#two-pointers)).
- The hotkey (and Esc while it acts): the same as speaking over it, background actions included; a second press ends the session.
- Before each batch the frontmost app (in the background: the target app, or the app a ref belongs to) is checked against `SPACE_LIVEDESK_DENY_APPS` (password managers, Keychain Access, System Settings by default): a denied app gets no input and no accessibility action. When the host cannot tell which app is in front, nothing is sent and the result tells the model that this is not something to retry, but to stop and tell the person.
- Text is never typed into a password field: before each `type` line the focused element is asked (`axFocused`). A password field (macOS `AXSecureTextField`, AT-SPI `password text`) is refused. A host without accessibility cannot be asked, so typing goes on there (the deny list still applies); a host that reads accessibility but now answers `NO_PERMISSION` (the grant was taken away) is refused, since a password field can no longer be told. Any other failure (an app that does not answer) lets it through.
- The model is told to `confirm` before sending, paying, deleting or anything that leaves the machine; the overlay shows the question. It is answered with the card's keys, or aloud: while a question is open, a final line of the person's that is, whole and without its punctuation, a plain yes or no in English or Chinese ("yes", "go ahead", "好的", "no", "cancel", "不要"…) settles it; anything else leaves it open. The person speaking over the model while a question is open does not cancel it (they are most likely answering it). No answer in 30 s is a no. A no drops the screen actions queued behind the question. The client is told how it ended (`confirm.done`: answer, timeout, interrupt, ended).
- The overlay is left out of the capture (`setContentProtection`) on macOS, so the model does not read its own captions; Linux has no such protection ([Per system](#per-system)).
- A locked screen ends the session (the desktop's own rule).
- The socket is local only: this machine's client or panel. A session costs by the minute, so one with no speech and no action for `SPACE_LIVEDESK_IDLE` (2 minutes) is ended, and none runs longer than `SPACE_LIVEDESK_MAX` (30 minutes).

## Configuration

In the workspace `.env`:

```
SPACE_LIVEDESK=0                 # 1 = on (off by default: a model that acts on the screen is opt-in)
SPACE_LIVEDESK_MODEL=            # provider/model of a gateway model of kind realtime; empty = the gateway's first realtime model
SPACE_LIVEDESK_IDLE=2m           # no speech and no action this long ends a session; 0 = never, else at least 10s
SPACE_LIVEDESK_MAX=30m           # no session runs longer; 1m to 4h
SPACE_LIVEDESK_DENY_APPS=        # comma separated app names or bundle ids; only adds to the built-in list
SPACE_LIVEDESK_VIEW_ONLY=0       # 1 = it watches and talks, never acts
SPACE_LIVEDESK_FOREGROUND=0      # 1 = it may take the person's pointer and keyboard when the background cannot do a step
SPACE_LIVEDESK_PRIVATE_INPUT=1   # 0 = a background click never takes the private macOS route (the click ladder's rung 3)
SPACE_LIVEDESK_BORROW_POINTER=1  # 0 = a background click never borrows the idle pointer for one click (rung 4)
SPACE_LIVEDESK_FAKE=0            # 1 = the dry run below (turns Live Desk on by itself)
SPACE_LIVEDESK_TRACE=0           # 1 = each session's trace to <data dir>/livedesk/trace/<session id>.jsonl, the newest 20 kept
```

The trace (`trace.ts`) is one JSON line per event with the milliseconds since the start: client messages, the model's events (its speech as one span), each tool run with its lane, its mode (`tool.mode`, `mode` on `tool.end`), what `open_app` opened (`app.opened`: app, pid, launched, windows) and the pid and app of input sent in the background (`targets` on `tool.end`, a count, never the text), the screenshot's steps (asked, settled, taken, sent, failed), the results sent, pauses, nudges, each request of the person (`task`) and claim checks (`claim.check`, [The claim check](#the-claim-check)), a run's effect (`effect` on `tool.end` when it is not `none`) and the end. It never holds audio, keys or picture bytes; text the model types is replaced by its length; the person's typed line keeps its first 80 characters. It is kept in memory always and written only with this switch.

Durations take `90s`, `2m`, `1h` or plain seconds. A bad value (a model that is not `provider/model`, a duration out of range) falls back to the default with a warning in the Server's log; the Server keeps running. The built-in deny list (password managers, Keychain Access and Passwords, System Settings, Seahorse) cannot be emptied from the `.env`.

## Trying it without a model

`SPACE_LIVEDESK_FAKE=1` runs a dry run: no model key, no vendor, no Screen Recording or Accessibility grant, and nothing on the screen is touched. The session core, the action queue, the tools, the socket and the client's overlay are the real ones; behind them are a scripted model (`fake_model.ts`) and a desk that only records (`FakeDeskHost` in `fake_host.ts`: it never injects input and never reads the real screen).

On start the scripted model says a line (a caption, and a short tone as its "speech" for the overlay's speaker), writes a note, moves the pointer through a few `move` lines in the default background mode (sent by pid to the fake desk's app in front, as on a real Mac; moves only: nothing clicks or types, and the fake desk would not pass them on anyway), takes a `ui_snapshot` of the fake tree, and ends its turn. A typed message comes back as a caption ("You said: …"). Microphone audio is counted, not heard. A dry run writes no ledger row. The status reports the model as `fake/dry-run`.

## Per system

| | macOS | Linux | Windows |
| --- | --- | --- | --- |
| Everything above | yes | yes, with the limits below | not built (no desktop helper) |
| Needs | Screen Recording, Accessibility (input, the tree, the input watch) and, in the client, the Microphone. The helper's grants are its own identity, "AI Space Screen" ([docs/desktop.md](desktop.md#the-helpers-own-identity-on-macos)), not the Server's or the client's | the portal's screen-sharing dialog on Wayland ([docs/desktop.md](desktop.md#permissions)); AT-SPI for the tree (`gir1.2-atspi-2.0` for the system Python); Qt and Electron apps may need accessibility switched on (`QT_ACCESSIBILITY=1`, Chromium's `--force-renderer-accessibility`) before their tree says anything | |
| The person's own input pauses foreground actions | yes (a listen-only event tap) | no: Wayland gives no way to see other programs' input, so `watchInput` is false | |
| Acting in the background ([Two pointers](#two-pointers)) | `open_app`, `ui_act`, and `computer` by pid (`ready.targetedInput`) | `ui_act` only (AT-SPI actions move no pointer); `open_app`, the window at a point and targeted input answer `UNSUPPORTED` (`targetedInput: false`), so `computer` runs only with `SPACE_LIVEDESK_FOREGROUND=1`, on the session's real pointer | |
| `ui_act` actions | all ten | the first seven (`select`, `confirm`, `raise` are not offered) | |
| `desk` | all eleven (`ready.desk`); the window actions need Accessibility, the others none | none (`ready` offers none; `ax` `desk` answers `UNSUPPORTED`: wmctrl and the compositors' APIs are not relied on) | |
| Element boxes on the overlay | yes | on X11 only (on Wayland AT-SPI's coordinates are not the stream's) | |
| The deny list matches | app names and bundle ids | program names only (AT-SPI has no bundle ids) | |
| The overlay left out of the capture | `setContentProtection` (whether ScreenCaptureKit honours it is to be checked) | no: Electron has no content protection on Linux, so the model sees its own captions and cards in the frames and screenshots. Unsolved | |

## Code

- `src/space/livedesk/types.ts`: the contract.
- `src/space/livedesk/index.ts`: what the Server boots (`createLivedesk`: the configuration, the model, the host, the tools, the ledger; the dry run).
- `src/space/livedesk/model.ts`: which realtime model and which adapter. `gemini.ts`: the Gemini Live adapter. `src/space/gateway/`: the `realtime` kind and where its socket and key come from.
- `src/space/livedesk/prompt.ts`: the model's system prompt and the delegated task's.
- `src/space/livedesk/host.ts`: `DeskHost` over the desktop helper. `src/space/desktop/macos_helper.swift`, `linux_helper.py` with `linux_ax.py` (the tree over AT-SPI): `snap`, `ax`, `watchInput`.
- `src/space/livedesk/session.ts`, `queue.ts`, `api.ts`, `config.ts`: the session core, the action queue, the routes and the configuration. `trace.ts`: the session's trace.
- `src/space/livedesk/tools/`: the tools; `open.ts` is `open_app` and the session's target app, `desk.ts` is `desk`, `computer.ts` holds the table of system shortcuts it refuses.
- `src/space/livedesk/fake_model.ts`, `fake_host.ts`: the dry run's model and desk (also the tests' stand-ins).
- The client (docs/electron-desktop.md#live-desk): `desktop/electron/src/main/features/livedesk.ts` (the shortcut, the tray, the keys), `src/main/livedesk.ts` (the session), `src/main/livedesk-overlay.ts` with `src/preload/livedesk-overlay.ts` and `src/renderer/livedesk/` (the overlay, microphone and speaker), `src/shared/livedesk.ts`, `livedesk-view.ts`, `livedesk-audio.ts` (the rules, the overlay's reducer, the speaker's jitter buffer).

## Not built

- Windows (no desktop helper).
- A cascade fallback (speech-to-text, a text model, text-to-speech) for a Space without a realtime model.
- The web panel as a client (the browser cannot draw over other apps).
- More `desk` actions: Mission Control and Spotlight (only through private APIs or the person's configurable shortcuts), the lock screen, volume and brightness, undoing `show_desktop` in one step (today `unhide` per app, from the list it answers), `desk` on Linux.

## Not checked against the real thing yet

- A whole session against the vendor with actions. On 2026-12-15 a whole session ran against `gemini-4-live` on macOS in view-only mode through the real helper: ready in 1.6 s, a spoken Chinese question was transcribed, and the model answered from the live frames of the real screen. That run is also what showed that `silent` results leave the model mute: asked to call `ui_snapshot` and name three buttons, it called the tool, the session went from acting to listening, and the model said nothing more until spoken to. The `when_idle` scheduling above is the fix; it has not been run against the vendor yet. Before that, the adapter alone was run against Gemini Live on 2026-12-15 with a free-tier key, on `gemini-4-live` and `gemini-3.8-live`: the `x-goog-api-key` header, the setup (`parametersJsonSchema`, `NON_BLOCKING`, session resumption, both transcriptions) and a tool call were accepted, and a socket opened in about a second; the model read a flight number off `realtimeInput.video` frames and a price off a `sendImage` picture; spoken Chinese came back as a `user` transcript; with a tool left unanswered it answered a new question, then reported the tool's `when_idle` result afterwards. Also seen: it does not keep talking by itself while a tool runs (it ends its turn and waits to be spoken to), and `gemini-3.8-live` sent `interrupted` when text arrived mid-turn.
- Acting in the background against real apps: `open_app` (`NSWorkspace.openApplication` from a helper with no run loop of its own, whether a launched app's first window comes up in front of the person's), delivery by pid (keys, text, clicks, scrolls, the window fields), `windowAt` with the real overlay on screen, `select`, `confirm` and `raise`, and whether events posted to a pid pass the input watch's tap. Everything here was tested against the helper's fake apps and the fake helper; no event was posted to a real app.
- The click ladder against real apps (2026-12-16): no element of a real app was hit-tested, pressed, found by name or clicked, no web tree was asked for, and no private or borrowed click was posted; the helper's code for them was only compiled, and its fake apps (a stand-in Chrome among them) answered the tests. Unverified in particular: whether `AXUIElementCopyElementAtPosition` on Chrome answers web elements once `AXEnhancedUserInterface` is on, and whether 2.5 s is enough for the page's tree to come up; whether the private rung's events reach a Chrome page in the background on this macOS (cua-driver reports they do), whether the decoy click and the focus records have side effects on the person's front app, and what the target app does with the activated record when its window is covered; whether the borrowed click lands within 80 ms with the pointer put back, and whether the input watch really skips its marked events; and how often a model's point is more than 240 points off the element it names.
- The `show_desktop` read-back: the cause of the wrong answer (`changed: false, hidden: []` although the desktop was shown) was found on 2026-12-16 with stand-in apps of this repo's own in the scratch directory, not with the person's apps: `NSRunningApplication.hide()` answers false from a process that runs no run loop (the helper calls `dispatchMain`), although the app does hide, and the helper counted only the apps whose `hide()` answered true. It now asks each app and reads back through a fresh `NSRunningApplication` (`isHidden`) or the window list (no window left on screen).
- `desk` against real apps: nothing was hidden, activated, minimised, moved, closed or quit on a real Mac (the person was working on it). In particular whether `NSRunningApplication.activate` from the helper (no run loop, not itself active) is refused under macOS 14's cooperative activation, so that the LaunchServices fallback (`openApplication` with `activates = true`, as `open -a` does) is what brings an app forward; whether `hide`, `unhide` and their read-back through a fresh `NSRunningApplication` work from the helper; whether `NSScreen.screens` answers there (else `place` uses the display's bounds less 25 points); and how `show_desktop` looks next to the Dock's own Show Desktop (apps are hidden, not swept aside; the Finder's own windows stay).
- The macOS accessibility walk, `act`, `focused` and the input watch against real apps (the helper's tests use a stand-in tree; the real path answered `NO_PERMISSION` without the grant).
- A real Linux desktop: `linux_ax.py` is tested with fake accessibles on a machine without AT-SPI.
- The overlay's look and its audio (microphone, echo cancellation, the speaker) in a running client; the dry run is the way to see them.
