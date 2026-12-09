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
