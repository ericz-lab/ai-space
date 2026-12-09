# Worktrees: the platform knows where a piece of work happens

Status: implemented (`src/space/worktrees/`, `src/cli/worktree.ts`, `src/web/OrdersWorktrees.tsx`). Part 1 of the ADE plan ([dev/ade.md](dev/ade.md)); the Changes view, pull request tracking and the race across models build on the record and the routes below.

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
| `base_sha` | the commit `base_ref` named at that moment: what a diff is read against |
| `topic_id` | the Orders topic it belongs to, or null |
| `delegation_id` | the delegation whose turn made it, or null |
| `agent` | the agent whose turn made it (`space/engineer`); null when the person did |
| `created_at`, `removed_at` | instants in ms; `removed_at` null while it exists |

A later part adds its columns in place: the store's `ADDED` list, as `delegations` does.

## Making one

`add` (`WorktreeService.add`):

1. **The repository.** An app's name means `<workspace>/app-src/<app>/` (missing: "clone the app's repo: there first"); anything else must be an absolute path, which the CLI makes from a relative one where it was typed. Any directory of the repository works, including another worktree of it: the main checkout is found through `git rev-parse --git-common-dir`. A bare repository, a directory outside git, or a checkout whose repository is not its `.git` directory is refused.
2. **The base.** `--base <ref>` as given, after fetching that one branch when the ref is `<remote>/<branch>` of a remote the repository has. Without it: `git fetch` of `origin` (else the first remote), then the remote's `HEAD` (`refs/remotes/<remote>/HEAD`), else `<remote>/main`, `<remote>/master`; with no remote, the local `main`, `master`, else the main checkout's branch. The fetch runs without tags, without writing `FETCH_HEAD` and without starting auto maintenance, never asks for a password (`GIT_TERMINAL_PROMPT=0`, no askpass, `ssh -o BatchMode=yes`) and stops after 60 s. A fetch that fails is not an error: the branch starts from what was fetched last, and the answer carries `fetched: false` and a `warning` the CLI prints on stderr. The ref is resolved to its commit (`base_sha`) once, here.
3. **The name.** `--name`: 1 to 48 of `a-z 0-9 . _ -`, starting with a letter or digit, no `..`, not ending in `.` or `.lock`. It is both the branch and the directory's suffix. Without one: `topic-<id>`, else `delegation-<id>`, else `work-<seconds in base 36>`, with `-2`, `-3`, … added until the directory and the branch are both free. A name given that is taken is refused (409 `path-taken` / `branch-taken`).
4. **The path.** `<main checkout>-<name>`, beside the main checkout: `app-src/<app>-<name>/` for an app (where the app-fix skill's scope check expects it), `~/code/ai-space-<name>/` for a checkout at `~/code/ai-space`. This is the Engineer's existing rule, now applied by the platform.
5. **Create.** `git worktree prune` (a registration whose directory is gone would block the path), then `git worktree add --no-track -b <name> --end-of-options <path> <base_sha>`. No upstream is set: the Engineer pushes its branch by name. Git must list the new path afterwards; if it fails or does not, what this call made (directory, branch) is removed again.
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
| `merged` | `head` moved past `base_sha` and `ahead` is 0: every commit of the branch is on the base ref now (a merge or a fast-forward). A squash merge is not seen here; part 7 reads the pull request's state |

`behind` and `merged` are as fresh as the base ref is, so as the last fetch of that repository.

## Removing one

`rm` (`WorktreeService.remove`) refuses a tree with changed or untracked files (409 `dirty`, naming up to five) unless `--force`; checks that git lists the path as a worktree of that repository (409 `not-listed` otherwise, and nothing is deleted); runs `git worktree remove [--force]`, then `git worktree prune`. A directory already deleted by hand is pruned and recorded as removed. **The branch stays**: its commits and its pull request outlive the directory. The row keeps `removed_at`; removing again is 409 `removed`. Publishes `space/worktree.removed`.

## The sweep

`space worktree sweep` and `GET /api/worktrees/sweep` list the worktrees not removed that can go, each with why: `topic-archived` (its topic is archived), `merged`, `missing` (the directory is gone). Nothing is removed by itself; the person removes one with `space worktree rm` or Remove on its chip.

## Who may call

The routes are under the gate's `self` policy and check their callers, like the delegation routes ([orders.md](orders.md#who-may-call)):

- **The owner** (the panel, the operator's token; under `SPACE_AUTH=builtin` the owner's session) reads, adds and removes every worktree, and may give `topic` when adding.
- **A turn's run token.** A Director turn has its `SPACE_RUN_TOKEN` already. A turn a delegation starts on this machine now gets one too, tied to its delegation (`RunTokens.mint(agent, { delegation })`). Both are bound by `DelegationService.bindingOf`: a delegate's to its delegation and the topic of the Director session that delegated; the Director's to its own session's topic. What it adds carries that topic, delegation and agent (it cannot give another `topic`: 403); it lists, reads and removes only the worktrees of its topic, or of its delegation when it has no topic (403 for another's). The sweep is the owner's. A token whose turn ended is 401.
- A delegate's token is refused by the delegation routes (403): a delegate still cannot delegate.
- An app's token is refused (403).

The Engineer may run `space worktree add`, `ls` and `show` without an approval (`ENGINEER_TOOLS`, Claude Code's allowed tools); `rm` stays under its permission setting, since `--force` loses files.

## Routes

| route | who | body / query | answer |
| --- | --- | --- | --- |
| `GET /api/worktrees` | owner, token | `topic`, `delegation` (owner only), `all=1` with removed ones | `{ ok, worktrees }`, newest first, each with `status` while not removed |
| `POST /api/worktrees` | owner, token | `{ repo, name?, base?, topic? }` (`topic` owner only) | 201 `{ ok, worktree, fetched, warning? }` |
| `GET /api/worktrees/sweep` | owner | | `{ ok, worktrees }`, each with `sweep: [reason]` |
| `GET /api/worktrees/:id` | owner, token | | `{ ok, worktree }` |
| `DELETE /api/worktrees/:id` | owner, token | `force=1` | `{ ok, worktree }`; 409 `dirty`, `not-listed`, `removed`, `git` |

A worktree as answered (`WorktreeView`, `src/space/worktrees/service.ts`): `id, repo, repoName, path, branch, baseRef, baseSha, topicId, delegationId, agent, createdAt, removedAt` (ISO strings), `status?: { exists, head, dirty, ahead, behind, merged }`, `sweep?`. Refusals are `{ ok: false, error, reason? }` with `reason` one of `bad-repo`, `no-repo`, `not-git`, `bare`, `layout`, `bad-base`, `no-base`, `bad-name`, `path-taken`, `branch-taken`, `dirty`, `not-listed`, `removed`, `git`.

For the later parts, in process: `WorktreeService.get(id)`, `list({ topicId?, delegationId?, removed? })`, `view(w)`, `status(w)`, `add(input, binding)`, `remove(id, { force })`, `sweep()`; the git runner `git(cwd, args, timeoutMs?)` in `git.ts`. A diff reads `repo`, `path`, `branch` and `base_sha` of the row.

## The command

```
space worktree add  REPO [--name NAME] [--base REF] [--topic ID]
space worktree ls   [--topic ID] [--all]
space worktree show ID
space worktree rm   ID [--force]
space worktree sweep
```

In an agent's turn the CLI sends `SPACE_RUN_TOKEN` to `SPACE_API_URL`, both from the turn's environment; otherwise the operator's token as every verb does. `add` prints the path alone on its first line (`cd "$(space worktree add notes --name x | head -1)"`), then `Worktree #N: branch … from … at <sha>; topic #T, delegation #D.` `--topic` is the person's (a usage error under a run token). `rm` exits 1 with the server's sentence when the tree is dirty. `sweep` uses the operator's token always. `--json` prints the route's answer.

## Events

| event | when | data |
| --- | --- | --- |
| `space/worktree.created` | a worktree was made | `{ id, repo, path, branch, base, baseSha, topic?, delegation?, agent? }` |
| `space/worktree.removed` | one was removed (its branch stays) | `{ id, repo, path, branch, topic?, delegation?, forced }` |

Declared in `src/space/bus/builtin.ts` with the other events of ai-space itself ([events.md](events.md#events-of-ai-space-itself)).

## The Engineer's rules

Rules 2 and 7 of the Engineer's prompt (`src/space/orders/prompt.ts`) now use the command: rule 2 makes the worktree with `space worktree add <repo> --name <name>` and continues in an existing one of the topic (`space worktree ls`) when the brief continues that work; raw `git worktree add` only when the command is missing or refused, said in the report. Rule 7 removes it with `space worktree rm <id>` once the pull request is open, committing or explaining what would be lost. The Fix Engineer (`space/ui-fixer`, `src/space/feedback/`) is unchanged: it works on the checkout's main branch.

## In the panel

A topic's worktrees are a chip row under its title bar in Orders (`OrdersWorktrees.tsx`, `GET /api/worktrees?topic=<id>`): for each, the repository's directory name, the branch, ↑ahead ↓behind (named in full for a screen reader and on hover, with the base ref), "N uncommitted", "merged", "directory gone" or "branch gone". Hovering the repository or branch shows the path and the base. A worktree that can go (merged, its directory gone, or its topic archived) and has no uncommitted files offers Remove, which asks on the first click ("Remove? The branch stays") and removes on the second. The row is read again when the topic changes and every 20 s while the topic is working; it is absent when the topic has no worktree. It wraps rather than scrolls, so every chip is seen at a phone's width. English and Chinese strings are in `messages.ts` (`orders.worktree*`).

## What came from where

Read for behaviour; no code copied.

- **`generalaction/emdash`** (Apache-2.0; `packages/core/src/runtimes/workspace-registry/node/create-worktree.ts`, `delete-worktree.ts`, `runtimes/git/node/repository/git-repository.ts`): `--no-track` on the new branch; `--end-of-options` before paths and refs, and refusing a ref that starts with `-`; a targeted fetch of one remote branch into its remote-tracking ref, without tags, `FETCH_HEAD` or auto maintenance; never prompting (`GIT_TERMINAL_PROMPT=0`, empty askpass, `GCM_INTERACTIVE=never`) and the C locale; the remote's default branch from `refs/remotes/<remote>/HEAD`, verified to resolve; pruning a stale registration before adding; checking git lists the worktree after creating it and rolling back what the attempt made when not; before removing, checking the path is a registered worktree of that repository, and pruning after. Left out: its stage pipeline, path-identity registry, adoption of worktrees made outside it, concurrency budgets and per-project preserve patterns (one Server and a handful of worktrees need none of it); its "stale is fine, fetch only when the ref does not resolve" (the Engineer's rule has always been to fetch first, so a branch starts from the current default branch); its removal without a dirty check (here the Server refuses a dirty tree, since the caller may be an agent and not a person looking at a confirmation).
- **`stablyai/orca`** (MIT; `docs/site/content/docs/model/worktrees.mdx`, `src/main/git/worktrees/creation/`, `removal/`): a worktree per task with a base ref (usually `origin/main`) and a start-from ref that may be another branch, a commit or a remote branch fetched first (`--base`); the branch kept when the directory goes, with its commits ("preserved branches"); worktrees tied to their task and shown on it; cleanup that previews before anything is removed (here the sweep only lists, and removal is always the person's or the turn's own call). Left out: background creation with a progress row (an agent needs the path before it can go on, and creation takes seconds); shared or copied gitignored paths (`.worktreeinclude`, shared `node_modules`): copying `.env` into worktrees is what the Engineer is told never to do; automatic cleanup rules (the plan says nothing is removed by itself); deleting the branch with the worktree; the check for ignored files a removal would lose (an Engineer's worktree holds no copied secrets, and `node_modules` is regenerable).

## Departures from the plan

- **`POST /api/worktrees`** is a route of its own: the plan names only `GET` and `DELETE`, but `space worktree add` needs a route by the CLI's rule (one implementation, in the service).
- **`--name` is also the branch.** The plan leaves the branch's name open; one name for both keeps the directory and the branch matched.
- **`space worktree sweep` and `GET /api/worktrees/sweep`** are where the sweep is listed; the panel offers Remove on the chips of the worktrees the sweep would list.
- **A delegate's turn now gets a run token.** `docs/orders.md` said a delegated run gets none. Binding a worktree to the caller's delegation needs one; the delegation routes refuse it, so a delegate still cannot delegate.
- **`merged` misses a squash merge.** Part 7's pull request state covers it.
- A delegate on another machine runs there, with that machine's own Server and record: its worktrees are not bound to this Space's topic.

## Verified

- `src/space/worktrees/worktrees.test.ts`, on real repositories in a temporary folder (a bare upstream, an app's clone under `app-src/`, a repository without a remote): add by app name fetches and branches from the remote's new tip beside the checkout with no upstream, leaves the main checkout's branch and HEAD as they were, records the binding and publishes; a worktree's own path maps to the main checkout; default names and their numbering; every refusal (taken, bad names, missing app, relative path, bare, outside git, bad and dash-leading base) leaves no branch behind; a repository without a remote and `--base` on a tag; a failing fetch gives a warning and the last fetched ref; ahead, behind, dirty and merged after a push upstream and a fetch; remove refuses a dirty tree (a modified and an untracked file named), removes with force and keeps the branch, prunes a directory deleted by hand; the sweep's three reasons with nothing removed; the routes for the owner and for run tokens (bound, own topic only, own delegation without a topic, no `topic` from a token, 401 for an ended token, sweep owner only, an app refused, 409 dirty and force).
- `src/space/agents/delegations.test.ts`: a delegated Engineer turn gets an `srt_` token and `SPACE_API_URL`, the token resolves to its delegation, `bindingOf` gives the delegation and the Director session's topic (and the Director's own token its topic), and the delegation routes refuse the delegate's token.
- `src/cli/worktree.test.ts`: each verb's request (the run token, a relative path made absolute, the app name as it is, `--topic` refused under a token), output and exit codes.
- The panel, with the `verify-space` skill on an isolated Server: a topic with three worktrees made through `POST /api/worktrees` on real repositories (one merged upstream, one two commits ahead, one ahead and behind with two uncommitted files); screenshots at 1440 and 375, English and Chinese, light and dark, show the chip row under the title bar with the right counts and flags, wrapping on the phone; Remove on the merged one asked, then removed it (`removed_at` set through the route, the directory gone, the row redrawn with two chips); the console had no error besides the event streams the Server's restarts cut. `space worktree ls`, `show`, `rm` (refused as dirty, exit 1) and `sweep` against the same Server printed what the routes hold.

## Not verified

- That a real Engineer turn under Claude Code runs `space worktree add` from its allowed tools without asking, and under Codex that its sandbox lets the command reach the local API; that it follows the new rules 2 and 7 (prompt behaviour no test can show). The stand-in runtimes prove the token and the binding only.
- Fetching over a real network remote with credentials (the tests use local paths); the 60 s fetch limit against a hanging remote.
- Git older than 2.29, which lacks `--no-write-fetch-head` and `--no-auto-maintenance`: there the fetch fails and the branch starts from the last fetched ref, with the warning.
- Windows paths.
