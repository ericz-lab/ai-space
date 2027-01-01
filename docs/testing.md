# Testing

`bun run check` is the typecheck, the lint, the boundary, boundary-cast and dead-code checks, and the whole suite ([AGENTS.md](../AGENTS.md#validation)); it is what the pre-push hook runs, and CI runs the same steps one by one (`.github/workflows/core.yml`).

## The runner

`bun run test` (`scripts/test.ts`) runs every file the root `bun test` finds (every `*.test.*`/`*.spec.*` outside `node_modules` and dot-folders) in a `bun test` process of its own:

- one per core, at most 16; `--jobs N` or `AI_SPACE_TEST_JOBS` sets it;
- the slowest files of the last run first (`node_modules/.cache/ai-space-test/times.json`), or on a machine without one, such as a CI runner, those of `scripts/test-times.json`;
- with `--shard I/N` one of N parts of the files, for N machines: the Windows CI job runs as two. The parts are balanced by `scripts/test-times.json`, the slow files' times in ms on the Windows runner, which is checked in because every machine must split the files the same way. A shard's summary names its 40 slowest files: when the two jobs drift apart, copy the new times in from there;
- each with its own temporary folder (TMPDIR) and HOME in it, removed when the file ends; on Windows only the HOME, since Git Bash maps `/tmp` to the TEMP of the first MSYS process and keeps it while any lives, so a per-file TEMP that was removed broke every later `bash`;
- path filters as `bun test` takes them, and `bun test` flags passed to every file (`bun run test src/space/bus --timeout 20000`);
- a failing file's whole output, then a summary with the slowest files; exit code 1 on any failure;
- a file still running after 2 minutes is stopped and failed (`--file-timeout <seconds>`), so a hung one cannot hold CI.

`bun run test:serial` is the plain single-process `bun test`; `bun test ./path/file.test.ts` stays the quick way to run one file.

A test file therefore runs beside others. It takes a port with `port: 0` and `hostname: "127.0.0.1"` (a server on every address can share its port with another process's `127.0.0.1` listener, and fetches then reach the wrong one), keeps its files in its own `mkdtemp` directory, and waits for events rather than for fixed times that a loaded machine stretches. Where there is no event to wait for, `eventually` (`src/space/testing.ts`) looks until a condition holds, for up to 10 seconds. A file that cannot runs alone after the others: add it to `SERIAL` in `scripts/test.ts` with the reason, and the one system that needs it if only one does (the list is empty).

## The temporary home

Tests start services, write units and sweep them; run with the real home they have removed a machine's own `space.<app>` LaunchAgents. So every `bun test`, the root's and `desktop/electron`'s, has the preload `scripts/test-home.ts` (`bunfig.toml`):

- Unless the process already started hermetic (`AI_SPACE_TEST_HOME` naming a HOME under the temporary folder, as the runner sets it), the preload runs the same `bun test` command again with a fresh temporary folder (TMPDIR) and HOME in it, waits for it and removes the folder. Changing `process.env` in place is not enough under Bun 1.3: `os.homedir()` and spawned children keep the environment the process started with.
- The child gets no `XDG_*_HOME`, `CODEX_HOME`, `DSH_HOME`, `CLAUDE_CONFIG_DIR` or `SPACE_*` (except `SPACE_TEST_*`, which tests opt in with); on Windows also USERPROFILE, APPDATA and LOCALAPPDATA in the home. What is dropped is in `scripts/test-env.ts`.
- On macOS the folder is under `/private/tmp`, not the per-user `$TMPDIR`: that one piles up entries over time, and Bun reads every directory above a script it starts, so a `bun` start below 140,000 entries took 0.3 s instead of 0.02 s.
- The command line is read back with `sysctl KERN_PROCARGS2` on macOS and `/proc/self/cmdline` on Linux. Windows has no way here, so there the preload changes its own process's variables only; use `bun run test`, whose files all start hermetic.

So no test reaches this user's `~/.ai-space`, `~/Library/LaunchAgents` or `~/.config/systemd/user`. `scripts/test-home.test.ts` proves it with a nested `bun test` started with a fake real home. Scripts that are not `bun test` (the Electron client's harnesses, an archive's installer) still need a temporary HOME given by hand.

## SQLite in tests

The same preload changes two things about `bun:sqlite` in a test process, and nothing outside one:

- Every database a test opens runs with `PRAGMA synchronous = OFF`. The stores open in WAL mode at the default FULL, so every commit waits for the disk: 4.5 ms on a Windows runner against 0.6 ms on Linux, which made the SQLite-heavy files several times slower there. A test's data is thrown away with its folder. `scripts/test-home.test.ts` checks it.
- `close()` also finalizes the statements the database prepared. Bun 1.3's `close()` finalizes only the `query()` cache; the statements `transaction()` keeps (BEGIN, COMMIT, ...) hold the connection, and its files, open until the object is collected.

## Closing before removing

POSIX removes a file that is still open; Windows refuses until the last handle is gone. So a test closes what it opened in its folder (a store's database, a server, a child process that runs there, which holds its working directory) before `removeTemp` removes the folder, as the service's shutdown would. On Windows `removeTemp` retries for about half a second and then leaves the folder behind rather than fail a test whose subject passed; each retry is time the file waits. The Windows CI job sets `AI_SPACE_TEST_STRICT_TEMP=1`, under which a folder still in use after the retries fails the test instead, so a teardown that stops closing shows up there and not as a slower suite.

## Golden files

Output that a person or another program reads is pinned whole, in a checked-in file a reviewer reads as it is, rather than by a few `toContain` lines:

- **CLI transcripts.** `src/cli/<noun>.test.ts` runs each verb's real body through `run` against a scripted Server (`goldenFile` in `src/cli/testing-golden.ts`) and compares the transcript with its section of `src/cli/__golden__/<noun>.txt`: the command line, each request (`> METHOD path body`, with the token when it is not the operator's), stdout, stderr and the exit code. The clock stands at 2026-03-01 12:00 UTC, temporary paths read `<home>`, and what differs between machines (sizes of an archive, durations, a minted token) is masked. A section no case produced fails the file.
- **Generated files.** `expectGolden` (`src/space/testing-golden.ts`) compares a whole generated file (the Server's systemd unit and LaunchAgent, an app's unit, LaunchAgent and env file, the `space.yaml` of `space app new`) with its copy in `__golden__/` beside the test.

After a deliberate change, write them again and read the diff, which is what a user or a machine would see change:

```bash
bun run test:golden src/cli src/space/services/server.test.ts   # or any test files that use them
```

(`SPACE_TEST_UPDATE_GOLDEN=1 bun test <files>`; the variable passes the temporary home's filter, as every `SPACE_TEST_*` does.)

## Panel regression suite

`bun run e2e` drives the web panel like a person over the DevTools protocol and checks that its base features still work: run it after every larger change to the panel or to a route the panel shows. It is not part of `bun run check` (it needs Chrome); the case list's own checks are (`cases.test.ts`, through `scripts/verify-space.test.ts`).

```bash
bun run e2e                        # every case; about 7 s for the whole list on a laptop
bun run e2e --only chat,settings   # cases with that tag or id (or a part of an id)
bun run e2e --list                 # the cases, their tags and titles
bun run e2e --jobs 4 --out <dir>   # how many cases at once (default: up to 8); where the report goes
bun run e2e --keep                 # leave the Server and Chrome up at the end (Ctrl+C stops them)
bun run e2e --electron             # experimental: the Electron client's window instead of Chrome
```

What a run does (`.claude/skills/verify-space/e2e/run.ts`):

- One throwaway Server, isolated as `control-space up` isolates one (a temporary HOME and workspace, two free ports, `SPACE_SUPERVISOR=operator`, no router, no default apps), whose only runtime is the stand-in Claude CLI `src/space/runtimes/testing-live.ts` (written into the workspace's `runtimes.yaml`). It answers a chat with `echo: <text>`, says it is signed in when the health probe asks, and calls no model: a run costs nothing and needs no network.
- One headless Chrome (`$CHROME` picks the binary), started at the same time as the Server; the browser's DevTools socket is opened with Bun's own WebSocket (`skills/app-fix/cdp.ts`), no other dependency.
- Each case in a browser context of its own (empty storage: English, light, 1440x900), several at once. A step waits up to the case's `timeout` (10 s by default) for what it expects. A case fails on a step that does not hold, and on any uncaught exception, `console.error`, or request that failed or answered 400 or more, unless the case's or the suite's `allow` pattern matches its line (`<method> <url> <status>` for a request).
- The report in `<tmp>/ai-space-e2e/<time>/` (or `--out`): `report.md` (a table, then each failure with its step, its page address, its console and network lines and a screenshot), `report.json`, `<case>-fail.png`, and the Server's `server.log`. The exit code is 1 when any case failed, 2 when the run could not start.

The Server is shared: cases that change it must not break another that runs at the same time. Each chat case that sends talks to an agent of its own (an agent's open conversation is the Server's, not the tab's), and no case expects an empty Inbox while `inbox-notification` adds to it.

The list has two parts. The cases tagged `shell` drive what a browser gets at `/`; the others drive the old panel and start at `/classic` ([unified-shell.md](unified-shell.md#where-each-one-opens)).

### Adding a case

A case is an entry of `.claude/skills/verify-space/e2e/cases.yaml`:

```yaml
- id: inbox-notification            # lower-case words joined by -
  title: A notification an app sends shows up in the Inbox and can be marked read
  tags: [inbox]                     # for --only
  timeout: 20000                    # optional, per step, ms
  allow: ["GET .*/favicon.ico 404"] # optional: console or network lines this case expects
  steps:
    - goto: /classic
    - api: { path: /api/notify, method: POST, body: { app: e2e-probe, title: "E2E inbox check", text: "hi" }, status: 202 }
    - goto: "#inbox"
    - see: role=dialog[name="Inbox"]
    - click: role=button[name="All"]
    - text: E2E inbox check
```

Steps (one key each):

| step | does |
|---|---|
| `goto: /path` or `goto: "#link"` | loads a path on the Server, or a [panel link](panel.md#panel-links) on the front end the page shows (`/classic`, else `/`), and waits until it drew |
| `click: <target>` | a real mouse click at the element's centre, once it is enabled and nothing covers it |
| `type: { into: <target>, text: … }` | focuses the field and inserts the text (never presses Enter) |
| `press: Enter` | a key, with modifiers as `Control+KeyK` (`parseKey` of control-space) |
| `select: { in: <target>, option: … }` | picks a `<select>`'s option by its text |
| `see: <target>` / `gone: <target>` | waits for exactly one visible match / for none |
| `text: …` / `noText: …` | waits for the page's visible text to contain it / to no longer contain it |
| `js: <expression>` | waits for the expression, evaluated in the page, to be truthy |
| `api: { path, method?, body?, status?, has? }` | a request from the page (its origin and sign-in); a GET is asked again until its status (2xx by default) and `has` hold, any other method is sent once |
| `viewport: 375` | a phone (375x812, touch, 2x; `419x936` too; `375xH` is one whose view gave way to its keyboard); `1440` or `WxH` for a desktop |
| `device: linux-phone` | the desktop client on a phone with Phosh (`DEVICES` in `cases.ts`): 419x936, a mouse as its main pointer (as the client said until 0.6.7), touch points, the client's user agent; before the first `goto`. A `viewport: 419x726` after it is its view above its keyboard, the screen stays |
| `device: android-phone` | the Android client on a large phone (412x915) whose web view is an old one: `URL.canParse` and `field-sizing`, newer than Chromium 117, are taken away before the page runs. An emulation: the browser is still this Chrome. The shell is at `/next` there |
| `safeArea: { top?, bottom? }` | what the page reads as `env(safe-area-inset-*)`, in pixels: an iPhone's status bar and home indicator are 59 and 34 |
| `reload: true` | reloads and waits for the panel |
| `shot: <name>` | saves `<case>-<name>.png` in the report folder |

A case with `apps: [listener, murmur]` runs on a second Server where a package of each name is installed, all with the page of `.claude/skills/verify-space/e2e/listener/`, which records from the microphone. Chrome's microphone is made up and granted to every page, so such a case tests ai-space's own question, not the browser's.

A case with `speech: true` runs on a Server of its own that can dictate, through the stand-in speech server `.claude/skills/verify-space/e2e/speech.ts`: while the made-up microphone records it hears a draft that stops halfway, and the case picks what comes 1.5 s after the stop with the voice language (`localStorage` `panel-voice-language`): `zh` the whole, corrected sentence, `ko` an error, `ja` nothing; `en` is `zh` with a longer draft 2.5 s after the first, which corrects it; `auto` drops the link after the draft. A clip gets the whole sentence, with `ko` an error.

A case with `peer: true` runs on a Server to which a second one, `mac`, is connected as a peer: its page shows the work, the agents and the projects of both, and `/api/peers/mac/…` reaches the second.

A target is what `control-space` takes: `role=button[name="Send"]` (the accessibility tree's role and exact name; `name^=` for the start of one), `text=Inbox` (contains) or `text="Inbox"` (exact), or a CSS selector. Prefer roles and names: they are what a person sees, and `bun run control-space snapshot` prints them. A case starts with `goto` (or `viewport`, `device`), and must check something (`see`, `gone`, `text`, `noText`, `js` or `api`); `cases.ts` refuses a list that breaks these rules before anything starts. Write it against what a person does (tiles, links, keys, menus) and check the result where it lands (the DOM, then the Server through `api`). Run it alone with `--only <id>` and then the whole list, a few times, before committing it.

### The Electron client

`bun run e2e --electron` (after `bun run electron:install` once) builds the client, starts it on a throwaway `--user-data` folder with the Server saved as its one Space and `--remote-debugging-port`, and runs the cases one at a time in its panel (without the `shell` ones; `/classic` is `/` there), which is an `<iframe>` of the client's shell page: input goes to the shell at the frame's offset, `viewport` steps are skipped, and storage is cleared and the Panel tab brought back before each case. It shows a window on the desktop while it runs. The case list is written for the panel in a browser, and the client handles some of it its own way (built-ins and chats open as tabs of the client, the panel has no Screens bar), so a part of the list fails there by design; use it to compare runs of the client with each other, not as a gate.
