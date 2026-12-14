# Editions: Server and Client

This document says what each edition is, where the line between them runs, and what each still
needs before it is published everywhere. The work itself is tracked in separate items: the release
pipeline, optional GitHub and Cloudflare, the built-in user system (see
[The work, in order](#the-work-in-order)).

## What is published

A release carries two downloads of one Server ([release.md](release.md#what-a-release-contains)):

| Name people see | What it is | Files |
| --- | --- | --- |
| **AI Space Desktop** | The desktop client, carrying the Server for its system and CPU inside it: it installs that Server on the computer it runs on, or connects to an AI Space on another machine | `ai-space-desktop-<version>-<os>-<arch>.{dmg,exe,AppImage,tar.gz}` (macOS arm64 and x64, Windows x64, Linux x64 and arm64) |
| **AI Space Server** | The Server on its own, for a server or a headless machine: the same archive the client carries, installed with one command | `ai-space-<version>-<os>-<arch>.tar.gz` (Linux x64 and arm64, macOS arm64 and x64, Windows x64), `install.sh`, `install.ps1` |

There are three ways to get the Server, and all give the same thing (the same program, the same
per-user background service, the same workspace):

- **AI Space Desktop**, on a computer a person sits at: it installs the archive it carries
  ([electron-desktop.md](electron-desktop.md#this-computers-space));
- **the one-command install**, on a server or a headless machine:
  `curl -fsSL https://ai-space.me/install.sh | bash` (Linux, macOS) or
  `irm https://ai-space.me/install.ps1 | iex` (Windows) downloads the release's Server archive for
  that machine, checks it and runs its installer ([release.md](release.md#one-command-install)),
  and `space upgrade` installs the next release;
- **from source** (`deploy/install.sh`, or the git-push deploy of `deploy/post-receive`), for
  development and for machines deployed by `git push` ([install.md](install.md)).

From 0.4.0 until the next release the Server was published only inside AI Space Desktop (decided
2026-11-28, reversed 2026-11-29: "add the Server's separate packaging back, so that a server install
can have its own install script"); v0.4.0's `install.sh` and `install.ps1` are stubs that install
nothing. Up to 0.3.x AI Space Desktop was also three
native apps (Mac, Linux, Windows), with the Electron app beside them as a preview
(`ai-space-desktop-electron-…`). The native apps were removed on 2026-11-28; the Electron app is AI
Space Desktop on every system.

An earlier Local edition (a desktop app that carried the service and managed it through
`space local`, with a marker file of its own in the workspace) was retired on 2026-11-24 and its
code removed. AI Space Desktop carries the Server again, but differently: it installs the standard
Server (the archive's own installer, program directory and background service), never runs it as a
child of the app, writes no marker in the workspace (only `installed-by` in the program directory,
which tells `space upgrade` to leave upgrades to the client), and decides what it may manage by the
installed unit alone. A
workspace that an old Local install marked as its own (`installation.json` with
`"managedBy": "ai-space-local"`) is still refused by `space service install`, `remove`,
`uninstall`, `space upgrade` and the installers, so the Server never runs beside that app's service:
remove the service from the app, then delete the file. On Windows the service no longer goes into
WSL 2: AI Space runs on Windows itself.

## Why

Today ai-space is installed by someone who can run a server: a Linux machine, a domain on
Cloudflare, a tunnel and an access layer, GitHub CLI, and a coding agent to build apps with
([install.md](install.md)). That suits an operator and shuts out everyone else. The goal is a product
that works as soon as it is installed and grows only when you ask it to. You start on your own
machine and add outside access, a server, backups and more machines only when you need them. You
still choose which model or agent it uses.

Splitting the product into two editions keeps both kinds of use. A server that runs all day and is
reached from anywhere stays a supported way to run ai-space. A person who has never opened a terminal
gets a desktop app that installs the same AI Space on their own computer and connects to it.

## The two editions

| Edition | What it contains | How it is used | Who it is for |
| --- | --- | --- | --- |
| **AI Space Server** | The Space service, the web panel, the app runtime | Installed by AI Space Desktop on the computer it runs on, or with one command (`curl … install.sh \| bash`) on a server or an always-on machine, or from source; reached from a browser or a client | Everyone who has a Space: on their own computer, or running all day and reachable from elsewhere |
| **AI Space Client** | The client: AI Space Desktop (with a Server archive inside it to install), the phone apps | Installed, then connected to a Space: the one on this computer (installed from its bundle when there is none) or one on another machine | Everyone; on a phone, people who use Spaces on other machines |

"Server edition" means the Server itself, wherever it runs and whoever installed it: inside AI Space
Desktop, or downloaded on its own as the same archive. Both are one product: the same source tree, the same version number,
the same Space API. What differs is how each one is packaged, installed, started and updated.

## Rules every edition keeps

1. **One codebase, one version.** A release tag builds every client, and each desktop client
   carries the Server of the same commit. The version lives in `package.json`; the phone projects
   and the desktop client's `package.json` carry copies that `bun run set-version <x.y.z>` rewrites
   and a test keeps equal (for the iPhone, in `project.yml`; the Xcode project is generated). Which
   clients work with which services is decided by the API level the service reports
   ([Service identity](#service-identity)), checked when connecting, not assumed.
2. **Program and data are separate.** The workspace stays `$SPACE_HOME` or `~/.ai-space`
   ([machines.md](machines.md)): apps, databases, logs, configuration and credentials. The program
   lives elsewhere: an `.app` bundle, a release directory (`~/.local/share/ai-space`), or a source
   checkout on a server. Replacing, moving or uninstalling the program never deletes workspace
   data. Deleting data is a separate, explicit action.
3. **Extensions are optional.** A domain, Cloudflare (Tunnel, Access, R2), GitHub CLI, S3 backups,
   chat notifications and peers are added after installation, each on its own. None of them is
   required to install, start, or use a Space on loopback.
4. **AI access is configured, not bundled.** A Space on this machine does not mean every AI feature
   works offline. Agents and model calls still need a runtime (Claude Code, Codex, an API key) chosen
   and set up by the user ([runtimes.md](runtimes.md)); a new workspace starts with the agent CLIs
   found on the machine ([install.md](install.md#a-new-workspace)). ai-space never installs or
   upgrades an agent CLI silently.
5. **Mac first.** Each edition is published only for the systems and CPU architectures that were
   built and tested. Mac on Apple Silicon is first. Linux x64 and arm64 follow. Windows x64 is
   built and goes out once it passes the install checks on Windows (Windows on Arm runs it
   emulated; there is no arm64 build)
   ([release.md](release.md#checks-before-publishing)).

## AI Space Server

**Contains** the Space service, the web panel's assets, the shared skills and templates, and
scripts that create a workspace and register a background service.

**Installs** in three ways. On a desktop computer, AI Space Desktop installs the Server archive it
carries (`ai-space-<version>-<os>-<arch>.tar.gz`, built by `release/server.ts`, in the client's
`resources/space/`) with the archive's own installer
([electron-desktop.md](electron-desktop.md#this-computers-space)). On a server or a headless machine,
the one-command install downloads the same archive from the release and runs the same installer
([release.md](release.md#one-command-install)); `space upgrade` installs the next one. For
development and git-push deploys it installs from source (`deploy/install.sh`, the git-push deploy
of `deploy/post-receive`, [install.md](install.md)). An archive at hand can also be installed by hand
([release.md](release.md#installing-the-server)).

**Runs** under the system's service manager: a systemd user unit on Linux
(`deploy/ai-space.service`), a LaunchAgent on a Mac, a Task Scheduler task on Windows; `space
service` writes and drives each ([release.md](release.md#the-background-service)). Apps run under the
same supervisor ([supervision.md](supervision.md)). It is never a child of the desktop app: it keeps
running when the app quits.

**Basic install ends** when the service answers its health check on `127.0.0.1:8700`, the panel opens
there (through an SSH port forward on a remote machine), and one runtime is configured. Bundled apps,
outside access, backups, notifications and peers are reported separately. A failure in any of them is
not a failed install.

**Outside access** stays behind a protected entry. The service keeps listening on loopback. The
supported entries are a Cloudflare Tunnel with Access ([ingress.md](ingress.md)) and the
built-in sign-in, a login of ai-space's own ([auth.md](auth.md)). Binding to `0.0.0.0` does not replace
either. `SPACE_API_TOKEN` protects the API, not the panel.

**Today:** source install and git-push deploy work, the service reports its version and edition
(`GET /api/space`), and a release tag builds the Server archive for every system and CPU AI Space
Desktop is built for, smoke-tests it where the runner can run it and puts it inside the client, with
one installer per system that upgrades and rolls back ([release.md](release.md)). `space setup` is
the basic install with no GitHub, Cloudflare, domain or bucket, and `setup github` / `ingress` /
`backup` / `notifications` / `peers` add one extension each ([install.md](install.md)); the built-in
sign-in protects the panel and the API without Cloudflare Access ([auth.md](auth.md)). Missing: the
sign-in for app hostnames, which still need Access in front of them
([auth.md](auth.md#not-done-yet)), and a check that notarization accepts the archive inside the Mac
app ([release.md](release.md#ai-space-desktop)).

## AI Space Client

**Contains** the client: on computers the desktop client (`desktop/electron/`,
[electron-desktop.md](electron-desktop.md)), one Electron codebase for macOS, Windows and Linux:
the web panel in a window of its own, with a bar for Spaces and app tabs, and the Server archive
for its system and CPU to install on this computer; the iPhone app (`mobile/ios/`), the Android app
(`mobile/android/`).

Until 2026-11-28 the computers had three native clients instead: a SwiftUI/AppKit Mac app, a
GTK app for Linux and a WPF app for Windows, with the Electron client as a preview beside them.
They were removed in one change: the files the iPhone shared with the Mac app moved to
`mobile/ios/AISpace/Shared/`, the rules the Electron client took from the Linux app to
`desktop/electron/src/core/`. What the Mac app had that the desktop client does not yet is listed
in [electron-desktop.md](electron-desktop.md#not-in-this-client-yet). Removing the source
uninstalls nothing: a copy already installed keeps working against a Space until it is removed by
hand.

**Installs** from a DMG on the Mac, signed and notarized once the Developer ID secrets
are configured; from a per-user NSIS installer on Windows (x64; Windows on Arm runs it emulated); from an AppImage or a tarball on Linux, whose `install.sh` adds the menu entry
([release.md](release.md#ai-space-desktop)). Phones install through their stores or a test channel.

**Phones are Client only.** iOS and Android do not get a Server edition: a phone cannot keep the
Space service, its scheduler and the apps' processes running in the background. Server is for
computers; a phone always connects to a Space on another machine.

**At first launch** with no saved Space, the desktop app shows two entries: **Connect to Local AI
Space** and **Connect to a Remote AI Space**. The first connects to the Space on this computer: one
that answers is connected to, a stopped one the client manages is started, and with none the client
installs the Server it carries behind a single progress bar, then connects. A Server that runs from
a source checkout, or one the client cannot tell, is connected to but never installed over. The
remote entry is the address form. Afterwards Settings › Desktop Client › This Computer's Space starts, stops,
restarts, updates and uninstalls the Server the client installed
([electron-desktop.md](electron-desktop.md#this-computers-space)). Removing the app leaves AI Space
in place. Remote use needs no Bun, no Git and no developer tools on the client machine.

**Connects** to a Space by URL: a local one on `http://127.0.0.1:8700`, a remote one over HTTPS
behind its access layer. A connection counts only after the client has checked the panel and a known
API answer, not because a port answered ([electron-desktop.md](electron-desktop.md#connections-and-the-first-launch)).

**Today:** the desktop client (macOS arm64 and x64, Windows x64, Linux x64 and arm64) and the
iPhone and Android clients connect to existing Spaces, and the desktop client installs and manages the Server on
its own computer. A release tag builds the desktop client on all three systems: a `.dmg`
signed and notarized once the Developer ID secrets are configured, the Windows installer not signed
yet, the Linux AppImage and tarball ([release.md](release.md)). Missing: the Developer ID
certificate itself, a Windows signing certificate, and store or test-channel distribution for the
phones.

The install progress bar the desktop app shows is described with the client
([electron-desktop.md](electron-desktop.md#the-install-progress-bar)).

## Service identity

`GET /api/space` says what a running service is. It is a public route ([auth.md](auth.md#access-policy)):
a client asks before anyone has signed in.

```json
{ "product": "ai-space", "api": 1, "version": "0.1.0", "edition": "server", "installation": "external" }
```

- `product` and `api` let a client tell an ai-space from any other program on the port, and tell
  whether it can talk to it. `api` is raised only when a change breaks clients of the previous
  level (`API_LEVEL` in `src/space/identity.ts`); a new route or field does not raise it.
- `version` is `package.json`'s; `edition` is always `server`. There is no `client` value: a client
  never runs the service.
- With the operator token or the owner's session, the answer also has `id`, the Space's stable id
  (the same one packages and connections use), `name` (`SPACE_NAME`, by default the hostname), and
  `uptime: { startedAt, totalMs }`, this run's start and the service's whole recorded running time
  on this machine ([usage.md](usage.md#uptime)).
- `installation` is always `external`, also for a Server AI Space Desktop installed: the client
  tells what it may manage by the unit (`space service info`), not by this answer. The retired Local
  edition answered `managed` for a service its app had installed, and `edition: "local"`; both
  fields stay so clients built then still decode the answer.

The desktop client checks it before showing Connected; the iPhone and Android clients do not call
it yet.

## How the editions relate

```text
          one release tag, one version
                     │
        one Server archive per system and CPU
          ┌──────────┴────────────────┐
   inside AI Space Desktop        on its own (install.sh / install.ps1)
   ┌──────┴─────────┐             installed on a server or a
 Client        installed on        headless machine
 window, tray  this computer       (or the Server from source)
   │                │                     │
   ◄──── HTTPS / loopback ────────────────┘
```

A Space on a desktop computer is a Server edition like any other: outside access, backups or peers
are added when needed. When a Space has to run somewhere that is always on, it moves there through
backup and restore ([backup.md](backup.md)), and the desktop keeps the Client side.

## The work, in order

| # | Work | Unblocks |
| --- | --- | --- |
| 1 | GitHub CLI and Cloudflare become optional extensions of the Server's setup (built, [install.md](install.md)) | A basic install with no accounts and no domain |
| 2 | Release pipeline, phase 1: checks on every push, a version from the tag, the Client signed, notarized, in a `.dmg` (built for the native Mac app, now the Electron app's), published as a draft release (built; signing waits for a Developer ID certificate) | Client edition |
| 3 | Built-in user system: owner login, sessions, revocation, one access policy across the API (stage 1 built, [auth.md](auth.md); app hostnames, more accounts and roles are stages 2 and 3) | A Server reachable without Cloudflare Access |
| 4 | Release pipeline, phase 2: the Server release archive, install script, health check, upgrade test (built, [release.md](release.md)); carried inside AI Space Desktop since 0.4.0, and published on its own beside it again after 0.4.0 | The Server installed without Git or Bun |
| 5 | Creating, changing and installing apps from inside ai-space (built, [app-studio.md](app-studio.md)) | Apps without GitHub and a coding tool outside the product |
| 6 | The app catalog: published apps as signed packages, or built from their source, from the panel or one command (built in the Space; the first signed releases pending, [app-catalog.md](app-catalog.md)) | Apps for any Space without Git, and the default apps as packages |

Step 1 and steps 2–3 do not depend on each other.

## Acceptance

- **Every edition:** a release tag leads to its commit, its check results, its artifacts and their
  SHA-256. Upgrading keeps workspace data; a failed database migration recovers through a
  compatible path or a backup restore.
- **Server:** the archive (inside each client and on its own) installs on each published target, starts, and passes
  the health check with no `gh`, `cloudflared`, `cf`, S3, notifications or peers configured. The
  source install keeps working, and existing deployments that use Cloudflare keep working
  unchanged.
- **Client:** signing and notarization verify, the Server archive inside included. A clean Mac with
  no Bun installs the Server from the client and connects to it, and connects to a remote Space.
  Quitting leaves the Server's work running. The client never runs the Server as its own child, and
  never installs over a Server from source.

## Open questions

- The Client/Server version compatibility range, and how a client shows a mismatch.
- Whether Apple's notary service accepts the nested archive as it is, or the release tree must be
  shipped unpacked and signed ([release.md](release.md#ai-space-desktop)).
