# My App - agent guide

Read this before touching code. Users read [README.md](README.md). This repository is an ai-space app; the contract is ai-space `docs/app-spec.md` (spec 1) and `space.yaml` is the only file ai-space reads.

## Rules

1. **Be honest.** Data you cannot obtain stays empty or is marked missing; `/api/widget` returns `{ ok: false, error }` on failure and the panel shows it as is.
2. **Traceable.** Every record answers "where from, when".
3. **Append, never rewrite.** History is added to, not edited.
4. **Configuration is environment.** Real values live in `.env` (ignored) or in the `space.env` ai-space generates; the repository holds only `.env.example`.
5. **Loopback only.** The service binds `127.0.0.1:${PORT}`; exposure is the space's job.
6. **Pages keep the three page rules** (ai-space `docs/app-spec.md#app-pages`): full-bleed (the layout fills the window, no outer border, card, radius or padding around the app); Chinese and English for every visible string with a visible 中 / EN switch, following `?lang=` (manifest `url` with `{lang}`), then the saved choice, then the browser; a theme button cycling system → light → dark, saved and applied in `<head>` before the first paint. Check each page at 1440 px and 375 px, in both languages and both themes.
7. **Pages load the space's scripts**: `/_space/usage.js` (time in use) and `/_space/feedback.js` (the Fix this button) in every page's `<head>`, added at runtime when a bundler builds the page (ai-space `docs/app-spec.md#usage`, `#fix-this`). What a person sends with it becomes an ai-todo task that the Fix Engineer fixes by this file, so keep its rules, checks and deploy channel current.
8. **Work for an AI is a conversation in the space**, not a model call or a runner of the app's own: `POST /api/talks` with `{ ref, title, text, project? }`, shown with `/_space/talk.js` and `spaceTalk.open(id)` (ai-space `docs/talks.md`). A model call is for one answer the app shows itself.
9. **Portable.** Skills and prompts name no host, ssh alias or home directory and carry no "am I on the server" marker; they take paths from the environment (`SPACE_APP_DIR`, `SPACE_APP_DATA_DIR`, `DATABASE_URL`) and the machine from the workspace `AGENTS.md`. Deployment facts live in the Deployment section below and nowhere else.

## Stack and runtime model

- Bun + TypeScript, `src/index.ts` is the whole service (`Bun.serve`, `bun:sqlite`).
- Runs as the user-level systemd unit `my-app` from `<workspace>/apps/my-app`, port 8710, health `GET /healthz`. Deployment resolves the workspace from explicit `SPACE_HOME`, then the target ai-space unit, then the remote `~/.ai-space` default.
- Storage and notifications are declared in `space.yaml` and reach the process as environment variables.

## Directory map

```
space.yaml           * the manifest: identity, service, agents, widgets, tasks, storage, notify
src/index.ts         * the service: /healthz, /api/widget, /jobs/refresh, SIGTERM handling
agents/assistant.md    system prompt of the `assistant` agent
prompts/               prompt files for scheduled agent tasks
deploy/app.service     user-level systemd unit template (@DIR@ and @SPACE_HOME@ substituted by deploy.sh)
deploy.sh              rsync, install the unit, restart, health check (no sudo)
icon.svg               panel icon, 64x64 viewBox
.env.example           every variable the service reads
```

## Conventions

- Widget contract: `GET /api/widget` -> `{ ok: true, items: [{ text, url, time }] }`, at most twenty items, newest first.
- Task endpoints (`/jobs/*`) do one round of work and answer `{ status: "ok" | "error" | "skipped", error? }`.
- Commit messages follow Conventional Commits.
- Time handling follows ai-space `docs/time.md`: distinguish instants, calendar dates and zoned local times; declare cron zones and share user-timezone context across web, CLI and AI. Read that document before changing time-related behavior.

## Commands

```bash
bun install
eval "$(space app env my-app --dev)"   # token + API; data, databases, blobs in a scratch dir
PORT=8711 bun src/index.ts             # a dev copy beside the installed one on 8710
bun test
DEPLOY_HOST=<host> ./deploy.sh
```

## Environment variables

See `.env.example`. Provided by ai-space: `PORT`, `SPACE_APP`, `SPACE_APP_DIR`, `SPACE_APP_DATA_DIR`, `SPACE_API_URL`, `SPACE_APP_TOKEN`, plus `DATABASE_URL` / `BLOB_URL` when declared. A dev server takes them from `space app env my-app --dev`, never from the plain form or `space.env`: those are the installed app's real data.

## Deployment

Fill in once live: host, workspace path, unit name, port, deploy command, public URL, tunnel or access rule id.

## Known pitfalls

- Record every trap the moment it is hit; this section is the one that pays for itself.
