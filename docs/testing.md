# Testing

`bun run check` is the typecheck, the lint, the boundary, boundary-cast and dead-code checks, and the whole suite ([AGENTS.md](../AGENTS.md#validation)); it is what the pre-push hook runs, and CI runs the same steps one by one (`.github/workflows/core.yml`).

## The runner

`bun run test` (`scripts/test.ts`) runs every file the root `bun test` finds (every `*.test.*`/`*.spec.*` outside `node_modules` and dot-folders) in a `bun test` process of its own:

- one per core, at most 16; `--jobs N` or `AI_SPACE_TEST_JOBS` sets it;
- the slowest files of the last run first (`node_modules/.cache/ai-space-test/times.json`);
- each with its own temporary folder (TMPDIR) and HOME in it, removed when the file ends; on Windows only the HOME, since Git Bash maps `/tmp` to the TEMP of the first MSYS process and keeps it while any lives, so a per-file TEMP that was removed broke every later `bash`;
- path filters as `bun test` takes them, and `bun test` flags passed to every file (`bun run test src/space/bus --timeout 20000`);
- a failing file's whole output, then a summary with the slowest files; exit code 1 on any failure;
- a file still running after 2 minutes is stopped and failed (`--file-timeout <seconds>`), so a hung one cannot hold CI.

`bun run test:serial` is the plain single-process `bun test`; `bun test ./path/file.test.ts` stays the quick way to run one file.

A test file therefore runs beside others. It takes a port with `port: 0` and `hostname: "127.0.0.1"` (a server on every address can share its port with another process's `127.0.0.1` listener, and fetches then reach the wrong one), keeps its files in its own `mkdtemp` directory, and waits for events rather than for fixed times that a loaded machine stretches. A file that cannot runs alone after the others: add it to `SERIAL` in `scripts/test.ts` with the reason, and the one system that needs it if only one does (the list is empty).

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
