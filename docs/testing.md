# Testing

`bun run check` is the typecheck and the whole suite; it is what the pre-push hook and CI run.

## The runner

`bun run test` (`scripts/test.ts`) runs every file the root `bun test` finds (every `*.test.*`/`*.spec.*` outside `node_modules` and dot-folders) in a `bun test` process of its own:

- one per core, at most 16; `--jobs N` or `AI_SPACE_TEST_JOBS` sets it;
- the slowest files of the last run first (`node_modules/.cache/ai-space-test/times.json`);
- each with its own temporary folder (TMPDIR; TEMP and TMP on Windows) and HOME in it, removed when the file ends;
- path filters as `bun test` takes them, and `bun test` flags passed to every file (`bun run test src/space/bus --timeout 20000`);
- a failing file's whole output, then a summary with the slowest files; exit code 1 on any failure;
- a file still running after 2 minutes is stopped and failed (`--file-timeout <seconds>`), so a hung one cannot hold CI.

`bun run test:serial` is the plain single-process `bun test`; `bun test ./path/file.test.ts` stays the quick way to run one file.

A test file therefore runs beside others. It takes a port with `port: 0` and `hostname: "127.0.0.1"` (a server on every address can share its port with another process's `127.0.0.1` listener, and fetches then reach the wrong one), keeps its files in its own `mkdtemp` directory, and waits for events rather than for fixed times that a loaded machine stretches. A file that cannot runs alone after the others: add it to `SERIAL` in `scripts/test.ts` with the reason, and the one system that needs it if only one does. Today only `src/space/runtimes/codex-cli.test.ts`, on Windows: its SSH-path cases run their command through Git Bash, which exited 1 now and then beside other test processes on the 4-core runner.

## The temporary home

Tests start services, write units and sweep them; run with the real home they have removed a machine's own `space.<app>` LaunchAgents. So every `bun test`, the root's and `desktop/electron`'s, has the preload `scripts/test-home.ts` (`bunfig.toml`):

- Unless the process already started hermetic (`AI_SPACE_TEST_HOME` naming a HOME under the temporary folder, as the runner sets it), the preload runs the same `bun test` command again with a fresh temporary folder (TMPDIR) and HOME in it, waits for it and removes the folder. Changing `process.env` in place is not enough under Bun 1.3: `os.homedir()` and spawned children keep the environment the process started with.
- The child gets no `XDG_*_HOME`, `CODEX_HOME`, `DSH_HOME`, `CLAUDE_CONFIG_DIR` or `SPACE_*` (except `SPACE_TEST_*`, which tests opt in with); on Windows also USERPROFILE, APPDATA and LOCALAPPDATA in the home. What is dropped is in `scripts/test-env.ts`.
- On macOS the folder is under `/private/tmp`, not the per-user `$TMPDIR`: that one piles up entries over time, and Bun reads every directory above a script it starts, so a `bun` start below 140,000 entries took 0.3 s instead of 0.02 s.
- The command line is read back with `sysctl KERN_PROCARGS2` on macOS and `/proc/self/cmdline` on Linux. Windows has no way here, so there the preload changes its own process's variables only; use `bun run test`, whose files all start hermetic.

So no test reaches this user's `~/.ai-space`, `~/Library/LaunchAgents` or `~/.config/systemd/user`. `scripts/test-home.test.ts` proves it with a nested `bun test` started with a fake real home. Scripts that are not `bun test` (the Electron client's harnesses, an archive's installer) still need a temporary HOME given by hand.
