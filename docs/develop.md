# Develop

A built-in page, **Develop** (开发), beside Orders, Inbox and Terminal: the person picks a directory
on this machine, talks to a coding agent that works in it, and sees the work. The plan, with what
other agent apps show and the order the parts are built in, is [dev/develop.md](dev/develop.md);
this doc says what is built.

| Page | What it is for | The person is |
| --- | --- | --- |
| Chat | talking to a bot: an app's agent, Space Assistant | the one who asks |
| Orders | an order the Director hands to the team and follows | the one who orders |
| Develop | working in a repository with a coding agent, hands on | the developer |

Status: part A of the plan (the foundation): projects and sessions with their routes and
`space develop` verbs, the per-session directory in the chat pipeline, the Developer agent, the page
with its three regions and phone layout, a working conversation and a plain composer. This machine's
directories only (no peers), no link to Orders, owner only.

## Data

In the Space's SQLite database (`src/space/develop/store.ts`); instants are unix milliseconds in the
tables and UTC ISO strings in the routes ([time.md](time.md)).

| table | columns |
| --- | --- |
| `develop_projects` | `id`, `path` (the real path, unique), `name`, `created_at`, `pinned` |
| `develop_sessions` | `id`, `project_id`, `cwd`, `worktree_id`, `sid` (the runtime's session), `title`, `runtime`, `model`, `permission` (`ask`, `edit`, `plan`, `full`), `effort`, `state` (how the last turn ended: `idle`, `done`, `failed`), `run_id` (the newest run), `pinned`, `archived`, `unread`, `created_at`, `last_active_at` |

- **A project** is a directory the owner added, by its real path, once. Removing it forgets it and
  its sessions' rows; no file is touched, and a worktree made for one of its sessions stays.
- **A session's directory is fixed when it is made**: the project's checkout (`cwd` = the project's
  path), or a new worktree of it made by the worktrees service ([worktrees.md](worktrees.md):
  `worktree_id` kept, the branch named by the person or `work-<…>`). The runtimes key a conversation
  by its directory, so a session never moves. A project that is a sub-directory of its repository
  gets the same sub-directory of the new worktree.
- **State** as the page shows it: `working` or `needs-you` (an approval or a question waits) while the
  session's newest run runs, else `failed` when the last turn failed, `done` when it ended and the
  page has not shown it yet (`unread`), else `idle`. The service follows the Developer's runs: a run
  that starts on the session's conversation (the person's turn, or one the agent started by itself)
  becomes its newest; its end sets `state` and `unread`. The page clears `unread` when it shows the
  session.
- **Title**: the first message's first line (cut at a word past 60 characters) when the session has
  none; renamed by the person afterwards.

## The agent

`space/developer` (Developer, 开发助手) is a built-in agent listed with the others
(`builtinAgentViews`), with the same model options. Its prompt (`src/space/develop/prompt.ts`) is
short: work in this directory (named), follow the repository's own AGENTS.md or CLAUDE.md, say what
you did, what you checked and what you did not verify. No skills of the Space's, no bus catalogue,
no memory (`BUILTIN_MEMORY`: `none`). Its default permission is **ask**: the chat route's default
mode, which in an interactive turn asks before an edit or a command that changes files. The page's
four permissions map to the chat route's `permissionMode`: ask → none, edit → `acceptEdits`,
plan → `plan`, full → `bypassPermissions`.

## The chat route

A Developer turn is an ordinary `POST /api/agents/space/developer/chat` with one more field,
`develop` (the session's id). Everything about where it runs comes from the session row, never from
the body:

- `develop` missing or not a number: 400. An unknown session: 404. A project removed, or a directory
  gone (a worktree removed by hand): 409 with what is gone; the session's view says `missing`.
- The turn's directory is the session's `cwd`, its prompt names it, and it continues the session's
  `sid` (a `sessionId` in the body that is not that one is a 400). The project's `.env` is **not**
  loaded into the agent's environment, unlike an app agent's directory.
- The chat session row (`chat_sessions`) records the directory in a new column, `cwd`, so the
  transcript read (`GET …/sessions/:sid`), the search index and a fork read the session where it
  runs; a live process is keyed by the turn's directory already ([runtimes.md](runtimes.md#live-chat)).
  A fork (`fork: true`) runs in the same directory and is a conversation of its own: the Develop
  session goes on with the one it copied.
- The runtime's session id of each turn is written back to the Develop session; the first turn's
  message names it.
- The chat sessions' retention keeps every conversation a Develop session continues.

Every other agent is unchanged: `cwd` is null on their rows and their transcripts, `.env`, prompt and
directory are read as before; a `develop` field in their body is ignored, and the sessions list
answers the same fields (`src/space/develop/develop.test.ts`).

A Developer turn started from the Chat window (no `develop`) is refused with 400 and the reason.

## Paths

`src/space/develop/paths.ts`:

- `inside(roots, path)`: a path resolved to its real path when it lies in one of the roots (a
  session's directory, its project's checkout); `..` and NUL refused first. Every route that takes a
  path for a session's files (the later parts: files, changes, `@` search) goes through it.
- `listDirs(path)`: the directory picker. It is the **one place the page looks outside its
  projects**, because it is how a project is chosen: the owner only, directories only (a symlink to
  one counts), names only, hidden ones marked and listed last, each marked when it is a git
  repository, at most 2,000. It never lists a file or reads one.

## Routes

The owner's only (an app's token, a turn's run token or any other credential: 403); writes from
another site's page are refused before (`guardBrowserWrites`).

| Route | |
| --- | --- |
| `GET /api/develop[?archived=1]` | `{ projects, sessions, limits, summary }`: the sidebar in one read |
| `GET /api/develop/projects` | `{ projects: [{ id, path, name, pinned, createdAt, missing, sessions }] }` |
| `POST /api/develop/projects` | `{ path, name? }` → 201 `{ project }`; 400 relative or not a directory, 404 missing, 409 added already |
| `PATCH /api/develop/projects/:id` | `{ name?, pinned? }` |
| `DELETE /api/develop/projects/:id` | forget it and its sessions → `{ sessions }` |
| `GET /api/develop/dirs?path=` | `{ path, parent, git, entries: [{ name, hidden, git }], truncated }` (the home directory without `path`) |
| `GET /api/develop/sessions?project=&archived=1` | `{ sessions }` newest first |
| `POST /api/develop/sessions` | `{ project, mode: "checkout" \| "worktree", branch?, title?, model?, permission?, effort? }` → 201 `{ session }` |
| `GET`/`PATCH`/`DELETE /api/develop/sessions/:id` | one session; `{ title?, pinned?, archived?, read?, model?, permission?, effort? }`; forget its row (its directory and transcript stay) |
| `POST /api/develop/sessions/:id/worktree` | make a removed worktree again on its branch → `{ session }`; 409 not a worktree session, or its directory is there |
| `GET /api/develop/summary` | `{ summary: { needsYou, working, failed, done } }`, what the tile's badge reads |
| `GET /api/develop/watch[?open=<id>]` | an event stream: the summary first, then `{ type: "session", id }` and `{ type: "summary", summary }` as states change; `open` is the session the page shows |
| `GET /api/develop/search?q=` | `{ hits: [{ session, title, seq, role, snippet }] }`: titles first, then transcript text, Develop sessions only, 30 at most |
| `GET`/`PATCH /api/develop/settings` | `{ notify: "all" \| "needs-you" \| "off" }` |

A session as the routes answer it: `{ id, projectId, projectName, cwd, kind, worktreeId, branch, sid,
title, runtime, model, permission, effort, state, runId, pinned, archived, unread, missing,
createdAt, lastActiveAt, usage, notice }` (`usage` and `notice`: [Usage and status](#usage-and-status)).

## The command

`space develop` ([cli.md](cli.md)): `ls`, `add PATH [--name]`, `rm PROJECT`, `sessions [ls]`,
`sessions new PROJECT [--worktree [--branch]] …`, `sessions show ID`, `sessions archive ID [--undo]`.
Golden transcripts in `src/cli/__golden__/develop.txt`.

## The page

A built-in tile, **Develop** (开发), after Orders; `/?page=develop`, `#develop`, and `#develop=<id>`
to open a session ([panel.md](panel.md#panel-links)). Three regions:

- **The sidebar** (`DevelopSidebar.tsx`): pinned sessions first, then each project (pinned projects
  first, then by name) with its sessions, newest first; archived ones only with "Show archived".
  A row has the status glyph Orders draws (spinner working, amber needs you, check done, red
  failed, grey idle), the title (bold while unread and not open) and the branch or "checkout";
  its menu renames, pins and archives. "Add project" opens the directory picker; a project's ＋
  (or its menu) makes a session on the checkout or on a new worktree with an optional branch name.
- **The conversation** (`DevelopConversation.tsx`): the transcript read from the session's own
  directory, the running turn as it streams, approvals and questions answered in place, Stop, and
  how a failed turn ended (the run's error). The message box (`DevelopComposer.tsx`): text, pasted,
  dropped or attached pictures (four at most), the model, effort and permission pills (kept on the
  session), Enter to send; while a turn runs Enter adds the message to it and Alt+Enter queues it
  until the turn ends (a message the turn cannot take is queued too).
- **The panels** (`DevelopPanels.tsx`): a tab strip, Changes, Files, Terminal and Pull request,
  each a placeholder naming the session's directory in this version.

The page reads `GET /api/develop` again on each piece of news from `GET /api/develop/watch` while
it shows ([Usage and status](#usage-and-status)), follows the open session's run
through the agent's run routes, and marks the open session read. On a window narrower than 1,100 px
the panels lie over the conversation (closed at first); on a phone (700 px or less) the sidebar is
a drawer behind the head's sessions button and the panels a sheet from the bottom.

## Decisions and deviations

- **Ids** are integers, as Orders' topics are.
- **State** is computed: a running run's state comes from the run registry, the ended state from
  the row. `done` shows only while unread, then the session is `idle`; a stopped turn is `idle`.
- **Unread** is set by the Server when a turn ends, so a turn that ends while no page is open
  still shows bold; the page clears it on the open session.
- **The title** is written by the Server from the first message, not by the page, so a session
  started by the command or by another tab gets one too.
- **A fork** of a Developer conversation runs in the session's directory but does not move the
  session to the fork's conversation.
- **The Developer in the Chat window**: left out of `/api/agents` unless the page asks with
  `?develop=1`, and out of the team's choices and delegation ([Usage and status](#usage-and-status)).
- **Deleting** a session or a project removes rows only. There is no route that removes a
  worktree or a directory; `space worktree rm` stays the way to remove a worktree.
- **A project in a sub-directory of its repository**: the worktree is of the whole repository, and
  the session works in the same sub-directory of it.
- **The real Claude CLI and `.env`**: the Server no longer adds a project's `.env` to the agent's
  environment. A runtime that reads a `.env` in its own working directory by itself (a Bun program
  does) would still see it; the tests run the stand-in with `--no-env-file` for that reason.

## For the parts that follow

The files and the seams parts B and C build on:

| Seam | Where |
| --- | --- |
| Routes and tables | `src/space/develop/` (`store.ts`, `service.ts`, `api.ts`); a new route goes in `api.ts` behind the same `owner` check |
| A path inside a session | `inside(roots, rel)` in `paths.ts`: every route that reads or writes a session's files resolves through it; roots are `[session.cwd]` (and the project's path for a checkout) |
| The turn's directory | `DevelopService.turn(id)`; the chat route's Developer branch in `src/space/agents/api.ts` (`opts.develop`) |
| The page's shell | `Develop.tsx`: what is open, the queue, the polling; regions are their own files |
| One turn, one step kind | `DevelopConversation.tsx`: `PersonTurn`, `AgentTurn`, `LiveTurn`, `EndedTurn`; `TextStep`, `ToolSteps`, `ApprovalView`, `SteerStep` (a diff in an edit step replaces `ToolSteps`' row) |
| The box | `DevelopComposer.tsx`: `/` commands and `@` files go here |
| A panel tab | `develop-panels/<Tab>.tsx` (`Changes`, `Files`, `Terminal`, `PullRequest`), given `{ session }`; listed in `TABS` in `DevelopPanels.tsx` |
| Pure rules | `develop-rules.ts` with `develop-rules.test.ts` |
| Fetches and types | `develop-api.ts` (mirrors `SessionView`; the page's bundle does not import the server) |
| CSS | `styles.css`, the "Develop" block: sections layout, sidebar, picker and new session, conversation, composer, panels, phone |
| Words | `develop.*` in `messages.ts`, English and Chinese |
| The command | `src/cli/develop.ts`, golden transcripts in `src/cli/__golden__/develop.txt` |

What the next parts will trip over:

- The Developer tile and its Chat window (above).
- `chat_sessions.cwd` is recorded for the Developer only; another agent's row keeps `null`, and
  the sessions list does not answer it.
- The terminal service opens its sessions in the workspace root; the Terminal tab needs a
  directory it is given (checked with `inside`).
- A worktree session's directory is removed by `space worktree rm` or `sweep` without the session
  knowing; it then shows `missing` and refuses turns, and offers "Recreate worktree" and archive.
- The page follows `GET /api/develop/watch`; a part that needs other changes pushed adds its news
  there.

## Verified / Not verified

Verified:

- `bun test src/space/develop/develop.test.ts`: real directories and git repositories, a real
  worktree, the chat route with the stand-in Claude Code: the directory from the row, `--resume`
  on the second turn, no project `.env`, transcripts read from the session's directory, another
  agent's directory, `.env`, prompt, `cwd` and sessions list unchanged; owner only; retention.
- `space develop` golden transcripts; `develop-rules.test.ts`; panel links; the built-in lists.
- The page on an isolated Server (verify-space) at 1440 and 375 px, English and Chinese, light and
  dark: adding a git repository through the picker, a checkout session and a worktree session
  (the worktree made beside it with its branch), pinning, the permission menu saving `edit`, the
  page as `/?page=develop`, the tile on Home, the phone drawer and sheet, and a turn: the isolated
  Server has no model sign-in, so the turn failed with the CLI's "Not logged in", and the page
  shows the message, the session's title from it, the red state and the run's error.

Not verified:

- An agent's reply, a running turn's live steps, approvals, questions, Stop, steering and the
  queue against a real model (no sign-in in the isolated Server); unread set by a finished turn
  while the page is elsewhere (covered by the service test only).
- Pictures sent with a turn; Windows.

## Usage and status

What a Developer turn costs, what limits it runs into, and how its state reaches the person.
Server: `src/space/develop/usage.ts` (reading a turn's lines), `status.ts` (`DevelopStatus`, the
hooks `DevelopService` calls), `inbox.ts` (the reply target), the status block of `store.ts`.
Page: `DevelopStatus.tsx` and `develop-status.ts`.

### Usage

When a Developer turn's run ends, `DevelopStatus` replays the run's lines and writes **one ledger
row** ([model.md](model.md#budgets)): app `space`, tag `develop.turn`, the runtime, the model the
runtime named (else the session's), backend `agent:<runtime>`, origin `run`, status `ok` or
`error`, and the four token kinds. The cost is the runtime's own figure for the turn, else the
tokens at the model's list price (`src/space/prices/`), else none. A fork of the conversation gets
its row too; a stopped turn gets one with what it had used.

What each runtime gives:

| Runtime | Tokens | Cost | Context | Limits |
| --- | --- | --- | --- | --- |
| Claude Code | the result line's `usage` (the turn's own) | `total_cost_usd`, a running total of the CLI process: the turn's share is the growth since the last result line of that conversation, or the whole when the process started with the turn; unknown otherwise, then the list price | the last assistant line's input, cache read and cache write; the window from `modelUsage.<model>.contextWindow` | `rate_limit_event` lines: `five_hour`, `seven_day…`, how full (0 to 1), the reset; a turn the CLI stops at a limit fails with its message |
| Codex | `thread/tokenUsage/updated`, passed through on the result line as the turn's share (codex-live) | none; the list price | `last.totalTokens` and `modelContextWindow` | none on the app-server; a limit is a failed turn whose error the failure classes read |
| DeepSeek Harness, agy | none | none | none | a failed turn's error |

The session row keeps running totals (`usage`): the four kinds, the cost and how many turns had
none (`unpriced`), the turns, the context after the last turn and its window, the model, and the
last turn alone (tokens, cost, duration). `usage` is `null` before the first turn ends.

### Budget and limits

The Space's daily budget ([model.md](model.md#budgets)) is checked before a Developer turn starts:
a refusal answers the chat route `429` with the budget's words and keeps a `budget` notice on the
session, shown at the top of the conversation with the time to the reset; nothing starts and no row
is written. A turn that starts clears it. A turn cut off by a limit (a rejected window, or an error
the failure classes call rate, quota or credit) keeps a `limit` notice with the reset. Other
agents' turns are not checked and write no row (tests say so).

`GET /api/develop` has `limits`: each runtime's windows last reported (kept a day when no reset is
known, across restarts in `develop_settings`), plus a runtime resting after a limit
([runtimes.md](runtimes.md)) as window `rest`. The sidebar's foot shows up to three, the hit ones
first, each with how full and the time to its reset, amber from 80 % and red when hit; nothing
when nothing is known.

### Status

States: `working` (a run going), `needs-you` (an approval or question waits), `done` (ended,
unread), `failed`, `idle`. The Server computes them when a run starts, changes and ends and keeps
them on the row (`status`), which `summary` counts. The page opens `GET /api/develop/watch` while
it is visible (closed after 5 s hidden, as the chat's streams) and reads the list again on each
piece of news, instead of the 3-second poll. The sidebar has a "Needs you" filter with the count;
the Develop tile has a badge with it (read every minute and on focus); the browser tab's title
starts with `(n)` while the page is open.

### Notifications

Sent with `notify` as app `space`, at most once per session and kind (keys `develop:<id>:needs`
and `develop:<id>:end`):

- when a session starts to need the person: level `warn`, the tool and its command;
- with the setting `all`, when a turn ends (`success`) or fails (`warn`), except a stopped one.

Not while the session is open in a visible page (the watch stream's `open`). The setting is in
the sidebar's foot: all, needs-you (default), off. The link is `#develop=<id>` and the reply target
is `{ kind: "develop", session }` ([notify.md](notify.md#replying-from-the-inbox)): a reply steers
the running turn or starts the next one, and an approval or question is answered from the inbox.

### Titles

After the first turn of a session with no title of the person's, a basic-tier call (tag
`develop.title`, 20 s, the Space's budget checked first) names it in a few words. A refusal, a
failure or an empty answer keeps the first line. A title the person set (`title_by = person`) is
never replaced.

### Search

The sidebar's search box asks `GET /api/develop/search`: titles first, then the session index's
transcript hits for the Developer, mapped to their sessions. A hit opens the session and scrolls to
the message.

### The Developer elsewhere

It works only with a session, so it is left out where it could only refuse: `GET /api/agents`
(and so the Chat window's list, Home's tiles and a peer's snapshot) unless `?develop=1`; the team's
choices and members (`memberable` in `src/space/team/store.ts`); delegation (`delegable`). Each
list is filtered where it is made, with tests.

### A removed worktree

A worktree session whose directory is gone says so with "Recreate worktree" and Archive.
Recreating runs `git worktree add <path> <branch>` on the same path and branch
([worktrees.md](worktrees.md#removing-one)); the runtimes keep a conversation by its directory, so
moving it to the checkout would lose it and is not offered.

### What was taken from where

Read through the GitHub API only; no code copied.

- **Orca**: state names (working, waiting for input, blocked, done, failed, idle) and a dot per row;
  the 5-hour and weekly windows in the status bar with a short window label and a compact reset
  time. Taken: the window labels and "resets in". Left: decaying states, monitoring.
- **emdash**: the row's trailing slot shows the agent's state while active, else the time; a
  notification per conversation with attention and complete kinds. Taken: the two kinds.
- **t3code**: Settle and Snooze; a Working section; snooze wakes early on approvals, questions and
  errors. Taken: needs-you overrides everything. Left: Settle and Snooze (archive and unread cover
  this version).
- **Paseo**: status dot buckets by attention reason (finished, error, permission); the Claude
  `rate_limit_event` read into 5h and weekly windows, shown as a usage item in the sidebar footer.
  Taken: the footer meter and the reading of that event.
- **OpenChamber**: a turn footer with model and duration; usage bars with resets; notifications
  for finish, error, question, permission. Taken: the per-turn figures kept as `lastTurn` (shown by
  the transcript and composer parts).

### Verified / Not verified

Verified:

- `bun test src/space/develop/status.test.ts`: recorded Claude Code lines (tokens, model, context,
  window; the per-process cost taken apart per turn), a rate limit line, a Codex result line;
  through the chat route with the stand-in Claude Code: the ledger row, the session's totals and
  limit windows, the model title and the person's title kept, a limit notice with its reset, the
  states with an approval waiting, the watch stream's news, the needs-you notification once with
  its reply target, an answer and a reply from the inbox port, no notification while open, the
  `all` setting, the budget's `429` and notice with the Space Assistant unchecked and unrecorded,
  title search, recreating a removed worktree, and the lists the Developer is left out of.
  `live.test.ts`: Codex's counts on its result line; `agents.test.ts`, `peers.test.ts`.
- `develop-status.test.ts`: the filter, the tab title, the reset time, the meter.
- An isolated Server (verify-space) at 1440 and 375, English and Chinese, light and dark. It has
  no model sign-in, so its Claude runtime was pointed at the test stand-in
  (`src/space/runtimes/testing-live.ts`) in its `runtimes.yaml`, and turns were played from
  recorded lines: one with usage, a cost and two limit windows, one cut off by a usage limit, one
  waiting for an approval; a Space budget of 1,000 tokens refused the next turn (`429`, notice
  shown) while the Space Assistant's turn ran; a worktree removed by hand showed the card. Seen:
  the meter, the notices, the filter and its count, search, the tab's `(n)`, the tile's badge,
  two inbox items with `reply: { kind: "develop" }`, the Developer absent from Home.

Not verified:

- A real model: Claude Code's `rate_limit_event` shape is the Agent SDK's, not seen from a signed-in
  CLI here; Codex's counts against the real app-server; per-turn cost with a CLI restarted between
  turns (no figure then, the list price instead).
- The stand-in answers every plain turn on one conversation id, so on that Server two sessions
  shared a run and the tile's badge counted one where the sidebar showed two; real CLIs give each
  conversation its own id.
- Recreating a worktree and the notification setting from the page (route and service tests only);
  a search hit scrolling to its message; Windows.

