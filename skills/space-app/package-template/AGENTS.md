# My App

An ai-space app made inside ai-space. This directory is its source; what runs is the installed
package, made from it by `space app build my-app`.

- `space.yaml` - the app's declaration (spec 2, docs/app-packages.md in ai-space). Raise nothing by
  hand: `space app build` raises the patch version each time.
- `server.ts` - the process ai-space starts on demand, with `PORT`. Loopback only. `/healthz` must
  answer.
- `public/` - the page, bundled by Bun's HTML import. Use relative URLs.
- `model.ts` - `ask(prompt, { tag })` calls the Space's model service.

Rules: Bun and its built-in APIs only (`Bun.serve`, `bun:sqlite`, `fetch`), no `node_modules`; keep
data under the directory in `SPACE_APP_DATA_DIR` when the app needs to keep any. After a change, run
`space app build my-app` and open the app to check it.

A dev copy of the source runs with scratch data, never the installed app's:
`eval "$(space app env my-app --dev)" && PORT=4791 bun server.ts`. `--dev` keeps the app's token and
API URL and points `SPACE_APP_DATA_DIR`, `DATABASE_URL*` and `BLOB_URL` at a scratch directory
(`--data <dir>` to choose it). The plain `space app env my-app` prints the installed app's real data
paths; a dev server started with it reads and writes the person's data.

Keep what the template already does. Each of these was once fixed by hand in many apps:

- **Usage.** `public/index.html` loads `/_space/usage.js`, so the panel shows the app's time in use.
  Keep the line in every page.
- **Fix this.** `public/index.html` also loads `/_space/feedback.js`, the space's Fix this (随手改): a button
  where the page has a tab of its own, none inside ai-space, where the person asks New conversation.
  Either way the change is made by this file, so keep its rules and checks current.
- **One way in to the AI.** New conversation, in the header ai-space draws over the page, is a
  conversation about this app beside it. Build no chat, question box or assistant button, and add no
  `assistant:` section. `app.ts` loads `/_space/talk.js`: `spaceTalk.context` says what is on screen
  (names and ids, never a text; call `tellTalk()` whenever that changes), `spaceTalk.compose({ text,
  selection })` is for the page's own "ask about this" button, `onAnswer` reads the data again. The
  script is missing outside ai-space, so every use is optional (docs/app-spec.md#one-way-in-to-the-ai
  in ai-space).
- **Commands for the agent.** The agent cannot press the page's buttons. What a person may ask for in
  words is a command of the app (`bun cli.ts list`, `show <id>`, `add ...`), named in this file. Without
  `agents:` in `space.yaml` ai-space's own assistant answers, by this file; with it, the first agent
  listed does. Its `tools` name the commands that run without asking: leave out the writes that
  cannot be undone, so the person is asked first.
- **Models.** Call models through `model.ts` and give each call a `tag` (`translate`, `summary`).
  Never name a model: the Space chooses it, and the operator can change it per app and tag.
- **Work for an AI.** A button that sets an AI to work on something (do this, plan it, change that
  project) starts a conversation in the Space, not a model call: from `server.ts`, `POST
  ${SPACE_API_URL}/api/talks` with the app's token and `{ ref, title, text }` (`ref` is the app's own
  name for the thing; add `project`, a Develop project's folder, for work on files). The page calls
  `spaceTalk.open(talk.id)`. `GET /api/talks?ref=`
  gives its state and last words; `needs-you` means it waits for the person, who is asked before the
  first one runs. Build no runner, transcript or approval of your own (docs/talks.md in ai-space).
- **Timeouts.** `server.ts` sets `idleTimeout: 255` and `model.ts` turns off fetch's timeout. A
  stream or a long model call would otherwise be cut after 10 s or 5 minutes.
- **Any width.** Inside ai-space the page is a frame, often beside an open conversation: lay it out by its
  own width (media or container queries), never by the screen or the device. `style.css` keeps it from
  growing wider than that. Check every page at 375 px and 1440 px wide, in both languages and both
  themes, and in ai-space with a conversation open beside it; long words, URLs, tables and
  images must not widen it.
- **Full-bleed.** The page fills the window edge to edge on a desktop and a phone: no page padding,
  outer border, rounded card or shadow around the app. Regions touch the edges and are split by
  1px rules (`.bar`, `main` in `style.css`).
- **Chinese and English.** Every visible string, `aria-label` and `title` included, is in the `zh`
  and `en` dictionaries in `app.ts` and goes through `t()`; mark fixed text in `index.html` with
  `data-i18n`. The 中 / EN switch in the top bar stays. The page takes a `?lang=` hint, then the saved
  choice, then the browser. Give `space.yaml` an `i18n: zh:` title and description too.
- **Theme.** The button in the top bar cycles system → light → dark; the default follows the
  system and the choice is saved. The inline script in `<head>` applies it before the first paint;
  keep it there. Colors are the tokens at the top of `style.css`, with the dark set written twice
  (system dark and `data-theme="dark"`). Use the tokens, not fixed colors.
- **System bar.** Inside ai-space the page's header folds away and the panel's one bar stands over it.
  Every control in the header the person needs carries `data-space-item` (`="main"` for the main
  action, `="back"` for the way out of what is open), or it cannot be reached there; the logo, the name,
  中 / EN and the theme button do not. Keep the `bar.js` line in `<head>` and the `space-bar` listener in
  `app.ts` (docs/app-spec.md#the-system-bar in ai-space).
- **Icon.** `icon.svg` is the panel tile and the browser tab icon.
- **No fixed hosts.** Never write a host name, a machine name or a public URL into the code. Use
  relative URLs in the page and `SPACE_API_URL` on the server.
