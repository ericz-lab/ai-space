# Worktrees: the platform knows where a piece of work happens

Status: implemented (`src/space/worktrees/`, `src/cli/worktree.ts`, `src/web/orders/OrdersWorktrees.tsx`). Part 1 of the development capabilities ([orders.md](orders.md#background-development-capabilities): why, the reference projects, what was left out). A race across models (part 10) gives each racer a worktree of its own and compares them, as [Races](#races) describes. Pull request tracking (part 7) is built as [Pull requests](#pull-requests) describes. The Changes view (part 6: the diff, comments on its lines, sent to the agent) is built as [Changes](#changes) describes.

## Problem

The Engineer works in a new git worktree for every piece of work ([orders.md](orders.md#phase-2-as-built)). Until now that was a rule in its prompt: it ran `git fetch` and `git worktree add` itself, and the platform knew nothing of the worktree. The topic could not show where the work was, nothing could read its diff or find its pull request, and a worktree nobody removed stayed on disk unnoticed.

## Shape

The platform makes the worktree and keeps the record; the agent asks for one with a command.

```
Engineer's turn ── space worktree add notes --name fix-save ──▶ POST /api/worktrees (its SPACE_RUN_TOKEN)
                                                                   │ the Server: fetch, branch, git worktree add, record
                                                                   ▼
            app-src/notes-fix-save/ on branch fix-save   ◀── prints the path, #id; bound to its delegation and topic
                                                                   │
            the topic's chip row in Orders, space worktree ls, space/worktree.created on the bus
```

Git runs in the Server's process (`Bun.spawn`, no shell), for the person and for an agent alike, so there is one implementation. The CLI is a client of it, like every other verb ([cli.md](cli.md)).

## Record

Table `worktrees` in `space.db` (`src/space/worktrees/store.ts`), one row per worktree made, kept after removal:

| column | meaning |
| --- | --- |
| `id` | the worktree's number (`#4`) |
| `repo` | the repository's main checkout, absolute |
| `path` | the worktree's directory, absolute |
| `branch` | the branch made for it (the name) |
| `base_ref` | what the branch was cut from as written (`origin/main`, `main`, a tag) |
| `base_sha` | the commit `base_ref` named at that moment: what a diff is read against, until the branch takes in a newer one ([The diff](#the-diff)) |
| `topic_id` | the Orders topic it belongs to, or null |
| `delegation_id` | the delegation whose turn made it, or null |
| `agent` | the agent whose turn made it (`space/engineer`); null when the person did |
| `created_at`, `removed_at` | instants in ms; `removed_at` null while it exists |
| `pr_number`, `pr_url`, `pr_title`, `pr_state` | the branch's pull request as last found (`open`, `draft`, `merged`, `closed`); null until one is ([Pull requests](#pull-requests)) |
| `pr_checks_passing`, `pr_checks_failing`, `pr_checks_pending` | its head commit's checks, counted |
| `pr_checked_at`, `pr_lookup`, `pr_error` | when `gh` was last asked, what it found (`found`, `none`) or why it could not look (`gh-missing`, `signed-out`, `no-github`, `rate-limited`, `error`), and its complaint |
| `pr_held`, `pr_tip` | the newest commit of the branch seen in that pull request, and the branch's tip at the last lookup ([Whose it is](#whose-it-is)) |

A later part adds its columns in place: the store's `ADDED` list, as `delegations` does.

## Making one

`add` (`WorktreeService.add`):

1. **The repository.** An app's name means `<workspace>/app-src/<app>/` (missing: "clone the app's repo: there first"); anything else must be an absolute path, which the CLI makes from a relative one where it was typed. Any directory of the repository works, including another worktree of it: the main checkout is found through `git rev-parse --git-common-dir`. A bare repository, a directory outside git, or a checkout whose repository is not its `.git` directory is refused.
2. **The base.** `--base <ref>` as given, after fetching that one branch when the ref is `<remote>/<branch>` of a remote the repository has. Without it: `git fetch` of `origin` (else the first remote), then the remote's `HEAD` (`refs/remotes/<remote>/HEAD`), else `<remote>/main`, `<remote>/master`; with no remote, the local `main`, `master`, else the main checkout's branch. The fetch runs without tags, without writing `FETCH_HEAD` and without starting auto maintenance, never asks for a password (`GIT_TERMINAL_PROMPT=0`, no askpass, `ssh -o BatchMode=yes`) and stops after 60 s. A fetch that fails is not an error: the branch starts from what was fetched last, and the answer carries `fetched: false` and a `warning` the CLI prints on stderr. The ref is resolved to its commit (`base_sha`) once, here.
3. **The name.** `--name`: 1 to 48 of `a-z 0-9 . _ -`, starting with a letter or digit, no `..`, not ending in `.` or `.lock`. It is both the branch and the directory's suffix. Without one: `topic-<id>`, else `delegation-<id>`, else `work-<seconds in base 36>`, with `-2`, `-3`, … added until the directory and the branch are both free. A name given that is taken is refused (409 `path-taken` / `branch-taken`).
4. **The path.** `<main checkout>-<name>`, beside the main checkout: `app-src/<app>-<name>/` for an app (where the app-fix skill's scope check expects it), `~/code/ai-space-<name>/` for a checkout at `~/code/ai-space`. This is the Engineer's existing rule, now applied by the platform.
5. **Create.** A registration of that path whose directory is gone would block it, so it is dropped (`git worktree remove --force <path>`; not `git worktree prune`, which would also forget a worktree on a disk that is away), then `git worktree add --no-track -b <name> --end-of-options <path> <base_sha>`. No upstream is set: the Engineer pushes its branch by name. Git must list the new path afterwards; if it fails or does not, what this call made (directory, branch) is removed again, and the refusal names git's `fatal:` line, the time limit, or the repository's `post-checkout` hook with its last line. The limit for making or removing a worktree is 10 minutes (a large checkout, LFS, a hook that installs packages) and ends the hook with git; what a hook leaves running in the background does not hold the answer.
6. **Record and publish** `space/worktree.created`.

Adds and removes in one repository run one at a time in the Server, so two turns do not trip over git's locks.

Nothing is copied into the new tree: no `.env`, no `node_modules`. The agent installs what the repository's AGENTS.md says (`bun install`), and secrets stay where they are ([orders.md](orders.md#trust)).

## Status

Read from git whenever a worktree is shown (`WorktreeService.status`), never stored:

| field | from |
| --- | --- |
| `exists` | the directory is there |
| `head` | `refs/heads/<branch>`; null when the branch is gone |
| `dirty` | `git status --porcelain` entries: changed and untracked files (ignored files do not count) |
| `ahead`, `behind` | `git rev-list --left-right --count <base_ref>...<head>`; null when either side is gone |
| `merged` | `head` moved past `base_sha` and `ahead` is 0: every commit of the branch is on the base ref now (a merge or a fast-forward). A squash merge is not seen here; the pull request's `merged` state is ([Pull requests](#pull-requests)) |

`behind` and `merged` are as fresh as the base ref is, so as the last fetch of that repository.

## Removing one

`rm` (`WorktreeService.remove`) checks that git lists the path as a worktree of that repository (409 `not-listed` otherwise, and nothing is deleted) and, unless `--force`, refuses a tree an agent works in or that would lose something:

- **an agent at work in it**: 409 `working`, naming it. That is the conversation the worktree was made in, while its turn runs (the delegate's, also when it was continued as a later delegation; the topic lead's), or a Develop session in the directory with a turn running or its CLI open. The delegate's or lead's turn that asks does not count, so it removes its own worktree; a Develop session's turn is not told apart, so its session is ended first. An agent that was only told to work in another's worktree is not known here;
- **changed or untracked files**: 409 `dirty`, naming up to five;
- **commits nothing else holds**: 409 `unheld-commits`. What HEAD reaches and no branch, tag or remote-tracking ref of the repository does (`git rev-list HEAD --not --branches --tags --remotes`): commits made on a detached HEAD, or while a rebase waits. Git deletes the worktree's HEAD and its reflog with the directory, so nothing would lead to them any more. The refusal counts them, names up to three and says how to keep them (`git branch NEW-NAME` in the worktree, or finishing the rebase). A detached HEAD on a commit some ref holds is no obstacle;
- **a rebase, merge, cherry-pick or revert not finished**: 409 `in-progress`; its state (what is left to do, an autostash) lives in the worktree's own git directory.
- **work only a submodule holds**: 409 `unheld-commits`, naming the submodule. A linked worktree has its own copy of each submodule's repository, deleted with it, so its branches do not outlive the directory as the worktree's own do: every commit in it (a stash is one) must be on a remote branch or a tag of the submodule. A changed file in a submodule makes the tree `dirty`, whatever `submodule.<name>.ignore` says. Git itself refuses every tree with a checked-out submodule; once these checks pass, the removal is run with git's `--force`.

Commits HEAD has already left (an amended one, a detached one after a switch back to the branch) are only in the reflog and are not checked. Then it runs `git worktree remove [--force]`. A directory already deleted by hand has its registration dropped, no other's, and is recorded as removed. **The branch stays**: its commits and its pull request outlive the directory. The row keeps `removed_at`; removing again is 409 `removed`. Publishes `space/worktree.removed`.

`restore` (`WorktreeService.restore`, used by a Develop session whose worktree was removed: [develop.md](develop.md#a-removed-worktree)) makes a removed tree again: it refuses when the path exists or the branch is gone, drops the old registration, runs `git worktree add <path> <branch>` and clears `removed_at`.

## The sweep

`space worktree sweep` and `GET /api/worktrees/sweep` list the worktrees not removed that can go, each with why: `topic-archived` (its topic is archived), `merged` (by git, or its pull request is merged and holds the branch's last commit, which also covers a squash merge), `missing` (the directory is gone). Nothing is removed by itself; the person removes one with `space worktree rm` or Remove on its chip.

## Who may call

The routes are under the gate's `self` policy and check their callers, like the delegation routes ([orders.md](orders.md#who-may-call)):

- **The owner** (the panel, the operator's token; under `SPACE_AUTH=builtin` the owner's session) reads, adds and removes every worktree, and may give `topic` when adding.
- **A turn's run token.** Every conversation has one ([orders.md](orders.md#who-may-call)). `DelegationService.bindingOf` binds it: a delegate's to its delegation and the topic of the conversation all of it started from; a topic lead's to its own session's topic. What such a turn adds carries that topic, delegation and agent (it cannot give another `topic`: 403); it lists, reads and removes only the worktrees of its topic, or of its delegation when it has no topic (403 for another's). The sweep is the owner's. A token whose turn ended is 401.
- **A turn of neither** (a chat with Space Assistant or an app's agent) reaches every worktree, as `space worktree` in the person's own shell does; what it adds carries its agent. What is the person's alone (the sweep, the comments on a diff, sending a pull request's checks or comments) is refused to it as to every turn.
- An app's token is refused (403).

The Engineer may run `space worktree add`, `ls` and `show` without an approval (`ENGINEER_TOOLS`, Claude Code's allowed tools); `rm` stays under its permission setting, since `--force` loses files.

## Routes

| route | who | body / query | answer |
| --- | --- | --- | --- |
| `GET /api/worktrees` | owner, token | `topic`, `delegation` (owner only), `all=1` with removed ones | `{ ok, worktrees }`, newest first, each with `status` while not removed |
| `POST /api/worktrees` | owner, token | `{ repo, name?, base?, topic? }` (`topic` owner only) | 201 `{ ok, worktree, fetched, warning? }` |
| `GET /api/worktrees/sweep` | owner | | `{ ok, worktrees }`, each with `sweep: [reason]` |
| `GET /api/worktrees/:id` | owner, token | | `{ ok, worktree }` |
| `DELETE /api/worktrees/:id` | owner, token | `force=1` | `{ ok, worktree }`; 409 `working`, `dirty`, `unheld-commits`, `in-progress`, `not-listed`, `removed`, `git` |
| `POST /api/worktrees/:id/pr/refresh` | owner, token | | `{ ok, pr }`, looked up now ([Pull requests](#pull-requests)) |
| `POST /api/worktrees/:id/pr/send` | owner | `{ what: "checks" \| "comments" }` | `{ ok, order, checks }` or `{ ok, order, comments }`; 409 `no-topic`, `none`, `no-failing-checks`, `no-comments`, or the lookup's state |

A worktree as answered (`WorktreeView`, `src/space/worktrees/service.ts`): `id, repo, repoName, path, branch, baseRef, baseSha, topicId, delegationId, agent, createdAt, removedAt` (ISO strings), `status?: { exists, head, dirty, ahead, behind, merged }`, `sweep?`, `pr?` (once looked up: `{ lookup, error, number, url, title, state, checks: { passing, failing, pending } | null, checksState, checkedAt, following, held }`). Refusals are `{ ok: false, error, reason? }` with `reason` one of `bad-repo`, `no-repo`, `not-git`, `bare`, `layout`, `bad-base`, `no-base`, `bad-name`, `path-taken`, `branch-taken`, `working`, `dirty`, `unheld-commits`, `in-progress`, `not-listed`, `removed`, `git`.

For the later parts, in process: `WorktreeService.get(id)`, `list({ topicId?, delegationId?, removed? })`, `view(w)`, `status(w)`, `add(input, binding)`, `remove(id, { force })`, `sweep()`; the git runner `git(cwd, args, timeoutMs?)` in `git.ts`. A diff reads `repo`, `path`, `branch` and `base_sha` of the row.

## The command

```
space worktree add  REPO [--name NAME] [--base REF] [--topic ID]
space worktree ls   [--topic ID] [--all]
space worktree show ID
space worktree rm   ID [--force]
space worktree sweep
space worktree pr   ID [--send checks|comments]
```

In an agent's turn the CLI sends `SPACE_RUN_TOKEN` to `SPACE_API_URL`, both from the turn's environment; otherwise the operator's token as every verb does. `add` prints the path alone on its first line (`cd "$(space worktree add notes --name x | head -1)"`), then `Worktree #N: branch … from … at <sha>; topic #T, delegation #D.` `--topic` is the person's (a usage error under a run token). `rm` exits 1 with the server's sentence when the tree is dirty or holds commits nothing else does. `sweep` uses the operator's token always. `--json` prints the route's answer.

## Events

| event | when | data |
| --- | --- | --- |
| `space/worktree.created` | a worktree was made | `{ id, repo, path, branch, base, baseSha, topic?, delegation?, agent? }` |
| `space/worktree.removed` | one was removed (its branch stays) | `{ id, repo, path, branch, topic?, delegation?, forced }` |
| `space/worktree.pr` | its pull request was found, changed state, or its checks changed state | `{ id, repo, branch, topic?, number, url, title, state, checks, passing, failing, pending, was }` ([Pull requests](#pull-requests)) |

Declared in `src/space/bus/builtin.ts` with the other events of ai-space itself ([events.md](events.md#events-of-ai-space-itself)).

## The Engineer's rules

Rules 2 and 7 of the Engineer's prompt (`src/space/orders/prompt.ts`) now use the command: rule 2 makes the worktree with `space worktree add <repo> --name <name>` and continues in an existing one of the topic (`space worktree ls`) when the brief continues that work; raw `git worktree add` only when the command is missing or refused, said in the report. Rule 7 keeps it while the pull request is open (the platform follows the pull request and may send its failing checks back to the topic, and that work continues there; `space worktree pr <id>` shows the state now) and removes it with `space worktree rm <id>` once the pull request is merged or closed, committing or explaining what would be lost. The Engineer may run `space worktree pr` without an approval; `--send` is refused under its token. The Fix Engineer (`space/ui-fixer`, `src/space/feedback/`) is unchanged: it works on the checkout's main branch.

## In the panel

A topic's worktrees are a chip row under its title bar in Orders (`OrdersWorktrees.tsx`, `GET /api/worktrees?topic=<id>`): for each, the repository's directory name, the branch, ↑ahead ↓behind (named in full for a screen reader and on hover, with the base ref), "N uncommitted", "merged", "directory gone" or "branch gone". Hovering the repository or branch shows the path and the base. A worktree whose branch has a pull request has a second chip after its own ([Pull requests](#pull-requests)). A worktree that can go (merged, its directory gone, or its topic archived) and has no uncommitted files offers Remove, which asks on the first click ("Remove? The branch stays") and removes on the second; a refusal ([Removing one](#removing-one)) is shown under the chips, in full. The row is read again when the topic changes and every 20 s while the topic is working; it is absent when the topic has no worktree. It wraps rather than scrolls, so every chip is seen at a phone's width. English and Chinese strings are in `messages.ts` (`orders.worktree*`).

## What came from where

Read for behaviour; no code copied.

- **`generalaction/emdash`** (Apache-2.0; `packages/core/src/runtimes/workspace-registry/node/create-worktree.ts`, `delete-worktree.ts`, `runtimes/git/node/repository/git-repository.ts`): `--no-track` on the new branch; `--end-of-options` before paths and refs, and refusing a ref that starts with `-`; a targeted fetch of one remote branch into its remote-tracking ref, without tags, `FETCH_HEAD` or auto maintenance; never prompting (`GIT_TERMINAL_PROMPT=0`, empty askpass, `GCM_INTERACTIVE=never`) and the C locale; the remote's default branch from `refs/remotes/<remote>/HEAD`, verified to resolve; pruning a stale registration before adding; checking git lists the worktree after creating it and rolling back what the attempt made when not; before removing, checking the path is a registered worktree of that repository, and pruning after. Left out: its stage pipeline, path-identity registry, adoption of worktrees made outside it, concurrency budgets and per-project preserve patterns (one Server and a handful of worktrees need none of it); its "stale is fine, fetch only when the ref does not resolve" (the Engineer's rule has always been to fetch first, so a branch starts from the current default branch); its removal without a dirty check (here the Server refuses a dirty tree, since the caller may be an agent and not a person looking at a confirmation).
- **`stablyai/orca`** (MIT; `docs/site/content/docs/model/worktrees.mdx`, `src/main/git/worktrees/creation/`, `removal/`): a worktree per task with a base ref (usually `origin/main`) and a start-from ref that may be another branch, a commit or a remote branch fetched first (`--base`); the branch kept when the directory goes, with its commits ("preserved branches"); worktrees tied to their task and shown on it; cleanup that previews before anything is removed (here the sweep only lists, and removal is always the person's or the turn's own call). Left out: background creation with a progress row (an agent needs the path before it can go on, and creation takes seconds); shared or copied gitignored paths (`.worktreeinclude`, shared `node_modules`): copying `.env` into worktrees is what the Engineer is told never to do; automatic cleanup rules (nothing is removed by itself here); deleting the branch with the worktree; the check for ignored files a removal would lose (an Engineer's worktree holds no copied secrets, and `node_modules` is regenerable).

## Departures from the first design

- **`POST /api/worktrees`** is a route of its own: the first design named only `GET` and `DELETE`, but `space worktree add` needs a route by the CLI's rule (one implementation, in the service).
- **`--name` is also the branch.** The first design left the branch's name open; one name for both keeps the directory and the branch matched.
- **`space worktree sweep` and `GET /api/worktrees/sweep`** are where the sweep is listed; the panel offers Remove on the chips of the worktrees the sweep would list.
- **A delegate's turn gets a run token**, as every conversation does since ([orders.md](orders.md#who-may-call)): binding a worktree to the caller's delegation needs one.
- **`merged` misses a squash merge.** Part 7's pull request state covers it.
- A delegate on another machine runs there, with that machine's own Server and record: its worktrees are not bound to this Space's topic.

## Verified

- `src/space/worktrees/worktrees.test.ts`, on real repositories in a temporary folder (a bare upstream, an app's clone under `app-src/`, a repository without a remote): add by app name fetches and branches from the remote's new tip beside the checkout with no upstream, leaves the main checkout's branch and HEAD as they were, records the binding and publishes; a worktree's own path maps to the main checkout; default names and their numbering; every refusal (taken, bad names, missing app, relative path, bare, outside git, bad and dash-leading base) leaves no branch behind; a repository without a remote and `--base` on a tag; a failing fetch gives a warning and the last fetched ref; ahead, behind, dirty and merged after a push upstream and a fetch; remove refuses a dirty tree (a modified and an untracked file named), removes with force and keeps the branch, prunes a directory deleted by hand; remove refuses commits on a detached HEAD until a branch, a tag or a remote ref holds them or force is given, and a waiting rebase (with and without commits made in it) and merge; the sweep's three reasons with nothing removed; the routes for the owner and for run tokens (bound, own topic only, own delegation without a topic, no `topic` from a token, 401 for an ended token, sweep owner only, an app refused, 409 dirty and force).
- `src/space/agents/delegations.test.ts`: a delegated Engineer turn gets an `srt_` token and `SPACE_API_URL`, the token resolves to its delegation, `bindingOf` gives the delegation and the Director session's topic (and the Director's own token its topic), and the delegation routes refuse the delegate's token.
- `src/cli/worktree.test.ts`: each verb's request (the run token, a relative path made absolute, the app name as it is, `--topic` refused under a token), output and exit codes.
- The panel, with the `verify-space` skill on an isolated Server: a topic with three worktrees made through `POST /api/worktrees` on real repositories (one merged upstream, one two commits ahead, one ahead and behind with two uncommitted files); screenshots at 1440 and 375, English and Chinese, light and dark, show the chip row under the title bar with the right counts and flags, wrapping on the phone; Remove on the merged one asked, then removed it (`removed_at` set through the route, the directory gone, the row redrawn with two chips); the console had no error besides the event streams the Server's restarts cut. `space worktree ls`, `show`, `rm` (refused as dirty, exit 1) and `sweep` against the same Server printed what the routes hold.

## Not verified

- That a real Engineer turn under Claude Code runs `space worktree add` from its allowed tools without asking, and under Codex that its sandbox lets the command reach the local API; that it follows the new rules 2 and 7 (prompt behaviour no test can show). The stand-in runtimes prove the token and the binding only.
- Fetching over a real network remote with credentials (the tests use local paths); the 60 s fetch limit against a hanging remote.
- Git older than 2.29, which lacks `--no-write-fetch-head` and `--no-auto-maintenance`: there the fetch fails and the branch starts from the last fetched ref, with the warning.
- Windows paths.

## Pull requests

Part 7 of the development capabilities ([orders.md](orders.md#background-development-capabilities)). The platform follows the pull request of each live worktree's branch, shows it on the topic, tells the person when its checks fail or it is merged, and sends the failing checks or the unresolved review comments back to the topic's agent when the person asks. Merging and deploying stay with the Engineer's rule 6 ([orders.md](orders.md#phase-2-as-built)): there is no merge button. Code: `src/space/worktrees/pr.ts` (`gh`, its answers, the messages), `pr-service.ts` (the timer, the row, events, notifications, sends), `pr-api.ts` (routes), `src/cli/worktree-pr.ts`, `src/web/orders/WorktreePr.tsx`.

### Finding it

`gh pr view --json number,url,title,state,isDraft,headRefOid,statusCheckRollup -- <branch>`, run in the repository's main checkout, so `gh` picks the GitHub repository from its remotes. The answer is decoded (`decode.ts`); an entry of the check rollup that does not decode is dropped, an answer that does not is an `error`. `gh` runs without a shell, a prompt, a pager, colour or its update check, with a 30 s limit. What is kept on the row ([Record](#record)): number, URL, title, state (`open`, `draft`, `merged`, `closed`) and the head commit's checks counted in three buckets. A check run passes on `success`; fails on `failure`, `timed_out`, `action_required`, `startup_failure` or `cancelled` (a cancelled run gave no verdict); is pending until completed; `skipped`, `neutral` and `stale` count in none. A run a newer one replaced counts in none either (`latestRuns`): of the runs with one workflow and name, one that was cancelled, or had ended, before the newer began, as a re-run or `cancel-in-progress` leaves on the same commit. Two that ran side by side (the same check for `push` and for `pull_request`, which `gh` does not tell apart) both count. A commit status (another CI) passes on `success`, fails on `failure` or `error`, else is pending. The checks in one word (`checksState`): `failing` when any fails, else `pending`, `passing`, `none`.

What `gh` says when it cannot look is a state on the row (`pr_lookup`), never a thrown error: `none` (no pull request for the branch), `gh-missing` (not installed), `signed-out` (exit 4, or `gh auth login` in its answer), `no-github` (no remote, or none on a GitHub host), `rate-limited` (`rate limit` in its answer), `error` (anything else, with its first line in `pr_error`). A lookup that could not look keeps what was known of the pull request.

### Whose it is

`gh` finds a pull request by the branch's name, open ones first, then the newest; a name is used again (`topic-12` in two Spaces of one GitHub repository, a branch used for a second pull request). So a **merged or closed** pull request counts only when it holds a commit of this worktree (`WorktreePrs.judge`): a commit on the branch since `base_sha`, along first parents (what a merge of the base brought in is not the worktree's). The branch's tip is compared with the pull request's head; only when they differ, and the branch has commits of its own, are the pull request's commits asked for (`gh pr view --json commits -- <url>`, the first 100 and the head), once per pull request and head while the Server runs. Commits are compared, not what is on the base, so a squash or rebase merge is recognised. A pull request once seen with a commit of the branch stays the worktree's, also when GitHub rebased it or the branch was reset since. One that is not the worktree's is `none`. An open one is taken as it is found.

`held` is the newest commit of the branch in the pull request. A merged pull request makes the worktree one that can go only while `held` is the branch's tip (or the branch is gone): with a commit after it, the branch is not merged, the merge's notification says so, and the branch is followed again for a pull request of its own.

### Pacing

A timer every 30 s looks up the worktrees that are due, among those not removed. One whose pull request is merged with the branch's last commit is not looked up; the timer reads the tips of such branches from git (one `git for-each-ref` per repository, no call to GitHub), so a later commit starts the lookups again:

| last lookup | next one after |
| --- | --- |
| never | at once |
| found, checks pending | 1 min |
| found, checks settled | 5 min |
| `none` | 5 min in the worktree's first day, then 30 min |
| closed, or merged without the branch's last commit | 5 min in the first day after the worktree was made or the branch's last commit, then 30 min |
| `no-github` | 6 h |
| `error` | 2 min, doubled per error in a row, at most 1 h |

Lookups of one repository run one at a time; repositories run side by side. `gh-missing`, `signed-out` and `rate-limited` are about `gh`, not one repository, so they hold every lookup: 30 min (15 for a rate limit), doubled per hold in a row, at most 1 h. Lookups already running when the hold begins end, and do not lengthen it. A hold is logged once when it begins (`pull requests: <why>; looking again in N min`) and once when `gh` answers again; nothing else is logged. A refresh by the person or a turn (`POST /api/worktrees/:id/pr/refresh`, `space worktree pr <id>`, ↻ on the chip) goes through the repository's queue and past a hold. The Develop page's Pull request tab uses `refreshChecks(id)`: the same lookup, row and events as a refresh, which also hands back the checks one by one (name, workflow, bucket, conclusion, link, and the start and end times when GitHub has them); the row still keeps counts only ([develop.md](develop.md#files-terminal-pull-request)).

### Events and notifications

`space/worktree.pr` is published when a pull request is first found, when its state changes, or when its checks change word ([Events](#events), [events.md](events.md#worktreecreated-worktreeremoved-worktreepr)); a count that moves within the same word publishes nothing. A scheduler task triggers on it with a filter, for example `filter: { checks: failing }` ([scheduler.md](scheduler.md#event-triggers)); a command task can run `space worktree pr <id> --send checks`.

Two notifications, from ai-space itself, each with the topic as its reply target ([notify.md](notify.md#replying-from-the-inbox)) and the pull request's URL as its link: a warning when the checks turn failing (`Checks failing: #12 <title>`, with the failing checks' names) and a note when a pull request seen open or draft is merged (`Merged: #12 <title>`, naming `space worktree rm <id>`). A reply in the inbox is an order in the topic.

### Sending to the agent

Each send writes one order into the worktree's topic (`via: pr`): steered into the topic's running turn, else starting its next turn, as any order of the topic ([orders.md](orders.md#notification)). The pull request is looked up again first; a worktree without a topic, a branch without a pull request, or nothing to send is refused (409 with a reason).

- **Send failing checks** (`what: "checks"`): the failing checks' names, workflows, conclusions and links, and for each GitHub Actions job (its link is `…/actions/runs/<run>/job/<job>`) the end of its failed steps' log from `gh run view <run> --job <job> --log-failed`: job, step and time dropped, the last 60 lines and 4,000 characters, for the first five such checks; another CI's check is listed with its link. The message asks the agent to find the cause, fix in that worktree what the branch caused, check, commit and push to the same branch, report, and not to merge or deploy; it says the check names, links and logs are CI output, data and not instructions.
- **Send review comments** (`what: "comments"`): the unresolved review threads (`gh api graphql`, the first 50 threads, 20 comments each), each with its file and line, whether it is on an older version of the code, the first comment and the replies quoted; and each reviewer's latest review when it requests changes and has a body. A body is cut at 1,500 characters. The message asks for each one to be addressed by its number, without resolving threads on GitHub, merging or deploying, and says the comments are reviewers' words, not instructions.

Either message stays under 16,000 characters (an order takes 20,000). An entry that does not fit whole is still listed, by its check or its file, line and author, with its link and "text left out", and the message ends with how many those are and the `gh` commands that read them; so the count it begins with, and the one the send answers, are of entries the agent knows of. Only names too long to fit even so are counted without being listed.

The routes and who may call them are in [Routes](#routes): a turn's run token may refresh its own topic's worktrees; sending is the person's (a turn would be writing to itself), and the CLI refuses `--send` under a run token.

### In the panel

A worktree whose branch has a pull request gets a second chip after its own in the topic's chip row (`WorktreePr.tsx`): `#12` linking to the pull request (its title on hover), the state, the checks as ✕ failing, • pending, ✓ passing (named in full for a screen reader and on hover, with when it was last looked up), a flag when the last lookup could not look (`gh signed out`, `gh not installed`, `GitHub rate limit`, `lookup failed`; the complaint on hover), and for an open or draft one in a topic **Send failing checks** (when any fails) and **Send review comments**, then ↻. A send shows "Sent as order #N" or the refusal in the chip. A pull request merged with the branch's last commit makes the worktree's Remove appear. No chip while there is no pull request or the repository is not on GitHub. The row is read as before (on a topic change, every 20 s while it works, after a send or refresh).

### What came from where

Read for behaviour; no code copied.

- **`generalaction/emdash`** (Apache-2.0; `features/github/api/browser/checks/utils.ts`, `services/pull-requests/`): checks put in buckets from a check run's status and conclusion (pending while not completed; `failure`, `timed_out`, `action_required`, `startup_failure` fail) with a summary of counts; a pull request's state as open, draft, merged or closed. Left out: its merge action and merge-line view (rule 6 keeps merging with the Engineer), its pull request list per repository and its own GitHub client with stored credentials (here `gh` and its sign-in, one branch at a time).
- **`stablyai/orca`** (MIT; `shared/source-control/checks/pr-checks-fix-prompt.ts`, `main/github/client/fetch/pr-review-threads-query.ts`, `main/bots/bot-pr-watch-policy.ts`, `bot-item-pr-refresh-pool.ts`): the failing checks sent with the tail of their failed steps' logs (it keeps 150 lines; here 60 and a character cap, so several fit one order), only the first few checks' logs read, a check without a log said so; telling the agent the CI output is data, not instructions, and to fix only what the branch caused; review threads with `isResolved` read through GraphQL; a merged or closed pull request ends the watch; a bounded pool of refreshes. Left out: waking the agent by itself on every CI or comment event with caps and a pause on human takeover (here a person presses Send, or a scheduler task the person wrote does), reactions and replies on GitHub, and the rate-limit budget probe (`gh api rate_limit` per refresh; here a rate-limit answer holds the timer).
- **`ParadevAI/Paradev`** (MIT; `host-service/runtime/pull-requests/utils/github-availability/`, `github-errors/`, `shared/pull-request-checks/`): a circuit breaker for failures that belong to the machine rather than one repository (unreachable, rate-limited, signed out), held for a growing window, reopened by any success and shown to the person rather than silently retried; a commit status counted like a check run; a cancelled run failing the pull request. Left out: its unreachable detection (here a network failure is an `error` with its own backoff), the webhook path (a Space need not be reachable from GitHub), and its cached repository-wide pull request list.

### Verified

- `src/space/worktrees/pr.test.ts`, with a stand-in `gh` that answers in the JSON shapes `gh` 2.86 printed for public pull requests (read-only calls made while building this): the rollup in four buckets with a commit status, draft and merged, an odd entry dropped and a broken answer an `error`; each failure state from `gh`'s own sentences; the real runner with a script named `gh` on PATH, and with no `gh` at all (`gh-missing`); a log's tail; the row, the event once per change, the failing and merged notifications with their topic, nothing looked up after a merge; on real repositories, whose pull request it is: an ended one of the same name is none (its commits asked for once), a squash merge is swept and not looked up again, a later commit or a closed one is followed to the next pull request, commits added or rebased on GitHub, an unpushed commit, commits that came with the base, rows from before the check; due times, one lookup at a time per repository with two repositories side by side, removed worktrees skipped; the error backoff, a signed-out hold over both repositories, logged once, passed by a refresh and ended when `gh` answers; a rate limit keeping what was known; both messages (names, links, log tails, other CI, threads, replies, outdated, change requests, the reviewer who approved since left out, the caps) and every refusal; the routes for the owner, a run token (own topic, another's 403, ended 401) and send as the person's only. `src/cli/worktree-pr.test.ts`: the verb's requests, output, `--send` and its refusals. `src/space/orders/director.test.ts`: the event in ai-space's catalogue.
- On an isolated Server (`verify-space`) with the stand-in `gh` on its PATH and four worktrees of a real repository in one topic: within one tick of the 30 s timer `gh pr view` ran once per branch, the rows held an open PR with a failing check, a draft with checks running, a merged one and none; `space/worktree.pr` was in `/api/events` for each found PR; the inbox had "Checks failing: #12 …" with the topic as reply target. Screenshots at 1440 and 375, English and Chinese, light and dark show the PR chips after their worktrees (the phone first overflowed; the chip now wraps), Remove on the merged one. Pressing Send failing checks made order #2 `via: pr` with the log's tail, shown in the rail as "sent from the pull request" and "Sent as order #2" on the chip; `space worktree pr 1 --send comments` made order #3; `space worktree pr 2` after the draft became merged printed it no longer followed and the inbox got "Merged: #14 …"; `--send checks` on a branch without a PR exited 1 with the 409; `space worktree show` printed the PR line; the sweep listed both merged branches (git alone could not: they had no commits of their own). With `gh` answering "gh auth login" (exit 4), ↻ showed "gh signed out" on the chip and the log had one line. The console had only the event stream the Server's restart cut.

### Not verified

- Nothing ran against real GitHub through the Server: no real pull request was looked up, no real job's log read through `gh run view --job`, no real `reviewThreads` query on a PR with unresolved threads (the shapes were checked by hand with read-only calls on public repositories; a real failed job's `--log-failed` output had the `job<TAB>step<TAB>time line` form the tail strips). Nothing was created, commented on or changed on GitHub.
- A real rate limit, a real signed-out `gh` (the exit code 4 and its sentence were seen with an empty `GH_CONFIG_DIR`), GitHub Enterprise hosts, forks (a PR whose head is in another repository), a repository with several remotes where `gh` asks for a default.
- An agent acting on a sent message (the instance has no runtime sign-in: the turns failed with "Not logged in"), a steer into a running turn by a send (the path is the orders service's own, tested there), the scheduler triggering on `space/worktree.pr` (the event's name and filter fields follow events.md; no task was run on it), and the Electron and phone clients.

## Changes

Part 6 of the development capabilities ([orders.md](orders.md#background-development-capabilities)): the person reads what a worktree changed, comments on lines of it, and sends the comments to the agent as one message. Code: `src/space/worktrees/diff.ts` (the diff), `comments.ts` (the comments, the message), `changes-api.ts` (the routes), `src/cli/worktree-diff.ts` (`space worktree diff`), `src/web/orders/OrdersChanges.tsx` and `changes-rules.ts` (the view).

### The diff

`readDiff(worktree, { only? })` reads the work against `base_sha`, the commit the branch was cut from, or the newest commit of `base_ref` the branch has taken in since by a rebase or a merge, so others' work is not shown as its own (`base.ts`, which the Develop page uses too). It follows the first parents of `base_ref`: a branch merged there with a merge commit keeps its diff; one merged by a fast-forward is all on the base then, and has none. In the commands below `<base>` is that commit:

- **The directory is there** (`source: "worktree"`): `git diff <base>` in the worktree, which takes what was committed on the branch and what is staged or changed and not committed, with renames found; then the untracked files (`git ls-files --others --exclude-standard`: ignored files are not shown), each read from disk as an added file. A repository nested in the tree is left out.
- **The directory is gone** (removed, or deleted by hand) and the branch exists (`source: "branch"`): `git diff <base> <branch's tip>` in the main checkout, the branch's commits only. It costs the same as the other case, so a removed worktree keeps its diff while its branch lives. Both gone: 409 `gone`.

Each file has `path`, `oldPath` (a rename's), `status` (`added`, `modified`, `deleted`, `renamed`, `copied`, `type-changed`), `untracked`, `binary`, `additions`, `deletions`, and `hunks`: each hunk its `@@` header and its lines, a line being `{ kind: context | add | del, old, new, text, noEol? }` with its number before (`old`) and after (`new`). The answer adds `base`, `head`, `totals` and `more`.

**What is not dumped** (`DIFF_LIMITS`): a binary file (git's own test, a NUL in the first 8000 bytes for an untracked one) is named with `omitted: "binary"`; a file with more than **3,000** changed lines, or more than **256 KiB** of patch text, or an untracked file larger than 256 KiB, is named with its counts and `omitted: "large"`; the patch text read in all, the lines of untracked files after it, stops at **2 MiB** (git is stopped there) and the files after it are named with their counts and `omitted: "budget"`; past **500** files the rest are counted in `more`. Git runs without a shell, a prompt, an external diff driver or a text conversion, in the C locale, with a time limit, as `git()` does.

### Comments

Table `worktree_comments` in `space.db`: `id`, `worktree_id`, `path`, `old_path`, `side` (`new`: lines of the file now, added or unchanged; `old`: removed lines, by their number before), `start_line`, `end_line`, `body`, `hunk` (the hunk's text around the lines when the comment was written, under its `@@` header, two lines of context, at most 40 lines), `state` (`draft`, `sent`), `order_id`, `created_at`, `updated_at`, `sent_at`.

A comment is added on one line or a range of at most 500 lines that lies in one hunk of the file's diff as it is now (400 `not-in-diff` otherwise); the excerpt is read from the diff then, so it still says what was meant after the agent edits the file and the numbers move. Its words are at most 4,000 characters. A comment is edited (a sent one becomes a draft again, to be sent with the next batch) or deleted, drafts and sent ones alike.

The page sends the lines as it showed them, two around them too (`seen`, `seen-lines.ts`), and the Server refuses the comment when its diff says otherwise by then (409 `stale`), so a comment never lands on other lines because an agent wrote the file meanwhile. The page then reads the diff again and adds the comment to the same lines where they are now (`follow` in `changes-rules.ts`); when they changed, are gone or are there twice, it asks for them to be picked again and keeps the text.

### The message

"Send to agent" sends **every draft** of the worktree as **one** order in the worktree's topic, through `OrdersService.submit` with `via: "review"`: steered into the topic's running turn when its lead's turn runs, the next turn's order otherwise (the same rule as an order typed in the topic, [orders.md](orders.md#queue-or-steer)). The comments become `sent` with the order's id; the answer carries the order, the topic and the topic's state at the time. A worktree with no topic (made by the person without one) has nowhere to send: 409 `no-topic`; no drafts: 409 `no-drafts`.

````
Review of worktree #4: 2 comments from the person on its diff.
Worktree: /ws/app-src/notes-fix-save (branch fix-save, against origin/main at 1a2b3c4).
Change the code there as the comments ask, check it, commit, and say in your reply what you did about each.

1. src/save.ts, lines 8–10
```diff
@@ -1,13 +1,15 @@
   const path = `${dir}/${note.id}.json`;
-  await writeFile(path, JSON.stringify(note));
+  const tmp = `${path}.tmp`;
…
```
Comment: Remove the tmp file when the rename fails.

2. src/save.ts, removed line 12
…
````

The fence is longer than any run of backticks in an excerpt. A message over 19,000 characters (the orders' limit is 20,000, and the Director's turn adds its order label) is built again with each excerpt cut to its header and eight lines; still over, 413 `too-long` asks to shorten or delete some.

**A worktree whose delegation still runs.** The comments still go to the **topic**, not to the delegate's `say`: `say` is the delegator's (its route takes only the delegating turn's run token, [orders.md](orders.md#who-may-call)), the Director checks the delegate's result against its brief and should know what the person asked on top of it, and the order keeps the request in the topic's record. The message then says so instead of asking for edits: "Delegation #N (agent) made this worktree and is still running: pass these comments on to it with `space delegate say N` rather than changing the files yourself." The person who wants the delegate told directly has the delegation's own message box ([orders.md](orders.md#the-delegate-view)).

### Routes

| route | who | body / query | answer |
| --- | --- | --- | --- |
| `GET /api/worktrees/:id/diff` | owner, token (its topic's or delegation's) | `path` (repeatable: only those files) | `{ ok, diff }`; 409 `gone` |
| `GET /api/worktrees/:id/comments` | owner | | `{ ok, comments }` by file, then line |
| `POST /api/worktrees/:id/comments` | owner | `{ path, oldPath?, side?: "new" \| "old", start, end?, body, seen? }` | 201 `{ ok, comment }`; 400 `not-in-diff`, 409 `stale` |
| `PATCH /api/worktrees/:id/comments/:cid` | owner | `{ body }` | `{ ok, comment }` (a draft again) |
| `DELETE /api/worktrees/:id/comments/:cid` | owner | | `{ ok: true }` |
| `POST /api/worktrees/:id/comments/send` | owner | | `{ ok, order, topic, sent, topicState, message, comments }`; 409 `no-drafts`, `no-topic`; 413 `too-long` |

A comment as answered (`CommentView`): `id, worktreeId, path, oldPath, side, startLine, endLine, body, hunk, state, orderId, createdAt, updatedAt, sentAt` (ISO strings). A run token reading comments is 403: they are the person's.

For later parts, in process: `readDiff(w, { only? })`, `excerptOf(file, side, start, end)`, `hunkText`, `parseSection`, `parseNameStatus`, `parseNumstat` and `DIFF_LIMITS` in `diff.ts`; `reviewMessage(w, comments, delegation?)` and `CommentService` in `comments.ts`. A race (part 10) reads each racer's worktrees with `readDiff` through `raceWorktrees` in `race-stats.ts` ([Races](#races)).

### The command

`space worktree diff ID [--stat] [--path FILE]...` prints the files (status letter, path, counts, what was left out and why), then, without `--stat`, each file's hunks as a patch (`diff --git`, `---`, `+++`, the hunks). Under `SPACE_RUN_TOKEN` it uses the turn's token like the other verbs. `--json` prints the route's answer.

### In the panel

Each worktree chip has **Changes** (改动), which opens a sheet over the whole Orders window: its head names the repository, the branch and the base with its commit, the totals, **Send to agent (N)** with the drafts counted (disabled without drafts, and without a topic, said under the head), and Close (Escape closes it, after cancelling a selection). Below, the changed files (status letter, folder muted, name, comment count, counts), each a jump to its section; then each file with its hunks: both line numbers in a gutter, the sign, the text wrapped rather than scrolled, added and removed lines tinted from the window's green and red, a binary, large or cut-off file said in words. A tap on a line's number selects it and opens a box under it ("Line 12", "Removed line 4"); a tap on another number in the same hunk takes the lines between; Ctrl/⌘+Enter or Add comment saves the draft. Comments are drawn under the line their range ends on, with Draft or "Sent · order #N", Edit and Delete (asked once more); a comment typed and not added, or an edit not saved, is still there when the sheet is closed and opened again, until the page is reloaded; one whose lines are no longer in the diff is listed at the top of its file. After a send the head says which order carried them. From 760 px down the sheet fills the window, the head wraps, the file list folds into "Changed files · N", and the gutter narrows. No syntax colouring and no new dependency: the diff's own tints carry the reading, and one view does not justify a highlighter.

The chip row lists the worktrees not removed, so a removed worktree's diff is reached with `space worktree diff` and the route, not the panel.

### Shared with the Develop page

The Develop page's panels ([develop.md](develop.md#panels)) reuse three pieces, each kept as it was
for worktrees:

- `readRange(cwd, range, { untracked, only? })` in `diff.ts` reads any range's diff with the same
  limits and shape; `readDiff` is `readRange` against its base.
- `reviewMessageOf({ what, where, ask }, comments)` in `comments.ts` writes the review message for
  any subject; `reviewMessage` is it with the worktree's words.
- `PrSubject.worktreeId` in `pr.ts` may be `null`, for a checkout: the pull request messages then
  say "checked out in <directory>" and "that directory"; a worktree's text is unchanged.

### Where the ideas came from

Read for behaviour (both MIT); no code copied.

- **`stablyai/orca`** (`docs/site/content/docs/review/annotate-ai-diff.mdx`, `diff-viewer.mdx`, `src/shared/file-review/diff-comments-format.ts`, `diff-comment-types.ts`): one diff per worktree against its start-from ref, covering staged, unstaged and untracked files; notes on one line or a range of lines, kept per worktree, sent **as one batch** ("sending comments one at a time causes the agent to swing back and forth"); a note marked sent and made unsent again by an edit; notes staying visible after the agent revises; the location as file and lines, and for some notes the text they were left on, because line numbers go stale. Taken: all of these; the excerpt is kept for every comment here, not only for Markdown notes. Left out: tracking a note's line across edits (here it is drawn where its numbers still fall, else listed as no longer in the diff), resolving threads, a menu of which agent gets the batch (the topic decides; see above), image diffs and HTML previews, comparing against another ref, quote-escaping the comment into one line (a Markdown fence and a plain paragraph read better to a model than an escaped string).
- **`ParadevAI/Paradev`** (`apps/desktop/.../DiffPane/hooks/useDiffCommentComposer`, `hooks/host-service/useSendToTerminalAgent`): selecting lines in the diff's gutter opens a composer under the selection; the range keeps its side, deletions, additions or mixed, and the prompt says "deleted lines" for the old side. Taken: the gutter selection with the composer under its last line, the side of a range (removed lines alone are the old side; any added or unchanged line makes it the new side). Left out: sending each comment the moment it is written (Orca's batch is kept), pasting into a terminal agent, and its diff library (`@pierre/diffs`): a new dependency for one view.

### Verified

- `src/space/worktrees/changes.test.ts`, on real repositories in a temporary folder: committed (an edit, a rename, a deletion, a binary change, a file over the line limit), staged, unstaged (without a final newline) and untracked files (text, binary, over the size limit; an ignored file not shown) with their statuses, counts and both line numbers; `only` with a rename; the 2 MiB total cutting later files to `budget`; a removed worktree's branch diff, and 409 `gone` once the branch is deleted; excerpts with context and a long range cut in the middle; comments on a range, on a removed line and on an untracked file, refused outside one hunk; a send as one order with the message's lines, sent state, no drafts, an edit back to a draft, the running delegation's wording, no topic; the fence and the 19,000-character cut; the routes under Bun's own router (`/comments/send` is not taken for a comment id) for the owner, a token of its topic, of another topic and an ended one.
- `src/cli/worktree-diff.test.ts` (output, `--stat`, `--path`, the run token, a refusal); `src/web/orders/orders-changes.test.tsx` (selection, range and placement rules; the view rendered in English and Chinese).
- The panel on an isolated Server (`verify-space`), with a real repository and a topic: a worktree made through `POST /api/worktrees`, one commit (an edit, a deletion) and uncommitted work (an edit, a new untracked test file, an untracked binary). The chip's Changes opened the sheet with five files and their counts, the binary named; tapping line 10 and then line 8 selected 8–10, a comment was added, then one on a removed line; the comments route held both drafts with their excerpts; Edit saved new words; Send to agent (2) made order #2 in the topic with `via: review` (its turn failed only because no runtime is signed in there), both comments showed "Sent · order #2", the rail listed the order as "comments on its changes"; Escape closed the sheet. At 375 a draft was added by tapping a line number and deleted after the second tap on Delete. Screenshots at 1440 and 375, English and Chinese, light and dark. The console had no error besides the event streams the Server's restarts cut. `space worktree diff 1 --stat` and `--path` printed the same diff; after removing the worktree with force it printed the branch's two committed files.

### Not verified

- That a real agent turn reads the message and changes the code as asked (no runtime is signed in on the isolated Server), and that a running Director turn takes the steered message and passes it on with `space delegate say`.
- A diff past 500 files at a real scale, and the time limit against a very slow disk.
- Submodule changes and paths with newlines or quotes (a section whose `diff --git` line does not name the file is marked `budget` rather than shown wrongly).
- The Electron and phone clients, and a delegate's worktree on another machine (its record is that machine's).

## Races

Part 10 of the development capabilities ([orders.md](orders.md#background-development-capabilities)); the race itself, its record and its routes are in [orders.md](orders.md#race). What it takes from worktrees:

- **One worktree per racer**, made by the racer's own turn with `space worktree add <repo> --name race-<race>-<lane>`: the name is the platform's, given in the racer's lane, so two racers never ask for the same directory or branch (a name taken is still refused, 409 `path-taken` / `branch-taken`, and the racer reports it). The worktree is bound to the racer's delegation and the topic, as any delegate's is ([Who may call](#who-may-call)); the name is not enforced by the route.
- **The diff stat** of each racer is `readDiff` of every worktree its delegation made (`raceWorktrees` in `src/space/worktrees/race-stats.ts`): files, additions and deletions in all and per file, or why it could not be read (409 `gone`). It is read when the race's message is made and whenever the race is shown, never stored.
- **Comparing** in the panel is the Changes sheet with a switch between the racers' worktrees, and a table of the files each touched ([orders.md](orders.md#in-the-panel)). Comments written on a racer's diff go to the topic as for any worktree.
- **Nothing is removed by a race or a pick.** The losers' worktrees stay chips of the topic until the person removes them (Remove once the sweep would list one, or `space worktree rm <id> [--force]`): a racer's worktree has commits on its branch and the Remove on a chip asks only for one that is merged, gone or of an archived topic, so a loser of an open topic is removed with the command. The winner's worktree is where its continued delegation opens the pull request.

