# ai-space for iPhone

A native iOS client of a Space that already runs. Its main screen is the Space's web shell ([docs/unified-shell.md](../../docs/unified-shell.md)) in a `WKWebView`; what belongs to the phone is native. A Space older than the shell keeps the SwiftUI launcher over its catalogue. Nothing is installed or started on the server, and the app carries no token or deployment secret.

Status: built and exercised on a Mac as a Mac Catalyst app, and built with Xcode 27, development-signed, installed and launched on an iPhone 15 Pro running iOS 26.6.1. Device installation and launch are verified; the launcher has also been visually checked in the Simulator. The device interaction checks below remain outstanding. See [What has been checked](#what-has-been-checked).

## The shell as the main screen

`ShellView` shows `/next` from edge to edge, one retained web view per Space (`/` still gives this app's user agent the old panel, for copies of the app installed earlier). Which main screen a Space has is asked of `GET /api/conversations`: a list means the shell, a 404 the launcher, anything else (a sign-in, a gateway's error) no answer, so the last one stands (`SpaceFronts`, kept per Space). It is asked again when the app comes back, and a Space updated meanwhile changes over then.

| Part | How |
| --- | --- |
| Links | `aispace://` links, quick actions, share results and pages of the panel lead to a place in the shell (`ShellAddress`: `#/inbox`, `#/app/<id>`, `#/tool/<name>`, `#/settings`, `#chat=<agent>&text=…`), set as the page's fragment, so a back swipe undoes it. `aispace://talk?id=…` and `aispace://open?place=…` lead to a conversation, a dashboard, or the Progress page and one task on it, by the desktop client's rules (`DeepLink`). A place asked for before the page is up, or before a sign-in, is gone to afterwards. |
| New windows | A link or `window.open` to another page of the Space opens as an app tab, whose Return to Space leads back to the shell as it was. A place in the shell stays in the shell, an app's link to the panel returns to it, `/classic` opens as a tab, and another site goes to Safari (`ShellLinks`). |
| Spaces | The last item of the shell's rail, `aispace://spaces`, opens a native sheet: the saved Spaces, open app tabs, Terminal, Remote Desktop, pending shares, language and permissions (iOS Settings), Sign Out. `aispace://terminal` and `aispace://desktop` open the native pages. Pages of the Space reach these by a tap only. Over a sign-in, the Space's own card or its access layer's page, a bar names it and has the way to the sheet. |
| Closing a tab | A page that objects to being left (`beforeunload`) is asked first, and then the person: Stay or Leave. A page that has not answered after a second and a half is closed (`Leaving`). Only a tab's own page is asked, not its frames. |
| Microphone | An app of a connected Space, framed in the shell, gets the microphone and its own downloads once the shell's page has opened it through a ticket ([The host list](#the-host-list)). The page is told whether iOS keeps the microphone from this app (`data-client-mic` on its `<html>`, `denied` or `ok`, written again whenever the app is back in front), and its button, `aispace://microphone`, opens this app's page in iOS Settings; there is no restart to ask for. While the page listens the screen stays on (`ScreenAwake`): WebKit grants a page's own wake lock only right after a tap, and the microphone's question comes in between. |
| Quick actions | The first four apps of the shell's rail (`GET /api/dashboards`). |
| Screen | The page keeps clear of the bars itself (`env(safe-area-inset-*)`), and the web view ends where the keyboard begins. The page's scale is held, since a focused field under 16 pt would zoom it. The bars and native covers take the light or dark of the page's `theme-color`, which is kept for each Space (`shellGround:<id>`, gone with it), so the next launch waits in that colour. |
| Trouble | The shell's page is on show as soon as it has drawn (its root holds something), not when its last picture has come; after 8 seconds without a page the wait says that it is slow and offers the other Spaces. A page that does not load shows Retry and a way to the other Spaces, and says whether this device has no network or the Space does not answer. One that is there is never covered because the Space did not answer: whether it is ai-space's is asked again (`GET /api/panel/layout`, after 1, 2, 4, 8 and then every 15 seconds), and a line over it says so after the third time. "Not an ai-space panel" is said of an answer only, a 200 that is not ai-space's or a refusal such as 404; a 5xx, 408, 425, 429 or a network error says nothing about the address (`SpaceCheck.isAway`). While a failure is on show it is tried again by itself, after 3, 5, 10, 20 and then every 30 seconds, and at once when the network is back or changes ([The network](#the-network)). A web process iOS ended starts again at the place it was at. A sign-in on another host is shown under a bar naming it. |

Not offered over the shell, though nothing of it was removed: the native library and screens, widgets, the desk pet, the native omnibox with its voice input (the shell's own microphone is used), and the native Inbox, Chat, Orders, App Store, Shortcuts and Settings, which the shell has.

## What it does

The launcher's side of this table is what an older Space gets.


| Area | In this version |
| --- | --- |
| Spaces | Add a Space by the code its computer shows ([A paired Space](#a-paired-space)) or by the address of its panel, several if you have them, switch between them. HTTPS everywhere; plain HTTP only to loopback (a Space on the Mac that runs the Simulator). |
| Pages | Home and each screen of the panel sit side by side and are swiped through, as on an iPhone's home screen: left of the first screen is Home. Settings is not a page among them: as on the panel it is a built-in tile. The client knows the panel's whole list of built-ins (`store, orders, inbox, shortcuts, terminal, desktop, settings`, `Screens.builtins`) and keeps every one when the panel's screens are copied; it draws those it has a native page for (`Screens.drawnBuiltins`: App Store, Orders, Inbox, Shortcuts, Terminal, Remote Desktop, Settings) in the library's Apps section after the apps, with the Space's own icon from `/api/apps` `builtins` or an SF Symbol, pinned to screens like any tile (`builtin:<id>`). Settings opens over the pages with a close button, the others as the Space's pages (`AppModel.openBuiltin`); a built-in the client has no page for yet is recognised but not drawn (add the id to `drawnBuiltins` and a case to `openBuiltin`). A `builtin:<id>` link (`aispace://open?app=orders` too) opens the built-in before any app of that name is looked up. The app opens on the first screen, and so does switching to another Space. |
| Home | The library, drawn natively: every app, agent and widget of the Space, with one search. An app's icon is a rounded square, an agent's a circle; only what is wrong is marked on a tile (not answering, paused, its machine offline). Entries are keyed by the panel's own entry keys (`app:<id>`, `agent:<id>`, `widget:<id>`), titles in English or Chinese as the manifests provide, icons from the Space (emoji, bitmap or SVG). Downloaded icons and rendered SVGs are cached locally per saved Space, so reopening the app can display them immediately. Chips under the search filter the library by kind (All, Apps with the built-in pages, Agents, Widgets), each with the count the search leaves; the section titles show under All only (`Core/LibraryKinds.swift`). On a screen, a local agent's tile carries its state as a ring around the avatar (docs/panel.md#agent-state): an orbiting arc of the accent while one of its turns runs, a still dashed amber ring while one waits for the person, also said in the tile's accessible name; read from `agents` of `/api/pets/mood` every 4 seconds while such a screen is on show and the app is in front (`Live/AgentRingStore.swift`). Library tiles and a peer's agents have none. |
| Panel | The screens, drawn natively with universal search above the first screen: the main screen, then your own. **Kept on the phone, per Space.** The first catalogue of a Space copies the panel's screens once (its built-in tiles kept, as under Pages); after that the phone's layout is its own and nothing is written to the Space, so a phone and a browser can be laid out differently. Touch and hold an entry on Home and choose Add to Panel (with several screens, which one); touch and hold one on a screen to take it off. Touch and hold an app's tile for Uninstall (not on an app a connected Space shares), which says what happens to it and then asks the Space; a package app the apps route refuses goes through the package lifecycle route. Touch and hold the empty part of a screen for the screen's own actions: Add App, a new screen, a list to drag its entries into order or delete them, deleting it, and replacing the phone's layout with a fresh copy of the panel's. |
| Widgets | A widget that sends blocks is drawn as the panel's state card: the first block large, the rest as rows, as many as the card's size holds on a page (metric with its change, trend as a line or bars, progress, gauge with its zones, status). Other widgets show their list, and an embedded one (drawn by the app in a page) opens the app's page. A card is touched as on the panel (docs/app-spec.md#views-copy-and-actions): tabs switch its views (the choice kept on the phone), more rows than a page holds are paged with dots and a swipe across them (one page per swipe of 40 pt or more), Copy puts a block's text on the clipboard and says Copied for 1.5 s, a finger on a chart reads the nearest point (its value and date in place of the value and caption, a rule and dot or the bar at full strength), and a value that changed since the last payload of the same view flashes. On a card of this Space, checks, buttons and the card's input write back (`POST /api/widgets/:app/:name/action`, one at a time, a check ticked while it is sent, a confirmation first when the action asks for one), the answer replaces the card and its message shows for 4 s, a failure for 6 s; the time in the head refreshes it (`…/refresh`) and says when it is out of date. A peer's card writes nothing. The rules are `Core/WidgetInteract.swift`, the card's state `Live/WidgetCardStore.swift`. On a phone the cards are one column, each sized by its content. On a page 700 pt wide or more (an iPad, a Mac window) they are a grid: three columns, four from 1040 pt (an iPad on its side), the cards wrapped into rows in their order and every card of a row as tall as the tallest. Touch and hold a card there for Size: how many of the columns it spans (up to the full width) and a standard or a tall card's rows, or Reset Size. A card starts from the Space's size or frame of it (its nearest classic size); a size given here is kept on the device with its screens, per Space and widget, and nothing is written to the Space (`Core/WidgetGrid.swift`, `ScreenStore`). |
| Home Screen widgets | One of the Space's widgets on the iPhone's or iPad's own Home Screen, in three sizes, with its checks and buttons ([Home Screen widgets](#home-screen-widgets)). |
| Search | Home keeps ordinary local filtering of apps, agents and widgets. Universal search scrolls with the content at the top of Panel 1, with its own independent input: local catalogue and built-in page ranking, shared action/skill resolution, calculation (with a calculator icon) and currency previews, three dots in the field while actions resolve, the model's reading of a longer sentence (`POST /api/shortcuts/interpret`, asked 600 ms after typing stops at 6 units, or 4 words of Latin text, never for arithmetic; shown last, never taken by Return; an action guess opens its form without running it; nothing shown when the Space has no model), editable action forms, result cards. Results float below the search field over the panel tiles without moving them. The empty search shows no history shortcut. Writes and task runs require a button; skill routes and Ask Space Assistant open native chat. The microphone shows when `GET /api/voice` says the Space can transcribe; voice input streams to the Space realtime transcriber and updates the field while speaking without submitting; it names the language spoken, the app's own unless Settings › General › Voice language says otherwise ([speech.md](../../docs/speech.md#languages)). When the realtime link is refused or drops before it is ready, the recording is kept and sent as a 16 kHz WAV clip (up to 90 s) to `POST /api/voice/transcribe`, as the Android client does. See [the shared contract](../../docs/shortcuts.md#native-search-and-shared-resolution). |
| Reachability | A dot per app from the Space's health probe (running, not answering), paused apps, and peers named as offline with the time of their last snapshot; their tiles are dimmed and say so. While the Space itself cannot be reached, the last catalogue stays on show, marked with its age, and the health dots are withdrawn. |
| App pages | An app opens in a retained web view with the Space's session. Until a page is drawn, the mark and "Connecting…" stand in for the blank view, through the redirects of an access layer that needs no one; a sign-in page that does need someone shows once it has loaded, under a bar naming its host. One floating More button opens the page controls: back, forward, reload, return to Space, share, open in Safari, add to Panel, close tab. Open app tabs appear below the actions with their app logo and name, most recently opened or selected first. A missing logo uses a globe. Closing the current tab selects the most recently used remaining tab in the same Space. The button can be dragged: it snaps to the left or the right edge at the height it was let go, the place is kept on the phone, and the menu opens above or below it, wherever there is more room. Each tab remembers the launcher page where it was created: Home, a particular Panel screen, or Settings. Return to Space restores that tab’s opening page, including after switching retained tabs; a deleted screen falls back to the first Panel screen. Returning to the launcher or switching tabs preserves the page; closing a tab discards it. Tabs are isolated per Space and cleared on sign-out or removal; they last for the current app process. Upward finger swipes hide the button and downward swipes reveal it, with a 24-point direction threshold. Horizontal gestures do not hide it; VoiceOver keeps it visible and offers moving it to the other side as an action. Swipe navigation, file and photo inputs, downloads to the share sheet, JavaScript dialogs titled with their origin. |
| Other sites | Only the Space's hostnames load in the app (below). A link tapped to anywhere else, and a link app whose page is on another site, opens in Safari. |
| Settings | The phone's own display choices (appearance, theme, widgets on the screens, the language through iOS Settings), which the panel keeps per browser too. The theme is one of the panel's presets (Window Light for a phone that never chose one): colours, glows and radius, and for the presets that have drawn artwork behind the panel (Orbit, Northern Lights, Paper Cut, Prism, Window Light, Contour, Ribbons) that artwork, fetched from the Space (`/backdrops/<name>.html`) and drawn once to a picture behind the pages. The picture is kept on the phone, so the next launch shows it at once and draws the artwork again behind it; until the Space has sent it a first time the theme's ground colour shows. Sectioned as the panel's settings: the top level is the list of sections in the panel's order (General, Appearance, Models, Gateway, Automation, Feedback, Usage, Status, Packages, Account), each an icon and a title, in one card drawn as the panel draws its widget cards (borderless glass, the theme's radius) over the Space's backdrop, under a title set as the library's section titles. A section opens as a page of its own (its name as the title, Back to Settings) with its rows in such cards, and a row there that leads to a page of the Space (App models, tasks, events, usage, packages, inbox, chat, terminal) opens it one level further in, as the panel shows those pages inside Settings. General holds the phone's widgets, language, Voice language, Desk pet and Pending Shares, then the pages the panel has as tiles (inbox, chat, terminal), and the widgets removed from the panel with Show again (`PUT /api/panel/layout {hiddenWidgets}`, for every device); Appearance the mode, the theme (switching keeps or clears the adjustments, as the panel asks), the accent, background, corner radius and glow of each mode (edited as a preview, then saved), and Export / Import of the theme as the panel's own JSON file (`Core/ThemePrefs.swift` ports src/web/theme.ts: the same strict checks, the same text; blur and surface opacity travel in the file but are not drawn on the phone) through the share sheet and the document picker. The panel has no switch for the mono widget style (only its widget preview tool sets it), so neither has the phone; Models the default model (read from the Space, and changing it changes the Space), App models, and the agent CLIs on each machine (`GET /api/model/inventory`: version, signed in or not, the runtime that uses it; Check Again re-probes with `POST /api/model/status/probe`, and a CLI found on the Space's own machine that no runtime uses can be added with `POST /api/model/runtimes`, operator only, taking effect after a restart), and a Model gateway row naming the runtimes that take their tiers from it, which opens Gateway; Gateway the built-in model gateway as the panel's Settings → Gateway has it (`Core/GatewayModels.swift`, `Live/GatewayStore.swift`, `Views/GatewayViews.swift`): its state and file, the providers (presets with their International / China sites, add, edit the models and their kinds from the vendor's list or typed, both bases, replace key, turn off, remove with or without its stored key, test each base), the groups (ordered members, ↑ ↓), the four tiers, the Speech group (the ASR and TTS orders, previewed by the Space with `dryRun` before Save, a TTS test that plays and an ASR test that transcribes its clip), the Pictures group (which providers can draw, add a picture model, a test picture), and a Claude Code runtime through it. A key is typed into a secure field, sent in the one request that stores it and not kept or logged on the phone; Automation and Usage the Space's pages (next row); Feedback the feedback button on app pages as the panel's Settings → Feedback has it (`GET`/`PUT /api/panel/feedback/settings`: the main switch, what happens to feedback, the machine and model the Fix Engineer runs on, its effort, script errors, each app's switch and, on a hub, each peer's apps, which the Space sends the settings on to), and the feedback sent lately with its status, accepted and dropped included, Fix now or Fix again on a row and Fix the waiting ones (`POST /api/panel/feedback/fix`), followed every ten seconds while one is being fixed; Status the Space's running time (`/api/space/uptime`), then a summary line of services, backups, peers, mesh nodes, runtimes and speech providers with a tally of problems (an active service down or its unit failing, a peer down, a used runtime or speech provider that cannot answer, a speech configuration that does not load, a backup gone stale) over the peers (with how each is reached: over the mesh direct or relayed, on its fallback, or the legacy channel), the private network (`/api/mesh`: this machine, then each node, direct / relayed / idle / offline), the runtimes per machine with their fallback (`/api/model/status`), the speech providers (`/api/speech`), the services with their health and, for a unit the Space supervises, Start / Stop / Restart after a confirmation (`POST /api/apps/:app/service`), and the backups; Packages the apps and connections; Account the Spaces saved on the phone (swipe one to the left to remove it: a red Remove area grows under it as it slides), for a Space with built-in sign-in Change password and the signed-in sessions with Sign out this device (`/api/auth/password`, `/api/auth/sessions`), and the sign-out, which first ends the session on such a Space (`POST /api/auth/logout`). The panel's hover details are not here. |
| Desk pet | The panel's built-in Claude (the same sheet, `src/web/public/pet-claude.webp`, and the same animations) walks along the bottom of the pages, in the app only. It shows the Space's mood (`GET /api/pets/mood`, [app-spec.md#space-mood](../../docs/app-spec.md#space-mood)), asked for every 30 seconds while it is on show: it looks on while agents work, hops in its corner while a turn waits for an approval, spins once when a turn is done and sleeps after two quiet hours, with the mood's line in a bubble above it. A tap opens what the mood points at (that agent's conversation or the inbox), else Claude jumps. Settings › General › Desk pet turns it off and sets its size (small, medium, large). Nothing runs while a page or Settings covers the pages, the app is in the background, or Reduce Motion is on (then it is not shown). The drawing is `Views/PetView.swift` and the rules `Shared/PetRules.swift`; `src/web/pets.test.ts` keeps their table equal to `src/web/Pet.tsx`'s. |
| The Space's pages | Drawn by the app from the Space's own routes, in a cover over the tabs with its own navigation, read each time a page opens and when it is pulled down (no timer). **Inbox**: the threads with the panel's filters, opening on New (unread, or asking for something and not done; a Space from before it refuses `filter=focus` and the page lists All instead and stops offering New); opening one marks it read and keeps it in the list while it is read; done, reopen, unread, read all; a thread's page turns its app to alerts only or back, and while any app is quiet a bell in the toolbar lists them with a way back (hidden on a Space without the setting). **Chat**: the agents, one entry per agent however many machines it runs on (src/web/agent-groups.ts: the local one stands for it, else the first peer that answers; screens pinned once per machine are merged), and one agent's conversation, opened on the machine last picked for it on this phone while that machine answers; with several machines a menu in the head switches between them, each keeping its own conversation, and one that is offline is shown greyed and nothing is sent to it: a turn is a run on the Space followed over its event stream (picked up again after a break, stopped with the stop button), earlier chats from the agent's sessions. Each turn goes with the model and permission picked in two pills over the composer (the Orders composer's pills): an agent that offers runtime choices lists them by runtime and tier, a choice whose CLI is not signed in or whose machine is offline greyed with the reason, a saved choice no longer offered marked not available, and picking another runtime starts a new conversation (the menu is closed while a turn runs); an older agent offers the shared Claude model. The picks are remembered on the phone per Space. A team member's permission is the team's (`GET|PUT /api/team`), with the Full warning, and a refusal without an approval to answer shows Grant and retry, which raises the permission and asks the agent to finish the step. A delegation the reply started opens over the chat as the Orders page draws it, followed while it works, with Stop; a delegation's result in the conversation is drawn folded. Opening the chat brings back the agent's run that is going or ended in the last half hour (`runs?recent=1800`), opening an earlier chat follows a turn running on it, and leaving it only detaches. While the page is open the watch stream (`GET /api/agents/watch`) brings turns started elsewhere on the conversation (an order's, a delegation's result, a background job's report, labelled Started by a background event) and the conversation's background jobs: a badge in the head with their list, and calls run in the background or Monitor rows that stay open until their job ends. The composer has the microphone when the Space can transcribe (`GET /api/voice`), as the Orders composer and search do. The page is drawn as the panel's chat on a phone: a translucent sheet over the Space's backdrop (a strong blur, and in dark mode a fill pulled toward near-black so the colours only faintly show; opaque under Reduce Transparency), the agent's picture, name and the state of the conversation (new session, in session, thinking) in the head with Stop, the earlier chats and a new conversation, the person's messages in a faint tint of the link colour, and the composer on the sheet under a hairline with a round Send. A reply is drawn as the panel draws it: no bubble, its text (with Markdown headings, lists, quotes, code and tables) and its tool calls in order, consecutive calls as quiet one-line rows that open to their input and output, each ended call's dot red for a failure and green for a success; an earlier chat restores those steps where the Space recorded them and opens folded: each run of two or more calls is one line (Ran commands / Called tools and the count) that opens to the calls, while a live turn keeps its calls in view. An action the tier does not cover arrives as an approval card (Allow / Deny), a question the agent asks as a card with its options and a field for an answer of one's own (or Skip), and a message written during a turn joins that turn (or waits as the next one when it cannot). What the agent's tools did shows as chat cards under the reply ([chat-cards.md](../../docs/chat-cards.md)), as the panel draws them: the app's icon and name, the card's title and Undo / Undo all / Undo the other N, its items in the card's style (rows, compact, gallery, agenda, stat; an unknown style, or one whose required field an item lacks, draws as rows), each item's current state read from the app every time the card is shown, an Undo per item on a card of several, and a tap on an item opening its link as an app page opens. Only the conversation's latest reply, followed live, can undo (the token stays in memory); an earlier chat's cards and a card the Space calls read-only show the current state only. A peer's agent uses the peer's routes. The model, rules and request bodies are `Core/ChatCards.swift`, state and undo `Live/ChatCardStore.swift`, the drawing `Views/ChatCardsView.swift`. Up to four pictures from the photo picker go with a message (re-encoded as JPEG when not PNG, JPEG, GIF or WebP within 5 MB). After a turn settles the catalogue is read again, so an app the agent installed appears. **Scheduled tasks**: by app, with schedule, triggers, last and next run, the last 20 runs with their output, and the model of a task that takes one; on a hub each peer's tasks follow under its name, their runs, model choices and model change going through `/api/peers/:peer/tasks`, a peer with an older core said so, one that does not answer with its error. **Model usage**: the four windows, totals, rows by app and tag and by model, lifetime figures with tokens by week, the last calls; the Space whose ledger it is is named, a model run on another machine reads `machine:model` (on one line, cut at the end), and on a hub the peers' calls are in too, with a note for each peer whose figures are stale or missing. **App usage**: windows and kinds, opens and time in use with a 30-day trend; a separate device section shows client type, persistent ID, foreground duration, visits and last use. Expand a device for application opens and foreground duration (unmeasured browser app time is labeled). Pull to refresh after a heartbeat; older Spaces show device availability separately. **App models**: the model each app's calls run on and the panel's override for the app or a tag; on a hub each peer's apps follow under its name, offered that peer's own choices and saved on that peer (`/api/peers/:peer/model/apps`, `PATCH /api/peers/:peer/apps/:app/model`), a peer with an older core said so, one that does not answer with its error. **Events and calls**: the recent events with their data and deliveries, and the catalogue of capabilities and events. **Apps and connections**: install a package file from the document picker (upgrade and trust-unsigned switches; the upload carries an idempotency key, and one not seen to finish is kept on the phone and checked until the Space says it ended), the installed packages with their process (Start, Stop after a confirmation, Restart), run mode, source, offline features, Restore previous version and Uninstall (both confirmed), packages other Spaces share, each connection with its switch, what it shares, its peer name, full trust (confirmed) and scopes, Remove connection (confirmed), and Add connection (to a hub, or a peer's, whose token is shown once). These change the Space, as the same controls on the panel do, as do a task's model, an app's model and the inbox marks. In every model menu (the default model, a task's, an app's) a choice whose CLI is not signed in, or whose machine is offline, is shown greyed with the reason and cannot be picked, and a saved choice the Space no longer offers stays, marked not available (src/web/model-choices.tsx). |
| App Store | The panel's Store (docs/app-catalog.md#the-app-store), drawn natively from `/api/app-catalog`: Discover, Installed and Updates with a search over every language's titles, descriptions and the publisher; a card per app (icon, recommended, publisher, release, downloads, what it needs, one button for its state); an app's details (description, screenshots, every change it can take: install with or without the source, update, update over changed source, from source, rebuild, uninstall; release, downloads, installed origin and source, publisher and key, needs, what only works online, licence, repository). The owner's yes is asked when the Space wants it (an untrusted publisher, source changed by hand) and the same request is sent again with it. Batch Install installs the ticked apps in Discover's order and stops at the first refusal; Update all goes on past one. While a change runs and a Store page is on show with the app in front, its step and bytes come from `/api/app-catalog/progress`. A change whose answer is lost (the app went to the background, the link dropped) is judged from the catalog once the Space no longer lists it in progress, so Update all never starts the next one over it. After a change the catalogue and the tile's updates badge (`/api/app-catalog/updates`, also every 5 minutes) are read again; an installed app is pinned to the first screen. A Space with no catalog app shows "Add your first apps" on the first screen until Not now (per Space, on the phone). Add App (a screen's actions): the way to the Store, a new app made by Studio (`POST /api/studio/apps`, then Space Assistant is asked to build it) or a link app (`POST /api/apps`). |
| Orders | The panel's command desk (docs/orders.md#the-command-desk-page-as-built), as a stack over the pages with a close button: Topics (New order, search, Needs you / Working / Today / Earlier with the earlier ones folded, unread marks kept per Space on the phone, running delegations under their topic, Open / Archived, the orders being sorted), Board (the team strip, the counts, Needs you / Working / Done (24 h) cards, Stop after a confirm) and Scheduled (say one and the Space proposes it, or the form with the presets and time zones of docs/time.md; run now, on or off, edit, delete). A topic is its lead's conversation, never blank: the restored messages with the orders added while a turn ran, the running turn followed (steps, tools, approvals and questions answered here, delegation steps opening the delegate's conversation, Stop), then the orders waiting or queued. The box has the To, Mode, Model, Effort and Permission pills, `/` commands and `@` members, Send that steers a running turn and Queue for the next, queued chips with Send now and remove, a screenshot, and a draft per topic. The panel's rail is a sheet: Agents, the topic's Orders (move to a new topic, send again, delete) and the Topic (lead, permission, rename, archive). Settings and the Team editor are the owner's; a refusal shows them read-only or leaves the team out. The list is read every 5 s while the desk is on screen and the app in front (`OrdersRules`, `OrdersSchedules` port src/web/orders-rules.ts and orders-schedule.ts). |
| Shortcuts | The panel's Shortcuts page (docs/shortcuts.md#user-experience): the actions that can run, with a search (titles, descriptions, keywords and translations); an action opens the same form and result card universal search uses, without running until asked; the recent runs (`/api/shortcuts/runs`, read every 2 seconds while one runs, else 15) with their state, what they were run with and when, each opening to its result card with Copy, Retry where it is safe, and the link to Tasks. |
| Remote Desktop | The screen of the Space's machine or of a peer that offers one (docs/desktop.md), drawn by the app as the panel's viewer draws it, feature for feature where a phone can. The home lists the machines (system, how they are reached, state, why one cannot be viewed and what to set there) and the recent sessions; a card's options set what a session there starts with (quality, pointer, view only), remembered per machine on the phone. A session asks the passphrase when the machine wants one (kept in memory only), takes a ticket and opens the socket; video is H.264 decoded by VideoToolbox and shown by an `AVSampleBufferDisplayLayer`, pictures are JPEG through ImageIO, each frame acknowledged once drawn, a keyframe asked for after a decode error. The picture owns the screen (portrait or landscape, kept awake) under a floating pill: the machine with its delay, Display (source: displays or a window of a Mac; scale; quality; video or pictures; connection info), the keyboard, Send keys (Ctrl+Alt+Del and the rest, paste the clipboard's text as typing, ⌘ as Ctrl), the pointer (touch or trackpad, view only, lock and disconnect) and Disconnect; it folds to a handle. Touch: pinch to zoom up to 6×, two fingers pan a zoomed picture or scroll; tap clicks, a long press right-clicks, a drag drags. Trackpad: a drawn cursor moved by the finger, tap clicks, two-finger tap right-clicks, two-finger drag scrolls. The keyboard sends keys as DOM codes (text without a key as `text`) with a row above it: Esc, Tab, sticky Ctrl, Alt, Shift and ⌘ or Super, arrows, Home, End, PgUp, PgDn, Del, F1–F12 and the combos; a hardware keyboard's keys go as they are. The host says something every second, so four seconds of silence dim the picture and say that it is not live, and eight end the connection. A dropped connection reconnects after 1, 2, 4, 8 and then every 15 seconds for as long as the session is on show, and at once when the network changed, unless the host said why it ended; a slow path falls back to pictures once. Leaving the page or the app ends the session (`bye`, then `DELETE` of the session). After the app was in the background the home offers the machine again, one tap away. The keyboard is a text input, so an input method composes on the phone (Pinyin, Kana): the Latin keys typed to compose stay there, and once the composition ends (a candidate picked, or the marked text accepted) its result goes once as `text` (`DesktopComposer` in `Core/DesktopInput.swift`). |
| Terminal | A shell on the Space's machine or on a peer that offers one, drawn by the app: SwiftTerm as the emulator over the routes the panel's page uses (docs/terminal.md), a ticket request and then a WebSocket with the session's cookies and the Space's origin. One tab per session, the machines with the ones that are off or down listed and disabled, the passphrase asked for when a machine wants one and kept in memory only, the recent sessions from the Space's audit rows. Sessions and their scrollback are kept while the app runs, so leaving the page does not end them; signing out or removing the Space does. The Space decides what runs; the phone sends keystrokes and the window size. Above the keyboard is the app's own key row in place of SwiftTerm's (`Views/TerminalKeyRow.swift` over `Core/TerminalKeys.swift`, the same table as the Android client and the panel, docs/terminal.md#keys-on-a-phone): Esc, Tab, ⇧Tab, Ctrl and Alt (sticky, also for the next letter typed), ^C, PgUp, PgDn, Home, End, ~ | / - and F1–F10 scroll; the arrows (held, they repeat) and hide-keyboard stay at the right. SwiftTerm's mouse-reporting switch is not on it. A paste goes out in frames of 64 KB, none ending inside a character; one of more than 8 MB is not sent, and a line over the terminal says so. A session is opened with `keep`, so a shell outlives its connection: five seconds of silence are asked about, ten end the connection, and the same shell is taken up again with what it missed ([docs/terminal.md](../../docs/terminal.md#taking-a-session-up-again)), after 0.3, 1, 2, 4, 8 and then every 15 seconds, and at once when the app is back in front or the network changed. Meanwhile a line over the terminal says that it reconnects, and what is typed is not sent. The key of each open session is on the phone (`Caches/…/terminals/<space>.json`, readable while it is unlocked; no output, no passphrase), so its shell is found again when iOS ended the app in the background; ending the session, signing out and removing the Space delete it. With an older Space, which keeps no shell, a lost connection is the session's end. |
| Web panel | The Space's web page over the tabs, opened by a sign-in and from Apps and connections: package installs, and whatever the app does not draw. The page leaves its own dock, edges, swipe and hint out there (by the `AISpaceMobile/` user agent; for a Space that does not do so yet, the app hides them with a style), since the Panel tab has the screens. A file the panel downloads (a theme export) goes to the share sheet, as on an app page. |
| Links in | `aispace://open?app=<id or name>`, `aispace://inbox`, `aispace://chat`, `aispace://settings`, `aispace://show`, the links the desktop client takes too. `inbox`, `chat` and `settings` open the native pages (a conversation or dashboard of the shell has none, and shows the app); a text in a chat link is added to the field after anything unsent there (a blank line between, as the panel and Quick Chat do), not sent. A link only shows something; it never sends a message or changes the Space. |
| Quick actions | The first four apps of the home screen of the Space on show appear on the app icon's long-press menu and open through the same links. Each carries its Space, so it opens that Space's app also when the app starts on another one. |

## The network

One `NWPathMonitor` watches the phone's network for the whole app (`Live/NetworkWatch.swift`; `NetworkRule` in `Core/Reconnect.swift` tells a change from iOS saying the same path again). When a network is back, or another one takes over (Wi-Fi to 5G, with no gap between), `AppModel.networkChanged`:

- loads every page that had failed, or was still on its way over the old network;
- tells each open page of the Space, as a DOM event: **`online` on `window`**. WebKit sends it by itself only after there was no network at all, so from one network to the next nothing would tell a page that its streams are dead. A page treats it as "look at your connections now" ([docs/panel.md](../../docs/panel.md)); it may come twice. Coming back to the app needs nothing of the kind: WebKit sends `visibilitychange`;
- has the open desktop session show that it lives, or reopens it;
- has every terminal look at its connection at once, or go back for its shell;
- reads the catalogue again when the Space could not be reached.

## A paired Space

A Space can be reached from any network through a relay ([docs/remote.md](../../docs/remote.md)); what lets this device in is a credential the owner's click on the computer gave it.

**Pairing** (`Views/PairingViews.swift`, `Live/PairingSession.swift`, `Core/Pairing.swift`). Add a Space › Scan the code opens the camera, which looks for QR codes and keeps no picture; the link can be pasted there, or typed as the address. Only `https://<host>/pair#<code>` is taken: that path exactly, no query, no user, a plain host name, a code of 32 to 64 base64url characters. Anything else is refused with a sentence. The app makes its own claim (33 bytes of the system's random source), hands the code in, shows the four digits and asks every 1.5 seconds whether Allow was clicked. Refused, expired, out of reach, a certificate that is not the Space's, and a host that pairs nobody each have their own words; out of reach goes on with the same code. Neither the code nor the claim is written to a log. The routes a paired device may read do not say the Space's name, so it is called "My computer" unless a name was typed.

**The credential** is the cookie `__Host-space_device`. It is taken from the answer only if it is for that host alone, secure and out of a script's reach, and is kept in the Space's own WebKit store, where the shell, the native requests, the terminal and the app pages find it. Removing the Space takes it away at once with everything else the store holds; the computer lists the device until it is removed there. When the computer does not know the device any more, the main screen asks for a new code in place of the sign-in: on a visit sent to `/pair`, and on a 401 with `auth: "unpaired"` to any request of the app or of a page. A page that is only looked at finds out within 30 seconds. Scanning again keeps the Space's place in the list.

**Over a network that swallows answers** ([docs/remote.md](../../docs/remote.md#a-phones-network)); all of this is for paired Spaces only:

| What | How |
| --- | --- |
| Pairing, native reads | Tries of 4 to 6 seconds without a byte, each on a new `URLSession`, since a session hands out its old connections. The last try of a read has 30 seconds. Writes are sent once (`Core/WeakNetwork.swift`, `Shared/SpaceAPI.swift`). |
| The shell's page | Six tries, about 45 seconds in all, each byte putting the end off (`PageTries`). From the second one on the screen says that it is connecting again and why. After that "Can't reach your computer", tried again as any failure is. |
| WebKit's old connections | WebKit keeps six to a host, and there is no way to close them but to use them. A hidden empty page of the Space sends six small requests at once and gives up those that bring nothing in 2.5 seconds, each with its connection (`Web/OldConnections.swift`). |
| Back in front, or another network | The page stays and is asked whether the Space answers it, while the app asks over a connection of its own. If only the app is answered, the page's requests are stopped, which lets go of their connections, and the page is told `online`, on which it opens its streams again. |
| What a page reads | A GET to its own address without an answer in 5, then 8 seconds is asked again (`WeakNetwork.script`, in the shell and the apps framed in it). |
| A page iOS ended | The shell as it was last seen stands there as a picture, under a line that says it is connecting again, until the new one has something to read. The picture is in memory only. |

Measured in the Simulator with a relay on this Mac, connections silenced while the app was behind: the page that is still there answered 2.5 seconds after the app came back (14.6 before the app let go of its connections), a page iOS had ended after 5.6. Five silent connections at launch: 8 seconds.

## Layout


```text
mobile/ios/
  project.yml            XcodeGen spec; AISpace.xcodeproj is generated from it (git-ignored)
  AISpace/
    AISpaceApp.swift     app, scene delegate (quick actions), aispace:// links
    AppModel.swift       saved Spaces, sessions, what is on show, link routing
    DebugLaunch.swift    launch switches of debug builds (screens without touching the device)
    Core/                Foundation only: catalogue decoding, search, the host list and navigation
                         rule, the shell's addresses and links (ShellAddress), what the app and its page tell each other, the apps lent the microphone, and leaving a page (ShellPage), screens and their store, widget blocks, the Space's settings and the
                         shapes of its pages (HubModels), the catalogue cache, quick actions, the
                         terminal's key row (TerminalKeys, the table Android and the panel share),
                         the remote desktop's protocol, H.264 access units, rules and input mapping
                         (DesktopProtocol, DesktopVideo, DesktopModels, DesktopInput), the App Store's
                         shapes and rules (AppStoreModels: tabs, buttons, requests, new apps, uninstall),
                         Shortcuts' (ShortcutsRules: the catalogue, runs, the model's reading), and
                         Orders' (OrdersModels, OrdersRules, OrdersSchedule: the desk's shapes and rules),
                         Settings' (GatewayModels: the gateway's shapes and rules; StatusModels: uptime,
                         mesh, runtimes, speech, service controls, peer reach; AccountModels; ThemePrefs:
                         the panel's theme file; PackageRules: package and connection management),
                         Pairing (the link, the claim, the answers) and WeakNetwork (ends and tries)
    Live/                CatalogueLoader (the Space's routes), SpaceFronts (shell or launcher), SettingsLoader, HubStores (one store
                         per page of the Space, and the chat), TerminalSession and TerminalStore (a shell's
                         ticket and socket, the open tabs), DesktopSession and DesktopStore (a remote
                         desktop session's socket and frames, the page's machines and choices),
                         AppStoreStore (the Store, its badge, the first-use card, Add App, a tile's
                         uninstall), ShortcutsStore (actions and recent runs), OrdersStore (the desk:
                         list, topics, delegations, composer, schedules, settings and team), RunFollow
                         (a running agent turn followed, shared with the chat), GatewayStore (the
                         gateway and its speech), StatusStore, AccountStore,
                         PairingSession (one phone's pairing),
                         DesktopDecoder (VideoToolbox and ImageIO), IconStore (icons, SVG drawing),
                         BackdropStore (a theme's artwork), ScreenAwake, paths
    Shared/              Foundation and WebKit code the app, the share extension and the tests compile:
                         connections and their store, SpaceCheck, SpaceAPI (with its cookie rules and
                         the device usage reporter), SpaceModels, the chat's stream, pictures and
                         Markdown, OmniboxRules, DesktopRules (inbox and `aispace://` links), PetRules,
                         NavigationPolicy, WebCookieSession, DeviceCredential
    Web/                 WebSession (WKWebView and its delegates), OldConnections (dead ones out of the way), WebContainer
    Views/               ShellView (the main screen) and SpacesSheet over it, Home (library, screens, screen bar and editor), tiles, widget cards and
                         their blocks, app page, panel, settings, the Space's pages (Hub*Views,
                         ChatView), the terminal (TerminalViews, TerminalSurface around SwiftTerm, and
                         TerminalKeyRow, the keys above the keyboard), the remote desktop
                         (DesktopViews, DesktopStage: the picture, its gestures and key row), the App Store
                         (StoreViews, with Add App and Uninstall), Shortcuts (ShortcutsViews), Orders
                         (OrdersViews, OrdersConversationViews, OrdersComposerView, OrdersPanelsViews),
                         connect, PairingViews (camera, digits, a new code), theme
    Resources/           the mark, the app icon, English and Chinese strings
  AISpaceTests/          swift-testing tests of Core/, Shared/ and the stores, against scripted answers
  ShareExtension/        the system share-sheet extension for saving images to capture targets
  WidgetExtension/       the Home Screen widget; what it shares with the app is in Core/, Live/ and Views/PhoneWidget*
  Config/                Signing.xcconfig (includes git-ignored Local.xcconfig for DEVELOPMENT_TEAM)
  scripts/               test.sh, TestMain.swift, build.sh (swiftc only), test-sim.sh (Xcode), swiftterm.sh, device.sh, icons.swift
```

`Shared/` holds the files that came from the native Mac client, which was removed on 2026-11-28 (the desktop client is now `desktop/electron/`, [docs/electron-desktop.md](../../docs/electron-desktop.md)). The phone adds its own rules on top of them (a host list instead of one origin, `Core/SpaceHosts.swift`). The share extension and the widget extension compile only part of them, listed in `project.yml`.

One dependency: [SwiftTerm](https://github.com/migueldeicaza/SwiftTerm) 1.20.0 (MIT), the terminal emulator of the Terminal page. `scripts/swiftterm.sh` clones it into `build/deps/SwiftTerm` at the pinned commit; `project.yml` compiles those sources as a static library target (`bun run ios:xcode` fetches first) and `build.sh` compiles them once with `swiftc` (about half a minute). It is not taken as a Swift package, because the package needs a build-tool plugin trusted and the Metal toolchain installed to compile a shader the app never uses (SwiftTerm draws with Core Graphics unless asked for Metal). Only `Views/TerminalSurface.swift` imports it. An iPhone release build grows from 6.1 MB to 9.0 MB with it (1.4 MB to 2.4 MB zipped; Xcode 27, arm64, unsigned).

The visual identity is the panel's: the mark is the ai-space logo, drawn from `docs/logo.svg` (`scripts/icons.swift`), and `Views/Theme.swift` carries the default "Aurora" tokens of `src/web/styles.css` (ground, the three glows, accent, radii, glass with a hairline). The launch screen is the mark on the Aurora ground (`UILaunchScreen` in `Info.plist`, `LaunchLogo` and `LaunchGround` in the asset catalog). While a Space is reached for the first time, Home shows the mark with its circles and leaf dipping in turn (`ConnectingMark`), still under Reduce Motion.

## Screenshots

A screenshot taken while the app is on screen can be kept in one of the Space's apps. iOS only says that one was taken (`userDidTakeScreenshotNotification`, after the fact, without the image), so the app offers it in a bar at the bottom, drawn in a window of its own above every page and cover; untouched, the bar goes after eight seconds. The bar has one button per place it can go: every app whose capability declares `capture: { kinds: [image] }` (Notes, Spark, Todo, …; `GET /api/capture`, docs/events.md#capture), the last one chosen standing out (more than three scroll sideways). On a tap the app asks for Photos read access (once), reads the newest screenshot taken around the notice, and shows it with a field for a line of words. It is sent to `POST /api/capture/image?to=<target>` (multipart `file`, `text`, `via: screenshot`, `id`), which hands it to that app as the operator, here or on a peer. A PNG or JPEG within the bus limit goes as it is; anything else is re-encoded as JPEG and scaled down until it fits. The `id` stays the same for every retry, so a lost answer cannot make two ideas. The bar then names what was kept (the target's `label`, such as "Spark #12") and opens its page.

When Photos access is refused or limited, or the screenshot is not in the library yet, the app opens the photo picker on screenshots instead. The offer appears only when `GET /api/capture` says the Space has a capture target (asked again each time the app comes to the foreground). Screenshots taken in other apps are not seen: that needs a share extension and a client session of the Space's own (see the end of this file).

## Build and run

### With the Command Line Tools only

```bash
bun run ios:test     # build and run AISpaceTests on the Mac
bun run ios:build    # mobile/ios/build/AISpace.app, a Mac Catalyst build, ad-hoc signed
open mobile/ios/build/AISpace.app
```

The Catalyst build is the same Swift, UIKit, SwiftUI and WebKit code as the iPhone build, compiled against the iOS frameworks that the macOS SDK carries, in a phone-sized window. It is how the screens below were checked. It is not a product: it drops the `aispace://` registration so it cannot take the desktop client's links. Its web views have no microphone or camera: WebKit leaves `navigator.mediaDevices`, `MediaStream`, `MediaRecorder` and `RTCPeerConnection` out of a Mac Catalyst app's pages (checked on a secure page, also with WebKit's own switches on), so a page's voice input reports that the browser cannot record. That is this build only; the iPhone build declares the usage strings and answers the capture prompt for the Space's pages, and has yet to be tried on a device.

Two rules keep the sources compiling without Xcode: no `@State` (the macOS 27 Command Line Tools declare it as a macro whose plugin only Xcode ships; view state lives in small `ObservableObject`s), and `.strings` tables instead of a String Catalog.

### With Xcode (required for the Simulator and a device)

```bash
bun run ios:xcode    # generate AISpace.xcodeproj (git-ignored): after a clone, after adding or moving files
bun run ios:test:sim # the whole AISpaceTests suite in the iOS Simulator (scripts/test-sim.sh)
xcodebuild -project mobile/ios/AISpace.xcodeproj -scheme AISpace \
  -destination 'platform=iOS Simulator,name=iPhone 16' build test
xcrun simctl boot 'iPhone 16'
xcrun simctl install booted <DerivedData>/Build/Products/Debug-iphonesimulator/AISpace.app
xcrun simctl launch booted dev.ai-space.ios
```

`bun run ios:test:sim` is the only command that runs the tests behind `#if canImport(UIKit)` (web sessions and the cookie store, the icon cache, app tabs, the share editor's shared Keychain): `ios:test` builds on the Mac without UIKit and skips them. It takes the first available iPhone simulator (`IOS_SIMULATOR=<name or UDID>` picks another), fetches SwiftTerm like `ios:xcode`, and passes extra arguments to `xcodebuild`, such as `-only-testing:AISpaceTests/WebCookieSessionTests`. It needs Xcode and is not part of `bun run check` or CI.

The Simulator build and launch were checked with Xcode 27 and the iOS 27 runtime. On a Mac whose default developer directory is the Command Line Tools, prefix Xcode commands with `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`. A Space on the same Mac is reachable from the Simulator at `http://127.0.0.1:8700`.

### On an iPhone

```bash
bun run ios:device   # build, renew the development profile, install over the copy on the phone, launch
```

`scripts/device.sh` builds the Debug configuration for the first paired iPhone (`AISPACE_DEVICE=<udid>` picks another) with automatic signing for the first team signed in to Xcode (`AISPACE_TEAM` overrides it; the repository carries no team), lets `xcodebuild` create or renew the profiles (`-allowProvisioningUpdates`), and installs with `devicectl` over the app already there. The bundle id and team stay the same, so the app keeps its saved Spaces, sign-ins and screens; deleting the app first is never needed.

A free (Personal Team) profile lasts 7 days, after which iOS refuses to open the app. Xcode keeps using its cached profile until it has expired, so the script removes the cached profiles of the app, the share extension and the widget extension once they are a day old, and the build fetches new ones. Every install then leaves close to 7 days, the longest the phone can be away from the Mac. Run daily, it keeps the app working without a reinstall by hand. A LaunchAgent does that (`AISPACE_NO_LAUNCH=1` installs without opening the app):

```xml
<!-- ~/Library/LaunchAgents/dev.ai-space.ios-resign.plist; load with
     launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.ai-space.ios-resign.plist -->
<plist version="1.0"><dict>
  <key>Label</key><string>dev.ai-space.ios-resign</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>/path/to/ai-space/mobile/ios/scripts/device.sh</string></array>
  <key>EnvironmentVariables</key><dict><key>AISPACE_NO_LAUNCH</key><string>1</string></dict>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>12</integer><key>Minute</key><integer>30</integer></dict>
  <key>StandardOutPath</key><string>/tmp/ai-space-ios-resign.log</string>
  <key>StandardErrorPath</key><string>/tmp/ai-space-ios-resign.log</string>
</dict></plist>
```

The phone has to be reachable when it runs: by cable, or over Wi-Fi once Xcode's Devices window has "Connect via network" on. A Mac asleep at that time runs it on waking. When a profile has already expired, iOS may withdraw its trust of the developer; trust it again in Settings > General > VPN & Device Management. A paid Apple Developer Program team signs for a year instead of 7 days.

Checked on 2026-11-03 with Xcode 27 on an iPhone 15 Pro: a Personal Team profile that had expired was renewed from the command line, the app was installed over the old copy, and the LaunchAgent ran the script with exit code 0.

A debug build reads launch switches from its environment, so screens can be reached and captured without touching the device (`SIMCTL_CHILD_AISPACE_TAB=panel xcrun simctl launch …`, or `open --env` for the Catalyst build). `AISpace/DebugLaunch.swift` lists them: connect to a Space, pick a tab, set the search text, open one of the Space's pages or a section of Settings, send a chat message or open an earlier chat, open an `aispace://` link, write a PNG of the window and quit. None of it exists in a release build.

## Authentication

What the real access path is (docs/ingress.md, docs/router.md, docs/cloudflare.md, docs/panel.md#trust-boundary, `src/space/auth/caller.ts`):

- ai-space binds loopback. The outside reaches it through a Cloudflare Tunnel, and **Cloudflare Access is the login**: one Access application on the panel's hostname and one on `*.<domain>` for the apps, each with a 24 hour session, allowing the owner's e-mail.
- The panel's routes carry no bearer token. They rely on the access layer or ai-space's built-in sign-in (`SPACE_AUTH=builtin`), and refuse a write when it comes from another site's page (`guardBrowserWrites`). The operator token (`SPACE_API_TOKEN`) is for machine-side routes and must never be in a client. There is no separate mobile token exchange or refresh flow in ai-space itself.

What the app does about it:

- **Each saved Space has its own WebKit data store** (`WKWebsiteDataStore(forIdentifier:)`), apart from Safari and from every other Space. The panel tab, every app page and the native catalogue calls use it: the native calls read the store's cookies for each request (`SpaceAPI`), so one sign-in in the web view serves all three. On a cold launch, `WebCookieSession` first loads a local blank page to initialize the persistent profile, then releases the waiting native requests. Reading the cookie store before that initialization can return an empty jar even when valid cookies are on disk. This does not contact the identity provider or extend any cookie expiry. Nothing is copied out of Safari.
- **Sign-in happens in the web view.** A request that is redirected, or answered 401 or 403, means "sign in", except a 403 in the Space's own words (`{ "error": … }`), which is a refusal; back in front, the app finds out with one request (`GET /api/panel/layout`) before it reads the catalogue. Then: Home shows a card, the Sign In button opens the web panel over the tabs, the access layer's pages load there (a bar names the host you are on), and when the panel is back and answers `GET /api/panel/layout` as ai-space does, the catalogue loads and the web panel closes. An app on its own hostname goes through the same redirect inside its page; with Access the team-domain cookie makes that silent.
- **`ASWebAuthenticationSession` is deliberately not used.** It shares cookies with Safari, not with the app's web views, so a sign-in there would not reach the pages the app shows. Access has no token exchange a native client could use instead without a service token, which would be a long-lived secret on the phone.
- **No password or operator token is stored by the app.** WebKit owns each Space's login. The cookies an extension's own routes are sent are also copied into a device-only shared Keychain group, isolated by saved Space ID and origin: one entry for the Share Extension (`/api/capture/image`), one for the Home Screen widget (`/api/widgets` and the actions below it). They are never written to the App Group files. Sign-out and removal clear the shared session, and in-flight cookie reads cannot restore it.
- **Sign Out** (Settings) clears that Space's website data (cookies, storage, caches), the saved catalogue, local icon cache and the open pages. Removing a Space also deletes its data store. A catalogue request still on its way when either happens is dropped when it answers.
- **Expiry** shows as the same sign-in card, with the last catalogue still on show; the app never retries a write on its own.
- **A write names its origin.** The two routes that set a model (`PATCH /api/panel/tasks/:id/model`, `/api/panel/apps/:app/model`) take a write from the panel's own origin only, so no other site's page can make one with the operator's cookie. `SpaceAPI` sends `Origin: <the Space>` on every request with a body: the app is a client of that origin holding its session, not a page of another site. The server rule is unchanged.

Confirmed on this machine against a stand-in access layer (redirect to a login on another origin, a callback that sets a cookie): the sign-in-needed state, the redirect staying in the view, the native calls succeeding with the web view's cookie right after, sign-out returning to sign-in-needed.

To confirm on a real iPhone, in this order:

1. The Access login completes inside `WKWebView`. One-time PIN by e-mail should; **Google as identity provider refuses embedded web views** (`disallowed_useragent`), and then the choice is another login method on the Access policy or a platform-side client session (below).
2. The `CF_Authorization` cookie is readable from the store by the native calls (it is `HttpOnly`, which the cookie store API does return).
3. Force-quit and reopen the app while the Access session is valid: Home loads without a login prompt. Repeat after backgrounding. Sign Out must still require a new login; another saved Space must remain isolated.
4. An app on `*.<domain>` opens without a second prompt.
5. The panel's chat stream (SSE) and terminal (WebSocket) hold through the tunnel on cellular, and what happens to them when the app is backgrounded.
6. The 24 hour session: a daily sign-in on a phone is tiresome. Access's session length is the owner's setting, not the app's.

## The host list

`Core/SpaceHosts.swift` decides what loads in the app: the panel's origin, the page origin of every app that runs a service on the Space or on a peer, and, when the Space routes hostnames itself (`GET /api/router` names its domain), every HTTPS host under that domain. A paired Space has its own origin and the names exactly one label below it on the same port, whatever its catalogue says: every other Space on the relay is a neighbour under the same domain. `MobileNavigation` applies `Shared/NavigationPolicy.swift` with that list:

- a page on the list loads; a new window for one loads in the same view;
- a link tapped on a Space page to any other site goes to Safari, and so does a link app's page (documentation, a repository elsewhere), where your own logins for that site are;
- a redirect off the list that nobody tapped stays in the view: that is the access layer's sign-in, and it has to finish in the Space's session;
- other schemes (`mailto:`, `tel:`) leave only on a tap; frames are left alone.

Camera and microphone prompts are offered to pages on the list only, with one exception. An app of a connected Space is at that Space's own domain, on no list of this one's. Its origin is lent the microphone (not the camera) and its own downloads, and nothing else, when the shell's own page asked this Space for the app's entry in a frame and the answer was a redirect to a ticket on that app's host over HTTPS (`LentOrigins`); a frame that goes to such an address by itself, or a page of another site that sends one there, is not taken. It holds for the page on show. The same app in a tab of its own is not lent anything. Web content has no bridge. A page of a paired Space can say one thing to the app, that it was answered 401, on which the app asks the Space itself.

## What has been checked

On macOS 27, Command Line Tools 27.0, Swift 6.4 (language mode 5), against a scratch Space run from source with a scratch workspace, a second scratch Space as its peer and three stand-in apps:

- `scripts/test.sh` (earlier check on 2026-10-13; see later validation logs below, e.g. 97 Foundation tests on 2026-10-17): 60 tests in 12 suites passed (the shapes of the Space's pages: tasks and their states, model and app usage, app models, events, packages, inbox, chat routes and figures; the Space's services, backups and default model, catalogue decoding and tolerance, reach states, languages, search, host list, navigation rule, screens and their store, widget blocks and number formats, cache, quick actions and the Space they carry, icon sources, and the catalogue loader with answers held back: signing out during a refresh, online to offline and back).
- `scripts/build.sh`: debug and release Catalyst builds, no warnings.
- Run as a Catalyst app, with window captures read back: first launch; Home with the screens copied from the panel, the library, a second screen, widget state cards (gauge, bar trend, metric with its change), health dots, an SVG avatar; the Panel tab with the screens; Settings with a Space's peers, services and backups; the theme presets in light and dark; each of the Space's pages against a live Space (inbox, agents, tasks, model usage, app usage, events, apps and connections), and one chat turn sent and streamed back; the web panel over the tabs without the page's dock; Chinese titles and Chinese search; an app page; the panel tab; settings in Chinese; sign-in needed, signing in, signed in, signed out; an address that is not ai-space; an unreachable Space with and without a last catalogue; a peer going offline.
- By log, with scripted clicks in the page: a link inside the app stays and enables Back; a link and a new window to another site are handed to the browser; a new window to another app of the Space loads in the view; a script redirect off the Space is treated as a sign-in; `aispace://open` finds an app by id and by bare name, and sends a link app to the browser.
- The terminal, against the scratch Space and its peer with `SPACE_TERMINAL_ENABLED=1`, as the Catalyst app and in the iPhone 17 Simulator, with window captures read back: the page with its machines and recent sessions; a shell on the Space's machine and one on the peer through the hub (the audit row lands on the peer), typed into by the launch switch; colours in light and dark; a session silent for 80 seconds still open; the window size the shell reports matching the view, above the keyboard on the phone. Not checked: the passphrase prompt and the tab and machine menus as taps, the keyboard's accessory row, a session through Cloudflare Access (the socket carries the session's cookie and the Space's origin, which the routes need; whether Access lets the upgrade through on that cookie has to be tried on a real Space), and what the phone does to a session in the background.
- Remote Desktop, in the iPhone 18 Pro Simulator against a scratch Server (temporary HOME and workspace) with a desktop host in front of it running the real desktop service and the macOS helper's `--test-pattern`, with screenshots read back: the home with the machine and its state; a video session decoded by VideoToolbox (1920×1080, avc1.42C028, the connection info line); a pictures-only host drawn from JPEG; the trackpad cursor; the keyboard with its key row; the app sent to the background ending the session with `closed` on the host. Not checked live: taps, drags, pinches and keys reaching a machine (the messages are covered by the tests), the passphrase prompt, a peer or the hub, a Linux host, a window source, landscape, a real screen.
- App Store and Shortcuts, in the iPhone 18 Pro Simulator against a scratch Server (temporary HOME and workspace, `control-space up`) reading the real catalogue (24 apps), in English and Chinese, light and dark, with screenshots read back: the tiles with the Space's icons; the first-use card; Discover, Installed, Batch Install with its bar; `clock` installed from its details through the launch switch (the catalogue read again, Open, the tile pinned), then uninstalled from its tile's sheet (the apps route refused it as a package app, the package route removed it); Add App; Shortcuts with the calculator's form and a finished run's card. Not checked live: the trust and changed-source questions (the catalogue's publisher was trusted), an update and Update all (nothing was out of date), the badge above 0, the download progress line (the install took under 3 seconds), making an app with Studio and a link app, universal search's model row (the scratch Space has no model; it answered `failed`, shown as nothing), Retry on a run. Those are covered by the stores' tests against scripted answers.
- Orders, in the iPhone 18 Pro Simulator against a scratch Server (temporary HOME and workspace, `control-space up`) with a researcher added through `/api/team` and topics, orders, delegations and schedules written into its database, in English and Chinese, light and dark, with screenshots read back: the topic list with its groups and a running delegation, a topic opened by the launch switch (its title bar, the queued chip, the waiting orders, the fallback when the conversation is not on the machine), the rail sheet, a finished delegation's brief and result, the board, Scheduled with its list and a proposal the scratch Space could not read (no model: the form came up filled), Settings with the team, New order with the `/` menu, and `aispace://open?app=orders`. Not checked live: a sent order, steering, queueing for real, approvals and questions, Stop, and the delegate's live conversation (the scratch Space has no signed-in runtime, so no turn runs); the actions on the rail, schedules and team were not tapped in the Simulator. Those are covered by the store's tests against scripted answers.
- Settings parity (2026-12-08), against a scratch Server (`control-space up`: temporary HOME and workspace, external sign-in): through the client's own stores, a gateway provider added with a fake key (its key never returned by `GET /api/model/gateway`), the basic tier set and cleared, the provider removed with its key; a connection added (its token shown once), renamed, given a scope, turned off and removed; Status, Account, Tasks and Packages read; a theme file exported and imported back equal. In the iPhone 18 Pro Simulator, with screenshots read back: Gateway (English light, Chinese dark), Status with uptime, mesh and runtimes (English light), Packages (Chinese dark), Appearance (Chinese light), Account and General (English dark). Not checked live: changing the password and sessions (the scratch Server signs in externally, so the section is hidden as it should be), installing, rolling back or removing a package (no package file), a service control (no supervised unit), peers' tasks (no peer), the share sheet and document picker, and any tap in the Simulator (no tap tool): those are covered by the tests against scripted answers.

- The shell as the main screen (2026-12-25), against a scratch Server (`control-space up`) with one app: the UIKit suite in the iPhone 18 Pro Simulator (links, tabs, `window.open`, the older Space), the start page there, and as the Catalyst app with captures read back the start page, an inbox link, an app tab from a new window, the Spaces sheet in English and Chinese, the native Terminal from its link, an unreachable Space, and a Space answering 404, which kept the launcher. The page at phone sizes, upright and on its side, was read in Chrome with this app's user agent and safe areas.
- A paired Space (2026-12-29), in the iPhone 17 and iPad mini Simulators (iOS 27) against a scratch Server (`control-space up`) with remote access on, through a relay on this Mac behind a proxy that swallows answers, with screenshots read back in English and Chinese, light and dark. **Verified:** pairing by a pasted link, Allow, the shell; a new launch without a new code; pairing while the network swallows answers, before and after Allow; refused, used and unreachable codes, and links that are none; silent connections at launch, all of them silent while the app is behind, everything silent for ten seconds after it is back, connections that each went silent after their first 4 KB, a page process that ended, a relay that refuses; an app page at its own host; a shell in the terminal, which went back to its shell after 20 seconds of silence; the device removed on the computer and paired again; the Space removed, with its cookie gone from the store; no code or cookie in the system log. `ios:test:sim` on the iPhone (610 tests), among them pages of a stand-in Space whose connections go silent. **Not verified:** the camera (the Simulator has none: the permission question, reading a code off a screen, the picture's direction on an iPad), a real phone, a real mobile network, `relay.ai-space.me`, iOS suspending the app for long, the share sheet of a paired Space, an app page's own streams over a dead connection.
- The app over a connection that comes and goes (2026-12-28): `ios:test:sim` on the iPhone 17 Simulator, and the Catalyst app against a scratch Server (`control-space up --env SPACE_TERMINAL_ENABLED=1`) behind a proxy that cuts, swallows or answers 502, with captures read back in English and Chinese: a 502 to the check over a page that stays; the Space away at launch and back; no network (`AISPACE_NETWORK_FILE`); a page that takes long; a counting command in the terminal over a cut connection, a silent one, a process standing still for 20 seconds and a new launch, with no number missing. The remote desktop against a stand-in host: silence, and a cut of 35 seconds. Not checked: a real phone, a real handover from Wi-Fi to the mobile network, iOS suspending the app, a Space through a hub or an access layer.
- The shell in the iPhone 18 Pro Simulator (iOS 27, Chinese) on 2026-12-25: the start page, the rail as a drawer, the Spaces sheet, a conversation with the keyboard up (the message box stands above it; in landscape the keyboard covers its send button), and an app in its own tab. Over plain http an app cannot be framed, since WebKit drops its secure cookie, so the shell offers the tab at once. Not seen yet: an app framed over https, a real sign-in, dictation.
- The shell's height as the keyboard comes and goes, in the iPhone 18 Pro Simulator (iOS 27) on 2026-12-27, with the page's `innerHeight` read out: the shell's web view has no bar over the keyboard (`ShellWebView`), so closing the keyboard takes the page from 546 straight to its whole 874 pt; with the bar it stood at 806 for about half a second, an empty band under the page. A tap beside the message box closes the keyboard. Not seen on a real iPhone yet.

Not checked on a screen (2027-01-01, compiled and its rules tested only): the bar over the Space's own sign-in card, the ground kept between launches, the microphone of a framed app of a connected Space and a download from one, `data-client-mic` and the way to iOS Settings, the screen kept on while the shell listens, the question before a tab closes, the line over the terminal after a paste too long. In WebKit on macOS 27 a page outside the app showed what these rest on: which frame a redirect to a ticket is counted to, which frame a microphone question names, `beforeunload` asked by a script, and a wake lock refused without a tap.

Not checked for the shell on a screen: the software keyboard over the message box, rotation, the back swipe, the status bar's colour, the microphone prompt and the reload after a web process ends. An app framed in the shell cannot be seen here either: its session's cookie is `Secure`, and WebKit does not keep one from plain HTTP on loopback. It needs a Space on HTTPS.

Not checked on a screen: the swipe between the pages, the long press on a screen and the menus it and the tiles bring up, and the sheet that rearranges a screen (gestures cannot be scripted, and what is presented over the window is not in the captures the debug build writes); their rules are tested, their drawing and feel are not.

Not checked on the Space's pages, because a gesture cannot be scripted here: the pages one level in (a task with its runs, an event with its deliveries, an inbox thread, the capabilities list) and the controls that change the Space as taps (the app-model request itself was sent by hand with and without `Origin`, and undone; the inbox marks, a task's model and a connection's switches were not exercised).

Device check on 2026-10-13: the Debug `xcodebuild` build, automatic development signing, installation and launch on an iPhone 15 Pro running iOS 26.6.1 passed with Xcode 27. First launch required trusting the development profile in the phone's Settings. The Foundation-only test command also passed all 60 tests.

Not checked on a device: the tests under Xcode, the asset-catalog app icon's appearance, safe areas and the tab bar on a real iPhone layout, the software keyboard over a page, the photo picker and camera for file inputs, downloads into the share sheet, home-screen quick actions, `aispace://` from another app, memory-pressure reloads, VoiceOver and Dynamic Type, and everything listed under Authentication. Simulator checks are recorded below; they do not replace device validation.

Cold-start session check on 2026-10-13: an iPhone 15 Pro returned zero cookies before profile initialization, producing login redirects despite valid cookies on disk. With initialization awaited, the same saved profile returned its cookies and the catalogue loaded with HTTP 200 without signing in again. The Xcode Simulator suite passed 62 tests, including concurrent cookie reads, reopening a profile, profile isolation and clearing the session on sign-out.

### Icon cache

`IconStore` keeps decoded images in memory and PNGs under the app's Caches directory, separated by saved Space. File keys hash the Space origin and icon URL. Cached images appear immediately after relaunch; after 24 hours, a requested icon refreshes in the background while its previous image stays visible. A failed refresh retains that image and retries after the catalogue is refreshed. An icon URL change loads a new entry. iOS may reclaim these cache files when space is needed.

Sign Out and removing a Space clear its icon cache. A download already in flight cannot write it back after clearing. Simulator regression tests cover reopening the cache without downloading, stale refresh success and failure, origin isolation and clearing during a pending request.

### SVG rendering regression

SVG icons and rendered theme backdrops keep their rendering web views at full opacity behind the app's content. Lowering a rendering view's alpha also fades its snapshot, making cached icons look empty. `SVGRasterizerTests` runs under Xcode on iOS and checks the resulting bitmap's color and opacity; the Foundation-only command does not run this WebKit test.

Icon completions notify only the views displaying that icon, rather than invalidating the catalogue,
all tiles, and Settings. Missing disk entries are checked once per store lifetime; repeated reads share
an in-flight request. Cache invalidation still clears visible icons on sign-out. For device scrolling
checks, use a Release build so Swift compiler optimizations are enabled; Simulator screenshots and
unit tests do not establish real-device frame rates.

Catalogue refresh decodes widget data off the main actor and queues cache encoding/writes on a
serial background queue. Sign-out drains queued writes before removing the cache. Unchanged
status flags do not notify the launcher again, and the refresh guard is not view-observed.

### Scrolling

What made Home and the screens stutter on a device was what a widget card holds, not how many cards there are. Two rules follow:

- A chart is one shape per colour (`Spark`, `ProgressBar`), never a view per bar or point.
- The library's titles, grids and cards are rows of the page's one lazy stack, so a card is made when it is scrolled to. The pager's row is not lazy: a lazy one builds the page being swiped to in the middle of the swipe.

`AISPACE_SCROLL_BENCH=<seconds>` in a debug build scrolls the page on show up and down and then swipes through the pages, and logs the frames the main thread delivered late; run it under Instruments' Animation Hitches for the render server's side. Measure on a device with compiler optimizations on (`-configuration Release SWIFT_ACTIVE_COMPILATION_CONDITIONS=DEBUG` keeps the launch switches).

A card's shadow is a picture of its own behind the glass (`GlassShadow`), not `.shadow` on the card: cast by the whole card it makes the render server draw the card's texts and charts again off screen on every frame, and cast by the material fill alone it stops the material blurring what is behind it.

The measurements, the causes and what is still open are in [docs/dev/ios-scroll-performance.md](../../docs/dev/ios-scroll-performance.md).

### Safe-area regression checks

The launcher measures each page inside the system safe area and lets scrolling content draw behind the frosted status area. One shared backdrop extends behind the status bar, Home search area, Panel and Settings. A single stationary glass layer covers only the status safe area, outside the horizontal pager; it does not overlap the search capsule or move with adjacent pages. Search uses untinted regular glass to diffuse moving labels instead of magnifying them through clear glass. The search field and initial content positions respect the safe area; Home has no peer-status strip. There is no bottom dock or reserved dock space; horizontal swipes switch Home and Panel screens (Settings opens from its `builtin:settings` tile as a full-screen cover). Insets come from the current view, not a device model or a fixed notch height.

After changing the launcher layout, run these visual regression checks:

- Home: the search field stays below the status bar, including while scrolling and pulling to refresh. The area around it uses the panel backdrop, with no solid header band or peer-status strip.
- Panel: the first row starts below the cutout, and scrolling continues behind the frosted status area.
- Settings (from its tile): the panel's sections in its order below a Settings title (General, Appearance, Models, Gateway, Automation, Feedback, Usage, Status, Packages, Account); each opens its page of glass cards, whose last row can scroll above the home indicator. Home has no separate title bar. Space switching and adding a Space are in Settings → Account.
- Swipe across Home and every Panel screen; no bottom navigation obscures the last row. Watch the upper-left edge of Search while swiping and scrolling: no neighboring header glass should cross it or flash.
- Home, Panel and Settings share the Space's backdrop in each theme; Settings draws its cards on it as the screens draw theirs.
- Rotate both ways on a notch or Dynamic Island phone: initial content stays clear of the side cutout, and swiping still lands on a full page. Repeat in light and dark appearance.

Checked on 2026-10-13: Xcode 27 Simulator build and portrait screenshots of Home, Panel and Settings on iPhone 18 Pro / iOS 27, using an unreachable local Space to exercise its status card. The Foundation-only suite passed all 60 tests. Gesture, rotation and real-device checks of this change remain pending. The older iOS 18.4 Simulator could not launch this Xcode 27 build because its runtime lacks `libswiftWebKit.dylib`.

## What the platform could offer every client

No server change was made or needed for this version; the app reads `GET /api/apps`, `/api/agents`, `/api/widgets`, `/api/peers`, `/api/panel/layout`, `/api/router`, the icon routes and the routes the panel's own windows read (`/api/inbox`, `/api/tasks`, `/api/model/usage`, `/api/model/calls`, `/api/usage`, `/api/model/apps`, `/api/events`, `/api/capabilities`, `/api/panel/package-catalogue`, `/api/panel/connections`, the agents' chat routes) as they are. Things a phone runs into that are not a phone's business to solve alone:

- **A client session with background refresh**, alongside built-in sign-in (`SPACE_AUTH=builtin`) and access-layer cookies: a dedicated per-device token would support background notifications and replace sharing web cookies with the Share Extension, and serve the desktop client and any other client the same way.
- **Push notifications** as a `notify` transport (APNs), next to the chat channels, with the inbox thread as the payload's target.
- **Links into the panel**: an address that opens the package settings, so a client can hand over to the web panel at the right place. Today that row opens the panel's first screen.
- **A service identity route**: `GET /api/space` now exists for identifying ai-space, while authenticated session readiness still checks `GET /api/panel/layout`.
- **A layout per device, kept by the Space**: the panel's screens follow the workspace (`PUT /api/panel/layout { screens }`) and are one layout for every browser. The phone copies them once and then keeps its own on the phone, by decision: devices are laid out differently. A named layout per client in the Space would let a phone's layout survive a reinstall.
- **A bitmap variant of the icon routes** would spare each native client an SVG renderer; the phone draws SVG itself for now.

## Phases

1. **This version**: connect, sign in through the web view, native launcher with search, screens of its own and honest states, app pages, the Space's pages (inbox, chat, tasks, usage, app models, events, packages, the terminal), the web panel, `aispace://` links and quick actions.
2. **On a device**: the Xcode build, the checks listed above, then TestFlight for the owner's own phone.
3. **Notifications** once the platform has a client session and a push transport.
4. **System image sharing**: implemented through the Share Extension and app-declared capture targets (see below). Other shared content types and quick add remain future work.
5. **Widgets and App Intents** on the home screen and in Shortcuts, from the Space's own widgets.

A note for distribution: an app that is mostly web views risks App Store guideline 4.2. The native launcher, search, screens, links and quick actions are the start of an answer; a personal build through TestFlight or direct install does not face that review at all.

### App browser checks

The expanded browser menu and the floating button, resting at the bottom right and against the
left edge with the menu below it, were visually checked on iPhone 16 Pro (iOS 27) against News Radar.
Dragging the button was not: gestures cannot be scripted, so only its placement rules are tested. The iOS tests cover retained WebView identity and form state after reopening, tab switching,
closing and recreating a tab, Space isolation, sign-out/removal cleanup, gesture thresholds, and where the floating button rests and its menu opens.
On a phone, open two apps and use More to switch between their tabs. Return to Space from the menu and reopen
an app, then verify its scroll position and draft text remain. Swipe up to hide the
button and down to reveal it, also inside nested scrolling lists. Drag the button to each edge,
flick it across, and reopen the app to see it where it was left. Check the expanded menu,
landscape, keyboard, VoiceOver, and Reduce Motion. WebKit may reload a page under memory pressure;
retaining a tab does not prevent iOS from reclaiming its web content process.

App-page safe areas use WebKit's observed `underPageBackgroundColor`, derived from the
page's HTML/body backgrounds. They follow CSS theme changes and navigation without changing
`prefers-color-scheme`, injecting JavaScript, or moving content into the system safe areas.
The Space launcher keeps its own theme. Background tests cover light and dark CSS changes,
transparent bodies over an HTML background, and navigation to a differently colored page.

The Home search field dismisses its keyboard on submit, a tap in the catalogue, a scroll,
or leaving Home/opening another page. Dismissing does not clear the query; the Clear button
keeps the field available for continued typing. Check these gestures with both matching
results and an empty result list on a phone.

For a repeatable scrolled layout screenshot, launch a debug build with `AISPACE_SCROLL_Y=500`.

The status-bar safe area uses noninteractive, untinted clear glass on iOS 26 and later, with
an ultra-thin material fallback on older systems. It has no additional background fill.
The bottom dock has been removed; pages remain accessible by horizontal swiping.

The launcher header fades its clear blur through the search region, with no hard horizontal
edge at the status bar. Search uses an untinted regular glass capsule on iOS 26+. The idle search hint is centered; focusing it reveals the editable field, with the
existing query, Clear action, and keyboard-dismissal behavior preserved.


## Home Screen widgets

Touch and hold the Home Screen → **Edit** → **Add Widget** → **ai-space**, in small, medium or large. Which
widget it shows is its one setting (touch and hold it → **Edit Widget**): every widget of `kind: items` of every
saved Space, under the Space's name. The shell leads there from a widget's card: on its page `<html>` carries
`data-client-widgets="1"`, and `aispace://widget?id=<widget id>` opens a sheet with the widget as it will look in
each size, the steps, and whether it is placed already. iOS lets no app place a widget itself. One that is added
after that starts with the sheet's widget. iOS does not write that into the place but asks for it each time it draws,
so what places start with stays the same for as long as one shows it (`PhoneWidgetStore.start`); a further one starts
with it too, and the steps end with how to pick.

**What it shows.** The first view of `views`, else `blocks`, else `items`
([app-spec.md#widgets](../../docs/app-spec.md#widgets)). Small has the first block, medium rows beside it, large rows
below it, as many as there is room for; where all lines are of one weight (states, checks, list entries) they stand as
rows in every size, small too. Fewer are drawn where they do not fit at the reader's text size, and "+2" says how many
are missing. A value the app could not obtain reads "No data". The card's own controls (`input`, and a `button` of the
card) are in the app only.

**When it is read.** A widget asks iOS for a turn every 30 minutes, which iOS grants as it sees fit, and is drawn
again after a touch on it, when the app has read its catalogue, when the app is left, and on signing in or out.
There is no push. One `GET /api/widgets` serves all placed widgets of a Space, and an answer younger than five
minutes, the app's own included, is used without asking again. Data counts as old from `asOf` + `staleAfterMs`,
else an hour after it was read; then its time stands beside it ("As of 14:05"). While the Space does not answer, or
the widget's app fails, the last content stays with that time. A sign-in that ran out, a device the computer no
longer knows, a removed Space and a widget that is gone are each said in a sentence, and a tap opens the app.

**Touches.** A check, and a button that asks nothing first, are sent by the extension itself (`POST
/api/widgets/:app/:name/action`), without opening the app. A second touch on the same one while it is on its way is
dropped, and so is one on a picture the phone knows is no longer true. For a check the request names the state the
person wants (`"done": true` or `false`, the opposite of what they saw), so one ticked elsewhere meanwhile stays
ticked; a Space from before that turns it over. Touches on other rows go one after the other. The answer's widget is
what is drawn next, at once, before the Space is asked anything: a slow one would hold up the tick, as would a read on its way, which
the touch ends. A failure leaves
it as it was, with a word about it for five minutes, and the Space is asked what is true a minute later, as iOS
allows; also when no answer came, or iOS ended the extension before it did. A button with `confirm` opens the app, and a peer's widgets have
no controls. Anywhere else, a tap opens the widget's conversation, its app, or its place in the shell, in the Space it
belongs to (`&space=<saved Space>`). On medium and large a row with a page of its own opens that page: the link
carries only a mark of the address, which the app looks up in the widget's own data and opens by its usual rules, http
and https alone.

**Where things are.** `Core/PhoneWidget.swift` has the rules, `Core/PhoneWidgetStore.swift` the content (one file
for each Space in the App Group, no sign-in in it, removed on sign-out and with the Space),
`Live/PhoneWidgetReader.swift` the reading and the touches, `Live/PhoneWidgetIntent.swift` the setting,
`Live/PhoneWidgets.swift` the app's side, `Views/PhoneWidgetView.swift` the drawing, which
`Views/PlaceWidgetSheet.swift` shows too. The sign-in is the one of the share extension (`Live/ShareAccess.swift`):
open ai-space once after installing so that it can be shared.

Checked on 2027-01-01 in an iPhone 17 Simulator (iOS 27, Xcode 27), on the Home Screen itself, driven by an
XCUITest that is not in the repository, against an isolated Server behind a stand-in for an access layer (a
redirect until its cookie is there): adding and picking, the three sizes in light and dark, English and Chinese
and at a large text size, old data, a check and a button, a failed and an unsent one, two checks in a row, one
that was ticked elsewhere, the taps, signing out and in again. On 2027-01-02 against a real isolated Server with its
built-in sign-in, on an iPhone and an iPad Simulator: the card's "Add to Home Screen" and the gallery, ticks seen by
`space widget show` and on the page, ticked elsewhere, updated and deleted from the command line, a Space that hangs or
never answers a touch, a session ended at the Server, a sign-out, 100 widgets of 30 KB (the most a Space takes), odd
blocks, the largest text sizes and the tinted Home Screen. With that content and seven places the extension took at
most 26 MB. A touched widget of the Simulator often shows the picture of one touch before: its accessibility tree and
its buttons are already the new ones, only its pixels wait for the next touch or swipe; a bare test widget does the
same there. Not checked: a real device, real Cloudflare Access, and a paired Space over the relay (its cookie only in
the Keychain test).

## System image sharing

Screenshot in another app → system Share → **ai-space** → preview, choose a saved Space and
an app that accepts images → **Save**. The extension uses the same `GET /api/capture` target
list and `POST /api/capture/image?to=…` upload as foreground screenshots, including peer apps.
It does not launch the containing app, read the photo library, or save without a tap.
Open ai-space once after installing this version so it can publish the saved Spaces and sessions.

Closing the sheet before saving keeps the picture in **Settings → Pending Shares**. Network
or sign-in failures keep it too. Sign in inside ai-space, then reopen Pending Shares to retry.
Each picture keeps its upload ID, target and text after its first save attempt, including across
process restarts, so a lost response can be retried against the same app without a second item.
The editor cannot change an attempted payload; it can explicitly delete it. Successful saves
remove the local draft. Pending pictures are local, excluded from backup, and never silently
expired. Removing a Space removes its shared login/address but keeps its unsaved pictures.

The receiver accepts one image per share and up to twelve pending pictures. Incoming files are
limited to 40 MiB. PNG/JPEG bytes under the existing capture upload limit are preserved; other
formats or larger images are converted to JPEG with a bounded resolution. Previews are decoded
at bounded sizes for the extension's memory budget. Text is capped at 4,000 characters.

### Signing the extensions

`AISpace`, `ShareExtension` and `WidgetExtension` need the same development team. The bundle IDs are
`dev.ai-space.ios`, `dev.ai-space.ios.share` and `dev.ai-space.ios.widgets`. Enable App Groups for all three, assign
`group.dev.ai-space.ios` to them, and regenerate their profiles. The targets also share the
Keychain access group `$(AppIdentifierPrefix)dev.ai-space.ios.share`. Do not replace the team
prefix with an unprefixed string. `bun run ios:xcode` generates and embeds the extensions.
The ad-hoc Catalyst build packages neither extension and has none of these sharing entitlements. A free
team may register ten App IDs a week; each extension is one.

With the developer account signed in to Xcode, and `bun run ios:xcode` run first to generate the project. The team id is per machine and stays out of the repository: put `DEVELOPMENT_TEAM = <your-team-id>` in `mobile/ios/Config/Local.xcconfig` (git-ignored, included by `Config/Signing.xcconfig`), and both Xcode and `xcodebuild` pick it up, so `bun run ios:xcode` no longer loses it. Passing `DEVELOPMENT_TEAM=` on the command line, as below, works as well.


```bash
xcodebuild -project mobile/ios/AISpace.xcodeproj -scheme AISpace \
  -configuration Release -destination 'generic/platform=iOS' \
  DEVELOPMENT_TEAM=<your-team-id> -allowProvisioningUpdates build
```

Tests cover shared Keychain isolation/clearing, bounded image decoding, persistent retry identity, destination freezing, independent pending files,
stale-editor conflicts, target-switch response ordering, unavailable targets and failed-upload
retry. Device acceptance still requires sharing a screenshot from Photos or the system screenshot
preview, saving to both Spark and Notes, and checking session expiry/sign-out and an offline retry.

Validation of this change on 2026-10-17: 97 Foundation tests, 113 signed Simulator tests,
the main app and embedded extension Simulator build, and the Catalyst build passed. The
platform check passed 999 Bun tests and TypeScript checking. Catalyst still reports the two
existing weak-capture warnings in `OmniboxVoice.swift`. After refreshing the Xcode account
credentials and registering the shared App Group for both targets, the Release device build
passed and was installed and launched on the connected iPhone 15 Pro. Both profiles include
`group.dev.ai-space.ios`, and the embedded extension includes English and Chinese resources.
This verifies installation and launch, not real-device share-sheet acceptance. Keychain tests
require Simulator signing with the configured team (do not disable code signing when running
that suite).
