# ai-space for Android

A native Android client of a Space that already runs, ported from the iPhone client (`mobile/ios/`, whose README is the specification this follows): a Compose launcher over the Space's own catalogue, the Space's pages drawn natively, a native terminal, and app pages and the web panel in `WebView`. Nothing is installed or started on the server, and the app carries no token or deployment secret.

Status: builds with Gradle, the JVM tests pass, and runs on an Android 16 emulator (API 36) against a scratch Space and against a real Space behind Cloudflare Access. See [What was checked](#what-was-checked).

## What it does

The same as the iPhone client, area by area (see `mobile/ios/README.md` → What it does): saved Spaces; Home (the library with one search), this phone's screens copied from the panel once and kept on the phone, Settings, swiped side by side, opening on the first screen (the system back on any other of them returns there), which carries universal search (the Space's resolver, calculations and conversions at once, action forms and runs, asking an agent, and streamed voice input, see [Voice input](#voice-input)); widget state cards; reach and peer states with the last catalogue and its age; app pages in retained tabs with one draggable More button (the tabs listed most recently used first; Return to Space, and the system back once the page cannot go back, return to the launcher page the tab was opened from, or the first screen when that screen is gone); the host list that keeps other sites in the browser; the Space's pages (inbox, chat with the agent's work in order, questions to answer and attached images, tasks, model and app usage, app models, events, apps and connections, feedback settings, the agent CLIs by machine); the terminal; Remote Desktop (see [Remote Desktop](#remote-desktop)); the App Store and Shortcuts (see [App Store and Shortcuts](#app-store-and-shortcuts)); Orders, the agent command desk (see [Orders](#orders)); the web panel; `aispace://` links; and the first four apps of the home screen as launcher shortcuts that carry their Space.

Across machines, as the web panel does: an agent deployed on several machines shows once in the library, search, the screens and the agents list (`core/AgentGroups.kt`: the local variant, else the first peer that answers), and the chat head has a Machine menu that switches to another machine's variant, each with its own conversation; an offline machine is shown and cannot be sent to, and the choice is remembered per agent on the phone. Model usage names the Space, shows `machine:model`, a hub's peers' calls as `<peer>/<app>` and the peers that are missing; App models lists each peer's apps under its name with the peer's own choices; every model picker greys a choice that is not signed in or offline and keeps a saved choice that is no longer offered, marked.

Chat cards, as the web panel draws them (docs/chat-cards.md, `core/ChatCards.kt`, `ui/hub/ChatCardViews.kt`): what an app agent's tools did in a turn shows as cards under the reply, from the run's `cards` event (with its token) and on a restored session's replies (without one). A card is headed by the app's icon and name, asks the app for its items' state each time it is shown, and offers Undo (per item and in the head) only under the conversation's latest reply with a token; the token stays in memory. A 409 `readOnly` turns the card read-only with a note, and a peer's agent uses the peer's card routes. The five styles (`rows`, `compact`, `gallery`, `agenda`, `stat`) are drawn with the theme's tokens; a style whose field is missing on any printed item, or that this client does not know, draws as rows. Item images load as app icons do, with a placeholder until they load or when they fail; a tap on an item opens its link as any link on the Space's pages.

Where Android differs:

| Area | Android |
| --- | --- |
| Per-Space session | One `androidx.webkit` profile per saved Space (`ProfileStore`, `WebViewFeature.MULTI_PROFILE`), the counterpart of `WKWebsiteDataStore(forIdentifier:)`. App pages, the panel and the native calls (which read that profile's `CookieManager`) share one sign-in. On a WebView without multi-profile support every Space shares the default profile: signing out of one clears all; this is logged at start. A removed Space's profile is cleared at once and its files deleted at the next launch (WebView refuses to delete a profile it has loaded in this process). |
| Space check | A native `GET /api/panel/layout` with the profile's cookies once the panel page has loaded; `evaluateJavascript` cannot await a promise and the app exposes no JavaScript bridge. |
| Page background | The page's computed `html`/`body` background, read by a small script after load and every 2.5 s (WebView has no `underPageBackgroundColor`), drawn behind the system bars. |
| Downloads | Same-origin, `data:` and `blob:` downloads to the cache and the share sheet through `FileProvider`; a `blob:` URL is read inside the page (its revocation is delayed by a document-start script where WebView supports one). |
| File inputs | The system picker (`createIntent()`): pick a file or photo; taking a new photo from a file input is not offered. |
| Appearance | The app's light/dark choice draws the app; web pages follow the system's `prefers-color-scheme`. |
| Terminal | Termux's terminal emulator and view (Apache-2.0, vendored in `terminal/`, see its README) in place of SwiftTerm, fed by the Space's socket instead of a local process. Links in the terminal are not detected. |
| Language | English and Chinese resources; Android 13+ per-app language through `locales_config.xml`. |

## Remote Desktop

Another machine's screen, as the web panel's viewer shows it ([docs/desktop.md](../../docs/desktop.md#the-viewer), `src/web/Desktop.tsx`), over the same routes: `core/RemoteDesktopModels.kt` (the status, the ticket, the binary frame header, the host's and the viewer's messages, the info a session folds them into), `RemoteDesktopRules.kt` (the panel's `desktop-rules.ts`: a machine's state, where it is, end reasons in words, which closes reconnect, the slow-path switch, the recent sessions merged, the picture's size, sources, the choices remembered per machine), `RemoteDesktopKeys.kt` (Android key codes to DOM codes, typed characters on a US layout, the key row and the combos) and `RemoteDesktopTouch.kt` (the view's zoom and pan, the two pointer modes), `AnnexB.kt` (NAL units, keyframes, the SPS's size and codec); `live/DesktopStore.kt` (the machines, a session's ticket and socket, acks, reconnects, leaving) and `live/DesktopDecoder.kt`; `ui/desktop/`.

- **Home**: each machine's card with its system, where it is (this machine, mesh direct or relayed, through the hub), its state and why it cannot be viewed (off, with the `.env` line to copy; unsupported; locked, with or without unlock; offline; this very screen), its options (quality, pointer mode, view only) and Connect; the recent sessions of every machine with how they ended; read again every 30 s.
- **A session**: the passphrase card when the machine asks (kept in memory only), video (H.264 Annex B through `MediaCodec` `video/avc` to a `TextureView`'s surface, set up from the keyframe's SPS and PPS as csd-0 and csd-1, set up again when they change, `KEY_LOW_LATENCY` where offered) or pictures (JPEG with `BitmapFactory`); an `ack` once a frame is drawn or dropped, a keyframe asked for after a decoder error. A floating bar: the machine, its state and delay, the keyboard, the pointer mode, Display (source: another display or one window; Fit, Fill, Original size; quality; video or pictures; view only; connection info: size, preset, mode and encoder, fps, bitrate, delay, path), Keys (the panel's combos, paste the clipboard as typed text, lock and disconnect where the host can), fullscreen, disconnect. Notes for a screen unlocked, a switch to pictures, a source the host changed.
- **Touch**: pinch zooms the phone's view and two fingers pan it. Touch mode: a tap clicks where it is, a long press is a right click, a drag drags. Trackpad mode: the finger moves a drawn cursor from where it is, a tap clicks, a long press then a move drags, two fingers scroll. A two-finger tap is a right click in both. View only, one finger pans. A mouse is the remote mouse.
- **Keys**: the keyboard button raises the soft keyboard; characters with a key on a US layout go as `key` messages with their DOM `code` and `key`, others (Chinese, accents) as `text`. The row above it: Esc, Tab, sticky Ctrl, Alt, Shift and Super, Del, Home, End, PgUp, PgDn, F1 to F12, arrows that repeat. A hardware keyboard's keys go by `KeyEvent` code.
- The screen stays on while a session is shown; landscape works and a rotation keeps the session. Leaving the page, Disconnect, or the app going to the background ends it: `bye`, then the socket closes, then DELETE of the session. The system back asks first while it is live. A dropped session is opened again after 1, 2, 4 and 8 s with the last picture kept.

Left out from the web viewer: ⌘ as Ctrl (a Mac browser's), the `visible` message (the session ends in the background instead), clipboard from the machine to the phone (the host has none yet), and the viewer's preview fixtures.

## App Store and Shortcuts

The App Store as the panel's `src/web/Store.tsx`, `AppCatalog.tsx` and `AppForms.tsx` have it ([docs/app-catalog.md](../../docs/app-catalog.md#the-app-store)), over the same routes: `core/AppStore.kt` (the catalog's shapes, what each tab lists, a card's button, what the details offer, the first-use card's count, download counts and progress in words, refusals, the add-app dialog's rules), `live/CatalogStore.kt` (`CatalogStore`: the changes, kept in the app model so one under way outlives the page; `AppAdmin`: create, link, uninstall, the updates count) and `ui/hub/StoreViews.kt`, `ui/shell/AppFormViews.kt`.

- **Store**: Discover (recommended first), Installed and Updates (with its count), a search over names, titles, descriptions and publisher; when the catalog was read; a catalog that could not be read, with its last copy. A card: icon, title, Recommended, publisher, release, downloads, "not trusted yet", description, needs, and the one button its state asks for (Install with source, Update, Open, Build from source). Batch Install ticks the installable cards and installs the ticked ones in turn; Update all updates every app with a newer release.
- **Details**: the icon, publisher and trust, description, every change the state allows (Install with or without "source you can change", Update, Update over changed source, Build from source, Rebuild, Uninstall with a confirmation), and the facts: release, downloads, how it is installed, its source copy, publisher with key, needs, what needs the network, license, repository. A change shows its step and the bytes downloaded (`/api/app-catalog/progress` every 500 ms). An untrusted publisher and source the owner changed are asked about first (the 409 `trust-required` and `source-modified`), then the change is sent again. After each change the catalogue, the store and the updates count are read again; an installed app is pinned to the first screen.
- **Around it**: the Store tile's badge (`/api/app-catalog/updates`, read with the catalogue); the first screen's "Add your first apps" card while a Space has no catalog app (Not now is kept per Space); Add app in a screen's long-press menu (the App Store, a new app made by Studio, which then asks Space Assistant to build it, or a link app; both pinned to that screen); Uninstall in an app tile's long-press menu, with what it stops, moves and forgets (`DELETE /api/apps/:name`, a peer's through `/api/peers/:peer/apps/:name`; a package app, which that route refuses, through the package lifecycle).

Shortcuts as `src/web/Shortcuts.tsx` and `ActionRunner.tsx` ([docs/shortcuts.md](../../docs/shortcuts.md#user-experience)): `core/Shortcuts.kt`, `live/ShortcutsStore.kt`, `ui/hub/ShortcutsViews.kt`. The actions that can run with a search; an action's form in a sheet (the same form and result card as universal search, `ui/home/ShortcutViews.kt`: choices, periods and relative dates read in the run's zone, pickers, where a write goes, New); the recent runs with their state, read every 2 s while one runs and 15 s otherwise, each opening to its result card (a value with Copy, a write's receipt, a list, a task's run with Open Tasks) with Retry where it is safe. Universal search also asks the model (`POST /api/shortcuts/interpret`) 600 ms after typing stops for a longer sentence, says it is reading it, and shows its suggestion last; a suggestion only fills the form.

Left out from the web pages: screenshots on the details (the catalog has none), the panel's per-card "with source" tick (a card installs with source, as the panel's does; the details page has the choice), and the Shortcuts page's run history beyond the newest 30.

## Orders

Orders (口谕), the agent command desk, as the panel's `src/web/Orders*.tsx` have it ([docs/orders.md](../../docs/orders.md)), over the same routes (`/api/orders`, `/api/orders/topics/:id`, `/api/team`, `/api/delegations/:id`, the schedules, and each agent's run and session routes, a peer's through `/api/peers/:machine/agents/...`). The web desk's three panes become one navigation stack: the list (Topics, Board and Scheduled as views, New order and Settings in its head), then a topic, a delegation, a new order, a schedule form or Settings pushed over it; the system back pops it.

- `core/OrdersRules.kt` and `core/OrdersSchedule.kt` are ports of `src/web/orders-rules.ts` and `orders-schedule.ts`, their tests ported with them; `core/OrdersModels.kt` the API's shapes. `ChatStream` gained the notice and delegation steps, and the chat's step drawing moved to `ui/hub/ChatStepViews.kt` (`StepList`), which the chat and Orders share, as they share `live/RunFollow.kt` (a run followed over SSE with its reconnects).
- `live/OrdersStore.kt`: `OrdersStore` (the list, archived topics, the team, settings, unread marks kept per Space, every change), `LiveRun` (one followed run: steps, Stop, steer, answers), `TopicConversation`, `DelegateConversation` and `SchedulesStore`.
- `ui/orders/`: the list with search, groups, today/earlier, unread marks and running delegations nested under their topic, Open / Archived; a topic with its steps, approvals, questions, delegation cards, steered and queued orders, Stop; an opened delegation drawn as the delegate's own conversation with Stop and a line for it; the composer with To / Mode / Model / Effort / Permission pills, `/` commands and `@` members, steer or queue while a turn runs, queued chips (Send now, remove), images and the microphone; the rail as a bottom sheet (delegations, orders with move / resend / delete, details with rename, mode, effort, model, archive); the board stacked for a phone (counts, the team as a strip, Needs you / Working / Done with the first eight working cards following their runs, Stop asked first); Scheduled (say one in words and the Space proposes it, or set it up by hand with presets in the phone's zone, [docs/time.md](../../docs/time.md); run now, on/off, edit, delete); Settings and the team editor, read-only (the team hidden when it cannot be read) when the Space refuses them to a non-owner.
- Battery: the list polls every 5 s and runs are followed only while the page is in front; a covered page or the app in the background stops both.

Left out: an `aispace://` link to Orders (the desktop's `parseDeepLink` has none), keyboard shortcuts, and the board's columns side by side.

## Built-in tiles

The client knows the panel's built-ins (`core/Builtins.kt`: store, orders, inbox, shortcuts, terminal, desktop, settings) and keeps their keys on the copied screens; it draws a tile only for those it has a page for: store, orders, inbox, shortcuts, terminal and desktop, in the library's Apps, on screens and in universal search's built-in pages, with the Space's icon from `/api/apps` `builtins` (a fallback icon otherwise). Settings stays the last page of the pager. To draw another: add it to `Builtins.drawn` and `titles`, and open its page in `AppModel.openBuiltin`.

## Voice input

The command box and the chat's message field have a microphone, shown when `GET /api/voice` says the Space can transcribe (asked once per Space while the app runs; a failed request is asked again). A tap records 16 kHz mono PCM and streams it to `WS /api/voice/realtime` ([docs/speech.md](../../docs/speech.md#live-protocol)): what is said before the transcriber is ready is held, up to 50 s, and sent first; a second tap stops; recording ends by itself after 90 s. The transcript fills the field after the text already there and is never sent: the field is read-only and Send is off while a recording runs. Segments are joined by a space, except between two Chinese or Japanese characters. When the live route is refused or drops before it was ready, the recording goes up as a WAV clip to `POST /api/voice/transcribe` instead, as the desktop client does. Leaving the app, the page, or switching Space, chat or machine ends a recording.

The `start` message (and the clip's `language` field) names the language, the rule of the other clients ([docs/speech.md](../../docs/speech.md#languages), `core/VoiceModels.kt` `VoiceLanguage`): Settings › General › Voice language (语音输入语言) offers Same as AI Space (the default: the app's language, `Lang.current`, when it is `zh`, `en`, `ja` or `ko`, else nothing), Detect automatically (sends nothing) and those four languages; the choice is kept in the app's preferences (`voiceLanguage`).

## Layout

```text
mobile/android/
  settings.gradle.kts, build.gradle.kts   Gradle 8.14.3 (wrapper), AGP 8.11, Kotlin 2.0.21, Compose BOM 2024.12.01
  app/src/main/java/dev/aispace/android/
    AppModel.kt          saved Spaces, sessions, what is on show, link routing (AppModel.swift)
    AISpaceApplication.kt, MainActivity.kt, DebugLaunch.kt
    core/                pure Kotlin, no android.*: iOS Core/ and Shared/ (once the Mac client's files)
                         (Connection, ConnectionStore, SpaceCheck, SpaceApi on OkHttp, models, ChatStream,
                         DesktopRules, NavigationPolicy), HubModels, TerminalModels, TerminalKeys (the
                         terminal's key row, the same table as iOS and the panel), widget blocks, screens,
                         AgentGroups (one agent across machines), Feedback, MachineInventory (CLIs by machine),
                         VoiceModels (voice input's language, transcript, frames and clip), RemoteDesktop*
                         and AnnexB (Remote Desktop's protocol, rules, keys, touch, H.264), Builtins,
                         AppStore (the App Store and the add-app dialog), Shortcuts (the page, interpretation),
                         OrdersModels, OrdersRules, OrdersSchedule (Orders)
    live/                CatalogueLoader, OmniboxVoice (voice input), SettingsLoader, IconStore (+ SVG via an offscreen WebView),
                         BackdropStore, the stores of the Space's pages, ChatStore, TerminalStore and
                         TerminalConnection, DesktopStore and DesktopDecoder (Remote Desktop), CatalogStore,
                         ShortcutsStore, AppPaths, RunFollow (a run followed over SSE), OrdersStore (Orders)
    web/                 SpaceProfile, WebSession, downloads, the activity host for pickers and permissions
    ui/                  theme/ (presets, backdrop, glass, mark), common/, home/, settings/, hub/,
                         orders/ (Orders), terminal/, desktop/ (Remote Desktop), shell/ (root, pager, app page, web panel, connect)
    terminal/            vendored Termux emulator and view, RemoteTerminalSession, TerminalSurface
  app/src/test/java/     JVM tests: core/ (ported from the iPhone's AISpaceTests), live/, web/
```

## Build and run

Needs a JDK 17 and the Android SDK (platform 36, build-tools, and for the emulator `emulator` and an arm64 system image).

```bash
bun run android:test     # JVM unit tests
bun run android:build    # app/build/outputs/apk/debug/app-debug.apk
adb install -r mobile/android/app/build/outputs/apk/debug/app-debug.apk
```

Dependencies resolve through the Huawei Cloud Maven mirror first (`settings.gradle.kts`), with Google and Maven Central behind it: from some networks Google's hosts are very slow. For the SDK itself, `sdkmanager` can use the Tencent mirror (`https://mirrors.cloud.tencent.com/AndroidSDK/`).

A Space on the same Mac is reached from the emulator at `http://10.0.2.2:8700` (or `http://127.0.0.1:8700` after `adb reverse tcp:8700 tcp:8700`); plain HTTP is allowed to loopback and to the emulator's `10.0.2.2` only (`res/xml/network_security_config.xml`, `ConnectionRules.allowsPlainHttp`).

A debug build reads launch switches from intent extras, so screens can be reached without touching the device (`DebugLaunch.kt` lists them): connect to a Space, pick a page, set the search text, open one of the Space's pages, open an `aispace://` link. Capture with `adb exec-out screencap -p > shot.png`.

## Lessons carried over from the iPhone client

These came from the iOS commits and hold here too: an answer arriving after sign-out or removal is dropped (the loader counts sessions); cookies are read only after the profile is initialized; a redirect, 401 or 403 means sign in and is never followed natively; writes send the Space's `Origin`; icons on another site load without the Space's cookies and their failure is not a sign-in failure; a chart is one path per colour in one Canvas; library pages are lazy; the theme's glows are drawn once per size, not as a live blur (the one blur is the sheet under Settings and the chat: the backdrop drawn again through a RenderEffect on Android 12 and later, an opaque fill before that or with animations off); the pager's position lives apart from the model so a swipe recomposes the pager only; icon updates reach only the views showing that icon; a theme's artwork is cached on disk and shown at once; the app page reaches the bottom edge; the mark stands in for a blank page through an access layer's redirects.

One of Android's own: WebView loads on the main thread and takes seconds the first time. Pruning the web profiles in `AppModel`'s constructor held the first frame back 8 s; it now waits until the first frame is up (`SpaceProfile.schedule` / `warmUp`), and cookie reads wait for it. A release build starts in about a second; a debug build on the emulator still takes about ten.

## What was checked

On the emulator (Pixel 7, API 36), by screenshots from the debug launch switches and `adb input`:

- Against a scratch Space (`SPACE_TERMINAL_ENABLED=1`) with a stand-in app: connecting, the first screen, the library and its search (Chinese too), Settings, every Space page, the web panel (Ready, dock hidden, cookies in the Space's own profile), the terminal (a real shell, colours, typing), the widget card blocks, `aispace://open`, the More menu with its full-screen scrim, links inside an app and out to the browser, retained tabs keeping their draft, dark mode, a theme's artwork from its disk cache, the Chinese locale.
- Against a scratch Space in dark and light mode with Orbit and Northern Lights: Settings in the panel's sections on the translucent sheet, the blur staying put while the page is swiped; the agent chat on the sheet with its head, a turn sent and streamed, its two calls left unfolded when it ended, the same session reopened from History with the calls folded, opened, and one call's input and output.
- Against a real Space behind Cloudflare Access: signing in through Access in the web panel; the catalogue, icons and widget cards over native calls with the profile's cookie; the same after a force-stop (the cookie survives the process); an app on another subdomain opening signed in; the terminal socket through Access to a peer's shell; the chat agents, their earlier chats and a long Markdown answer; swiping between screens, a long press on an app, landscape.

Agents across machines and the machine menu, Settings → Feedback, peers in Model usage and App models, greyed model choices and the CLIs by machine were checked by JVM tests of their `core/` rules and a full compile only, not yet on the emulator or against a hub with peers.

Chat cards were checked by JVM tests of their decoding, rules and request bodies, a full compile, and layout renders of every style in light and dark (Paparazzi, outside the build), not yet on the emulator or against a Space whose app prints cards.

Voice input (the language sent, the Voice language setting, the microphone in the chat's field, the clip fallback, the `GET /api/voice` check) was checked by JVM tests of its `core/` rules and the upload, and a full build, not yet on the emulator or a phone against a Space with a transcriber.

Remote Desktop was checked by JVM tests of its `core/` files (the Annex B parser against x264's SPS for 720p, 1080p and a high-profile 2880×1800) and of the store against a scripted Space and socket, and on the emulator against the worktree's own `DesktopService` and desktop routes in a scratch process, with the macOS helper's `--test-pattern --fake-sources` (synthetic frames, VideoToolbox; nothing captured, no input posted): the home and its states, connecting from the card and from the tile, video at 1920×1080 baseline and, after switching to the second display, 2880×1800 scaled to 1920×1200 in high profile, pictures, a quality change (a new session before the old closes), connection info, the passphrase (wrong, then right), landscape keeping the session, the back dialog, the app going to the background ending the session (`closed`), the dropped-session retries and the closed card. Input was checked with the helper's `ready` set to say input is on and its stdin logged: a tap, a long press (right click), a drag, the trackpad's relative moves and click, the soft keyboard's letters and Shift, sticky Ctrl, the key row, Ctrl+Alt+Del. Not checked: a real screen and real input on a host, a peer through the hub, a pinch (adb has no two-finger gesture), a hardware keyboard, the Chinese input method, paste, lock and disconnect on a Linux host, a phone's hardware decoder.

Not checked yet: a question or approval card in a live turn; the sheet before Android 12; signing out and in again; dragging the More button; TalkBack; downloads and file inputs; Google as an identity provider inside WebView (refused in an embedded view on iOS); a phone without WebView's multi-profile feature.

The App Store and Shortcuts were checked by JVM tests of `core/AppStore.kt` and `core/Shortcuts.kt` and of `CatalogStore`, `AppAdmin`, `ShortcutsStore`, a run card's execution and the model reading against scripted answers, and on the emulator against a scratch Space (the worktree's Server, its own HOME and workspace) that reached the public catalog, in light and dark: the two tiles with the Space's icons, the first-use card and its button, the store's tabs, search and cards, Batch Install's ticks, an app's details, Clock installed end to end with its download step shown, pinned to the first screen and opened (its page did not load: the scratch Space's app hostnames are not reachable from the emulator), Uninstall from its tile's menu (a package app, through the package lifecycle), Add app with its App Store row, both ways' forms and a link refused by the Space (no agent sign-in in the scratch HOME), the Shortcuts page with a calculation run, listed and opened, the store and Shortcuts in universal search, and the model asked for a longer sentence (the Space logged each call, and the cancelled one as aborted). Not checked live: the Updates tab with an update and the tile's badge (no installed app had a newer release), the trust and changed-source questions (only by the scripted tests), a new app made by Studio, a model's suggestion row (no model was signed in), a write or a task run and Retry.

The Remote Desktop bar was checked in portrait with input on against the scratch desktop routes and the helper's test pattern: the machine's name shows whole, and the pointer choice is in the Display menu.

Orders was checked by JVM tests of `core/OrdersRules.kt` and `OrdersSchedule.kt` (the web's `orders-rules.test.ts` and `orders-schedule.test.ts` ported) and of `OrdersStore` against MockWebServer, and on the emulator against a scratch Space (the worktree's Server, its own HOME and workspace) whose claude runtime was `src/space/runtimes/testing-live.ts` behind a small wrapper that starts a delegation with the turn's `SPACE_RUN_TOKEN`, in English and Chinese, light and dark: the tile, the list with its groups, asks and a running delegation nested under its topic, a topic with a live step, an approval card and a question answered (the turn ended with the answer), a follow-up sent, the rail sheet with Move to a new topic (the order became its own topic), an opened delegation with its brief, live step and Stop, a line steered to the delegate (it heard it and ended), the board, Scheduled with Run now (the order opened in its topic), the new-order screen, Settings with the team and a topic-days change saved. Not checked live: a peer's member or delegation, `/` and `@` menus, queued orders, images and the microphone in the composer, the proposal from words (the stand-in runtime does not answer the model call), a refusal to a non-owner (only by the store tests), and the delegate's own transcript (the stand-in keeps none, so the fallback of brief and result showed).

The emulator also showed a bug, now fixed: opening the rail sheet while the composer held the keyboard kept the main thread busy (an ANR on the emulator); the composer now lets go of focus first.

### Async regression checks

JVM tests cover response-body reads staying off the caller thread and cancellation closing an
in-flight call; settings refreshes and saves arriving after sign-out; history selections racing
with a new chat; clearing local chat data and subscriptions; and resuming a chat after a temporary
503 without submitting its message again. Reconnects use the last event ID with up to five attempts
and exponential backoff; authentication failures require signing in again. Sending is disabled
while the selected history loads. Signing out clears the phone's conversations and drafts but does
not stop an agent run already executing on the Space. These checks do not replace device testing
of the sign-out and sign-in UI or WebView cookie clearing.
