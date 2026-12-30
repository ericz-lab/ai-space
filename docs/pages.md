# W-Pages: web pages built into the Space

Status: phase 1 implemented (`src/space/pages/`, `src/web/pages/`, `src/web/Pages.tsx`,
`src/cli/pages.ts`). It was the app `wpages`; the owner asked on 2026-12-08 for it to be built in
("wpages 做成内置应用"), the way [Orders](orders.md) was. What was not moved is under
[What is left out](#what-is-left-out); retiring the app is under [What goes away](#what-goes-away).

## Problem

Agents make things people look at: a report, a prototype, a deck, a table. W-Pages gave each one its
own address on this machine, kept every version, and let the person comment on the page and have
the agent that made it change it. As an app it had to be installed on every Space, it reached the
Space's agents over HTTP with its own token (so `SPACE_AGENT_CALLERS` had to let it call the
built-in agents), its CLI had to be found by path (`apps/wpages/src/cli.ts`), and the conversations
pages were bound to were pruned by the Space's session retention like any other. Built in, every
Space has it after an upgrade, with nothing to install.

## Shape

```
                 ┌── :8700 the Space   panel (W-Pages window), /pages/ (the view), /api/pages/*,
browser ─────────┤                     /pages/preview/<name>@<v>/ (sandboxed), /pages/overlay.js
                 └── :8703 pages       GET/HEAD only: /p/<name>/…  (nothing injected)

agent ── space pages publish ─▶ /api/pages/sites ── store (space.db pages_*) + data/pages/objects/
viewer ── a comment ─▶ /api/pages/sites/<name>/chat ── the agents' routes, in process ── the run
```

- **One module, one process.** `src/space/pages/` is the app's server code, moved: the store, the
  nine kinds, the overlay, the conversation, the published-page server. `class Pages`
  (`index.ts`) is built in `src/index.ts` on the Server's database handle and route table, like
  orders.
- **Two origins.** The published pages are served by a second listener on 127.0.0.1, by default
  the Server's port + 3 (8703). It is a different origin from the panel, so a page's scripts cannot
  read the Space's API or its cookies. The panel's own origin only shows pages inside a sandboxed
  frame (opaque origin).
- **Its own view, framed.** The view (the list of pages, one page with its pins and comment cards,
  versions, the conversation) is the app's DOM page, moved to `src/web/pages/` and served at
  `/pages/` as a Bun HTML import. The panel's W-Pages window (`src/web/Pages.tsx`) frames it and
  hands it the language, scheme and accent (`?embed=1&lang=&theme=&accent=`); its own switches for
  them are then hidden. In the shell (`&shell=1`) it takes the shell's colours, and its header's controls
  stand in the shell's bar ([app-spec.md](app-spec.md#the-system-bar)). It was not rewritten in React (about 13k lines, nine kinds' viewers).
- **Agents in process.** A message about a page goes to the Space's agent routes as the owner, in
  process (`agents.ts`, `inProcessFetch`): no token, no `SPACE_AGENT_CALLERS`, every agent of this
  Space reachable, built-in ones included. Peers' agents are never asked.

## Data

In `space.db`, prefixed tables (`store.ts`):

| Table | Holds |
|---|---|
| `pages_sites` | a page: name, visibility (`public`, `unlisted`), spa, the current version, times, `import_key` |
| `pages_versions` | a version: its files (path to sha, size, type, as JSON), bytes, count, note, kind, title, `origin` (who published it), `edited` (changed by hand) |
| `pages_objects` | every stored file by sha256, with its size |
| `pages_threads` | a comment thread: its anchor (a chip), resolved, times, `import_key` |
| `pages_messages` | a message in a thread: text, chips, status, the run, reply and steps, mode, agent, session, base and new version, `import_key` |
| `pages_bindings` | the conversation a page is bound to (agent and session) |

On disk, `<workspace>/data/pages/`:

- `objects/<sha256>`: each file once, content-addressed. A version is a map of path to file;
  publishing adds a version and rollback moves a pointer. The newest 30 versions are kept; files
  no version uses any more are removed.
- `work/<name>/`: the working copy of a page, where agents make it and where `space pages export` puts
  a version's files. It replaces the app's `data/work/<name>/`.
- `work/<name>@<message>-<random>/`: the files given to the turn a comment started
  ([below](#the-files-a-comment-hands-over)).

Both, and the tables, are in ai-space's own daily snapshot (`space`, [backup.md](backup.md#what-goes-into-a-snapshot)).

The sessions a page is bound to (`pages_bindings`, and the conversation that published a page's
latest version) are exempt from the Space's session retention (`Store.pinnedSessions`), so the
conversation a comment goes to is not pruned under it. The app lost them after ten newer sessions.

## Serving and trust

- **The pages listener** (`Pages.start`) binds 127.0.0.1 only and answers GET and HEAD under
  `/p/<name>/` (and `<name>.<domain>` in subdomain mode), with the files as published and nothing
  injected. HTML is sent with `cache-control: no-cache` and an ETag, other files with
  `max-age=300`. A single `Range` is answered with that part (206), so a video plays and jumps without
  coming whole, in the preview and from another machine too. Secret links add a random tail and `X-Robots-Tag: noindex`. A page that asks for
  `/style.css` is sent to its own `/p/<name>/style.css` by its Referer. When the default port is
  taken the listener takes any free port and logs it (pages' addresses follow it, unless
  `SPACE_PAGES_PUBLIC_URL` is set); `SPACE_PAGES_PORT=off` turns it off.
- **The preview** (`/pages/preview/<name>@<v>/…`, owner policy) sends the browser on to
  `/pages/open/<signature>/<name>@<v>/…` (`preview.ts`). What a sandboxed page loads (its CSS,
  images, its next page) carries no session cookie, so the signature, an HMAC over that one version
  with a key made at each start, is the permission; everything the page links to stays under it. It
  serves the version's files to the
  view's frame with a `sandbox allow-scripts …` CSP (opaque origin; `sandbox.ts`, which the frame
  carries as well, so a page's own download buttons work in the view), and injects the overlay
  (`/pages/overlay.js`, public policy: a sandboxed frame sends no cookie) that highlights and
  reports elements. Pins and cards are drawn by the view over the frame, never on the page.
  A PDF a page embeds does not show in a sandboxed frame; the overlay tells the view, which offers
  the published address in a new tab (for the current version of an HTML page).
- **The API** (`/api/pages/*`) is owner policy and refuses a cross-origin browser write, as every
  owner route.
- **No login on the listener.** As the app: the published pages are for the person at this
  computer. Giving them a hostname is the operator's choice (below).

### Pages on other machines

On a hub ([peers.md](peers.md)) the view also lists the pages of every peer that has W-Pages, each
card with its machine's name, and a row of buttons to show one machine's pages. Nothing is copied:
the lists, a page's versions, its comments and its files are read from the machine that has them,
each time, so a page of a machine that is off cannot be opened, and the list says so.

- **Read only.** The page, its older versions and its comments can be looked at. Commenting,
  updating, rolling back and deleting are done on the page's own machine; the peer has no route for
  them, whatever the hub asks.
- **The lists** go through `/api/peers/<peer>/pages/sites…`. `GET /api/pages/machines` names the
  machines and their state; the view asks each one on its own, so a slow machine holds nothing up.
  A machine that is off, runs a version without this, or does not grant the `pages` scope
  ([app-packages.md](app-packages.md#peer-scopes)) gets a note instead of pages.
- **The files** go through the hub: `/pages/preview/<peer>/<name>@<v>/…` and its signed address
  (`peers.ts`). The peer's own address is usually `127.0.0.1:8703`, which only that machine can
  open, so "open in the browser" and "copy the link" give the hub's address, unless the peer's pages
  have a hostname. The peer writes the hub's signed address into the page's links. The hub sets the
  sandbox itself whatever the peer sent, forwards no cookie either way, and follows a redirect only
  inside the page.
- `space pages` on the command line stays this machine's.

### A hostname for the pages

The router ([router.md](router.md)) routes apps from the registry and the panel's own hostname;
it does not render a block for the pages listener yet. To open pages from elsewhere, give the
listener a hostname by hand and tell pages to write its addresses with it:

1. A tunnel rule (or a Caddy block of the operator's own) `pages.example.com` to
   `127.0.0.1:8703`, with Access in front, as any hostname of this machine.
2. `SPACE_PAGES_PUBLIC_URL=https://pages.example.com` in the workspace `.env`, so `publish`,
   `ls` and the view print `https://pages.example.com/p/<name>/`. For one hostname per page,
   `SPACE_PAGES_DOMAIN=pages.example.com` with a wildcard rule `*.pages.example.com` to the same
   port (`SPACE_PAGES_PUBLIC_SCHEME=https`).

## Configuration

Workspace `.env`:

| Variable | Default | Meaning |
|---|---|---|
| `SPACE_PAGES_PORT` | `SPACE_PORT + 3` (8703) | the pages listener; `off` (or `0`, `false`, `no`) turns it off |
| `SPACE_PAGES_PUBLIC_URL` | `http://127.0.0.1:<pages port>` | how path-mode addresses are written |
| `SPACE_PAGES_DOMAIN` | empty | subdomain mode: `<name>.<domain>` |
| `SPACE_PAGES_PUBLIC_SCHEME` / `SPACE_PAGES_PUBLIC_PORT` | `http` / empty | subdomain addresses |
| `SPACE_PAGES_MAX_SITE_MB` / `SPACE_PAGES_MAX_FILES` | `50` / `2000` | upload limits per page |
| `SPACE_PAGES_KEEP_VERSIONS` | `30` | versions kept per page, the current one included |

## The conversation

A message about a page (a comment thread, or a whole-page thread) continues the conversation that
published the page: the version's `origin` (`SPACE_AGENT_ID` with `CLAUDE_CODE_SESSION_ID` or
`CODEX_THREAD_ID`, which `space pages publish` reads from its environment) names the agent and the
session, and the message is sent to that agent's chat route with `sessionId`. The binding is
direct: the app had to find which agent owned a session by asking every agent; now the publishing
agent is recorded. When there is no such conversation, or continuing it fails, the message starts
one with the built-in agent **`space/page-editor`** (Page Editor, 网页编辑) on the page's files
exported to [a folder of their own](#the-files-a-comment-hands-over), and the page is bound to it. The run's reply and steps stream
to the view (`/api/pages/sites/<name>/live`); its new version reloads the frame.

`space/page-editor` (`agents/builtin.ts`, `pageEditorAgentView`) runs in `data/pages/work/`, with the
publish-page skill in its system prompt and tools limited to reading and editing files and
`space pages …`. It replaces the app's `wpages/editor`.

### A pin on another version

A comment on an HTML page is on an element, by its selector and its words (`overlay.ts`, `refind`). A selector
counts positions, so on a new version the element at it must still have those words. Otherwise the pin goes to
the one element with the same tag and words. When there is none, or several, it stays in place and the
card says the text here has changed. A message in a thread opened on another version tells the agent which
one, as the selector may name a neighbour by now.

### The files a comment hands over

The page editor, and a conversation whose page was changed by hand since, get the page's current files
with the comment (`exportCopy`, `src/space/pages/export.ts`). They are written before the turn is asked
for, since the message names the folder, and only the answer says whether the conversation is free.
So each comment has a new folder, and no folder that exists is written to:

- **Refused** (the conversation is busy, no turn started): the new folder is removed. The agent's own
  folder is as it was, also when a turn is at work in it.
- **Taken**: what an earlier turn left unpublished stays in its folder, and the editor is told so.
- **Tidying.** Once a conversation has taken a comment with a new folder, the folders of its earlier
  comments are removed if they hold exactly the files of a version the page still has. A folder with
  anything else in it stays, and so does the one the page was last published from.
- **Deleting the page** removes its comments' folders by the same rule. One with something unpublished in it, or
  with a turn at work in it, stays, and the answer names it (`kept`; the view and `space pages rm` say it).

`space pages export NAME` is asked for by name and still replaces `work/NAME/`.

## Beside a conversation

In the shell a page opens in the right pane, beside the conversation (`src/web/shell/PageView.tsx`): the
same view as in the W-Pages window, so a board is drawn on and a comment is written there.

- **A link** to a page, pressed in a conversation, opens it there (`pageOfLink`, `src/web/shell/page-links.ts`).
  With ⌘, Ctrl, Shift or the middle button it opens in a tab of its own, as a link to a file or a place
  inside a page always does.
- **A page the agent published** opens by itself when the turn ends, the newest in front, or when a
  conversation whose last turn nobody saw is opened. `GET /api/pages/published?session=&since=` names
  the pages by their versions' `origin`, so another conversation's page never comes, and a tab the
  person closed comes back only with a new version. On a phone the pane would cover the conversation:
  there the page waits for its link. A conversation that is itself in the pane opens nothing.
- **Only this machine's pages.** In a conversation on another machine the links stay as they were.

## When an agent publishes

Nothing matches words: the agent decides, from what it is told. Space Assistant and the Director are
told in their prompts (`publishRule`, `src/space/pages/prompt.ts`) that finished work the person will
look at or keep (a document, a report, a plan, a design, slides, a table, a dashboard, a whiteboard)
goes to W-Pages without being asked for, with the path of the publish-page skill, so the rule holds on
every runtime. A short answer stays in the conversation, and a file format or another place the person
names is respected. An app's agent publishes when its manifest lists `space:publish-page` or the
person asks.

Claude Code has tools of its own for the same work, the Artifact tool and the Claude Docs connector,
which make pages on claude.ai. Chats run without them; `claudeAiPages: true` on the runtime in
`runtimes.yaml` keeps them ([runtimes.md](runtimes.md#configuration)). The rule gives no permission:
where the conversation's level asks before a command, publishing asks too.

## The page

The W-Pages tile (built in, after Orders; `/?page=pages`, `#pages`) opens a window filling most of
the screen with the view:

- the list of pages as cards with a live thumbnail (the preview), name, kind, version and time,
  and the empty state saying how to publish (`space pages publish ./report.html`);
- a page in a browser-like frame with its address, open in a new tab, copy; the comment mode and
  the pins; a comment card per thread with the agent's answer, and the dock to write in;
- the versions panel with who published each, view an old one, roll back; delete;
- the nine kinds' own viewers (design canvas, slides with present mode, docs, sheets, data
  dashboards, whiteboard, design-system book, motion player). The whiteboard is edited there too
  ([below](#editing-a-whiteboard)); **New whiteboard** beside **New page** starts an empty one.

A card and the search use the title a kind reads from the page's own file (`Kind.title`), else the name.

## Editing a whiteboard

A whiteboard is changed by hand where it is looked at: select, pen, highlighter, eraser, shapes,
arrows that stay tied to what they point at, notes, text, frames, pictures (dropped, pasted or picked),
groups, locks, alignment, crop, undo, a minimap, SVG, PNG and JSON export. It took over what the
Whiteboard app did, without its Rust: the board is SVG in the page, and only what changed is drawn again.

- **Where.** The current version of a page of this machine. An old version, another machine's page and
  the public page (`/p/<name>/`) only show it. A board opens with the select tool when it is placed by
  hand, and with the hand on touch screens and on an agent's board, so looking does not move things.
  In a narrow pane or on a phone the tools stand in two rows.
- **One format.** `board.json` with `"canvas": true` is placed by hand: exact places and sizes, list order
  as drawing order, and it may be empty. The first edit of an agent's laid-out board writes it that way where
  everything stood; ids stay, so comments keep their pins.
- **Saving.** `POST /api/pages/sites/:name/edit` (multipart: `board.json`, new pictures, `base`), a
  moment after the last change. `base` is the sha of the `board.json` the editor read; when the page
  has another one by then the answer is `409 edit_conflict` and the person picks: their board
  (`apart=1`: a version of its own, so the other one stays in the versions) or the new one. With
  nothing unsaved, a version published meanwhile is shown at once.
- **Versions.** Hand edits within an hour stay one version (`pages_versions.edited`), marked as edited by hand.
- **With agents.** Hand edits are not in the publisher's folder. A comment that continues its conversation
  then exports the files and tells it to take the edits in first; publishing over them warns
  `edited_by_hand` and says how to get them back.

Code: `kinds/whiteboard/edit.ts` (each edit as a function from items to items, no DOM), and in
`src/web/pages/kinds/whiteboard/` `editor.ts` (pointer and keys), `chrome.ts` (bars, panel, menu),
`layer.ts` (one SVG group per item), `saver.ts` (when to send).

## The command

`space pages` (`src/cli/pages.ts`), over the Space's API with the operator's token as every noun:

| Command | Does |
|---|---|
| `publish FILE.html\|FOLDER\|FILE.zip [--name NAME] [--secret] [--spa] [--note TEXT]` | a new page, or a new version of NAME; sends the caller's origin; prints the address and any warnings |
| `ls` | every page, its version, kind, visibility and address |
| `show NAME` | one page: address, kind, versions, comments, where a message about it goes |
| `versions NAME` | the versions kept, newest first, the current one marked, and who published each |
| `rollback NAME VERSION` | the page's address shows VERSION |
| `export NAME [--version N] [--to DIR]` | a version's files into a folder, by default `data/pages/work/NAME` (replaced), to edit and publish again; another DIR must be new or empty |
| `rm NAME [--yes]` | delete the page, its versions and [its comments' folders](#the-files-a-comment-hands-over) |
| `import wpages [--from DIR] [--dry-run]` | the app's pages into the Space (below) |
| `import whiteboard --from DIR\|main.db [--dry-run]` | the Whiteboard app's boards as whiteboard pages ([below](#importing-the-whiteboard-apps-boards)) |

**What is left out.** Pages are public by default and a folder is published whole, so hidden files (all but
`.well-known`) and well-known secrets (`id_ed25519`, `*.p12`, `credentials.json`, a `.pem` or `.key` that holds
a private key, ...; `left-out.ts`) are not published. The command does not send them, and the Server leaves
them out of every upload, a zip and the view's included; both name them (`left_out`). A file named by itself
is published. Versions stored before are served as they are, and a hand edit keeps their files.

**Chinese Windows.** The names in a zip are read as UTF-8, or as GBK when they do not say and are that. An HTML
file in GBK is stored as UTF-8, its `<meta charset>` too; versions stored before are served as they are.

The publish-page skill (`skills/publish-page/`, with one file per kind in `kinds/` and a complete
example of each but the design in `examples/`; `kinds/design.md` holds a whole `canvas.json`) is a shared skill of the platform now, linked into the workspace's `.claude/skills/` and `.agents/skills/` on boot; an
app's agent lists it as `space:publish-page`.

## Importing the app's pages

`space pages import wpages [--from DIR] [--dry-run]` (`import.ts`, `POST /api/pages/import`) reads
the app's data directory (default `<workspace>/data/wpages`): a copy of its database (`main.db`, or
an older `wpages.db`, with `-wal` and `-shm`) is read, never the file the app has open, and the
files are copied from its `objects/`. It adds:

- every page, version (with its origin), file, thread and message, and each binding to a
  conversation of a Space agent;
- old comments with the app's own later renames applied (`board` anchors become `part`), and
  messages from before threads existed in one whole-page thread per page;
- a turn the app was following as failed, `interrupted`.

It skips, with the reason: a page whose name a page published here already has (the one here is
kept), and a binding to `wpages/editor` (the next message starts `space/page-editor`). It writes in
one transaction; a dry run counts and rolls back. A second run adds nothing (`import_key`). It
reads only: it does not stop, change or uninstall the app.

**Addresses change.** The app served pages on `http://127.0.0.1:9191/p/<name>/`; here they are on
the pages listener's (`http://127.0.0.1:8703/p/<name>/` by default). The import prints each page's
old and new address. The old ones work only while the app runs.

## Importing the Whiteboard app's boards

`space pages import whiteboard --from <its data folder, or a copy of main.db> [--dry-run]`
(`import-boards.ts`, `kinds/whiteboard/from-app.ts`): each board becomes a whiteboard page with its
pictures, placed as it was. The app is only read, from a copy; when it runs on another machine, take
the copy with `sqlite3 main.db ".backup copy.db"` there. Empty boards are skipped; anything that cannot be
carried over is listed. A second run adds a version to a board that changed in the app since, and keeps
a page that was changed here (`import_key` `whiteboard/<board id>`).

What looks different: the system's font instead of a handwriting one, pen lines of one width, filled
arrowheads, and a note takes the nearest of the pages' eight papers.

## As built

- `src/space/pages/`: `index.ts` (`Pages`: config, store, conversation, routes, the listener),
  `store.ts`, `objects.ts`, `sites.ts` (the listener's handler), `shell.ts`, `overlay.ts`,
  `chat.ts`, `prompt.ts`, `agents.ts`, `api.ts`, `left-out.ts`, `export.ts`, `import.ts`, `import-boards.ts`, `config.ts`,
  `origin.ts`, `zip.ts` (names by `../encoding.ts`), `errors.ts`, `kinds/` (one folder per kind).
- `src/web/pages/`: the view (`index.html`, `app.ts`, `threads.ts`, `ui.ts`, `i18n.ts`, `styles.css`
  on the Space Tiles kit) and each kind's viewer and public page (`kinds/<kind>/`).
- `src/web/Pages.tsx`: the panel's window; `src/cli/pages.ts`: the command.
- Tests moved with the code (`pages.test.ts`, each kind's tests, the view's i18n test), plus
  `import.test.ts` and `src/cli/pages.test.ts`.

## What is left out

- **The router does not route the pages listener**: a hostname is set by hand
  ([above](#a-hostname-for-the-pages)).
- **The view is the app's page, framed**, not panel components: it keeps its own i18n tables
  (`src/web/pages/i18n.ts`) and does not appear in the panel's host tabs as more than the window.
- **Behind an access layer** (Cloudflare Access in front of the panel's hostname), whether the layer's
  own cookie goes with a sandboxed page's requests for its CSS and images has not been checked.
- **Changing a page on another machine**: a hub reads peers' pages; a comment, an update, a rollback
  or a delete is made on the page's own machine ([above](#pages-on-other-machines)).

## What goes away

Once the import ran and the pages were checked here, on each machine that has the app:

1. `space pages import wpages` (a dry run first), and check the pages in the W-Pages window.
2. Point anything that links to `127.0.0.1:9191` at the new addresses (the import lists them).
3. `space app uninstall wpages` (its data directory stays until removed by hand).
4. Remove `wpages` from `SPACE_AGENT_CALLERS` where it was added.
5. Remove the app's skill copy (`skills/publish-page` in the app) from agents that listed it by
   path; the shared skill of the same name replaces it.
6. Later, delist it from the app store (ai-space-apps).
