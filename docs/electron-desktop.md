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
- **Preferences** has two sections:
  - General: the tray or menu bar icon, open at login, language and appearance.
  - Connections: the list, Make Default, Edit, Add, and Remove with "also remove its saved
    sign-in".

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

## Releases and updates

Every release builds the client for macOS (arm64, x64), Windows (x64, arm64) and Linux (x64, arm64)
with `release/electron.ts`; while the native clients are AI Space Desktop its files are attached as
`ai-space-desktop-electron-…`, and one line, `DESKTOP_CLIENT` in `release/manifest.ts`, makes it AI
Space Desktop ([release.md](release.md#the-electron-app)). Its `package.json` carries the
repository's version, rewritten by `bun run set-version` with the other copies.

**Updates.** The native Windows client replaced its installed copy when a newer download ran; the
Mac and Linux clients were updated by hand. This client does not update itself yet. The plan, in
two steps:

1. **"A newer version is available"** in Preferences › About (to build in `src/main/features/`,
   with its words and its section):
   - It reads the latest release's `manifest.json`: `https://bucket.ai-space.me/releases/latest/manifest.json`
     first, `https://github.com/ericz-lab/ai-space/releases/latest/download/manifest.json` when the
     mirror does not answer. No token, no cookies, no Space involved.
   - When: once at start, then every 24 hours, and on "Check Now" in About. A failure is logged and
     shown in About as "Could not check", never as a dialog.
   - Newer: the manifest's `version` is a higher x.y.z than the client's own (`ctx.version`); a
     client whose version has a `-` suffix (a `-dev.<sha>` build) never offers one.
   - The file: when the manifest's `desktop` is `"electron"`, the stable name
     `ai-space-desktop-<os>-<arch>.<ext>`; when it is `"native"` (or missing), the `artifacts` entry
     `ai-space-desktop-electron-<version>-<os>-<arch>[-unsigned].<ext>`, and none when there is no
     such entry. `<ext>` is `.dmg` on macOS, `.exe` on Windows, and on Linux `.AppImage` when the
     client runs from one (`APPIMAGE` is set), else `.tar.gz`.
   - What it does: About shows "AI Space Desktop <version> is available" with Download, which opens
     the file's URL on the mirror in the browser (`shell.openExternal`); nothing is downloaded or
     replaced by the client. With Preferences' tray on, the tray menu gets the same item.
   - Words in en and zh; a test against a manifest fixture for each system and both values of
     `desktop`.
2. **electron-updater** later, once the Mac build is signed and notarized (Squirrel.Mac refuses an
   unsigned app). electron-builder already writes what it needs (`latest-mac.yml`, `latest.yml`,
   `latest-linux.yml` and `.blockmap`s next to the files, and the Mac `.zip`); `release/electron.ts`
   copies only the installers today, so that step also publishes those files and points the
   updater at the mirror. Linux updates only the AppImage; the tarball stays manual.

## Retiring the native clients

Flipping `DESKTOP_CLIENT` stops building the native clients; deleting them is a later, separate
change, done once the Electron client has shipped as AI Space Desktop in a release. It can be done
from this list in order (paths are from the repository root). Verify with `git grep -n -E
"desktop/(macos|linux|windows)|macos-desktop|linux-desktop|windows-desktop"` at the end: what is left
should be historical mentions only.

**1. Move what others still use.**

- The iPhone client's shared Swift files, from `desktop/macos/AISpace/` to `mobile/ios/AISpace/Shared/`
  (keeping their names): `Services/Connection.swift`, `ConnectionStore.swift`, `SpaceCheck.swift`,
  `SpaceAPI.swift`, `SpaceModels.swift`, `OmniboxRules.swift`, `ChatImage.swift`, `ChatMarkdown.swift`,
  `ChatStream.swift`, `DesktopRules.swift`, `PetRules.swift`, `Web/NavigationPolicy.swift`,
  `Web/WebCookieSession.swift`. Update `mobile/ios/project.yml` (both targets' `../../desktop/macos/…`
  paths, the `Shared` group), `mobile/ios/scripts/sources.sh` (`SHARED_DIR`, its comment) and
  `mobile/ios/README.md`.
- Their tests, from `desktop/macos/AISpaceTests/` to `mobile/ios/AISpaceTests/`: `ChatImageTests`,
  `ChatMarkdownTests`, `ChatStreamTests`, `ConnectionRulesTests`, `ConnectionStoreTests`,
  `DesktopRulesTests`, `NavigationPolicyTests`, `OmniboxRulesTests`, `PetRulesTests`,
  `SpaceCheckTests`, `VoiceLanguageTests` (each one that tests only moved files; `mobile/ios/scripts/test.sh` compiles them).
- The Electron client's core, from `desktop/linux/src/core/` to `desktop/electron/src/core/`:
  `agents.ts`, `catalogue.ts`, `check.ts`, `connections.ts`, `desktop.ts`, `first-launch.ts`,
  `i18n.ts`, `navigation.ts`, `peer.ts`, `url.ts`, with `first-launch.test.ts`, `peer.test.ts` and
  the cases of `core.test.ts` for those files (it also tests `format.ts`, `markdown.ts` and `sse.ts`,
  which go). Fix their `../../../../src/...` imports (one level less), every
  `../../../linux/src/core/` import in `desktop/electron/src` (`git grep -n "linux/src/core" desktop/electron`),
  `desktop/electron/tsconfig.json` if needed, and `desktop/electron/README.md` ("Shared code is
  imported where it lives").

**2. Delete.** `desktop/macos/` (with `ShareExtension/`), `desktop/linux/`, `desktop/windows/`,
`release/linux.ts`, `release/windows.ts`, `docs/macos-desktop.md`, `docs/linux-desktop.md`,
`docs/windows-desktop.md` (or keep each as a short page saying it is retired and pointing here).

**3. Update every reference.**

- `package.json` scripts: remove `release:client`, `release:linux`, `release:windows`,
  `desktop:build`, `desktop:test`, `desktop:share:build`, `desktop:xcode`, `linux:build`, `linux:run`,
  `linux:install`, `linux:soak`, `windows:build`, `windows:icon`, `windows:test`.
- `.github/workflows/check.yml`: remove the `windows` job (Windows client); in `native`, drop
  `desktop/macos/scripts/test.sh` and `CONFIG=release desktop/macos/scripts/build.sh`, keep
  `mobile/ios/scripts/test.sh`, rename it "iPhone client"; fix the file's first comment.
- `.github/workflows/release.yml`: remove the jobs `client`, `linux`, `windows`, them from the
  `release` job's `needs` and from the download `pattern`; remove the `desktop` output of `version`
  and the first comment's paragraph on the switch.
- `release/manifest.ts`: remove `DesktopClient`, `DESKTOP_CLIENT`, `desktopProblems` and the native
  branches of `notes()` (GTK tarball, Windows program file, native Mac DMG); `electronPrefix()` becomes
  the constant `ai-space-desktop`; drop `desktop` from `Manifest` or keep it fixed at `"electron"`
  for the update check above (decide with step 1 of Updates). `release/electron.ts` follows.
- `release/release.test.ts`: the imports of `linux.ts` and `windows.ts` and their name cases, the test
  "leaves the Linux and Windows apps out too", the shell-syntax list's
  `desktop/macos/scripts/package.sh`, `desktop/linux/install.sh`, `desktop/linux/ai-space.sh`, and
  the native position of the Electron tests. `release/get.test.ts` and `get-ps1.test.ts` keep their
  fixtures (names a release may still carry).
- `src/space/version.ts`: remove the copies `desktop/macos/AISpace/Info.plist`,
  `desktop/macos/project.yml`, `desktop/windows/Directory.Build.props`; its comment ("the native
  projects", the Xcode note stays for the iPhone).
- `src/space/feedback/client.ts` and `context.test.ts`: this client sends `AISpaceDesktop/<v>` and,
  on Windows and Linux, `AISpaceWindows/<v>` / `AISpaceLinux/<v>`, so the tokens stay; rewrite the
  comment (lines 4–6: "the native clients", WebKitGTK, WebView2) to name the Electron client, and
  decide whether the labels "Mac client", "Linux client", "Windows client" stay.
- Comments in `src/web` and `src/space` that point at the native ports: `src/web/Pet.tsx` (line 7)
  and `src/web/pet-claude.test.ts` (lines 24–25, which reads `PetRules.swift`: its new path under
  `mobile/ios`), `src/web/messages.ts` (line 2, "desktop/linux"), `src/web/widget-layout.ts`
  (line 6), `src/web/widget-rules.ts` (lines 4–5), `src/web/widget-interact.ts` (line 4),
  `src/web/call-trace.ts` (line 6), `src/web/styles.css` (line 2014, "as on the Mac client"),
  `src/space/shortcuts/ranking.ts` (lines 11–12, `OmniboxRules.swift`, now the iPhone's). The
  mentions of "native clients" in `src/web/shortcuts.ts`, `Shortcuts.tsx`, `src/space/panel/api.ts`
  and `panel.test.ts` still hold for the phones.
- `.gitignore`: `desktop/macos/AISpace.xcodeproj/`, `desktop/windows/**/bin/`, `desktop/windows/**/obj/`.
- Android comments that name the Mac client's files: `mobile/android/.../core/VoiceModels.kt`
  (lines 7, 51), `.../test/.../DesktopTests.kt` (line 16); `mobile/ios/AISpace/Views/PetView.swift`.
- Docs: `AGENTS.md` (the map's `desktop/macos/`, `desktop/macos/ShareExtension/`, `desktop/linux/`,
  `desktop/windows/` entries and the electron entry's "imports `desktop/linux/src/core/`", the
  `docs/` entry's native client pages, the `release/` entry's `linux.ts`, `windows.ts` and Mac DMG,
  Validation's `desktop/windows/` line); `README.md` and `README.zh-CN.md` (the Desktop apps line);
  `NOTICE.md` (the agent icons row under `desktop/macos/AISpace/Resources/`, SwiftTerm "the Mac and
  iPhone clients", @xterm "the Linux client", the build files sentence); `docs/release.md` (what a
  release contains, the run's steps 3–4, Linux app, Windows app, the native checks before
  publishing, the switch section), `docs/editions.md` (Client edition, the install progress bar's
  three implementations, which become the Electron client's and the iPhone's), this file's first
  paragraph and "What changed from the native clients' model", and the mentions in
  `docs/app-spec.md`, `events.md`, `i18n.md`, `install.md`, `orders.md`, `panel.md`, `peers.md`,
  `speech.md`.

**4. Outside this repository**: the landing's download words (`app-src/ai-space-landing`), the
mirror's content types and the download counter's pattern ([release.md](release.md#the-switch)).

Then `HOME=$(mktemp -d) bun run check`, `bun run electron:check`, `mobile/ios/scripts/test.sh` on a
Mac, and a dispatched release run.
