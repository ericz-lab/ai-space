# The desktop client (Electron)

`desktop/electron/` is one desktop client for macOS, Windows and Linux, built with Electron,
TypeScript and React: AI Space Desktop, the one thing a release publishes. It is a client of a
Space that runs elsewhere or on this computer, and it carries the Server for its system and CPU,
which it installs and manages as this computer's Space when there is none
([This computer's Space](#this-computers-space)); the Server never runs as a child of the app.
Native clients for each system came before it
and were removed on 2026-11-28 ([editions.md](editions.md#ai-space-client)); what they had that
this client has not is [listed below](#not-in-this-client-yet). Working on it:
[desktop/electron/README.md](../desktop/electron/README.md).

## What the window is

The window is the web panel (`src/web`), with a bar above it.

- **The panel is the client's interface.** The client bundles the panel's own page
  (`src/web/main.tsx` and `styles.css`, unchanged) and shows it for the Space on show: its
  screens with edge navigation, the library, the command box, tiles, widgets, the floating chat
  and the windows its links open, its themes and its words; its built-in pages (Settings, Inbox,
  Shortcuts, Terminal, App Store, Orders, Develop, W-Pages, Remote Desktop) open as tabs ([The panel's own pages](#the-panels-own-pages)). The client draws no launcher of its
  own; the library is the page left of home, and the bar's Panel tab brings the screens back
  ([The Library and the Panel](#the-library-and-the-panel)).
- **The bar** is what a browser tab does not have:
  - the Space switcher, with the Space's state (a system menu of the saved Spaces, plus Edit
    Connections);
  - the tabs: the Panel (the panel's page, its library and screens, with the unread count), then
    each app or built-in opened as a tab;
  - the shown tab's Back, Forward, Reload and Open in Browser;
  - on Windows and Linux, the window's own buttons (the window has no frame there).
- **App tabs.** An app opens in a tab, a `WebContentsView` in the Space's session, laid under the
  bar. This happens when its tile is clicked in the panel, a link in a page leads to it, or an
  `aispace://open` link or `--open` names it. Tabs stay alive per Space while another Space or the
  panel is shown.
- **The client's own pages** use the panel's tokens, cards, fields, buttons and its Settings
  layout:
  - the first launch;
  - the client's own sections of Settings ([Settings](#settings));
  - the card over the panel when the Space cannot help itself.

The rest of this chapter is the bundled panel, for a Space whose Server is older than the new shell.
A Space that has it is shown as described next.

### A Space with the new shell

The panel of such a Space is its own page, [the shell](unified-shell.md), as a browser shows it. It
is a `WebContentsView` in the Space's session, as an app's tab is, under the same rules: no preload,
no `window.space`, the same permissions, links and popups. So the shell frames apps, source and
package, under its one head, and its sign-in, cookies and package sessions are a browser's. Framed in
the bundled page instead, on the `aispace-ui` scheme, none of them would work.

- **Which one.** `src/main/monitor.ts` asks the Space for `/next` once per Server version: a page is
  the shell, 404 the bundled panel, asked again at each look so that an upgrade shows while the client
  runs. The answer is kept for the next start. Until it is known the bundled panel's cards show.
- **The bar** has the Space switcher and Back and Forward, which move in the shell. Tabs appear only
  once something is open beside it: "Space" (with the unread count while it is not in front) and one
  tab for each app or page opened in a tab of its own. On macOS, with nothing beside it, there is no
  bar at all: [one head](#one-head).
- <a id="one-head"></a>**One head.** On macOS the page draws the window's top: the Space's name (the
  switcher), Back and Forward, and the page's own head stand level with the traffic lights, over one
  line across the window. The client writes what the page needs into `data-client-window` on its
  `<html>` (name, state, the room of the traffic lights); the page answers with the height of its head
  in `data-window-head`, and only then does the bar go, so an older Server keeps it. The heads drag
  the window (`-webkit-app-region`), and the name opens the switcher's menu by
  `aispace://spaces?x=…&y=…`. The bar comes back for what the page cannot hold: tabs, the client's
  settings, downloads, a Space out of reach and an access layer's sign-in. A narrow window (the
  page's phone layout), Windows and Linux always have it, but for [a Linux phone](#on-a-linux-phone), which has none. `shellTop` in `src/main/index.ts`
  decides; the page's side is `src/web/shell/client-window.ts`.
- **Where things open.** What the client itself is asked to open (menus, tray, notifications,
  `aispace://` links, `--open`, Quick Chat) goes into the shell by its links (`#page=inbox`,
  `#order=7`, `#chat=…`, `#/app/<id>`). An app goes inside by its first page, one of another machine
  too ([below](#apps-of-other-machines)); another page of it, and a website added by its link, opens in its tab. What a page opens beside itself
  (`target=_blank`, `window.open`, "Open in a new tab") is a tab of the client, another site the browser.
- **The Space menu** has All Apps in place of Library, Back and Forward in place of the two page items,
  New Conversation in place of Chat, and no Screens, New Screen or Web Panel.
- <a id="the-microphone"></a>**The microphone.** The client lends it to the Space's page and to the apps that page frames, a
  package of a Space on this computer (`http://<app>-<label>.localhost:<port>`) among them; whether an app may
  ask is the Space's rule ([permissions.md](permissions.md#the-microphone)). When the system keeps it, the client says
  so on the page's `<html>`, `data-client-mic` (`denied`; `restart` when it is still refused after the person was at the
  switch, since macOS may give it to a new process only; `ok`), and the page's message has the button: `aispace://microphone` opens the
  system's Microphone page, `aispace://restart` starts the client again. The client never changes the system's switch.
  Voice in any app and Live Desk, whose overlays take no click, ask the same in a dialog (`src/main/microphone.ts`, `mic-switch.ts`).
- **The client's own settings** stand in the shell's Settings, under their own title, and what is in
  them never goes to the page: [Settings in the shell](#settings-in-the-shell). ⌘, or Ctrl+comma, the
  switcher's menu, the tray and `aispace://settings` lead there. The Space's settings are ⇧⌘,.
- **In step without a bridge** (`src/shared/shell-page.ts`, `src/main/shell-page.ts`). The client runs
  a small script in the page, as DevTools would. The client's mode and language are written where the
  page keeps its own; the page's look, mode, language and voice language are read at each change and
  checked as any page's word. The bar and Quick Chat wear that look. The page's pet is hidden while the
  desk pet is on the desktop. The choices kept by the bundled panel (theme, pet, Develop's layout) are
  copied once, never over the shell's own.
- **Signed out.** The Space's own sign-in is the page's card. An access layer's is in the same view,
  under a line that names the site; a Space never seen before starts with the card and view of
  [Signing in](#signing-in).
- **Out of reach.** What is open stays, under a line with Retry. A page that could not load is a card,
  and loads by itself when the Space is back. A start without the Space shows that card, where the
  bundled panel shows its last answers.
- **Narrow.** Under 900 px the shell's list is a drawer, as in a browser; the window is at least 820. [A phone's](#on-a-linux-phone) has no least size.

Not as in the bundled panel: Develop's Preview is the browser's frame
([The Develop preview](#the-develop-preview) needs the client's bridge), and an app of this computer
opens through the Space unless the person turns the shell's own switch for it on.

### On a Linux phone

On a phone with Linux (Phosh, for one) the client is an app of the phone. It finds that out by itself, once, before
its first window: Linux lists a touchscreen in `/proc/bus/input/devices`, and the screen is at most 480 px on its
short side (`src/main/linux/phone.ts`; the rule is the page's, `phoneDevice` in `src/web/by-finger.ts`). A mouse beside
it, a remote desktop's among them, changes nothing, and neither does the size of the window. No setting turns it on
or off. A computer, a narrow window and a laptop with a touchscreen stay as they are.

- **No bar, no window buttons, no least size.** The window has what the phone leaves it, and its size is not kept.
  The Space's page has all of it: `data-client-window` says `phone`, the page keeps its phone layout on its side too
  and answers with the height of its head. The system's own gestures leave the app and end it.
- **The sheet** (`PhoneSheet` in `src/renderer/shell/Phone.tsx`), up from the lower edge, has what the bar had. The
  page opens it from its drawer's foot, "Spaces", by the link the iPhone and Android clients take (`aispace://spaces`).
  The page behind it is a picture meanwhile (`view.freeze`), since a view is always over the window's own page.
- **A line of the client's** (`PhoneHead`, 52 px) is there only where no page draws a head: an app's tab has a way back,
  its name and the sheet; a Space that is out of reach, wants a sign-in or is too old for the shell has its name, which opens
  the sheet. The first launch has none.

| In the bar | On a phone |
|---|---|
| The Space switcher, its state, Edit Connections | the sheet: Spaces |
| Tabs, select and close | the sheet: Open Tabs; the way back in the tab's line returns to the Space and keeps the tab |
| Back, Forward, Reload, Open in Browser, Close of a tab | the sheet, over a tab |
| Back and Forward in the Space | its own pages' ways back; Reload is in the sheet |
| Downloads | a notification at the start and the end (a press opens the file); the sheet: Downloads, once there is one |
| The client's settings | the sheet, and the Space's Settings under "This phone" |
| Updates | the page's notice over the drawer's foot; the sheet; Settings › General |
| Minimize, maximize, close, dragging | the phone's own |

- **Left out**: Quick Chat, Quick Order with the screenshot editor, voice in any app, Live Desk, the floating ball, the
  desk pet, the client's own browser and the tray (`featuresFor` in `src/main/features/index.ts`), with their settings (`hasSection`).
  `aispace://chat?agent=…&text=…` begins a new conversation in the Space instead. In General, "Keep running in the
  background" is the tray's switch.
- **A finger.** Chromium on Linux takes every phone for a computer with a mouse. The client says otherwise
  (`FINGER_SETTINGS`), so `pointer: coarse` and `hover: none` hold for each page and app in it, and what shows only
  under a pointer is shown always. A page has no scrollbar either: Linux has a computer's, which takes 15 px of the width.
  The window's own page is kept drawing under the Space's (`backgroundThrottling`): Linux stops what is covered, and the
  sheet would never come. The [low keyboard](unified-shell.md#as-built-the-start) is told by the screen, as before.
- **Words.** What says "this computer" says "this phone" (`phoneWords`).
- `--phone --size=419x936` draws all of it on a computer.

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
  `/api/peers`, `/api/router`, `/api/space`, `/api/app-catalog`) and pictures are kept on disk,
  up to 100 MB a Space (`CACHE_MAX_BYTES`); past that the ones written longest ago are dropped first.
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
section) is per Space, and shared by its frame and Quick Chat. The panel's frame has no preload, so it
cannot reach the window's bridge; its Settings page reaches the client's settings channels only
through the window's page ([Settings](#settings)).

The panel's language follows the client's when Settings names one. Each change is applied
once, and the panel's own language picker stands otherwise. A panel already shown takes a change
live (`setLang` in `src/renderer/panel/host.ts`), without loading again. It reports its language
only once that is known, then once per change, and never one the client set. The light/dark mode is one for the
client and its panels, and the panel's theme is the window's too
([The panel's theme in the window](#the-panels-theme-in-the-window)).

### The Library and the Panel

The panel's page is one row: the library on the left, then home and the other screens. The client
keeps the row as a browser shows it; the bar's Panel tab is the whole row
(`src/renderer/panel/host.ts`, `src/renderer/shell/TopBar.tsx`):

- The client's panel page marks its root `data-panel-host="desktop"` before the panel runs. The
  panel then draws no dock and no first-use hint, Escape in the library goes back to the screen
  shown last (not home), and it says on its root which page it shows (`data-panel-page`,
  [panel.md](panel.md#screens)), which the menu's commands read. That is the one hook the client
  needs in `src/web`.
- From home, the previous page is the library: ←, the left edge, Previous Page and a two-finger
  swipe to the right reach it, and →, the right edge, Next Page and a swipe to the left come back
  to home. The library has no left edge; the last screen's right edge is ＋.
- **Panel** is on whenever the panel's page is in front, the library included; with an app's tab
  in front it is not. A click shows the screen shown last (`#screen`), from the library or over an
  app's tab. Library ⇧⌘L / Ctrl+Shift+L in the Space menu shows the library (the panel's `#library`
  [page link](panel.md#panel-links)), Screens ⇧⌘M the first screen (`#screen=1`); both bring the
  panel to the front over an app's tab.
- The Panel tab is its icon, "Panel" and the unread count, a plain tab: a click shows the screens,
  and nothing opens under it. A new screen comes from Space › New Screen (`#new-screen`) or the
  panel's right edge on the last screen.
- Previous and Next Page (⌥⌘← / ⌥⌘→) press the panel's arrows, so they stop at the ends: the
  library and the last screen. A sideways two-finger swipe on a trackpad is the panel's own: its
  row of pages scrolls with the fingers
  ([panel.md](panel.md#the-row-in-the-desktop-client), `data-panel-swipe="own"` on its root). For a
  panel from before that row, the client turns a page itself: the wheel's sideways deltas of one
  gesture past 90 px turn one page, once per gesture, unless what is under the pointer scrolls
  sideways itself. A gesture starts at its first wheel event, the only cancelable one (so the
  listener is not passive), or after a 260 ms pause. `scrollBounce` does nothing for the panel:
  Chromium bounces only a window's own document, not one in a frame, nor a scroller in a page.
- Search stays Cmd/Ctrl+F (Edit menu) and the command box on home.

### The panel's own pages

The client mirrors the web panel in a browser: where the browser opens a new tab, the client opens
a tab; where the browser stays in the panel, so does the client. One rule decides it for every way
in (`src/shared/open.ts` `panelUrl`, `routeUrl`, `openEntry`, `builtinPage`):

| the address (on the Space's origin) | in a browser | in the client |
| --- | --- | --- |
| a built-in's page, `/?page=settings` (also `inbox`, `shortcuts`, `terminal`, `store`, `orders`, `develop`, `pages`, `desktop`: every window of `src/web/panel-link.ts` `WINDOWS`, which `src/shared/open.ts` `BUILTIN_PAGES` repeats and its test compares) | a new tab of that page | that built-in's tab |
| a chat page, `/?page=chat&agent=…&session=…` (the floating chat's "Open in a new tab", Orders' Open in chat, the tray's running turn, Quick Chat's link) | a new tab of that page | that agent's chat tab, on that conversation |
| a link to an order or a group, `/#order=12`, `/#group=3` (an Orders notification, an Inbox thread's link), and `/#orders`, `/#orders=<topic>` (a topic with no order yet) | the tab becomes the Orders page, `/?page=orders&order=12` | the Orders tab, on that order or group (`?page=orders&order=12`); `#orders=<topic>` opens no topic |
| any other link into the panel, `/#inbox`, `/#chat=…` | the launcher, with that window over it | the panel, which reads the fragment |
| the page itself, `/` or `/index.html` | the launcher | the panel |
| an app (`/_space/apps/<id>`, an app's own origin) | a new tab | the app's tab |
| any other path of the Space (`/api/…`) | a new tab | a tab of that page |
| another site | a new tab | the system browser |

The ways in, all through that rule:

| the way in | what it names |
| --- | --- |
| a built-in's tile on a screen, in the Library, the command box | `/?page=<name>` (the panel's own `PAGES_IN_TABS` in `src/web/App.tsx`, [panel.md](panel.md#built-in-pages)) |
| a widget's row or link, an Inbox thread's link | its link |
| a notification's click, a tray thread, the tray's running turn | its link; without one, the Inbox's tab |
| Quick Chat's "open in window" | the chat page |
| the app menu's Settings, Inbox, Terminal | that built-in's tab; Chat stays the floating chat, as an agent's tile does |
| `aispace://open?app=settings` (or `builtin:settings`), `aispace://inbox`, `--open=builtin:settings` | that built-in's tab |
| `aispace://open?place=/#/talk/<id>`, `/#/dashboard/<id>`, `/#/work`, `/#/work/<id>` (URL-encoded) | that place of the Space on show, for a phone's home screen; any other place is refused |
| a link or `window.open` of an app's tab (a package app on the Space's origin, another origin) | its address (`views.ts` `panelLink`) |
| a link or `window.open` inside a built-in's page | the panel's own: a built-in's page in its tab, an app's tab, the browser |
| a catalogue entry whose link is the panel's page | its link |

**A built-in's tab** is a page of the panel's own document of that Space, the one already running
in the window under the bar ([panel.md](panel.md#built-in-pages-in-a-host)): no view, no new
process, no second copy of the panel and none of its start-up requests. It is the same component a
browser's tab of `/?page=settings` shows, filling the area as there, with the client's language,
mode, socket shim and proxy, since it is the same document. It is never the Space's own panel page.

- **How the client asks.** The tab in the bar is a route of the panel (`src/main/views.ts`
  `PageTab`); selecting it takes any app's view off the window and tells the panel by its fragment
  (`#page=settings&section=…`, `#page=chat&agent=…&session=…`, `src/shared/open.ts`
  `pageFragment`, `tabFragment`); the Panel and the Library bring the screens back (`#screen`,
  `#library`). A tile, a library entry, the command box, a widget's row or a chat's "Open in a new
  tab" inside the panel need no ask at all: in host mode the panel opens the page itself, in the same
  frame of the click, and then says so (`data-panel-pages`, `data-panel-front` on its root, posted
  with the rest of its report, `pages.report`), and the bar draws its tab and makes it the route.
- **Stays mounted while its tab exists.** Hidden pages are out of the layout (`display: none`, the
  window's `open` off, so their polls stop where they stop for a closed window): a Terminal keeps its
  sessions and their screens, a chat its conversation and stream, Settings its section. ✕ (the bar's,
  or the page's own) unmounts it: a Terminal's shells end, a chat lets go of its streams.
- **One per built-in per Space** (`builtin:<name>`; a chat's is one per agent, `chat:<agent>`).
  Opened again, it comes to the front as it is; only an address that says more (a shortcut to run,
  another conversation) mounts it afresh on that address, and a Settings section, or an order or a
  group for Orders, moves it there.
- **Its name and icon** are the built-in's (the client's words, `src/shared/open.ts` `PAGE_WORDS`,
  the Space's `builtinIcons` or `/<name>.svg`; 💬 and the agent's name, as the panel reports it, for
  a chat). A built-in the panel reports that this client does not know yet (a newer Space) keeps the
  name the panel reported (`reportedPage`): it still gets its tab, and the report is never dropped.
- **Back and Forward** are off. **Reload** mounts that page afresh (`#page-reload=<id>`), not the
  panel; **Open in Browser** opens the Space's `/?page=…`.
- **Its links** are the panel's own: an app's link is an app's tab, a link to an order (`/#order=7`)
  the Orders tab on it, another link into the panel (`/#inbox`) shows the panel with that window
  over it, another site the browser.
- **The client's settings** in its Settings page: the panel's frame has no preload, so the client's
  sections there call through the window's page (`src/renderer/panel/frame-bridge.ts`,
  `src/renderer/shell/frame-bridge.ts`), which answers only a panel frame of its own and only the
  channels those sections use (`SETTINGS_TAB_CHANNELS`), and sends the frame the client's state.
- **Long streams.** Each page of the panel holds an `EventSource` on `/api/agents/watch`, and a
  chat or Orders page one on a run's `…/events` while it follows one. Chromium keeps at most six
  HTTP/1.1 connections to a host per session, and the Space's session is also the app tabs', so one
  panel with a few chat pages following runs and an app's own streams could still reach it. Those
  streams go through Node's `fetch` with the session's cookies and user agent (`proxy.ts`
  `longStream`, `session-fetch.ts` `streamFetch`), as the sockets do; they do not use the session's
  proxy.

On the fake Space with every answer 300 ms late (`--drive=timing`), a click on the Inbox, Settings or the
Terminal shows its page in 11–17 ms, first open and again.
Each built-in's tab used to be a view of its own loading the whole panel again: about 1.1 s on the
same fake Space, and about 20 requests of the panel's start each time.

The earlier rule (a built-in in the client was a window over the panel, never a tab) is gone. What
it worked around was a blank Settings: the panel's Account section called a hook after an early
return (`src/web/Auth.tsx`), React's error #310 unmounted the whole page, and Settings opens on the
section shown last, so a Settings tab on a Space with its own sign-in came up empty.

A tab whose page loaded but shows nothing (no text and nothing drawn, two looks four seconds apart)
or does not answer shows a card instead of a bare ground: "This page shows nothing" or "This page
is not responding", with Try Again and Open in Browser (`src/shared/app-view.ts` `blankProblem`,
`src/main/views.ts` `watchBlank`).

### The panel's theme in the window

The panel's appearance (its mode and theme, saved in the panel's own storage) is the window's:

- The panel's page posts its scheme and the tokens it paints on its root whenever they change. The
  window's page puts them on its own root, so the bar, the client's own Settings page and its cards wear the
  panel's theme as soon as it is picked or previewed. The last ones per Space are kept in the
  window page's storage, so a start has them before the panel loads.
- A light/dark mode picked in the panel's own Appearance section becomes the client's (`panel.mode`; the client's own Appearance row shows only with no Space),
  so the system scheme of every page follows: app tabs, Quick Chat (which also takes the panel's
  theme from the shared storage of the Space's origin), the floating ball, the desk pet and the voice
  overlay.
- The client's Appearance reaches every loaded panel at once (`__aispaceDesktop.setMode`): a panel
  that saved a mode of its own takes the client's and paints it; one that saved none follows the
  system scheme, which is the client's. A panel that loads later takes it before it paints
  (`?desktop-mode=`).

### The bar follows the app

With an app's tab in front, the bar takes that app's colour, as Safari's tab bar and Android Chrome
follow a page's `theme-color` (`src/shared/tint.ts`, read per tab in `src/main/views.ts`, drawn by
`TopBar.tsx`). No setting, and nothing an app must do.

- **Where the colour comes from**, in order: the page's `<meta name="theme-color">` (the one whose
  `media` matches, as Electron's `did-change-theme-color` reports it and a look at the page finds
  it), else the page's own background (the computed `background-color` of `body`, else of the root
  element). Only an opaque colour counts; a transparent background, or none, leaves the bar as it is.
- **When it is read again**: once the page's document is ready and after each load, when the tab
  comes to the front, after an in-page navigation (a moment later, once the page has restyled), and
  when the system or the client's theme changes (an app that follows `prefers-color-scheme` changes
  colour then). Each look is one short script with a time limit; a look for a document already
  gone is dropped, and the window is told only when the colour changes. A navigation to another
  document starts without a colour until the new page reports one.
- **When the app changes its own colours**, with no navigation (its own light/dark switch setting
  `data-theme` or a class on `<html>`, or the page following `prefers-color-scheme`): once a
  document is ready, each app tab, in front or not, waits on the page for a change that may
  recolour it (`TINT_WATCH_SCRIPT`: any attribute of the root element or of `body`, a `theme-color`
  meta or a `style` / `link` element added, removed or changed in `head`, the system's
  `prefers-color-scheme`). On one, the page looks at itself in its next animation frame, after its
  own code for the change has run and before that frame is painted, and the watch answers with that
  look, so the bar is told the colour the page is about to show and turns with it (a tab behind
  another draws no frames: it looks 100 ms later). Two later looks (0.3 s and 1.2 s) make sure of
  the colour in case the page goes on restyling. Then it waits again: at once when the colour
  changed, else 0.3 s later. No preload script and no polling: the watch is a script run in the
  page that ends at the first change, one per document; so a page that changes its root without
  pause, its colour the same, costs one look every 0.3 s at most.
- **A page that fades** its background (a CSS transition of `background-color` on `body` or the
  root element): the look answers the colour the fade ends on and the time it has left, with its
  easing, and the bar fades to it over that time, so the two arrive together.
- **The bar** takes the colour as its background in the same frame as the page, with no fade of its
  own (only a page's own fade, as above; none with reduced motion). Leaving an app's tab for the
  Panel or a built-in's page, its view stays until the panel under it has drawn
  ([No flashes between pages](#no-flashes-between-pages)), and the bar keeps the tab's colour until
  then (the state's `onScreen`). It sets `data-tint="light"` or `"dark"` by the colour's luminance, which sets the tokens its content reads
  (text, muted, hairline, the tab chip in front, hover tints) for that ground, so the Space switcher,
  the tabs, the tools and the window's own buttons stay clear on any colour (Windows' Close still
  turns red under the pointer). The downloads notice in the bar keeps the panel's own colours.
- **Where it does not apply**: the Panel and the library, a built-in's page tab, the sign-in view,
  a tab showing a load problem's card, and the first launch keep the panel's own bar.

Apps are told how to choose the colour in [app-spec.md](app-spec.md#app-pages).

### No flashes between pages

Between two pages of the window (the Panel, the Library, a built-in's or an app's tab) every frame
on screen is the page before or the page after: never a bare ground, a page without its theme or
its wallpaper, or a page half drawn (`src/main/views.ts` `layout`), and no change waits so long it
can be seen.

- **The Panel, the Library and a built-in's page** are one document: a change between them is one
  render of the panel, with nothing to wait for and no frame between by construction.
- **An app's tab coming to the front** is shown at once, a tab shown before as it was, a new one
  on its view's ground in the panel's theme until its page draws; nothing waits for its page. (It
  used to be held invisible until its first frame, up to 150 ms; the owner preferred no delay.)
- **A tab leaving for the panel's document** (the Panel, the Library, a built-in's page): the
  panel's frame under it is shown again first (while covered it is hidden with `visibility`, never
  `display: none`, so its page does not start its animations over), a page link such as `#library`
  is followed under the tab without the slide between pages (`data-desktop-still`), and the view
  leaves once the window's page and the panel have drawn (`revealPanel` in `src/main/index.ts`, at
  most about 0.3 s, usually two frames).
- **A closed tab's view** stays until what replaces it is in front.
- **A card of the window's page over a tab** (the downloads list): the tab's view always draws over
  the page, so while the card is open the view is taken off the window and a picture of it
  (`capturePage`) shown in its place (`views.ts` `freeze` / `thaw`; any route change puts the view
  back). The picture is decoded and drawn before the view leaves, and the view is back before the
  picture goes (`frozen-tab.ts` `useFrozenTab`, `view.frozen`, `view.thaw`).
- **The panel's own slide and fade** between the Library and a screen (0.28 s) stays, as in a
  browser.
- **In the background**: a tab not in front has its view off the window, as before (it draws
  nothing); the panel's frame under a tab is hidden, not unloaded.

The `flicker` check ([Testing](#testing)) records the window as the system draws it and fails on any
other frame, except a new app's tab, whose themed ground before its page is by design.

## Signing in

There is one persistent Electron session per saved Space, `persist:space-<id>`. There are no bearer
tokens.

- **The Space's own sign-in** (`SPACE_AUTH=builtin`): the panel shows its own sign-in card inside
  the window. The password goes through the proxy, the session keeps the cookie, and the client
  looks at the Space again.
- **An access layer** (Cloudflare Access and the like): a redirect away from the Space. The window
  shows the card "Sign in to this Space". Sign In opens the Space's own address in a view of its
  session. The view closes, and the client's panel loads again, once the client's own look finds
  the access layer passed: a new look when the view arrives back on the Space's origin, or any
  later one (a sign-in need not load the view's page again). A Space that also has its own sign-in
  asks for it on the panel's card, never in this view.
- **The main process's own calls** (state, apps, live counts) go through the same session, with
  manual redirects and `Origin` on writes. A 3xx, 401 or 403 means "sign in". The calls use
  `net.request` with `useSessionCookies` (`src/main/session-fetch.ts`), because Electron's
  `session.fetch` fails a manual redirect instead of answering it.
- **The user agent** is Chromium's, without Electron's token, plus `AISpaceDesktop/<v>`. On
  Windows it also carries `AISpaceWindows/<v>`, on Linux `AISpaceLinux/<v>`, because
  `src/space/feedback/client.ts` reads those first. A Space therefore names it "Windows client"
  or "Linux client" there, and "Mac client" on a Mac.
- **Microphone**: only for the panel's frame, pages of the Space's own origin and, in an app's tab,
  that tab's own origins (below: an app on its own host or loopback port, a package app on the
  origin the Space's gateway gave it).
- **Apps of this computer.** A client on the Space's own machine (a connection to `127.0.0.1`) is a
  viewer here to the Space: loopback, no forwarding header, no bearer
  ([router.md](router.md#a-viewer-at-this-machine)). So the panel and the client's own catalogue
  get an app's loopback address, and its tile opens the app's tab on loopback, in the Space's
  session. A Space reached by its public address gives public addresses, and its apps open there;
  one with the direct origin on opens them on this computer through a hub's panel too (below).
- **An app's own origins.** Every rule of an app's tab below (its links, its new windows, its
  microphone) is about the tab's own origins, stated once in `src/shared/app-view.ts`
  `tabOrigins` / `redirectOrigin`: the origin of the address the tab was opened at (its catalogue
  address as the client has it: the Space's, a loopback port, a direct origin), and every origin a
  server redirect from one of them took the tab's main frame to on the Space's package-session path
  (`/_space/package-session`, src/space/packages/gateway.ts: the entry `/_space/apps/<id>` sends a
  package app's tab, with a ticket, to the app's own per-app origin, such as
  `http://web-slides-<label>.localhost:8702` on this computer, its public name or its direct
  origin). Nothing else joins: not a site the page navigated to later, not another site's redirect,
  not an access layer's sign-in page. Before this rule the tab's own origin was its catalogue
  address's alone, so a package app's page was never "home": Web Slides' Present opened the system
  browser (`new window external`), and its links to other sites loaded in the tab.
- **Other origins**: a link a person clicks, on a page of the tab's own origins, to another origin
  leaves for that app's tab or the system browser. A page off them (an access layer's sign-in)
  keeps its links in the tab, so a sign-in can complete.
- **An app's own windows.** A new window an app's tab asks for (`window.open`, a link with
  `target=_blank`), or one of the windows it opened asks for, is decided in
  `src/shared/app-view.ts` `decidePopup`:
  - on the tab's own origins (above; the page that asks is on them too), after a click or key of
    the person's in that page within 5 s: a **window of the client**. Chromium opens it
    (`setWindowOpenHandler` → `allow`), so `window.opener`, `postMessage` and BroadcastChannel
    work between the two (a presenter view and its audience window). A `rel=noopener` link (Web
    Slides' Present) gets a window of the client too, without `window.opener`, as in a browser. It is on the
    Space's session with a tab's hardening (sandbox, context isolation, no Node, no preload, no
    webview), the same rules for its own links and windows, and the same microphone rule (the
    app's origin). Its size is the `width`/`height` the page asks for, kept between 320 × 240 and
    3840 × 2400, else 1100 × 760; its title is the page's; nothing about it is remembered;
  - a window name already open for that tab (`window.open(url, "audience")`) is loaded again and
    brought forward rather than opened twice; a tab keeps at most 4 such windows;
  - another origin: the system browser, as before; no gesture (a script's own `window.open`):
    nothing;
  - each decision is logged with what it saw, origins only:
    `view: app:web-slides new window window (url <origin>, from <origin>, own <origins>)`, and
    `view: <tab> the app's own origin <origin>` when a redirect adds one;
  - the windows close with their tab, with the Space's tabs when it is signed out or removed, and
    when the client quits; hiding the main window leaves them open. The panel's frame keeps its
    own rule (its links).
- **HTML fullscreen** (`requestFullscreen`, a slide show, a video) is allowed in tabs and these
  windows. In a tab the window goes full screen and the tab's view covers it, bar included; Escape
  returns.
- **Sign Out** (Settings › Connections) clears the partition and the panel's kept answers, and so
  does removing a Space.
- A page whose process ends is loaded again after a wait, as core's `crashReload` decides.

### Pages with unsaved changes

A page may object to being left (`beforeunload`: text not saved, a recording under way), once the
person has clicked or typed in it. Electron shows nothing for it: left alone, a navigation is dropped
without a word, and a closed view's page is never asked. So the client asks, in a dialog of the
system's that names the page, with **Leave** and **Stay** in the client's language; Enter and Escape
both stay (`src/main/leave.ts`, `src/main/leave-dialog.ts`, words in `src/shared/leave.ts`).

- **Closing a tab** asks its page and those of the windows it opened, in one question. The tab stays
  in the bar until the answer; Stay leaves all of it as it was. A window an app opened asks for itself.
- **Reload, Back, a link, another address for the tab** ask for the page left. The page's own answer
  is due before the event returns, so this dialog holds the main process, and with it the client's
  sockets, until it is answered.
- **Quitting** asks once for every page of every Space that objects, the apps inside a shell and hidden
  tabs too; more than five are counted. This is the one way out for the menu, the tray, the system, a
  restart for an update or for a permission, and closing the window where that ends the client. Stay
  also drops the restart: the next quit is an ordinary one. Closing the window where it only hides
  asks nothing: the pages go on.
- To close or quit, the client finds out with nothing closed yet: it sends each frame a `beforeunload`
  and looks whether the page objects (`OBJECTS_SCRIPT`), so a page that is then left gets a second,
  real one. A page that does not answer within 1.5 s hangs and is closed unasked (the log says so), as is a crashed one.
- **The client's own closing asks nothing**: a Space signed out, removed, moved to another address or
  that no longer knows this computer (its pages could not save there any more, and must not stay on
  show), a tab or window that only carried a download, a tab that was opened only to sign an app in.
- The client's own settings view never objects, so it is never asked about. A page of the
  Develop preview asks when it is navigated, not when its preview goes. The panel of a Space from
  before the shell asks at a quit, not when one of its built-in pages is closed or reloaded.
- When Windows ends the session, Electron sends no quit, and nothing is asked.

### Apps of this computer

A hub's panel shows this computer's apps when this computer's Space dials the hub. With the direct
origin on that Space ([router.md](router.md#the-direct-origin)), they open on its direct origin,
always and without asking: the client checks for itself that the direct name is this computer, so
the panel's opt-in and Chromium's local network prompt play no part.

- **The ask.** The panel's host (`src/renderer/panel/direct-host.ts`) gives the panel
  `window.__panelHost.direct.confirm(targets)`, one probe url per Space (`src/web/direct.ts`). It
  goes over the frame bridge on `direct.confirm`; the window's page puts the frame's own Space
  first, so a panel can only ask for its own connection.
- **The check** (`src/main/direct.ts`, pure): at most 16 targets, each a short Space id and an
  `https:` url with a name (not an address). The name must resolve to loopback addresses only
  (127.0.0.0/8, ::1): a name with any other address is never fetched, which is what makes it this
  computer and keeps a remote panel from using the client to reach another host. Then
  `GET <origin>/_space/direct`, no credentials, no redirect followed, 3 s, a body of at most 4 KiB;
  the Space is confirmed when the answer's `spaceId` is its id. The answer holds 5 minutes per
  connection, Space and origin. Any failure is "not confirmed", with a `direct:` line in the log.
- **Opening.** Each confirmed url gives that connection a direct site: its host without the first
  label, and its port. A link to `https://<name>.<that domain>:<that port>` opens in the client
  (`src/shared/open.ts` `isDirectUrl`, part of `isSpaceUrl`), never in the browser. The client's
  catalogue has no direct address of an app, so such a link is a page tab of the Space (titled with
  its name), not the app's tab. A package tile opened with `?local=1` goes to the hub's entry,
  whose redirect to the direct origin's ticket path makes that origin the tab's own
  (`redirectOrigin`, above).
- A site goes when a later check of its url fails, and all of a connection's sites and answers go
  when it is removed or its address changes.
- Not done: the tray, the launcher and `--open` open an entry at its catalogue address
  (`OpenContext.direct` is unused), since the catalogue the client reads keeps no `direct` field.

### Apps of other machines

A peer's app usually has an address on another site than the panel's, behind an access layer. A browser gives a frame
there no sign-in cookie, so in a browser the shell offers a tab. An installed package has a session made for its frame
([app-packages.md](app-packages.md#in-a-frame)) and needs none of this. For the others this client gives the frame what
the app's own tab has (`src/main/app-frames.ts`, its rules in `src/shared/app-frames.ts`):

- **Which.** The https origins of the Space's own apps that a browser would not frame. Never a website added by its link.
  The client writes them on the page's `<html>` (`data-client-frames`: `open`, and `signIn` for those that wait for a
  sign-in), and the shell frames them as any other app (`src/web/shell/client-frames.ts`): as a page, in the right pane, on
  a dashboard. An older Server's page does not read it and offers the tab.
- **The cookies.** Only the app's own page in the shell's frame, asking its own origin, has the session's cookies for that
  address added to a request (sockets too), and the cookies of the answer kept. Each keeps its own `SameSite`: another
  site's page, beside the app or inside it, still gets none. A form sent into the frame counts only from the app itself.
- **The access layer.** When the app's cookie is over, the frame is sent to a sign-in that refuses frames. The client goes
  that way itself, step by step; while the person is signed in to the layer it ends at the app with a new cookie, and the
  frame loads. Otherwise the shell shows a card with Sign in, which opens the app's tab; once the tab shows the app, it
  closes and the app is in the shell.
- **One header.** An app's page tells its header only to a panel it trusts, by default one of its own site. The client names
  the shell in `X-Space-Shell` on the frame's requests for `/_space/*`, and the app's Server puts it into `bar.js` and
  `talk.js`, as it does for a package. No page can add a header to a script another page loads. An app on an older Server
  works, with its own header under the shell's.
- **Not covered.** A cookie the page sets by script (`document.cookie`) is not kept in the frame. A request that is sent to the
  access layer while the page is open fails, as in a tab; Reload brings the app back.

## Connections and the first launch

The saved Spaces are kept in the file the native clients used, so a person who used one of them
finds their Spaces here:

- **File**: `connections.json`, `[{id, name, url, isDefault}]`, with upper-case UUID ids, and `paired: true` on a [paired Space](#a-paired-space).
- **Location**:
  - macOS: `~/Library/Application Support/ai-space/`
  - Windows: `%APPDATA%\ai-space\`
  - Linux: `$XDG_CONFIG_HOME/ai-space/`
- **Rules**: https is required, except plain http to this computer's loopback. There is exactly
  one default.
- **Unreadable file**: it is set aside as `connections.unreadable.json`.
- **Settings**: the client's own settings (Settings › Desktop Client) are `desktop-settings.json` beside it.

With a Space saved, the client opens the default one and none of the following happens. With none
saved it looks at this computer's Space ([below](#this-computers-space)) before it asks anything: the
unit, through `space service info --json`, and the port it names (for the client's own Server that port
alone, for any other 8700 too; without an answer `SPACE_PORT` from `$SPACE_HOME/.env` or
`~/.ai-space/.env`, then 8700), where `GET /api/space` must say
`product: "ai-space"`. While it looks, connects, starts or installs, the page says so
(`src/shared/welcome.ts` has what each state shows).

| On this computer | At the start of a client that has no Space yet |
| --- | --- |
| A Space answers, whoever manages it | It is saved as the default, "This Mac" (on a Mac) or "This Computer", and shown |
| The client's own Server (`managed`), stopped | It is started (`space service start`), then the same |
| The client's own Server, running but not answering | It is waited for (30 s), as it may be starting up, then the same; else the page says so and has **Restart** |
| Nothing (`none`) | The welcome page, with one button: **Get Started** installs the Server the client carries behind one progress bar ([First launch](#first-launch)), then the same |
| Nothing, and this copy carries no usable Server | The page says so; its button opens the form for another computer's Space |
| A stopped Server from a source checkout (`source`), or one the client cannot tell (`unknown`) | Nothing is installed or started; the page says why, names the unit's directory, and has **Check Again** (looks, connects or starts, never installs) |

- **A Space on another computer.** Every page has the link "Already using AI Space on another computer?
  Connect to it", also while the client looks, starts or installs, and after a failure. The address is checked before it is
  saved. It must be an ai-space, or a Space behind an access layer's sign-in. The same field takes the link of
  the Space's Settings › Connect a device ([A paired Space](#a-paired-space)). Once one is saved, or while
  its form is open, a look, start or install of this computer's Space that ends does not open over it:
  the Space here is then ready behind the page's button.
- **A failure** (the installer, or the Server's start) keeps the page, with Try Again and, under Show
  Details, the installer's code and last lines.
- **After the last connection is removed** the client looks at this computer, and does nothing by
  itself: the Space just removed would come back at once otherwise. The page's button opens it (or
  starts it, or installs one), and says which of these it will do. The client
  keeps this (`features["first-launch"].removed` of its settings): its next starts look and wait for
  the button too, until a Space is saved again, whichever it is. A Space saved, or saved and removed,
  while the start's look is still under way ends it the same way (`FirstLaunch.changed` in
  `src/main/first-launch.ts`).

A development run (`bun run electron:dev`) with nothing saved does the same with the Space on this
computer; `--local-ports=1` keeps it away from it.

### A paired Space

A Space reached through a relay ([remote.md](remote.md)) lets a device in by a link:
`https://<name>.<relay>[:port]/pair#<code>`, which Copy link in its Settings › Connect a device puts on the
clipboard. It goes into the field of a Space's address, on the first launch and in Settings › Connections.

- **The link** (`src/core/pairing.ts`) is read by the iPhone's rules: https, a plain host name, exactly
  `/pair`, no account and no query, and a code of 32 to 64 characters of base64url. One over http, one whose
  code is cut off, and one that is no such link are told apart. A Space's bare relay address is not saved: the
  form says that it wants a link.
- **Pairing** (`src/main/pairing.ts`, `src/main/features/pairing.ts`). The client makes up the claim, hands the
  code in, shows the four digits and asks whether Allow was clicked. Each try ends after 4 to 6 seconds and
  the next one has a new connection. It ends as connected, refused, over, out of reach (Try Again goes on with
  the same code and claim), a certificate that is not the Space's, not a Space that pairs, or allowed with
  nowhere to keep the credential. The window gets the host, the state and the digits, never the link; the code,
  the claim and the credential are in no log.
- **The credential** (the cookie `__Host-space_device`) goes into that Space's session,
  `persist:space-<id>`, and nowhere else; the requests of the pairing run in a session of their own in memory,
  emptied after each. So the pages, the client's own calls, its sockets and the app tabs all have it. It lies
  in the profile's cookie file as every cookie of this client does, not encrypted by the client.
- **The same Space again** keeps its place, its id, whether it is the default, and its name unless another was
  typed. An edited Space whose address becomes a link is moved there and its old session emptied.
- **App pages** are at `<app>-<hash>.<name>.<relay>`. A tab's origins take one in by the usual redirect, and
  only if it is https, on the Space's port, and exactly one name before the Space's own (`isRelayApp` in
  `src/shared/app-view.ts`). The router domain and direct sites such a Space names count for nothing.
- **Removed on the Space's computer**: a 401 with `auth: "unpaired"`, or a page sent to `/pair`. This is the
  state `unpaired`, not `signin`: what is open of the Space goes, and a card says so and takes a new link. Sign
  Out here ends the same way. A 401 on a page's request makes the client look at once; else the next look
  finds it, within 30 seconds.
- **A connection that died** without a word ([remote.md](remote.md#a-phones-network)). The client's own GETs
  end after 4 and 5 seconds and are asked again over a new connection (`src/main/steady-fetch.ts`), and so are
  the pages the client loads (`src/main/page-load.ts`). When that shows that a connection had died, when the
  computer woke, and when its network changed, the Space's pages get the event `online`, on which the shell
  looks at its streams (`src/web/live-stream.ts`).
- **A write is sent once.** Chromium by itself sends a request again, a POST too, when the kept connection it
  went out on closes without an answer. So each write of the client's own goes out on a connection nothing was sent on
  before (`writeFetch` in `src/main/session-fetch.ts`: a pool of its own in memory, with the Space's cookie on the
  request), and is never tried again. A page's writes are
  the browser's: there the shell's `requestId` keeps one from being done twice, as in any browser.
- **Removing it** empties its session. The Space keeps the device in its list until it is removed there.

### When the saved Space does not answer

A Space that cannot be reached has a card over its page, or a line over a page that is still open:

- **This computer's own Server, managed by the client, and stopped** (`ownDown` in
  `src/shared/local-space.ts`): "AI Space is not running", with **Start**
  (`space service start`, as in Settings); the network's error is behind Show Details. While it starts,
  or while the client installs its newer version, the card says so; a start that failed, or after
  which nothing answered in 30 s, says why. Once the Space answers its page loads by itself.
- **The same Server, whose unit runs but which does not answer**: "AI Space is not answering", with
  **Restart** and Try Again (it may still be starting up). A start would change nothing: the service
  manager leaves a running unit alone.
- **A Space on this computer the client does not manage**, or cannot tell from a tunnel to another
  one's: the error, the `space start` command, and Try Again.
- **A Space elsewhere**: the error and Try Again.

An address on this computer does not say whose Space it is: a tunnel may use the Server's port while the
Server is stopped, and Start would then open this computer's Space in place of the other one. So a saved
Space is the client's own Server only once a look saw the unit run and answer at `127.0.0.1` with its port
(`seenOwn`; kept as `features["local-space"].own` of the client's settings), and no longer once something
answers there while the unit does not run. One saved as `localhost` never counts.

The client looks at this computer again when such a Space goes out of reach, so a Server stopped a
moment ago is known to be stopped.

## This computer's Space

Each package of the client carries the Server for its system and CPU: the archive
`ai-space-<version>-<os>-<arch>.tar.gz` that `release/server.ts` builds, with its `payload.json`
`{product, version, commit, os, arch, file, sha256, size, bun}`, as one opaque file in the app's
`resources/space/` (not in `app.asar`, never unpacked into the app;
[release.md](release.md#the-server-inside-the-client)). `src/main/local-space.ts` (no
Electron) installs, upgrades, starts, stops and removes it with the archive's own installer and the
installed `space` command. A development run carries none; `--payload=<dir>` points it at a payload
folder (`dev/stub-payload.ts` makes a stand-in for the screenshots).

The install is the standard Server, the same one `deploy/install.sh` writes from source: the
per-user background service (the systemd user unit `ai-space.service`, the LaunchAgent
`ai.space.server`, the Task Scheduler task `ai-space`;
[release.md](release.md#the-background-service)), the program in `~/.local/share/ai-space`
(`%LOCALAPPDATA%\ai-space` on Windows) as `releases/<version>` with `current`, the workspace
`~/.ai-space`, the command `~/.local/bin/space`. It is not a child of the app: it keeps running after
the app quits, and starts at login (or at boot with lingering on Linux). There is no "Local"
edition and no marker in the workspace.

### Who manages it

Ownership is decided by the **unit**, never by a folder existing. The client asks
`space service info --json` of the installed release (`<prefix>/current`, `AI_SPACE_PREFIX` or the
installers' default), else of the payload's own `space`, unpacked to a temporary folder (at launch
and when Settings shows the section; the look every two minutes keeps that answer and asks only the
port, so it never unpacks the archive again); the answer names the unit, whether it runs, its
`root` and its `source` (core's `classifyLocal`):

| State on this computer | Client does |
| --- | --- |
| No unit, and nothing answers on the port (`none`) | Offers to install from the bundle |
| The unit runs `<prefix>/current` of a release (`managed`) | Manages it: start, stop, restart; upgrades it when the payload is newer; never downgrades |
| The unit runs a source checkout (`source`) | Connects only; shows "Managed from source"; never installs over it, even while it is stopped |
| Something answers on the port, but there is no unit (`foreign`) | Connects only |
| A unit it cannot tell, or no `space` could be asked (`unknown`) | Connects only |

A copy with a payload can always ask its own `space`, so a computer it could not ask is `unknown`,
never `none`.

### First launch

Get Started ([above](#connections-and-the-first-launch)) on a `none` computer:

1. `payload.json` is read and the archive's SHA-256 checked against it; a copy without a usable
   payload installs nothing.
2. The archive is unpacked to a temporary folder (Windows' own `tar.exe` there) and its installer
   run: `install.sh` with bash (`/bin/bash` on macOS), `install.ps1` with Windows PowerShell's full
   path, with `AI_SPACE_NO_OPEN=1` and `AI_SPACE_INSTALLED_BY=desktop` (the installer writes
   `<prefix>/installed-by`, so `space upgrade` there leaves upgrades to the client); on macOS `PATH` starts with `/usr/bin:/bin:/usr/sbin:/sbin`,
   since a GUI app's is bare. The temporary folder is removed afterwards.
3. The client waits for the Space to answer (30 s, one look a second), then saves it as "This Mac"
   or "This Computer" and shows it. An installer that failed, or a Space that did not answer, leaves
   the last lines of the installer's output behind Show Details.

What changes this computer's Space (install, start, stop, restart, upgrade, uninstall) runs one after
the other: at a launch the first launch may start a stopped Server that the upgrade below is about to
replace, and then waits for it and finds it running. A Server that answers already is not started again.
A `space` command that does not end is given up on: after 90 s for a start, after 7 minutes for a stop, a
restart or an uninstall, which let the Server finish its work first (up to 360 s).

### The install progress bar

The installer prints no percentages, so the bar moves by steps: the client unpacking the archive,
then the lines `release/install.sh` and `deploy/install.sh` (or `install.ps1`) print. In a step the
bar goes in a straight line, from where it stood when the step began toward the step's ceiling,
covering 0.8 of the way in the step's usual length; a step that runs over then slows down near its
ceiling, so a long step never looks stuck, and one that ends early makes no jump: the next step
starts where the bar is and only goes a little faster. The ceilings follow from the usual lengths,
set so that steps of their usual length move the bar evenly to 95 %. The bar only goes forward and
reaches the end only when the Space answers.

| Step | Begins with | Usual length |
| --- | --- | --- |
| unpacking | the client unpacking the archive | 2 s |
| placing | the line `ai-space <version> (<commit>) in <dir>` | 12 s |
| apps | the line `ai-space core: installed …` | 5 s |
| starting | the installer ended well; the client waits for the Space | 4 s |

The bar is a function of the clock alone (core's `InstallProgress.value(now)`): it is drawn at each
step and at each look while waiting, plus a 250 ms tick in the app, and how often it is drawn
changes nothing. The table is `desktop/electron/src/core/first-launch.ts`; a change to those lines
in the installers needs the same change there.

### Upgrades

At launch, and on a look every two minutes for the tray, the client compares its payload with the
installed release. The payload is newer when its version is higher (core's `newer`), or the same
version built from another commit; a lower version is never installed. When it is newer, the client
asks the Space `GET /api/space/activity` as this computer's operator (the bearer is the workspace
`.env`'s `SPACE_API_TOKEN`, else `run/operator-token`):

- **idle**: it runs the payload's installer with `AI_SPACE_PREFIX=<prefix>` and
  `SPACE_HOME=<workspace>` of the installed unit; `release/install.sh` puts the earlier release back
  when the new one does not come up;
- **busy, or the answer cannot be read**: the upgrade waits, and Settings shows "Update Now"
  with what kept it busy.

A failed upgrade says so in Settings; the installed version keeps running.

An upgrade passes no `AI_SPACE_INSTALLED_BY`, so it keeps who installed the release. A Server the
one-command install put here (`installed-by` is `script`) is `managed` as well: the client starts,
stops and upgrades it when its payload is newer, and `space upgrade` keeps upgrading it from the
release. They do not fight: both run the same installer, which holds `<prefix>/install.lock`, so
never at once; both only go up, and the same version counts as current for `space upgrade`
whatever its commit, so nothing takes turns; and a release's Server archive is the client's payload
of the same commit ([release.md](release.md#upgrading)).

### Settings › This Computer's Space

- Status (running, not answering, stopped, not installed), version, install location, workspace and port.
- Start, Stop, Restart (`space service start|stop|restart` of the managed release; a start after
  which nothing answers in 30 s is an error); Open Logs opens
  the log file (macOS, Windows), or on Linux copies the `journalctl` command.
- Updates: up to date, the version ready to install, why it waited, or the failure; Update Now.
- Uninstall…, behind a confirmation that says the workspace with its apps, data and settings stays:
  it runs `space uninstall --yes` (the services, the `space` command and the program go; installing
  again picks up the workspace).
- `source`, `foreign` and `unknown` are shown read only, with the reason and what to use instead
  (for a source checkout: `space service start`, `git pull` and `deploy/install.sh` there).
- `none` with a payload: Install, which does what the first launch does.

The tray has a status line, "This computer's Space: running", "not answering", "stopped" or "updating…", and "Start
This Computer's Space" while the client's own Server is stopped.

### Size and signing

Measured on a Mac (macOS arm64, 0.3.9): the archive is 26.9 MB (about 76 MB unpacked: Bun 58 MB,
`node_modules` 10 MB); the unpacked `AI Space.app` of a `--dir` build is 307 MB; the unsigned dmg 155 MB and the zip 152 MB.

**Not verified yet: notarization of the nested archive.** Apple's notary service may or may not
inspect the `tar.gz`; the Bun inside is already signed with a Developer ID by Oven, with the
hardened runtime. Also unchecked: whether the quarantine attribute reaches the `runtime/bun` the
client unpacks. If notarization or Gatekeeper rejects it, the fallback is to ship the release tree
unpacked in `Resources` and sign `runtime/bun` with the app's identity and the JIT entitlements
Bun needs (`allow-jit`, `allow-unsigned-executable-memory`, `disable-library-validation`).

## The shell

- **The window's place.** Its size and place, maximized and full screen are kept in
  `desktop-window.json` beside the settings (`src/main/window-memory.ts`, the rules in
  `src/shared/window-state.ts`) and taken again at the next start, a restart for an update too. When
  the display it stood on is gone, or its top would be out of reach, it opens in the middle of the
  main display, as large as before as far as there is room. Full screen waits until the screen is
  unlocked. A start with `--size` and the test runs neither read nor write it.
- **Full screen in name only** (macOS). On 2026-12-31 the window stood on a desktop, as large as in
  full screen and reaching out of the display, while Electron still called it full screen: the page
  left no room for the traffic lights, and there were none. How it got there is not known; hiding and
  showing it, or entering full screen at a start, did not do it. macOS moves no window that is in full
  screen, so one that moved and reaches out of its display (`strayedFromFullScreen`) is taken out of it,
  and has its buttons and its earlier size again. The client's log says so. In full screen the place of
  the traffic lights is not set either: macOS keeps them in a strip of its own there, and a place given
  then put them out of sight.
- **App menu.** The Space menu and its shortcuts, with Cmd on macOS and Ctrl elsewhere: Back to Space, Library, Screens, New Screen, Settings, Previous and Next Page, Inbox, Chat,
  Terminal, Web Panel, Reload, Open in Browser, and Cmd/Ctrl+1–9 for the Spaces. View has Actual Size, Zoom In and Zoom Out (Cmd/Ctrl with 0, + and −; + also
  without Shift, and all three on the number pad) for the page in front: the Space's, an app's tab, a window a page opened. Chromium keeps the zoom per site. The commands act
  on the panel through what it already answers to (`src/main/panel-commands.ts`):
  - Settings, Inbox and Terminal open that built-in's tab ([The panel's own pages](#the-panels-own-pages));
    Chat sets the panel's `#chat` link (the floating chat).
  - Edit › Search presses Mod+K in the panel.
  - Previous and Next Page press the arrow keys (between the screens only).
  - Library, Screens and New Screen set the panel's page links (`#library`, `#screen=1`,
    `#new-screen`), see [The Library and the Panel](#the-library-and-the-panel).
- **Tray / menu bar icon** (`src/main/features/tray.ts`, `src/main/tray-menu.ts`). For each saved
  Space it shows:
  - its state: Sign In…, Offline, or "N working";
  - up to 3 running turns, each opening its conversation in its agent's chat tab;
  - up to 4 unread threads, each marked read and opened;
  - the Inbox (its tab).

  Then come this computer's Space's status line (and Start while the client's own Server is
  stopped; [This computer's Space](#settings--this-computers-space)), Quick Chat and Screenshot
  Order… ([Quick Order](#quick-order)) and Start Live Desk (Stop Live Desk while it runs,
  [Live Desk](#live-desk)), each with its shortcut, Open, Settings and Quit. The title (macOS)
  carries the unread count of the Space on show, the number its Inbox tile has (quiet apps' feeds
  left out, [notify.md](notify.md#inbox)), so another Space's backlog does not fill the menu bar; the
  tooltip carries the unread count of every Space. The macOS icon is a template image whose mark
  fills 16 of its 18 points, the size of the menu bar's other icons. While an agent works anywhere, the icon has a dot,
  drawn on the icon's own pixels (`src/shared/tray-icon.ts`).
- **Badge.** It shows the unread count of every reachable Space together:
  - the Dock badge on macOS;
  - an overlay dot on the taskbar button on Windows, with the count in its tooltip;
  - `app.setBadgeCount` on Linux launchers that support it.
- **Refresh.** Every Space is looked at again every 30 seconds, when the computer wakes and when it
  is on another network (its own addresses changed, `src/main/network-watch.ts`); one out of reach after
  2, 4, 8 and 16 seconds, then every 30. A
  write of the panel's that changes the counts (marking inbox threads read or done, starting or
  stopping an agent's run, installing or removing an app, signing in or out; `src/shared/live.ts`
  `writeChangesLive`) is followed at once by a look that starts after it, so the bar's badge, the
  tray, the Dock and the taskbar change with the Inbox. When the window comes back to the front and
  when the Panel is shown again over an app's tab, the client looks again (at most once per 5 s) and
  gives the panel's page a focus event, on which it reads its own counts again (the Inbox tile, the
  catalogue; [panel.md](panel.md#inbox)).
- **The bar and the window's states.** The bar is 44 px high, its row level with the traffic lights
  (at 16 px, 12 px high). On macOS it leaves 84 px for them, except in full screen, where macOS hides
  them: the main process passes `enter-full-screen`/`leave-full-screen` to the page and the switcher
  then starts at the bar's normal 10 px. On macOS the height and that room are divided by the page's
  zoom, so they stay level with the lights at any zoom. On Windows and Linux the drawn Maximize
  button becomes Restore while the window is maximized (`maximize`/`unmaximize`). The idea is
  Magpie's (`yetone/magpie`, Wails): the page draws the bar under a hidden title bar, its sizes kept
  in screen points with `--zoom`, and the window's state pushed to the page for the Windows
  caption's Restore glyph; Magpie keeps its 96 px inset in full screen, this bar does not.
- **Window.** Closing the window hides it (the client keeps running while the tray icon is on, and
  always on macOS; on Windows and Linux with the icon off, closing it quits the client, whatever
  else of it is open, after [asking](#pages-with-unsaved-changes) for pages with unsaved changes). The Dock or taskbar opens it again. There is a single instance.
- **`aispace://` links.** The client registers for them (`package.ts` declares the scheme too):
  - `show`
  - `open?app=<id>` (a built-in's name, `settings` or `builtin:settings`, opens that built-in's tab)
  - `talk?id=<conversation>` (that conversation, in the Space on show, to go on with what another
    program began in it; an id that is not one, and a client older than the link, only show the window)
  - `inbox` (the Inbox's tab)
  - `settings` (the client's own [Settings](#settings))
  - `chat?agent=&text=` opens Quick Chat with that agent. The text goes into the field without
    being sent (at most 20,000 characters).
- **Second launch.** A second launch hands over its `aispace://` link, `--route`, `--open`,
  `--quick-chat`, `--quick-order`, `--dictate`, `--note` and `--livedesk` to the running client, then exits. With none
  of them the window is shown.
- **`--quick-chat`** opens [Quick Chat](#quick-chat) only: asked alone it shows no main window, at
  the first launch (the window is made hidden) and from a second launch.
- **`--quick-order`** takes a screenshot and opens [Quick Order](#quick-order)'s editor (and then
  its box) only, the same way: asked alone it shows no main window.
- **`--dictate`** toggles voice input ([Voice in any app](#voice-in-any-app)). Asked alone it shows
  no window, at the first launch (the window is made hidden) and from a second launch, so the words
  go into the app in front; beside a link, `--route` or `--open` those still show it.
- **`--livedesk`** is a press of [Live Desk](#live-desk)'s shortcut (start; while it runs interrupt,
  twice to end), windowless the same way.
- **Close** is Cmd/Ctrl+W (on macOS in the Window menu): it hides the window.
- **Quit** ends the client only. The Space, its apps and its runs go on (stopping this computer's
  Space is Settings' Stop, [This computer's Space](#this-computers-space)), and a run whose
  stream it was showing is found again when it reconnects. A computer that
  sleeps does not keep its Space working: the client looks at every Space again when it wakes, and
  work that must go on while a laptop sleeps belongs on a machine that does not
  ([release.md](release.md#the-background-service)).
- **Open at login** starts the client hidden. It is a login item on macOS and Windows, and an XDG
  autostart entry on Linux.
- **Settings**: one place for the Space's settings and the client's, see [Settings](#settings).

### Settings

The client has one settings place: the panel's own Settings page in the Settings tab. Its nav is the
Space's sections, as in a browser, plus one item at the end, **Desktop Client** (桌面客户端), in the
client only. That item is one scrolling page: a note that these settings belong to this computer,
a row of chips that jump to each part, then one headed card group per part, in this order. They are
kept in `desktop-settings.json`. In a Space with the new shell each part is a page of its own beside
the Space's sections: [Settings in the shell](#settings-in-the-shell).
- **Connections**: the list, Make Default, Sign Out, Edit, Add (by address or by
  [link](#a-paired-space)), and Remove, which also forgets the sign-in.
- **This Computer's Space**: the Server on this computer
  ([This computer's Space](#settings--this-computers-space)).
- **Quick Chat**: the global shortcut ([Quick Chat](#quick-chat)).
- **Quick Order**: the global shortcut of the screenshot order ([Quick Order](#quick-order)).
- **Voice**: see [Voice in any app](#voice-in-any-app).
- **Live Desk**: its global shortcut and Start/Stop ([Live Desk](#live-desk)).
- **Floating Ball** ([On the desktop](#on-the-desktop)).
- **Downloads**: the folder, a save dialog for each file, the list opened at each start
  ([Downloads](#downloads)).
- **Notifications**: on or off.
- **General**: the tray or menu bar icon, open at login.

What the Space's page already has is one control there, not a second one here:
- **Language**: the Space's General › Language. The client's own words (bar, menus, tray, overlays,
  notifications) follow it: the panel reports its language and the client takes it (`panel.lang`;
  a client on "system" stays so while that is what it resolves to).
- **Appearance**: the Space's Appearance (its mode is the client's, as before).
- **Voice language**: the Space's General › Voice language; the client's dictation uses it (the
  panel reports it, `voice.set`).
- **The pet**: the Space's General › pet row; under it, in the client only, "Show the pet on the
  desktop" and, when on, its size (the desk pet). The desk pet's Settings… opens General.

**How it is built.** The client's parts stay the client's: their React code is
`src/renderer/shell/ClientSettings.tsx`, and their ids and rules are `src/shared/client-settings.ts`.
- The panel knows nothing of them. It has one generic host hook,
  `window.__panelHost.settings` ([panel.md](panel.md#a-hosts-own-settings-sections)): the client
  adds one inline item (`client:desktop`) and fills one slot, `general/pet`, under the pet row.
- `src/renderer/panel/settings-host.tsx` sets the hook in the panel's frame. Everything is drawn in
  the panel's cards, rows, switches and selects (`client-settings.css` uses only the panel's
  tokens), so it follows the page's theme, light or dark.
- A part is named `client:<id>` (`client:voice`): the page falls back to `client:desktop` and the
  client scrolls to that part's heading. An old remembered `settings-section` of a removed item
  (`client:downloads`) does the same.

**Who has the bridge.** The panel's frame has no preload; its `window.space` is a message channel
to the window's page (`src/renderer/panel/frame-bridge.ts`, set before the panel's modules).
- The window's page answers it (`src/renderer/shell/frame-bridge.ts`) only from one of its own
  panel frames, on that Space's origin, and only on the channels the sections use
  (`SETTINGS_TAB_CHANNELS`); any other channel answers "not allowed". A frame that asks gets the
  client's `state` on every change; the section shown is told with that frame's Space.
- The main process answers the window's own page only (`src/main/ipc.ts`). App tabs get nothing. A
  browser never shows the group, because the hook is absent there.
- A page of the Space framed inside the panel's origin is sandboxed without `allow-same-origin`.
  This keeps it from reaching that bridge. The panel's backdrops, which the panel reads into, are
  served from the client's own bundle (`/backdrops/`) for that reason.

**Ways in.** All of them open the Space's one Settings tab:
- the app menu's Settings… (⌘, on macOS, Ctrl+, elsewhere) and the tray's Settings…, at the
  Desktop Client page's top;
- the Space menu's Edit Connections, at Connections;
- the tray's This Computer's Space line, at that section;
- the floating ball's Settings…, at its part; the desk pet's, at the Space's General;
- a `--route=/settings/<id>` (the older `/preferences/<id>` too), from a start or a second launch.

The tab opens at the client's part named, else at the Desktop Client page's top. When the tab is
already open, it moves there through its link (`#settings=client:<id>`) without loading again.
The Settings tile and the app menu's Space Settings (⌘⇧,) open the same tab at the section the
panel showed last, as in a browser.

**With no Space to host it.** This covers no Space saved, the Space wanting a sign-in, out of
reach, or not an ai-space, and a new shell of an older Server, which has no place for them. The same
ways in open the window's own Settings page (`/settings/<id>`): the same look, the client's sections
alone in the menu, one page each. It then also holds what
lives in the Space's sections otherwise (language with "follow system", appearance, voice
language, the desk pet), so nothing is out of reach. This keeps
Connections (add a Space, sign in again) and This Computer's Space (start the Server) reachable
when they matter most; on the first-launch page Settings… and the tray's Settings… reach it. The
bar has no Settings button: on Windows and Linux the window has no frame and no menu bar, so the
pointer's ways there are the tray's Settings…, the Space menu's Edit Connections and the Settings
tile, and Ctrl+, the keyboard's. While the Space is still being
looked at, the client waits for the answer, for up to five seconds (`settingsPlace`).

### Settings in the shell

The Settings page of [the new shell](#a-space-with-the-new-shell) lists the client's sections under
the Space's, below the title Desktop Client (桌面客户端), in the same rows. Each is a page of its own,
with an address (`#/settings/client:voice`). The rail, the head and the menu are the page's and stay.
A browser shows none of it.

**Who draws what.** These settings hold the connections, the sign-outs, the Server on this computer
and the system permissions, and the page may be a remote machine's. So the page gets the sections'
names and icons only. What is in a section is drawn by the client in a view of its own
(`aispace-ui://settings/`, `src/renderer/settings/`, the same sections as the window's own page),
which the main process lays over the page's content area (`src/main/settings-view.ts`). The view
wears the page's theme, scheme, text size, zoom and language.

**What the two say**, in attributes of the page's `<html>`, with no bridge and no channel
(`src/web/shell/client-settings.ts`, `src/shared/settings-view.ts`):
- `data-client-settings`, written by the client: the title, the sections, and the one on show.
- `data-client-settings-place`, written by the page: empty for "I have a place, none is open", else
  the section and the area, as distances from the page's edges. A page that has not written it
  1.5 s after it was ready is an older Server's, and the settings open as the window's own page. An
  older client writes nothing, and the page keeps its one Desktop Client row, a link to
  `aispace://settings`.

**What the page cannot do.**
- Its word is taken only in its shape, for a section that exists. The area is clamped to the page's
  own; under 320 × 200 the view is not shown.
- A press, Enter or Space in the view does nothing for 350 ms after it came, moved or changed its
  section, so a page cannot lead a click meant for itself onto a setting.
- The channels answer the window's page and this view's main frame only, the view for a list of its
  own (`mayCall` in `src/shared/client-settings.ts`); anything else gets "not allowed". The view goes
  nowhere but its own address.

**When it makes way.** A view always draws over the page. So it goes when a dialog, a menu, the
search or the drawer stands over the area (`ClientPlace.tsx` looks for them; the area is empty until
they close), and when the page leaves the section, loads again, crashes or is no longer in front. A notice
at the foot only shortens it. What was typed in the view is there when it comes back.

**No flash.** The view stands there clear until its page has drawn the section; until then the page
keeps what it had there, and takes it away once the client says the section is on show. It leaves
after the page has drawn what comes next. Put aside, it stays on the window past its edge, as a view
off the window is slowed and would be late.

**The keyboard.** Tab goes from the menu into the view and out at its other end, both ways: the page has a
stop at each end of the place. ⌘K and ⌘B in the view are the page's, the window's own keys the window's.

### Quick Chat

`src/main/features/quick-chat.ts`, page `src/renderer/quick-chat/`.

- **The window.** A small chat window over any app:
  - 380 px wide, frameless, always on top, on every desktop;
  - a non-activating panel on macOS;
  - it grows upward from 96 to 420 px, keeping its bottom edge;
  - Esc or a click elsewhere hides it, and a reply being written goes on.

  It is placed from the shortcut in the upper middle of the screen; beside an
  anchor when a caller passes one (the floating ball).
- **The page is the panel's own chat.** `/_desktop/quick-chat.html` is served on the Space's
  `aispace-ui://space-<id>/` origin, so it shares the panel's sign-in. It renders the panel's
  `Chat.tsx` with its `styles.css`, the same agent groups (`groupAgents`), auth (`loadAuth`), i18n
  and appearance. Everything the panel's chat does works: sessions, history, new conversation,
  streaming with Stop and steer, approval cards, model and permission choices, and pictures by
  paste, drop or the paper clip.

  Only the chat's phone tabs are hidden. A list on the agent's name picks the agent, and the Space
  when there are several (Mod+J). The last agent is kept per Space. The chat's "open in a new
  window" link opens the conversation in the main window's panel chat.
- **Ways to open it:**
  - the global shortcut: Off, ⌥ Space (the default), ⌃⌥ Space, or ⌘⇧ Space (Ctrl elsewhere).
    Settings says when another app holds it, or when a Wayland desktop gives none;
  - the Space menu (Mod+K; the panel's search is Mod+F);
  - the tray;
  - `aispace://chat?agent=&text=`;
  - `--quick-chat` (a second launch hands it to the running client);
  - the command `quickChat.open` for other features, which takes
    `{spaceId?, agent?, text?, images?, anchor?}`, checked by `parseOpen`.
- **No Services menu entry** on macOS: Electron has no clean way to declare an NSServices
  provider. Other apps can use an `aispace://chat?text=` link instead.

### Quick Order

`src/main/features/quick-order.ts`, rules `src/shared/quick-order.ts`, page
`src/renderer/quick-order/` (快捷口谕); the screenshot editor `src/main/shot-editor.ts`, rules
`src/shared/shot-editor.ts`, page `src/renderer/shot-editor/`. A screenshot taken over any app,
marked up in an editor, then a small box to write an order ([orders.md](orders.md)) with the
picture attached, or a note with it to another app that takes both.

The box, the editor and the voice overlay wear what the page of the selected Space says it wears (`src/main/float-look.ts`,
`src/renderer/wear.ts`), and the panel's default palette until one has said so.

- **The screenshot** is taken at the press:
  - macOS: the system's own selection (`screencapture -i -x`): drag a region, or press Space to
    pick a window. Esc there takes none, and nothing opens. The file goes to a temporary folder and
    is removed once read. Without Screen Recording it is not run: the system is asked once (as
    voice asks), and the box opens straight away without a picture, saying so, with Open Settings:
    the [permission helper](#the-permission-helper), the box hidden meanwhile and back with its
    words when the helper is gone.
  - Windows and Linux: the whole display under the pointer (at most 2560 px on its long side), as
    a spoken note's screenshot. When it cannot be had the box opens without a picture, saying so.
  - The picture goes to the editor as it was taken (a PNG, at full quality, with the display's
    scale). Only what the editor sends on is stepped down to a JPEG that fits 3 MiB (the call is
    capped at 4 MiB).
- **The editor.** Frameless, always on top, on every desktop; it takes the keyboard. Its size is
  the picture's at its natural size (pixels ÷ the display's scale) plus the toolbar, within 90 % of
  the work area of the display under the pointer and at least 640 × 420, centred on it; a larger
  picture is shown scaled down. The toolbar's empty parts drag it. It is the client's own page, in
  the panel's tokens, following the client's theme and language.
  - **Tools** (the key picks it when no words are being typed): Select and move (V: click a mark to
    select it, drag to move it, Delete or Backspace removes it), Rectangle (R), Ellipse (O),
    Arrow (A), Line (L), Pen (P), Marker (M, a wide see-through highlighter), Text (T), Mosaic (B,
    a dragged region in blocks), Numbered step (N, circled numbers counting up in the order placed;
    removing one renumbers the rest), Crop (C, a dragged region becomes the picture; undoable).
    Shift makes a square or a circle, and a line or an arrow at a multiple of 45°.
  - **Colours** red (the default), orange, yellow, green, blue, purple, black, white; **sizes**
    small, medium, large (the stroke, the marker, the words, the step's circle, the mosaic's
    block), scaled by the picture's scale so they look the same on any display.
  - **Words** are typed in a real field over the picture at the click, so an input method works;
    no key acts while it composes. Clicking elsewhere or Mod+Enter keeps them, Esc drops just these
    words. A double-click on words (or a click with Text) edits them again. The flattened words are
    drawn with the field's font, size, weight, line height and colour.
  - **Undo / Redo**: Mod+Z, Shift+Mod+Z (Ctrl+Y too off macOS); each mark, move, removal and crop
    is one step.
  - **Next** (下一步; Enter or Mod+Enter when no words are being typed) flattens the
    picture with its marks at its natural size (the crop applied), hides the editor and opens the
    box with it, where the person picks whom it goes to. It is offered whatever the Space's state:
    the box says what is wrong.
  - **Copy** (Mod+C) puts the flattened picture on the clipboard, **Save…** (Mod+S) asks where to
    write it as a PNG (Downloads, `Screenshot 2026-12-09 at 14.03.22.png`, 截屏 … in Chinese); both
    then close the editor as Cancel does, and a cancelled Save dialog leaves it open.
  - **Cancel** (Esc, ×): back to the box as it was when it was open, else nothing at all (the
    picture and the marks dropped).
  - The page hands the main process only a PNG of at most 40 MiB, from its own top frame.
- **The box.** 420 px wide, frameless, always on top, on every desktop, in the upper middle of the
  display under the pointer; it takes the keyboard. It is the client's own page (not the panel's
  chat), in the panel's tokens, following the client's theme and language. It shows "Order to
  <Space>" (口谕 · <Space>; "<app> · <Space>" for another target), the choice of targets when there
  is one, the picture with Edit (标注) and × to remove it, a field (Enter
  sends, Shift+Enter is a new line, nothing while an input method composes), Send and a hint. Esc
  or × hides it and drops the picture, the marks and the words; a click elsewhere does not hide it.
- **Whom it goes to.** "Send to" lists the targets of the Space's `GET /api/capture` that take both
  words and a picture, titles in the client's language: the Space's own Orders first, then apps,
  here and on peers (a peer's says its machine when another has the same title). Another machine's
  Orders (`<peer>/space/order`) is left out. With one target there is no choice to show.
  - A click picks one, or Cmd+1…9 (Ctrl elsewhere), taken before the menu, where the same keys pick a
    Space; the words, the picture and the field's keyboard stay.
  - Every new box starts on Orders, on purpose: a bug's screenshot must not go to the last app picked.
    The pick lasts as long as the box, through another screenshot or Edit.
  - The box's words name the app picked: its title, the field's placeholder, "Sent to <app>: <label>".
- **Again.** Pressed while the box is open: the box is hidden and the new screenshot goes to the
  editor; Next there replaces the picture and the words stay, Cancel brings the box back
  as it was. Edit on the box's picture shows the editor again with its marks (kept while it is
  hidden); Next replaces the picture, the words kept. Pressed while the editor is open:
  the editor gets the new screenshot, its marks dropped.
- **Where it goes.** The Space a spoken note goes to: the one on show. Its `GET /api/capture` must
  list a target (above; without Orders the first app is the one it starts on); with no Space, one to
  sign in to, one out of reach or one with no target the box says so instead of offering Send.
  `<target>` is `space/order` unless another is picked.
  - With the picture: `POST /api/capture/image?to=<target>`, multipart `file` (`screen.jpg`),
    `text`, `via: screenshot`, `id`.
  - Without it: `POST /api/capture/text?to=<target>`, `{ text, via: "type", id }`.
  - No words, no Send: Orders refuses a picture alone.
  - `id` is made at the first try to a target and kept across retries there; another target gets one
    of its own. The fallbacks are a spoken note's:
    a picture refused (400, 404, 413) goes once as words, a network error is tried once more.
  - Kept: "Sent: Order #12" with Open, which opens the answer's link (`/#order=12`) in the main
    window's Orders tab, on that order, as an Orders notification does; the box hides by itself after 2.5 s. An app's
    answer opens in the app's tab: a relative `url`, or one on the app's own loopback or package
    origin, is that path under the app's address in the Space's list (a package's through its entry's
    `path`, which carries no `#fragment`); another http(s) address is opened as it is. When the app
    is not in the list, or the address is none of these, there is no Open. Failed: the reason
    in one line, the words and the picture kept, Send again.
- **Ways to open it:**
  - the global shortcut: Off, ⇧⌘ A (the default), ⌃⌘ A, or ⇧⌘ 2 (Ctrl+Shift+A, Ctrl+Alt+A,
    Ctrl+Shift+2 elsewhere). None is Quick Chat's or a menu's. Settings says when another app
    holds it, or when a Wayland desktop gives none;
  - the Space menu and the tray: Screenshot Order… (截图口谕…);
  - `--quick-order` (a second launch hands it to the running client), the Wayland way: bind it
    to a key in the desktop's settings;
  - the command `quickOrder.open` for other features.
- **Developer runs** never read the real screen (the stand-in picture): `--quick-order-shot=<state>`
  draws the box in a state (`<state>-other`: with the second target picked), sent on through the editor untouched, or the editor itself with sample
  marks on a mock app (`editor`); `--quick-order-drive=image|text|fallback|other` draws in the editor
  with pointer events and sends it on with its own button before the box's flow
  ([Testing](#testing), Quick Order pictures).

### Notifications

`src/main/features/notifications.ts`.

- **What is posted.** After each look at a Space (every 30 s, every saved Space), its unread
  threads that are new or changed are posted as system notifications, at most five a look.
  - The first look at a Space only records what is there.
  - The record is kept per Space in `desktop-inbox-seen.json` in the client's config folder
    (beside `connections.json` and `desktop-settings.json`), so a restart posts nothing twice.
- **Content.** The title is the thread's title or its app. The subtitle (macOS) is the app, plus
  the Space's name when there are several Spaces. The text is the thread's text. Alerts and
  warnings play a sound.
- **Clicks and buttons.**
  - A click selects the Space and opens the thread's link, or the Inbox's tab when it has none.
  - Mark as Read and Done are buttons on macOS (`POST /api/inbox/mark`).
  - Windows and Linux notifications have no buttons: Electron's actions are macOS only.
- **Settings › Notifications** turns posting off. The record still follows, so turning it on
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

### Downloads

`src/main/features/downloads.ts`, `src/shared/downloads.ts`, the bar's part in
`src/renderer/shell/Downloads.tsx`.

- **Where a file goes.** Every session a page of the client runs in takes part: each Space's (its
  app tabs and the windows they open) and the window's own (the panel's frames, Quick Chat). A
  download is saved into the folder Settings › Downloads names (the system's Downloads by
  default), under a name `downloadName` makes safe and not taken yet, also by a download of the
  same file still running ("report (1).pdf"). With "Ask where to save each file" on, the system's
  save dialog asks first. A development or test run passes `--downloads=<dir>` and never writes
  into the real Downloads folder.
- **The rule: a download the person starts inside the client stays in the client.** Whether an
  address is a file is not known before it answers, so the navigation rules stay as they are and
  the client deals with what turned out to be a file:

  | the shape | before | now |
  | --- | --- | --- |
  | a link to an attachment on the tab's own origin | saved silently | saved, shown |
  | a link with a `download` attribute (same origin) | saved silently | saved, shown |
  | a blob or `data:` a script saves | saved silently | saved, shown |
  | `target=_blank` or `window.open` (after a click) to an attachment on the tab's own origins | a window of the client, left blank | the window carried it and closes itself |
  | the Space's own address (or another app host of its router) from a page on another origin, a link or a new window | a tab of the client, left showing "This page shows nothing" | the tab carried it and closes itself; the window goes back to what it showed |
  | the panel's `target=_blank` / `window.open` to a file of the Space | the same blank tab | the same: it closes |
  | a link the panel itself saves (a blob, as Settings' theme export, a chat picture's `download`) | the window's session had no handler: Electron's own save dialog | saved, shown |
  | an attachment on another site (object storage, a presigned address) | the browser | the browser (the limit below) |

  A tab or a window counts as only a carrier when it never showed a page (no main-frame navigation
  committed) and its first load became a download (`views.ts` `dropCarrier`,
  `downloads.ts` `carrierAction`); one that showed a page stays.
- **The limit.** A link to another site still goes to the system browser, and a file there is the
  browser's download. The client cannot know beforehand that such an address is a file, a `download`
  attribute is ignored across origins by Chromium itself (and the client's pages have no preload to
  read it), and loading another site in a tab to find out would break the rule that no third-party
  page loads inside the client. Settings › Downloads says so.
- **What the person sees** (the panel's look, not a native redraw):
  - a downloads button in the bar, after the shown tab's buttons, once something was downloaded in this run:
    a ring of the progress (a turning arc while a size is unknown) and the count of running ones
    while files run, a red dot when one failed;
  - its list, a card under it: each download's kind, name, size or "512 KB of 3 MB · 16%" with a
    bar, or Saved to Downloads, Cancelled, or why it failed; Open and Show in Finder (Show in Folder
    elsewhere) for a saved one, Cancel while it runs, Retry for a failed or cancelled one, × and
    Clear for finished ones, and Open Folder. Over an app's tab the tab is a picture while the list
    is open ([No flashes between pages](#no-flashes-between-pages));
  - a brief notice in the bar, to the left of the button: "Downloading report.pdf", then "Saved
    report.pdf to Downloads" with Show, or "… did not download: the connection was lost" with
    Retry. It sits in the bar because an app's tab is a view drawn over the window's page under the
    bar, so it shows over an app's tab too (it covers the tab's buttons for those few seconds);
  - the progress of all running downloads on the Dock (macOS), the taskbar button (Windows) and the
    launcher where the desktop has Unity's API (Linux), `setProgressBar`; on macOS the Dock's
    Downloads stack bounces when one is saved (`app.dock.downloadFinished`);
  - a system notification when one ends while no window of the client has the focus (a download
    from Quick Chat, the window hidden).
- **Failures are said.** The folder that cannot be written to, a connection that broke (Chromium
  resumes a broken download by itself up to five times; an interruption that lasts 1.5 s after that
  is a failure), a server that sent no file. Retry resumes the same download where Chromium can,
  else starts it again.
- **A second click** on a file still running starts another copy, as a browser does, under its own
  name; the notice says "report.pdf is already downloading. Another copy started", the button
  pulses and its count shows both.
- **Kept**: the list is of this run only and never written to disk. The address of a download stays
  in memory for Retry only; the list the window gets and the log carry its name, size and origin,
  never a path, query or token.

## Voice in any app

System-wide voice input, in `src/main/features/voice.ts`. Both keys are off until
turned on in Settings › Voice. The receiving Space is always the selected one.

### Hold a key to talk

Hold the key anywhere, talk, and let go. The words go into the field in front.

- **The hold.** A press counts after 0.25 s; a shorter tap does nothing. Another key pressed while
  recording cancels it (a shortcut, not dictation). A recording stops by itself at 90 s.
- **The speech.** The microphone streams to the Space's live route `WS /api/voice/realtime`
  (`LiveSession` from `src/core/voice.ts`), so the words show as they are said. When
  the Space has no live route, the clip goes to `POST /api/voice/transcribe` on release.
  `GET /api/voice` is asked first; "not configured", "offline" and "not signed in" are shown in
  the overlay instead of recording.
- **Sign-in.** Every call, the socket included, goes with the Space's Electron session cookies
  and the Space's own `Origin` (`src/main/voice-space.ts`). The socket is opened as the panel's
  are ([WebSockets](#websockets), `src/main/space-socket.ts`): Node's built-in WebSocket with the
  session's cookies for its address, the Space's origin and the client's user agent, trusting the
  system's certificates too; it does not use the session's proxy.
- **Which route.** Voice input uses `/api/voice/realtime` (and
  `/api/voice`, `/api/voice/transcribe`), the compatibility routes a Space keeps with the tag
  `voice-input` ([speech.md](speech.md)), so it also works with an older Space; the panel's own
  mic button uses `/api/speech/live`.
- **The paste.** When this client's own window has a text field focused, the words are typed
  into it. Otherwise they go on the clipboard (marked transient on macOS), the paste keystroke
  (⌘V, or Ctrl+V) is posted, and the earlier clipboard (every type) is put back 0.8 s later
  unless something else was copied meanwhile. Electron has no clipboard change count, so "still
  ours" compares the text. When no keystroke can be posted (no Accessibility on macOS, Wayland),
  the words stay on the clipboard and the overlay says so.
- **Language.** Same as the client, detect, or 中文 / English / 日本語 / 한국어 (in the Space's
  Settings › General when connected, and in Desktop Client's Settings › Voice when standalone).
  It is sent in the socket's `start` message and with the clip.

### Spoken corrections

Corrections said while holding the key are drawn on the card as they are said, and hesitations left out, by the rules
of the message box ([develop.md](develop.md#spoken-corrections)). Results come about once a second; new words fade in
one after another. A text pasted into another app can no longer be changed from here, so a corrected one waits:

- **The card stays 1.5 s** after the key is let go when its corrections were on show by then, 3 s when the last words
  brought another; then the corrected text is pasted, or the note sent. Text without a correction goes at once.
- **A click on struck words brings them back**; "As I said it" brings back all of them and goes. The wait starts
  again after each click and stands still while the pointer is on the card.
- **"Insert now"**, or the key pressed and let go again, goes at once. It goes when the key is let go, as a paste with the
  key down would be another shortcut.
- **When the rules cannot tell** and the words hint at a correction, the Space's model is asked: already during
  a pause, else after the key is let go, for at most 7 s, with "Insert now" beside it.

The overlay takes the pointer only then, and only while it is on the card (on Linux, for as long as the card waits); it never takes the keyboard. The Space says in
its `ready` whether corrections are on; an earlier Space does not, and a clip sent without the live route has no `ready`, so their words
go as heard.

### The keys

The key hook is `uiohook-napi` 1.5.5 (libuiohook), `src/main/voice-keys.ts`. It ships prebuilt
binaries, so it is not in `trustedDependencies`. `package.ts` unpacks it from the asar, and
`build.ts` keeps it external.

Which way the keys reach the client is decided per desktop session (`src/shared/key-modes.ts`), and
Settings › Voice says which one is in use and why ("How the key is seen"):

| Session | How | Dictation | Note |
| --- | --- | --- | --- |
| macOS | the hook. It sees left and right ⌘ ⌥ ⌃ ⇧, Caps Lock, and every ordinary key. **Not fn (Globe)**: libuiohook's modifier handler skips it, so it gives no event. Needs Accessibility. | right ⌘ (or right ⌥) | right ⌥ (or right ⌘) |
| Windows | the hook. Right Ctrl and Right Alt as separate keys. | Right Ctrl (or Right Alt) | Right Alt (or Right Ctrl) |
| Linux (X11) | the hook (XRecord). Right Ctrl, Right Alt, Right Super, Menu, Pause, Scroll Lock. | any of these, Right Ctrl by default | any other, Right Alt by default |
| Linux (Wayland) | xdg-desktop-portal's **GlobalShortcuts** (KDE Plasma 6, GNOME 48+, Hyprland): the person picks the key in the system's dialog | suggested Ctrl+Alt+D | suggested Ctrl+Alt+Space |
| Linux (Wayland, no portal shortcuts) | a command bound to a key in the desktop's own settings, run once to start and again to send | `ai-space --dictate` | `ai-space --note` |

- **macOS.** Settings says fn cannot be used. A held key's release is also watched outside the
  hook: while a hold runs, a small `osascript -l JavaScript` loop reads
  `CGEventSourceFlagsState(kCGEventSourceStateHIDSystemState)` every 100 ms
  (`src/main/mac/flags-probe.ts`), and two readings without the key's device bit (right ⌥
  `0x40`, right ⌘ `0x10`) end the hold. It needs no permission of its own, and nothing native is
  built for it.
- **Windows.**
  - Holding Right Alt or Right Ctrl taps F24 first, so the app in front does not take a lone Alt
    as "open the menu".
  - **AltGr.** On a keyboard layout with AltGr (German, French, Polish…) Windows sends Right Alt as
    a made-up Left Ctrl followed by Right Alt. `AltGrFilter` (`src/shared/hold-key.ts`) drops that
    Left Ctrl (it comes within 30 ms, at the same time stamp), so the hold is Right Alt's alone and
    no Ctrl is left held. Settings then says Right Alt is AltGr here, where it also types
    characters, and offers **Use Right Ctrl**.
  - **An elevated window in front** (one run as administrator) hides every key from a
    low-level hook (UIPI). `native/win32/foreground.ps1`, run by `src/main/win/foreground.ts`
    while a key is on, prints the window in front and whether its process is elevated every
    400 ms. While one is in front, a running hold is let go, the overlay says the keys cannot
    reach that app once per app, and Settings says so too. The client itself running elevated
    is said as well.
  - **Sleep and lock.** After the computer wakes or the screen is unlocked, the hook is stopped and
    started again, and any hold is let go (also on macOS and Linux).
- **Missed releases.** libuiohook can miss a key-up (for example, when a secure field has the
  keyboard). Every other key, mouse move, click or wheel event carries the modifier flags. When
  the held key's flag is gone, the hold ends. The 90 s cap is the last backstop.
- **Wayland.** No app may see another's keys there, and this client never reads `/dev/input`.
  - `src/main/linux/global-shortcuts.ts` speaks to the portal over the session bus with a D-Bus
    client of its own (`src/shared/dbus-wire.ts`, `src/main/linux/dbus.ts`: no new dependency).
    It calls `CreateSession`, then `BindShortcuts`, with the ids `ai-space-dictation` and
    `ai-space-note`, and follows `Activated`, `Deactivated`, `ShortcutsChanged` and the
    session's `Closed`.
  - A shortcut's press and release make the same hold as a key (`PortalHold`). A desktop that
    reports no releases makes it a toggle: press once to start, again to send.
  - Settings shows the key the system chose. **Change…** opens the system's dialog
    (`ConfigureShortcuts`, portal version 2). **Ask again** binds once more after a refusal.
  - When the portal has no GlobalShortcuts, refuses, or the session closes, Settings says which,
    and shows the `--note` and `--dictate` commands instead.

### A spoken note

The second key sends the words to an app of the Space instead of pasting them.

- **Targets.** They come from `GET /api/capture`; Settings picks one per Space and remembers it
  per Space. With none picked a note goes to **Orders** (`space/order`) when the Space has it, else
  to the first target. A note goes to `POST /api/capture/text?to=`, or with a screenshot to
  `POST /api/capture/image?to=`.
- **`--note`** (`ai-space --note`, also to the running client) starts a note's recording,
  and run again sends it. It is the Wayland fallback, and works for a desktop shortcut on any
  system.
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

### Settings › Voice

- **How the key is seen**: the hook, the portal's shortcut (with its key, Change… and Ask again), or
  the command to bind and why the portal could not be used; on Windows the AltGr and elevated
  warnings.
- **Set up**, until the key has been seen once: Accessibility (macOS), the microphone, "press the key
  once" (Seen ✓), then "hold it, speak, let go: the words go to <app>". It is a short checklist,
  not a wizard.
- Toggles for both keys and, with the hook, their key choices; a warning if both use the same key.
- The note's app, "attach a screenshot", and (when standalone, with no Space connected) the voice language; when connected, Voice language lives in the Space's Settings › General.
- Permissions:
  - macOS: Accessibility, Microphone and Screen Recording, each with Open Settings (the
    microphone offers Allow while the system has not asked yet). For Accessibility and Screen
    Recording that is the [permission helper](#the-permission-helper).
  - Windows: the microphone switch.
  - Every OS: the key hook's state.
- **Try it**: records and shows what was heard, without pasting.

## The permission helper

macOS only. A click on a missing Accessibility, Screen Recording or Full Disk Access opens System Settings at its list
and, beside that window, a small panel with this app's icon to drag into the list: the app is added
and allowed, with no hunting for it through "+". `src/main/features/permission-helper.ts` (the window
and the drag), the flow `src/main/permission-helper.ts`, the rules `src/shared/permission-helper.ts`,
the page `src/renderer/permission-helper/`.

- **Where it is asked for**: Settings › Voice (Permissions, and Accessibility in Set up), Quick
  Order's box without a picture, and the browser's import from Chrome (Full Disk Access,
  [browser.md](browser.md#sign-ins-from-chrome)). Another feature runs the command `permission.help` with
  `{ kind, done }`, only from a person's click: the client never opens it by itself.
  - The microphone keeps its own way (the system's prompt, then the pane): its list takes no
    dropped app.
  - Live Desk does not use it. Its Accessibility and Screen Recording are not this app's but those of
    the Server's helper, "AI Space Screen"
    ([desktop.md](desktop.md#the-helpers-own-identity-on-macos)); allowing AI Space would change
    nothing there. The client itself needs only the microphone for it.
- **The panel**: 264 px wide, always on top, on every Space, never focused, so System Settings keeps
  the keyboard and its password sheet. It shows the icon with an arrow towards the window, "Drag this
  icon into the list in System Settings", and a line for an app that is listed but does not work (an
  update that changed the signature leaves such an entry): remove it with "−", then drag it in again.
  × closes it; so does Esc, a global shortcut only while the pointer is over the panel.
- **What is dragged**: the .app bundle this process runs from, a file as from Finder. The main
  process works it out from its own executable; the page names no path, and its calls are taken only
  from the panel's own top frame. In a development run it is `Electron.app`. A copy macOS runs from a
  stand-in place (App Translocation: opened from the downloads without being moved) has no lasting
  path, so only the pane opens.
- **Where it stands**: right of the window, level with its middle; else left; else below; inside the
  display's work area. It follows the window, and once the person moved the panel it keeps that place
  relative to it. It waits up to 2.5 s for the window to show; when none is found it stands at the
  right edge of the display under the pointer. The window is found with
  `CGWindowListCopyWindowInfo`, which needs no permission for owners and bounds, through
  `osascript -l JavaScript` as the key's release probe ([The keys](#the-keys)):
  `src/main/mac/settings-watch.ts`, five looks a second while the panel is open. Nothing is scripted.
- **When it goes**: the permission is looked at once a second; allowed, it says so for 1.6 s and
  closes. It closes with System Settings: 1.5 s after it quit, 10 s after its window left the screen
  (closed, minimized, on another Space), or when it has not started within 15 s. There is one panel;
  asked for the other permission it turns to that.
- **Screen Recording and a restart**: `getMediaAccessStatus("screen")` is
  `CGPreflightScreenCaptureAccess`, which answers a running process from what it knew at first, so a
  grant given now may not show. While the panel is open a new process is asked too (every 2 s,
  without a prompt; macOS judges it by the app that started it). Allowed there and not here, the
  panel offers Restart AI Space, stays until that or ×, also after System Settings is closed, and
  never restarts without the click. The restart leaves out what this run was asked once (`--hidden`,
  `--quick-order`, a link).

Not checked yet on a machine: a real drag into each list, the panel beside a real System Settings, Esc
over it, and the restart after a real Screen Recording grant.

## Live Desk

Talk with an assistant that hears you, watches this screen, speaks back and works on the screen
while you keep talking ([livedesk.md](livedesk.md) is the design and the Server's side). The client
is the microphone, the speaker, the overlay and the keys: `src/main/features/livedesk.ts`, the
session `src/main/livedesk.ts`, the overlay `src/main/livedesk-overlay.ts` with its page
`src/renderer/livedesk/` and its preload `src/preload/livedesk-overlay.ts`; the rules
`src/shared/livedesk.ts`, `livedesk-view.ts` and `livedesk-audio.ts`. The socket's messages are the
Server's own types (`src/space/livedesk/types.ts`, imported as types; what comes in is decoded,
and a message this client does not know is skipped).

### Start, interrupt, end

- **The shortcut** (Settings › Live Desk): ⌃⌘J by default on macOS, Ctrl+Alt+J elsewhere; ⌃⌘K,
  ⇧⌘J (Ctrl+Alt+K, Ctrl+Shift+J) or Off. None is Quick Chat's, Quick Order's or a menu's, and voice
  input holds a lone modifier, which a chord with a letter cancels, so the two never meet. Ctrl+Alt+L
  is not offered: KDE and older Ubuntu lock the screen with it. Settings says when another app holds
  it, and on Wayland, where apps get no shortcut, to bind `--livedesk` instead.
- **A press** starts. While a session runs a press interrupts (what is being said and done stops,
  the speaker is emptied at once), and a second press within 1.5 s ends it. The press that started
  does not count towards that double (`HotkeyRules`). `--livedesk` (also from a second launch) is
  the same press, so a desktop's own shortcut bound to it works the same.
- **The tray's** Start Live Desk starts; while a session runs the item is Stop Live Desk and ends it
  at once. Settings › Live Desk has the same button.
- **Esc** interrupts while the state is `acting`. It is a global shortcut only then: registered when
  the state turns `acting`, released as soon as it is anything else and at the end, so Esc is never
  taken from the app in front otherwise.
- **A confirm** (the model asks before sending, paying, deleting) is answered aloud, or with ⌃⌘Y /
  ⌃⌘N (Ctrl+Shift+Y / Ctrl+Shift+N elsewhere: not Ctrl+Alt, which is AltGr on some layouts and types
  characters there). Those two are registered only while the card is shown. The card goes on the
  Server's `confirm.done` for its id (answered here or aloud, the Server's 30 s, an interrupt, the
  end), when it is answered here, when an action starts, and after 31 s as a backstop for a
  `confirm.done` that never came. Not when the state turns `acting`: the confirm itself runs in the
  serial lane, so the state is `acting` while it waits.
- **The end**: the Server's `closed` (its reason shown), the socket lost, a `stop` not answered
  within 2 s, the microphone refused. The overlay says why for a few seconds, then hides; every
  key is let go.

### Which Space

Live Desk drives this computer's screen, so it runs only with this computer's Space: the Space on
show must have an address on loopback (`isLocalSpace`). With another machine's Space on show the
overlay says so and nothing starts. Then:

1. `GET /api/livedesk/status` (`LivedeskStatus` in `src/space/livedesk/types.ts`): `on` says
   whether Live Desk is on there; when it is, a non-empty `missing` (no realtime model, no capture)
   is said and nothing opens. A 404 is a Server older than the client; a sign-in or no answer is
   said as voice input says it.
2. `WS /api/livedesk/live`, opened as voice input's socket ([Voice in any app](#voice-in-any-app):
   the session's cookies, the Space's origin, the client's user agent, `src/main/space-socket.ts`).
3. `start` with the voice language (Settings › General › Voice language, or Settings › Voice when
   standalone; "detect" sends none).

### The microphone and the speaker

Both live in the overlay's page, so the browser's echo cancellation hears what the speaker plays:
the model's voice comes out of this machine, and a microphone that heard it would interrupt the
model with its own words.

- **The microphone**: `getUserMedia` with echo cancellation, noise suppression and auto gain on,
  at 16 kHz mono through the web panel's own capture worklet (`captureProcessor` of
  `src/web/voice.ts`, as the voice overlay), 1600 samples (100 ms) of PCM16 a binary frame. Frames
  before `ready` are dropped (no model hears them yet). The overlay's session (`livedesk-overlay`,
  in memory) grants the microphone to that page only, after the system's permission.
- **The speaker**: an `AudioContext` at `ready.audio.sampleRate` and an AudioWorklet
  (`space-speaker`) around `PcmJitter`: it waits for 80 ms of speech before it plays (or for 80 ms
  with nothing new: the end of a short line is not held back), gives silence when it runs dry and
  waits again, keeps an odd byte for the next piece, holds at most 30 s (the oldest dropped), and
  `flush` (the Server's, or an interrupt here) empties it at once. The worklet's source is built
  from `PcmJitter.toString()`, so the tested class is the one that plays.

### The overlay

One window over the whole display (its bounds, not its work area): transparent, frameless, at the
screen-saver level (over full-screen apps and the menu bar), on every Space and desktop, never
focused, out of the Dock, the taskbar and Alt+Tab (`type: "panel"` on macOS, `"toolbar"` on
Windows, `"notification"` on Linux, as the voice overlay), and `setIgnoreMouseEvents(true)`: every
click and move goes to the app under it, everywhere. It opens over the display under the pointer;
once `ready` comes it moves to the captured display: `ready.display` when the helper gave it and
it is one of Electron's displays (the same id on macOS), else the display of `ready.screen`'s size
(in pixels or points, else of that shape), since the Server's places are fractions of that display.

It is left out of screen capture with `setContentProtection(true)`, so the model, which watches the
screen, never reads its own captions:

| System | What it does | So |
| --- | --- | --- |
| macOS | `NSWindowSharingNone` | left out of screenshots and recordings that honour the window's sharing type. ScreenCaptureKit in macOS 15 and later has been reported to capture such windows anyway; whether the desktop helper's frames and `snap` leave it out is to be checked on a machine |
| Windows | `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)` (Windows 10 2004 and later; older ones capture it black) | left out; Live Desk has no desktop helper on Windows yet |
| Linux | nothing: Electron's `setContentProtection` is macOS and Windows only | the overlay is in the helper's frames and screenshots, and the model can read it |

It draws, in the web panel's tokens and both themes (as the voice overlay), every word already in
the client's language (English or Chinese, `src/shared/strings/livedesk.ts`):

- **the state pill** at the top: connecting, listening, thinking, speaking, working on the screen,
  paused, ended (with the reason), and the shortcut's hint ("⌃⌘ J interrupts · twice ends"; Esc
  while acting);
- **captions** at the bottom centre: the model's line streaming in, the person's last line smaller
  above it; the person speaking ends the model's line; each fades 4 s after its `final`. A
  caption carries the whole line so far and replaces it;
- **actions**: a drawn pointer that glides to `at` from where the last one stood, a ring where it
  lands when its `kind` is `click` (or an `element` press), a box outline for `box`,
  the label beside the pointer; each removed on done, cancelled or failed;
- **notes**: cards at their `x`/`y` (top right, stacked, without them) that type out at about 30
  characters a second; a note replaced types only what was added (what was shown and is still the
  same stays); `notes.clear` removes them;
- **the confirm card**: the question, "say yes or no" and the two keys;
- **notices**: errors, the Space being another machine, Live Desk off there, the microphone
  refused. "Starting…" goes when `ready` comes.

What the Server writes in English is said in the client's language: an action's verb (`click`,
`type 12 characters`, `press Save`: "点击", "输入 12 个字符", "点按“Save”"; `actionText`), the
reasons an end has (`idle`, `max`, `screen locked`; `stop` and `client left` say none;
`closedText`), and an error's code, with the Server's own message under it. An element's label
goes under its box (above it at the bottom of the screen), so it covers neither the box nor the
pointer; near the right edge it keeps inside the screen.

With reduced motion nothing glides, pulses or types out (notes show whole); fades stay.

### Not checked yet

The logic is unit-tested (`src/main/livedesk.test.ts`: the session against a scripted socket;
`src/shared/livedesk.test.ts`: the hotkey, the messages, the display, the view, the notes' typing,
the jitter buffer and the worklet's source). Not yet run on a machine:

- the overlay over a real full-screen app, and that it never takes the focus or a click (its look in
  both themes and languages is drawn by `bun run livedesk-shots`);
- the microphone and the speaker together: that echo cancellation keeps the model from hearing
  itself through the speakers, and that playback has no gaps;
- whether the helper's frames leave the overlay out on macOS (above), and the Linux overlay seen
  by the model;
- Esc and the confirm keys as global shortcuts while another app is in front.

## On the desktop

Two ornaments live outside the window: the floating ball and the desk pet.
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
| Wayland | | | native Wayland: a window can neither keep above the others nor place itself. So in a Wayland session that has XWayland (`DISPLAY` set) the client moves itself to XWayland at start, before Chromium starts (`src/main/linux/ozone.ts`: `process.execve` with `--ozone-platform=x11`, same pid). The ornaments are then above normal windows, under full-screen ones. With no XWayland, or `AI_SPACE_OZONE=wayland`, or an `--ozone-platform` given, it stays native and neither ornament opens; Settings says so |

The cost of XWayland in a Wayland session is the whole client's, not only the ornaments': on a
fractionally scaled display its windows are drawn at a whole scale and stretched (a little
blurry), and input methods go through XIM. `AI_SPACE_OZONE=wayland` keeps it native for a person
who prefers that to the ornaments.

### Per-system support

What runs where, how, and how far it was checked (see [Testing](#testing) for the runs).

| Feature | Session | How | Checked |
| --- | --- | --- | --- |
| ball: above everything, never focused, its place | macOS | panel window, floating level, all Spaces and full screen | machine-tested: CGWindow layer 3, frontmost app unchanged, focus and work area (screen locked) |
| | Windows | tool window, topmost, not activating | CI (`Electron desktop windows`), on the runner's own desktop: the window's styles, place, no focus taken |
| | Linux X11 | `focusable: false`, `skipTaskbar`, always on top; Chromium makes a window that cannot be activated override-redirect, so no window manager manages it (no `_NET_WM_STATE`, in no task list, never focused) and it stacks over the managed windows | machine-tested on a bare X server (rootful XWayland): place, focus; under a window manager (openbox): override-redirect, not in `_NET_CLIENT_LIST`, and a real click on it not reaching an ordinary window raised after it: CI only |
| | Linux Wayland | itself moved to XWayland | machine-tested under headless weston: the relaunch, place, focus; weston's XWayland keeps no window above (no `_NET_WM_STATE_ABOVE`) |
| dial on hover, clicks through outside the ball | macOS | the page's hit test on forwarded moves | machine-tested by the page's events; a real pointer is not posted on macOS |
| | Windows | the same | CI, with a real pointer (`SetCursorPos`, `SendInput`) |
| | Linux (X11 and XWayland) | `setShape` | machine-tested with a real (XTEST) pointer and clicks: the dial opens and closes, the corner's click passes, the ball's reaches it |
| a section's click → Quick Chat, a picture dropped | all | the page's `ball.release`, `ball.drop` | the driven ornament runs on macOS; a real drag from another app: a person |
| hold a key → note to Orders | macOS | the hook (right ⌥), the flags probe for a missed release | machine-tested with the key fed in (posting keys needs Accessibility); the hook and the probe on a real key: a person |
| | Windows | the hook, AltGr filter, elevated-window watch | unit-tested; CI: a real `SendInput` Right Alt held, also as AltGr → the note in the fake Space's Orders |
| | Linux X11 | the hook | machine-tested: a real XTEST Right Alt held → uiohook → the note in the fake Space's Orders |
| | Linux Wayland | the portal's GlobalShortcuts | machine-tested against the real xdg-desktop-portal 1.18.4 with a stand-in backend (`dev/fake-portal.ts`): bind, Activated/Deactivated, the hold → the note in Orders. A real desktop's dialog (KDE, GNOME 48+): a person |
| | Wayland, no portal shortcuts | `--note` | unit-tested |
| Settings › Voice, › Floating Ball texts | all | per session | drawn in the screenshots: the hook on macOS, Windows and Linux; Wayland with the portal bound and with none (`settings-voice-wayland-*`; Chinese with `--lang=zh`) |

### The floating ball

Off until Settings › Floating Ball (or Space → Show Floating Ball) turns it on. The rules are
core's (`src/core/floating-ball.ts`): the 52 px ball,
the 168 px dial with its 60 px hub, the four sections and their slots, which agent takes a
section's work, what a drag offers. `src/shared/floating-ball.ts` adds the windows, the saved
settings (`features.floatingBall`: `enabled`, `origin`, `slots` by connection), the drag and the
Quick Chat requests.

- **Where.** Its top-left is kept in Settings. It is placed on the display that has it (else the
  nearest), inside that display's work area, and again when a display is added, removed or changed.
  With no saved place it stands at the right edge, a third of the way down.
- **The dial.** Resting the pointer on the ball for 120 ms opens the dial (the window grows to
  232 px around the dial's centre, moved in to stay whole on the screen). It closes once the
  pointer has been past its rim for three looks 100 ms apart (the main process reads the cursor).
  The window changes between the ball's and the dial's bounds with nothing drawn in it: the page
  draws at places in its window, and the system shows new bounds and the page's next picture in no
  fixed order, so a picture drawn for one window landed at the other's corner for a frame or two (a
  stray ball beside the opening or closing dial). The page hides what it draws (the open dial first
  shrinks away in 0.12 s, its opening backwards) and answers `ball.hidden` once that is on the
  screen; then the main process changes the bounds, and the page draws again once its window has the
  new size (the dial growing from its centre, or the ball fading in). `bun run ball-flicker` (in
  `desktop/electron`) records both on the screen, frame by frame, and fails on a stray ball.
  The sections are Keep, Space Assistant, Todo and Design Studio unless Settings sets an app,
  an agent or None for the selected Space; the catalogue is read again when older than a minute.
  An empty section is a dashed circle with a plus; the hub names the section under the pointer.
- **A click on a section** opens Quick Chat on its agent beside the ball. An app with no agent of
  its own hands its work to Space Assistant, with the text starting "Save this to <app>:". A click
  on the hub or the closed ball does nothing.
- **A picture dropped** (one file of an image type, at most 5 MB, or an image dragged as a data
  URL) on a section opens Quick Chat on its agent with the picture. On the hub it goes to Space
  Assistant the same way: this client has no picture-share flow, and the web panel has no such
  page. A section that cannot take it refuses the drop.
- **Drag** the ball to move it: the main process follows the cursor between the press and the
  release, so the move never depends on the page's events. Dragging the open dial closes it around
  its hub first.
- **Right-click**: Settings…, Hide Floating Ball.
- **Quick Chat** ([Quick Chat](#quick-chat)) is another feature's. The ball calls
  `ctx.commands.run("quickChat.open", request)` with `{ spaceId, agent, text?, images?, anchor }`:
  `agent` is the catalogue's agent id (`<app>/<name>`, `<peer>/<app>/<name>`), `images` are Quick
  Chat's own `{ name, mediaType, data }` (base64; the page's data URL is turned into it by
  `quickImage`), `anchor` is the ball's screen rectangle (DIP). Only the picture types a Space's chat
  takes are accepted on a drop (PNG, JPEG, GIF, WebP).

### The desk pet

When connected, the desk pet controls live in the Space's Settings › General (under the pet row:
"Show the pet on the desktop" and Size: small 60, medium 80, large 110 px); when standalone with no
Space, they live in Desktop Client's Settings › Desk Pet (Where: In the window, On the desktop,
Off; and Size). In the window, the default, it is the web panel's own pet (`src/web/Pet.tsx`),
which the panel draws inside its frame with its own setting.

On the desktop it walks and rests along the bottom of the primary display's work area (above the
Dock or the taskbar) in a window as wide as that area, which takes the pointer only over the
sprite. It is drawn with the panel's markup and styles (`.pet`, `.pet-say` in `src/web/styles.css`)
and the same sheet (`src/web/public/pet-claude.webp`, copied by `build.ts`), moved by core's
`PetMotion` (`src/core/pet.ts`). `Pet.tsx` itself is not mounted there: it takes no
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
- **Right-click**: Put the Pet in the Window, Hide the Desk Pet, Settings….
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
- On Windows it runs in CI only, in the `Electron desktop windows` job of `check.yml` (every change
  to the client), which passes; nobody has tried it by hand there. Linux ran on a machine without a
  window manager of its own (see [Per-system support](#per-system-support)), so "kept above another
  window" there is checked in CI only (`Electron desktop linux-x11`, under openbox).
- A screen already locked when the client starts is not known to be locked (Electron reports only
  the change), so the pet walks until the next lock and unlock.

## The Develop preview

The Develop page's Preview tab ([develop.md](develop.md#in-the-desktop-client)) shows the session's
page in a browser view of the client's own, not in a frame. So it shows pages that refuse frames,
knows the true address and title, picks on any page, takes pictures and reads the page's console.

- **Files.** The pure rules are `src/shared/preview.ts`. The views are `src/main/preview-views.ts`;
  their IPC is `src/main/features/preview.ts`. The picker put into the page is
  `src/renderer/preview-pick/world.ts`, bundled to `dist/preview-pick.js`. The page's side is
  `src/web/develop/panels/NativePreview.tsx` and `preview-native.ts`, and
  `src/space/develop/preview-native.ts` is shared by both.
- **One view per Develop session.** It is a `WebContentsView` the main process places on the window
  over the tab's stage. At most three are kept across the window; past that, the one shown longest
  ago closes. A view closes with its session's page (the panel's next document forgets it), with its
  Space (removed in Settings, its preview storage cleared too) and with the window.
- **The bridge.** The panel frame has no preload. It sends `preview.*` (`NATIVE_CHANNELS`) through
  its `window.space` bridge to the shell (`src/renderer/shell/frame-bridge.ts`), which adds the
  frame's Space and relays them. The main process answers with `preview` events, which the shell
  hands only to that Space's frames.

### Isolation

Each guard below is set on every preview view, or on the Space's preview session.

- **Session and storage.** Each Space has its own persistent session, `persist:preview-<Space>`,
  apart from the Space's own session (`space-<Space>`). The page gets none of the Space's cookies or
  storage. Its user agent carries no Electron or client token, and spellcheck is off.
- **Web preferences.** No preload; `contextIsolation`, `sandbox`, `webSecurity`, and no Node in the
  page, its frames or its workers. `<webview>` is refused, and nothing opens by dropping a file on it.
- **Permissions.** Every permission request and check is refused, and so are device permissions and
  screen capture. Each origin and permission asked is written to the log once
  (`preview: <origin> asked for <permission>: refused`), as the list a later decision starts from.
- **New windows** (`window.open`, `target=_blank`) never open in the client. An http(s) one goes to
  the system browser only within a moment of the person's own click or key in the view; any other is
  dropped.
- **Downloads** are cancelled, and the address goes to the system browser. The console gets a line.
- **Certificate errors** are never let through: the page fails, and the console gets a line.
- **Schemes.** Only http, https, ws and wss are loaded, and data, blob and devtools inside a page.
  `file:` and every other scheme are refused, for the address, every navigation (of the page and its
  frames, and redirects) and every request (`session.webRequest`).
- **The Space.** Its own origin, and its ports on loopback, are never loaded nor requested. A request
  refused is a line in the console.
- **Loopback.** A loopback address (`localhost`, 127.0.0.0/8, `::1`, `0.0.0.0`) is this computer's.
  It is allowed only when the Space is on this computer (its address is on loopback), or when the
  person typed a loopback address into this view's address field. A remote Space's kept address or
  app address naming loopback means that Space's machine, so it is refused, as are the page's own
  requests to loopback.
- **Pick** runs in an isolated world (1207) that the page's scripts cannot reach, and takes only
  trusted input. One pick per press (`PickGate`): an answer without a press, for an older press, or a
  second time is dropped. Esc cancels. What comes back is cleaned again on the page (`cleanPick`).

### On the window, a picture, or off

A native view draws above the web page, so the client never lets it hide something of the page:

- **Where.** About every animation frame, and at once when something of the page changes, the panel
  reports the stage's rectangle. The rectangle is cut by the window and by every ancestor that clips,
  and the report says whether something of the panel is over it. Two checks look for that: the top
  element at a grid of points, and each dialog, menu, list or tooltip that overlaps the stage. The
  shell adds whether its own page (a sheet, a menu of the bar) is over the frame at that place.
- **Show, freeze or hide.** The view is off the window (`hide`) when the tab is not shown, the Space
  is not the one in front, an app's tab is in front, the window is hidden or minimized, or the page
  failed. While something is over it (`freeze`), the page draws a still picture of the view in its
  place, and then the view leaves: on the panel's word, or after 400 ms. When the cover goes, the
  view comes back first and then the picture goes, so nothing blinks. Window resize, zoom, show,
  hide, minimize and restore all place the views again.
- **Sizes.** Phone (375) and Tablet (768) lay the page out at that width with device emulation, and
  draw it scaled down when the stage is narrower.

### Testing

`src/shared/preview.test.ts` covers the rules: addresses, loopback, requests refused, show, freeze
or hide, layout and emulation, eviction, the pick gate, the capture box and the console's lines. The
driven flow `--drive=preview` (Testing, below) runs the views in a hidden window against a real
Space from before the shell.

## How it differs from a browser tab

- **The screens are the Space's.** The client draws no Home, library or screens of its own; it
  shows the panel's, which the Space stores. The `screens.json` a native client kept per computer
  is neither read nor written.
- **WebSockets** reach the Space through the main process (above). The socket is Node's, not
  Chromium's: a system proxy is not used for it.
- **The panel's opt-in "open apps of this computer directly"** plays no part in the client: the client
  itself checks whether a Space's direct name is this computer, and the apps then open there
  ([Apps of this computer](#apps-of-this-computer)).
- **Open at login on macOS** registers the app without `--hidden` (macOS 13+ login items take no
  arguments), so the window shows when it starts at login.

## Not in this client yet

The native Mac client had these, and this client does not (yet):

- **fn (Globe) held to talk.** The key hook cannot see fn; voice uses right ⌘ or right ⌥ instead
  ([The keys](#the-keys)).
- **A Services menu entry** ("Ask ai-space" on selected text in other apps) and a **Share
  extension** in the system share sheet. Other apps can open an `aispace://chat?text=` link.
- **Pictures**: Share Picture…, Paste Picture and the Pending Shares window (a picture sent to an
  app that keeps pictures); the floating ball's hub opened it, and took more picture kinds (TIFF,
  file promises, a right-click on a picture). Here a picture dropped on the ball (PNG, JPEG, GIF or
  WebP, at most 5 MB) goes into Quick Chat.
- **Native chat, inbox and terminal** (the terminal on SwiftTerm): here they are the panel's.
- **The Dock menu**, **an app's tab moved to a window of its own** (⌥⌘T), and **the apps in the
  menu bar icon's menu**.
- **Screens kept per computer**: here the screens are the Space's.

The native Linux and Windows clients also had Mark as Read and Done buttons on notifications, the
Windows jump list, and on Linux Settings › Peer (a hub token and an SSH reverse tunnel).

## Testing

A paired Space needs https and a relay, which `dev/fake-space.ts` has not. The rules, the states against the
Space's own door and book (`src/space/remote`), and the retries are unit tests (`src/core/pairing.test.ts`,
`src/main/pairing.test.ts`, `src/main/steady-fetch.test.ts`, `src/shared/app-view.test.ts`). On 2026-12-29 the
whole way was driven by hand in a development build on macOS: an isolated Server (`control-space`), a local `Relay` with a certificate of a
throwaway authority, and a proxy before it that swallows answers. The client trusts that certificate with
`--ignore-certificate-errors-spki-list=<hash>` and a `--user-data-dir`, its sockets with
`NODE_EXTRA_CA_CERTS`; without the first flag it is the case of a wrong certificate.
`--local-ports=1` keeps such a run away from this computer's own Space, and
`--disable-backgrounding-occluded-windows` keeps a covered window's page live.

`dev/fake-space.ts` stands in for a Space. It has the new shell at `/` and `/next` and the panel before
it at `/classic`, and answers what they read (`dev/fake-shell.ts`, `dev/fake-reads.ts`). It has an access
layer with its own sign-in origin, the Space's own cookie sign-in, and a mode that is not an ai-space. It
has the Space's sockets (a terminal that echoes, live dictation), refused for another `Origin`, and
a local mode with an app on its own loopback port. `FAKE_LOG_FALLBACK=1` names the routes it has
no fixture for: add one when the shell asks for something new.

`--older` (or `{ shell: false }`) makes it a Server from before the shell, whose panel is the one this
client carries. Every script opens the shell; only `drive-older` and one step of `drive-shell` open the
old panel.

No window of a test run stands on the screen (`src/main/out-of-sight.ts`): it is made beside the
displays, with one point of it in the lower right corner of the rightmost one, because the system
draws a window late when nothing of it can be seen. That holds for the runs that record the window,
which must be opaque for it. What does show: Quick Chat, for about a second at the end of the
self-test, which checks that it gets the keyboard, and the floating ball in its own two checks.

- **Tests** (`bun run electron:check`) check the pure rules and the main services against the fake
  Space. They run without Electron.
- **Screenshots** (`bun run electron:shots`) draw every page in light and dark, with the Windows
  and Linux bars: among them the start, an app inside the shell (`app-*`) and in a tab of its own
  (`app-tab-*`), the top as in full screen (`--full-screen-layout`: a hidden run cannot go full screen,
  so it is drawn without the traffic lights as macOS shows it there), at 125 % (`--zoom=1.25`) and each
  built-in (`builtin-<name>-<light|dark>`). `bun run ornament-shots` (in `desktop/electron`) draws the floating ball (closed,
  open, a section pointed at, an empty section, a picture over Keep) and the desk pet in each mood,
  on a neutral backdrop, into `dist/shots/ornaments`. Two driven runs there check the ball with Quick
  Chat (`[drive] ok|fail`): a click on Keep and a picture dropped on Todo each open Quick Chat beside
  the ball on that section's agent, the picture as a thumbnail in its field. They hand Quick Chat
  what the ball's page would (`ball.release`, `ball.drop`); no pointer moves.
- **Driven flows** run with the screenshots, in hidden runs (`--drive=<flow>`, in
  `src/main/drive/`: `flows.ts` names them, the longer ones have files of their own, and
  `helpers.ts` holds `DriveDeps`, what of the main process a flow reaches). Each prints
  `[drive] ok|fail` with what it found:
  - `shell` (`src/main/drive/shell.ts`): a source and a package app
    asked for from outside each in a frame of the shell under one head and in no tab, no bridge in
    the page, every menu command, `aispace://inbox`, an order's and an app's notification, Back and
    Forward, search; an app's and a conversation's own tab, another site in the browser, an old
    `/?page=` link; the client's settings from the menu and from the shell's Settings; the
    places that name a section (the menu, the tray, `aispace://settings`), each section no wider than the
    page, Quick Chat's shortcut set to Off; mode and language both ways, one pet, a reload that keeps the
    place, and the old panel at `/classic` in the same view, and back. `shell-signin-builtin`,
    `-access`, `-both` and `-late` are its sign-ins, `shell-offline` the Space going away and coming
    back; `shell-elsewhere` (an app of another machine behind a made-up access layer) signs in once through the
    app's tab, works in the frame, comes back by itself when only the app's cookie is over, and gives
    another site's page none; `shell-mic` (`--fake-media=denied`, a made-up system that refuses) goes from a refused
    microphone to the system's page and a restart, neither of them opened; `shell-<place>-*` are the pictures;
  - `older` (the fake Space with `--older`): the panel this client carries opens for a Server from
    before the shell, and an app opens from it;
  - `phone` (`drive-phone`, `src/main/drive/phone.ts`, with `--phone`): no bar on any page, the sheet from the drawer
    and from a tab's line, and everything it has pressed once: each part at least 44 px high and inside the screen; `drive-phone-not`:
    a Linux computer has its bar, its three buttons and its least size. `phone-*` are the pictures, upright and on its side;
  - `language` (`drive-language-zh`, `-system`, no forced language: `--lang` leaves the panel's
    report out): a client saved in Chinese, and one on "system", start in that language; English and
    Chinese picked in turn in Settings, two picks at once, and the client's own setting each change
    the panel and the client and stay, in the same document; a reloaded panel keeps it;
  - `theme` (no forced appearance): Dark and the Warm theme picked in Settings change the page's and the
    window's colours at once (the client's Appearance becomes Dark), the client's Light reaches the page
    at once, and a page loaded again keeps both;
  - `builtins` (`drive-builtins-en`, `-zh`; the shell behind its own sign-in; clicks and keys are CDP
    input): the App Store, Orders, Terminal, Shortcuts, the Inbox and Settings each opened from its tile
    or the rail's foot, from the search box, by a `/?page=` link, by `aispace://open?app=`, by
    `--open=builtin:` and by a notification's address is that page inside the shell, with its content
    shown and no new WebContents, window or tab; an app's link to Settings lands there too; an app's tab
    opens once; an app whose page is empty gets the "shows nothing" card. The expected words come from
    the panel's own messages in the run's language;
  - `maximize` (with `--platform=win32|linux`): the middle window button says Restore;
  - `terminal`: a session in the shell's Terminal, typing, the echo on screen, still there after another
    page was in front, and a page loaded again;
  - `voice` (with `--fake-media`, Chromium's made-up microphone): the message field's mic button
    records and the transcript comes back;
  - `direct-local`: a Space on this computer, its app on loopback, in a tab, its microphone;
  - `leave`: a page that objects to being left, in a tab, a window of it and inside the shell: the ✕,
    Reload, a link, a window closed and a quit, with Stay and with Leave; a page that hangs, and one
    with nothing to lose. A hidden run answers for the dialog (`leaveAsked`);
  - `popups` (the fake Space's Slides app): a script's `window.open` without a click opens nothing,
    a link to another site goes to the browser (recorded, not opened, in a test run), Present opens
    a window of the client whose page has its opener, the presenter's Audience opens a second
    window and the two exchange a message, Audience again reuses it, the Fullscreen button makes
    the tab's view cover the window and Escape brings the bar back, and closing the tab closes both
    windows; then the package app Decks (fake-space.ts `appOrigin`), whose catalogue address
    redirects with a ticket to an origin of its own, as the owner's Web Slides: Present, a relative
    `target=_blank rel="noopener noreferrer"` link clicked with CDP mouse input, opens one window
    of the client on that origin without an opener and nothing goes to the browser, and its link to
    another site goes to the browser;
  - `downloads` (the fake Space's app Files on an origin of its own, `dev/fake-files.ts`, saving
    into the run's own `--downloads` folder; real mouse input through CDP): an attachment, a
    `download` attribute, `target=_blank` and `window.open` to an attachment and a blob a script
    saves each land in the folder and the list with no window left, nothing sent to the browser and
    the tab still in front; the Space's own file linked from Files (a tab of the client carries it
    and closes, Files in front again); an attachment on another site goes to the browser and not
    the list; a slow one shows on the bar's ring and the Dock's progress, a second click on it is
    said ("again", two running, count 2), and Cancel in the list cancels both and leaves no file; one
    that breaks is said ("The connection was lost") and Retry in the list saves it; Decks'
    `target=_blank` to the Space's file (its window closes); three of these again from Files' frame
    inside the shell; the shell saving a blob and its `target=_blank` link to a Space file (the tab
    closes, the shell in front). `downloads-running`,
    `-failed`, `-toast`, `-saved` and `settings-downloads-open-list` are the pictures, light and dark;
  - `timing` (`drive-timing`, every answer of the fake Space 300 ms late): a click on the Inbox, Settings
    and the Terminal to the first frame holding its page, first open and again; it fails above 100 ms or
    on a new page (the client's own settings make one, once);
  - `settings-alone` (`drive-settings-alone-none`, `-down`, `-access`): with no Space saved, one out
    of reach and one asking for a sign-in, Settings… opens the window's own Settings
    page, and Connections, This Computer's Space and General each show their rows;
  - `inbox`: three unread threads read with Mark all read in the Inbox; the rail's and the bar's count,
    the tray's title and the Dock's count are 0 within 3 s;
  - `preview` ([The Develop preview](#the-develop-preview), `src/main/drive/preview.ts`). The client
    draws the preview only in the panel it carries, so it runs against a real Space from before the shell
    with a Develop session: `AI_SPACE_PREVIEW_SESSION=<id>` and
    `AI_SPACE_PREVIEW_PAGE=<a local page>`, for example `bun run control-space up` plus a small
    `Bun.serve` page started and stopped by its PID; a Linux run may need `--no-sandbox` when
    Electron's `chrome-sandbox` is not set up. The page:
    - is typed into the address field and shown at the tab's place, without `window.space`,
      `require`, `process` or a cookie, in `preview-<Space>`;
    - follows a link, the address field following it, then Back;
    - is shown even with `X-Frame-Options: DENY`;
    - has its forged clicks pick nothing, and a CDP click picks its button into the composer;
    - Capture's menu over it makes the view give way to its picture (or the view stays when the menu
      ends above it), and the element's capture lands in the message box;
    - has its console error, warning, 404 and a request to the Space's own address listed with a
      count, and "Send to the agent" makes a chip;
    - Develop's Add project dialog over it makes the view give way, and Esc brings it back;
    - on the Changes tab, has no view, then the same page on Preview again.

    Pictures with the view drawn in go beside the `--screenshot` file
    (`preview-NN-<step>.png`). It reads English words, so run it with `--lang=en`; other languages
    draw the same pictures and fail the checks that look for those words;
- **Flicker** (`bun run flicker` in `desktop/electron`, `dev/flicker.ts`, the flow
  `src/main/drive/flicker.ts`, the judge `src/shared/flicker.ts`): the window recorded as the system
  composites it (its own window only, through Chromium's desktop capture, 40 to 100 frames a second)
  while it is driven, with the pointer through CDP, through every change of page: from one place of the
  shell to another by the rail and the menu, each first and again, an app inside, Back and Forward, an
  app's own tab opened, left, switched and closed; in dark and light, and again with every answer of the
  fake Space 300 ms late. The runs named `settings-*`
  (`src/main/drive/flicker-settings.ts`) do the same with the client's settings in the shell: from a
  Space's section to one of the client's, between two of them, to another page and Back; they first
  check that the recorder sees that area empty for 50 ms. `--only='^settings-dark$'` runs one. Each frame after an action is the picture
  before, the picture after, between the two (a cross-fade), or a flash: `flat` (one colour) or
  `foreign` (anything else); an app's page that loads for the first time
  may be empty first, and 120 ms are allowed when the last tab closes and the page takes the window's top
  from the bar. It first
  checks that the recorder sees flashes of 25 ms drawn on purpose in the window's page and in a tab
  (four of five at least; the window's page is tried a second time below that, as its capture drops more frames now and then). It prints each change's frames and puts the pictures of any flash in
  `dist/flicker/`. It needs a desktop and, on macOS, the screen-recording permission for Electron,
  about a minute a run: a local check, not run in CI.
- **Bar tint** (`bun run bar-tint` in `desktop/electron`, `dev/bar-tint.ts`, the flow
  `src/main/drive/bar-tint.ts`): the same recorder with the bar kept in the picture, while the fake
  Space's Todo turns its own theme (at once, and with its 0.4 s fade), the client's theme turns
  under Notes (which follows `prefers-color-scheme`), and the window goes from one app tab to the
  other and to the shell. For each turn it prints when the page and the bar reached their new
  colour; it fails when they are more than 50 ms apart, or the bar shows a colour that is neither
  the one before, nor the one after, nor on the way between. Same needs as Flicker.
- **Quick Order pictures** (`--only='^quick-order-'`, `--quick-order-shot=<state>`) show the box
  with the picture and words, without a picture (Screen Recording not allowed), sending, kept,
  failed and on a Space without Orders, with 2 and 4 targets (`2-targets-…`, `4-targets-…`), and the screenshot editor with sample marks (a rectangle, an arrow, words, a mosaic, numbered steps) on
  a mock app (`editor`), in light, dark and Chinese. The picture is the stand-in screen: a hidden
  run never reads the real one, never runs `screencapture`, registers no shortcut, never writes
  the clipboard and asks for no file. `bun run voice --only=order` drives the editor and the box
  against the fake Space (`--quick-order-drive=image|text|fallback|other`): a rectangle drawn on the
  editor's canvas with pointer events and its Next clicked (printing the picture's size,
  the marks and the flattened bytes); for `image` also Edit from the box (the marks kept, another
  drawn, words typed with the text tool, the order's words kept) and a press while the box is
  open followed by Cancel (the box back as it was); then words typed, the picture kept or
  removed, Send clicked on the page; each run checks what `space/order` got (`via: screenshot`
  with the JPEG, or `via: type`, also after a 413). `other` picks an app's target with its key,
  keeps it through Edit and another screenshot, has a try refused, goes to Orders and back with
  clicks (the first try's `id` kept), sends, opens the answer's page in the app's tab, and checks
  that the next box starts on Orders.
- **Permission helper pictures** (macOS, `--only='permission-helper'`,
  `--permission-helper-shot=<state>`) show the panel for each permission, on each side of a made-up
  System Settings, allowed, and allowed but for a restart, in light, dark and Chinese, with the
  product's icon in place of Electron's. `drive-permission-helper` moves that window and the panel,
  starts the page's drag, asks for the other permission through Settings › Voice's call, and quits
  the window, printing `[permission-helper] …`. A hidden run opens no System Settings, reads no
  permission and drags nothing.
- **Quick Chat pictures** (`--only='^quick-chat-'`) show it empty, with a draft, streaming, at an
  approval, replied, and with the agent list, in light and dark. They come from hidden runs that
  drive the real page against the fake Space's scripted chat ("slow" streams, "approval" asks).
- **Voice** (`bun run voice` in `desktop/electron`, `dev/voice-drive.ts`). It drives voice in hidden
  runs with `AI_SPACE_DEV_DRIVE=1`:
  - a key held and let go through the client's own key rules (no native hook);
  - a WAV file as the microphone;
  - the fake Space's live socket, clip route and capture routes (`dev/fake-voice.ts`).

  Each run prints what would be pasted or sent (`[voice] …`) and what the fake Space got: the
  socket's `start`, `Origin` and cookie, the notes. Nothing is pasted, no microphone or screen is
  read, and every `--screenshot` run keeps the key hook off. `bun run voice --shots` saves every
  overlay state in light, dark and Chinese to `dist/shots/voice`.
- **Live Desk's overlay** (`bun run livedesk-shots` in `desktop/electron`, `dev/livedesk-shots.ts`).
  A scripted session of the Server's own messages (ready, listening, captions streaming, acting,
  a pointer move, a click and its ring, element boxes, typing, a note typing out and replaced, a
  confirm, paused, an error, closed) goes through the client's session (`src/main/livedesk.ts`,
  `src/main/drive/livedesk-shots.ts`) to the overlay's page, and a PNG is saved after each step at
  1440x900, in light and dark, English and Chinese, into `dist/shots/livedesk`
  (`livedesk-<nn>-<step>-<theme>[-zh].png`). The page draws a stand-in desktop behind: a light
  window, a dark one, and a grid every tenth of the screen to check places given as fractions.
  Hidden runs with `AI_SPACE_DEV_DRIVE=1` and a throwaway `--user-data`: no Space is called, no
  microphone opened, no sound played, no shortcut registered.
- **The self-test** (`bun dev/lifecycle.ts`) is a run of about twenty seconds with `--selftest`,
  its window shown out of sight. It checks the window's life (close hides, the Dock's `activate` and the tray's Open
  bring it back), the tray's menu and icon, the application menu's shortcuts and a click on its
  commands, open at login (dry), links at launch and to the running app (`open-url`), two second
  launches, and Quit. The tray check asserts the per-Space menu (the Space, "N working", a turn, an
  unread thread, "Inbox (N unread)", then Quick Chat, Open, Settings, Quit) and clicks Open by
  its label; Quick Chat opened from the tray must be shown, the key window, with the page focused
  and the keyboard in its message field.
- **The desktop self-test** (`bun run desktop-selftest` in `desktop/electron`,
  `dev/desktop-selftest.ts`, with `src/main/features/desktop-selftest.ts` in the client) runs the
  real client hidden against the fake Space, with the floating ball and notes on and a WAV as the
  microphone. The client asks the harness for real input by cues, POSTs to the harness's own
  loopback address (`AI_SPACE_SELFTEST_CUES`; Electron's main process reads no standard input on
  Windows), each answered once it is done:
  - The ball's window as Electron says it: always on top, not focusable, no focus taken, at its
    place, inside the work area. In a Wayland session it also checks that the client moved itself
    to XWayland.
  - The ball's window as the system says it: on macOS the window server's list (layer 3, the
    frontmost app unchanged); on Windows its styles (topmost, tool window, not activating); on X11
    `xprop` and `xwininfo` (override-redirect, mapped, not in the window manager's `_NET_CLIENT_LIST`).
  - The dial opening on the page's hover and closing away. Then with a real pointer: the dial opens
    on the ball and closes away; a click on the transparent corner does not reach the ball (and
    reaches a window under it where a window manager keeps the ball above); a click on the ball
    reaches it without taking the keyboard, and not that window, an ordinary one brought to the
    front after the ball.
  - A note: the key held for real (XTEST on X11, `SendInput` on Windows, also as AltGr) or, with
    `--wayland`, the portal's shortcut pressed. It must reach the fake Space's Orders. On macOS the
    key is fed in, and held until the microphone is open and 1.5 s more.

  Each check prints `[desktop] ok|fail|unverified`; any fail exits 1. Linux needs a display of its
  own: CI uses `xvfb-run` with openbox. `--wayland` runs inside `dbus-run-session` with the real
  xdg-desktop-portal and the stand-in backend, against a headless `weston --xwayland`.
  `--electron-arg=--no-sandbox` passes a switch on.
  `bun run portal-check` checks the GlobalShortcuts module alone against the real portal. CI runs
  the self-test on each system, and `portal-check` on Wayland, when `desktop/`, the root's
  dependencies or the Bun version change (`electron-desktop` in `.github/workflows/check.yml`).
- **The packaged app**: `bun run electron:package -- --dir`, then the screenshots and the self-tests
  with `--packaged=<the app's executable>`.
- **This computer's Space** (`src/main/local-space.test.ts`, `first-launch.test.ts`) runs against
  stub payloads and stub `space` commands, never this computer's installed release. The
  screenshots use `dev/stub-payload.ts`, whose `runtime/bun` answers `space service info --json`
  from a file and whose `install.sh` prints the first step's line and waits, and a stub installed
  release: the first launch's states (`first-launch-*`), the saved Space of this computer stopped,
  starting, failed and started (`own-down-*`; the flows are `src/main/drive/first-launch.ts`), and This
  Computer's Space section's states (`settings-local-space-*`), in light and dark. The flow
  `first-launch-removed` checks in the window that a removed Space stays away until a click. Nothing in
  it installs or starts anything, and every run names its ports (`--local-ports`), so it never asks 8700.
- **What a person checks**: a real click on the Dock icon and the menu bar icon, a shortcut typed on
  the keyboard (a synthetic key event does not reach the system's menu), a link opened from another
  app, the system's microphone prompt, a real two-finger swipe on a trackpad, real full screen
  (the traffic lights gone), right ⌥ held on a Mac (the hook and the flags probe), Quick Order's shortcut pressed over
  another app with the system's selection and its Screen Recording prompt, the permission helper's icon
  dragged into System Settings' lists, the editor with a real
  mouse and an input method, its Copy (the clipboard) and Save… (the dialog), an AltGr layout
  and an elevated window on Windows, a real Wayland desktop's shortcut dialog (KDE Plasma 6,
  GNOME 48+), and a picture dragged from another app onto the ball.

## Releases and updates

Every release builds the client for macOS (arm64, x64: a `.dmg`), Windows (x64: the NSIS `.exe`;
Windows on Arm runs it emulated, there is no arm64 build since the release after 0.4.1) and Linux
(x64, arm64: an `.AppImage` and a `.tar.gz`) with `release/electron.ts` as
`ai-space-desktop-<version>-<os>-<arch>…` ([release.md](release.md#ai-space-desktop)), each with the
Server of the same commit inside. The GitHub Release carries each file under that name only; the
names without the version, `ai-space-desktop-<os>-<arch>.<ext>`, exist on the R2 mirror's
`releases/latest/` ([release.md](release.md#the-r2-mirror)). macOS also has a `.zip`, which an
installed client updates itself from. The package's `package.json` carries the repository's version,
rewritten by `bun run set-version` with the other copies.

### Updates

The client updates itself (`src/main/features/update.ts`, `src/main/update/`; the rules are
`src/core/update.ts`). It is its own updater, not Electron's: Squirrel.Mac refuses an app without a
Developer ID, and this needs no new dependency.

**What the person sees.** Nothing until a newer version is there, checked and ready. Then the foot of
the shell's rail has one line, **Restart to update**
([unified-shell.md](unified-shell.md#updates)); a press puts the new version in place and starts it on
the page the old one was on. Left alone, it is put in place when the client is next quit. When a turn,
a dictation or a Live Desk session is under way, a press asks once, in the same place. The client never
restarts by itself. Settings › Desktop Client › General has its version, what is going on or why it
came to nothing, the one thing to do about it, and **Download updates automatically** (on by
default; off, it still looks, and Download fetches). There are no dialogs but the one for
[pages with unsaved changes](#pages-with-unsaved-changes).

**Looking.** Fifteen seconds after the client came up, then every four hours, half an hour after a
look that failed, and on Check Now. It reads `releases/latest/manifest.json` on the mirror, then
GitHub's when the mirror does not answer, and takes the artifact whose `stable` name is this system's
(`name`, the versioned one, is what is downloaded). The requests go through an Electron session of
their own, in memory: no cookie, token, cache or sign-in, and a user agent of only
`ai-space-desktop`; the system's proxy applies. Every address, redirects included, must be https.

**Which copy updates itself.**

| The client | What it does |
| --- | --- |
| The Mac app, in a folder it may write to | Replaced by the release's `.zip` |
| Windows, installed by the installer | The release's `.exe`, run silently over it |
| Linux, an AppImage in a folder it may write to | Replaced by the new AppImage |
| The Linux tarball; a folder it may not write to; the Mac app run from its disk image, or from the temporary place macOS moves a downloaded app to; a Windows copy without its uninstaller | "A newer version is available", why it is not installed, and Download |
| A `-dev.<sha>` build, a run from source | Never looks |

**Fetching only what is new.** A Mac release has the block map of its `.zip` beside it
(`….zip.blockmap`, written by electron-builder). The client keeps the last archive it updated from, with
its map, in its cache folder (`update/`, the size of one download), compares the two maps
(`src/core/blockmap.ts`) and asks the host for the missing ranges only: about a third of the archive
from one version to the next, the Server inside and the client's own code. The first update, a host
without ranges, an archive that was lost or changed, or parts that would be most of the file: it is
fetched whole. The other systems always fetch the whole file.

**A connection that breaks.** What came stays in the update's folder as `part-<SHA-256 of the file>`,
and the next look, also after a restart of the client, asks for the rest (`Range`), whichever way the
file is put together. The name is the file's own sum, so a part is never gone on with as another file,
and the sum of the whole is asked at the end as always: a part that turns out wrong, or a host without
ranges, and the file is fetched from its start at once. A part goes when another version is fetched,
when nothing newer is offered, and after seven days.

**What is checked before anything moves**, all of it before the update is offered: the size and
SHA-256 of the manifest, of the whole file however it was fetched; the version, a plain and higher
x.y.z; and on macOS the bundle's id and version, its signature (`codesign --verify --deep --strict`),
and who signed it:

- A client signed with a certificate, a Developer ID or a self-signed one, takes a version that meets
  its own designated requirement (`codesign -d -r-`), the rule by which macOS keeps the microphone and
  Accessibility grants; or one that an announced signer signed (`RELEASE_SIGNERS` in
  `src/space/release-names.ts`, as this client was shipped with it). Anything else, an unsigned release
  first of all, is only offered as a download.
- A client signed ad hoc takes what the manifest names. Its requirement is its own hash, which no other
  version can meet, and macOS forgets its grants with every version anyway, so there is nothing to
  hold to: the SHA-256, read over https, is all that vouches for the file.
- On Windows a signed client takes only an installer of its own publisher.

Then the new version is run once with `--update-probe` on files of its own: a page must load in a
window nobody sees. A version that fails is not offered, and is not downloaded again by itself.

**The swap** (macOS and the AppImage). The new version waits in `.<name>.update/` beside the client, on
the same volume, so moving it is a rename. The quitting client starts a copy of
`native/posix/swap.sh` and ends. The script waits for that process to end, moves the client to
`previous`, the new one to its place, and after a press starts it. The new client says that it is up
once its window's page has loaded (`<config>/update/up`), and then removes `previous`.

- It does not come up in two minutes, or ends at once: the script puts the version before back and
  starts it.
- After a normal quit nobody waits, so the new client counts its own starts before anything else
  (`src/main/update/begin.ts`): at the third without having come up it puts the version before back.
- A move that fails leaves the client as it was. A version that failed is remembered, said in
  Settings, and not tried again by itself.

Windows' installer replaces the files in place, so nothing is put back there.

**The Server inside** the new version is not the updater's: the new client installs it as any newer
client does ([Upgrades](#upgrades)). While that is under way the client offers no restart and a quit
swaps nothing, so the two never run at once. A client that was put back carries an older Server, which
is never installed over a newer one.

**The certificate decides what macOS remembers.** Signed with the same certificate each time, every
version is the same app to macOS and the microphone, Accessibility and screen recording stay allowed.
Signed ad hoc, each version is another app and they have to be allowed again. Releases are signed with
a self-signed certificate ([release.md](release.md#signing-secrets)), which is enough for this. The
first signed version after an ad-hoc one, and the first by another signer, ask once more. A signed
release's file must not be named `-unsigned`: a signed client reads that as an ad-hoc build and does
not fetch it.

**Trying it.** `--update-from=<url>` looks at another place laid out as the mirror is (https, or http on
this computer), `--update-every=<ms>` looks more often. `bun dev/update-drive.ts` updates a real Mac
client, a throwaway copy of the packaged one with an id of its own: a press, a quit, only the new parts
fetched, a version that ends at its start after each, one that cannot start, a wrong checksum, a
truncated download, no connection, a folder without the right to write, and, with two throwaway
certificates in a keychain of its own, who may follow a signed client.
Windows' installer and the AppImage are covered by unit tests of their rules only
(`src/main/update/update.test.ts`, where a shell script stands in for the AppImage).