# The desktop client (Electron)

`desktop/electron/` is one desktop client for macOS, Windows and Linux, built with Electron,
TypeScript and React. It is meant to replace the three native clients (`desktop/macos`,
`desktop/windows`, `desktop/linux`), which stay as they are until it does. It is a client of a
Space that runs elsewhere or on this computer; it carries no Space of its own. Working on it:
[desktop/electron/README.md](../desktop/electron/README.md).

## What the window is

The window is the web panel (`src/web`), with a bar above it.

- **The panel is the client's interface.** The client bundles the panel's own page
  (`src/web/main.tsx` and `styles.css`, unchanged) and shows it for the Space on show: its
  screens with the dock and edge navigation, the library, the command box, tiles, widgets, the
  inbox, chat, terminal and settings windows, its themes and its words. The client draws no
  launcher of its own.
- **The bar** is what a browser tab does not have:
  - the Space switcher, with the Space's state (a system menu of the saved Spaces, plus Edit
    Connections);
  - the tabs: the panel first, with the unread count, then each app opened as a tab;
  - the shown tab's Back, Forward, Reload and Open in Browser;
  - Preferences;
  - on Windows and Linux, the window's own buttons (the window has no frame there).
- **App tabs.** An app opens in a tab, a `WebContentsView` in the Space's session, laid under the
  bar. This happens when its tile is clicked in the panel, a link in a page leads to it, or an
  `aispace://open` link or `--open` names it. Tabs stay alive per Space while another Space or the
  panel is shown.
- **The client's own pages** use the panel's tokens, cards, fields, buttons and its Settings
  layout:
  - the first launch;
  - Preferences;
  - the card over the panel when the Space cannot help itself.

### The panel inside the window

Each saved Space gets its own origin, `aispace-ui://space-<id>/`. That origin is served by the
client (`src/main/protocol.ts`, `proxy.ts`):

- `/` is the panel's page and `/_desktop/*` its bundled files.
- Every other path is the same request to the Space, sent through that Space's session.

The panel asks its own origin for everything, as it does in a browser. So it runs unchanged. It
needs no data provider and no change in `src/web`. On the way:

- A write carries the Space's own origin as `Origin`, as the panel's page does in a browser.
- A redirect is never followed.
  - A redirect within the Space's origin comes back as a redirect to the same path.
  - A redirect anywhere else (an access layer's sign-in) means "sign in": the panel gets a 401 and
    the window shows the sign-in card.
- `Set-Cookie` never reaches the page. The session keeps the cookies.
- A page of the Space shown inside the panel (a backdrop, an embedded widget) gets a sandbox CSP.
- The catalogue routes (`/api/apps`, `/api/agents`, `/api/widgets`, `/api/panel/layout`,
  `/api/peers`, `/api/router`, `/api/space`, `/api/app-catalog`) and pictures are kept on disk.
  When the Space cannot be reached they are answered from there. The panel then draws what it last
  had, under a line saying since when.

Because each Space is its own origin, the panel's own storage (its theme, language, last settings
section) is per Space. The panel's frame has no preload, so it cannot reach the window's bridge.

The panel's language follows the client's when Preferences names one. Each change is applied
once, and the panel's own language picker stands otherwise. The panel's "system" appearance
follows Preferences › Appearance. The panel's presets stay the panel's.

## Signing in

There is one persistent Electron session per saved Space, `persist:space-<id>`, as the Mac client
keeps one WebKit data store per connection. There are no bearer tokens.

- **The Space's own sign-in** (`SPACE_AUTH=builtin`): the panel shows its own sign-in card inside
  the window. The password goes through the proxy, the session keeps the cookie, and the client
  looks at the Space again.
- **An access layer** (Cloudflare Access and the like): a redirect away from the Space. The window
  shows the card "Sign in to this Space". Sign In opens the Space's own address in a view of its
  session. When the view arrives back on the Space's origin and the panel's layout answers, the
  view closes and the panel loads again.
- **The main process's own calls** (state, apps, live counts) go through the same session, with
  manual redirects and `Origin` on writes. A 3xx, 401 or 403 means "sign in". The calls use
  `net.request` with `useSessionCookies` (`src/main/session-fetch.ts`), because Electron's
  `session.fetch` fails a manual redirect instead of answering it.
- **The user agent** is Chromium's, without Electron's token, plus `AISpaceDesktop/<v>`. On
  Windows it also carries `AISpaceWindows/<v>`, on Linux `AISpaceLinux/<v>`, because
  `src/space/feedback/client.ts` reads those first. A Space therefore names the client as the
  native client of that system.
- **Microphone**: only for pages of the Space's own origin and the panel's frame.
- **Other origins**: a link a person clicks to another origin leaves for that app's tab or the
  system browser.
- **Sign Out** (Preferences › Connections, or removing a Space with "also remove its saved
  sign-in") clears the partition and the panel's kept answers.
- A page whose process ends is loaded again after a wait, as core's `crashReload` decides.

## Connections and the first launch

The saved Spaces are the native clients' own file, so a person who used one of them finds their
Spaces here:

- **File**: `connections.json`, `[{id, name, url, isDefault}]`, with upper-case UUID ids.
- **Location**:
  - macOS: `~/Library/Application Support/ai-space/`
  - Windows: `%APPDATA%\ai-space\`
  - Linux: `$XDG_CONFIG_HOME/ai-space/`
- **Rules**: https is required, except plain http to this computer's loopback. There is exactly
  one default.
- **Unreadable file**: it is set aside as `connections.unreadable.json`.
- **Preferences**: the client's own preferences are `desktop-settings.json` beside it.

With no saved Space the window offers two ways in:

- **Connect to Local AI Space.** The client asks this computer: `SPACE_PORT` from
  `$SPACE_HOME/.env` or `~/.ai-space/.env`, then 8700. `GET /api/space` must say
  `product: "ai-space"`.
  - If a Space answers, it is saved as the default and shown.
  - If none answers, the release's one-command installer runs behind one progress bar:
    `install.sh` with `/bin/bash` on macOS, core's command on Linux, and `install.ps1` with
    PowerShell's full path on Windows. `AI_SPACE_DOWNLOAD` names a mirror. The client then waits
    for the Space the installer started.
- **Connect to a Remote AI Space.** The address is checked before it is saved. It must be an
  ai-space, or a Space behind an access layer's sign-in.

## The shell

- **App menu.** It has the Mac client's Space menu and shortcuts, with Cmd on macOS and Ctrl
  elsewhere: Back to Space, Home, Screens, Settings, Previous and Next Page, Inbox, Chat,
  Terminal, Web Panel, Reload, Open in Browser, and Cmd/Ctrl+1–9 for the Spaces. The commands act
  on the panel through what it already answers to (`src/main/panel-commands.ts`):
  - Inbox, Chat, Terminal and Settings set the panel's fragment links (`#inbox`, …).
  - Search presses Mod+K.
  - Previous and Next Page press the arrow keys.
  - Home is the library (the leftmost page), and Screens is the first screen.
- **Tray / menu bar icon.** It lists the Spaces, the state, unread count and agents working of the
  Space on show, plus Open, Preferences and Quit.
- **Badge.** The Dock or taskbar badge is the unread count of the Space on show.
- **Refresh.** Every Space is looked at again every 30 seconds and when the computer wakes.
- **Window.** Closing the window hides it (the client keeps running while the tray icon is on, and
  always on macOS). The Dock or taskbar opens it again. There is a single instance.
- **`aispace://` links.** The client registers for them (`package.ts` declares the scheme too):
  - `show`
  - `open?app=<id>`
  - `inbox`
  - `chat?agent=&text=`: the text is a draft and is never sent.
- **Open at login** starts the client hidden. It is a login item on macOS and Windows, and an XDG
  autostart entry on Linux.
- **Preferences** has these sections:
  - General: the tray or menu bar icon, open at login, language and appearance.
  - Connections: the list, Make Default, Edit, Add, and Remove with "also remove its saved
    sign-in".
  - Voice: see [Voice in any app](#voice-in-any-app).

## Voice in any app

The native clients' system-wide voice, in `src/main/features/voice.ts`. Both keys are off until
turned on in Preferences › Voice. The receiving Space is always the selected one.

### Hold a key to talk

Hold the key anywhere, talk, and let go. The words go into the field in front.

- **The hold.** A press counts after 0.25 s; a shorter tap does nothing. Another key pressed while
  recording cancels it (a shortcut, not dictation). A recording stops by itself at 90 s.
- **The speech.** The microphone streams to the Space's live route `WS /api/voice/realtime`
  (`LiveSession` from `desktop/linux/src/core/voice.ts`), so the words show as they are said. When
  the Space has no live route, the clip goes to `POST /api/voice/transcribe` on release.
  `GET /api/voice` is asked first; "not configured", "offline" and "not signed in" are shown in
  the overlay instead of recording.
- **Sign-in.** Every call, the socket included, goes with the Space's Electron session cookies
  and the Space's own `Origin` (`src/main/voice-space.ts`). The socket is Node's built-in
  WebSocket with those headers; it does not use the session's proxy.
- **The paste.** When this client's own window has a text field focused, the words are typed
  into it. Otherwise they go on the clipboard (marked transient on macOS), the paste keystroke
  (⌘V, or Ctrl+V) is posted, and the earlier clipboard (every type) is put back 0.8 s later
  unless something else was copied meanwhile. Electron has no clipboard change count, so "still
  ours" compares the text. When no keystroke can be posted (no Accessibility on macOS, Wayland),
  the words stay on the clipboard and the overlay says so.
- **Language.** Same as the client, detect, or 中文 / English / 日本語 / 한국어 (Preferences ›
  Voice). It is sent in the socket's `start` message and with the clip.

### The keys

The key hook is `uiohook-napi` 1.5.5 (libuiohook), `src/main/voice-keys.ts`. It ships prebuilt
binaries, so it is not in `trustedDependencies`. `package.ts` unpacks it from the asar, and
`build.ts` keeps it external.

| OS | What the hook can see | Dictation | Note |
| --- | --- | --- | --- |
| macOS | Left and right ⌘ ⌥ ⌃ ⇧, Caps Lock, and every ordinary key. **Not fn (Globe)**: libuiohook's modifier handler skips it, so it gives no event. Needs Accessibility. | right ⌘ (or right ⌥) | right ⌥ (or right ⌘) |
| Windows | Right Ctrl and Right Alt as separate keys | Right Ctrl (or Right Alt) | Right Alt (or Right Ctrl) |
| Linux (X11) | Right Ctrl, Right Alt, Right Super, Menu, Pause, Scroll Lock | any of these, Right Ctrl by default | any other, Right Alt by default |
| Linux (Wayland) | nothing: a global hook is not allowed | `--dictate` | — |

- On macOS, Preferences says fn cannot be used.
- On Windows, holding Right Alt or Right Ctrl taps F24 first, so the app in front does not take
  a lone Alt as "open the menu".
- **Missed releases.** libuiohook can miss a key-up (for example, when a secure field has the
  keyboard). Every other key, mouse move, click or wheel event carries the modifier flags. When
  the held key's flag is gone, the hold ends. The 90 s cap is the last backstop.
- **Wayland, or any desktop shortcut.** `ai-space-desktop --dictate` starts dictation, and running
  it again stops it. Bind it to a key in the desktop's own keyboard settings. Preferences shows
  the exact command.

### A spoken note

The second key sends the words to an app of the Space instead of pasting them.

- **Targets.** They come from `GET /api/capture`; Preferences picks one per Space. A note goes to
  `POST /api/capture/text?to=`, or with a screenshot to `POST /api/capture/image?to=`.
- **The screenshot.** It is of the display under the pointer (desktopCapturer). It is a JPEG
  stepped down to fit 3 MiB, and the overlay is left out (content protection). It needs Screen
  Recording on macOS.
- **Fallbacks.** If the image route answers 400, 404 or 413, the note goes as text. A network
  failure is retried once. A failure leaves the words on the clipboard and says so.

### The overlay

`src/main/voice-overlay.ts` with the page `src/renderer/voice/`. It is a small window at the bottom
of the screen: always on top, never focused, click-through, kept out of screenshots, in its own
in-memory session. It uses the web panel's tokens and its microphone look. The microphone is
opened only while a recording runs, through the web panel's own capture worklet at 16 kHz.

It shows:

- listening (live words, meter, elapsed time, red from 80 s) and transcribing;
- for a note, sending, then kept (with the app's label);
- what went wrong: nothing heard, the Space offline or not signed in, speech not set up there, the
  microphone refused, no app taking notes, or the text left on the clipboard.

### Preferences › Voice

- Toggles and key choices for both keys; a warning if both use the same key.
- The note's app, "attach a screenshot", and the voice language.
- Permissions:
  - macOS: Accessibility, Microphone and Screen Recording, each with Open Settings (the
    microphone offers Allow while the system has not asked yet).
  - Windows: the microphone switch.
  - Every OS: the key hook's state.
- **Try it**: records and shows what was heard, without pasting.

## What changed from the native clients' model

- **No launcher of its own.** The Mac client draws its own Home, library and screens (the screens
  kept on that Mac, `screens.json`). This client shows the panel's own, which the Space stores. So
  this client neither reads nor writes `screens.json`.
- **No native pages.** There is no native chat, inbox or terminal. The panel's windows are used.
- **WebSockets** do not go through the `aispace-ui` scheme. The panel's terminal and live voice
  input open a WebSocket to their own origin, and that does not reach the Space yet. Everything
  over HTTP, event streams included, works.
- **The panel's opt-in "open apps of this computer directly"** probes a direct site from its own
  origin. The client lets that one answer through to the panel's frame (`directOriginShim`); it
  has not been tried against a real direct site.

## Testing

`dev/fake-space.ts` stands in for a Space. It answers the panel's routes and has an access layer
with its own sign-in origin, the Space's own cookie sign-in, and a mode that is not an ai-space.

- **Tests** (`bun run electron:check`) check the pure rules and the main services against the fake
  Space. They run without Electron.
- **Screenshots** (`bun run electron:shots`) draw every page in light and dark, with the Windows
  and Linux bars.
- **Driven flows** run with the screenshots, in hidden runs: the Space's own sign-in, the access
  layer's sign-in, and the menu's panel commands. Each prints `[drive] ok|fail` with what it
  found.
- **Voice** (`bun run voice` in `desktop/electron`, `dev/voice-drive.ts`). It drives voice in hidden
  runs with `AI_SPACE_DEV_DRIVE=1`:
  - a key held and let go through the client's own key rules (no native hook);
  - a WAV file as the microphone;
  - the fake Space's live socket, clip route and capture routes (`dev/fake-voice.ts`).

  Each run prints what would be pasted or sent (`[voice] …`) and what the fake Space got: the
  socket's `start`, `Origin` and cookie, the notes. Nothing is pasted, no microphone or screen is
  read, and every `--screenshot` run keeps the key hook off. `bun run voice --shots` saves every
  overlay state in light, dark and Chinese to `dist/shots/voice`.
