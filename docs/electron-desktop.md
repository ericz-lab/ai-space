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
- **Preferences** has four sections:
  - General: the tray or menu bar icon, open at login, language and appearance.
  - Connections: the list, Make Default, Edit, Add, and Remove with "also remove its saved
    sign-in".
  - Floating Ball and Desk Pet ([On the desktop](#on-the-desktop)).

## On the desktop

Two ornaments of the native clients live outside the window: the floating ball and the desk pet.
Each is a small window of its own (`src/main/overlay-window.ts`, the rules in
`src/shared/overlay.ts`): transparent, frameless, always on top at the floating level, never
focused, out of the Dock, the taskbar and Alt+Tab. Its page is the client's own
(`aispace-ui://shell/ball.html`, `pet.html`, from `src/renderer/overlay/`) in the panel's tokens and
styles, with a preload of its own (`src/preload/overlay.ts`) that passes only `ball.*` and `pet.*`
calls, answered on that window's own `webContents.ipc`. Clicks outside what it draws go to the app
under it.

| | macOS | Windows | Linux |
| --- | --- | --- | --- |
| window | `type: "panel"` (non-activating), `setAlwaysOnTop(true, "floating")`, `setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })`, hidden in Mission Control, shown with `showInactive` | `type: "toolbar"` (a tool window: no taskbar button, not in Alt+Tab), `focusable: false`, always on top | `focusable: false`, `skipTaskbar`, always on top |
| clicks through | `setIgnoreMouseEvents(true, { forward: true })`, toggled by the page's hit test on the forwarded moves | the same | `setShape` to what is drawn (Electron forwards no ignored moves there) |
| not possible | | | native Wayland: a window can neither keep above the others nor place itself, so neither ornament opens and Preferences says so. Started with `--ozone-platform=x11` (or `ELECTRON_OZONE_PLATFORM_HINT=x11`) it runs through XWayland: above normal windows, under full-screen ones |

### The floating ball

Off until Preferences › Floating Ball (or Space → Show Floating Ball) turns it on. The rules are
core's (`desktop/linux/src/core/floating-ball.ts`, the Mac's `FloatingBallRules`): the 52 px ball,
the 168 px dial with its 60 px hub, the four sections and their slots, which agent takes a
section's work, what a drag offers. `src/shared/floating-ball.ts` adds the windows, the saved
settings (`features.floatingBall`: `enabled`, `origin`, `slots` by connection), the drag and the
Quick Chat requests.

- **Where.** Its top-left is kept in Preferences. It is placed on the display that has it (else the
  nearest), inside that display's work area, and again when a display is added, removed or changed.
  With no saved place it stands at the right edge, a third of the way down.
- **The dial.** Resting the pointer on the ball for 120 ms opens the dial (the window grows to
  232 px around the dial's centre, moved in to stay whole on the screen). It closes once the
  pointer has been past its rim for three looks 100 ms apart (the main process reads the cursor).
  The sections are Keep, Space Assistant, Todo and Design Studio unless Preferences sets an app,
  an agent or None for the selected Space; the catalogue is read again when older than a minute.
  An empty section is a dashed circle with a plus; the hub names the section under the pointer.
- **A click on a section** opens Quick Chat on its agent beside the ball. An app with no agent of
  its own hands its work to Space Assistant, with the text starting "Save this to <app>:". A click
  on the hub or the closed ball does nothing.
- **A picture dropped** (one file of an image type, at most 5 MB, or an image dragged as a data
  URL) on a section opens Quick Chat on its agent with the picture. On the hub it goes to Space
  Assistant the same way: the Mac opens Share Picture there, but this client has no picture-share
  flow and the web panel has no such page. A section that cannot take it refuses the drop.
- **Drag** the ball to move it: the main process follows the cursor between the press and the
  release, so the move never depends on the page's events. Dragging the open dial closes it around
  its hub first.
- **Right-click**: Preferences…, Hide Floating Ball.
- **Quick Chat** is another feature's. The ball calls `ctx.commands.run("quickChat.open", request)`
  with `{ spaceId, agent, text?, images?, anchor }`: `agent` is the catalogue's agent id
  (`<app>/<name>`, `<peer>/<app>/<name>`), `images` are `{ name, type, dataUrl }`, `anchor` is the
  ball's screen rectangle (DIP). While no feature registers that command, the call is logged and
  does nothing.

### The desk pet

Preferences › Desk Pet: Where (In the window, On the desktop, Off) and Size (small 60, medium 80,
large 110 px). In the window, the default, it is the web panel's own pet (`src/web/Pet.tsx`),
which the panel draws inside its frame with its own setting.

On the desktop it walks and rests along the bottom of the primary display's work area (above the
Dock or the taskbar) in a window as wide as that area, which takes the pointer only over the
sprite. It is drawn with the panel's markup and styles (`.pet`, `.pet-say` in `src/web/styles.css`)
and the same sheet (`src/web/public/pet-claude.webp`, copied by `build.ts`), moved by core's
`PetMotion` (`desktop/linux/src/core/pet.ts`). `Pet.tsx` itself is not mounted there: it takes no
place to start from, no drag, no size and no pause, which the desktop pet needs; core's port of
it has them and its tests compare its table with `Pet.tsx`'s.

- **Mood.** `GET /api/pets/mood` of the selected Space, through its session, every 30 seconds while
  it walks and at once when another Space is chosen; the line shows for 6 seconds out of 20, and
  while the pointer is on the pet.
- **A click** opens what the mood points at in the main window (`#chat=<agent>` or `#inbox` in the
  panel), else plays the jump. What opens is the mood the main process read, never what the page
  says.
- **Drag** it along the bottom to move it; where it was left is kept as a fraction of the width
  (`features.deskPet.spot`).
- **Right-click**: Put the Pet in the Window, Hide the Desk Pet, Preferences….
- **Pauses** while the screen is locked or the computer sleeps (`powerMonitor`), and closes when it
  is not on the desktop. Under Reduce Motion it is hidden, as the panel's is.
- **The panel's own pet** is hidden while the pet is on the desktop or off: the panel's frame is
  loaded with `?desktop-pet=off`, and `panel.html` hides `.pet` without touching the panel's own
  setting.

### Not checked yet

- A person's run: the ball and the pet were drawn in hidden screenshot runs, and a short real run
  on macOS showed both windows at the floating level (CGWindow layer 3) with the ball at its saved
  place, but the screen was locked, so focus, hovering, click-through, drags and drops were not
  tried by hand.
- Windows and Linux were not run at all; their window kinds and the Linux input shape follow
  Electron's documentation.
- A screen already locked when the client starts is not known to be locked (Electron reports only
  the change), so the pet walks until the next lock and unlock.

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
  and Linux bars. `bun run ornament-shots` (in `desktop/electron`) draws the floating ball (closed,
  open, a section pointed at, an empty section, a picture over Keep) and the desk pet in each mood,
  on a neutral backdrop, into `dist/shots/ornaments`.
- **Driven flows** run with the screenshots, in hidden runs: the Space's own sign-in, the access
  layer's sign-in, and the menu's panel commands. Each prints `[drive] ok|fail` with what it
  found.
