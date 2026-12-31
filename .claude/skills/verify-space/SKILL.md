---
name: verify-space
description: Launch an isolated ai-space Server, drive its web page (the shell at `/`, the old panel at `/classic`) in headless Chrome like a user, and capture screenshots, accessibility snapshots, console and network evidence. Use to prove a change to the panel (src/web) or to a Server route the panel shows, before reporting it done.
---

# Verify ai-space's web panel

`control-space` starts a throwaway Server plus headless Chrome, then drives the panel over the DevTools protocol. Every command is one short-lived process that reattaches through a state file, so run them one at a time from the checkout root. `bun run control-space --help` and `bun run control-space <command> --help` are canonical; `--json` on any command gives machine-readable output, and a failure prints a `next:` line naming the command to run.

## Launch

```bash
bun run control-space up                  # prints url, pids, evidence folder
bun run control-space up --session b      # a second instance side by side
bun run control-space up --env SPACE_DESKTOP_ENABLED=1 --env SPACE_NAME=desk   # extra variables for the Server
```

`--env KEY=VALUE` (repeatable) adds a variable to the Server's environment, for a feature that is off by default (`SPACE_DESKTOP_ENABLED=1`) or a token an outgoing connection reads (`--token-env`). It cannot set what keeps the instance isolated (`HOME`, `SPACE_HOME`, `TMPDIR`, `PATH`, `SPACE_HOST`, `SPACE_PORT`, `SPACE_PACKAGE_PORT`, `SPACE_SUPERVISOR`); the Server's `PATH` is the caller's, so a CLI the feature needs (`tailscale` for the mesh) must be on it. A Server with the desktop on reaches this machine's real screen with the grants of the shell that ran `up`.

`restart [--env KEY=VALUE]...` stops only the Server and starts it again on the same workspace and port, with `up`'s variables plus these, and reloads the page. Use it for what a Server reads only at boot, when the value exists only after the Server's first boot: an outgoing connection's token, issued by the other Space for this one's Space ID (`curl <url>/api/space` gives the ID).

`up` never touches this machine's own Server or workspace. It creates a run folder under the OS temp folder with a fresh `HOME`, `SPACE_HOME`, `TMPDIR` and Chrome profile, picks two free ports (panel and package gateway), and starts `bun src/index.ts start` with an environment built from nothing: `SPACE_SUPERVISOR=operator` (so it can never write or sweep `space.<app>` LaunchAgents), `SPACE_ROUTER=none`, `SPACE_DEFAULT_APPS=none`, `SPACE_NAME=verify-<session>`. It refuses to start if either folder overlaps the real home or `~/.ai-space`. Chrome runs `--headless=new --use-mock-keychain --no-first-run --disable-updater-scheduler --disable-features=BackForwardCache` (a left page kept alive keeps its event stream, and six of them stall every load on Chrome's six connections per host) with its own `--user-data-dir` and `--remote-debugging-port=0`; `$CHROME` overrides the binary. Without `--disable-updater-scheduler`, Google Chrome on macOS runs its bundled `GoogleUpdater --install` and then `--wake-all` about 20 s after start, as its own children, in the real `~/Library/Application Support/Google/GoogleUpdater` whatever HOME says (`--disable-background-networking`, `--disable-component-update`, `--enable-automation` and `--simulate-outdated-no-au` do not stop it); with it, no updater process descends from this Chrome (checked with Chrome 158, up to 120 s). What the flag cannot stop: the machine's own updater, which `com.google.GoogleUpdater.wake` (a LaunchAgent) and every other running Chrome (yours, another agent's) start on their own schedule, so that folder can still change while a session runs; check a process's parent before blaming this one. A Chrome for Testing binary (for instance Playwright's `~/Library/Caches/ms-playwright/chromium-<n>/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`) ships no updater at all, but still writes its crash settings to the real `~/Library/Application Support/Google/Chrome for Testing`. Ready means the panel rendered into `#root` and the page settled, not only that the port answers; a boot takes about 3 s.

Nothing needs seeding: an empty workspace under the default external sign-in treats a loopback browser as the owner, so the page opens signed in. `/` is the shell, on its start page (the message box; `/#/all` lists everything); `/classic` is the old panel, on Home with the "Add your first apps" card. Both have the built-in agents `space/assistant`, `space/director`, `space/engineer`, `space/ui-fixer`, `space/page-editor` (`space/developer` shows on the Develop page only).

What this instance can prove: everything the panel draws from the real Server (the shell's pages, the old panel's screens and library, search, chat windows and their controls, inbox, orders, shortcuts, settings, terminal, store pages that need no download), real routes, real storage, both languages and themes, desktop and phone widths. What it cannot: an agent's reply (the temporary HOME has no runtime credentials, so every model shows "not signed in"; a send would fail), installed apps (`features/widgets.md` adds the repo's app template for one widget card, unreachable), the router's hostnames, `SPACE_AUTH=builtin` sign-in, LaunchAgent supervision, and the Electron or phone clients. For a sign-in flow use the fake Space below; for a reply, say plainly it was not verified.

## Doctor

```bash
bun run control-space doctor
```

Read-only. Checks the Server pid is the one `up` started (pid and start time), the port is listened on by that pid, `/api/space` answers with this session's name, `/` serves the page, Chrome and the keeper are alive, and the page rendered with no uncaught error since its last load. Run it first whenever anything looks off; exit 1 prints the next command.

## Drive

```bash
bun run control-space goto '/#/all'                                        # the shell: #/ #/all #/inbox #/settings/models #/tool/orders
bun run control-space type 'main textarea' 'Draft only'                    # the start's message box
bun run control-space goto /classic                                        # the old panel
bun run control-space goto '#chat=space/assistant'                         # its links: #inbox #orders #settings #store #shortcuts #terminal
bun run control-space click 'role=button[name="Close"]'                    # and its tiles: 'role=button[name="Space Assistant"]' on Home
bun run control-space type 'role=textbox[name="Message"]' 'Draft only'     # inserts text; never presses Enter
bun run control-space press Meta+KeyK                                      # focuses search; Escape closes the open window
bun run control-space hold '.launcher' --ms 700                            # real press-and-hold: at /classic the background's long press = edit mode
bun run control-space dialog dismiss                                       # answer a native confirm(); accept [--text ...] for prompt()
bun run control-space wait-settle                                          # no request in flight, DOM unchanged 500 ms
bun run control-space snapshot --within 'role=dialog[name="Space Assistant"]'
bun run control-space eval 'document.documentElement.dataset.theme'        # read state after a user path; never drive with it
bun run control-space mouse move canvas --at 0.9,0.5                        # the mouse at a point of an element (fractions of its box)
bun run control-space mouse wheel canvas --at 0.4,0.4 --dy 200              # also click, dblclick, right, drag --to 0.6,0.4
bun run control-space viewport 375                                         # phone: 375x812, touch, 2x; 1440 = desktop 1440x900
bun run control-space lang zh && bun run control-space theme dark          # stored as the Settings menus store them, then reload
```

`press` sends each modifier as its own key event, down before the key and up after it, as a keyboard does, so a page that follows keys one at a time (the Remote Desktop viewer) sees `Meta+KeyA` as ⌘ held while A is pressed.

Targets: a CSS selector, `text=Inbox` (contains, any case), `text="Inbox"` (exact), `role=button[name="Send"]` (the accessibility tree's exact name; `snapshot` shows roles and names), or `role=button[name^="Updates"]` (the name starts with it: a count joins some names, "Updates 2", "Widgets 1"; a near miss suggests it). Exactly one visible match is needed; when several are visible and only one is on screen, that one is taken; otherwise the error lists the candidates. `click` and `hold` press at the element's centre and refuse when something else covers that point (`--force` overrides); on a touch viewport (`viewport 375`) they are a finger, and Chrome's touch adjustment may move the press onto a nearby button. A `<select>` is driven as a person does: `click` it, `press ArrowDown`, `press Enter`.

Native dialogs: a JS `alert`/`confirm`/`prompt` blocks the page. The command that opened it returns at once with `the page shows a native confirm("…")` and a `next:` line; until `dialog accept` or `dialog dismiss` answers it, every other page command refuses with the same `next:`, `doctor` fails on it, and `console` notes it. The keeper records each one (and its answer) in `console`.

A `#link` given to `goto` opens on the front end the page shows. In the shell an old link leads to its page there (`#inbox` to `/#/inbox`); at `/classic` it opens the window.

Stable handles for the old panel's chat (src/web/Chat.tsx, at `/classic`; the shell's conversation is `src/web/shell/Talk.tsx`): the window is `aside.chat`, `role=dialog` named by the agent's title (`Space Assistant` / `空间助手`); composer `textarea[aria-label="Message"]` (`消息`); send `button.chat-send` (`Send` / `发送`, disabled until there is text); `Add images`, `New conversation`, `History`, `Open in a new tab`; selects `Runtime and model tier (full context)` and `Permission`; side list `navigation` named `Recent sessions`. Home tiles are `div.tile.agent[aria-label="<title>"]` with role button. Gotchas:

- `lang` and `theme` reload the page, which closes any window: reopen it with `goto '#chat=space/assistant&text=Draft%20only'` (the `text=` draft is never sent).
- Names follow the language. In `zh` use `role=textbox[name="消息"]`, or language-free CSS: `'aside.chat textarea'`, `'button.chat-send'`.
- A closed chat stays in the DOM as a hidden `aside.chat`: check `snapshot` (no dialog) or `checkVisibility()`, not `querySelector`.
- `eval` takes an expression; for `await`, wrap it: `eval '(async () => { ... })()'`.
- Chrome once opened a tab of its own (`chrome://settings/help`, around a run of its updater; not seen again since `--disable-updater-scheduler`), and a built-in tile opens a new tab; a page behind another tab runs no animation, so a window stays at opacity 0. Every command brings the panel's tab to the front first; `doctor` lists other tabs.
- Enter in the composer sends. Do not `press Enter` there unless sending is the point and its failure is the expected evidence.

## Evidence

Everything lands in the evidence folder `up` printed (default `<tmp>/control-space-evidence/<session>-<time>/`, or `up --evidence <dir>`): `server.log`, `console.jsonl`, `network.jsonl`, and screenshots named `<nnn>-<WxH>-<lang>-<theme>.png` (`screenshot --name <label>`, `screenshot <file>`, `--full` for the whole page).

```bash
for vp in 1440 375; do bun run control-space viewport $vp; for l in en zh; do bun run control-space lang $l
  for t in light dark; do bun run control-space theme $t; bun run control-space goto '#chat=space/assistant'   # or a page of the shell, '/#/all'
    bun run control-space wait-settle; bun run control-space screenshot; done; done; done
bun run control-space console --fail-on-error       # messages and uncaught errors since the last call
bun run control-space network-log --failed          # requests with status; FAIL for errors and 4xx/5xx
```

Proof standards:
- Drive the real user path: tiles, links, keys and menus a person uses. `eval` reads state afterwards; it is not the proof.
- Capture the action and the state it produced: a snapshot or screenshot before and after, not only the end screen.
- Check side effects beyond pixels: the request in `network-log`, the row through the Server's API (`curl <url>/api/...`), `localStorage` via `eval`, a reload that keeps the state.
- A UI change gets screenshots at 1440 and 375, in `en` and `zh`, `light` and `dark` (the loop above), and `console` with no uncaught error.
- Open the screenshots you cite and say what they show. Say what you did not verify (agent replies, apps).
- Two instances can be peers: connect them as [work.md](../../../docs/work.md#connecting-a-computer-to-a-phones-space) says, each token given with `restart --env`; `SPACE_NAME` names them. `bun run e2e` has such a pair for cases with `peer: true`.

## Cleanup

```bash
bun run control-space down                 # add --session <name> for others
```

`down` stops only the three process groups `up` recorded (Server, Chrome, keeper), each matched by pid and start time, removes the run folder and the state file, and keeps the evidence folder, printing its path. Run it after every failed attempt too; a failed `up` cleans itself. Never kill by name (`pkill -f` would also hit this Mac's live Server and apps). No command touches anything outside its own temp state, so there is no `--dry-run`.

## Helpers

- `control-space.ts` - the CLI (`bun run control-space`, or `bun .claude/skills/verify-space/control-space.ts`). `__keeper` is internal: the background process that stays attached to the page, records console and network to the evidence folder, and holds the viewport emulation (DevTools drops an emulation when its session detaches).
- `../../../skills/app-fix/cdp.ts` - the DevTools client, shared with `verify-app` (it stays standalone there; control-space wraps it for one page target).
- `control-space.test.ts` - `bun test ./.claude/skills/verify-space/` (the test preload gives it a temporary home); add `CONTROL_SPACE_E2E=1` for the real up/doctor/type/down run.
- State lives in `<tmp>/control-space/<session>.json` (`CONTROL_SPACE_DIR` moves it).

## Regression suite

`bun run e2e` runs the base-feature case list of the shell and the old panel (`e2e/cases.yaml`) in one go: its own throwaway Server with the stand-in Claude runtime (a chat answers `echo: <text>`, no model, no cost) and one headless Chrome, cases in parallel browser contexts, about 7 s in all, a report with a screenshot of each failure. Run it after a larger change, before the targeted proof above; [docs/testing.md](../../../docs/testing.md#panel-regression-suite) has the step vocabulary and how to add a case.

## Feature map

`features/README.md` beside this file lists the panel's features, how a user reaches each and the end state that proves it; walk it for a broad regression sweep.

## Desktop (Electron)

`control-space` does not drive the Electron client in this version. The client's own harnesses live in `desktop/electron/dev/`; run them with a temporary HOME (the `desktop/electron/` section of `docs/repository-map.md`) after `bun run electron:install` once:

- Screenshots of every page and state against the fake Space, light and dark: `HOME=$(mktemp -d) bun run electron:shots`, or with options `HOME=$(mktemp -d) bun desktop/electron/dev/screenshots.ts --lang=zh --only=<regex>`.
- Flash check, every change of page recorded frame by frame (needs a desktop and screen-recording permission; local only): `cd desktop/electron && HOME=$(mktemp -d) bun run flicker`.
- Floating ball and spoken-note key in the running client (on macOS the key is fed to the hook's rules): `cd desktop/electron && HOME=$(mktemp -d) bun run desktop-selftest`.
- A stand-in Space from fixtures with the new shell (`--older`: a Server from before it), with sign-in modes the real instance lacks (`ready`, `access`, `builtin`, `both`, `not-a-space`): `HOME=$(mktemp -d) bun desktop/electron/dev/fake-space.ts --port=8790 --mode=builtin`.
- Linux only, GlobalShortcuts through the real xdg-desktop-portal on a private bus: `cd desktop/electron && HOME=$(mktemp -d) bun run portal-check`.
