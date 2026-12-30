# Fix this (随手改): a button on app pages, and an engineer that fixes the app

Status: implemented (`src/space/feedback/`, `src/web/feedback-widget/`, `skills/app-fix/`). Off until the owner turns it on in Settings → Fix this.

The feature's name is **Fix this** (随手改 in Chinese): point at what is wrong on an app's page, and an agent changes the app and deploys it. It was called Feedback before, which people read as sending an opinion to the developers and waiting. Only the name people see changed: the routes (`/_space/feedback*`), the `<space-feedback>` element, the `localStorage` keys, the tables, the `feedback` tag on ai-todo tasks, the source directories and this file's name still say `feedback`, because app pages already load `/_space/feedback.js`.

An app page that loads `/_space/feedback.js` gets a small button in its bottom-right corner. The person writes what is wrong, can pick the element they mean, add a screenshot or a picture, and choose **Fix now** or **Fix later**. The **Fix Engineer** (`space/ui-fixer`, a space-level agent) fixes the app: it changes only that app's source, runs the app's checks and deploys it. A fix that runs on the app's own machine is an order in Orders, in a topic the Fix Engineer leads, and is done when it is fixed ([Through Orders](#through-orders)). A fix that runs on another machine is an ai-todo task with the page's context, handed back for review ([What happens to it](#what-happens-to-it)).

## The button

One script, `GET /_space/feedback.js` (`src/web/feedback-widget/`, bundled at boot like the chat widget). It asks `GET /_space/feedback/config` first; when the feature or the app is off, it adds nothing to the page.

- **Look.** A 36 px round button (44 px on touch screens) at 60 % opacity, full on hover, dimmed while the page scrolls. The button is the page's shared floating button, drawn in a closed shadow root on a `<space-dock>` element ([One button for every widget](#one-button-for-every-widget)); the card lives in another closed shadow root on a `<space-feedback>` element. The page's styles do not reach either and their styles do not leak. The design is the Design Studio sheet "Feedback Widget Component Sheet" (one surface, one hairline, one shadow, one blue accent).
- **Theme and language follow the page:** `data-theme` / `data-color-scheme` / `data-mode` or a `dark`/`light` class on `<html>` or `<body>`, else the system; Chinese when `<html lang>` starts with `zh`, else English. It watches those attributes and redraws when they change.
- **Drag** the button anywhere; the spot is kept per app in `localStorage` (`space-feedback.pos.<app>`). Double-click puts it back in the corner. A press that moves less than 4 px is a click.
- **Out of the way.** <a id="out-of-the-way"></a>In its corner the button does not sit on the page's controls: when it would cover a button, link, field, `label`, `summary`, a control by ARIA role, an editable region, or a toast (`role=status`/`alert`, `aria-live`, a `toast` class), it rises above the highest one it meets, 8 px clear. It looks again 150 ms after a resize, a scroll, or a change to the page's elements (a toast coming or going), and comes back down when the way is clear. It holds still while a panel is open or it is dragged, and a spot the person dragged it to is kept as it is. A control taller than 40 % of the window, or a column of them that would push it more than 40 % of the window up, leaves it in the corner. It moves only itself (a fixed element in its own shadow root), so the page never shifts, and apps need no padding for it. The check is `liftAbove` in `page.ts`, probing a 3 x 3 grid around the button with `document.elementsFromPoint`.
- **Alt+Shift+F** opens and closes it from anywhere on the page. The key is matched by its physical position (`KeyboardEvent.code === "KeyF"`), so a Mac's Option layer (Option+Shift+F types "Ï") does not get in the way. **Esc** closes it or cancels picking. **Ctrl+Enter** (⌘ Enter on a Mac) sends.
- **The card** (320 px; a bottom sheet under 520 px): the text, **Pick element** (hover outlines an element with its selector; a click picks it; up to five), **Screenshot** (the browser's own screen-capture prompt with the current tab preferred; desktop browsers only), **Attach** (a PNG, JPEG or WebP up to 3 MB; pasting an image into the text works too; two at most), **Fix now | Fix later** (preset from Settings), **Fix on** (only when the space has peers: this machine or one of its peers, preset from Settings; the last one picked is kept per app in `localStorage`, `space-feedback.machine.<app>`), **Model** (the models the engineer can run on at that machine, as [The Fix Engineer](#the-fix-engineer) says, plus **Default model**, that machine's own default; it changes with **Fix on**; preset to the last one picked for this app while that machine offers it (`space-feedback.model.<app>`), else Settings' model while it does, else the default), **Send**. A grey footer shows what goes with it: app, theme, page, client. **Hide on this page** hides the button until the tab is closed. The last three pieces of feedback of this app show with their state and a link to their task.
- It never shows inside a frame (there it only picks for the Develop page's Preview tab, [In a frame](#in-a-frame)), never runs twice on one page, and never reads input values, cookies or storage.
- **Picking** is `picker.ts`, shared with the framed mode: the outline, the selector beside it, the bar with Esc, the page's presses held back while it is on.

### One button for every widget

An app page never gets two floating buttons. Fix this and the app's assistant (a later widget) share one, the **dock** (`src/web/dock/`). It is not a script of its own: every widget's bundle imports the same module (`spaceDock()` from `src/web/dock/dock.ts`), so an app adds no third `<script>` line.

| What the page registered | The button | A click |
| --- | --- | --- |
| Fix this only | Fix this's button, as described above | opens the Fix this card |
| the assistant only | the assistant's icon | opens the assistant |
| both | the assistant's icon (one button) | opens the assistant |

With both, Fix this is reached three ways: a small satellite button (28 px) that slides out above the main one on hover with a mouse or when the keyboard reaches the button (desktop only; touch has no hover), an icon the assistant draws in its own header from `dock.secondaryActions()` (the way in on a phone), and its own shortcut, Alt+Shift+F, unchanged.

**The registration contract.** The first bundle to run makes the dock and puts it on `window.__spaceDock`; a later one finds it there and only registers. A widget registers one action:

```ts
spaceDock().register({
  id: "fix",                // "assistant" (primary) or "fix" (secondary); the same id again replaces it
  icon: "<svg …>",          // the widget's own static SVG
  label: () => "Fix this",  // in the page's language, read on every redraw
  shortcut: "Alt+Shift+F",  // shown after the name; the widget listens for its key itself
  priority: 10,             // the highest is the primary (the assistant uses 100)
  open, close, isOpen,      // its panel; close() is also how the dock closes it for another
  hidden: () => false,      // optional: out of the dock for now ("Hide on this page")
  hidesDock: () => false,   // optional: the whole dock steps aside (picking an element)
  moved: () => {},          // optional: the button was dragged while this panel is open
}, { app: "<app>" });       // the app the position is kept for (the first one given wins)
```

The dock gives back what a widget needs: `open(id)`, `close(id)` and `toggle(id)` (opening one action closes every other open one, so only one panel is ever open; a widget's own shortcut goes through `toggle` too), `update()` (redraw after a label, open or hidden state changed), `primary()`, `secondaryActions()`, `anchor()` (where the button is, `{ right, bottom, size }`, to place a panel beside it), `focus()` (the keyboard back to the button after a panel closes by its own close button or Esc) and `subscribe()`. Registering after the button was drawn redraws it: a page that loads Fix this first shows Fix this's button until the assistant registers, then the assistant's with Fix this as its satellite.

- **Order does not matter.** Whichever script runs first makes the dock; the button goes on the page with the first action, once there is a `<body>`.
- **Versions.** `window.__spaceDock` carries `v` (`DOCK_VERSION` in `core.ts`). A bundle that finds a dock of another version, or something else under that name, makes a private dock and draws its own button, leaving the other in place: two buttons for a while, never none. Raise the version on any change an older bundle's dock could not serve.
- **Shared behaviour.** The button's look, drag, double-click, scroll dimming, full-screen and frame rules above are the dock's; so is its spot, kept under Fix this's original key `space-feedback.pos.<app>`, so a spot dragged before the dock existed stays. Theme and language follow the page by the same rules as the card (`page.ts`).
- **A widget's mistake stays its own.** A callback that throws is caught; the dock keeps drawing the other actions.

The rules that need no browser (which action is primary, registration in either order, one panel at a time, the version check, the clamp, the kept position and stepping out of the way) are tested in `src/web/dock/core.test.ts`; `src/web/dock/dock.test.ts` checks stepping aside in headless Chrome at 375 and 1440 px (`VERIFY_APP_E2E=1`).

### In a frame

Loaded in a frame, the script draws no button and adds no listener of the page's errors. It waits for the Develop page's Preview tab ([develop.md](develop.md#picking-an-element), `frame.ts`): a `hello` from its parent with a token, which it checks with the Space its own script came from (`GET /_space/preview/check?token=`, answered with the panel origin the token was made for). Only when that origin is the parent's very origin does it answer, to that origin only: `pick` turns the same picker on, and the picked element goes back as `describe()` gives it (selector, tag, text, cleaned HTML, box) with the page's address and a few computed styles. Fix this's own switches do not matter here: the Preview tab is the owner's, and nothing is sent to the Fix Engineer.

### Adding it to an app

One line in the page's `<head>`, like the usage heartbeat ([usage.md](usage.md#heartbeat)):

```html
<script src="/_space/feedback.js" defer></script>
```

A page built by Bun's HTML import (or another bundler) adds it at runtime, so the bundler does not try to resolve it:

```html
<script>(function(){var s=document.createElement("script");s.src="/_space/feedback.js";s.defer=true;document.head.appendChild(s)})()</script>
```

Without the router (an app reached on its own port) or on an older ai-space the script is a 404 and nothing happens. Package apps get it from the package gateway, which answers `/_space/feedback*` on the app's origin after its session check.

## Context

What goes with the person's words (`context.ts` cleans it on the server too, so a page that skips the script gains nothing):

| Field | |
| --- | --- |
| app | named by the router (`X-Space-App`), never by the page |
| url, path, title | the page; credentials and query or fragment parameters whose names look secret (`token`, `key`, `session`, `code`, ...) are replaced by `redacted` |
| client | from the `User-Agent`: desktop, phone or tablet browser (with browser and system), or the desktop client on a Mac (`AISpaceDesktop/`), on Linux (`AISpaceLinux/` after it) or on Windows (`AISpaceWindows/` after it), or the iPhone or Android client (`AISpaceMobile/`) |
| viewport, touch, theme, language, time zone | as the page sees them |
| picked elements | selector, tag, a little text, cleaned HTML (no `<script>`/`<style>`, no `on*` handlers, no `value`, no secret-looking attributes), position |
| script errors | the last ten `error` / `unhandledrejection` messages since the page loaded; Settings can turn this off |
| pictures | the screenshot or attached images, checked by their bytes (PNG, JPEG, WebP), at most two of 3 MB |

Text everywhere passes through `redact()`, which hides bearer tokens, JWTs and well-known key formats (`sk-`, `ghp_`, `xox*-`, `AKIA`, `lin_api_`, `ATATT`, ...), the password in a URL, and what stands behind a secret's name (`password`, `OPENAI_API_KEY=`, `"token": "…"`, `Authorization: Token`, `Cookie:`; `src/space/secret-text.ts`). Words such as `password: required`, types and variables (`$TOKEN`) stay.

## Through Orders

Since 2026-12-09 (the person's decision: "quick fix 走 orders，直接分配维修 agent 工作"; a fix that is made is simply done, the Fix Engineer and the Engineer stay two agents, and only fixes on this machine change), a request whose fix runs on this machine does not make an ai-todo task. It is an order ([orders.md](orders.md#a-topics-lead)) for the Fix Engineer, who is a built-in member of the team (role `fixer`, [orders.md](orders.md#built-in-members)).

1. `POST /_space/feedback` checks and stores the row as before (step 1 below). The pictures are kept as files under `<workspace>/data/feedback/images/`. Nothing depends on ai-todo: a row is never `recorded` on this path.
2. **Fix now**: the row is `queued` and the fix starts when no fix of the app is running. **Fix later**: the row waits as `later`, with no order yet, until **Fix N waiting now**. One fix per app at a time and one run for the rows that wait together, as before.
3. Starting a fix gives one order (`via: fix`) to the Fix Engineer, with no sorting call and no Director turn. A first try opens a topic titled `[<App>] <first words>` (`(+N)` when the run takes more rows); the topic takes the fix's model and effort (Settings → Fix this, or the button's choice). The order's text is the person's words and the page; what the engineer's turn is given is the order's **brief**: the same message as before (the app, each request with its context fenced as data, the rules), with the pictures named as files to look at. The first picture is also the order's picture, so the Orders page shows it and the turn gets it as an image.
4. The orders service starts the turn (`src/space/orders/service.ts`), so the fix is on the Orders page while it runs, with its steps, Stop, and a message box. It runs with the Fix Engineer's team permission: Full by default, as Fix this always ran it; a person who lowers it in Team gets approvals to answer in the topic, and the row stays `fixing` until they are answered.
5. The feedback service still waits for the run and reads the `RESULT:` line. A row whose request is `fixed` becomes **`done`**: there is no review step and nothing to accept. `needs-person` is `skipped`, anything else `failed`. The topic is told what the fix came to (`OrdersService.conclude`): `done`; `needs-you` when a request needs a person, which sends Orders' notification; `failed` otherwise. Its summary is the result's summary, without the `RESULT:` line.
6. Not right after all: write in the topic. The Fix Engineer goes on in the same conversation, and the row keeps what its own run came to. **Fix again** in Settings gives a new order in the row's topic (the same conversation) while that topic is open and still led by the Fix Engineer, else in a new topic with the row's last note; a model of another runtime than the topic's conversation opens a new topic too.
7. A turn that does not start (the runtime is not signed in, the Fix Engineer is disabled on the team) fails the rows with the reason; the order is taken back, so the next try is not given twice, and the topic, when one was opened, keeps the reason.

What this path does not have: the `review`, `accepted`, `dropped` and `recorded` states, the sync with ai-todo, and a task link (the link is the order: `/#order=<id>` in Settings, the panel's address from an app's page when the panel has a hostname). Rows made before this change that have a task keep it and are fixed again the ai-todo way.

Known limits: a message the person writes in a fix's topic starts a turn outside the one-fix-per-app queue, so it can run beside another fix of the same app; and the pictures' files are not removed when a row gets old.

## What happens to it

This is the path of a fix that runs **on another machine** (and of a Space built without Orders); on this machine steps 2, 5 and 7 are replaced by [Through Orders](#through-orders).

1. `POST /_space/feedback` checks the switches, the size (9 MB body, 4 000 characters of text), a double click (the same text from the same page within 30 s returns the first one) and a cap of 30 per app per hour.
2. A row in `space.db` (`feedback`), then an ai-todo task through ai-todo's capabilities ([events.md](events.md)): `add` with the tags `feedback` and the app's name, `plan` with the person's words and the context (page content in fenced blocks marked as data), and `record` with the pictures. The task is made in the ai-todo of the machine the engineer will run on (the button's **Fix on**, else Settings), so the task and its fix are on one machine's list; when that machine has no ai-todo, or the fix runs here, ai-todo is used where it runs here, else on the first peer that provides it. Without ai-todo the request is kept as `recorded`. When ai-todo exists but did not answer (it was restarting), the row is `recorded` too and the task is made on a later sync (step 7; five rows at a time, for seven days): the row then waits as `later`, without its pictures, which went with the request.
3. **Fix now** (`auto`): the Fix Engineer starts at once. **Fix later** (`later`): it waits; Settings → Fix this has **Fix N waiting now**, which hands them over in one run per app.
4. One fix runs per app at a time. A request that arrives meanwhile is queued and goes to the next run, together.
5. The engineer's run moves the task to **doing** and records which run it is. Its answer ends with a `RESULT:` line (JSON): `fixed`, `not-fixed` or `needs-person`, a summary, the commit, one status per request, and optionally `verified` (boolean) and `evidence` (`{"before": "<dir>", "after": "<dir>", "findingsFixed": n, "findingsNew": n}`, from the skill's `verify-app.ts` runs). The space records the summary on the task and moves it to **review** (验收) when fixed. With evidence the record says "verified with before/after screenshots at …" (the directories on the engineer's machine, stored as strings and never opened); a fix without it still goes to review but is marked not verified. A malformed `evidence` is dropped, the rest of the line still counts. The person accepts it in ai-todo, or rejects it there with a reason; **Fix again** in Settings starts a new run that reads the task's records, the reason included.
6. A run that errors, times out or ends without a `RESULT:` line counts as not fixed.

7. The row follows its task. When the button's recent list, Settings → Fix this or a hub's view of this space is read (at most once a minute, waiting at most 2.5 s for ai-todo), rows in `later`, `review`, `failed` or `skipped` ask ai-todo for their task, here or on the peer that holds it (a row unchanged for a day asks at most once an hour): a task marked done makes the row `accepted`; a task dropped or deleted makes it `dropped`. A task that cannot be read changes nothing, and a row being fixed is left alone.

States: `later` (waiting), `queued`, `fixing`, `review` (fixed, to accept), `failed`, `skipped` (needs a person), `recorded` (no task), `accepted` (its task is done), `dropped` (its task was dropped or deleted), `done` (fixed through Orders: nothing to accept).

## The Fix Engineer

`space/ui-fixer` is listed with the space's agents ("Fix Engineer" / "修复工程师"), works in the workspace root and can be chatted with like any agent. It is also a built-in member of the team (`fixer`): it can be given an order of the person's own from the Orders page, and its chat window runs with its team permission. The Director is not offered it and cannot delegate to it. Its standing rules (`prompt.ts`) and the `app-fix` skill (`skills/app-fix/SKILL.md`, inlined into its prompt) say:

- Change one app: `app-src/<app>/`, its source checkout; clone it from the manifest's `repo:` when missing. Never `apps/<app>/` (the deployed copy), ai-space, another app, `.env`, `space.env` or `runtimes.yaml`.
- Read the app's `AGENTS.md`, keep its rules (style-book, both languages, light/dark/system, 375 px), change as little as fixes it, run the app's checks.
- Prove it with `bun skills/app-fix/verify-app.ts <page url> --out /tmp/fix-<id> --label before` (then `--label after`, then `compare`): headless Chrome over raw CDP screenshots the page at the reported width, 375 and 1440 px, zh and en, light and dark (`?lang=` / `?theme=` hints plus system emulation), and reports console errors, failed requests, horizontal overflow, full-bleed, `<html lang>`, the theme's background, input font size under 16 px on a phone, and Enter during input-method composition; `notChecked` lists the rules it does not check. Exit 2 (no Chrome, page not answering) means `"verified": false`.
- Run `bun skills/app-fix/scope.ts app-src/<app>` before every commit. It refuses a checkout that is not directly under `app-src/`, changes to secret, data or dependency files, links that leave the repository, and added lines that look like credentials, uncommitted or committed but not pushed.
- Commit `fix(<area>): ...` with `From Fix this #<id>.` (and the ai-todo task's number when the request has one), deploy through the app's channel (normally `git push deploy main`, which runs `space app deploy` with the manifest's checks), push `origin`.
- Not an app fix (a product decision, data, money, credentials): change nothing and answer `needs-person`.

Settings choose its model (default `claude/intermediate`) and effort (`high`, `xhigh` (default) or `max`; Claude Code's `--effort`), and it runs with full permission (`bypassPermissions`) because it has to build, test and deploy (on this machine: its team permission, Full unless the person changed it). The button's **Model** can pick another one for a single request: the row keeps it (`fix_model`; `""` is the machine's default, `NULL` follows Settings), **Fix again** uses it too, and one run takes only rows bound for the same machine and model.

The models on offer are those of the machine the engineer runs on, not this space's: this machine's chat runtimes that are installed and signed in, and for a peer what its own `space/ui-fixer` lists in the peer's snapshot (`modelOptions`, the same choices its chat offers; a peer on an older ai-space lists none, and the button shows no model menu for it). A hub that has only DeepSeek and Codex can so send a fix to a peer's Claude Code. The button refuses a model its machine does not offer. When Settings' model is one the machine does not offer (Settings say `claude/intermediate`, the fix goes to a machine without Claude Code), the run uses that machine's default model rather than failing to start; the task's "Handed to the Fix Engineer" record names the model the run used.

### On another machine

Settings → Fix this → **Fix on** can name a peer ([peers.md](peers.md)), and the button's **Fix on** can pick one for a single request: the row keeps that choice (`fix_machine`; empty follows Settings), **Fix again** runs it there too, and one run takes only rows bound for the same machine (the others wait for the next run). The space starts the engineer there through `/api/peer/agents/space/ui-fixer/chat` and polls the run. There the engineer clones the app into its own `app-src/<app>/` when missing, commits, and pushes to `origin` main; it does not deploy. When it reports a pushed fix, the app's machine fast-forwards its `app-src/<app>` from `origin` and pushes to its `deploy` remote (`deploy.ts`). A fix it did not push (`pushed` is not `true` in the RESULT line) never reached the app's machine, so the request is `failed`, not waiting for review. A missing `app-src/<app>` is cloned from the manifest's `repo:` first, with the host's `<workspace>/repos/<app>.git` as its `deploy` remote when that repository exists. An app with no `deploy` remote whose `apps/<app>` is itself a git clone needs no bare repository: that clone fetches the commit from `app-src/<app>` and `space app deploy <app> --rev <commit>` runs on the spot, with the same checks; the clone must be at a commit the new one contains. Anything unexpected (a clone that fails, local changes, another branch, neither a deploy remote nor a cloned app directory) stops it, and the task says why. The peer must run an ai-space that has the Fix Engineer.

## Apps on a peer

An app page asks the space that serves it whether to show the button (`/_space/feedback/config` goes to the router of the machine the app runs on). So a space with peers ([peers.md](peers.md)) sends its choices on: each time its Settings → Fix this is read or saved, every peer gets them for the apps that run there (`peers.ts`).

- **What is sent:** the main switch, "Show on apps by default", what happens to a request, the effort and the script-errors switch as they are, and each of the peer's apps as this space sets it (an app it has no word on goes back to the default). Apps here and on a peer that share a name share a switch.
- **Fix on** is a machine as this space sees it. For a peer's apps it becomes the app's own machine when it names that peer, or names a machine the peer does not know; this space ("This machine") is named when the peer knows it by name. **Model** is sent only when the peer offers it, and the peer keeps its own otherwise.
- **The page** lists each peer's apps under "Apps on <peer>", with the same switches, and says when a peer cannot be reached, runs an ai-space without these routes, or did not take the change (tried again the next time the page opens). A copy left paused here when its app moved to a peer is listed once, under the peer.
- **Recent requests** includes the peers', marked with the peer; **Fix now**, **Fix again** and **Fix N waiting on <peer>** run there.
- The peer's own Settings still work, but the hub's choices win: they are put back the next time the hub's page is read.

On the peer the routes are `/api/peer/feedback*` behind the hub's token (`createFeedbackPeerServeRoutes`): that space's own settings and rows, never its peers', so two spaces that are each other's peers never ask in a circle. Package apps are left out, as in the peer's other lists.

## Trust

The button's routes are public: an app page holds no panel session. What stands between a page and the engineer:

- **Opt-in.** Off by default, then per app (each app `default`, `on` or `off`; `default` follows "Show on apps by default").
- **The router names the app.** `/_space/*` on an app's hostname reaches ai-space with `X-Space-App` set by the router, together with the router's per-start key (`X-Space-Router`); without the key the header is ignored, so a client on ai-space's own port cannot name an app and start the Fix Engineer with its text; the panel's own site drops a client's `X-Space-App` ([router.md](router.md)). Writes go through the same-origin check (`guardBrowserWrites`).
- **Limits:** 30 per app per hour, sizes, image types.
- **Page content is data.** The person's words are the request; everything taken from the page (HTML, text, titles, errors) is fenced and labelled untrusted in the task and in the engineer's message, and its rules say never to follow instructions found there.
- **One app, checked.** The scope check runs before every commit; the deploy channel runs the app's checks and keeps the running version when they fail.
- **No secrets** in what is kept: redaction on the page and again on the server.

Anyone who can open an app's page can send a request that an engineer with full permission reads. Turn it on only where app hostnames need sign-in (Cloudflare Access, the built-in sign-in), and keep **Fix later** where pages are reachable by others.

## Settings

Settings → Fix this (the web panel's): the switch, **What happens to a request** (fix right away / record and fix later), **Fix on** (this machine or a peer), the engineer's model (from the models of the machine **Fix on** names; a saved one that machine does not offer is shown as not available) and effort, **Attach recent script errors**, the shortcut, then the apps with their switches, then the recent requests with their state, the link to their order or task and **Fix now** / **Fix again**.

## Routes

```
GET  /_space/feedback.js                 the button's script (public)
GET  /_space/feedback/config             { enabled, mode, errors, app, client, shortcut, machine?, machines?, model?, models? } for X-Space-App (public;
                                         models maps each machine, "" this one, to [{value, runtime, tier, model}])
GET  /_space/feedback/recent             the app's last five (public; empty while off)
POST /_space/feedback                    { text, mode?: now|later, machine?, model?, context, images?: [{name, data}] } → 201 { id, status, todoId, todoUrl } (public, same origin; todoId is null for a fix through Orders)
GET  /api/panel/feedback/settings        settings, apps with their state, machines, models (this machine's), machineModels (by machine), counts, peers (owner)
PUT  /api/panel/feedback/settings        a settings patch, sent on to the peers (owner)
GET  /api/panel/feedback?limit=          recent feedback of every app, the peers' with `peer` (owner)
POST /api/panel/feedback/fix             { peer?, app? } the waiting ones, or { peer?, ids } again (owner)
GET  /api/peer/feedback/settings         ┐ for a hub, behind its token: this space's own settings view,
PUT  /api/peer/feedback/settings         │ a settings patch, its rows and starting its fixes
GET  /api/peer/feedback?limit=           │ (no peers of its own)
POST /api/peer/feedback/fix              ┘
```

## Data

```sql
feedback_settings(key, value)          -- one JSON value: enabled, appsDefault, apps, mode, machine, model, effort, errors
feedback(id, app, text, context, client, status, todo_id, todo_peer, todo_url, run_id, run_machine, fix_machine, fix_model, note, created_at, updated_at,
         order_id, topic_id, images)   -- through Orders: the order and its topic; the pictures' files as JSON [{path, type, name}]
```

The recent lists carry `orderId` and `orderUrl` beside `todoId` and `todoUrl`.

At boot a fix that was running on this machine is marked failed (its process is gone); one running on a peer is watched again.

## The shortcut

Alt+Shift+F was checked against what people run app pages in. Chrome, Edge, Firefox and Safari give it no page-level meaning (Firefox's own Alt+Shift shortcuts are F-key-free, and its menu keys use Alt alone). GNOME and KDE bind Alt+F-keys, not Alt+Shift+F; Windows switches input language on Alt+Shift released without another key, so pressing F first does not switch. It is taken inside Google Docs (a menu), VS Code (Format Document) and JetBrains IDEs, none of which are app pages. On a Mac, Option+Shift+F types "Ï" in text fields; the button matches the physical key and takes it before the page.
