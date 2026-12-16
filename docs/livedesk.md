# Live Desk: an assistant that hears, sees and acts on this screen

Status: being built on `feat/dive`. This page is the design the parts are built against; each part's owner fills its own section as it lands.

## Problem

The assistant today is turn based: the person speaks or types, a model answers, tools run one after another while everything waits. Working at a computer is not like that. The person wants to keep talking while the assistant works, correct it halfway, and see what it is doing on the screen itself.

## Decision: one realtime model on a standing connection

One realtime multimodal model (Gemini Live first) takes the microphone's audio and the screen's pictures as they come, speaks back in audio, and calls tools **without waiting for them**. The person can speak over it at any time; what it was saying and doing is dropped.

Three conditions, each checked in the tests of the part that owns it:

1. **Continuous input.** Audio goes up as recorded; the screen goes up as low-rate frames whenever the picture changes, not once per step.
2. **Native audio.** No speech-to-text step in front of the model, no text-to-speech behind it.
3. **Nothing blocks.** The session's event loop never awaits a tool. Tools run in an action queue beside it; results go back `silent` or `when_idle`.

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
| Continuous | JPEG frames, at most one a second, only when the picture changed, about 1024 px wide | always | the model keeps watching |
| Sharp | one JPEG screenshot at up to 1920 px | after each batch of actions, or when the model asks | coordinates from low-rate frames miss small targets |
| Structure | the accessibility tree of the frontmost app | when the model asks (`ui_snapshot`) | exact targets without guessing pixels; acting through it moves no pointer |

### The accessibility tree

Follows the snapshot → ref → act → snapshot again loop of [agent-desktop](https://github.com/vercel-labs/agent-desktop):

- A snapshot lists the frontmost app's tree. By default only nodes that can be acted on, and the containers that lead to them. At most 400 nodes; `complete: false` says it was cut, and `root` drills into one part.
- Every node that can be acted on gets a ref `@<snapshot id>:e<n>`. A ref belongs to its snapshot. The host keeps the last four snapshots; an older or changed target answers `STALE_REF`, and the model takes a new snapshot.
- `ui_act` uses the accessibility action itself (macOS `AXPress`, `AXValue`, `AXFocused`, `AXShowMenu`; Linux AT-SPI `Action`, `EditableText`, `Value`). No pointer moves and no window is brought forward.
- An app whose tree is empty or useless (a canvas, many Electron apps before they are asked) falls back to the sharp screenshot and `computer`.
- macOS: `AXUIElement` in the desktop helper, which already holds the Accessibility grant for input. Linux: AT-SPI over the session bus. Windows has no desktop helper yet, so no Live Desk.

## Tools

| Tool | Lane | Result | What |
| --- | --- | --- | --- |
| `computer(commands)` | serial | silent, then a sharp screenshot | lines on a 0 to 1000 grid: `click x y`, `double x y`, `right x y`, `move x y`, `drag x1 y1 x2 y2`, `scroll x y dx dy`, `type "text"`, `key cmd+s`, `wait ms` |
| `ui_snapshot(app?, root?)` | serial | silent | the accessibility tree, as compact text |
| `ui_act(ref, action, value?)` | serial | silent, then a sharp screenshot | act on a ref |
| `screenshot()` | serial | silent | a sharp screenshot now |
| `note(text, x?, y?, id?)` / `clear_notes()` | serial | silent | writes on the overlay, typed out letter by letter |
| `confirm(question)` | serial | interrupt | asks the person before something that cannot be undone |
| `delegate(task)` | background | when idle | hands slow work to an AI runtime; the conversation goes on |

## Interrupts and safety

- The person speaks: the model says `interrupted`; queued speech is flushed, the serial lane is cleared, the running tool is aborted.
- The person moves the mouse or types: actions pause, and resume when the person says so or after they have been idle for 3 s and the model is told what changed.
- The hotkey (and Esc while it acts): the same as speaking over it; a second press ends the session.
- Before each batch the frontmost app is checked against `SPACE_LIVEDESK_DENY_APPS` (password managers, Keychain Access, System Settings by default): a denied app gets no input and no accessibility action.
- The model is told to `confirm` before sending, paying, deleting or anything that leaves the machine; the overlay shows the question.
- The overlay is left out of the capture (`setContentProtection`), so the model never reads its own captions.
- A locked screen ends the session (the desktop's own rule).
- The socket is local only: this machine's client or panel. A session costs by the minute, so one with no speech and no action for `SPACE_LIVEDESK_IDLE` (2 minutes) is ended, and none runs longer than 30 minutes.

## Configuration

```
SPACE_LIVEDESK=0                 # 1 = on
SPACE_LIVEDESK_MODEL=            # provider/model of a gateway model of kind realtime
SPACE_LIVEDESK_IDLE=2m
SPACE_LIVEDESK_MAX=30m
SPACE_LIVEDESK_DENY_APPS=        # comma separated app names or bundle ids, added to the built-in list
SPACE_LIVEDESK_VIEW_ONLY=0       # 1 = it watches and talks, never acts
```

## Code

- `src/space/livedesk/types.ts`: the contract.
- `src/space/livedesk/gemini.ts`: the Gemini Live adapter. `src/space/gateway/`: the `realtime` kind and where its socket and key come from.
- `src/space/livedesk/host.ts`: `DeskHost` over the desktop helper. `src/space/desktop/macos_helper.swift`, `linux_helper.py`: `snap`, `ax`, `watchInput`.
- `src/space/livedesk/session.ts`, `queue.ts`, `api.ts`, `config.ts`: the session core and its socket.
- `src/space/livedesk/tools/`: the tools.
- `desktop/electron/src/main/livedesk*.ts`, `src/renderer/livedesk/`: microphone, speaker, overlay, hotkeys.

## Not built

- Windows (no desktop helper).
- A cascade fallback (speech-to-text, a text model, text-to-speech) for a Space without a realtime model.
- The web panel as a client (the browser cannot draw over other apps).
