---
name: app-studio
description: Make a new app inside this ai-space, or change one made here, with no GitHub and no deploy channel - its source is app-src/<name>/ in the workspace and `space app build <name>` installs it as a package. Use when the user asks to make, build, create or change a small app or tool here, or when the panel's "New app" asked you to build one. 当用户说"做个应用""帮我做个小工具""新建应用""改一下这个应用"并且应用是在本 Space 里做的时触发。
argument-hint: "<name> [what it should do]"
allowed-tools: Read, Write, Edit, Glob, Grep, Bash(space app *), Bash(bun *), Bash(ls *), Bash(cat *), Bash(mkdir *), Bash(curl *)
user-invocable: true
---

# Make and change apps inside ai-space

The contract is docs/app-studio.md of ai-space. In short:

- **Make one:** `space app create <name> --title "<Title>" --description "<one sentence>"`. The Space
  copies its package template to `app-src/<name>/` in the workspace, packs it and installs it. The
  panel's "New app" has already done this when it sent you here: do not create it again.
- **Asked for an app in a conversation:** do not interview the person. Pick a short name and a title,
  create it at once, build a small first version that really does the thing asked, install it and show
  it with `echo '[[show app:<name>]]'`. Then run the checks below, fix what they find, build again and
  say in a line or two what it does and what could come next.
- **The person may be asked first** whether the app may be made or installed, and the command says
  so while they have not answered. Run it again until they do; a script or a server on a port of your
  own is no substitute, since it stops with the conversation and is not in their panel.
- **Change it:** edit the files in `app-src/<name>/`. Read its `AGENTS.md` first.
  - `space.yaml` is spec 2 (docs/app-packages.md): keep `name`, `requires`, `offline` and `launch`
    valid. Do not raise `version`: the build does.
  - `server.ts` is the app's process: `Bun.serve` on `process.env.PORT`, hostname `127.0.0.1`,
    `/healthz` answering. `public/` is the page (Bun HTML import); use relative URLs.
  - Every page keeps the three page rules (docs/app-spec.md#app-pages), which the template already
    has: **full-bleed** (the layout fills the window; no outer border, card, radius or padding
    around the app), **Chinese and English** (every visible string in `app.ts`'s `zh`/`en`
    dictionary, the 中 / EN switch, an `i18n: zh:` title and description in `space.yaml`), and a **theme button** (system → light
    → dark, saved, applied in `<head>` before the first paint).
  - The page opens in a frame under the panel's one header, often beside an open conversation: lay it
    out by its own width, and mark each control of its header with `data-space-item`
    (docs/app-spec.md#the-system-bar), or nobody can reach it there.
  - **No chat, question box or assistant button.** New conversation in that header is the one way in to
    the AI (docs/app-spec.md#one-way-in-to-the-ai). The page says what is on screen
    (`spaceTalk.context`) and reads its data again after an answer (`onAnswer`), as the template does.
    What the person may ask for in words is a command of the app, named in its `AGENTS.md`; a write
    that cannot be undone is never in an agent's `tools`.
  - The default template uses Bun built-ins only (`bun:sqlite`, `fetch`, `Bun.file`) with no
    `node_modules` in the package; when npm dependencies are needed, add a `build:` section that
    installs and bundles them (docs/app-catalog.md#building-from-source). Keep data in
    `process.env.SPACE_APP_DATA_DIR`.
  - Agents, widgets, tasks and storage go in `space.yaml` as docs/app-spec.md describes them;
    package rules (docs/app-packages.md#installed-tasks-and-agents): task URLs are paths like
    `/jobs/refresh`, cron tasks name their zone.
- **Install the change:** `space app build <name>`. It packs the directory as it is, upgrades the
  installed app (patch version + 1) and keeps the previous version for a rollback. A refusal names
  the reason (an invalid `space.yaml`, a symlink, an app that does not start or answer `/healthz`):
  fix it and build again.
- **Check it:** start the source on a spare port with scratch data (`eval "$(space app env <name> --dev)" &&
  PORT=4791 bun app-src/<name>/server.ts`, stopped afterwards; never the plain `space app env`, whose
  paths are the installed app's data) and run the app-fix skill's checker, which sits
  next to this skill in ai-space's `skills/` (in the workspace: `.claude/skills/app-fix/`):
  `bun <this skill's dir>/../app-fix/verify-app.ts http://127.0.0.1:4791/ --out /tmp/<name>-check`.
  It screenshots 375 and 1440 px, zh and en, light and dark (add `--path` for every page) and reports
  errors, failed requests, overflow, full-bleed (also cards on a wall), language, theme, contrast,
  cut-off fields and buttons, raw Markdown, 12-hour times and US dates in Chinese, raw time zone
  names, the template's placeholder copy and icon, native date inputs and `alert`/`confirm`/`prompt`,
  the language order (?lang beats the saved choice, a reload keeps the switch), input font size and
  Enter while an input method composes. After `space app build`, check the installed app too:
  `bun <this skill's dir>/../app-fix/verify-app.ts --app <name> --out /tmp/<name>-installed`. A new or
  changed app is not done until a full (not `partial`) run is clean or you explain each remaining
  finding; look at the screenshots too. The checker sees the page in a tab of its own; the header, the
  narrow width beside a conversation and "In view" are looked at in the panel, at `/#/app/<name>`
  (docs/app-spec.md#checking-a-page). Without a browser for that, ask the person to look and say so.
  `space app open <name>` prints a one-use URL for the user; or ask them to open the tile.
  `space logs <name>` is not for packages: read `logs/<name>/package.log` in the workspace.

Tell the user what you built, what you could not do, and how to use it. Never push anything to
GitHub or another remote for these apps unless the user asks.
