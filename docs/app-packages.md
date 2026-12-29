# Application packages and connected Spaces

Tracking: [issue #3](https://github.com/ericz-lab/ai-space/issues/3), Seoul Todo #116 (children #117–#127).

## Motivation and implementation boundary

An application should install from a portable artifact and run locally without an internet connection when its features permit it. Installing it must not implicitly start a permanent service or share it with another machine. A peer can use applications granted by its Hub; the peer separately controls whether that Hub can discover and use its local applications.

Implemented: format-1 index/spec-2 manifest validation, `space app pack` and `space app inspect-package`, bounded archive reading, file integrity and Ed25519 signature verification. The local installation API now stages and publishes verified files with a persistent operation journal. After file installation, the package runtime provisions storage and registers its lifecycle. Background processes start explicitly; on-demand processes wait for a lease, and static applications have no child process. Receipt-verified packages register their pages, tasks, agents and local service components. The panel/CLI manage installations and connections, and a separate gateway serves local and authorized remote apps. The raw legacy loader still accepts **spec 1 only** so source sync cannot bypass package validation.

## Build and inspect a package

Build the application with its own checked-in Bun scripts first. Select prepared files/directories explicitly; the manifest is always included:

```sh
bun run space app pack ./prepared-app --include web,agents,skills --output ./notes-1.0.0.spaceapp
bun run space app inspect-package ./notes-1.0.0.spaceapp --check-host --json
```

The packer makes no network/model calls and runs no build/install hooks. Output must be outside the source tree and must not already exist. Directories are traversed in sorted order; timestamps/ownership are normalized so identical inputs produce identical archives. Excluded files are reported. Symlinks (including dependency links) are rejected: bundle dependencies into prepared outputs first. An installation may rely on an already-installed compatible host Bun but must not fetch dependencies on install. Packing cannot prove arbitrary application code never uses the network; offline features require the acceptance tests below.

Use `--target linux/arm64` (or another supported pair) for native artifacts and `--source-included` when shipping source. `any/any` is the default and rejects recognized native binary headers. A portable package also runs on Windows, so `any/any` refuses a script that turns its module URL into a path with `.pathname` (`new URL("../icon.png", import.meta.url).pathname`): on Windows that is `/C:/Users/...`, which Bun.file and node:fs cannot open, and the page's icon and hashed pictures broke (ai-todo 0.1.0, task-shelf 0.2.0). Use `Bun.fileURLToPath(new URL(...))` or `import.meta.dir`. Native launch entries must be executable. A concrete target is the publisher's declaration; cross-platform execution needs testing on that target.

To sign, pass `--sign-key /path/to/ed25519-private.pem`; keep keys outside the staging tree. Inspect with `--trusted-key /path/to/publisher-public.pem`. Signature status is `unsigned`, `untrusted` (no matching independently supplied key), or `verified`; a wrong signature for a supplied trusted key fails inspection. Successful inspection alone is not an installation trust decision. The current reader/packer imposes a 128 MiB compressed and decompressed working limit, below the format ceiling, and rejects oversized input. Inspection verifies the entire payload without extracting it.

A source checkout with a `build:` section is built and packed in one step by `space app release`,
and apps published that way install from the app catalog: [app-catalog.md](app-catalog.md).

## One application declaration

`app/space.yaml` owns application identity, version, launch behavior and the existing tasks, agents, skills, storage, events and other components. The outer index does not repeat application identity or capabilities. Source inclusion is a distribution property, not an access policy.

```yaml
spec: 2
name: notes
version: 1.0.0
title: Notes
requires:
  spaceApi: 1
offline:
  features: [Read and edit notes]
  online: [Cloud model summaries]
launch:
  kind: static
  root: web
  index: index.html
```

A process launch replaces `launch` with:

```yaml
requires:
  spaceApi: 1
  bun: 1.3.0
launch:
  kind: process
  runtime: bun
  entry: dist/server.js
  args: []
  mode: on-demand
  idleTimeoutMs: 300000
  health: /healthz
```

An app that its own copies on connected Spaces may call adds `counterparts: { protocol: 1, paths: [/api/remote, /api/sync/*] }` (a positive integer protocol; a non-empty list of absolute paths, exact or ending in `/*`); what it means is in [cross-machine.md](cross-machine.md#apps-that-find-themselves). Spec 1 rejects the key.

`runtime: native` executes a packaged executable and does not require Bun. A runtime dependency may instead be met by the already-installed Space host, verified before installation; offline installation never downloads it silently. Native artifacts require a concrete OS/CPU target. Static files require no app process. Omit `launch` for a task/agent-only application. `mode: background` explicitly requests a persistent process and cannot set an idle timeout. `on-demand` is the default for processes. Health paths have no authority, query or fragment. Argument arrays are passed to a process without shell evaluation.

Application names are explicit, lowercase, at most 64 characters, and use `[a-z0-9][a-z0-9._-]*` except `.` and `..`. Version strings use numeric `major.minor.patch` (no ranges, prereleases or implicit latest in this initial format). `requires.spaceApi` is an integer API compatibility floor, separate from the app version, manifest spec and archive format. `requires.bun`, when present, is the minimum installed Bun release. Existing component definitions remain in their established sections. New cron tasks must declare their IANA zone; one-shot timestamps require an offset, as specified in [time.md](time.md).

Spec 2 rejects the legacy `service`, `url` and `deploy` fields: they could encode a fixed host port, public URL or install-time network command. It also omits `pets` and `speech` (rejected as unknown top-level keys) and requires `backup.timezone` whenever `backup.schedule` is set. A launch creates the app's logical `main` entry. The host resolves that entry to a URL and injects its assigned port/environment. This does not remove source build commands from the project's `package.json`; build them before creating the artifact. Optional online features are declared as user-readable descriptions; this is a claim to test, not automatic network isolation.

## Artifact format 1

The `.spaceapp` artifact is a gzip-compressed USTAR archive. The strict archive reader accepts regular files only: no links, devices or extension headers. It checks the entire index and archive before any activation. The outer files are:

```text
package.json          format, target, sourceIncluded, files
package.sig           optional detached Ed25519 signature envelope
app/space.yaml        the only application declaration
app/...               indexed payload files
```

`package.json` contains exactly `format: 1`, `target: { os, arch }`, `sourceIncluded: boolean` and `files: [{ path, size, sha256, executable }]`. Paths are relative to `app/`; the SHA-256 digest covers exact bytes. The index must list every payload file, including a non-executable `space.yaml`. It has at most 100,000 files and at most 4 GiB of declared unpacked bytes; metadata is at most 32 MiB. The reader must also enforce limits while decompressing, not only trust declared sizes. The packer should use a tighter configurable operator limit when appropriate.

Targets are `any/any`, `linux/x64`, `linux/arm64`, `darwin/x64` or `darwin/arm64`. Portable means both OS and architecture are `any`; incompatible targets fail before execution. Paths are canonical relative POSIX paths using ASCII letters, numbers and `_@.+/-`, with no empty/dot/parent segments, backslashes, encoded separators or segments ending in a dot. Case-insensitive collisions and file/directory collisions are rejected on all hosts. This conservative initial policy makes a package mean the same thing on Linux and macOS; it can be versioned if broader names become necessary.

Do not include credentials, `.env` (except `.env.example`), databases, logs or user data. Explicit file selection, built-in exclusions and review precede packing. An index checksum proves integrity, not publisher identity. The detached signature must cover the **exact bytes of package.json**, which bind all payload digests. Trust derives from a host-owned publisher-key allowlist; a public key supplied in the same package cannot grant itself trust. Missing/untrusted signatures require an explicit local trust decision; remote installation must not infer trust from upload permission. The signature envelope is `{ algorithm: "ed25519", keyId, signature }`, at most 4096 bytes. `keyId` is the lowercase SHA-256 digest of the DER SPKI public key; `signature` is the canonical base64 encoding of its 64-byte signature. There is no self-authorizing `trusted` manifest flag.

## Installation identity and ownership

An installation key is `(spaceId, appId)`. A Space creates and persists a random UUID v4 at initialization; an alias such as `seoul`, a hostname, a URL or a port is not that identity. Reconnecting or renaming preserves identity; cloning a workspace onto an independent active machine must create a new Space identity. One installed version per app ID per Space is the initial model. Multiple Spaces can independently install the same app.

Application code remains in `apps/<app>` and state in `data/<app>`; development stays in `app-src/<app>`. Activation must journal intent and retain the last working version. Data migrations have their own backup and compatibility plan: switching program files back cannot undo a database migration. Installation, use, management and sharing are different operations and permissions.

## Lifecycle and gateway

The host serves static applications and activates processes on demand. Active requests, streaming connections and background work hold leases; closing one browser tab cannot kill work used by another. A version change is refused while a request, a task or an agent's turn holds one, but not for a page left open: its event streams (`GET`, `text/event-stream`) and WebSockets are closed in order, and the page opens them again on the new version. Task-only apps are awakened by the scheduler without a page or permanent app service. Tasks run only where the application is installed, never on machines displaying its catalogue.

The gateway resolves a logical entry using installation identity, checks grants at the owning Space, activates if necessary and serves or proxies the result. It must support HTML, resources, API methods, uploads, redirects, SSE and WebSocket. It must isolate application origins/storage and preserve authentication and CSRF boundaries. A naive path prefix under the operator panel's origin is not an acceptable substitute. Caddy is an optional TLS/domain edge; removing it does not remove the obligation to implement isolation, certificate handling or routing. Offline local access cannot depend on public DNS or an online certificate service.

## Connection and directional grants

Connecting a client to a Hub is not registering its machine as a peer. A peer connection establishes identity and a channel; it is not a blanket authorization. For a connection:

| Direction | Effective access |
| --- | --- |
| Peer → Hub | Hub's explicit grant of discover/use on selected applications |
| Hub → peer | Disabled by default; peer enables selected applications and may revoke |
| Peer A → peer B | No transitive grant merely because both connect to the Hub |
| Either side → the other's peer API | Disabled by default; the serving side grants [scopes](#peer-scopes) or full trust per connection |
| Remote install/manage | Separate operator grant (the `manage` scope), never implied by application use |

The owning Space enforces grants on HTTP and streaming requests. Taking an app off a grant ends that app's in-flight requests and sockets at once; the channel and the other apps' streams stay up. A peer may initiate an outbound authenticated connection to a Hub, allowing authorized reverse requests without a publicly reachable peer port. Reconnection must preserve identity and must not widen grants. Secrets stay on the server. These are service authorization rules, not an OS sandbox for arbitrary same-user code.

## Offline behavior and migration

Disconnecting from a remote Hub leaves local installed applications accessible through the local Space. Unreachable remote installations are shown as unavailable; never silently substitute another installation's data. A remotely installed app is not a local offline copy. Replication and conflict resolution are a separate feature.

Spec-1 deployments remain unchanged until explicitly migrated. Migrate launch/host settings into spec-2 launch and host-owned installation settings, build the artifact, preserve data and switch deployment ownership. Never let a Git hook and a package installer mutate the same live directory. Raw spec-2 directories are rejected by the legacy loader; installed packages enter through their verified receipt. Pilot representative applications before a fleet migration; no production migration is implicit in this design.

Delivery order is the Todo sequence: contract; pack; install; lifecycle; connection/grants; gateway; tasks/agents; upgrade/recovery; CLI/UI; migration; end-to-end validation. Each stage records implementation evidence and remaining limits. Offline installation/start/use, denied reverse access, revoked streams, failure recovery and absence of duplicate tasks are release acceptance criteria.

## Local installation API

`POST /api/packages` accepts `application/octet-stream` with the package bytes. It requires the operator credential when configured, is subject to the same-origin write guard, and limits both buffered uploads and installation work to two concurrent operations. `Idempotency-Key` accepts a UUID v4; reusing it with different bytes fails. Query `GET /api/packages/operations/:id` after an uncertain response rather than blindly repeating a write. `GET /api/packages` lists operations and the persisted Space identity. Time fields are UTC ISO instants.

`SPACE_PACKAGE_TRUST_KEYS` contains comma-separated public-key file paths (workspace-relative or absolute). An upload cannot add a trust root. An operator may explicitly send `X-Space-Allow-Unsigned: true` for an unsigned artifact; that does not accept an untrusted signed package or grant a peer installation rights. The future peer installation API must have separate management authorization.

The installer validates the entire package and compatibility before reserving an operation. It checks disk capacity, writes only regular files to a private `run/packages/<operation-id>` staging directory, syncs file contents, creates a host-owned `.space-install.json` receipt and publishes to `apps/<app>`. The destination must be absent: existing directories and symlinks require an explicit migration/upgrade workflow. It never changes `data/<app>`. A successful result means files are installed, not that the application is running.

The journal and Space UUID live in additive tables in `space.db`. At service startup, interrupted operations whose published files match their receipt are completed; missing or altered files produce a failed operation without executing code or deleting an existing app tree. An interruption during an empty destination reservation may leave that empty directory for operator inspection; recovery does not guess ownership and delete it. Shutdown drains in-progress installation work before closing the database. The upgrade journal and retained versions extend this recovery model as described below; neither path claims automatic restoration of application databases or every physical power-loss failure.

## Package process lifecycle

The host loads installed applications from its journal and receipt, checking hashes and compatibility before registration. `GET /api/packages/apps/:app/runtime` is operator-only and reports static/idle/starting/running/stopped/failed/paused state, active lease count, the launch mode in force and the declared one, and the process ID, start time and internal port when running. It is not a public application URL. File installation may succeed while activation fails; the upload response then includes the installed operation and a separate activation error.

`PackageRuntime.acquire` shares a single startup across concurrent requests. Each caller releases its lease exactly once when the work ends. An idle process stops only after the last release and its declared idle interval. Background processes remain running and restart after crashes with bounded backoff. Health waits time out; failed starts terminate the child and release the caller's lease. Static serving permits only indexed regular files under the declared root and rejects links and path traversal. The app gateway must hold process leases through response streams and WebSocket lifetimes.

Child environments receive provisioned app variables and PATH, not the operator's entire environment. Launch arguments are never evaluated by a shell. Logs append to `logs/<app>/package.log`; past 10 MiB (checked at each start and hourly) it is kept as `package.log.1` and started over. The install journal keeps every installing, installed and retired operation and those a change names, and the newest 200 failed or removed ones. Linux uses `setsid` when available to stop the process group; on other hosts or without setsid only the direct process is terminated, matching the current runtime runner limitation. Packaged processes must terminate their own child work on SIGTERM. A forced stop follows a 10-second grace period. Dynamic loopback port selection is checked by startup health; a bind race surfaces as startup failure rather than granting a permanent port from the package.

## Connected Space API

The package connection protocol is separate from legacy `SPACE_PEER_*` snapshots and `SPACE_HUB_TOKEN`. Existing credentials do not silently acquire package access, and a connection does not inherit a hub token's: what it may do through the peer API is its own [scopes](#peer-scopes). Operator-only routes create and change connections (`/api/panel/connections/*` mirrors them for the panel):

- `GET /api/connections`: this Space UUID and sanitized connection state; each row carries what this Space grants (`apps`, `scopes`, `fullTrust`, `sameApp`), its `alias`, the `remoteName` the other Space last gave itself and, when the other Space is known, `peer`: `{ name, state, reason?, granted }`, whether it shows here as a peer (`state: "peer"`) or why not (`no-panel`, `shadowed`, `reserved`, `invalid-name`), and what it grants this Space (`granted: { scopes, fullTrust }`, from its catalogue).
- `POST /api/connections`: `{ remoteSpaceId, direction, apps?, scopes?, fullTrust?, sameApp?, alias? }` for incoming connections, plus `{ url, tokenEnv, headersEnv?, fallback? }` for outgoing connections. `fallback` is a second endpoint, an HTTPS origin, dialed when `url` fails to connect ([mesh.md](mesh.md#connections-over-the-mesh)); the same token and headers go to either. `headersEnv` names a host environment variable holding `Name: value; Name: value`, headers the dialing Space adds to its WebSocket upgrade for an access layer in front of the other Space (Cloudflare Access's `CF-Access-Client-Id` and `-Secret`); they cannot replace the channel's own (`authorization`, `x-space-id`, the protocol header).
- `PATCH /api/connections/:id`: `{ apps?, scopes?, fullTrust?, sameApp?, alias?, fallback?, enabled? }` (`fallback` on an outgoing connection only, `null` clears it); apps always refer to applications owned by this machine, scopes to this machine's peer API, `sameApp` (a boolean, off by default) to whether the other Space's copies of this machine's apps that declare `counterparts` may reach them with a [service token](cross-machine.md#service-tokens) without a grant. Turning it off keeps the channel and drops the tokens it allowed. Every field is checked strictly: an unknown field, an unknown or repeated scope, a `fullTrust` that is not a boolean, or an `alias` that is not a peer name (lowercase letters, digits, `.`, `_`, `-`, at most 64) or `null` is a 400 and changes nothing.
- `DELETE /api/connections/:id`: close the connection's work and delete it with its grants and incoming credential. A connection's endpoint (its fallback can), credential name and remote identity cannot be edited: remove it and create it again. `PATCH` with `enabled: false` disconnects and keeps it.
- `POST /api/connections/:id/rotate`: issue a new incoming token, returned once.

First create an incoming connection on the Hub bound to the peer UUID, selecting which Hub app IDs it may use. The token is returned only on creation/rotation and stored as a hash. Put that token in the peer workspace environment, then create an outgoing connection there naming the Hub UUID, HTTPS origin and the token's environment-variable name. Plain HTTP is accepted only for a loopback endpoint, or for a host the local mesh client reports as another node of the private network (its tailnet address or full MagicDNS name, never an address range): WireGuard already encrypts and authenticates that path. The mesh rule is checked when the connection is created and again before every dial; a plain-HTTP endpoint the client does not report at that moment is not dialed, and the connection's state says so until the next retry finds it ([mesh.md](mesh.md#connections-over-the-mesh)). `GET /api/connections` marks a connection whose endpoint is a mesh node with `mesh: { node, path? }`, `path` being `direct`, `relay` or `idle` as the client reports it. An outgoing connection may also carry a `fallback`, an HTTPS origin dialed after the endpoint fails to connect; while its channel is up, the row says which one it is on (`via: "endpoint"` or `"fallback"`), and a channel on its fallback has no `mesh`. Outgoing connection credentials are never copied into connection catalogue responses or uploaded grant definitions. The server environment must contain the credential before it connects. One other path creates an outgoing connection: a hub that reaches this Space over the legacy peer channel may ask for one back to itself with `POST /api/peer/connections/adopt`, behind this Space's `SPACE_HUB_TOKEN` and never over a connection; it grants that hub full trust, writes the token into this Space's `.env` and running environment, and touches no other connection. That is `space peer migrate` ([peers.md](peers.md#moving-a-legacy-peer)).

The peer opens an authenticated WebSocket to `/api/connections/channel`; the Hub verifies the token and peer UUID, and the peer verifies the Hub UUID in the protocol handshake. The single connection carries requests in both directions, so authorized Hub access requires no inbound peer port. The peer dials again whenever it has no channel: a handshake that has not said `hello` within 10 seconds is dropped, and an open channel is pinged every 15 seconds and dropped once nothing has come back on it for 45, so a hub restarted behind a proxy that kept the peer's leg open, or a sleep, ends in a new dial rather than a channel that shows down for good. The Hub watches its side the same way: every 15 seconds it checks that something came in on the channel (a frame, the peer's heartbeat ping, or the pong to its own 25-second ping), and drops a channel quiet for 45 seconds. A peer that sleeps or loses its network sends no close, and behind a tunnel the Hub's leg of the socket stays open; without this the connection showed `up` until Bun's idle cut, minutes later.

What a caller sees when the other Space cannot be reached over its connection, on either side (`OFFLINE` in `links.ts`):

- A request over a connection that is down fails at once with `remote Space is offline; last heard <ISO time>`, or plain `remote Space is offline` when this Space has not heard from the other since it started. Match the prefix `remote Space is offline`: the text after it may grow.
- A request waiting on a channel when it is dropped for silence fails then with the same text, not at its own deadline.
- A request that gives up (its caller's signal, or the response deadline) on a channel that has heard nothing for 30 seconds (two heartbeats), before the 45 seconds that drop it, fails with the same text instead of `request aborted` or `remote response timed out`. Those two remain the errors of a live channel whose answer is slow.
- `GET /api/connections` carries `lastHeard` (ISO) per connection once this Space heard from the other, and a channel dropped for silence has `error: "remote Space stopped answering"`. `space connection ls` shows it as `down: remote Space stopped answering (last heard <ISO time>)`.
- Each channel up and down is one line in the Space's log: `[connections] <id> up (incoming|endpoint|fallback)`, `[connections] <id> down: <why>`.

So a sleeping peer reads, on the connection road, as `remote Space is offline` where the legacy URL road reads `tunnel not connected (Cloudflare 1033)` ([peers.md](peers.md#failure-and-staleness)). Both sides default to an empty local application grant. To allow Hub access, the peer sets its outgoing connection's `apps` list. Grants do not transit through the Hub to other peers, and application use never authorizes installation, a shell, or operator APIs.

A change of the app list keeps the channel. Adding an app closes nothing. Removing one cancels only the streams the other side opened for that app (requests, response bodies and sockets): the owning side aborts their handlers, tells the other side, and drops any frame that still arrives for them; every new request is checked against the grant as it arrives, so one for the removed app is refused with 403 from that moment. Disabling, removing and rotating still close the whole channel and every stream on it before reconnecting. The granting side knows the new list at once; the other Space's list of shared apps (its tiles, and the hub's app proxy below) follows on its next catalogue round, at most 30 seconds later, and until then a request it sends for the removed app is refused.

A grant also covers the app's `/api/` through the hub's app proxy: the app of the **same name** on the granted Space may read it with its own `SPACE_APP_TOKEN` over `GET /api/peers/<space>/apps/<app>/proxy/api/*` (and a WebSocket on that path), as the owner may. Granting `ai-usage` to a connection therefore lets the other Space's `ai-usage` pull this one's `/api/export`, not only lets its owner open the page. No other app's token reaches it, and none of the caller's credentials travel (details in [peers.md](peers.md#an-apps-own-api)).

### Direct open

Proxied over the channel, a page is slow on a far link: every request costs at least two round trips (the request through the opening Space and the channel, the answer back), and a stream moves at most 16 chunks of 32 KiB (512 KiB) per round trip, so over 300 ms a page of many assets takes seconds. When the owning Space's gateway is publicly reachable (it runs with `SPACE_PACKAGE_BASE_URL`), the Space opening a shared package's page asks it for a ticket instead and sends the browser there: page, assets, API calls and sockets then go from the browser to the owner, never through the channel or the opening Space.

- The opening Space sends one `open` operation (`{ operation: "open", app, path }`) before anything else, with a 5-second limit. The owner checks it as any app operation (enabled connection, the app on the grant, a locally owned app), then answers `{ url }`: a 30-second ticket on its own origin of that app, the one its own panel opens (`<app>-<16 hex>.<SPACE_PACKAGE_BASE_URL host>`). Only the ticket crosses the channel.
- The opening Space follows the URL only when it is `https:`, carries no credentials, has exactly the ticket path with only a `ticket` parameter, and its host's first label is the origin label of that app of that Space, which it computes itself. Any other answer, a refusal, a timeout or an error falls back to the proxied open above; only an offline Space fails the open as before.
- The ticket, and the 12-hour session it becomes, are bound to the connection. Every request and socket upgrade of that session checks the connection's grant again; without it the session is dropped and answers 401. Taking the app off the grant, disabling, removing or rotating the connection ends the session's in-flight requests and sockets at once and drops its tickets and sessions, as on the channel (on Bun 1.3.0, not the part of a response body `Bun.serve` already took from the gateway: see [Application entry gateway](#application-entry-gateway)). The session gets what the channel would give, no more: `/_space/usage.js`, the usage beat, `/_space/feedback*` and `/_space/assistant*` are 404 for it (another Space's operator does not record usage, file Fix-this feedback or run this Space's agents here), `/_space/ui.css` is served. The owner's own operator keeps a separate session on the same origin.
- An owner without a public gateway answers 404 `direct open not available`; one of an older version does not know the operation and answers 403 `operation not allowed`. Either way the opening Space proxies and does not ask that connection again for 5 minutes. A refusal of one app (`application access denied`, `application not found`, `application has no page`) is not remembered. An older opening Space never sends the operation, so `CHANNEL_PROTOCOL` is unchanged and the two versions work together. Spec-1 apps are not opened directly: only their `/api/` is shared.
- **A viewer at the owner's machine.** When the panel found that the browser runs on the machine of the app's Space ([router.md](router.md#the-direct-origin)), the tile opens `/_space/connections/<id>/apps/<app>?local=1` (and a Space's own package `/_space/apps/<app>?local=1`). The opening Space then sends `{ operation: "open", app, path, local: true }` first, and the owner issues the ticket on its direct origin, `https://<app>-<16 hex>.<SPACE_DIRECT_DOMAIN>:<SPACE_DIRECT_PORT>`, when it has one (`SPACE_PACKAGE_PORT` and the direct origin on; the router sends the domain's other names to the gateway), else on its public one as above. The same checks apply to the answer (the label is the first one either way), the cookie is `Secure`, the session rules are the same, and the direct origin has sessions of its own. An owner of an older version refuses the unknown `local` key: the opening Space asks again without it and does not send `local` to that connection for 5 minutes.
- **A viewer on the mesh.** When the panel found that the browser reaches the app's Space over the mesh ([router.md](router.md#the-mesh-origin)), the tile opens `/_space/connections/<id>/apps/<app>?mesh=1` (and a Space's own package `/_space/apps/<app>?mesh=1`). The opening Space then sends `{ operation: "open", app, path, road: "mesh" }` first, and the owner issues the ticket on its mesh origin, `https://<app>-<16 hex>.<SPACE_MESH_DOMAIN>:<SPACE_MESH_PORT>`, while its mesh site is up, else on its public one, else answers 404 `direct open not available` and the plain open follows. Only `road: "mesh"` means anything; another value is ignored (the public origin), as a `local` other than `true` is. `local` wins when both are sent. The same checks apply to the answer, the cookie is `Secure`, and the mesh origin has sessions of its own. An owner of an older version refuses the unknown `road` key, with an error answer or by failing the whole request: the opening Space asks again without it and does not send `road` to that connection for 5 minutes (the same holds for `local`). An owner skipped for the plain open is still asked for the mesh road: one with a mesh origin and no public gateway refuses only the plain open. A connection reset asks again at once.
- The browser must reach the owner's gateway: its wildcard (`*.<SPACE_PACKAGE_BASE_URL host>`) routed to `SPACE_PACKAGE_PORT` preserving Host, for example the router's `SPACE_ROUTER_FALLBACK` pointing at that port ([router.md](router.md)) or a wildcard rule of its own, behind the access layer the owner's operator uses for its other hostnames. A browser that cannot pass that layer gets its refusal, not the app; turning direct open off means leaving `SPACE_PACKAGE_BASE_URL` unset on the owner.

### Channel limits

The channel carries body chunks of at most 32 KiB as binary frames with consumption credit (a window of up to 16 chunks per stream, given by its reader), bounded metadata frames and a 30-second response-header deadline by default; a caller whose work takes longer says so for its request (a peer request, which may be a model call, an uninstall or a bus call, waits up to 15 minutes for its answer to start, under the caller's own shorter limit; a socket waits 15 seconds to open). Response bodies stream until completion or cancellation; a physical disconnect aborts all active requests, and a channel dropped for silence fails them with `remote Space is offline` (above). Incoming sockets use the existing 25-second server ping and the 45-second silence watch. Outgoing connections retry while enabled, every 5 seconds while they have no channel.

Each side counts the streams it **opens** and the streams it **accepts** separately, and bounds the body chunks its readers let in (`STREAM_LIMITS` in `channel.ts`):

| Limit | Value | Why |
| --- | --- | --- |
| Streams this side opens | 128 | Leaves room for what stays open for hours (a chat turn's SSE, an agent's watch stream, each open terminal or app socket: a panel on three devices keeps a few dozen) next to bursts of short requests (a catalogue round, icons, a model call). |
| Streams this side accepts | 128 | The same, for what the other side asks; a busy hub cannot use up the streams the peer needs for its own requests, and the reverse. |
| Streams of one consumer, per direction | 32 | A consumer is one app (`app:<name>`), one app's requests under [service tokens](cross-machine.md#service-tokens) (`service:<name>`) or one peer scope (`scope:agents`, `scope:terminal`, ...). A runaway app or a dozen forgotten chat tabs cannot take the channel: four consumers at their cap still leave half of it to everyone else. A catalogue round belongs to no consumer and counts only in the totals. |
| Window of one stream | 16 chunks (512 KiB) | How many chunks a stream's reader lets be granted and not yet read: in flight, or arrived and waiting for its consumer. A stream moves up to 16 chunks per round trip, so at most about 1.6 MiB/s over 300 ms where one chunk per round trip gave about 100 KiB/s. |
| Pool of one side's readers | 64 chunks (2 MiB) | Every stream may always hold one credit; the credits beyond the first come from this pool, shared by every stream the side reads, and go back as chunks are read or when the stream ends, is cancelled or fails. A side reads the answers of the streams it opened and the requests of the streams it accepted, up to 256 together, so the body bytes in flight toward it are at most 256 × 32 KiB + 2 MiB = 10 MiB, under the 12 MiB a socket may hold unsent before the channel closes (`SOCKET_BUFFER_LIMIT` in `links.ts`), itself under Bun's 16 MiB default backpressure limit. |
| A reply nobody reads | 120 s | A chunk ready on the answering side whose reader gives no credit for that long cancels the stream on both sides. A quiet stream (an SSE between events, an idle terminal) waits for data, not for credit, and is never cut by it; only a reader that stopped with data waiting is. |

A reader gives no credit until its consumer first reads the body, so an answer nobody reads gets no data. After that it grants up to its window (less when the pool is short; a stream left only its own credit moves one chunk per round trip, as before version 3) and grants again, in one `credit` frame with a count, once at least half of it has been read. A writer sends one chunk per credit it holds and waits only when it holds none.

A request over a limit is refused on its own stream: `503` with `{ ok: false, error }` and the reason in the `x-space-channel-refused` header, answered at once when this side's budget is full and by the other side when its is. The channel and every other stream stay up. An answer the caller does not want is cancelled, not left unread (a refused catalogue round lets its body go at once), so it does not hold a slot.

### Protocol version

The frame protocol is versioned (`CHANNEL_PROTOCOL`, now 3). Version 2 brought the separate budgets, the per-stream refusal and the [peer operation](#the-peer-operation). Version 3 brought the window: a `credit` frame carries a count `n` (`{ kind: "credit", id, n }`), and body chunks travel as binary WebSocket messages instead of base64 in JSON text: byte 0 is `0x01` (data), byte 1 the stream id's prefix (`a` or `b`), bytes 2 to 17 the 16 bytes of the id's UUID, then 1 to 32768 payload bytes. Every other frame (`hello`, `open`, `response`, `end`, `credit`, `cancel`) is still JSON text of at most 64 KiB. Credit past the window, a credit without a valid count, data with no credit given, and a binary frame too short, too long or of an unknown kind close the channel. The dialing Space names its version in the `x-space-channel-protocol` header of the upgrade and the accepting Space in its `hello`. Both must be the same; there is no negotiation, because all of an owner's machines are upgraded together. An accepting Space of version 3 answers a dialer of another version `426` with `the connecting Space speaks channel protocol 2, this one 3: upgrade both Spaces to the same ai-space version` (or, for version 1, which sends no header, `the connecting Space runs an older ai-space (channel protocol 1, this one 3): upgrade it`), and shows the same text on that connection in `GET /api/connections`. A dialer of version 3 that reads another version in the `hello` closes the socket and shows `remote Space speaks channel protocol 2, this one 3: upgrade both Spaces to the same ai-space version`. A dialer of an older version refused with 426 shows its own connection failure; upgrading it is the fix.

### Peer scopes

Like an app grant, a scope is granted by the Space that serves: it says what **this** Space lets the other one do through this one's `/api/peer/*` routes, whichever side dialed. A connection grants none by default.

| Scope | What it allows |
| --- | --- |
| `panel` | The snapshot (apps, services, widgets, agents, capabilities, model info, agent CLIs), app icons and colours, agent avatars, widget embeds: what a hub's lists show, nothing that runs. With it this Space appears on the other one as a peer ([peers.md](peers.md#adding-a-peer)). |
| `agents` | Chat turns, runs (list, events, stop, steer, approvals), sessions, watch streams, chat cards (state and action), and where a Developer's chat works: the Develop projects, folder names to choose or make one in, a new session. |
| `events` | The event mirror and bus calls into this Space's apps (`x-space-caller` names the caller). |
| `model` | Answers and pictures from the runtimes `SPACE_PEER_MODEL` offers, cancelling them, the model ledger (usage and calls), the app-model list. |
| `tasks` | Scheduled tasks, their runs, the models a task can run on, a task's model. |
| `terminal` | The terminal's info, sessions and their sockets, when `SPACE_TERMINAL_ENABLED` is on here. |
| `desktop` | The desktop's info, sessions and their sockets (the screen and its input), when `SPACE_DESKTOP_ENABLED` is on here ([desktop.md](desktop.md)). |
| `browser` | The pages agents work in: the list, and seeing and touching one as the person, when `SPACE_BROWSER_ENABLED` is on here ([browser.md](browser.md#across-machines)). Not what an agent does with a page. |
| `apps` | The every-app API proxy: GET on any spec-1 app's `/api/` and its sockets. (Sharing one app is what an app grant is for.) |
| `memory` | The workspace memory's facts: list them with their hashes, read one, write or delete one while unchanged since read; never `local/`, never the generated index. What the hub's memory sync needs ([app-spec.md](app-spec.md#memory-on-several-machines)). |
| `pages` | W-Pages, read only: the list of pages, their versions, comments and files, secret-link pages included ([pages.md](pages.md#pages-on-other-machines)). |
| `manage` | What changes this Space: uninstalling an app, an app's model override, the feedback settings and rows, a feedback fix (which runs the Fix Engineer and deploys here). |

Every `/api/peer/*` route is mapped to exactly one scope in one table, `PEER_ROUTES` in `src/space/peers/scopes.ts`; `scopes.test.ts` walks the routes `serve.ts` serves against it, and a route that is not in the table is refused over a connection even with full trust. The table is the authority; the list above summarizes it.

**Full trust** (`fullTrust: true`) grants every scope, those a later version adds included: the equivalent of a hub holding this Space's `SPACE_HUB_TOKEN`. It is stored apart from the ticked scopes, so "every current scope ticked" stays exactly those scopes after an upgrade adds one, and turning full trust off leaves the ticked ones. It lets the other Space use this machine's agents, models and terminal and change its apps; grant it only to a machine the same owner controls.

What applied over HTTPS applies on top of the scopes: a route the peer does not serve is 404 (no terminal routes unless `SPACE_TERMINAL_ENABLED`, no desktop routes unless `SPACE_DESKTOP_ENABLED`, no browser routes unless `SPACE_BROWSER_ENABLED`, no model run or image unless `SPACE_PEER_MODEL` names a runtime), installed packages stay out of every peer route (a connection shares a package by its app grant), and the hub's own rules (`SPACE_AGENT_CALLERS`, its hidden apps, its same-origin checks) are the hub's.

A change of scopes keeps the channel, as a change of apps does. Adding a scope closes nothing. Removing one, or turning full trust off, cancels only the streams the other side opened under a scope no longer granted (an agent chat's SSE under `agents`, a terminal socket under `terminal`), and every new request is checked as it arrives. Disabling, removing and rotating close everything.

### The peer operation

A `peer` operation on the channel is one request into this Space's own `/api/peer/*` handlers, the ones `createPeerServeHandlers` builds and the HTTPS routes put behind `SPACE_HUB_TOKEN` (`src/space/peers/connection-serve.ts`):

```
{ operation: "peer", method, path: "/api/peer/...?query", headers: [[name, value]], socket?: true }
```

The path must be an `/api/peer/` path as written (no dot segments, no encoded dots or slashes in a parameter); its route is looked up in the scope table and refused with 403 when it is not there or its scope is not granted to this connection. Nothing outside `/api/peer/*` is reachable: not the operator API, not the connection routes, nothing on another connection. Of the request's headers only those the routes read pass (`accept`, `content-type`, `x-space-caller`, `x-terminal-passphrase`, `x-desktop-passphrase`, `last-event-id`, `sec-websocket-protocol`, `user-agent`); no credential or cookie of the hub's caller is ever sent. Of the answer's headers only the content type, caching, `content-disposition`, a chat's `x-run-id` and `x-conversation-id`, a call's `x-space-call-*`, an embed's sandbox headers and a socket's protocol come back, never a cookie. With `socket: true` the route's WebSocket handler (the terminal's, the desktop's, an app socket through the proxy) runs against a socket made of the stream's frames, the same framing as an app socket.

A Space's catalogue answer carries, next to its apps, what it grants through this operation (`peer: { scopes, fullTrust }`), so the other Space knows whether to show it as a peer. Each app that declares `counterparts` and was installed from a verified signature carries `counterparts: { protocol, publisher }`, and with the connection's same-app switch on the apps open to their copies that are not granted come apart, in a top-level `counterparts: [{ app, version, protocol, publisher }]`, never as tiles ([cross-machine.md](cross-machine.md#apps-that-find-themselves)).

### Service tokens

Two more operations travel on the channel for [service tokens](cross-machine.md#service-tokens): `{ operation: "service", app, caller, protocol?, publisher? }`, answered `{ token, expiresAt }` or a refusal, and a `fetch` or `socket` operation with a `service: <token>` key, checked against the token rather than the app grant and limited to the app's `counterparts.paths`. An older Space refuses the new keys, and the asking Space says the other one does not support service tokens; the protocol version is unchanged.

### Source apps over a connection

A connection can also share a spec-1 (git-deployed) app that has a `service.port`. The catalogue lists those apps next to the installed packages, with `page: false` and an empty `version`; a grant names one like a package, and nothing is shared until an operator grants it. On the owning side a granted request goes to `http://127.0.0.1:<service.port>` with the packages' header filtering, redirect rewriting, method rules and WebSocket handling, but no lease and no activation: the service runs on its own (or under the supervisor), and a stopped one answers 502.

Only the app's `/api/` paths are served, whatever the other side asks; any other path is 404. The page is not shared because a spec-1 page is built for its own address (`url:` in the manifest, usually a hostname the router or the operator's proxy gives it): it may call the Space API at `SPACE_API_URL`, rely on the router's `/_space/*` paths, use absolute links to its host, or set cookies for it, none of which holds on the gateway's isolated origin. A spec-1 app with a page others should open belongs on the Space's own ingress, or migrated to a package ([package-migration.md](package-migration.md)). The legacy peer routes keep exposing spec-1 apps as before and keep excluding packages.

## Application entry gateway

Set `SPACE_PACKAGE_PORT=8702` to enable the separate loopback app server; `init` writes one into a new workspace's `.env` ([install.md](install.md#a-new-workspace)), and a workspace without it answers 503 for every packaged app. Keep this port stable: changing an origin changes its browser storage. Operator-only `POST /api/packages/open` takes `{ app, spaceId, connectionId?, road? }` and returns a short-lived, single-use browser entry URL. `road: "mesh"` means what the panel routes' `?mesh=1` does ([a viewer on the mesh](#direct-open)): a local app opens on the mesh origin while there is one, and a connection's owner is asked for its mesh origin first; any other `road` is a 400 (`space app open APP --mesh`). Local entries use installation-specific `*.localhost` origins named after the app: `<app>-<16 hex digits>.localhost`, for example `ai-todo-23b413959cf23b0a.localhost:8702`; the digits come from the Space and app ids, so the same app of two Spaces never shares an origin. They require neither Caddy nor public DNS; the browser and Space must be on the same machine. A viewer at this machine (a person's client, by its browser session or a desktop or phone client's device credential, calling from loopback with no forwarding header; never the CLI, an app or an agent run, [router.md](router.md#a-viewer-at-this-machine)) always gets this loopback entry for a local app, from `/_space/apps/<app>` and from `POST /api/packages/open`, even when the gateway also has a public origin; `SPACE_LOCAL_OPEN=off` turns that off. App traffic cannot reach the panel's operator routes on this server.

The panel entries (`/_space/apps/<app>`, `/_space/connections/<id>/apps/<app>`) read `path` (the page to open, `/` by default), `local=1` and `mesh=1` ([direct open](#direct-open)), and the panel's hints `lang` and `accent`: `GET /api/apps` lists a package's entry as `…?lang={lang}&accent={accent}`, the panel fills both, and the entry appends each to `path`'s query when its value is a short language tag (`zh`, `en`, `pt-BR`) or a `<light>.<dark>` accent ([ui-kit.md](ui-kit.md#accent)) and `path` does not set it already. The ticket keeps that path, and the ticket page sends the browser to it, so the app's page sees `?lang=zh` on every origin and, over a connection, on the owner's ([i18n.md](i18n.md#apps)). No other query parameter of the entry reaches the app.

For a browser accessing the Seoul server from elsewhere, set `SPACE_PACKAGE_BASE_URL=https://apps.example.com` and route `*.apps.example.com` through wildcard DNS, TLS and ingress to the gateway's loopback port, preserving Host. Caddy can provide that edge, as can an existing TLS proxy/tunnel. Use a dedicated app domain, separate from the operator panel and its cookies. The gateway keeps its loopback origin beside it: a viewer at the machine opens a local app on `*.localhost`, everyone else on the public origin, and each origin has its own sessions (its own storage too, so a page's localStorage differs between the two). Installing a package does not open a public port or create DNS/TLS configuration. A peer with its own Space can instead open Hub apps through its local gateway over its authenticated outbound channel. The same setting makes this Space's shared apps open [directly](#direct-open) on a connected Space: that Space's operator then reaches these origins from their browser, so they must pass the access layer in front of them.

The entry ticket lasts 30 seconds and creates a host-only, HttpOnly, SameSite=Strict session lasting 12 hours (Secure on HTTPS). Tickets and sessions remain only in host memory and expire on restart. So do the origins the gateway knows, which a ticket adds: after a restart a request on a name shaped like one of the gateway's app origins (`<app>-<16 hex>.` under its loopback, public, direct or mesh base) answers 401 `Open this application from Space`, as an expired session does, whether or not such an app exists; any other name answers 404 `Unknown application origin`. The gateway forwards app cookies and authorization headers, never its own session cookie or the operator credential. Server-set cookie Domain attributes are removed; installation-specific origins isolate browser storage. Origin checks protect writes and WebSocket upgrades. Installed same-user application code remains trusted code, not OS-sandboxed code.

The gateway proxies arbitrary local app paths, standard API methods, uploads, redirects, multiple cookies, range headers and streaming responses. Process leases remain held until response completion or cancellation. A response body is read from the app only as the client's side asks for it, no chunk ahead; an abort (the client going away, a revocation, a disabled, removed or rotated connection, the gateway closing) ends a body in flight at once, chunks the gateway's fetch already holds included, and cancels the read from the app. The pinned runtime, Bun 1.4.5 (`.bun-version`), pauses its reads on a congested connection. A Space still on Bun 1.3.0 gets no backpressure in `fetch` response bodies nor in `Bun.serve`'s request and response bodies: there a slow client makes the Space hold up to a whole body in memory, and what `Bun.serve` already took keeps going to the client after the body ends. For a session opened over a connection, an abort while the gateway is still reading from the app also drops the client's connection, which Bun does at its next idle check, within about 5 seconds; once the gateway has read the whole body, Bun 1.3.0 gives it no way to stop the rest, which runs to its end. WebSocket text/binary frames and the selected subprotocol travel through the same peer-initiated channel; each message is limited to 1 MiB with bounded queues. Disconnects close active requests and sockets; a grant revocation closes those of the revoked app. Absolute redirects pointing to the app's loopback origin become relative; redirects to external sites remain external. Applications should use relative asset/API URLs and must not publish hardcoded loopback ports.

### In a frame

The new shell shows a package's page in a frame: as a page, in the right pane and on a dashboard. It opens the same panel entries with `frame=1`, which makes a session of another kind. The ordinary one stays as described above: its ticket's page refuses every frame, and its cookie is `SameSite=Strict`.

**Who gets one.** The entry answers `frame=1` only to a frame of the panel's own page (`Sec-Fetch-Site: same-origin` and `Sec-Fetch-Dest: iframe`); a tab, another site and an app's page get 403. The panel's origin, https or http on this machine, goes into the ticket as its one embedder. Over a [direct open](#direct-open) it travels to the owner as `frame`. An older owner ignores that key and issues an ordinary ticket, which no frame shows; the shell then offers a tab. A framed ticket opens nothing but a frame, and works once like any other.

**What it may do.** Inside the frame the app has what it has in a tab: its pages, requests, uploads, event streams and WebSockets, under the same origin checks and the same grant. The differences:

| | Ordinary session | Framed session |
| --- | --- | --- |
| Cookie | `__space_package_session`, `SameSite=Strict` | `__Host-space-package-frame-<embedder>`, one per panel origin: `Strict` when the panel and the app are on one site, else `SameSite=None; Partitioned`, which exists only under that panel's site; always `Secure` and `HttpOnly` |
| Counts for | any request of the app's origin and an address opened in a tab | requests the app's own page starts, and a frame's page; not an address typed or linked in a tab |
| Framing | the ticket's page refuses it; the app's pages carry the app's own policy | every answer carries `frame-ancestors 'self' <panel origin>`; the app's own `X-Frame-Options` and `frame-ancestors` are taken out, the rest of its policy stays |
| Term | 12 hours | 12 hours, renewed while the shell is open |

The shell's frame is sandboxed: the app cannot send the panel elsewhere or read it. It is lent the clipboard (writing) and full screen, not the camera or location, since a manifest has no word for them. The microphone is lent to an app the person allowed, once it asks ([app-spec.md](app-spec.md#the-microphone)): the app's frame stays without it, and the shell opens the gateway's own page on the app's origin in a second, unseen frame that has it, through which the app's page listens. The frame goes, and the sound with it, when the person takes the word back, the page is left or another opens in its place.

**When it ends.** The gateway's own pages tell the shell, by a message to the panel's exact origin, whether the browser kept the cookie and when a session is over (`src/space/packages/frame-protocol.ts`); the app takes no part. A page that meets a 401 is opened again where it was, at most three times a minute. After a Server restart, and every six hours, the shell renews the session in an unseen frame, so the page and what is typed in it stay. An event stream met by an ended session is closed and not refused, so the browser opens it again; a WebSocket is the app's to reopen. Where the cookie is not kept, or nothing answers in 20 seconds, the shell shows Reload and Open.

**Limits.** These hold where the panel and the app are on different sites, as on loopback; one domain has none of the first three:

- Chrome sends a partitioned cookie neither with `<a download href="…">` nor to a page of the app opened in a new tab: both get the 401. A `blob:` download and an answer with `Content-Disposition: attachment` work.
- The frame's localStorage is not the tab's.
- A cookie the app sets itself is kept only with `SameSite=None; Secure; Partitioned`.
- Everywhere, an access layer whose sign-in page refuses frames has to be passed in a tab first.

Open in a new tab, in the app's head, is the way around each.

## Installed tasks and agents

Receipt-verified packages now register with the local scheduler and app/agent registry at boot, install and explicit sync. Raw spec-2 source directories still cannot enter through the legacy manifest loader. Repeated sync retains task IDs, run history and operator overrides; tasks removed from a manifest, or belonging to a paused app, become orphaned instead of being duplicated. Cron declarations require an explicit IANA timezone. The scheduler applies its existing missed-run, concurrency, timeout and retry rules.

A package HTTP task uses a local absolute path, for example `run: { http: { url: /jobs/refresh } }`. The host acquires the app process, resolves its current private port and holds the lease through the response. Explicit HTTPS task URLs are external dependencies; fixed loopback HTTP URLs are rejected. Commands and agent tasks hold the installed code without starting the web process, so task-only apps need no service. Agent prompts and working directories resolve inside the actual installation; interactive turns retain their lease after a browser disconnects. Agent runtimes and online model credentials remain host configuration and do not make an AI-dependent feature offline.

Shared skills are linked after installation using the existing workspace skill discovery. Storage, notifications, task-trigger event subscriptions and backup tasks use the existing host services. Local checks, item widget feeds and bus HTTP providers acquire the package's dynamic service through the gateway. Deep links open the isolated application origin. Embedded iframe widgets are rejected; the shell's [frame](#in-a-frame) is for whole pages. An app grant does not expose agents; chatting with a connected Space's agents is the `agents` [scope](#peer-scopes), and covers that Space's own agents only (installed packages stay out of the peer routes).

The catalogue answer carries the sharing Space's UUID, its `SPACE_NAME` and the granted apps. A Space keeps the last catalogue of each enabled connection in memory, refreshed every 30 seconds and about 6 seconds after one of its connections is made, enabled, disabled, rotated or removed (a change of its own grants changes nothing it lists), and lists every shared app that has a page in `GET /api/apps` next to its own, and with `?all=1` the page-less ones too (spec-1 apps among them): `id` is `<space name>/<app>` (the first eight characters of the UUID when the other side sends no name), `peer` is that name, `connection` the connection ID and `url` the connection entry route. A catalogue entry carries the title and description translations of the manifest as `i18n`, so the panel shows and finds a shared app by its name in the person's language (an older Space sends none: only the untranslated `title` shows). It carries a text icon as `icon`, or `iconFile: true` when the manifest icon is an SVG, PNG or WebP file of the package; the `icon` operation on the channel returns that file for a granted app (at most 512 KiB), the using Space fetches it once per version and serves it from `GET /api/panel/shared-apps/:connection/:app/icon` with the headers of an uploaded pack icon. An answer whose UUID differs from the connection's is ignored. While a Space does not answer, its apps stay listed with `stale: true`; disabling or removing the connection drops them. A local app or legacy peer app with the same `id` wins. Such an entry can be reordered and hidden like any tile but not uninstalled here.

Remote catalogues do not create local scheduled tasks or agent registrations. Legacy peer snapshot, event, agent and app routes exclude package installations; old Hub credentials do not gain package access when a package joins the local registry. Package removal is refused by the legacy app-uninstall route and must use the package lifecycle workflow.

## Upgrades, rollback and removal

Upload to `POST /api/packages` with `X-Space-Upgrade: true` to replace an installed app. Publisher trust and complete artifact validation still apply. Each mutation accepts a UUID `Idempotency-Key`; query `GET /api/packages/changes` after an uncertain response. Changes have `pending`, `done` or `failed` state and UTC ISO timestamps. Keep the same key when retrying the same request.

An upgrade installs into a private staging workspace, then takes an exclusive runtime suspension. Active HTTP/WS requests, scheduled runs and agent turns refuse the change rather than being killed. New work cannot acquire a lease during replacement. The previous program tree moves to `run/package-changes/<change-id>/previous`; the new tree takes its stable `apps/<app>` path. Registration, task overrides and browser origin remain associated with the same installation identity. After activation the host starts a process application once and waits for its health path, on-demand ones included, before the change is recorded as done; the on-demand process then stops after its idle interval. A failed activation or startup restores the previous code and registers it again. At restart, a pending mutation restores receipt-verified previous code before any package starts. Unknown or altered trees leave that application's recovery blocked for inspection: its change stays pending, the application is not activated and accepts no further change, the reason is logged at boot, and the rest of the Space starts. They are never overwritten speculatively.

`POST /api/packages/apps/:app/rollback` takes `{ operationId }`, naming a retained installation from `GET /api/packages`. `DELETE /api/packages/apps/:app` stops and unregisters an unused app and retains its program tree. The old panel-uninstall route cannot bypass this workflow. Both operations require operator authorization. Data directories, provisioned databases, secrets and configuration are retained; there is no implicit data purge. Retained versions currently require deliberate operator cleanup after backup, with no automatic retention pruning.

These are **code** rollbacks. App startup may perform its own database migrations or make external writes; switching program files back cannot reverse those changes. Publishers must keep data backward-compatible within versions intended for rollback, and operators must take a verified application backup before an incompatible migration. Arbitrary migration scripts and automatic database restore are not part of this version. Directory syncs protect the main rename boundaries, but this is not a claim of transactional rollback of every filesystem/database or sudden-power-loss scenario. Cross-filesystem staging is unsupported: workspace apps and run directories must share a filesystem.

### The owner's control of a process

A process app is a child of the Space: the Space starts it, restarts it after a crash (with a growing delay, 30 seconds at most) and stops it when the Space itself stops, so no app leaves a service of its own in the operating system. The manifest's `launch.mode` is the app's default; the owner of a Space may choose otherwise, per app, and the choice is local to that Space (table `package_runtime`), survives upgrades and rollbacks of the app and is forgotten when the app is removed:

- **Mode.** `on-demand` starts the process at its first use and stops it after `idleTimeoutMs` without one; `background` keeps it running; `standalone` hands it to the operating system ([below](#running-on-its-own)). `default` returns to the manifest's.
- **Stop, start, restart.** A stop ends the process, cuts the requests in flight and holds: visitors and scheduled tasks get `<app> is stopped`, and nothing starts it, also after the Space restarts, until a start or restart. An upgrade of a stopped app still starts the new version once to check its health, then stops it again.

`POST /api/packages/apps/:app/runtime` (operator; the panel's copy is `/api/panel/packages/apps/:app/runtime`) takes `{ action: "start" | "stop" | "restart" }`, `{ mode: "on-demand" | "background" | "standalone" | "default" }`, or both (the mode is set first), and answers `{ ok, runtime }` with the state after it; 409 with the reason and the state when the app is changing version, paused, or failed its health check; 400 for a static app, which has no process. The CLI is `space app start | stop | restart | service | mode APP`.

A restart or stop of the Space stops every process app with it, except the ones running on their own.

### Running on its own

The owner may give one app a third mode, `standalone`, that no manifest can declare: the app becomes a service of the operating system, a systemd user unit on Linux or a LaunchAgent on macOS, written and driven by the Space but not a child of it. It keeps running while the Space is restarted, upgraded or stopped, the system restarts it after a crash, and it starts at login (at boot, on Linux with lingering). Use it for an app whose work must not pause with the Space; the others are simpler left to the Space.

- **Name.** `space-<app>-<id>.service` or the label `space.<app>-<id>`, where `<id>` is the first 8 characters of the Space's identity, so two workspaces of one user never meet on a name. The unit file lives where the user's units do (`~/.config/systemd/user`, `~/Library/LaunchAgents`).
- **Port.** Chosen once when the mode is set and kept (`package_runtime.port`), on `127.0.0.1`. The panel reaches the app through the gateway as before.
- **Environment.** What a child process gets, in `<workspace>/run/env/<app>-<id>.env` (mode 0600); it holds the app's token for the Space API.
- **Log.** `<workspace>/logs/<app>/package.log`, as for a child process.
- **When the Space starts** it writes the same files again and compares: an unchanged, running service is left alone, so the process is the same one as before the restart. A new version of the app, or a changed environment, stops the old process and starts the new one.
- **While the Space is down** the app runs but nothing reaches it through the panel, and its calls to the Space API fail until the Space is back; an app made to run on its own must bear that.
- **Start, stop, restart** go through the system: a stop also keeps it from starting at login. Every 5 seconds the Space asks the system whether the service still runs and starts it again when it does not.
- **Leaving the mode**, or uninstalling the app, stops the service and deletes its files. `space uninstall` removes the services of the workspace's standalone apps with the Space's own.

The mode is refused where no service manager answers for the user (no systemd user manager, no macOS login session); the answer says so.

## Panel controls

Settings → Application packages installs/uploads packages, shows each local process app's state (process ID, since when, the last error) with Start / Stop / Restart and its run mode, switches versions, removes unused installations while retaining data, lists local and connected app entries, creates connections and selects individual local apps to share (installed packages, and spec-1 apps with a service marked "API only"; the web panel lists them from the catalogue's `shareable`, the native clients still list packages only), and for each connection sets the peer name it goes by here (`alias`), the [scopes](#peer-scopes) it grants with a plain description of each, same-app access ([counterparts](cross-machine.md#apps-that-find-themselves)), and full trust behind a warning and a confirmation; it also says whether the other Space shows here as a peer, or why not. Application pages also open from their local library tile, and apps shared by a connected Space appear in the app grid and library labelled with that Space's name. Remote outages are shown as unavailable; a remote app is never substituted with an unrelated local copy. The CLI offers the same lifecycle and connection operations (see `docs/cli.md`). Connecting an outgoing peer currently references a credential already provisioned in its host environment; the UI never reads existing tokens back.

`/api/panel/packages/*`, `/api/panel/connections/*` and `/api/panel/package-catalogue` use the existing operator panel trust boundary: the whole panel must remain behind the operator's loopback/ingress authentication, and the global same-origin write guard applies. They do not require the CLI bearer token in browser JavaScript. These routes are never mounted on the isolated app gateway. Incoming connection tokens are shown once to the operator who creates/rotates them. Package use grants do not expose any panel-management route. `/_space/apps/:app` and the corresponding connection entry route issue temporary app sessions without putting operator credentials in app URLs.

The upload UI saves its operation ID locally before sending the artifact, shows ongoing work, and re-queries recorded state after a refresh. An uncertain response blocks another upload until that operation is checked or deliberately dismissed; dismissing a notice does not cancel server work. The target is the Space whose panel is open. Use a separately authenticated target panel, or the CLI's `--url` with that target's operator credential, to install elsewhere; a use-only connection is never treated as a deployment grant.

## Existing applications

Follow [package-migration.md](package-migration.md) to build a release without changing a source deployment manifest, move secrets into the data directory, rehearse a cutover and retire the old deployment owner. The repeatable `package-pilot` command uses an isolated keep source checkout and synthetic data; it does not migrate a running fleet.

Acceptance lanes and their limits are recorded in [package-validation.md](package-validation.md), including blocked-internet execution, Seoul Linux tests and the optional Caddy edge check.
