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
| `GET /api/develop[?archived=1]` | `{ projects, sessions }`: the sidebar in one read |
| `GET /api/develop/projects` | `{ projects: [{ id, path, name, pinned, createdAt, missing, sessions }] }` |
| `POST /api/develop/projects` | `{ path, name? }` → 201 `{ project }`; 400 relative or not a directory, 404 missing, 409 added already |
| `PATCH /api/develop/projects/:id` | `{ name?, pinned? }` |
| `DELETE /api/develop/projects/:id` | forget it and its sessions → `{ sessions }` |
| `GET /api/develop/dirs?path=` | `{ path, parent, git, entries: [{ name, hidden, git }], truncated }` (the home directory without `path`) |
| `GET /api/develop/sessions?project=&archived=1` | `{ sessions }` newest first |
| `POST /api/develop/sessions` | `{ project, mode: "checkout" \| "worktree", branch?, title?, model?, permission?, effort? }` → 201 `{ session }` |
| `GET`/`PATCH`/`DELETE /api/develop/sessions/:id` | one session; `{ title?, pinned?, archived?, read?, model?, permission?, effort? }`; forget its row (its directory and transcript stay) |

A session as the routes answer it: `{ id, projectId, projectName, cwd, kind, worktreeId, branch, sid,
title, runtime, model, permission, effort, state, runId, pinned, archived, unread, missing,
createdAt, lastActiveAt }`.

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

The page reads `GET /api/develop` every 3 seconds while it shows, follows the open session's run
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
- **The Developer in the Chat window**: it is listed in `/api/agents` with the other built-in
  agents (the plan's "same model options"), so it shows as a tile and in the Chat window, where a
  turn is refused with 400 (no session). Hiding it there is left to part B or C.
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
  knowing; it then shows `missing` and refuses turns, as designed, but has no "recreate".
- The page polls; a later part that needs changes pushed should use the runs' `watch` stream.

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

## Transcript

The conversation column (`src/web/DevelopConversation.tsx`, `src/web/develop-transcript/`, the turn
model in `src/web/develop-turns.ts`). It replaces the seam table's `TextStep`, `ToolSteps`,
`ApprovalView` and `SteerStep`; `PersonTurn`/`AgentTurn` are now `PersonMessage`/`AgentTurn` in
`develop-transcript/Turn.tsx`.

**One model for history and the live run.** `TurnBuilder` reads Claude Code's records and stream
lines (and Codex's, as `codex-live.ts` maps them) into turns of steps: text, thinking, tools (a
sub-agent's under its call, by `parent_tool_use_id`), approvals, steering, compaction. History
comes from `GET /api/develop/sessions/:id/transcript`, which serves the session's Claude Code
record trimmed (user, assistant and `compact_boundary` lines only, sub-agent side files left out,
text clipped at 12k, a tool's input at 40k, the last 4,000 lines); another runtime's session falls
back to the agent's transcript route, with one-line tool inputs. The live run is the raw run
stream (`useDevelopRun`). The record has no `result` line, so a past turn has no tokens or cost; a
turn that just ended keeps them while the page stays open.

**The folded turn.** While running, the last 3 steps show and the earlier ones fold behind "N
earlier steps". Once ended, the work folds behind one line: "Worked for 42s · read 3 files, changed
2 files, ran 4 commands" (files counted by unique path; then searches, web, sub-agents, other
tools), or "Interrupted after…" / "Failed after…". The closing text stays outside the fold. Opening
or closing a fold (or a long diff or output) moves the scroll by however far the button moved, so
the reader's place holds.

**Renderers**, one file each, chosen by tool name (`Steps.tsx`), `GenericTool` otherwise: edits
(Edit, MultiEdit, Write, NotebookEdit, Codex's file changes and `apply_patch`) as a diff built from
the input, with the record's line numbers when it has a `structuredPatch`, +/− in the row, 24
lines before "Show all", and "Open file"; Bash and Codex commands (command, the last 8 lines of
output, exit status, time); Read, Grep, Glob and LS on one line with the count; WebFetch and
WebSearch; TodoWrite and Codex's plan (`turn/plan/updated`, sent as an `update_plan` call) as a
checklist; thinking as a quiet folded row; Task with its nested steps; `mcp__server__tool` (and
Codex's MCP calls) as server and tool. Replies are Markdown with code blocks split out, each with
its language and Copy; no syntax colouring.

**Approvals.** An inline card: Deny, Allow, and "Allow for this session" when the request offers
that scope (`scopes: ["session"]` on the approval request). Claude Code offers it when its
`can_use_tool` request carries `permission_suggestions`; the answer sends those back as
`updatedPermissions` with `destination: "session"`. Codex offers it on command, file and
permission approvals (`acceptForSession`, or `scope: "session"`). DeepSeek and Antigravity offer
none, so the button is left out. `POST /api/agents/:app/:agent/runs/:id/approvals/:rid` takes
`scope: "session"` with `allow` only.

**Turn furniture.** A compaction divider ("Context compacted on request · 84k tokens before"); a
footer with duration and model, plus tokens and cost from a live run's `result`; a changes card
under a turn that changed files (+/−, 5 files then "Show N more" past 7, Review); Copy on every
message; "Fork from here" on the last reply only, because the runtimes fork only from the latest
point ([sessions.md](sessions.md)). `POST /api/develop/sessions/:id/fork` (201 `{ session }`, 409
without a conversation) makes a new session on the same directory and settings whose row keeps
the conversation to copy (`fork_sid`); it shows that transcript until its first turn, which runs
with `--resume <sid> --fork-session` (Codex: `thread/fork`; DeepSeek cannot fork and fails the
turn).

**For the shell.** `DevelopConversation` takes `onOpenFile(path: string, line?: number)` and
`onReview(turnId: string)` (both no-op by default) and `onFork()`; `Develop.tsx` opens the Files or
Changes tab for them. Exported for the space above the composer: `DevelopWaitingStrip({ live })`
("Waiting for you: <what>", a click scrolls to the card) and `DevelopTodoBar({ turns, running })`
("3 of 7" with the current item; a click lists them).

**Taken from other projects** (read on GitHub, no code copied): Orca, folding only once a turn
settles and keeping the answer outside the fold; t3code, counting files by unique path and holding
the scroll by a row's offset; OpenChamber, the order of the summary's counts and leaving the to-do
list out of them; Paradev, the last few steps while running and the changes card ("Edited N
files", 5 then "Show N more"); Paseo, compaction rows that stay visible and a toggle that keeps
the same screen position.

### Verified / Not verified

Verified:

- `develop-turns.test.ts` (every pure function: turns from history and from live Claude Code and
  Codex lines, counts, the fold, diffs, to-dos, waiting); `develop-transcript/render.test.tsx`
  (each renderer, the turn, approvals with and without the session scope, the strip and bar, code
  blocks, English and Chinese) on recorded lines; `src/space/develop/transcript.test.ts` (the
  trimmed record, the route, fork from here through the chat route with the stand-in Claude Code);
  `live.test.ts` (the session scope offered and answered, both runtimes).
- The page on an isolated Server (verify-space) with a seeded session whose record holds edits,
  commands (one failed), a search, a read, a fetch, an MCP call, to-dos, thinking, a sub-agent, a
  compaction, an interrupted turn and a failed one: at 1440 and 375 px, English and Chinese,
  light and dark; a fold opened in place; a changed file opening Files and Review opening Changes;
  no console error.

Not verified:

- A live run against a real model (no sign-in on the isolated Server): the running turn, the
  approval card and the strip are covered by the render tests only; "Allow for this session" and
  fork from here against the real CLIs (covered by the stand-ins).
- A past turn's tokens and cost (not in the record); a past sub-agent's nested steps; Codex
  history beyond the agent transcript route's one-line inputs; Windows.
