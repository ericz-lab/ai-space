# ADE capabilities: the plan

Status: a working plan for the `feat/ade` branch, removed or folded into the service docs when the
branch lands. It says what is built, in what order, by which contract, and which open-source
project each part was compared with.

## Why

ai-space already has what most agentic development environments (ADEs) lack: a Director that
delegates to a team, groups, a scheduler, several machines, a usage ledger. What it lacks is what
every ADE starts with: the platform knows which repository and branch a piece of work happens in,
shows its diff, takes comments on lines back to the agent, and follows the pull request. Today
that is a rule in the Engineer's prompt (`src/space/orders/prompt.ts`), and the platform knows
nothing about the worktree, the branch or the pull request.

The reference projects (read for how they solve it; no code is copied, and the AGPL/GPL ones are
read for behaviour only):

| Project | Licence | Read for |
| --- | --- | --- |
| `stablyai/orca` | MIT | worktree per task, diff notes back to the agent, PR checks, usage limits, bots' Markdown memory |
| `generalaction/emdash` | Apache-2.0 | worktrees, issue tracker intake, CI checks and merge in the app |
| `ParadevAI/Paradev` | MIT | diff line feedback, PR checks, automations on events |
| `earendil-works/pi` | MIT | the session tree: fork, clone, branch summary, searchable resume |
| `openchamber/openchamber` | check | session goals, multi-run on several models, usage and provider limits |
| `slopus/happy`, `getpaseo/paseo` | MIT / custom | answering an agent from a notification |
| `RunMaestro/Maestro` | AGPL (behaviour only) | finding and searching sessions, Auto Run |
| `gastownhall/gastown` | MIT | escalation, querying earlier sessions |

## How it fits ai-space

ai-space is not a developer's IDE and does not become one. The unit stays the **topic** (an order
and the conversation about it), the worker stays a **team member** the Director delegates to, and
the repository stays an app's `app-src/<app>/` or the platform's checkout. The additions hang on
those: a topic gets worktrees, a worktree gets a diff, comments and a pull request, a topic gets a
goal, a session gets a fork. Nothing asks the person to manage branches.

Rules for every part:

- One service directory under `src/space/` per new service, its doc in `docs/`, its line in
  `AGENTS.md` and its section in `docs/repository-map.md` (`scripts/agents-map.test.ts` checks).
- State goes in the Space's own SQLite database, with the table created by the store like the
  existing stores do; columns added later are added in place.
- A person reaches it in the panel (both languages, both themes, 1440 and 375) and with the
  `space` command; an agent reaches it with the `space` command under its run token.
- No new dependency unless the part cannot be done without one; say why in the commit body.
- Git and `gh` are run with `Bun.$`/`Bun.spawn`; `gh` missing or signed out is a state the part
  reports, not an error it throws.
- Each part ends with a "Verified / Not verified" section in its doc.

## The parts

### Wave 1 (independent)

**1. Worktrees** (`src/space/worktrees/`, `docs/worktrees.md`). The platform creates and records the
worktree of a piece of work. Contract the later parts build on:

- Table `worktrees`: `id`, `repo` (the main checkout, absolute), `path`, `branch`, `base_ref`,
  `base_sha`, `topic_id`, `delegation_id`, `agent`, `created_at`, `removed_at`.
- `space worktree add <repo> [--name <n>] [--base <ref>]` fetches, creates the worktree and the
  branch by the Engineer's existing rule (an app's `app-src/<app>-<name>/`, the platform's next to
  its checkout), records it, and prints the path. Under `SPACE_RUN_TOKEN` it is bound to the
  caller's delegation and topic. `ls`, `show <id>`, `rm <id>` (refuses a dirty tree without
  `--force`).
- `GET /api/worktrees?topic=<id>`, `GET /api/worktrees/:id`, `DELETE /api/worktrees/:id`; bus
  events `space/worktree.created|removed`.
- The Engineer's rules 2 and 7 use the command instead of raw `git worktree`; the Fix Engineer is
  not touched (its change is in flight on another branch).
- The topic shows its worktrees (repository, branch, ahead/behind, dirty) as a chip row.
- A sweep lists worktrees whose topic is archived or whose branch is merged, for removal by the
  person; nothing is removed by itself.
- As built: [worktrees.md](../worktrees.md) (with its departures: `POST /api/worktrees`, `--name`
  is also the branch, `space worktree sweep`, a delegate's turn gets a run token for these routes).

**2. Session fork and search** (`src/space/agents/`, `docs/chat-cards.md` or a new
`docs/sessions.md`). Fork a conversation from its latest point into a new session (Claude Code
`--fork-session`, Codex `thread/fork`, where the runtime has one; a runtime without it says so),
shown as "forked from"; a topic can be forked into a new topic. Search across every agent's
transcripts (an FTS5 index in SQLite fed from the transcripts the runtimes already keep), with
`GET /api/sessions/search?q=` and `space chat search`, and a search box in the panel that opens
the session at the hit. Retention stays; a session that is the parent of a kept fork is exempt.

  As built (`docs/sessions.md`): the fork is a field of the chat turn (`fork: true` with the
  `sessionId` to copy), not a route of its own, because a fork only exists once a turn runs on it
  (Codex's `exec fork` and Claude Code's `--fork-session` both take the turn's prompt); the panel arms
  it and the next message carries it. Claude Code and Codex fork; DeepSeek Harness and Antigravity
  answer 501. A topic forks with `POST /api/orders/topics/:id/fork` and `space orders fork`, its first
  order's turn being the fork. The index is FTS5 with the trigram tokenizer (Chinese without spaces),
  words of one or two characters go through `LIKE`; the route also takes `agent` and `limit`.

**3. A way back from the inbox** (`src/space/notify/`, `docs/notify.md`). The roadmap's
"Notification centre" row: a notification can carry a reply target (a topic, a chat session) and
declared actions; the inbox thread shows a reply box and the actions; a reply becomes an order in
that topic (or a message in that session), and an approval the topic waits on can be answered
from the thread. Orders' `needs-you` notification carries the target. Chat transports that can
receive (the Feishu bridge) are out of scope unless the route already exists. iOS push needs an
Apple key and a Mac and is not part of this branch.
*Built* as `docs/notify.md#replying-from-the-inbox` describes. Refined from the plan: the target is
`{ topic }` or `{ agent, session }` and an app names only its own agents; actions are at most
three, and one without reply text is published as `space/inbox.action` for its sender (an app has
no other way to be told); questions are answered like approvals (both are a run's approval
request); a delegate's approval on another machine stays on the Orders page; a reply, answer or
action that succeeds marks the thread done, and each is kept with its result (`inbox_replies`).

**4. Limits and budgets** (`src/space/model/`, `docs/model.md`). The roadmap's "Quotas" row and the
ADE habit of showing subscription limits: a daily budget per app (tokens or money) that turns a
call into `429 budget exceeded`, set in Settings and `space model budget`; the runtime status
shows, per runtime, when it last hit `quota`/`rate` and until when it rests (the data the
fallback already keeps), in the usage window and as a line on a topic whose turn fell back.

*As built* ([model.md](../model.md#budgets)): table `model_budgets` (an app's, or the Space's
with no app; tokens and/or USD; the IANA zone its day is counted in), `GET /api/model/budgets`,
`PUT|DELETE /api/model/budgets/space` and `…/apps/:app` (owner only), `space model budget
ls|set|clear`, and the form and bars at the top of Model usage. Refused: an app's `run` and
`image` calls, calls forwarded from another Space (by the Space's budget) and scheduled agent
tasks; counted and never refused: chat-widget turns and the Space's own calls. The runtime
status adds `lastLimit` per cell (kept after a success, seeded from the ledger at boot) to the
cells the fallback already keeps, shown in Model usage and `space model status`. Changed from
the plan: no line on a topic whose turn fell back, because topic and agent-chat turns run
through `src/space/agents/` without the model service's fallback and write no ledger row;
for the same reason no budget can count them yet.

**5. Agent memory** (`src/space/agents/`, `docs/app-spec.md`). `memory:` is parsed and not applied.
Apply it: `shared` is `<workspace>/memory/`, `app` is the app's own directory, `none` is nothing;
the mounted directory holds a `MEMORY.md` index and one Markdown file per fact, the agent is told
where it is and how to keep it, the index goes into the prompt (capped), and the panel shows and
edits the files. Plain files a person can read and correct, like Orca's bots and Pi.

*As built* (the contract is in [app-spec.md](../app-spec.md#memory); code in
`src/space/agents/memory.ts`, `memory-api.ts`, `src/cli/memory.ts`, `src/web/MemorySettings.tsx`):

- Directories: `shared` → `<workspace>/memory/`; `app` → `<workspace>/data/<app>/memory/`, chosen over
  a directory in the app's tree because a deploy replaces `apps/<app>/`, while `data/<app>/` survives
  it, is in the app's backup snapshot and is readable by the app's service; `none` → nothing.
- Every turn's system prompt gets a `--- Memory ---` section (directory, who shares it, the rules,
  then `MEMORY.md` cut at 200 lines and 12,000 characters, with a line when cut). Each fact file has
  a `name`/`description` frontmatter; the index has one `- [Title](file.md) — hook` line per file.
- The runtime is handed the directory as `ChatTurn.addDirs`: Claude Code `--add-dir` plus an
  `Edit(//<dir>/**)` allow rule, so it writes its memory even in the read-only default (not in plan);
  Codex `--add-dir` / a writable root, in the `workspace-write` sandbox only; DeepSeek Harness and
  Antigravity are not passed it. It joins the live-process fingerprint.
- Built-in agents: Space Assistant and the Director keep `shared`; the Engineer, the Fix Engineer and
  the Page Editor keep none (their lessons belong in the app's `AGENTS.md`). Scheduled agent tasks
  mount none.
- Routes `GET /api/memory`, `GET /api/memory/shared`, `GET|PUT|DELETE /api/memory/shared/:file` and the
  same under `/api/memory/apps/:app` (owner, 64 KB a file, flat `.md` names, links refused); deleting a
  fact drops its index line. `space memory [ls] / show / write / rm`. Settings › Memory (记忆) lists
  the scopes, a scope's files (index first, "not in the index" marked), and opens one to edit, save
  or delete (asked in a dialog); a new file is added there too.

Changed from the plan: the panel view is a Settings section per scope, not part of an agent's
view, since one memory is shared by several agents; the workspace memory is not
in a backup snapshot (the backup module snapshots apps' data and `space.db` only), which the roadmap
row now says.

Where the ideas came from (read, nothing copied):

- `stablyai/orca` (MIT), its bots: `MEMORY.md` as the index, one fact per line with details in
  `memory/<topic>.md`, "never store secrets", only the first 200 index lines loaded per session
  (`BOT_MEMORY_INDEX_LINE_CAP`), and a generated `AGENTS.md` telling the agent where its memory is.
  Taken: the 200-line cap, the index plus files, the rules in the prompt. Left out: `SOUL.md` (an
  agent's manifest `prompt` already says who it is), the nightly model-run tidy-up with checked
  operations and undo, the two-week re-add guard and the `forget` command that keeps provenance:
  each needs a scheduled model run or a history store, more than this part's scope; a later part
  can add a tidy-up as a scheduler task.
- `earendil-works/pi` (MIT): context files (`AGENTS.md`/`CLAUDE.md`, global then ancestors) loaded
  into named prompt sections that carry their path, and extensions that can change the sections.
  Taken: the memory is one named section that states its path. Left out: the ancestor walk and
  extensions (an agent's directory is fixed by its manifest).
- The plain-file convention of an index with one line per memory pointing at one Markdown file per
  fact (as Claude Code's own memory directories keep it): the shape of the directory and the
  frontmatter.

Verified:

- Unit and route tests: `src/space/agents/memory.test.ts` (names, caps, listing, links, size, delete
  with its index line), `memory-api.test.ts` (routes, traversal, links, 404/413; a turn through the
  chat route carries `--add-dir`, the `Edit` rule and the section for shared, app, none, Space
  Assistant, Director, Engineer), the runtimes' argument tests, `src/cli/memory.test.ts`,
  `src/web/memory-settings.test.ts`.
- Claude Code 2.1 by hand, outside the repository: with `--add-dir <mem> --allowedTools
  "Edit(//<mem>/**)"` in the default permission mode, a `-p` turn wrote a file in `<mem>` and was
  refused a write in its working directory. (A `Write(...)` rule is rejected by the CLI: only `Edit`
  rules match file writes.)
- The panel on an isolated Server (`verify-space`): Settings › Memory lists both scopes and the files,
  opens a file, saves an edit (file changed on disk), adds a file, deletes one through the dialog
  (file and its index line gone), switches to an app's scope; 1440 and 375, en and zh, light and dark.

Not verified:

- Codex writing the directory: its sandbox cannot start on the machine this was built on, so neither
  `--add-dir` in `workspace-write` nor the live writable root was seen working; they follow Codex's
  documented options.
- DeepSeek Harness and Antigravity CLI (not installed here), an agent's real reply using its memory,
  the prompt-cache cost of a changed index, peers (memory is per machine; the panel shows this
  machine's), and the Electron and phone clients.

### Wave 2 (on wave 1)

**6. Changes** (`src/space/worktrees/`, `src/web/`). `GET /api/worktrees/:id/diff` (files, hunks;
committed and uncommitted against `base_sha`); a Changes view on the topic; comments on lines,
kept as drafts in a table, sent together to the topic's agent as one message that quotes each
file, line and hunk (a steer while it runs, an order otherwise).

*As built* ([worktrees.md](../worktrees.md#changes)): `readDiff` in `src/space/worktrees/diff.ts` (committed, staged, unstaged and untracked against `base_sha`; the branch's commits once the directory is gone; binary and large files named, 3,000 lines / 256 KiB a file, 2 MiB in all, 500 files), `GET /api/worktrees/:id/diff`, `space worktree diff`; table `worktree_comments` and `…/comments*` routes; Send to agent is one order in the topic (`via: review`) whose message quotes each file, line range and hunk excerpt; a worktree whose delegation still runs is sent to the topic too, asking the lead to `say` it on. The view is a sheet opened from the worktree's chip. Reference reading (orca's batched notes, Paradev's gutter selection) and what was left out are in that section.

**7. Pull requests and checks** (`src/space/worktrees/`). The worktree row gains the pull request
(`pr_number`, `pr_url`, `pr_state`, `checks`), found by branch with `gh pr view` and refreshed on a
timer while open; the topic shows it; "Send failing checks to the agent" and "Send review
comments to the agent" write the message; `space/worktree.pr` events for the scheduler. Merging
stays with the Engineer's rule 6.
*Built* as [worktrees.md](../worktrees.md#pull-requests) describes: columns `pr_number`, `pr_url`,
`pr_state`, `pr_title`, three check counts, `pr_checked_at`, `pr_lookup`, `pr_error`; `POST
/api/worktrees/:id/pr/refresh` and `…/pr/send`; `space worktree pr <id> [--send checks|comments]`;
the PR chip; failing and merged notifications with the topic as reply target; the sweep's `merged`
from the PR's state. Changed from the plan: the Engineer's rule 7 keeps the worktree until the pull
request is merged or closed (it removed it once the PR was open, which would have ended the
following), and a send is an order `via: pr`.

**8. Orders from issues** (`src/space/orders/`). `space orders from-issue <url>` and a panel entry
open a topic from a GitHub issue (title, body, comments, link kept on the topic); a scheduler
task kind polls a repository for a label (default `space`) and opens topics for new ones, in plan
mode unless told otherwise; the pull request of the topic's worktree names the issue.
*As built* ([orders.md](../orders.md#issues)): `POST /api/orders/from-issue`, `space orders from-issue` and New
order's "From a GitHub issue" line; `order_topics.issue_url|issue_repo|issue_number`, shown as a link; the
issue fenced in the order as quoted material, with rule 8 of the Director's prompt and rule 11 of the
Engineer's (`Closes #n` only in the same repository). Changed from the plan: the watcher is the orders'
own ticker (`order_issue_watches`, `order_issue_seen`), not a scheduler task kind, because the
scheduler's targets are an app's endpoint, command or prompt file and this needs the orders service in
process; it is configured in Orders › Settings and `space orders issues`. The orders doc says which
ideas came from emdash, Orca, Warp and OpenHands and which were left out.

**9. Goals** (`src/space/orders/`). A topic can carry a goal (one sentence and a "done when"). When
its turn ends `done`, an evaluator call (basic tier) reads the goal and the reply and answers met
or not with a reason; not met starts one more turn with the reason, up to a cap (default 3, shown
as "2 of 3"), then the topic is `needs-you`. Off unless a goal is set.

As built: [orders.md](../orders.md#goals). A round is an order `via: "goal"` with a derived client id, so it keeps the topic's lead, mode and permission and is made once across a restart; groups take no goal; the check is tag `orders.goal` and is refused by the Space's budget; any failed check is `needs-you`, never a round.

### Wave 3

**10. Race** (`src/space/agents/delegations.ts`, on 1 and 6). `space delegate race <role>
--models a,b[,c]` starts the same brief on two or three models, each in its own worktree; the
results come back to the Director side by side, and the Changes view compares them; the person or
the Director picks one and the others' worktrees are offered for removal.

*Built* as [orders.md](../orders.md#race) describes: table `delegation_races` and `delegations.race_id|model`; `POST|GET /api/delegations/races`, `GET /api/delegations/races/:id`, `…/stop`, `…/pick`; `space delegate race <role> --models a,b[,c]`, `race show|stop|pick|ls`; each racer told its lane (its worktree `race-<race>-<lane>`, no push or pull request while racing, a report); the results held and delivered as one message `〔Race #N · role · state〕` once every racer ended, so a race costs one result-triggered turn; the race block on the topic with Changes per racer, a switch between them in the Changes sheet, the files side by side and Pick (the person's pick is told to the topic as an order `via: race`). Decided there: racers on another machine are refused, a failed racer ends alone, budgets do not reach a racer's turn (none counts the chat route yet), a restart settles the racers and delivers once, one race per topic at a time. Changed from the plan: a racer makes its own worktree under the name the platform gives it (the plan's "each in its own worktree" is a rule of its lane, not a worktree made for it), and the losers' worktrees are listed, not offered by a button (Remove stays the chip's own rule and `space worktree rm`). Reference reading (openchamber's Multi-run and Fusion, emdash's Best-of-N, Orca's recipe) and what was left out are in that section.

## Not in this branch

- Design Mode: Fix this already picks elements with their selector and cleaned HTML
  (`docs/feedback.md`).
- iOS push, containers and cloud sandboxes (the roadmap keeps a sandbox per app out), a kanban
  board (the projects that led with one are moving away from it), trackers other than GitHub.
