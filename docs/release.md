# Releases

Status: implemented. A release publishes one product ([editions.md](editions.md)): **AI Space
Desktop**, the desktop client in `desktop/electron` ([electron-desktop.md](electron-desktop.md)),
for macOS, Windows and Linux on x64 and arm64 (Windows not signed yet). Each copy carries the
Server (the service with its web panel) for its own system and CPU inside it
([below](#the-server-inside-the-client)) and installs it on the computer it runs on
([electron-desktop.md](electron-desktop.md#this-computers-space)). There is no separate Server
download any more (decided 2026-11-28); a headless Linux machine or a server runs the Server from
source ([install.md](install.md)).

Up to 0.3.x a release also published the Server as archives of its own
(`ai-space-<version>-<os>-<arch>.tar.gz`) with one-command installers (`release/get.sh`,
`release/get.ps1`, reached by `curl -fsSL https://ai-space.me/install.sh | bash` and
`irm https://ai-space.me/install.ps1 | iex`). Those installers are deleted; the release's
`install.sh` and `install.ps1` are now stubs that install nothing ([below](#what-a-release-contains)).
The native Mac, Linux and Windows clients that were AI Space Desktop up to 0.3.x were removed on
2026-11-28 ([editions.md](editions.md#ai-space-client)), and the Local edition was retired on
2026-11-24 ([editions.md](editions.md#what-is-published)).

One tag builds every file from one commit and one version. Nothing is published without a
person: the pipeline ends in a draft GitHub Release.

## What a release contains

Every client file is named product, version, system, CPU: `ai-space-desktop-…`.

| File | What it is |
| --- | --- |
| `ai-space-desktop-<version>-macos-<arch>[-unsigned].dmg`, `.zip` | AI Space Desktop for Mac (arm64 and x64), signed with a Developer ID and notarized; `-unsigned` when no signing identity is configured: for testing, macOS blocks it for everyone else ([below](#ai-space-desktop)) |
| `ai-space-desktop-<version>-windows-<arch>[-unsigned].exe` | Its installer for Windows (x64 and arm64), per user; not signed yet |
| `ai-space-desktop-<version>-linux-<arch>.AppImage`, `.tar.gz` | It for Linux (x64 and arm64): one file to run, or the unpacked app |
| `ai-space-desktop-<os>-<arch>.<ext>` | Copies of the files above without the version (and without `-unsigned`), so `releases/latest/download/ai-space-desktop-macos-arm64.dmg` and the download links on ai-space.me stay the same from release to release |
| `install.sh`, `install.ps1` | Compatibility stubs (`release/stub-install.sh`, `release/stub-install.ps1`): `curl … ai-space.me/install.sh \| bash`, AI Space Desktop clients from before the Server moved inside them and `space upgrade` of older Servers still fetch these names. They print where to get AI Space Desktop and the source install for a headless Linux machine, then exit 1, having installed nothing |
| `SHA256SUMS` | `sha256sum -c SHA256SUMS --ignore-missing` checks a download |
| `manifest.json` | Version, commit, the run that built it, every file's size and SHA-256 |

`release/manifest.ts` refuses any other file, a Server archive above all. The Server archive
still exists, but only inside each client, never as a release asset.

Only systems and architectures that are built and checked are published. Not yet: a signed
Windows app.

## Cutting a release

```bash
bun run set-version 0.2.0          # package.json and every copy of the version
bun run check
git commit -am "chore(release): 0.2.0"
git tag v0.2.0
git push origin main v0.2.0        # origin is GitHub; the deploy remotes are separate
```

The tag must equal `package.json`'s version, or the run stops at its first job. The run
(`.github/workflows/release.yml`):

1. **check**: the same checks as every push (`check.yml`: typecheck and tests on Linux and Windows,
   the Electron client's checks and its unpacked package with its Server on each system, the
   Android and iPhone clients' tests).
2. **electron-macos**, **electron-windows**, **electron-linux** (x64 and arm64 each): AI Space
   Desktop ([below](#ai-space-desktop)). Each job first builds the Server payload of its system and
   CPU (`bun release/server.ts --out desktop/electron/build/space/<mac|win|linux>-<arch> --os … --arch …`),
   then smoke-boots it where the runner's CPU runs its Bun (`bun release/smoke.ts <archive>`: macOS
   arm64 and Linux x64 and arm64; not macOS x64 on the arm64 runner, not Windows, whose archive has
   no bash launcher). The smoke test unpacks the archive, starts it with `PATH=/usr/bin:/bin` (no Bun
   of the machine's), checks `/healthz`, `GET /api/space`, the panel page and `space help`, stops it,
   and starts it again on the same workspace to prove the Space id survives. On Linux, where
   `systemctl --user` answers, the job also runs the archive's `install.sh` twice (an install, then an
   upgrade in place) with a temporary program directory and workspace, and `space uninstall --yes`.
   Then it packages the client, signed, notarized and checked on the Mac when the signing secrets
   exist (a signed build without notarization credentials fails instead of shipping), and runs
   `bun release/electron.ts --check-payload desktop/electron/release`.
3. **draft release**: copies `release/stub-install.sh` and `.ps1` in as `install.sh` and
   `install.ps1`; `bun release/manifest.ts` copies each Desktop file to its versionless name, writes
   `SHA256SUMS`, `manifest.json` and the notes; the draft is created, or refreshed when a rerun built
   the same commit. A published release, or a draft holding another commit's files, is never
   overwritten.

Then install the draft's files on clean machines (the checks below) and publish it on GitHub. A run
started by hand (Actions → release → Run workflow) builds the same files as `<version>-dev.<sha>`
and keeps them on the run, without a release.

Every step is a script in the repository, so the same commands run locally:
`bun release/server.ts --out <dir> --os <os> --arch <arch>`, `bun run release:smoke <archive>`,
`bun run release:electron`.

## Signing secrets

The Mac app is signed only with secrets in the repository's `release` environment (Settings →
Environments; restrict it to tags and add a required reviewer so only a trusted run reads them):

| Secret | What it is |
| --- | --- |
| `MACOS_CERT_P12_BASE64` | The "Developer ID Application" certificate and its key, exported as .p12, base64 |
| `MACOS_CERT_PASSWORD` | The .p12's password |
| `MACOS_SIGN_IDENTITY` | `Developer ID Application: <name> (<team id>)` |
| `APPLE_ID`, `APPLE_TEAM_ID`, `APPLE_APP_PASSWORD` | The Apple ID, team and an app-specific password for `notarytool` |

The certificate comes from an Apple Developer Program membership (Certificates → Developer ID
Application). An "Apple Development" certificate does not notarize. Without these secrets the run
still produces the `-unsigned` DMG.

The Windows jobs read two more, in the same environment; neither exists yet, so the Windows
installer is unsigned:

| Secret | What it is |
| --- | --- |
| `WINDOWS_CERT_PFX_BASE64` | A code-signing certificate and its key as .pfx, base64 (electron-builder's `WIN_CSC_LINK`) |
| `WINDOWS_CERT_PASSWORD` | Its password (`WIN_CSC_KEY_PASSWORD`) |

## The Server inside the client

`bun release/server.ts --out <dir> --os linux|macos|windows --arch x64|arm64 [--if-stale]` builds
the Server for any system and CPU, on any of them:

- **`ai-space-<version>-<os>-<arch>.tar.gz`**: the committed tree without tests (`git ls-files`, so
  a dirty checkout cannot leak in), its production dependencies from `bun.lock`, the pinned Bun as
  `runtime/bun` (`runtime\bun.exe` on Windows), `RELEASE.json` (product, version, commit, os, arch,
  bun) and the archive's own installer, `install.sh` (`release/install.sh`), or `install.ps1`
  (`release/install.ps1`) in the Windows archive.
- **`payload.json`** beside it: `{product, version, commit, os, arch, file, sha256, size, bun}`.

The tree is the same for every target because the production dependencies must be pure JavaScript:
a native file among them fails the build. Only the Bun differs. For another target than the host it
is downloaded from Bun's own release (oven-sh) and checked against its `SHASUMS256.txt`. Bun 1.3.0
has no Windows arm64 build, so the Windows arm64 archive carries the x64 `bun.exe`, which Windows on
Arm runs emulated (`bunArch` in `RELEASE.json`). `--if-stale` keeps an archive already in `<dir>`
that was built from this tree.

`desktop/electron/package.ts` builds (or keeps) the payload into
`desktop/electron/build/space/<mac|win|linux>-<arch>/`, and electron-builder puts the archive and
`payload.json` in the app's `resources/space/` (`extraResources`): one opaque file, not in
`app.asar` and never unpacked into the app, so the app's signature covers it as it is.
`release/electron.ts` reads it back from every packaged app: `payload.json` must match the archive's
SHA-256 and the client's own version (read from `app.asar`). `--check-payload <release dir>` runs only
that check; `--dir` builds and checks it too. Measured on a Mac (macOS arm64, 0.3.9): the archive is
26.9 MB (about 76 MB unpacked: Bun 58 MB, `node_modules` 10 MB), and the unpacked `AI Space.app` of a
`--dir` build is 307 MB; the unsigned dmg is 155 MB and the zip 152 MB.

The client installs from it, never as a child of the app: it checks the SHA-256, unpacks the archive
to a temporary folder and runs its `install.sh` or `install.ps1`
([electron-desktop.md](electron-desktop.md#this-computers-space)). Notarization of the nested
archive is not verified yet ([AI Space Desktop](#ai-space-desktop)).

## Installing the Server

AI Space Desktop does this on the computer it runs on. By hand, with an archive at hand (one taken
out of a client's `resources/space/`, or built with `release/server.ts`), on Linux with systemd or on
a Mac, as the user that will own ai-space (on Linux with lingering on, as in [install.md](install.md)
step 1):

```bash
tar -xzf ai-space-<version>-<linux|macos>-<arch>.tar.gz
bash ai-space-<version>-<linux|macos>-<arch>/install.sh
```

`install.sh` copies the release to `~/.local/share/ai-space/releases/<version>` (`AI_SPACE_PREFIX`
moves it), points `current` at it, and runs `current/deploy/install.sh` with the release's own Bun:
the workspace (`~/.ai-space` or `SPACE_HOME`), the background service running from `current`
([below](#the-background-service)), the `space` command in `~/.local/bin`, `/healthz`. The machine
needs no Bun, Git or developer tools; when it has no Bun, the release's is linked as
`~/.local/bin/bun` and comes first on the unit's `PATH`, so the apps' services find it too. It asks
nothing and needs no sudo; run it as the owning user, never as root.

On Windows 10 and 11 the archive's `install.ps1` (`release/install.ps1`) does the same on Windows
itself, without WSL: the program under `%LOCALAPPDATA%\ai-space` as `releases\<version>` with a
junction `current`, the workspace `%USERPROFILE%\.ai-space`, the `space` command
(`%LOCALAPPDATA%\ai-space\bin\space.cmd`, added to the user's `Path`; `AI_SPACE_NO_PATH=1` leaves the
`Path` alone), and the background service, a Task Scheduler task started at logon
([below](#the-background-service)). It needs no elevation, Bun or account, waits for the health
check, and puts the previous release back when the new one does not answer. Unpack it with Windows'
own `tar.exe`. Git for Windows is not installed by it: Claude Code needs it, and ai-space runs the
build commands of apps in its shell.

| Variable | What it does |
| --- | --- |
| `AI_SPACE_PREFIX` | Where the program goes (default `~/.local/share/ai-space`, on Windows `%LOCALAPPDATA%\ai-space`) |
| `SPACE_HOME` | Where the workspace goes (default `~/.ai-space`) |
| `AI_SPACE_SKIP_SERVICE` | `1`: everything but the background service (`deploy/install.sh`, `release/install.ps1`). For tests and CI only: the service's name is fixed per user (`ai-space.service`, `ai.space.server`, the task `ai-space`), so an install under a temporary `HOME` would otherwise replace this machine's own |

On the first install the workspace is new, and `init` makes it usable as it is
([install.md](install.md#a-new-workspace)): no app is cloned with git (apps come from the app
catalog on the panel's first-use card), the package gateway gets a port (`SPACE_PACKAGE_PORT`, 8702
next to 8700) so catalog apps open, and `runtimes.yaml` lists the agent CLIs found on the machine.
When none is found (`claude`, `codex`, `dsh`) it says how to get one: ai-space works through one
signed-in CLI, and the installer never installs one. An existing workspace's `.env` is never
rewritten, so an upgrade changes none of its values. A new workspace needs nothing more; `space
setup`, as in [install.md](install.md) step 4, is for the optional settings.

The installers stop, having changed nothing, on a workspace that belongs to the AI Space app of the
retired Local edition (`installation.json` with `"managedBy": "ai-space-local"`): that app may still
run ai-space there with a service of its own. Not yet: a Linux machine without a systemd user
manager.

The program and the data stay apart: everything under `~/.local/share/ai-space` can be deleted and
installed again without touching apps, databases or `.env`.

Afterwards, on the machine:

| Command | What it does |
| --- | --- |
| `space open [--print]` | Opens the panel in the browser, or prints its address |
| `space upgrade --from <archive.tar.gz> [--force]` | Installs a Server archive at hand over this installation ([Upgrading](#upgrading)) |
| `space upgrade --check` | Prints the installed version and where a newer one comes from |
| `space uninstall [--workspace] [--yes] [--dry-run]` | Stops and unregisters ai-space's service and the apps' services it wrote, removes the `space` command and deletes the program. The workspace (apps, databases, `.env`) stays unless `--workspace` is given; it asks first unless `--yes`. On Windows a program cannot delete its own running files, so the program directory goes a few seconds after the command ends |
| `space service status \| info \| start \| stop \| restart` | The background service ([below](#the-background-service)) |

## The background service

One installer serves both systems; what differs is the service manager that keeps ai-space
running, and that difference lives in one place: `space service` (`src/space/service.ts`), which
`deploy/install.sh` calls instead of writing a unit itself.

| | Linux | Mac |
| --- | --- | --- |
| Manager | systemd, the user's manager | launchd, the user's GUI domain |
| Definition | `~/.config/systemd/user/ai-space.service` (`deploy/ai-space.service` with this machine's paths) | `~/Library/LaunchAgents/ai.space.server.plist` |
| Runs | `<bun> src/index.ts` in the program directory, `SPACE_HOME` set | the same |
| `PATH` | the unit's (`deploy/ai-space.service`), the Bun's directory first | the Bun's directory, then the user tool directories where agent CLIs are installed (`~/.local/bin`, `~/.claude/local`, `~/.volta/bin`, `/opt/homebrew/bin`, ..., `userToolDirs` in `src/space/host-tools.ts`), then the system's: launchd gives a job `/usr/bin:/bin:/usr/sbin:/sbin` only |
| Starts | at boot, with lingering on (`loginctl enable-linger`, asked for by the installer) | when the user logs in at the Mac |
| After a crash | restarted (`Restart=on-failure`) | restarted (`KeepAlive`, not after a clean exit) |
| On stop | SIGTERM, then the drain (`TimeoutStopSec=360`) | SIGTERM, then the drain (`ExitTimeOut` 360) |
| Its log | the journal: `journalctl --user -u ai-space` | `<workspace>/logs/space.log` |

On Windows the manager is the Task Scheduler (`src/space/services/schtasks.ts`), and the service is a task, not a Windows service: a service runs in session 0 under another logon, where the user's agent CLIs are neither on the search path nor signed in, while a task in the user's own session has both.

| | Windows |
| --- | --- |
| Manager | the Task Scheduler, a task named `ai-space` that any user may register for their own logon |
| Definition | `%LOCALAPPDATA%\ai-space\service\ai-space.xml`, and the launcher it runs, `ai-space.cmd` |
| Runs | the launcher under `conhost.exe --headless` (no console window): `SPACE_HOME` set, the Bun's directory first on `Path`, `<bun> src\index.ts` in the program directory |
| Starts | when the user logs on |
| After a crash | started again by the Task Scheduler, after a minute at the earliest, five times |
| On stop | the process and everything it started are ended at once: Windows has no signal to drain on, so work in flight ends with it |
| Its log | `<workspace>\logs\space.log` |

Whether it runs is read from the workspace's lock (`run\service.lock`, `run\service.json`), which the service holds for its life and which names its pid: the Task Scheduler's own state comes back in the system's language, and its "end" stops the launcher but leaves what the launcher started.

The service is the same whether AI Space Desktop installed it or `deploy/install.sh` did from a
checkout; it is not a child of the app and keeps running after the app quits. `space logs space`
reads either log. `space service install [--root <dir>] [--bun <path>]` writes the definition for
that code and Bun and (re)starts it; `status`, `start`, `stop` (off until started again), `restart`
and `remove` do what they say, and `space service workspace` prints the workspace the installed
service runs on. `space service info [--json]` changes nothing and says what the unit runs: its
`root`, and as `source` either `release` (it runs `<prefix>/current` of a release installation, with
that `prefix` and its `RELEASE.json`), `checkout` (a source tree) or `unknown`; AI Space Desktop
decides by it whether it may manage this computer's Server
([electron-desktop.md](electron-desktop.md#this-computers-space)). On a workspace that belongs to
the retired Local edition's app (`installation.json`, above), `install`, `remove`, `space uninstall`
and `space upgrade` refuse and change nothing.

A Mac is not a server by default. A LaunchAgent runs only while its user is logged in, so a Mac
that should serve after a reboot needs automatic login, and one that should serve all day needs
sleep turned off (`sudo pmset -a sleep 0`); the installer says so and changes neither. Apps under
`SPACE_SUPERVISOR=space` have the same condition ([supervision.md](supervision.md#macos)).

## Upgrading

On a computer with AI Space Desktop, the client upgrades the Server it installed: at launch, when
the Server it carries is newer and the Space is idle, else from Preferences › This Computer's Space
› Update Now ([electron-desktop.md](electron-desktop.md#this-computers-space)). It never installs an
older one. A Server installed from source (`deploy/install.sh`) is updated with git, as
[install.md](install.md) says, and the client leaves it alone.

By hand, on a release installation: `space upgrade --from <archive.tar.gz>` unpacks the archive,
checks its `RELEASE.json` (product `ai-space`, this system), refuses an older version unless
`--force`, says "already installed" for the same version and commit (`--force` installs it again),
and runs its installer with this installation's program directory and workspace. Without `--from`
there is nothing to download any more: it says that AI Space Desktop updates the Server it carries
and that a headless machine runs from source and is updated with git. Running an archive's
`install.sh` directly does the same as `--from`.

`current` moves to the new release, the service restarts, and the installer waits for the health
check. The last three releases are kept.

### Rollback

If the new release does not answer its health check, `install.sh` points `current` back at the
release that ran before, runs its installer again and exits with an error. By hand, any kept
release: `cd ~/.local/share/ai-space && ln -sfn releases/<version> current && bash current/deploy/install.sh`.

A rollback changes the program, not the data. A release whose start migrated a database may leave
it in a shape the older release does not read; then restore the snapshot taken before the upgrade
([backup.md](backup.md)), which is why a backup target is worth setting before upgrading a space
that matters.

## AI Space Desktop

The desktop client ([electron-desktop.md](electron-desktop.md)) is built by `release/electron.ts`
for the system it runs on, with the repository's version: `desktop/electron/build.ts` bundles it,
`desktop/electron/package.ts --arch <arch>` builds or keeps the Server payload of each CPU and
packages it with electron-builder, and the files are copied to `dist/` under the release's names.
By hand, on each system:

```bash
bun run electron:install                     # once: desktop/electron/node_modules
bun release/electron.ts --arch arm64         # dist/ai-space-desktop-<version>-macos-arm64-unsigned.dmg and .zip
bun release/electron.ts --dir                # only the unpacked app, with its Server, in desktop/electron/release/
bun release/electron.ts --check-payload desktop/electron/release   # only the check of the Server inside
```

| Job | Runner | Files | Signing |
| --- | --- | --- | --- |
| **electron-macos** (arm64, x64) | `macos-26`; the x64 app is packaged there too | `…-macos-<arch>.dmg`, `.zip` | The `release` environment's Developer ID through `.github/actions/macos-signing`: `SIGN_IDENTITY` becomes electron-builder's `CSC_NAME` (without its `Developer ID Application:` prefix) and `CSC_KEYCHAIN`, and `APPLE_ID`, `APPLE_TEAM_ID`, `APPLE_APP_PASSWORD` notarize the app (`APPLE_APP_SPECIFIC_PASSWORD`), which is stapled and then checked with `codesign --verify`, `stapler validate` and `spctl`. An identity without the notarization secrets fails the job, and without secrets the files are `-unsigned` |
| **electron-windows** (x64, arm64) | `windows-2025`; the arm64 installer is packaged there too | `…-windows-<arch>.exe`, NSIS, installs for the user | `WINDOWS_CERT_PFX_BASE64` when set, else unsigned (`-unsigned`) |
| **electron-linux** (x64, arm64) | `ubuntu-24.04`, `ubuntu-24.04-arm` | `…-linux-<arch>.AppImage`, `.tar.gz` | none; `SHA256SUMS` |

Packaging a CPU on the other's runner works because electron-builder downloads that CPU's
Electron, the client's one native module (the key hook, `uiohook-napi`) ships N-API prebuilds
for every system and CPU, and `release/server.ts` downloads that CPU's Bun. Electron's and
electron-builder's downloads are cached between runs (`actions/cache`, keyed on
`desktop/electron/bun.lock`). On Linux, package.ts draws the icons with Electron, so the job runs it
under `xvfb-run` and lets Chromium's sandbox use user namespaces. Every push also checks it
(`check.yml`): typecheck, tests and the bundle on Linux, and `bun release/electron.ts --dir` (which
builds and checks the Server payload) on Linux, macOS and Windows.

**Not verified yet: notarizing the Server inside.** Apple's notary service may or may not look
inside the nested `tar.gz`; the Bun in it is already signed with a Developer ID by Oven, with the
hardened runtime. Also unchecked: whether the quarantine attribute of a downloaded app reaches the
`runtime/bun` the client unpacks. If notarization or Gatekeeper refuses it, the fallback is to ship
the release tree unpacked in `Resources` and sign `runtime/bun` with the app's identity and the JIT
entitlements Bun needs (`allow-jit`, `allow-unsigned-executable-memory`,
`disable-library-validation`).

## Outside this repository

What has to follow this change, and is not done by it:

- **The ai-space.me install command.** The landing site (`app-src/ai-space-landing`) shows
  `curl -fsSL https://ai-space.me/install.sh | bash`, which now reaches the stub `install.sh` and
  installs nothing. The site should link to the AI Space Desktop downloads (the stable names above)
  instead, and say that a headless Linux machine installs from source.
- **The R2 mirror** (`jobs/github-release/mirror.ts`, the `github-release` Task Shelf job on the
  Mac): it mirrors the release's files to R2, so from now on it mirrors the clients, the stubs and
  the manifest only. Anything that expects Server archives there (`ai-space-<version>-<os>-<arch>.tar.gz`
  under `releases/v<version>/` or `releases/latest/`) must change. It sent `.zip` and `.AppImage` as
  `text/plain`: `application/zip` and `application/vnd.appimage` belong in its types.
- **The download counter** (the Cloudflare Worker `ai-space-downloads`, counting downloads into D1):
  server-archive counts stop; the client files are what is counted. It counted `.tar.gz`, `.dmg` and
  `.exe` only, so `.zip` and `.AppImage` downloads are not counted until its pattern takes them, and a
  `.tar.gz` is now the Linux client.
- **Windows, a copy of the native client still installed**: it lives in
  `%LOCALAPPDATA%\Programs\AI Space\`, the folder electron-builder's per-user NSIS installer
  picks from the product name. Whether the installer replaces it cleanly is not checked yet. Both
  read the same `connections.json`.

## Checks before publishing

- The tag's run is green, and `manifest.json` names the tag's commit.
- The stubs: `bash rel/install.sh` prints where to get AI Space Desktop and exits 1.
- AI Space Desktop, on every system it is published for: open the DMG on a clean Mac without a
  Gatekeeper warning (Apple silicon and Intel), drag the app to Applications; run the Windows
  installer on Windows 11 and 10 and uninstall it from Installed apps; run the AppImage and the
  unpacked tarball on Ubuntu 24.04. On each: connect to a local and a remote Space, sign in through
  an access layer, open an app tab, get an inbox notification and open it, open Quick Chat with its
  shortcut, open an `aispace://inbox` link.
- This computer's Space, on a clean machine of each system (no Bun): Connect to Local installs the
  Server from the client, the panel opens and `space status` answers; quit the client and the Space
  still answers; on a Mac, the unpacked `runtime/bun` starts without a Gatekeeper prompt (the
  notarization note above). Then the client of the next version over it: the upgrade at launch keeps
  the apps and data; Preferences › This Computer's Space › Uninstall… leaves the workspace.
- A computer whose Server runs from a source checkout: the client connects, shows "Managed from
  source" and installs nothing, with the service stopped too.
