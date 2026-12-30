# Releases

Status: implemented. A release publishes two downloads of one Server ([editions.md](editions.md)):

- **AI Space Desktop**, the desktop client in `desktop/electron`
  ([electron-desktop.md](electron-desktop.md)), for macOS and Linux on x64 and arm64 and for Windows
  on x64 (not signed yet; Windows on Arm runs it emulated), for a computer a person sits at. Each copy carries the Server (the
  service with its web panel) for its own system and CPU inside it
  ([below](#the-server-inside-the-client)) and installs it on the computer it runs on
  ([electron-desktop.md](electron-desktop.md#this-computers-space)).
- **AI Space Server** on its own, for a server or a headless machine: the Server archives
  (`ai-space-<version>-<os>-<arch>.tar.gz`, Linux x64 and arm64, macOS arm64 and x64, Windows x64),
  each the very file the client of that target carries, and the one-command installers that fetch
  them, `curl -fsSL https://ai-space.me/install.sh | bash` and
  `irm https://ai-space.me/install.ps1 | iex` ([below](#one-command-install)).

From source (`deploy/install.sh`, [install.md](install.md)) stays the way for development and for
machines deployed by `git push`.

History: up to 0.3.x a release published the Server archives and these installers (`release/get.sh`,
`release/get.ps1`). 0.4.0 published AI Space Desktop only (decided 2026-11-28), with `install.sh` and
`install.ps1` as stubs that installed nothing; the owner reversed that on 2026-11-29 ("add the
Server's separate packaging back, so that a server install can have its own install script"), so
from the release after 0.4.0 both are published again. The native Mac, Linux and Windows clients that
were AI Space Desktop up to 0.3.x were removed on 2026-11-28
([editions.md](editions.md#ai-space-client)), and the Local edition was retired on 2026-11-24
([editions.md](editions.md#what-is-published)).

One tag builds every file from one commit and one version. Nothing is published without a
person: the pipeline ends in a draft GitHub Release. Publishing it starts the R2 mirror
([below](#the-r2-mirror)).

Since the release after 0.4.1 (decided 2026-11-30) a release carries no Windows arm64 client (the x64
installer runs on Windows on Arm, emulated) and no second copy of a file under a name without the
version on GitHub. The release after 0.6.0 brings the Mac `.zip` back, for the client's own updates
([electron-desktop.md](electron-desktop.md#updates)): 18 files of about 2 GB.

## What a release contains

Every file is named product, version, system, CPU: `ai-space-desktop-…` for the client,
`ai-space-…` for the Server. The GitHub Release carries each file once, under that name:

| File | What it is |
| --- | --- |
| `ai-space-desktop-<version>-macos-<arch>[-unsigned].dmg` | AI Space Desktop for Mac (arm64 and x64), signed with the self-signed certificate, or with a Developer ID and notarized once there is one ([Signing secrets](#signing-secrets)); `-unsigned` when neither is configured: signed ad hoc. Without a Developer ID macOS blocks its first launch until the person allows it (System Settings › Privacy & Security › Open Anyway) ([below](#ai-space-desktop)) |
| `ai-space-desktop-<version>-macos-<arch>[-unsigned].zip` | The same app as an archive: what an installed client updates itself from. A person takes the `.dmg` |
| `ai-space-desktop-<version>-macos-<arch>[-unsigned].zip.blockmap` | The blocks of that `.zip`, by which an installed client fetches only what is new ([electron-desktop.md](electron-desktop.md#updates)) |
| `ai-space-desktop-<version>-windows-x64[-unsigned].exe` | Its installer for Windows (x64; Windows on Arm runs it emulated), per user; not signed yet |
| `ai-space-desktop-<version>-linux-<arch>.AppImage`, `.tar.gz` | It for Linux (x64 and arm64): one file to run, or the unpacked app |
| `ai-space-<version>-<os>-<arch>.tar.gz` | The Server on its own: Linux x64 and arm64 (a systemd user unit), macOS arm64 and x64 (a LaunchAgent), Windows x64 (a Task Scheduler task; Windows on Arm runs it emulated). Each is the payload its client job built and packaged, the same bytes as inside AI Space Desktop for that target ([below](#the-server-inside-the-client)) |
| `install.sh`, `install.ps1` | The one-command installers (`release/get.sh`, `release/get.ps1`): `curl -fsSL https://ai-space.me/install.sh \| bash` and `irm https://ai-space.me/install.ps1 \| iex` reach them ([below](#one-command-install)); `space upgrade` of a 0.3.x Server fetches them too |
| `SHA256SUMS` | `sha256sum -c SHA256SUMS --ignore-missing` checks a download |
| `manifest.json` | Version, commit, the run that built it, every file's size and SHA-256, and for each Desktop file and Server archive its `stable` name on the mirror |

That is 11 Desktop files (macOS arm64 and x64 `.dmg`, `.zip` and its `.zip.blockmap`, Windows x64 `.exe`, Linux x64 and arm64
`.AppImage` and `.tar.gz`), 5 Server archives, the two installers, `SHA256SUMS` and `manifest.json`.
`release/manifest.ts` refuses any other file (a Windows arm64 client or Server archive,
a copy under a name without the version) and a release that lacks one of them.

**Names without the version.** `ai-space-desktop-<os>-<arch>.<ext>` (without `-unsigned`) and
`ai-space-server-<os>-<arch>.tar.gz` are served only at the R2 mirror's `releases/latest/`
([below](#the-r2-mirror)), where the ai-space.me download links point
(`https://bucket.ai-space.me/releases/latest/ai-space-desktop-macos-arm64.dmg`): the Cloudflare
Worker in front of `bucket.ai-space.me/releases/*` reads `releases/latest/manifest.json` (`stable`
→ `name`) and 302-redirects to `releases/v<version>/<name>`, so R2 keeps only one copy of the
binaries. On GitHub there is no
such name, so `releases/latest/download/<name without the version>` answers 404: whatever wants the
latest file from GitHub reads `releases/latest/download/manifest.json` (or `SHA256SUMS`), which keep
their names, and takes the file's `name` from it. The one-command installers and `space upgrade` do.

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

The machines that run from source take the commit with `bun run deploy` (one canary first, then
the rest, each checked and rolled back on failure: [install.md](install.md#git-push-deploys)).

The tag must equal `package.json`'s version, or the run stops at its first job. The run
(`.github/workflows/release.yml`):

1. **check**: the checks every change passes (`core.yml`: typecheck and tests on Linux and Windows,
   the Electron client's typecheck, tests and bundle). The unpacked packages, the desktop self-tests
   and the phone clients' tests are not run again: `check.yml` runs them when their files change,
   and the jobs below package the client and check its Server for real. The push of the release
   commit alone to `main` starts no second set of checks.
2. **electron-macos**, **electron-linux** (x64 and arm64 each), **electron-windows** (x64): AI Space
   Desktop ([below](#ai-space-desktop)). Each job first builds the Server payload of its system and
   CPU (`bun release/server.ts --out desktop/electron/build/space/<mac|win|linux>-<arch> --os … --arch …`),
   then smoke-boots it where the runner's CPU runs its Bun (`bun release/smoke.ts <archive>`: macOS
   arm64 and Linux x64 and arm64; not macOS x64 on the arm64 runner, not Windows, whose archive has
   no bash launcher). The smoke test unpacks the archive, starts it with `PATH=/usr/bin:/bin` (no Bun
   of the machine's), checks `/healthz`, `GET /api/space`, the panel page and `space help`, stops it,
   and starts it again on the same workspace to prove the Space id survives. On Linux, where
   `systemctl --user` answers, the job also runs the archive's `install.sh` twice (an install, then an
   upgrade in place) with a temporary program directory and workspace, and `space uninstall --yes`.
   Then it packages the client, signed and checked on the Mac when the signing secrets exist, and
   notarized with a Developer ID (one without notarization credentials, or an app signed by none of
   `RELEASE_SIGNERS`, fails instead of shipping);
   `release/electron.ts` then checks the Server inside the finished package. Right after the smoke test it
   uploads the payload archive as the artifact `server-<os>-<arch>`: one
   build serves both, so the standalone Server and the one inside the client are the same file.
   Packaging has a 15-minute limit on Linux, 30 on Windows, and 40 on the Mac (for notarization), and its
   stdin is `/dev/null`: a hang fails that step with its log instead of eating the job's time. On
   Linux (x64 and arm64) electron-builder runs on Electron's own Node, not on Bun
   ([below](#ai-space-desktop)).
3. **draft release**, only when every build job succeeded (a job cancelled at its time limit is
   no `failure()`, which let the v0.4.0 draft go out without its Linux arm64 client): copies
   `release/get.sh` and `.ps1` in as `install.sh` and `install.ps1`; `bun release/manifest.ts` checks
   that the files are exactly the release's (above), writes `SHA256SUMS`, `manifest.json` and the
   notes; the draft is created, or refreshed when a rerun built the same
   commit. A published release, or a draft holding another commit's files, is never overwritten.

Then install the draft's files on clean machines (the checks below) and publish it on GitHub, which
starts the mirror ([below](#the-r2-mirror)). A run started by hand (Actions → release → Run workflow)
builds the same files as `<version>-dev.<sha>` and keeps them on the run, without a release.

## The R2 mirror

`https://bucket.ai-space.me/releases/` (the Cloudflare R2 bucket behind it) serves the releases
where GitHub is slow (China). `.github/workflows/mirror.yml` fills it when a release is published
(`on: release: types: [published]`; a release published with a workflow's own `GITHUB_TOKEN` would
not start it), or by hand with a tag (Actions → mirror → Run workflow, with "dry run" to print the
plan only). It runs `bun release/mirror.ts v<version>`, in the `release` environment, whose secrets
`R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` are a token for this one
bucket:

1. Each file of the published release is downloaded from it (`gh release download`, one at a time)
   and uploaded to `releases/v<version>/` under its own name with its content type, through R2's S3
   API with the runner's `aws` CLI (`--endpoint-url https://<account>.r2.cloudflarestorage.com`,
   `AWS_REQUEST_CHECKSUM_CALCULATION` and `AWS_RESPONSE_CHECKSUM_VALIDATION` set to
   `when_required`). A file already there with the same size is skipped. The big files go first,
   then `SHA256SUMS`, `manifest.json`, `install.sh`, `install.ps1`; then every file is checked to be
   there with the release's size.
2. Only when the tag is the Latest release: `releases/latest/` gets copies inside R2 of the four
   small metadata files and installers only (`SHA256SUMS`, `manifest.json`, `install.sh`,
   `install.ps1`), each with `Cache-Control: public, max-age=300`. The Desktop and Server binaries
   are not copied a second time: the `ai-space-downloads` Worker on `bucket.ai-space.me/releases/*`
   reads `releases/latest/manifest.json` and 302-redirects `releases/latest/<stable>` (e.g.
   `ai-space-desktop-macos-arm64.dmg`) to `releases/v<version>/<name>`.
3. Then any other files leave `latest/` (including any binaries left by an older mirror), and every
   other `releases/v<version>/` is deleted: the mirror keeps one version and one copy of its
   binaries, so `space upgrade --version` and `AI_SPACE_VERSION` of an older release find it on
   GitHub.

The run needs what the environment allows: with the environment restricted to tags (as
[Signing secrets](#signing-secrets) advises), a run by hand is started from the tag (Run workflow →
"Use workflow from" the tag), and a required reviewer approves the mirror run too. The tag's own
`release/mirror.ts` runs, so a tag cut before this script existed (v0.4.1 and older) can only be mirrored
from a branch that has it, where the environment allows that branch.

The same runs by hand on any machine with `gh`, the `aws` CLI and those four variables;
`bun release/mirror.ts v<version> --dry-run` prints the plan from GitHub alone (and what would be
deleted when the R2 variables are set) and changes nothing.

**The cache.** Cloudflare caches the bucket's custom domain. `latest/` objects say `max-age=300`, so
the edge serves a replaced one for five minutes at most, as long as no Cache Rule of the zone
overrides the edge TTL; the versioned folders never change a file. Nothing needs a replaced file at
once: the installers and `space upgrade` read `latest/SHA256SUMS` or `manifest.json` and take the
archive from `v<version>/`, and fall back to GitHub when the mirror holds a mismatch. A purge of
`bucket.ai-space.me/releases/` is still the quickest way to make the download links show the new
release: `mirror.ts` purges when `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ZONE_ID` are set; the
repository has neither yet, so the owner's release job purges after the mirror run ends.

Every step is a script in the repository, so the same commands run locally:
`bun release/server.ts --out <dir> --os <os> --arch <arch>`, `bun release/smoke.ts <archive>`,
`bun release/electron.ts`.

## Signing secrets

The Mac app is signed with what the repository's `release` environment holds (Settings → Environments;
restrict it to tags and add a required reviewer so only a trusted run reads it):

| Secret | What it is |
| --- | --- |
| `MACOS_SELF_SIGNED_P12_BASE64` | The self-signed code-signing certificate and its key as .p12, base64 |
| `MACOS_SELF_SIGNED_PASSWORD` | The .p12's password |
| `MACOS_SELF_SIGNED_IDENTITY` | The certificate's common name, `AI Space Release Signing` |
| `MACOS_CERT_P12_BASE64` | Instead, once there is one: the "Developer ID Application" certificate and its key, as .p12, base64 |
| `MACOS_CERT_PASSWORD` | Its password |
| `MACOS_SIGN_IDENTITY` | `Developer ID Application: <name> (<team id>)` |
| `APPLE_ID`, `APPLE_TEAM_ID`, `APPLE_APP_PASSWORD` | The Apple ID, team and an app-specific password for `notarytool` |

A Developer ID goes before the self-signed certificate. With neither the app is signed ad hoc, a valid
signature from nobody, and its files are named `-unsigned`. Skipping signing instead leaves Electron's
linker signature, which does not cover the packaged bundle, and macOS then calls the downloaded app
damaged (v0.4.4).

**What the self-signed one gives.** An installed client that updates itself
([electron-desktop.md](electron-desktop.md#updates)) stays the same app to macOS, so the microphone and
Accessibility stay allowed, and it takes no release of another signer. **What it does not give:** a
first download from a browser is still blocked by Gatekeeper, as an ad-hoc one is (System Settings ›
Privacy & Security › Open Anyway); only a Developer ID with notarization changes that. It has no team
either, so the hardened runtime is off as in the ad-hoc build: its library validation refuses
Electron's framework without one.

**How it is signed.** `.github/actions/macos-signing` puts the certificate in a keychain of its own,
which is removed at the end, and trusts it nowhere; `desktop/electron/scripts/sign-mac.cjs` signs with
it by its SHA-1. Then the job asks whether the app meets one of `RELEASE_SIGNERS`
(`src/space/release-names.ts`), the requirement that names the certificate, and fails when it does not:
a release by another certificate would leave every installed client behind.

**Making the certificate** (once; whoever has the key can sign as AI Space, so it goes nowhere but the
secrets and one safe place):

```bash
openssl req -x509 -newkey rsa:3072 -nodes -days 7300 -keyout key.pem -out cert.pem \
  -subj "/CN=AI Space Release Signing" \
  -addext "basicConstraints=critical,CA:FALSE" \
  -addext "keyUsage=critical,digitalSignature" -addext "extendedKeyUsage=critical,codeSigning"
/usr/bin/openssl pkcs12 -export -inkey key.pem -in cert.pem -out signing.p12   # macOS' own openssl: `security` does not read what OpenSSL 3 writes by default
openssl x509 -in cert.pem -noout -fingerprint -sha1                            # without colons, lower case: RELEASE_SIGNERS
base64 < signing.p12 | gh secret set MACOS_SELF_SIGNED_P12_BASE64 --env release
gh secret set MACOS_SELF_SIGNED_PASSWORD --env release
gh secret set MACOS_SELF_SIGNED_IDENTITY --env release --body "AI Space Release Signing"
```

Keep the .p12 and its password: a lost key cannot be made again, and the clients signed with it follow
only what they were told of.

**Moving to another certificate**, a Developer ID above all:

1. Add its requirement to `RELEASE_SIGNERS` and leave the old one there. For a Developer ID:
   `anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "<team id>"`.
2. Release with the old certificate for a while, so that installed clients learn the new signer.
3. Set the new secrets. From then on releases are signed with it. A client that skipped every release
   of step 2 is offered the download instead.

macOS asks for the microphone and Accessibility once more at that change: its own rule is still the
old certificate.

To try the signing with a certificate of your own, in a keychain of your own:
`SELF_SIGN_SHA1=<sha-1> RUNNER_TEMP=<folder with release.keychain-db> bun release/electron.ts --signer 'certificate leaf = H"<sha-1>"'`.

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
a native file among them fails the build. (pi-tui, which draws `space` in a terminal, brings some it
does without; `OPTIONAL_NATIVES` leaves them out.) Only the Bun differs. For another target than the host it
is downloaded from Bun's own release (oven-sh) and checked against its `SHASUMS256.txt`. A Windows
arm64 archive would carry the x64 `bun.exe`, which Windows on Arm runs emulated (`bunArch` in
`RELEASE.json`), since Bun 1.3.0 had no Windows arm64 build (1.4.5 has one, not used yet); no release
builds one, the x64 archive serves there. `--if-stale` keeps an archive already in `<dir>`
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

The release also publishes each archive on its own (the `server-<os>-<arch>` artifact of the same
job), so `sha256sum` of the download equals `payload.json`'s `sha256` inside the client of that
target and commit.

The client installs from it, never as a child of the app: it checks the SHA-256, unpacks the archive
to a temporary folder and runs its `install.sh` or `install.ps1`
([electron-desktop.md](electron-desktop.md#this-computers-space)). Notarization of the nested
archive is not verified yet ([AI Space Desktop](#ai-space-desktop)).

## One-command install

On a server or a headless machine, as the user that will own ai-space (not root; on Linux with
lingering on, as in [install.md](install.md) step 1):

```bash
curl -fsSL https://ai-space.me/install.sh | bash          # Linux (systemd) and macOS
```

```powershell
irm https://ai-space.me/install.ps1 | iex                  # Windows 10 and 11, no WSL
```

ai-space.me sends these to the latest release's `install.sh` and `install.ps1` (`release/get.sh`,
`release/get.ps1`). The script reads `SHA256SUMS` from the R2 mirror (`https://bucket.ai-space.me/releases/latest/`,
or `v<version>/`), takes from it the name of the Server archive for this system and CPU
(`ai-space-<version>-<os>-<arch>.tar.gz`) and downloads that file from the same version's folder
(`v<version>/`); it falls back to GitHub (`releases/latest/download/SHA256SUMS`, then the archive from
the tag, `releases/download/v<version>/`) when the mirror does not answer or holds a file that does
not match; it checks the archive's SHA-256 before anything runs, unpacks it
and runs the archive's own `install.sh` or `install.ps1` ([below](#installing-the-server)): the
per-user service, no sudo, no Bun, Git or account. Then the panel opens (or, over SSH, it prints the
`ssh -L` forward), and it says how to get an agent CLI when none is found.

It stops, having changed nothing, as root (`AI_SPACE_ALLOW_ROOT=1` overrides), without a systemd
user manager on Linux or a login session on a Mac, on a workspace of the retired Local edition, and
when this machine's Server runs from a source checkout (the installed `space service info` says
`source: checkout`): that one is updated with git. Over a release installation (its own, or one AI
Space Desktop made) it installs in place.

| Variable | What it does |
| --- | --- |
| `AI_SPACE_VERSION` | That release (`0.4.1`) instead of the latest |
| `AI_SPACE_PREFIX`, `SPACE_HOME` | Where the program and the workspace go (as below) |
| `AI_SPACE_DOWNLOAD` | Where the release's files are, instead of the mirror and GitHub (a mirror, `file://` in tests) |
| `AI_SPACE_NO_OPEN` | `1`: no browser at the end |
| `AI_SPACE_NO_PATH` | Windows: `1` leaves the user's `Path` alone |

It marks the program directory as its own (`<prefix>/installed-by` is `script`), so `space upgrade`
upgrades it ([Upgrading](#upgrading)).

## Installing the Server

AI Space Desktop does this on the computer it runs on, and the one-command install on a server. By
hand, with an archive at hand (a release's, one taken out of a client's `resources/space/`, or built
with `release/server.ts`), on Linux with systemd or on a Mac, as the user that will own ai-space (on
Linux with lingering on, as in [install.md](install.md) step 1):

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
(`%LOCALAPPDATA%\ai-space\bin\space.cmd`, with a `space.ps1` for PowerShell beside it where the
execution policy lets scripts run, added to the user's `Path`; `AI_SPACE_NO_PATH=1` leaves the
`Path` alone), and the background service, a Task Scheduler task started at logon
([below](#the-background-service)). It needs no elevation, Bun or account, waits for the health
check, and puts the previous release (or the earlier build of the same version) back when the new
one does not answer. Unpack it with Windows' own `tar.exe`. Git for Windows is not installed by it:
Claude Code needs it, and ai-space runs the build commands of apps in its shell.

| Variable | What it does |
| --- | --- |
| `AI_SPACE_PREFIX` | Where the program goes (default `~/.local/share/ai-space`, on Windows `%LOCALAPPDATA%\ai-space`) |
| `SPACE_HOME` | Where the workspace goes (default `~/.ai-space`) |
| `AI_SPACE_SKIP_SERVICE` | `1`: everything but the background service (`deploy/install.sh`, `release/install.ps1`). For tests and CI only: the service's name is fixed per user (`ai-space.service`, `ai.space.server`, the task `ai-space`), so an install under a temporary `HOME` would otherwise replace this machine's own |

On the first install the workspace is new, and `init` makes it usable as it is
([install.md](install.md#a-new-workspace)): no app is cloned with git (apps come from the app
catalog on the panel's first-use card), the package gateway gets a port (`SPACE_PACKAGE_PORT`, 8702
next to 8700) so catalog apps open, and `runtimes.yaml` lists the agent CLIs found on the machine.
When none is found (`claude`, `codex`, `dsh`, `agy`) it says how to get one: ai-space works through one
signed-in CLI, and the installer never installs one. An existing workspace's `.env` is never
rewritten, so an upgrade changes none of its values. A new workspace needs nothing more; `space
setup`, as in [install.md](install.md) step 4, is for the optional settings.

Two installers never run at once in one program directory: `install.sh` and `install.ps1` hold
`<prefix>/install.lock` (with the holder's pid; a lock whose process is gone, or whose number belongs to a process younger than the lock, is taken over) and stop
with "another ai-space installer is installing" otherwise. When the caller names itself in
`AI_SPACE_INSTALLED_BY` (AI Space Desktop's first install says `desktop`, the one-command install
`script`), a successful install writes it to `<prefix>/installed-by`; an install that names nothing,
an upgrade among them, keeps what is there. `space service info` reports it as `installedBy`.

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
| `space upgrade [--version <x.y.z>] [--force]` | Downloads the latest (or that) release's Server archive for this machine, checks it and installs it when it is newer ([Upgrading](#upgrading)) |
| `space upgrade --from <archive.tar.gz> [--force]` | Installs a Server archive at hand over this installation |
| `space upgrade --check` | Prints the installed version and the latest release's |
| `space uninstall [--workspace] [--yes] [--dry-run]` | Stops and unregisters ai-space's service and the apps' services it wrote, removes the `space` command and deletes the program. The workspace (apps, databases, `.env`) stays unless `--workspace` is given; it asks first unless `--yes`. On Windows a program cannot delete its own running files, so the program directory goes a few seconds after the command ends |
| `space service status \| info \| start \| stop \| restart` | The background service ([below](#the-background-service)) |

## The background service

One installer serves both systems; what differs is the service manager that keeps ai-space
running, and that difference lives in one place: `space service` (`src/space/services/server.ts`), which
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
| Its log | the journal: `journalctl --user -u ai-space` | `<workspace>/logs/space.log`; at boot and hourly, over 10 MiB, it is kept as `space.log.1` and started over |

On Windows the manager is the Task Scheduler (`src/space/services/schtasks.ts`), and the service is a task, not a Windows service: a service runs in session 0 under another logon, where the user's agent CLIs are neither on the search path nor signed in, while a task in the user's own session has both.

| | Windows |
| --- | --- |
| Manager | the Task Scheduler, a task named `ai-space` that any user may register for their own logon |
| Definition | `%LOCALAPPDATA%\ai-space\service\ai-space.xml`, and the launcher it runs, `ai-space.cmd` |
| Runs | the launcher under `conhost.exe --headless` (no console window): `SPACE_HOME` set, the Bun's directory first on `Path`, `<bun> src\index.ts` in the program directory |
| Starts | when the user logs on |
| After a crash | started again by the Task Scheduler, after a minute at the earliest, five times |
| On stop | the process and everything it started are ended at once: Windows has no signal to drain on, so work in flight ends with it |
| Its log | `<workspace>\logs\space.log`; at boot and hourly, over 10 MiB, it is kept as `space.log.1` and started over |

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

`space upgrade` on a release installation, by who installed it (`<prefix>/installed-by`):

- **The one-command install** (`script`), or an install that left no mark (a 0.3.x one-command
  install, a hand install, a 0.4.0 client's first install): `space upgrade` reads the latest
  release's `manifest.json` from the R2 mirror and from GitHub and takes the higher version (a mirror
  caught between two releases holds nothing back). When it is newer than the installed one, it
  downloads this machine's archive (`ai-space-<version>-<os>-<arch>.tar.gz`; Windows takes the x64
  one), from the mirror's `v<version>/` first and GitHub's tag second, checks its SHA-256 against the
  manifest and runs its installer with this installation's program directory and workspace.
  `--version <x.y.z>` asks for that release; `--check` says what is installed and what is available.
  It never installs an older version, and the same version counts as current whatever its commit,
  unless `--force`. `AI_SPACE_DOWNLOAD` replaces both sources.
- **AI Space Desktop** (`desktop`): the client upgrades it, at launch when the Server it carries is
  newer and the Space is idle, else from Settings › Desktop Client › This Computer's Space › Update Now
  ([electron-desktop.md](electron-desktop.md#this-computers-space)), and never to an older one.
  `space upgrade` there says so and changes nothing; `--check` too.
- `space upgrade --from <archive.tar.gz>`, on either: unpacks the archive, checks its `RELEASE.json`
  (product `ai-space`, this system), refuses an older version unless `--force`, says "already
  installed" for the same version and commit (`--force` installs it again), and runs its installer.
  Running an archive's `install.sh` directly does the same.

A Server installed from source (`deploy/install.sh`) is updated with git, as
[install.md](install.md) says; `space upgrade` there says so, and the client and the one-command
install leave it alone.

**A Server from the script, then AI Space Desktop on the same computer.** The client classifies by
the unit: it runs `<prefix>/current` of a release, so it is `managed`, and the client starts, stops
and upgrades it when the Server it carries is newer. Its upgrade does not mark the directory, so it
stays `script` and `space upgrade` keeps working too. The two do not fight: both run the same
`release/install.sh` (or `install.ps1`) into the same prefix, under its lock, so never at once; both
only go up (the client when its payload's version is higher, or the same version from another commit;
`space upgrade` only to a higher version), so whichever brings the newer release wins and the other
then has nothing to do; and a release's standalone archive is the client's payload of the same
commit, so a client and a release of one version never disagree. A dev build of the client
(`X.Y.Z-dev.<sha>`) does reinstall its own payload over release X.Y.Z, once: `space upgrade` treats
that as current, so nothing takes turns. The opposite order (the client installed it, then the
one-command install) hands the directory to the script: it installs the latest release in place and
marks it `script`.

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
| **electron-macos** (arm64, x64) | `macos-26`; the x64 app is packaged there too | `…-macos-<arch>.dmg`, `.zip`, `.zip.blockmap` | The `release` environment's certificate through `.github/actions/macos-signing`. The self-signed one is `SELF_SIGN_SHA1`, and `scripts/sign-mac.cjs` signs with it. With a Developer ID `SIGN_IDENTITY` becomes electron-builder's `CSC_NAME` (without its `Developer ID Application:` prefix) and `CSC_KEYCHAIN`, and `APPLE_ID`, `APPLE_TEAM_ID`, `APPLE_APP_PASSWORD` notarize the app (`APPLE_APP_SPECIFIC_PASSWORD`), which is stapled and then checked with `codesign --verify`, `stapler validate` and `spctl`. A Developer ID without the notarization secrets fails the job, as does a certificate that is none of `RELEASE_SIGNERS`; without secrets the app is signed ad hoc and the files are `-unsigned`. Either way `codesign --verify --deep --strict` must pass before the files are written to `dist/`, and for `--dir` too |
| **electron-windows** (x64) | `windows-2025` | `…-windows-x64.exe`, NSIS, installs for the user; Windows on Arm runs it emulated | `WINDOWS_CERT_PFX_BASE64` when set, else unsigned (`-unsigned`) |
| **electron-linux** (x64, arm64) | `ubuntu-24.04`, `ubuntu-24.04-arm` | `…-linux-<arch>.AppImage`, `.tar.gz` | none; `SHA256SUMS` |

On Linux the AppImage carries its own icon and menu entry. The tarball is the unpacked app with two
files beside the executable (package.ts's `extraFiles`): `ai-space.png`, the icon the window shows
(`src/main/linux/window-icon.ts`), and `install.sh` (`desktop/electron/scripts/linux-install.sh`),
which installs the app for the user with a launcher, a menu entry and its icon, and removes the
retired GJS client's menu entry; `install.sh --uninstall` removes them:

```bash
tar -xzf ai-space-desktop-<version>-linux-<arch>.tar.gz
sh ai-space-desktop-<version>-linux-<arch>/install.sh
```

Packaging a CPU on the other's runner works because electron-builder downloads that CPU's
Electron, the client's one native module (the key hook, `uiohook-napi`) ships N-API prebuilds
for every system and CPU, and `release/server.ts` downloads that CPU's Bun. Electron's and
electron-builder's downloads are cached between runs (`actions/cache`, keyed on
`desktop/electron/bun.lock`). On Linux, package.ts draws the icons with Electron, so the job runs it
under `xvfb-run` and lets Chromium's sandbox use user namespaces. On every system package.ts
runs electron-builder on Electron's own Node (`ELECTRON_RUN_AS_NODE=1`, `desktop/electron/scripts/builder.cjs`)
instead of Bun. Bun 1.4.5 hangs on macOS at electron-builder's node_modules traversal every time
(the check of 2026-12-15; Electron's Node takes 15 seconds), and on Linux Bun 1.3.0's `node:zlib` inflate stream stalls now and then (a 200 MB inflate had
not finished after 5 minutes on the `ubuntu-24.04-arm` runner in two runs, where Node takes a
second; a 50 MB one finished; on 2026-11-30 a Linux x64 release run hung the same way after
electron-builder downloaded the AppImage tools, until its 15-minute limit), and the
v0.4.0 arm64 job hung after electron-builder's node_modules traversal until it was cancelled at 30 minutes
(`AI_SPACE_BUILDER=bun|electron` overrides the choice). Every push also checks it: typecheck,
tests and the bundle on Linux (`core.yml`), and, when `desktop/`, `release/`, the root's
dependencies or the Bun version change, `bun release/electron.ts --dir` (which builds and checks
the Server payload) on Linux x64 and arm64, macOS and Windows (`check.yml`).

**Not verified yet: notarizing the Server inside.** Apple's notary service may or may not look
inside the nested `tar.gz`; the Bun in it is already signed with a Developer ID by Oven, with the
hardened runtime. Also unchecked: whether the quarantine attribute of a downloaded app reaches the
`runtime/bun` the client unpacks. If notarization or Gatekeeper refuses it, the fallback is to ship
the release tree unpacked in `Resources` and sign `runtime/bun` with the app's identity and the JIT
entitlements Bun needs (`allow-jit`, `allow-unsigned-executable-memory`,
`disable-library-validation`).

## Outside this repository

What has to follow this change, and is not done by it:

- **The ai-space.me site** (`app-src/ai-space-landing`): `curl -fsSL https://ai-space.me/install.sh | bash`
  and `irm https://ai-space.me/install.ps1 | iex` keep sending curl and irm to the latest release's
  `install.sh` and `install.ps1`. The site shows two ways: AI Space Desktop for a computer you sit
  at, and the one-command Server install for a server or a headless machine; from source only for
  development. Its download links are the mirror's `https://bucket.ai-space.me/releases/latest/<name
  without the version>`, which stay; a link to `github.com/…/releases/latest/download/<name without
  the version>` no longer works (no such file on GitHub) and goes to the release page or the mirror
  instead. From the release after 0.4.1 it lists no Windows Arm client
  (`ai-space-desktop-windows-arm64.exe` leaves `latest/`), and never the Mac `.zip` or its `.zip.blockmap`: they are there for the client's
  own updates.
- **The owner's release job** (`jobs/github-release/run.ts`, the `github-release` Task Shelf
  job): it publishes the draft and then ran its own `mirror.ts`, which downloaded the whole release
  and uploaded it again over a home connection. Publishing now starts `mirror.yml`, so the job stops calling
  its `mirror.ts`; it waits for that run (`gh run list -R ericz-lab/ai-space --workflow mirror.yml
  --event release -L 1`, then `gh run watch <id> --exit-status`) and, when it succeeds, purges the
  cache of `bucket.ai-space.me/releases/` as before (`cf cache purge … --body
  '{"prefixes":["bucket.ai-space.me/releases/"]}'`). The job's R2 key in its `.env` is no longer
  needed there.
- **The download counter** (the Cloudflare Worker `ai-space-downloads`, counting downloads into D1):
  a `.tar.gz` is either a Server archive (`ai-space-<v>-…`, `ai-space-server-…`) or the Linux client
  (`ai-space-desktop-…`), so its pattern should tell them apart by name. It counted `.tar.gz`, `.dmg`
  and `.exe` only, so `.AppImage` is not counted until its pattern takes it. The Mac `.zip` is best left out: it is an
  installed client updating itself, not a download.
- **Windows, a copy of the native client still installed**: it lives in
  `%LOCALAPPDATA%\Programs\AI Space\`, the folder electron-builder's per-user NSIS installer
  picks from the product name. Whether the installer replaces it cleanly is not checked yet. Both
  read the same `connections.json`.

## Checks before publishing

- The tag's run is green, and `manifest.json` names the tag's commit.
- The one-command install, from the draft's files (`AI_SPACE_DOWNLOAD=<a folder or address with
  them>`): on a clean Ubuntu 24.04 (x64 and arm64), on a Mac, and on Windows 11 it installs the
  service, the panel answers, `space upgrade --check` reads the release; over the previous release's
  one-command install it upgrades in place and keeps the workspace.
- AI Space Desktop, on every system it is published for: open the DMG on a clean Mac without a
  Gatekeeper warning (Apple silicon and Intel), drag the app to Applications; run the Windows x64
  installer on Windows 11 and 10 and uninstall it from Installed apps; run the AppImage and the
  unpacked tarball on Ubuntu 24.04. On each: connect to a local and a remote Space, sign in through
  an access layer, open an app tab, get an inbox notification and open it, open Quick Chat with its
  shortcut, open an `aispace://inbox` link.
- This computer's Space, on a clean machine of each system (no Bun): Get Started installs the
  Server from the client, the panel opens and `space status` answers; quit the client and the Space
  still answers; on a Mac, the unpacked `runtime/bun` starts without a Gatekeeper prompt (the
  notarization note above). Then the client of the next version over it: the upgrade at launch keeps
  the apps and data; Settings › Desktop Client › This Computer's Space › Uninstall… leaves the workspace.
- A computer whose Server runs from a source checkout: the client connects, shows "Managed from
  source" and installs nothing, with the service stopped too.
