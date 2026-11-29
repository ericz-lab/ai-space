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
- **Tray / menu bar icon** (`src/main/features/tray.ts`, `src/main/tray-menu.ts`). For each saved
  Space it shows:
  - its state: Sign In…, Offline, or "N working";
  - up to 3 running turns, each opening its conversation in a chat tab;
  - up to 4 unread threads, each marked read and opened;
  - the Inbox.

  Then come Quick Chat (with its shortcut), Open, Preferences and Quit. The title (macOS) and the
  tooltip carry the unread count of every Space. While an agent works anywhere, the icon has a dot,
  drawn on the icon's own pixels (`src/shared/tray-icon.ts`).
- **Badge.** It shows the unread count of every reachable Space together:
  - the Dock badge on macOS;
  - an overlay dot on the taskbar button on Windows, with the count in its tooltip;
  - `app.setBadgeCount` on Linux launchers that support it.
- **Refresh.** Every Space is looked at again every 30 seconds and when the computer wakes.
- **Window.** Closing the window hides it (the client keeps running while the tray icon is on, and
  always on macOS). The Dock or taskbar opens it again. There is a single instance.
- **`aispace://` links.** The client registers for them (`package.ts` declares the scheme too):
  - `show`
  - `open?app=<id>`
  - `inbox`
  - `chat?agent=&text=` opens Quick Chat with that agent. The text goes into the field without
    being sent (at most 20,000 characters).
- **Open at login** starts the client hidden. It is a login item on macOS and Windows, and an XDG
  autostart entry on Linux.
- **Preferences** has four sections:
  - General: the tray or menu bar icon, open at login, language and appearance.
  - Connections: the list, Make Default, Edit, Add, and Remove with "also remove its saved
    sign-in".
  - Quick Chat: the global shortcut (see below).
  - Notifications: on or off.

### Quick Chat

`src/main/features/quick-chat.ts`, page `src/renderer/quick-chat/`.

- **The window.** A small chat window over any app:
  - 380 px wide, frameless, always on top, on every desktop;
  - a non-activating panel on macOS;
  - it grows upward from 96 to 420 px, keeping its bottom edge;
  - Esc or a click elsewhere hides it, and a reply being written goes on.

  It is placed as on the Mac: from the shortcut, in the upper middle of the screen; beside an
  anchor when a caller passes one (the floating ball).
- **The page is the panel's own chat.** `/_desktop/quick-chat.html` is served on the Space's
  `aispace-ui://space-<id>/` origin, so it shares the panel's sign-in. It renders the panel's
  `Chat.tsx` with its `styles.css`, the same agent groups (`groupAgents`), auth (`loadAuth`), i18n
  and appearance. Everything the panel's chat does works: sessions, history, new conversation,
  streaming with Stop and steer, approval cards, model and permission choices, and pictures by
  paste, drop or the paper clip.

  Only the chat's phone tabs are hidden. A list on the agent's name picks the agent, and the Space
  when there are several (Mod+J). The last agent is kept per Space. The chat's "open in a new
  window" link opens the conversation as a chat tab in the main window.
- **Ways to open it:**
  - the global shortcut: Off, ⌥ Space (the default), ⌃⌥ Space, or ⌘⇧ Space (Ctrl elsewhere).
    Preferences says when another app holds it, or when a Wayland desktop gives none;
  - the Space menu (Mod+K; the panel's search is Mod+F);
  - the tray;
  - `aispace://chat?agent=&text=`;
  - `--quick-chat` (a second launch hands it to the running client);
  - the command `quickChat.open` for other features, which takes
    `{spaceId?, agent?, text?, images?, anchor?}`, checked by `parseOpen`.
- **Not ported: the Mac's Services entry** ("Send to AI Space" in other apps' Services menu).
  Electron has no clean way to declare an NSServices provider. Other apps can use an
  `aispace://chat?text=` link instead.

### Notifications

`src/main/features/notifications.ts`.

- **What is posted.** After each look at a Space (every 30 s, every saved Space), its unread
  threads that are new or changed are posted as system notifications, at most five a look.
  - The rule is the Mac's `InboxSeen`: the first look at a Space only records what is there.
  - The record is kept per Space in `config/desktop-inbox-seen.json`, so a restart posts nothing
    twice.
- **Content.** The title is the thread's title or its app. The subtitle (macOS) is the app, plus
  the Space's name when there are several Spaces. The text is the thread's text. Alerts and
  warnings play a sound.
- **Clicks and buttons.**
  - A click selects the Space and opens the thread's link, or the panel's Inbox when it has none.
  - Mark as Read and Done are buttons on macOS (`POST /api/inbox/mark`).
  - Windows and Linux notifications have no buttons: Electron's actions are macOS only.
- **Preferences › Notifications** turns posting off. The record still follows, so turning it on
  again brings back nothing old.

### Device usage

`src/main/features/device-usage.ts`, `src/shared/device-usage.ts`.

The bundled panel does not report this computer's use: its `startDeviceUsage` stands down for the
client's `AISpaceDesktop/` user agent and leaves it to the host app. So the client reports it as
the Mac does:

- `POST /api/panel/usage/device` every 30 s while one of its windows has the focus, on every
  navigation, and an inactive beat when the focus leaves;
- `/device/open` when the tab on show becomes another app.

The device id is one per Space address. A Space accepts only the clients web, ios, macos and
android (`src/space/usage/types.ts`), so **only macOS reports** (`macos`). Windows and Linux wait
until the Space knows those clients.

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
- **Quick Chat pictures** (`--only='^quick-chat-'`) show it empty, with a draft, streaming, at an
  approval, replied, and with the agent list, in light and dark. They come from hidden runs that
  drive the real page against the fake Space's scripted chat ("slow" streams, "approval" asks).
