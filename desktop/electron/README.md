# The desktop client (Electron)

One client for macOS, Windows and Linux: Electron, TypeScript and React, built by Bun. What it
does and why is in [docs/electron-desktop.md](../../docs/electron-desktop.md); this file is for
working on it.

```sh
bun run electron:install     # once: this folder's node_modules (Electron, React, the panel's xterm, croner and katex)
bun run electron:dev         # build and run, with its files in dist/dev-data (never the real ones; a build keeps them)
bun run electron:check       # typecheck + tests
bun run electron:shots       # PNGs of every page into dist/shots, and the driven flows
bun run ornament-shots       # (here) PNGs of the floating ball and the desk pet into dist/shots/ornaments
bun run electron:package     # installers into release/ (--dir for an unpacked app), each with the Server inside
bun release/electron.ts      # (from the root) a release's files for this system into dist/ (docs/release.md#ai-space-desktop)
bun release/electron.ts --dir                       # (from the root) the unpacked app; builds and checks its Server payload
bun release/electron.ts --check-payload desktop/electron/release   # only the check of the Server inside a package
bun dev/fake-space.ts --mode=access   # (here) a stand-in Space on :8790 (modes: ready, access, builtin, not-a-space; --local, --app-origin, --files; --older: a Server from before the shell)
bun dev/lifecycle.ts         # (here) a self-test: window, tray, menus, links, second launch, quit
bun dev/update-drive.ts      # (here, a Mac, after packaging) the client updating itself, for real, on throwaway copies
bun run desktop-selftest     # (here) the floating ball and the note's key with real input (--wayland on Linux)
bun run flicker              # (here, a desktop) every change of page recorded frame by frame; fails on a flash
bun run bar-tint             # (here, a desktop) the bar and the page recorded while an app turns its theme; fails when the bar lags
bun run ball-flicker         # (here, a desktop) the floating ball's dial opened and closed, recorded on the screen; fails on a stray ball
bun run portal-check         # (here, Linux) the Wayland GlobalShortcuts module against the real xdg-desktop-portal
                             # (the self-tests take --packaged=<the app's executable> to run a package.ts --dir build)
```

Run tests with a throwaway HOME (`HOME=$(mktemp -d) bun test src dev`), and Electron with
`--user-data=<dir>` (the dev script does) and, to keep test files out of the real Downloads folder,
`--downloads=<dir>` (the screenshots do). The developer flags are in `src/shared/flags.ts`.

The Server the client carries (docs/electron-desktop.md#this-computers-space): `package.ts` builds
it with `release/server.ts` into `build/space/<mac|win|linux>-<arch>/` (kept when it is this tree's)
and puts the archive and `payload.json` in the package's `resources/space/`. A development run
carries none: `--payload=<dir>` points it at a payload folder, such as one `release/server.ts --out
<dir>` wrote, or the stand-in of `dev/stub-payload.ts`, which installs nothing. Never let a
development run install over this computer's own Server: the service's name is fixed per user. With no
Space saved a run connects to this computer's own Space by itself, and starts it when it is stopped;
`--local-ports=1` keeps it away.

## Layout

```
build.ts, package.ts         the bundles; the installers
src/core/                    rules with no Electron and no DOM: connections, URLs, checks, catalogue, …
src/shared/                  pure rules (no Electron): settings, menu, scheme, open, live, i18n, …
src/main/                    the main process: index.ts wires it; spaces, proxy, monitor, views, …
src/main/features/           the features, one file each, listed in features/index.ts
src/main/drive/              what only test runs use: the driven flows (--drive=<flow>, flows.ts), the screenshot,
                             the recorders (flicker, bar tint, the ball's), --selftest, the desktop self-test's hooks
src/main/{mac,win,linux}/    per-system pieces with injected dependencies: macOS's key-release probe and the look at System Settings' window, Windows'
                             elevated-window watch, Linux's XWayland relaunch, D-Bus, GlobalShortcuts portal and what a phone is
src/preload/index.ts         window.space: invoke(<feature>.<call>, …) and on("state")
src/preload/{overlay,quick-chat,voice-overlay}.ts  narrow preloads for the ornaments, Quick Chat and the voice overlay
src/renderer/routes.tsx      the window's pages by route
src/renderer/shell/          the window's own page (bar, frames, first launch, frame-bridge.ts); the client's
                             settings sections (ClientSettings.tsx), drawn in the Settings tab and, with no Space,
                             as /settings/<id>
src/renderer/panel/          the web panel's page as the client serves it (src/web, unchanged), its
                             WebSocket stand-in (ws-shim.ts; the main side is main/ws-bridge.ts) and its
                             side of the window (host.ts: the host mark, the open pages, its theme, a swipe), and
                             in the Settings tab the client's sections (settings-host.tsx, the panel's host hook;
                             frame-bridge.ts relays SETTINGS_TAB_CHANNELS to the window's page)
src/renderer/overlay/        the desktop ornaments' pages (the floating ball, the desk pet)
src/renderer/quick-chat/     Quick Chat's page: the panel's Chat.tsx on the Space's origin (preload/quick-chat.ts)
src/renderer/voice/          the voice overlay (features/voice.ts with src/main/voice-*.ts)
src/renderer/quick-order/    Quick Order's box: a screenshot and an order's words (features/quick-order.ts,
                             preload/quick-order.ts, the rules shared/quick-order.ts)
src/renderer/shot-editor/    Quick Order's screenshot editor: marks on the picture before the box (main/shot-editor.ts,
                             preload/shot-editor.ts, the rules shared/shot-editor.ts; paint.ts draws view and output)
src/renderer/permission-helper/  the panel with the app's icon to drag into System Settings (macOS; features/permission-helper.ts,
                             main/permission-helper.ts, main/mac/settings-watch.ts, the rules shared/permission-helper.ts)
src/renderer/browser/        the browser window's bar (docs/browser.md#in-the-client; main/browser/, features/browser.ts,
                             preload/browser.ts, the rules shared/browser.ts)
src/renderer/preview-pick/   the Develop preview's picker, run in an isolated world of the previewed page (bundled to
                             dist/preview-pick.js; main/preview-views.ts, the rules shared/preview.ts)
native/<os>/                 helpers run beside the client, copied by build.ts to dist/native and unpacked
                             from the asar (now only win32/foreground.ps1, a script: nothing prebuilt)
dev/                         the fake Space (with fake-files.ts, each way to download a file), the screenshots, the voice drive (`bun run voice`, Quick Order's with `--only=order`), the desktop
                             self-test and its input on each system (dev/input/), the stand-in portal,
                             a stub Server payload
```

`src/core/` holds the rules that need neither Electron nor a DOM (connections, URLs, checks, the
catalogue, deep links and the inbox, navigation, the first launch, the floating ball's and the desk
pet's geometry, voice, core words), tested with `bun test`; they came from the retired native Linux
client. The web panel is imported where it lives, never copied: `src/web` (the whole panel, its
styles, its `messages.ts`, `SettingsNav.tsx`'s icons).

## Adding a feature

A feature is one file, `src/main/features/<name>.ts`, exporting a `Feature`, and one line in
`src/main/features/index.ts`:

```ts
import type { Feature } from "../ctx.ts";

export const notesFeature: Feature = {
  name: "notes",
  register(ctx) {
    ctx.ipc.handle("notes.list", async () => ({ ok: true, data: await ctx.spaces.selected()!.client.get("/api/notes") }));
    ctx.menu.add("space", { id: "notes", label: () => ctx.i18n.t("notesTitle"), shortcut: "Mod+Shift+N" }, () => ctx.nav.go("/notes"));
  },
};
```

`register(ctx)` runs once the app is ready, before the window opens. `ctx` (`src/main/ctx.ts`):

| part | what |
| --- | --- |
| `brand`, `version`, `platform`, `flags`, `dirs`, `log(line)` | the client, its developer flags, its folders, its log (no secrets) |
| `i18n.lang()`, `i18n.t(key, vars)` | the window's language and words |
| `settings.get/set/onChange`, `settings.feature(name)`, `settings.setFeature(name, v)` | the client's settings; a feature's own values under `features.<name>` |
| `loginItem` | open at login |
| `connections` | the saved Spaces (`add`, `update`, `remove`, `setDefault`, `onChange`) |
| `spaces.selected/get/all/select/refresh/signOut/live/onChange` | each Space: `session`, `client.get/send` (its cookies; a redirect, 401 or 403 means sign in), `fetch`, `monitor` (state, apps, live counts) |
| `windows.main()`, `windows.show(route?)` | the window |
| `nav.route/go/perform/openUrl/panel(cmd)`, `nav.settings(section?)`, `nav.clientSection()` | routes, an app's tab or the browser, a command in the panel (`{hash}`, `{key, mod}`, `{page}`); the client's settings at a section (the Settings tab, or the window's page with no Space), and the one on show |
| `tabs` | the app tabs (`open`, `select`, `close`, `command`) |
| `ipc.handle(channel, fn)` | a bridge call, accepted only from the window's own main frame (the Settings tab's panel frame has no preload and relays `SETTINGS_TAB_CHANNELS` through `frame-bridge.ts`) |
| `state.get/set/feature(name, value)`, `state.onChange(fn)` | the window's state; a feature's own part under `features.<name>` |
| `links.onLink(fn)` | `aispace://` links (one taker: deep-links.ts) |
| `commands.register/run`, `menu.add(menu, item, run)`, `menu.rebuild()` | commands for the menu, the tray and shortcuts; `run(id, arg?)` hands another feature's command an argument (`quickChat.open` takes `{spaceId?, agent?, text?, images?, anchor?}`) |

The rest of a feature lives beside it under the same name:

- **Bridge types**: declare its channels by merging into `Invokes` (and `Events`), in its file:
  `declare module "../../shared/ipc.ts" { interface Invokes { "notes.list": () => Result<Note[]> } }`,
  or, when a page reads its view (`state.features.<name>`), with that view's type in
  `src/shared/<name>.ts` (`declare module "./ipc.ts"`): the renderer never imports `src/main/`.
  The preload passes any `<feature>.<call>` name; the handler checks its arguments. A push (`Events`)
  is also named in `EVENTS_LISTED` (`src/shared/ipc.ts`), the preload's list, and sent with `push`
  (`src/main/ipc.ts`). A window of its own with its own preload names its channels once in
  `src/shared/<name>.ts` (`BALL`, `PET` in `overlay.ts`, `VO` in `voice-overlay.ts`, `QC`, `QO`, `SE`).
- **A page**: one entry in `ROUTES` (`src/renderer/routes.tsx`), drawn over the panel
  (`over: true`) or instead of it; go there with `ctx.nav.go("/notes")`.
- **Words**: `src/shared/strings/<name>.ts` exporting `en` and `zh` (same keys, the type checks),
  and one entry in `FEATURE_STRINGS` (`src/shared/i18n.ts`).
- **Styles**: `src/renderer/shell/<name>.css` imported by its page; class names start with its
  name, and the panel's tokens and classes (`setcard`, `btn2`, `modal`, …) are there to use.
- **A phone** (docs/electron-desktop.md#on-a-linux-phone): a feature made for a tray, shortcuts or a pointer over other
  windows is also named in `COMPUTER_ONLY` (`src/main/features/index.ts`), and its section is not in `PHONE_SECTIONS`.
- **Settings**: a section of the Desktop Client group is one entry in `SECTIONS`
  (`src/renderer/shell/ClientSettings.tsx`) and its id in `CLIENT_SECTIONS`
  (`src/shared/client-settings.ts`); the channels it calls go in `SETTINGS_TAB_CHANNELS` there, or
  the Settings tab cannot call them. Open it with `ctx.nav.settings("<id>")`
  ([docs/electron-desktop.md](../../docs/electron-desktop.md#settings)).
- **Tests**: `<name>.test.ts` beside it, without Electron, against `dev/fake-space.ts`.
