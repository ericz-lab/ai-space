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

### WebSockets

The scheme has no WebSocket, and the panel builds its sockets from `location`
(`ws://space-<id>/api/terminal/ws?ticket=…`, `/api/speech/live`). So the panel's page puts a
stand-in `WebSocket` in place before the panel runs (`src/renderer/panel/ws-shim.ts`). The panel
itself is unchanged.

- **Which sockets.** One to the page's own host (`ws:`, `wss:`, or the scheme's own URL, on which a
  `ws:` protocol cannot be set) goes to the Space. Any other URL is the browser's own WebSocket.
- **The way.** Two plain requests to the panel's own origin (`src/shared/ws-wire.ts`):
  `POST /_desktop/ws` opens the socket and answers a stream of frames; `POST /_desktop/ws/<id>`
  sends. A frame is a kind byte, a 4-byte length and the payload.
- **The real socket** is opened by the main process (`src/main/ws-bridge.ts`) on the same path of
  the Space, with what the Space's own page would send: the Space's origin as `Origin` (the Space
  refuses any other), that Space session's cookies (an access layer's and the Space's own sign-in)
  and the client's user agent. Its certificates are the system's as well as Node's.
- **As a browser's.** The four states, `onopen`/`onmessage`/`onerror`/`onclose` and listeners, text
  and binary (`binaryType` blob or arraybuffer), close codes and reasons both ways, and
  `bufferedAmount`. A socket that never opened closes 1006 with no reason, as in a browser; the
  client then looks at the Space again (it may want a sign-in).
- **Backpressure.** A send is answered once the Space's socket holds less than 1 MB, so the page's
  `bufferedAmount` follows the real socket's. A page that leaves 16 MB unread is closed (1009).
- **Cleanup.** A socket closes when the page lets go of its stream (Electron cancels it: a panel
  loaded again, a closed terminal tab), on `pagehide`, after a minute without a word from the page
  (it pings every 15 seconds), when its Space is signed out, removed or moved, and on quit. A socket
  belongs to its Space's origin; another Space's page cannot send on it.
- **The microphone** works for the panel's own mic button: the panel's origin may have it, after
  the system's permission on macOS.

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
- **Microphone**: only for the panel's frame, pages of the Space's own origin and, in an app's tab,
  that app's own origin (an app on its own host or loopback port).
- **Apps of this computer.** A client on the Space's own machine (a connection to `127.0.0.1`) is a
  viewer here to the Space: loopback, no forwarding header, no bearer
  ([router.md](router.md#a-viewer-at-this-machine)). So the panel and the client's own catalogue
  get an app's loopback address, and its tile opens the app's tab on loopback, in the Space's
  session. A Space reached by its public address gives public addresses, and its apps open there.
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
- **Second launch.** A second launch hands over its `aispace://` link, `--route` and `--open` to
  the running client, then exits.
- **Close** is Cmd/Ctrl+W (on macOS in the Window menu): it hides the window.
- **Open at login** starts the client hidden. It is a login item on macOS and Windows, and an XDG
  autostart entry on Linux.
- **Preferences** has two sections:
  - General: the tray or menu bar icon, open at login, language and appearance.
  - Connections: the list, Make Default, Edit, Add, and Remove with "also remove its saved
    sign-in".

## What changed from the native clients' model

- **No launcher of its own.** The Mac client draws its own Home, library and screens (the screens
  kept on that Mac, `screens.json`). This client shows the panel's own, which the Space stores. So
  this client neither reads nor writes `screens.json`.
- **No native pages.** There is no native chat, inbox or terminal. The panel's windows are used.
- **WebSockets** reach the Space through the main process (above). The socket is Node's, not
  Chromium's: a system proxy is not used for it.
- **The panel's opt-in "open apps of this computer directly"** has no effect in the client. The
  panel probes a direct site only from an https page (`probeAllowed` in `src/web/direct.ts`), and its
  page here is on the `aispace-ui` scheme. The apps of a hub's panel therefore open on their public
  address, as in a browser that did not opt in. A Space on this computer is not affected: it gives
  loopback addresses itself.
- **Open at login on macOS** registers the app without `--hidden` (macOS 13+ login items take no
  arguments), so the window shows when it starts at login.

## Testing

`dev/fake-space.ts` stands in for a Space. It answers the panel's routes and has an access layer
with its own sign-in origin, the Space's own cookie sign-in, and a mode that is not an ai-space. It
has the Space's sockets (a terminal that echoes, live dictation), refused for another `Origin`, and
a local mode with an app on its own loopback port. `FAKE_LOG_FALLBACK=1` names the routes it has
no fixture for.

- **Tests** (`bun run electron:check`) check the pure rules and the main services against the fake
  Space. They run without Electron.
- **Screenshots** (`bun run electron:shots`) draw every page in light and dark, with the Windows
  and Linux bars.
- **Driven flows** run with the screenshots, in hidden runs. Each prints `[drive] ok|fail` with
  what it found:
  - the Space's own sign-in and the access layer's sign-in;
  - the menu's panel commands;
  - `terminal`: a session in the panel's terminal, typing, the echo on screen, a socket let go when
    its stream is aborted and when the panel loads again;
  - `voice` (with `--fake-media`, Chromium's made-up microphone): the command box's mic button
    records and the transcript comes back;
  - `direct-local`: a Space on this computer, its app's tile on loopback, the tab, its microphone.
- **The self-test** (`bun dev/lifecycle.ts`) is a visible run of about twenty seconds with
  `--selftest`. It checks the window's life (close hides, the Dock's `activate` and the tray's Open
  bring it back), the tray's menu and icon, the application menu's shortcuts and a click on its
  commands, open at login (dry), links at launch and to the running app (`open-url`), two second
  launches, and Quit.
- **The packaged app**: `bun run electron:package -- --dir`, then the screenshots and the self-test
  with `--packaged=<the app's executable>`.
- **The first launch's installer** runs in the tests against a stub `install.sh` from a mirror
  folder or URL, never the release's.
- **What a person checks**: a real click on the Dock icon and the menu bar icon, a shortcut typed on
  the keyboard (a synthetic key event does not reach the system's menu), a link opened from another
  app, the system's microphone prompt, and Windows and Linux.
