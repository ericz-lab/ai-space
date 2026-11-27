# Electron desktop client

`desktop/electron/` is the cross-platform desktop client of an AI Space. One codebase in
Electron, TypeScript and React runs on macOS, Windows and Linux. It shows the things (事) the
Space is doing or has done for the person, the ones waiting on them, and their results.

Phase 1 (this folder today) covers the windows: Home, a thing's detail, All, first run, and the
error and loading states. Phase 2 adds the capsule (the one place to type or speak) and its
global hotkey.

## Why Electron

The owner decided to build one unified client for the three desktop systems. Over time it
replaces the three native UIs (`desktop/macos`, `desktop/windows`, `desktop/linux`). One UI means
one design (design version 14 in the `ai-space-ui-design` repository), one string table and one
connection layer. The native clients keep working until it can replace them; nothing in them
changed.

## What the person sees

- **The unit is a thing (事), not a chat.** Each Orders topic is one thing. Agents (the Director,
  engineers and other delegates) never appear by name. A delegate's `Engineer: ` prefix is taken
  off its question.
- **Home**: up to 6 cards, needs-you first, then working, then the most recent.
  - A needs-you card shows the question. When it waits on exactly one plain approval, it also
    shows 确认 / 取消.
  - A failed card says why and offers 再试一次.
  - A working card shows a progress sweep.
  - 全部 › leads to All. The footer links (应用, 定时, 设置) open placeholder pages.
  - There is no text input on Home. "接着说" (the hotkey hint) is a hint only.
- **First run** (no things yet): a short welcome with example requests. Its links call the
  capsule, which does nothing in phase 1.
- **Detail**:
  - The result, as sanitized Markdown.
  - The rail: 你说的 (what the person said, with any screenshots), the 接着说 hint, 再做一次 and
    删除. 删除 asks first in a native dialog.
  - Needs-you variant: a reason strip, 确认 / 取消, and the answers when the approval asks a
    question.
- **All**: grouped by day (today, yesterday, this week, last week, then by month). It has filter
  chips with counts (全部, 等你确认, 正在做, 没做成) and a search over title, what was said and
  the summary.
- **States**: loading (shown after 300 ms) and one screen per problem: not found on this
  computer, not an AI Space, sign-in needed, Orders not supported, gone, offline, other error.
  A refresh that fails once keeps the data already shown.

The look:

- The stylesheets are the design's `ui.css`, `flow.css` and `pages.css`, copied unchanged with
  their `as-` classes. `client.css` holds only what the app adds (drag regions, scrolling, the
  states).
- System fonts. Light and dark follow the OS.
- Green means working, red means needs you or failed, grey means done.

The title bar is the only difference between systems:

- macOS: the native traffic lights and the name centred.
- Windows and Linux: a frameless window with a drawn bar (the logo and the name on the left,
  three line-glyph controls on the right, draggable).

The product name is one value, `BRAND` in `desktop/electron/src/brand.ts`. The title bar, the
window title and packaging all read it.

The interface is in Chinese or English, following the OS. The client has its own string table,
`src/shared/i18n.ts`, and does not use the server's `src/web/messages.ts`.

## How it connects and authenticates

Only the main process talks to the Space, over HTTP. The page has no network access.

- **This computer's Space** (the default):
  - The base URL is `http://127.0.0.1:<SPACE_PORT>`. The port comes from `$SPACE_HOME/.env`, or
    `~/.ai-space/.env` when `SPACE_HOME` is unset, and is 8700 when neither names one.
  - The client checks that `GET /api/space` answers `product: "ai-space"`.
  - Calls carry `Authorization: Bearer <operator token>`, from `<home>/run/operator-token`.
    The token is read at the time of every call. It is never stored by the client, never given
    to the page and never logged.
- **Another Space**: set `AI_SPACE_URL` (and optionally `AI_SPACE_TOKEN`, sent as the bearer).
  The operator token is never sent to a URL given this way.
- **A write without a bearer** carries `Origin: <base URL>`, which the Space's same-origin rule
  accepts.
- The connection layer is a `{ baseUrl, bearer? }` pair (`src/main/connection.ts`). A settings
  page in a later phase can swap where it comes from (`ConnectionSource` in
  `src/main/session.ts`).
- Requests do not follow redirects and time out.

The client uses these routes:

| Route | Use |
|---|---|
| `GET /api/space` | Is this an AI Space? (public) |
| `GET /api/orders` | The unarchived topics: the cards and All. Not found → "this Space does not have Orders yet" |
| `GET /api/orders/topics/:id` | A topic with its orders and delegations |
| `GET /api/agents/space/director/sessions/:sid` | The transcript: the result is the last text part of the Director's last reply, without its `〔状态: …〕` line |
| `GET <agent>/runs/:runId/events` (SSE) | `approval_request` / `approval_resolved` of a needs-you topic's run and its waiting delegates' runs |
| `POST <agent>/runs/:runId/approvals/:requestId` | 确认 / 取消, with the answers to a question |
| `GET /api/agents/watch` (SSE) | Something changed: read again (also polled every 5 s while visible) |
| `POST /api/orders/:id/resend` | 再试一次 / 再做一次 |
| `PATCH /api/orders/topics/:id {archived:true}`, then `DELETE /api/orders/:id` for each order | 删除 |
| `GET /api/orders/:id/image` | The screenshot sent with an order (PNG, JPEG, WebP, GIF; 5 MB at most) |

`<agent>` is `/api/agents/<id>`, or `/api/peers/<machine>/agents/<id>` for a delegate on a peer.

## Security model

- The window:
  - `contextIsolation` on, `nodeIntegration` off, `sandbox` on, no `webview` tag.
  - Every permission request (camera, notifications, …) is denied.
  - The single-instance lock is held.
- The page:
  - It is the bundled `dist/renderer/index.html` and loads no remote content.
  - Its CSP: `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:`.
  - Navigation away from it is blocked.
  - Links (http, https and mailto only, without credentials) open in the system browser.
- The bridge: the preload exposes a narrow typed `window.space` (`src/shared/ipc.ts`). The main
  process:
  - refuses calls that do not come from the bundled page
  - checks every argument (`src/main/validate.ts`)
  - asks before deleting in its own dialog, so the page cannot delete by itself.
- Markdown:
  - Results are lexed by `marked` and built as React elements, never as HTML.
  - Raw HTML shows as text.
  - Images are not loaded; they become links.
  - Links outside http, https and mailto are plain text.

## Run, build, check, package

The folder has its own `package.json` and `bun.lock`. Electron is not a dependency of the
repository root, and the root `tsconfig.json` excludes the folder. From the repository root:

```sh
bun run electron:install   # bun install --frozen-lockfile in desktop/electron
bun run electron:dev       # build (unminified) and start against this computer's Space
bun run electron:build     # dist/: main.cjs, preload.cjs, renderer/
bun run electron:check     # the folder's typecheck and tests
bun run electron:package   # installers into desktop/electron/release/
```

Inside the folder:

- `bun package.ts --dir` makes the unpacked app only.
- `--mac`, `--win` and `--linux` choose the system.

The unit tests:

- They cover pure logic: card mapping and order, day groups, filters and search, relative time,
  discovery parsing, problem mapping, SSE, approvals.
- The orders service is tested against a stand-in Space, `dev/fake-space.ts`: reading, approving,
  sending again, deleting, and each kind of trouble.
- These tests import nothing from Electron, so the root `bun test` runs them too.
- The Markdown check (`markdown.check.tsx`) needs the folder's packages, so only
  `electron:check` runs it.

For development, also run inside the folder:

- `bun dev/fake-space.ts [--mode full|empty|signin|unsupported|error|not-a-space]` serves a fake
  Space on port 8790. Start the app with `AI_SPACE_URL=http://127.0.0.1:8790`.
- `bun dev/screenshots.ts <dir> [--real]` saves a PNG of every page and state.
- The app takes the flags `--route`, `--theme`, `--lang`, `--size`, `--platform` and
  `--screenshot=<png>`.

Packaging uses electron-builder (`desktop/electron/package.ts`):

| System | Output |
|---|---|
| macOS | dmg + zip, arm64 and x64 |
| Windows | NSIS installer, x64 and arm64 |
| Linux | AppImage + tar.gz, x64 and arm64 |

- The name and app id (`dev.ai-space.client`, distinct from the native Mac client's) come from
  `brand.ts`. The version comes from the root `package.json`.
- Icons are drawn from `docs/logo.svg` at packaging time. The mark sits on a white tile for
  macOS and on a transparent ground elsewhere.
- Builds are unsigned unless electron-builder's `CSC_NAME` / `CSC_LINK` name an identity.
  Notarization is not set up.
- **No release CI exists for this client yet.** `.github/workflows` and `release/` were not
  changed. Wiring it into the release is a later step.

## What phase 1 does and does not include

Included:

- Home, first run, detail (result, needs-you, question, working, failed), All.
- Approve, deny and answer; send again; delete.
- The error and loading states, zh/en, light/dark, the per-system title bar, packaging config.

Not included:

- The capsule (typing and speaking), the global hotkey, notifications, a tray icon.
- Settings, Apps and Scheduled; those pages are placeholders.
- Choosing another Space inside the app (only `AI_SPACE_URL`).
- A proxy.
- Signed or notarized builds, and release CI.

The design shows some things the API does not give yet, so the client leaves them out rather than
invent them:

- The result's type chips (file, web page) and the drawn thumbnails. A card shows the result's
  first lines instead.
- 在浏览器里打开 / 存成文件.
- "做了什么" steps in plain words. The transcript only has tool calls.
- The 定时 filter.
- A working card's current step.

## Phase 2 seams

- **The capsule**: `src/main/capsule.ts` `openCapsule({ text? })`, reached through the
  `capsule:open` channel. The first-run links already call it.
- **The hotkey**: it registers in `app.whenReady()` in `src/main/index.ts` (marked there) and
  calls `openCapsule`. `hotkeyLabel()` in `src/shared/platform.ts` is the label the hints show.
- **Pages**: `PAGES` in `src/renderer/index.tsx` maps each route of `src/shared/routes.ts` to a
  page. `apps`, `scheduled` and `settings` are placeholders to replace.
- **The main process can send the page somewhere**: `app:navigate` (a hash) and `orders:changed`.
- **Settings**: `ConnectionSource` in `src/main/session.ts`, for choosing a Space. A theme
  setting would set `nativeTheme.themeSource`.
