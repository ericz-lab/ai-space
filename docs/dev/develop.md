# Develop: the plan

Status: a working plan for the `feat/develop` branch, folded into `docs/develop.md` when the
branch lands. It says what the page is, what it shows, in what order it is built and by which
contract.

## What it is

A new built-in page, **Develop** (开发), beside Orders, Inbox and Terminal. The person picks a
directory on this machine, talks to a coding agent that works in it, and sees the work: the
changes, the files, a terminal.

It is not the chat window and not Orders:

| Page | What it is for | The person is |
| --- | --- | --- |
| Chat | talking to a bot: an app's agent, Space Assistant | the one who asks |
| Orders | an order the Director hands to the team and follows | the one who orders |
| Develop | working in a repository with a coding agent, hands on | the developer |

First version: this machine's directories only (no peers), and no link to Orders (a topic's
worktree is not opened here, a session here is not handed to the Director). Owner only.

## What the others show

Read on 2026-12-09 in the code and docs of Orca, t3code, emdash, OpenChamber, Paradev, Paseo and
Happy (no code copied; Warp, Maestro and cmux for behaviour only). What at least three of them
show, which is what this page shows:

- **Layout.** A sidebar grouped by project with sessions (and worktrees) under each; a pinned
  section; one status glyph per row; unread in bold; branch, diff `+/-` and a pull request badge on
  the row; the conversation in the centre; a right panel with tabs; on a phone the sidebar is a
  drawer and the panels are sheets.
- **Transcript.** A turn's work folded into "Worked for 42s · read 3 files, changed 2, ran 4
  commands" (while it runs: the last few steps); a row per tool that expands; live, clamped bash
  output; an edit as an inline diff with `+/-` and "open file"; the plan or to-do list inline and
  pinned above the composer; an approval as an inline card (Allow, Allow for this session, Deny);
  a question in the same place; sub-agent rows; a divider where the context was compacted; a
  footer per turn (duration, tokens, cost, model); per message: copy, fork from here, rewind to
  here (with the files).
- **Composer.** `@` finds files; `/` lists commands and skills; a model and effort picker that can
  change in the middle of a session; a permission pill (ask, edit, plan, full); paste and attach
  images; Enter while a turn runs adds to it and Alt+Enter queues, with the queue shown, editable
  and reorderable; Stop; voice input; ↑ for earlier prompts; a draft kept per session; a ring that
  shows how full the context is, opening tokens, cost and "compact now".
- **Panels.** Changes (scopes: this turn, uncommitted, against the base; comments on lines sent to
  the agent), Files (tree and viewer), Terminal (in the session's directory), Preview (a page of
  the project, with picking an element for the agent), Pull request and checks.
- **Lifecycle.** New session: project, then its checkout or a new worktree, then model; a title
  written from the first message; rename, pin, archive, search; fork; the same session as chat or
  as the raw CLI in a terminal; a notification when a session needs the person or ends.
- **Status.** working, needs you, done (unread), failed, idle; the runtime's limit windows where
  the runtime reports them.

Where they differ, this page takes:

| Decision | Taken | Why |
| --- | --- | --- |
| Sidebar grouping | by project, with Pinned on top and a "Needs you" filter | the most common; the filter is what a phone wants first |
| Approvals | inline card, plus a strip above the composer that jumps to it | inline is the habit; the strip keeps it in thumb reach |
| A running turn | the last steps while it runs, counts by kind once it ended | quiet while reading, a summary afterwards |
| Edits | inline diff in the row, and a changes card under the turn with Review | Review opens Changes at "this turn" |
| Send while running | Enter adds to the turn, Alt+Enter queues | what Orders already does |
| Cost and tokens | turn footer and the ring's popover | no separate page: the usage window exists |
| Phone | the same page: drawer and sheets | the panel is one web page for every client |

## How it fits ai-space

- **Service** `src/space/develop/` with its doc `docs/develop.md`, its line in `AGENTS.md` and its
  section in `docs/repository-map.md`. State in the Space's SQLite database.
- **Projects** are directories the owner added (`develop_projects`: `id`, `path` (real path),
  `name`, `created_at`, `pinned`). Nothing outside an added project is read, listed or written by
  this page's routes; every path a route takes is resolved and checked to be inside its project
  (or one of the project's recorded worktrees).
- **Sessions** (`develop_sessions`: `id`, `project_id`, `cwd`, `worktree_id`, `sid` (the runtime's
  session), `title`, `runtime`, `model`, `permission`, `effort`, `state`, `pinned`, `archived`,
  `unread`, `created_at`, `last_active_at`). A session's directory is fixed when it is made: the
  runtimes key a conversation by its directory.
- **The agent** is a new built-in, `space/developer` (Developer, 开发助手): a short prompt (work in
  this directory, follow the repository's own AGENTS.md or CLAUDE.md, say what you did and what
  you did not verify), no skills of the Space's, no memory, default permission **ask**. Its turn
  takes its working directory from the session row, never from the request body. The chat
  pipeline (`src/space/agents/api.ts`) learns a per-session directory: `chat_sessions.cwd`, used
  by the turn, the transcript read and the search index; the project's `.env` is **not** loaded
  into the agent's environment.
- **Reused as they are**: the run registry, event stream, approvals, steer and stop routes; the
  drawing pieces (`RunSteps`, `WorkStep`, `ToolGroup`, `ApprovalStep`, `QuestionStep`,
  `chat-steps.ts`, `run-follow.ts`, `mdHtml`); worktrees, `readDiff` and the comments service;
  the pull request tracker; the web terminal (still behind `SPACE_TERMINAL_ENABLED`); the session
  fork and the search index; the inbox reply target.
- **New**: the page, the per-session directory, a directory picker and a file tree limited to
  projects, file search for `@`, the tool renderers this page needs (edit as a diff, live bash,
  to-do list, thinking), usage read from the runtime's result line and written to the ledger as
  a row per turn (so budgets see them), checkpoints.
- Rules as for every part: both languages and both themes, 1440 and 375, `bun run check`, the
  panel proved with the `verify-space` skill, no new dependency without a reason in the commit.

## The order

**A. Foundation** (one piece of work, everything else stands on it): the service, projects and
sessions with their routes and `space develop` verbs, the per-session directory in the chat
pipeline, the Developer agent, the built-in tile and page with its three regions and phone
layout, the new-session flow (project, checkout or new worktree, model), a working conversation
with the existing drawing pieces and a plain composer (send, add, queue, stop, model, effort,
permission, images), session status and unread, title from the first message, rename, pin,
archive.

**B. In parallel, on A**, each in files of its own:

1. **Transcript**: the folded turn and its summary, renderers per tool (edit diff, bash, read,
   search, to-do, thinking, sub-agent, MCP), the pinned plan, the compaction divider, the turn
   footer with usage, the changes card under a turn, message actions (copy, fork from here),
   "Allow for this session", the approvals strip.
2. **Composer**: `@` files, `/` commands and skills, ↑ history, drafts, the queue shown and
   edited, voice input, the context ring with its popover, the model changed mid-session.
3. **Panels**: Changes for any project directory with its scopes and comments sent to the
   session, Files (tree, viewer with line numbers, open from a tool row), Terminal in the
   session's directory, Pull request and checks when the session has a worktree.
4. **Usage and status**: the ledger row per turn and the session's totals, the runtime's limit
   windows, notifications with the session as reply target, the sidebar's "Needs you" filter and
   counts, search across this page's sessions.

**C. On B**:

1. **Checkpoints and rewind**: the files' state recorded before each turn, "rewind to here"
   (conversation, files, or both) and its undo.
2. **Chat or CLI**: the same session opened as the raw CLI in the terminal panel and back.
3. **Preview**: a panel that shows a page of the project (a URL the person gives, or the app's
   own hostname when the project is an app) with picking an element for the agent.
