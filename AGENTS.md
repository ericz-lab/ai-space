# AGENTS.md - AI Agent Coding Guide

Read this before changing code in the ai-space repository. Human contributors follow the same rules. It holds only what every task needs; the detail lives in `docs/`.

## Project Snapshot

ai-space is a workspace for AI-related experiments and tools, written in TypeScript and run with Bun.

If you were started inside a checkout on a machine where ai-space is not installed yet, or asked to install it on another machine, follow [docs/install-by-agent.md](docs/install-by-agent.md); [docs/install.md](docs/install.md) is the reference it points into.

## Language

English is the default language of this repository. Write code identifiers, comments, documentation, commit messages, issues, and PR descriptions in English. The one translation is `README.zh-CN.md`, a Chinese mirror of `README.md`: when you change the README, change both.

## Work Style

- Keep changes focused on one problem.
- Prefer existing patterns in the file or nearby module over new abstractions.
- Avoid unrelated formatting, renames, dependency changes, or broad rewrites.
- Add or update tests when behavior changes.
- Update docs when setup, commands, or user-facing behavior changes.
- Follow [docs/time.md](docs/time.md) when creating or changing time fields, date inputs, scheduling or calendar-based reports, including app-facing contracts.
- For new features, larger refactors, new dependencies, or runtime changes, open an issue or state the motivation in the PR description before starting.
- Run the local checks in [Validation](#validation) before every push. Do not push unverified code.

## App Development Mode

An app is read and changed in its source checkout, never in a deployed copy, also when you only investigate it. The source is the directory the user names, else `<workspace>/app-src/<app-name>/` (workspace = `$SPACE_HOME` or `~/.ai-space`; state the resolved path and proceed without asking); when it is missing, clone the manifest's `repo:` there. Other checkouts on the machine may lag behind: use one only when the user points to it. `<workspace>/apps/<app>/` on a server is what runs, put there by the app's deployment channel (a bare repository with a hook in `<workspace>/repos/<app>.git`, `deploy.sh`, or an exported tree without `.git`): read it to diagnose, but an edit there is lost on the next deploy. Follow the app's own `AGENTS.md`, run its commands and Git operations from its source directory, deploy through the channel it names, and keep ai-space platform changes in the ai-space checkout.

## Stack And Conventions

- TypeScript, ESM imports; local imports include the `.ts` extension.
- Bun 1.4.5+ as runtime and package manager: `bun install`, `bun run`, `bun test`. Do not use npm, yarn, pnpm, node, ts-node, jest, or vitest.
- Prefer Bun built-in APIs over packages (`Bun.serve`, `bun:sqlite`, `Bun.file`, `Bun.$`; Bun loads `.env` itself); the full list is in [CLAUDE.md](CLAUDE.md).
- Configuration and secrets go through environment variables or `.env` (ignored by git).
- Scripts and commands live in `package.json`.

## Repository Map

One line per directory. Before you change one, read its section in docs/repository-map.md (file by file, with any checks of its own) and the doc named here. `scripts/agents-map.test.ts` fails when a directory lacks a line or a line names a missing path.

- `.claude/` - launch config, the `verify-space` skill
- `.githooks/` - `pre-push` runs `bun run check`
- `.github/` - CI workflows
- `bin/` - launcher of the `space` command
- `deploy/` - systemd unit, `install.sh`, git-push hook, Feishu bridge; docs/install.md
- `desktop/` - Electron desktop client; docs/electron-desktop.md
- `docs/` - design docs, one per service, indexed by topic in docs/repository-map.md; `dev/` engineering notes
- `mobile/` - iPhone and Android clients; `mobile/ios/README.md`, `mobile/android/README.md`
- `release/` - Server archives, installers, desktop builds; docs/release.md
- `scripts/` - repository scripts and checks; docs/prices.md
- `skills/` - shared skills apps reference as `space:<name>`
- `src/` - source; entry `src/index.ts`; tests sit beside code as `*.test.ts`
- `src/cli/` - the `space` command; docs/cli.md
- `src/cli/__golden__/` - golden transcripts of the verbs; docs/testing.md
- `src/cli/setup/` - the `space setup` wizard
- `src/space/` - Space services, one directory or file each
- `src/space/agents/` - chat with agents, runs, delegations, sessions, page context; docs/chat-cards.md, docs/sessions.md
- `src/space/assistant/` - app pages' assistant and its picks; docs/assistant.md
- `src/space/auth/` - API callers, Host names, built-in sign-in; docs/auth.md
- `src/space/bus/` - events and calls between apps; docs/events.md
- `src/space/chat/` - conversations for apps' pages; docs/chat.md
- `src/space/checks/` - the `checks:` manifest section; docs/app-spec.md
- `src/space/conversations/` - the conversation list; docs/unified-shell.md
- `src/space/deploy/` - the `deploy:` manifest section and `space app deploy`; docs/app-spec.md
- `src/space/desktop/` - another machine's screen in the panel; docs/desktop.md
- `src/space/develop/` - the Develop page's projects and sessions; docs/develop.md
- `src/space/feedback/` - the Fix this button and the Fix Engineer; docs/feedback.md
- `src/space/gateway/` - the built-in model gateway; docs/model-gateway.md
- `src/space/livedesk/` - Live Desk; docs/livedesk.md
- `src/space/logs/` - an app's log; docs/cli.md
- `src/space/manifest/` - `space.yaml` parsing; docs/app-spec.md
- `src/space/mesh/` - the private network (Tailscale); docs/mesh.md
- `src/space/model/` - model calls and the usage ledger; docs/model.md
- `src/space/notify/` - chat notifications; docs/notify.md
- `src/space/orders/` - orders, the Director and the command desk; docs/orders.md
- `src/space/packages/` - app packages and the catalog; docs/app-packages.md
- `src/space/pages/` - W-Pages, web pages built in; docs/pages.md
- `src/space/panel/` - the panel's server side; docs/panel.md
- `src/space/peers/` - one panel over several machines; docs/peers.md
- `src/space/permissions/` - what an agent may do; docs/permissions.md
- `src/space/prices/` - every price ai-space uses; docs/prices.md
- `src/space/router/` - a hostname for every app; docs/router.md
- `src/space/runtimes/` - AI runtimes (agent CLIs); docs/runtimes.md
- `src/space/scheduler/` - scheduled and event-driven tasks; docs/scheduler.md
- `src/space/services/` - app service supervision, ai-space's own service; docs/supervision.md
- `src/space/shortcuts/` - command box actions; docs/shortcuts.md
- `src/space/speech/` - speech for apps and the panel; docs/speech.md
- `src/space/storage/` - per-app storage, backups; docs/storage.md, docs/backup.md
- `src/space/team/` - the team of agents; docs/orders.md
- `src/space/terminal/` - the web terminal; docs/terminal.md
- `src/space/usage/` - opens and time in use; docs/usage.md
- `src/space/worktrees/` - the git worktree of a piece of work; docs/worktrees.md
- `src/web/` - the web panel (React); docs/panel.md, docs/i18n.md
- `src/web/assistant-widget/` - app pages' assistant; docs/assistant.md
- `src/web/chat-widget/` - the chat widget apps embed; docs/chat.md
- `src/web/develop/` - the Develop page; docs/develop.md
- `src/web/dock/` - app pages' floating button; docs/feedback.md
- `src/web/feedback-widget/` - Fix this on app pages; docs/feedback.md
- `src/web/orders/` - the Orders window; docs/orders.md
- `src/web/pages/` - W-Pages' view and its kinds' viewers; docs/pages.md
- `src/web/pets/` - the desk pet's sprite build
- `src/web/public/` - PWA shell, icons, backdrops
- `src/web/remote-desktop/` - the Remote Desktop window; docs/desktop.md
- `src/web/ui-kit/` - Space Tiles stylesheet; docs/ui-kit.md
- `src/web/widgets/` - widget cards, layout, preview; docs/panel.md

## Commit Format

[Conventional Commits](https://www.conventionalcommits.org/): `<type>(<scope>): <subject>`, then an optional body and footer.

- `scope` is optional and names the module or area (`launcher`, `deps`, `release`); omit the parentheses when there is none.
- `subject`: English, lowercase first letter, imperative mood, no trailing period, at most 72 characters; append `(#123)` when the commit belongs to a PR or closes an issue.
- The body explains why, not what. Breaking changes go in the footer as `BREAKING CHANGE: ...`. Reverts use git's `Revert "<original subject>"`.
- Agent-generated commits keep tool-required trailer lines (such as `Co-Authored-By`) at the end of the body.

Types: `feat` (a new feature), `fix` (a bug fix), `docs` (documentation only), `chore` (build, release, dependency bumps, tooling config, housekeeping), `refactor` (neither fixes a bug nor adds a feature), `perf`, `test`, `style` (formatting only), `ci` (CI configuration and scripts), `build` (build system or external dependencies), `hardening` (security hardening, permission tightening, path isolation), `revert`.

Examples: `feat(zai): add GLM-5.3-Flash Coding Plan support (#2185)`, `docs: add security policy`. Not: `update stuff` (no type), `Fix: Bug` (capitalized, no information).

## Validation

Before every push, the following must pass:

```bash
bun install
bun run typecheck
bun run lint        # Biome, lint only (biome.jsonc; the formatter is off)
bun run boundaries  # import rules between the parts (scripts/boundaries.ts)
bun run boundary-casts  # no new unchecked casts of parsed data (scripts/boundary-casts.ts)
bun run deadcode    # unused files, exports and dependencies (knip.jsonc)
bun run test        # the test files in parallel (docs/testing.md); test:serial in one process
```

Or all of it: `bun run check`. A lint rule that only flags deliberate code is turned off in `biome.jsonc` with its reason; a known boundary exception goes in `ALLOWED` in `scripts/boundaries.ts` with its reason; data parsed from outside the process (`JSON.parse`, `.json()`, YAML) is decoded with `src/space/decode.ts`, not cast, and `scripts/boundary-casts.json` only goes down; an export kept with no caller in this repository (a shape apps or docs name) is marked `/** @public ... */`. Pushing to a server's deploy remote (`deploy/post-receive`) deploys with no CI gate, so enable the pre-push hook once per clone with `bun run hooks`. While iterating, run `bun test ./src/path/to/file.test.ts` (every `bun test` gets a temporary home of its own), but run the full check before pushing. Do not bypass failing checks. If a failure is pre-existing, verify it against the current base and document the evidence in the PR.

A change the web panel shows (`src/web/`, or a route it draws) is proved in the panel itself with the `verify-space` skill (`.claude/skills/verify-space/SKILL.md`): `bun run control-space up` starts an isolated Server and headless Chrome (temp HOME), then drive, screenshot at 1440 and 375 in both languages and themes, and `bun run control-space down`.

Some directories have checks of their own, outside `bun run check`; their caveats and what CI adds are in the directory's section of docs/repository-map.md:

| if you changed | also run |
| --- | --- |
| `desktop/electron/` | `bun run electron:install` (once), `bun run electron:check` |
| the Server archive (`release/server.ts`, `release/install.sh`, `release/install.ps1`, `deploy/install.sh`, its contents) | `bun release/server.ts --out <dir> --os <linux\|macos\|windows> --arch <x64\|arm64>`, then `bun release/smoke.ts <dir>/ai-space-*.tar.gz`; never run its installer under a temporary `HOME` without `AI_SPACE_SKIP_SERVICE=1` |
| `mobile/ios/` | on a Mac: `bun run ios:test`, `bun run ios:build`; `bun run ios:test:sim` for UIKit code |
| `mobile/android/` | `bun run android:test` |

## Things To Avoid

- Do not switch the Bun runtime, package manager, or build tooling without prior agreement, and do not introduce Node-only toolchains.
- Do not add dependencies without clear project benefit.
- Do not commit `.env` files, secrets, tokens, or personal data.
- Do not overwrite remote branches with `git push --force`; use `--force-with-lease` when a rewrite is intended.
- Do not ignore review feedback; decline out-of-scope suggestions with a reason, never silently.
- Do not surface-patch recurring review findings; repeated fix requests usually indicate a design issue, so find and fix the root cause.
