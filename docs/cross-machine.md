# Across machines: one way in for every app

Status: proposal, rollout step 1 built. It decides how apps are reached from another machine once apps are packages (spec 2), and in which order the older paths are retired. Each part below says whether it exists today. Built: the [mesh road](#the-mesh-road) for a person opening a package (the router's mesh site, its probe, `road` in the `open` operation, the panel's setting; [router.md](router.md#the-mesh-origin)); its measurements are not taken yet. Proposed: everything else, from [service tokens](#service-tokens) on. It builds on [app-packages.md](app-packages.md) (connections, the gateway, direct open), [mesh.md](mesh.md) (the private network), [peers.md](peers.md) (one panel over several machines) and [router.md](router.md) (the direct origin).

Three decisions are already made and are not open here:

- **No anonymous access through the gateway.** A request without a session or a token is a 401, as today. An app with outside callers keeps its public entrance outside ai-space ([Services with outside callers](#services-with-outside-callers)).
- **The cross-machine paths of spec-1 apps are retired in stages**, each behind a gate ([Retiring the spec-1 paths](#retiring-the-spec-1-paths)).
- **Once retired, they are deleted.** After the last stage the code of those paths is removed, not kept behind a setting: one way across machines is the point.

## Problem

An app on another machine can be reached today in seven ways, each with rules of its own:

| Path | Carries | Limit |
| --- | --- | --- |
| A spec-1 app's own hostname (router, tunnel, or a hand-written proxy rule) | the page | one rule or one route per app; the access layer is the only check |
| Legacy peer routes (`SPACE_PEER_*`, `/api/peer/*` over HTTPS) | the panel's lists, agents, terminal, the app's `/api/` | one bearer for everything; spec-1 apps only; the hub must reach the peer |
| The connection channel, proxied | a package's page and API | 512 KiB per stream per round trip, two round trips per request, 128 streams per direction ([channel limits](app-packages.md#channel-limits)) |
| Direct open | a package's page, browser to the owner's public gateway | the owner needs a public wildcard; traffic crosses the edge |
| Loopback and the direct origin | an app of this very machine | this machine only |
| The app proxy (`/api/peers/:peer/apps/:app/proxy/api/*`) | one app reading its counterpart | GET and WebSocket only |
| An operator's SSH forward | an app written against a loopback port of another machine | stalls on a bad network, invisible to the panel |

Which one applies depends on the app's spec, on how the two machines are linked and on where the browser sits. A person cannot tell which path a tile takes, and an app author cannot rely on any one of them.

Three needs are not met by any of them:

- **No limit on the data.** A large upload, a download or a media stream should move at what the two ends can carry. The proxied channel cannot (its window), and the public edge has a body limit of its own.
- **Apps with no page.** A server-only app has no tile to open, and its callers are programs. Only GET reaches it from another machine today.
- **One model to reason about.** Who may reach what should be one set of grants, checked in one place.

## Shape

Three layers, each with one job:

| Layer | What | Job | Exists |
| --- | --- | --- | --- |
| Network | the [mesh](mesh.md), with the public wildcard as a second road | a machine or a device can reach another machine | between Spaces: yes. From a device's browser to a gateway: yes, the [mesh road](#the-mesh-road) |
| Connection | one authenticated channel per pair of Spaces | identity, grants, the catalogue, tickets and tokens, and the platform's own small calls | yes |
| Gateway | one app entrance per machine, one origin per app | every byte of an app's page and API | yes, the mesh road included; service tokens and counterparts are new |

```
   accessing machine                                          owning machine
 ┌───────────────────┐                                     ┌─────────────────────────┐
 │ browser / client  │ ── page: ticket, then a session ──► │ gateway ──► app (page)  │
 │ app (a caller)    │ ── API: service token ────────────► │    │    ──► app (no page)│
 │                   │      data: loopback, mesh or        │    │ checks the grant   │
 │                   │      the public wildcard            │    ▼                    │
 │ Space             │ ◄──────── connection channel ─────► │ Space                   │
 │ runtimes, agents  │   grants, catalogue, tickets,       │ runtimes, agents,       │
 └───────────────────┘   tokens, model calls, agent chat   │ terminal, desktop       │
                                                           └─────────────────────────┘
```

Rules:

- **Control on the channel, data at the gateway.** The channel hands out a ticket or a token; the bytes then go from the caller straight to the owner's gateway. The channel carries app data only as the [last resort](#the-roads).
- **One entrance.** Every package's page and API is served by its owner's gateway, under that app's own origin label (`<app>-<16 hex>`, [app-packages.md](app-packages.md#application-entry-gateway)). No app is given a port or a hostname of its own.
- **The owner checks.** A grant is checked by the Space that owns the app, on every request, whatever road the request came by. Being on the mesh grants nothing ([mesh.md](mesh.md#shape)).
- **Grants do not travel.** Two Spaces connected to the same hub have no access to each other. Peers that should talk connect to each other.
- **The road is chosen, not configured per app.** The same ticket and session rules hold on every road; the Spaces pick the best one for each open.

## What travels where

| What | Path | Credential |
| --- | --- | --- |
| A person opens an app of another machine | browser to the owner's gateway, by the best [road](#the-roads) | a 30-second ticket, then a session (exists) |
| An app calls the same app on another machine | the app to the owner's gateway | a [service token](#service-tokens) (new) |
| An app calls a capability of another app there | a bus call ([events.md](events.md)) | source apps only, over the legacy peer channel. A package's capabilities are not listed to another machine and a call to one is refused (403), so a package cannot be called this way |
| An app uses another machine's runtime | the local Space forwards the model call on the channel ([model-machines.md](model-machines.md)) | the `model` scope (exists) |
| A chat with an agent of another machine | the channel, to the machine the app lives on | the `agents` scope (exists) |
| The panel's merged lists, tasks, events, memory | catalogue and peer operations on the channel | `panel`, `tasks`, `events`, `memory` (exists) |
| A terminal, a remote screen | the channel today; their own direct paths are decided in [terminal.md](terminal.md) and [desktop.md](desktop.md) | `terminal`, `desktop` (exists) |

The split follows size. What stays on the channel is small and frequent, and belongs to the platform. What an app itself sends and receives goes to the gateway, where no window applies.

## The roads

A gateway is reached by one of three roads, tried in this order, with the proxied channel behind them:

| Order | Road | For | Exists |
| --- | --- | --- | --- |
| 1 | Loopback or the [direct origin](router.md#the-direct-origin) | a browser on the app's own machine | yes |
| 2 | The mesh | a device or a machine on the same tailnet | for a device's browser, yes ([router.md](router.md#the-mesh-origin)); for a machine's program, with service tokens |
| 3 | The public wildcard (`SPACE_PACKAGE_BASE_URL`) | everything else that can pass the access layer | yes ([direct open](app-packages.md#direct-open)) |
| last | The channel, proxied by the opening Space | when the browser cannot reach the owner at all | yes |

The last resort is what a shared package's page uses today when the owner has no public gateway: the browser talks to its own Space, which passes every request over the channel. It needs nothing but the channel, so it works for an owner behind NAT with no mesh client on the viewer's device. It keeps the channel's window and stream limits. It stays, and the panel says when a tile is on it.

### The mesh road

Built for a browser on the operator's devices ([router.md](router.md#the-mesh-origin) is the reference); what a program needs from it comes with [service tokens](#service-tokens). [mesh.md](mesh.md) had left direct open on the mesh for later because it needs a certificate for a private name. This is that piece, built like the direct origin:

- **A name per machine.** `SPACE_MESH_DOMAIN` is this machine's own domain on the mesh (`box.mesh.example.com`), with a DNS-only wildcard `*.box.mesh.example.com` pointing at the machine's tailnet address (`100.64.x.x`). The name resolves everywhere and is reachable only from the tailnet. A wildcard covers one label, which is why each machine has a domain of its own.
- **A real certificate.** A DNS-01 wildcard for that name, as for `SPACE_DIRECT_DOMAIN`, so the page is a secure context (cookies marked `Secure`, the microphone, the clipboard).
- **A site on the tailnet address.** The router's Caddy gains one site bound to the machine's tailnet address, with that certificate, forwarding every name under the wildcard to `127.0.0.1:<SPACE_PACKAGE_PORT>` with `Host` kept. It follows the address as the [second listener](mesh.md#a-second-listener) does, read every 30 seconds, and is rendered only for an address that is one of the machine's interfaces, so Caddy is never handed one it cannot bind. A machine whose mesh client has no interface of its own (a userspace client) has no mesh road.
- **Settings**, on the owner, all unset by default: `SPACE_MESH_DOMAIN`, `SPACE_MESH_PORT` (default 8443), `SPACE_MESH_CERT`, `SPACE_MESH_KEY`. A missing or bad value turns the road off with a warning; nothing else is affected.
- **The policy** ([mesh.md](mesh.md#policy)) needs nothing for a browser: the operator's own devices already reach every port. It gains one line with [service tokens](#service-tokens): `tag:space` to `tag:space` on the mesh port.

Sessions on this road follow the gateway's rules unchanged: a ticket on the app's origin, a host-only session, the grant checked on every request, each origin with its own sessions and storage.

### Choosing the road

The opening Space cannot see where the browser sits, so the browser finds out, as it does for the direct origin:

- In a browser that opted in (Settings › General › "Open apps over the mesh"), the panel fetches `/_space/mesh` on one mesh name per Space (a package's own origin there), with a 3-second limit, and takes that Space as reachable over the mesh only when the answer carries the Space id it expects. A Space learns another's mesh origin from its catalogue (`meshOrigin`).
- The tile then opens with the road named (`?mesh=1`). The opening Space sends `{ operation: "open", app, path, road: "mesh" }`; the owner issues the ticket on its mesh origin when it has one, else on its public one, else refuses and the plain open follows, then the proxied one. `local: true` stays what it is and wins over `road`; a Space the direct probe confirmed as the browser's own machine gets no `?mesh=1`.
- An owner of an older version refuses the unknown key; the opening Space asks again without it and does not send it to that connection for 5 minutes, as with `local`. Unlike `local`, an owner skipped for the plain open is still asked for the mesh road, since one with a mesh origin and no public gateway refuses only the plain open.
- The opening Space follows the answer only under the checks direct open already makes: `https:`, no credentials, the ticket path alone, and a first label it computed itself.

A Space's own packages take the same roads: `/_space/apps/<app>` for a viewer away from the machine gets the mesh origin when the probe succeeded (`?mesh=1`).

### What "no limit" means

| Road | What bounds the data |
| --- | --- |
| Mesh, direct | the two ends' links |
| Mesh, relayed | the hub's relay; the Status page says which pairs are relayed |
| Public wildcard | the edge's request body limit and the tunnel |
| Channel | 512 KiB per stream per round trip |

Unlimited therefore means: the device is on the mesh and the pair connects directly. A device that is not on the mesh keeps working, on the public road.

One bound sits under every road: the gateway itself. On Bun 1.3.0 `fetch` and `Bun.serve` read a body as fast as it arrives whatever the other end does, so for a slow client the Space holds up to a whole response in memory, and an upload through the gateway stops at `Bun.serve`'s default of 128 MiB. Bun 1.4.5 pauses its reads on a congested connection (measured on 2026-12-14: 4 MB instead of 763 MB for a 300 MB response read at 1 MB/s); the goal is met only on a Server running it.

## Service tokens

New. A program has no browser to carry a session, and the app proxy gives it GET only. A service token is the program's ticket.

- **Asking.** An app asks its own Space: `POST /api/service-tokens` with `{ space, app }` and its `SPACE_APP_TOKEN`. The Space sends `{ operation: "service", app, caller }` on the connection to that Space and answers `{ url, token, expiresAt, road }`. Only this request crosses the channel.
- **Who may ask.** The operator, or an app asking for the app of the same name ([counterparts](#apps-that-find-themselves)). A different app on another machine has no way in yet: bus calls across machines reach source apps only (see [What travels where](#what-travels-where)), and that path is deleted with the legacy channel. Whether one is needed is an [open question](#open-questions).
- **What the owner checks.** An enabled connection, the app on its grant or the connection's same-app switch on, and the path under what the app opened to its counterparts. The token is bound to the connection, the app and the calling app, lasts 10 minutes, and dies with the grant, as a session does.
- **Using it.** The caller sends its requests to `url` with the token in `X-Space-Service`: every method, uploads, SSE and WebSocket. The gateway removes that header and adds `X-Space-Caller-Space` and `X-Space-Caller-App`, which the app may trust because only the gateway sets them. The caller's own `Authorization` and cookies are not sent on.
- **The road.** The mesh when both machines are on it, else the owner's public origin, else `url` is the caller's own Space and the requests go over the channel (the existing `fetch` and `socket` operations), with the same methods and the channel's limits. `road` says which, so an app can tell a person why a transfer is slow.

## Apps with no page

New in the manifest:

```yaml
launch:
  kind: process
  runtime: bun
  entry: dist/server.js
  mode: background
  health: /healthz
  page: false
```

`page: false` means the app's `main` entry is an API. It gets no tile and no open entry; it is listed with the services, and the catalogue carries it with `page: false` (the field spec-1 apps shared over a connection already have). Everything else is unchanged: the gateway starts it on demand or keeps it running as its mode says, tasks and bus calls on its own machine wake it, and other machines reach it with a service token.

## Apps that find themselves

An app installed on several machines often wants its other copies: the usage app reads each machine's rows, a to-do app would show every machine's list. Today each such app filters `GET /api/apps?all=1` for its own name and reads through the GET-only proxy ([peers.md](peers.md#an-apps-own-api)). With packages the platform does it once.

New in the manifest:

```yaml
counterparts:
  protocol: 1
  paths: [/api/sync/*]
```

- **Finding.** The catalogue a Space sends gains, per app, its `counterparts.protocol` and its publisher's key fingerprint. `GET /api/app/counterparts` (the app's own token) lists the same app on connected Spaces: the Space's id and name, the version, online or stale, the road. A change is an event on the bus, so an app does not poll.
- **Being the same app.** The same name, the same publisher key and the same `protocol`. A name alone is not enough: anyone can pack an app called `ai-todo`. An unsigned package has no counterparts.
- **Allowing it.** A switch per connection, off by default: same-app access. With it on, an app that declares `counterparts` is open to its counterpart on that Space, on `paths` only, without a grant per app. It opens no page to the other Space's operator; that stays an app grant.
- **Talking.** A [service token](#service-tokens), so every method works and the data takes the best road.
- **Reach.** The catalogue covers connected Spaces. With every peer connected to one hub, the hub's copy sees them all and a peer's copy sees the hub's. That is enough for an app that gathers. Peers whose copies must talk to each other connect to each other ([mesh.md](mesh.md#peer-to-peer)); connections are not made automatically.

What the copies do with each other (show every machine's data side by side, or keep one copy in step) is the app's own design, behind `paths`.

## Services with outside callers

Some apps serve callers that have no Space: a public page reading a quote feed over WebSocket. The gateway does not serve them, by decision. Such an app is still a package:

- It runs in `standalone` mode ([app-packages.md](app-packages.md#running-on-its-own)), which keeps one loopback port for as long as the mode is set.
- Its public hostname is a rule in the operator's own proxy or tunnel, pointing at that port. ai-space neither writes nor shows that rule.
- Callers inside ai-space reach it like any other package, through the gateway.

The cost is that this entrance is the operator's to keep: leaving and re-entering `standalone` may pick another port, and the rule has to follow.

## Running processes

Nothing changes in how a package runs ([app-packages.md](app-packages.md#the-owners-control-of-a-process)): `on-demand` by default, `background` when the manifest or the owner says so, `standalone` by the owner's choice. A request from another machine is a use like any other. It starts an on-demand process and holds a lease until it ends, so the caller never needs to know whether the app was running.

## Trust boundary

- **The gateway stays closed.** No road adds an unauthenticated path. A mesh origin answers what the public origin answers, to the same sessions and tokens.
- **A new listener on the tailnet.** The mesh site is reachable by every node the policy allows. It serves only the gateway, never the panel or the Space API, which stay where [mesh.md](mesh.md#a-second-listener) put them.
- **A token is narrower than a session.** It names one app, one caller and one connection, and the owner limits it to declared paths. It cannot open a page.
- **Same-app access widens a connection on purpose.** It lets code on one machine call code on another without a grant per app. The publisher check is what keeps a look-alike out, and the switch is the operator's, per connection.
- **Headers the app trusts.** `X-Space-Caller-*` are set by the gateway and removed from every incoming request first, like `X-Space-User` at the router.

## Failure

| Down | Effect |
| --- | --- |
| The mesh, or one pair's direct path | opens and tokens move to the public road, else to the channel; the panel names the road |
| The owner's public gateway | mesh and channel still work |
| The channel | nothing new can be opened and no token issued or renewed; sessions already made on a direct road keep working until the grant is checked and found gone, or they expire |
| The owner's Space | its apps are listed stale, as today |
| A certificate for the mesh name expired | the browser refuses the mesh origin; the probe fails, so opens take the next road |

## Retiring the spec-1 paths

The paths go one at a time. Each stage has a gate, and until its gate is met the old path keeps working next to the new one. A spec-1 app keeps running on its own machine throughout; what is retired is how other machines reach it.

| Stage | Retired | Replaced by | Gate |
| --- | --- | --- | --- |
| 1 | Nothing. New installs and new apps use packages and connections only | | the mesh road and service tokens are built |
| 2 | SSH forwards between machines | service tokens | every forward in use has a package on its far side |
| 3 | The GET-only app proxy | service tokens and counterparts | no app calls it for a week (the route has to count its calls first) |
| 4 | Spec-1 apps shared over a connection ([source apps](app-packages.md#source-apps-over-a-connection)) | the app as a package | no connection grants one |
| 5 | Legacy peers (`SPACE_PEER_*`, `SPACE_HUB_TOKEN`, `/api/peer/*` over HTTPS) | the `peer` operation on a connection (`space peer migrate`) | every machine is a connection peer, and the peer lists include packages (below) |
| 6 | The router's route per app and each app's own hostname | the gateway's origins | no spec-1 app has a page that another machine opens |
| 7 | The code of stages 2 to 6: the legacy peer client and its HTTPS routes, `SPACE_PEER_*` and `SPACE_HUB_TOKEN`, the app proxy, source apps on a connection, `space peer migrate` | nothing | one release has shipped with every earlier stage closed |

Before stage 5 can close, three gaps have to be filled, because today only the legacy side or spec 1 has them:

- **The peer lists leave packages out.** A peer's tasks, Fix this rows and app-model rows cover the apps it shares with legacy peers ([peers.md](peers.md#peer-side-apipeer)). They have to cover packages before the legacy routes go, or a hub loses sight of them.
- **Manifest fields spec 2 lacks.** `pets`, `speech` and embed widgets ([app-packages.md](app-packages.md#one-application-declaration)). An app that uses one cannot be migrated yet.
- **Migration of each app** follows [package-migration.md](package-migration.md), one app at a time. Apps with a page that other machines open go first: they gain the most.

Stage 7 deletes how spec-1 apps are reached from another machine, and nothing else. Whether spec 1 itself is removed (the loader, source deployment, the templates) is not decided here: [app-spec.md](app-spec.md) keeps that contract, and apps installed by other people depend on it. A spec-1 app that is still installed after stage 7 runs on its own machine and is opened there.

## Rollout

1. **The mesh road.** The site on the tailnet address, the probe, `road` in the `open` operation (built). Measure a large upload and a download on the mesh, direct and relayed, against the public road and the channel (not done yet).
2. **Service tokens and `page: false`.** The `service` operation, the gateway's header check, the app-facing route.
3. **Counterparts.** The manifest section, the catalogue fields, the connection switch, the event. The usage app moves first, since it already does this by hand. ai-todo follows: as a package its view of another machine's todos (a bus call to the `ops` capability of the ai-todo there) does not work, tested on 2026-12-14, and it was decided on 2026-12-15 not to open the bus to packages but to wait for this step and move that feature onto counterparts and service tokens.
4. **The gaps** under [Retiring the spec-1 paths](#retiring-the-spec-1-paths).
5. **The stages**, in their order, each when its gate is met.

Steps 1 to 3 only add; old and new run side by side. Nothing is deleted before step 5, and the code only at its last stage.

## Open questions

- **The probe and the browser.** A public page fetching a name that resolves to a tailnet address may meet the browser's private-network prompt, as the direct origin's probe does on loopback. Whether `100.64.0.0/10` is treated that way in each browser has to be tested before the setting is on by default.
- **Certificates per machine.** One DNS-01 wildcard per machine is simple and repeats work on every machine. The alternative is one wildcard with a record per app label served by the mesh's own DNS; it depends on every client taking that DNS.
- **A relayed pair.** A pair that never connects directly moves everything through the hub's relay. Whether the public road should win over a relayed mesh road for large transfers needs the numbers from step 1.
- **The token's lifetime.** Ten minutes with renewal by the local Space keeps a revoked grant short-lived; a long transfer started under a token should finish, as a session's request does. Whether a stream is cut when its token would have expired is to be decided with the first implementation.
- **A fixed address for a package.** A package's origin carries its id, and a session starts from the panel. A short name that signs a browser in and forwards it would let a person bookmark an app; it is not part of this design.
- **One app calling a different app on another machine.** Source apps do this with a bus call over the legacy channel; packages cannot, and counterparts cover only the app of the same name. If a real case appears, the choice is between a capability a package declares and the connection grants, and a service token issued to a named other app.
