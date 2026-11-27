# Electron desktop client

`desktop/electron/` is the cross-platform desktop client of an AI Space. One codebase in
Electron, TypeScript and React runs on macOS, Windows and Linux. It shows the things (事) the
Space is doing or has done for the person, the ones waiting on them, and their results.

Phase 1 (this folder today) covers the windows: Home, a thing's detail, All, first run, and the
error and loading states. Phase 2 adds the capsule (the one place to type or speak) and its
global hotkey.

## Why Electron

The owner decided to build one unified client for the three desktop systems. Over time it
replaces the three native UIs (`desktop/macos`, `desktop/windows`, `desktop/linux`). One UI means
one design (design version 14 in the `ai-space-ui-design` repository), one string table and one
connection layer. The native clients keep working until it can replace them; nothing in them
changed.

## What the person sees

- **The unit is a thing (事), not a chat.** Each Orders topic is one thing. Agents (the Director,
  engineers and other delegates) never appear by name. A delegate's `Engineer: ` prefix is taken
  off its question.
- **Home is the list** (`home.html`): every unarchived thing, newest first, grouped by day (今天,
  昨天, 本周, 上周, then by month). The head (filter chips with counts — 全部, 等你确认, 正在做,
  没做成 — and a search over title, what was said and the summary) stays put while the list
  scrolls.
  - A row: the leaf mark, the title, what the person said in 「」, then action · status · time. The
    status word never wraps.
  - 等你确认 with one plain approval offers 确认; only the first one on the page is the ink button,
    later ones are text buttons. A question, or a wait with no approval yet, is 等你回答 with 去回答.
  - A working row shows the step it is on (from the run's live events), a failed row its reason
    (or 没开始做) and 再试一次, a done row is grey.
  - `#/all` (the old All page) opens Home. The footer links open 应用, 定时 and 设置.
  - There is no text input on Home: words come in through the capsule.
- **First run** (no things yet): a short welcome with example requests. 点这里打字 opens the
  capsule's typing box.
- **The capsule** (`capsule-listening.html`): the one place to speak or type a thing. See
  [The capsule and its key](#the-capsule-and-its-key).
- **定时** (`scheduled.html`): the Space's scheduled tasks, each with when it runs in plain words
  ("每周五 17:30", "工作日 10:00", "每 6 小时"), its next run, its last run and how it went, and a
  switch. Disabled tasks sort last and read quieter; tasks whose app is gone are left out. The
  when column is as wide as its longest label (112–200 px) and a longer one wraps inside it; the
  rows scroll inside their card, under the head. The Space has no "run by hand" flag (such jobs
  are parked on a far-off schedule and switched off), so the client shows their real schedule
  words rather than guess 手动.
- **应用** (`apps-glyph.html`): the Space's apps, each a bare 28 px ink glyph (no plate) and its
  title in the UI's language, and a search. The glyphs are keyed by app id
  (`src/renderer/components/app-glyphs.tsx`); an app without one shows its own icon at 28 px, also
  without a plate. The app bar uses the same mark. A tile opens the app inside the window (see
  [Apps inside the window](#apps-inside-the-window)). 加一个 opens the Space's store page
  (`<base>/?page=store`) the same way. A long name is cut with an ellipsis at its end.
- **设置** (`settings.html`): 通用, 按键, 声音, 外观, 设备, 高级, 关于. See [Settings](#settings).
- **The thread** (`thread-*.html`, `#/thing/<id>`): one thing as a conversation in a ~760 px
  column that opens at its newest item. The head: ← 首页, the title, the status and time, and a
  quiet 再做一次 · 删除. 删除 asks inline (no native dialog); 再做一次 sends the newest order again.
  - 你说的: each order as a bubble on the right, with the mic mark when it was spoken and its
    screenshot as a thumbnail.
  - 做了 N 分 N 秒 ›: the turn's steps (read, ran, edited, searched, opened, handed to a helper) as a
    table, folded.
  - Its words: the Director's reply as sanitized Markdown, without the `〔状态: …〕` line.
  - 帮手 cards: each delegation with its member's title, its state, and its notes when opened.
  - 等你确认: what it wants to do in plain words (never the raw command), the reason, 确认 / 取消,
    or the choices of a question.
  - 正在做: the current step and how long; 停下 asks inline, then stops the run (or the delegation).
  - Live: the running turn follows the run's event stream; everything else reloads on the Space's
    change signal and every 5 s.
  - **The composer**: a follow-up into this thing. Enter sends, Shift+Enter is a new line, the
    field grows to five lines. `+` adds one PNG or JPEG (4 MB at most; words are needed with it).
    The mic opens the capsule. A failure keeps the words.
  - **Permission pill** (先问我 / 可以改文件 / 全部放开): the Director's `permission` from
    `/api/team`. It applies to everything from the next turn on (the menu says so). 全部放开 asks
    again inside the menu with a red note; the pill is red while it is full.
  - **Model pill**: the Director's `model`, from the Space's own `options` (默认, then one group per
    runtime, by tier; an unavailable one is greyed). A new model applies to new sessions only, and
    the menu says 对之后新开的事生效.
  - Both pills are left out when the Space has no `/api/team` (404).
- **States**: loading (shown after 300 ms) and one screen per problem: not found on this
  computer, not an AI Space, sign-in needed, Orders not supported, gone, offline, other error.
  A refresh that fails once keeps the data already shown.

The look:

- The stylesheets are the design's `ui.css`, `flow.css` and `pages.css`, copied unchanged with
  their `as-` classes. `client.css` holds only what the app adds (drag regions, scrolling, the
  states).
- System fonts. Light and dark follow the OS.
- Green means working, red means needs you or failed, grey means done.

The title bar is the only difference between systems:

- macOS: the native traffic lights and the name centred.
- Windows and Linux: a frameless window with a drawn bar (the logo and the name on the left,
  three line-glyph controls on the right, draggable).

The product name is one value, `BRAND` in `desktop/electron/src/brand.ts`. The title bar, the
window title and packaging all read it.

The interface is in Chinese or English, following the OS. The client has its own string table,
`src/shared/i18n.ts`, and does not use the server's `src/web/messages.ts`.

## How it connects and authenticates

Only the main process talks to the Space, over HTTP. The page has no network access.

- **This computer's Space** (the default):
  - The base URL is `http://127.0.0.1:<SPACE_PORT>`. The port comes from `$SPACE_HOME/.env`, or
    `~/.ai-space/.env` when `SPACE_HOME` is unset, and is 8700 when neither names one.
  - The client checks that `GET /api/space` answers `product: "ai-space"`.
  - Calls carry `Authorization: Bearer <operator token>`, from `<home>/run/operator-token`.
    The token is read at the time of every call. It is never stored by the client, never given
    to the page and never logged.
- **Another Space**: set `AI_SPACE_URL` (and optionally `AI_SPACE_TOKEN`, sent as the bearer).
  The operator token is never sent to a URL given this way.
- **A write without a bearer** carries `Origin: <base URL>`, which the Space's same-origin rule
  accepts.
- **A Space chosen in Settings → 设备**: an https address (http only for this computer), with a
  device credential (`spd_…`, from `space auth device-add <name>` on that machine) sent as the
  bearer. `AI_SPACE_URL` in the environment still wins.
- The connection layer is a `{ baseUrl, bearer? }` pair (`src/main/connection.ts`);
  `settingsSource` in `src/main/session.ts` picks it from the settings.
- Requests do not follow redirects and time out.

The client uses these routes:

| Route | Use |
|---|---|
| `GET /api/space` | Is this an AI Space? (public) |
| `GET /api/orders` | The unarchived topics: the home list. Not found → "this Space does not have Orders yet" |
| `GET /api/orders/topics/:id` | A topic with its orders and delegations |
| `GET /api/agents/space/director/sessions/:sid` | The transcript: the thread's turns, their steps and replies |
| `GET /api/agents/space/director/runs?limit=200` | Each turn's start and end, for 做了 N 分 N 秒 and the running turn |
| `GET <agent>/runs/:runId/events` (SSE) | The running turn's steps, live (正在做 on the list and in the thread) |
| `POST <agent>/runs/:runId/stop`, `POST /api/delegations/:id/stop` | 停下 |
| `GET /api/team`, `PUT /api/team {members:[{role:"director", permission \| model}]}` | The permission and model pills; members' titles for the helper cards |
| `GET <agent>/runs/:runId/events` (SSE) | `approval_request` / `approval_resolved` of a needs-you topic's run and its waiting delegates' runs |
| `POST <agent>/runs/:runId/approvals/:requestId` | 确认 / 取消, with the answers to a question |
| `GET /api/agents/watch` (SSE) | Something changed: read again (also polled every 5 s while visible) |
| `POST /api/orders/:id/resend` | 再试一次 / 再做一次 |
| `PATCH /api/orders/topics/:id {archived:true}`, then `DELETE /api/orders/:id` for each order | 删除 (after the inline confirm) |
| `GET /api/orders/:id/image` | The screenshot sent with an order (PNG, JPEG, WebP, GIF; 5 MB at most) |
| `POST /api/orders {text, id, via, topic?, image?}` | The capsule's words become a thing (`topic`: a follow-up into the thing the window shows, also the thread's composer, which may carry one image as `{mediaType, data}`). `id` is a UUID kept for the one retry, so a lost answer does not file it twice. An unknown topic sends it again as a new thing |
| `GET /api/voice` | `{transcribe}`: can this Space turn speech into text? Not found counts as no |
| `WS /api/voice/realtime` | The live speech protocol (docs/speech.md): start, PCM16 16 kHz mono frames of 100 ms, partial / final by `segment_id`, stop, done. Frames recorded before `ready` are held and sent first |
| `POST /api/voice/transcribe` (multipart `file`, `language`) | The fallback: the whole recording as one WAV when the live session did not end properly |
| `GET /api/tasks`, `PATCH /api/tasks/:id {enabled}` | 定时 and its switch |
| `GET /api/apps`, `GET /api/apps/:id/icon` | 应用 and the icons (fetched by the main process, given to the page as data URLs) |
| `GET <app url>` (often `/_space/apps/:app`) in the app view | An app inside the window; see [Apps inside the window](#apps-inside-the-window) |
| `GET /api/space` (`name`, `version`) | Settings → 设备's connection state |

`<agent>` is `/api/agents/<id>`, or `/api/peers/<machine>/agents/<id>` for a delegate on a peer.

## Apps inside the window

Opening an app keeps the client's window and its chrome: the title bar and, under it, one slim app
bar with ← 应用, the app's icon and name, a thin loading line, back and forward (enabled only when
there is history), reload, and 在浏览器里打开 (the old behaviour). The window's title becomes
`<app> — <brand>`. The app's page fills the rest of the window. The route is `#/app/<id>`; the
store page uses the reserved id `_store`.

**How the page is drawn.**

- The page is an Electron `WebContentsView`, not a `<webview>` and not an iframe. The main process
  owns it (`src/main/app-views.ts`).
- The renderer reports the rectangle under the app bar. It measures again on every resize, full
  screen and layout change, so the title bar's height on each system needs no constant.
- Leaving the app page detaches the view. The three most recently opened views stay alive, so going
  back to one is instant. Older ones are closed, and all of them close when the window closes or
  the Space changes.
- When a load fails, the view is taken away and the client's own state shows with 再试一次 and
  在浏览器里打开:
  - unreachable (offline, refused)
  - a 5xx or a crashed page
  - the Space's sign-in: a 401 or 403 on the Space's origin, or its `/?next=` redirect.
- Keys:
  - Cmd+R (Ctrl+R on Windows and Linux) reloads the app.
  - Cmd/Ctrl+[ and ] go back and forward.
  - Esc is left to the page.
  - The capsule's global key keeps working while the app has focus.

**Where apps are.** The client opens the address the Space gives for the app (`GET /api/apps`
`url`, with `{lang}` and `{accent}` filled). On a Space today that address is one of three kinds:

| Kind | Example | How it signs in |
|---|---|---|
| A path on the Space's origin | `/_space/apps/model-watch` (installed packages) | The Space checks the owner, then answers 303 with a 30-second, one-time ticket to the package gateway's isolated origin (`<app>-<hex>.localhost:<SPACE_PACKAGE_PORT>`, docs/app-packages.md). The ticket becomes that origin's own session cookie. The client's credential is needed only for the first request |
| The app's own loopback port | `http://127.0.0.1:9190/` (spec-1 apps on a Space without a domain) | The app answers on loopback without the Space's sign-in. Nothing is attached |
| The app's own hostname | `https://usage.example.com/` (the router, or a `SPACE_APP_URL_<NAME>` override) | Whatever is in front of it, usually Cloudflare Access. Its sign-in page loads in the view; see the limits below |

**This computer's apps load from their local port.** When the client is connected to this
computer's Space (the default connection, or any base URL on a loopback host), an app whose `url` is
its own hostname (a tunnel such as `https://usage.example.com/`) but which also lists
`service.port` in `/api/apps` opens at `http://127.0.0.1:<service.port>` with the same path, query
and hash. The tunnel and the local port reach the same server, so this skips the round trip and
the tunnel's sign-in. `windowAddress` in `src/shared/apps.ts` makes the choice; 在浏览器里打开 opens
the same address the view shows. A path on the Space's origin, an address already on loopback, an
app without a valid port, and every app of a remote Space keep the address the Space gives. The
credential rules below are unchanged: the local port is not the Space's origin, so nothing is
attached to it.

**How the view is signed in.**

- **The method.** The client's credential is attached as an `Authorization: Bearer` header in the
  app partition's `webRequest.onBeforeSendHeaders`. The credential is the operator token read from
  `run/operator-token` at the time of the request, or the device credential for a remote Space.
- **Why a header and not a cookie.** The Space's only cookie exchange, `POST
  /api/auth/device/session`, takes a device credential, not the operator token. A header also puts
  nothing on disk.
- **When it is attached** (`attachCredential` in `src/shared/app-view.ts`): only to the Space's
  exact origin (scheme, host and port), and only when either
  - the request comes from a page on the Space's own origin (its fetches, SSE streams and
    WebSockets), or
  - it is a plain top-level page load (GET).
- **When it is not attached:**
  - An app page on another origin that fetches, posts to, embeds an image from or opens a socket
    to the Space gets nothing.
  - An app's own origin never sees the credential.
- **Where it never goes:** into a URL, a cookie, a file or the page. A header the client added is
  taken off again if a redirect would carry it to another origin.

**The view's security rules.**

- Its own session partition (`persist:space-apps`). App cookies and storage persist there like a
  browser's; the Space's credential does not.
- The view runs with `sandbox`, `contextIsolation` and `webSecurity` on, `nodeIntegration` off and
  no preload. So there is no `window.space`, no IPC, and the main process refuses IPC from anything
  but the bundled page anyway.
- **Navigation:**
  - Top-level navigation stays in the view only on the view's origins: the Space's, the app
    address's, and the targets of redirects those origins answered, such as the package gateway's
    origin or an access layer's sign-in page.
  - Any other http(s) or mailto link goes to the system browser. Every other scheme goes nowhere.
- **Popups:** `window.open` and `target=_blank` to the view's origins load in the same view; to
  anything else they open in the system browser. No second window is ever created.
- **Permissions:**
  - Clipboard writing is allowed.
  - The microphone is allowed for the view's origins once the system's permission is granted. On
    macOS the first request asks for it.
  - Everything else (camera, location, notifications, devices, screen) is refused.
- **Downloads** go to the Downloads folder under a free name ("report (1).pdf"), with no dialog.
- **Certificate errors** are never bypassed.

**Limits:**

- An app on its own hostname behind an access layer asks for that layer's sign-in inside the view.
  Cloudflare Access's one-time code works there. A sign-in through another provider is a link to
  another origin, so it opens in the system browser, and that sign-in does not reach the view. Use
  在浏览器里打开 for such an app, or give it a loopback address on this machine.
- **The store page (加一个) shows the panel's own sign-in card.** The page is the Space's web panel,
  which asks `/api/auth/session`, and that route counts only a session cookie, never a bearer. The
  operator token has no cookie exchange. Signing in there with the password keeps a session cookie
  in the app partition. A device credential could be exchanged through
  `POST /api/auth/device/session` instead; the client does not do this yet.

## The capsule and its key

- **The key**: Alt+Space by default (`⌥ Space` on macOS, `Alt Space` elsewhere), changed in
  Settings → 按键 with a recorder that says when a combination is taken or cannot be used.
- **Two ways to press** (Settings → 按键 → 按法):
  - **Hold to talk** (the default): the capsule listens while the key is down and the words go
    out when it comes up. A tap shorter than 300 ms opens the typing box instead.
  - **Press to start, press again to finish.**
  - Esc cancels in both. Listening stops by itself after 90 s.
- **How the key is seen** (`src/main/keys.ts`, the `KeyWatcher` interface):
  - Electron's `globalShortcut` gives the key going down on every system.
  - Its coming up needs a system-wide hook: `uiohook-napi` (libuiohook, N-API prebuilds for
    macOS, Windows and Linux on x64 and arm64). It is loaded only when hold is chosen and can work.
  - The press logic is a pure state machine (`src/shared/key-machine.ts`: down, up, tap, hold,
    Esc, the 90 s cap, key repeat), unit-tested without Electron.
- **The fallback to press-once**: when the hook cannot run, hold becomes press-once and
  Settings → 按键 says why:
  - macOS without Accessibility permission for the app (checked with
    `isTrustedAccessibilityClient(false)` before the hook starts, so the client never triggers
    the system prompt on its own). A button opens the Accessibility pane.
  - Linux under Wayland (no global key-up there).
  - The native module did not load, or the hook did not start.
- **The capsule window**: frameless, transparent, always on top, on every workspace, not in the
  taskbar, centred low on the display under the cursor. Listening does not take focus; typing,
  the review and errors do.
- **Listening**: level bars that follow the microphone, the words as they come (cut from the
  left when long), and 松开就去做 · Esc 取消. The words go out, the capsule shows 正在交给 Space…
  briefly and closes; the thing appears on Home at once.
- **Typing** opens on a tap, from 点这里打字, and whenever speech cannot work (the Space has no
  speech service, the microphone is refused or missing, the Space cannot be reached). Its
  placeholder says why. Enter sends, Esc closes.
- **说完先给我看一眼再做** (off by default): the heard words are shown, editable, with 确认 / 取消.
- **Follow-ups**: while the main window shows a thing's detail, the capsule says 接着说「…」 and
  the words go into that thing.
- **When it goes wrong** the capsule stays, says what happened (not sent, cannot reach the Space,
  this Space has no Orders yet, sign-in needed, nothing heard) and keeps the words with 复制 and
  再试一次.
- **The microphone**: only the capsule page may use it (its own session partition; every other
  permission, and every request from any other page, is denied). It captures with an
  AudioWorklet, resamples to 16 kHz mono PCM16 and sends 3200-byte frames over IPC. The main
  process owns the socket; the bearer never reaches a page.

## Settings

Saved as JSON in the app's user-data folder (`settings.json`, written atomically). Every field is
checked on its own when read, so an old or broken file falls back field by field to the defaults.

| Section | What it has |
|---|---|
| 通用 | Open at login; UI language (system, 中文, English); keep running in the tray / menu bar |
| 按键 | The key and its recorder; how to press; 说完先给我看一眼再做; 试一下 (level and words, nothing sent) |
| 声音 | Microphone; the language spoken (default: the UI's); the Space's speech service; the system's microphone permission |
| 外观 | System, light or dark (`nativeTheme.themeSource`) |
| 设备 | This computer, or an address with a device credential; the connection state with the Space's name and version |
| 高级 | 控制台 (the Space's web panel in the browser); the logs folder; reset settings |
| 关于 | Name, version, licence |

- **The device credential** is encrypted with Electron's `safeStorage` (Keychain, DPAPI,
  libsecret) and only the sealed form is written. It is never sent back to the page; the page
  only learns that one is saved. On Linux without a keyring (`basic_text`), the client refuses
  to store one.
- **Launch at login** uses `app.setLoginItemSettings` on macOS and Windows (Windows starts with
  `--hidden`, into the tray) and `~/.config/autostart/<executable>.desktop` on Linux. Only a
  packaged build registers anything; a development build records the choice and says so.
- The mock's "说话时把别的声音调小" is left out: lowering other apps' sound has no portable API.

## Lifecycle

- A tray icon (a template image in the macOS menu bar) with open, settings and quit.
- Windows and Linux: closing the window keeps the client in the tray, so the key keeps working,
  unless 关掉窗口后留在后台 is off. macOS: the usual Dock behaviour.
- One instance: a second launch brings the window forward.
- A log in the app's logs folder (`main.log`, rotated at 1 MB) with no words and no credentials.

## Permissions per system

| System | Microphone | Hold to talk |
|---|---|---|
| macOS | `NSMicrophoneUsageDescription` in the bundle and the `audio-input` entitlement; asked with `askForMediaAccess` the first time | Accessibility permission for the app (System Settings → Privacy & Security → Accessibility). Without it: press-once |
| Windows | Settings → Privacy → Microphone (desktop apps) | Works without a permission. Alt+Space is also the system's window menu key: while the client holds it, that menu is not reachable with it |
| Linux (X11) | PulseAudio / PipeWire | Works on X11 |
| Linux (Wayland) | PipeWire | No global key-up: press-once. `globalShortcut` itself depends on the compositor's portal |

## Security model

- The main window:
  - `contextIsolation` on, `nodeIntegration` off, `sandbox` on, no `webview` tag.
  - Every permission request (camera, notifications, the microphone, …) is denied.
  - The single-instance lock is held.
- The capsule window: the same, on its own session, which grants the microphone to its own page
  only.
- The page:
  - It is the bundled `dist/renderer/index.html` and loads no remote content.
  - Its CSP: `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:`.
  - Navigation away from it is blocked.
  - Apps are not loaded into it: they get their own view and partition
    ([Apps inside the window](#apps-inside-the-window)).
  - Links (http, https and mailto only, without credentials) open in the system browser.
- The bridge: the preload exposes a narrow typed `window.space` (`src/shared/ipc.ts`). The main
  process:
  - refuses calls that do not come from the bundled page
  - checks every argument (`src/main/validate.ts`)
  - deletes only the topic id the page names. Since version 16 the confirm is the page's own
    inline 删除? (the design's); the native dialog is gone. The same goes for 停下 and the
    permission and model changes: each is one narrow, validated call.
- Markdown:
  - Results are lexed by `marked` and built as React elements, never as HTML.
  - Raw HTML shows as text.
  - Images are not loaded; they become links.
  - Links outside http, https and mailto are plain text.

## Run, build, check, package

The folder has its own `package.json` and `bun.lock`. Electron is not a dependency of the
repository root, and the root `tsconfig.json` excludes the folder. From the repository root:

```sh
bun run electron:install   # bun install --frozen-lockfile in desktop/electron
bun run electron:dev       # build (unminified) and start against this computer's Space
bun run electron:build     # dist/: main.cjs, preload.cjs, renderer/
bun run electron:check     # the folder's typecheck and tests
bun run electron:package   # installers into desktop/electron/release/
```

Inside the folder:

- `bun package.ts --dir` makes the unpacked app only.
- `--mac`, `--win` and `--linux` choose the system.

The unit tests:

- They cover pure logic: list rows and the one-ink rule, the thread's assembly, the team pills, the composer's checks, local app addresses, day groups, filters and search, relative time,
  discovery parsing, problem mapping, SSE, approvals; and since phase 2 resampling, PCM16 and
  framing, the live protocol's reducer, the fallback decision, the key machine, key parsing and
  recording, schedules in words, app addresses, settings parsing and patches.
- The app view's pure rules (`src/shared/app-view.test.ts`): origins, the navigation, redirect and
  popup policy, when the credential is attached, the view's rectangle, load problems, keys,
  download names and the `#/app/<id>` route.
- The services are tested against a stand-in Space, `dev/fake-space.ts`: reading, approving,
  sending again, deleting, live speech and the clip fallback, creating a thing (the retry with the
  same id, follow-ups), tasks and their switch, apps and icons, and each kind of trouble. The
  capsule's flow and the login items are tested through injected seams.
- These tests import nothing from Electron, so the root `bun test` runs them too.
- The Markdown check (`markdown.check.tsx`) needs the folder's packages, so only
  `electron:check` runs it.

For development, also run inside the folder:

- `bun dev/fake-space.ts [--mode full|empty|signin|unsupported|error|not-a-space] [--speech live|clip|none]`
  serves a fake Space on port 8790, with scripted live speech. Start the app with
  `AI_SPACE_URL=http://127.0.0.1:8790`.
- `bun dev/app-view-check.ts` proves the app view in the real Electron against the fake Space and
  a second server (an app on its own port, and the package gateway's `*.localhost` origin). It
  checks:
  - same-origin links and popups stay in the view; external ones reach the system-browser stub
  - the page has no bridge
  - only the Space's own requests carry the credential
  - the gateway redirect is followed
  - a refused credential shows the sign-in state
  - closing the window with an app shown, or still loading, raises no error.
- `bun dev/screenshots.ts <dir> [--real]` saves a PNG of every page and state, the capsule's
  states and every settings section, each run with a throwaway user-data folder.
- The app takes the flags `--route`, `--theme`, `--lang`, `--size`, `--platform`,
  `--screenshot=<png>`, `--capsule=<state>`, `--user-data=<dir>` and `--hidden` (the list is at
  the top of `src/main/index.ts`).
- With `AI_SPACE_DEV_DRIVE=1`, `--dev-keys=down,600,up` feeds the key machine,
  `--dev-wav=<16 kHz mono WAV>` streams a recording through the speech client as a 试一下 (sends
  nothing), and `--dev-type=<text>` types into the capsule and presses Enter (this one creates a
  thing).
- `--shot-steps=<base64 JSON>` (screenshots only) clicks or types into the page before the capture,
  `[{click: selector} | {type: selector, text}]`: the open menus and inline confirms.
- `--dev-app-probe` (with `--route=/app/<id>`, under `AI_SPACE_DEV_DRIVE=1`) is the app view's
  drive that `dev/app-view-check.ts` reads.
- Screenshots and drives never show anything:
  - The window stays hidden and the Dock icon is hidden.
  - An uncaught error is printed as `[fatal]` and exits 1 instead of showing the native error
    dialog.
  - An app view cannot be captured in a hidden window. For an app-route screenshot, the window is
    shown inactive at opacity 0 and lets every click through, and the view's picture is drawn over
    the window's.

Packaging uses electron-builder (`desktop/electron/package.ts`):

| System | Output |
|---|---|
| macOS | dmg + zip, arm64 and x64 |
| Windows | NSIS installer, x64 and arm64 |
| Linux | AppImage + tar.gz, x64 and arm64 |

- The name and app id (`dev.ai-space.client`, distinct from the native Mac client's) come from
  `brand.ts`. The version comes from the root `package.json`.
- Icons are drawn from `docs/logo.svg` at packaging time. The mark sits on a white tile for
  macOS and on a transparent ground elsewhere.
- Builds are unsigned unless electron-builder's `CSC_NAME` / `CSC_LINK` name an identity.
  Notarization is not set up.
- `uiohook-napi`'s native files are unpacked from the asar (`asarUnpack`); it is the client's only
  runtime dependency.
- **No release CI exists for this client yet.** `.github/workflows` and `release/` were not
  changed. Wiring it into the release is a later step.

## What the client does not include yet

- Signed or notarized builds, and release CI. An unsigned macOS build has to be allowed in
  System Settings, and its Accessibility and microphone grants do not survive a rebuild.
- Windows and Linux have never been run: the packaging targets, the drawn title bar, the tray,
  close-to-tray, the hook and the autostart file are untested there.
- Notifications.
- A proxy.
- In the design but left out because the API does not give them:
  - The result's type chips (file, web page) and the drawn thumbnails.
  - 在浏览器里打开 / 存成文件 on a result.
  - The steps are named from the tool calls (读了 / 运行了 / 改了 / 搜了 / 打开了), not written by
    the Director.
  - 应用's "能对它说什么" (no data for it), and a 手动 label for run-by-hand tasks (no flag for it).
  - "说话时把别的声音调小".
