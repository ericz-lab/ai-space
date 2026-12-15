# Mesh: a private network of the hub and its peers

Status: the `mesh` app (its own repository, like every app) runs Headscale on the hub, with its control endpoint and embedded relay behind the operator's web server and STUN on UDP 3478, connecting nodes such as `hub`, `peer-a` and `laptop`.

In ai-space, implemented: reading the local client's status ([Knowing the network](#knowing-the-network-srcspacemesh): `src/space/mesh/`, `GET /api/mesh`, `space mesh status`, the Status page), plain HTTP to a mesh node for a connection, checked at every dial ([Connections over the mesh](#connections-over-the-mesh)), a connection's fallback endpoint (`--fallback`, `space connection fallback`), the connection list saying which channels ride the mesh and whether direct or relayed, or run on their fallback, a `linkOf` helper for pages that list peers, [a second listener](#a-second-listener) that serves `/healthz` and the connection channel only, and the mesh origin: a router site on this node's mesh address that serves the package gateway to the operator's devices, with its probe, the catalogue's `meshOrigin` and the `road: "mesh"` open ([router.md](router.md#the-mesh-origin)). Not implemented: the catalogue's `mesh` field (below), a warning for a pair relayed for minutes, the second listener's legacy `/api/peer/*` and panel under built-in sign-in, `space mesh join`/`up`/`approve`/`remove`, forwards (`SPACE_MESH_FORWARD_*`) and `service.public`.

## Problem

Machines of one space talk to each other through the public edge. A connection peer ([peers.md](peers.md#adding-a-peer)) dials the hub's public origin and every request in both directions rides that one WebSocket; a legacy peer is reached at its own tunnel hostname. Either way every snapshot, chat stream, terminal frame and proxied app call leaves one machine, crosses the edge and comes down to another. That costs in four ways:

- **Speed.** Machine-to-machine traffic crosses the edge and the hub, and shares their limits and path. The channel's per-stream window (up to 16 chunks of 32 KiB per round trip, [app-packages.md](app-packages.md#channel-limits)) raises what one stream moves per round trip, but not the path: every request still pays the round trips to the edge and the hub, and two machines next to each other still talk through them. Large or long-lived transfers (a remote screen, a file, a live audio stream) feel it first.
- **Bypass rules.** The hub's channel path, and every machine endpoint called by programs, needs an exemption from the access layer or a service token, and each is one more public path guarded only by a bearer.
- **Peer to peer goes through the hub.** Two peers that should talk (an app on one reading an app on the other) have no path but the hub's, even when they sit on the same LAN.
- **Apps that expect a port.** Apps on a peer written against `http://127.0.0.1:<port>` of an app on the hub get it from an operator-made SSH forward, which stalls for hours on a bad network and has no place in the panel.

What is missing is a private network the space's own machines share: one address per machine, reachable from every other one, end-to-end encrypted, direct where the networks allow it, and run by the space itself rather than by another account.

## Shape

The `mesh` app runs [Headscale](https://github.com/juanfont/headscale), the open-source control server for Tailscale clients, on the hub. Every machine of the space, **the hub included**, runs the official Tailscale client logged in to it. The result is one WireGuard network (a *tailnet*) in which each machine has a fixed `100.64.0.0/10` address and a name, `<space name>.<base domain>`.

```
                         ┌─────────────── hub ────────────────┐
  public  ── https ──►   │ front (TLS) ─► mesh: Headscale      │   control: keys, addresses, policy
          ── udp 3478 ─► │                mesh: DERP + STUN    │   relay and address discovery
                         │ tailscaled ◄─┐                      │   the hub is a node like the others
                         │ ai-space     │                      │
                         └──────────────┼──────────────────────┘
                                        │ WireGuard, direct when the NATs allow it,
                                        │ through the hub's DERP when they do not
                 ┌──────────────────────┼──────────────────────┐
           peer A: tailscaled      peer B: tailscaled     operator's laptop / phone
                   ai-space                ai-space
```

Rules:

- **Control is not data.** Headscale hands out keys, addresses and the policy. Traffic goes machine to machine; it touches the hub only when the two ends cannot reach each other directly and fall back to the hub's relay.
- **The hub is a node.** It joins the tailnet with the same client and the same command as every peer, so a peer reaches the hub at `<hub name>.<base domain>` as easily as the hub reaches it. Nothing about the network treats the hub specially except that it also hosts the control server.
- **The network is not a trust boundary.** Being on the tailnet grants nothing in ai-space. Every route keeps its own check (a connection's token and scopes, the operator token, the owner's session). The policy narrows who can open a socket to whom; it never replaces those checks.
- **No root in ai-space.** The Tailscale client needs root once per machine to create its network interface. ai-space prints that command; it never runs `sudo` itself. Headscale and everything else run as the operator's user.
- **Off unless set up.** A space without the app, or a machine without the client, works exactly as today. Every connection that dials a mesh address keeps a public fallback during the move (see [Connections over the mesh](#connections-over-the-mesh)).

## The `mesh` app

An ordinary app ([app-spec.md](app-spec.md)), installed on the hub only.

| Part | What it does |
| --- | --- |
| `deploy.install` | Downloads the pinned Headscale release for the machine's OS and architecture from the project's GitHub releases into `bin/`, and checks its SHA-256 against the value in the repository. A version bump is a commit that changes both. |
| `service` | `bun src/main.ts`: writes Headscale's `config.yaml` and policy from the app's `.env`, starts `headscale serve` as its child, and answers the app's own API on `PORT` (`/healthz`, the routes below). It stops Headscale on `SIGTERM`. |
| Headscale | Control server on `127.0.0.1:<MESH_CONTROL_PORT>`, plain HTTP behind the [front](#the-public-endpoint). Embedded DERP relay on the same listener. STUN on UDP `0.0.0.0:3478`, the one public socket of the app. |
| Data | `data/mesh/`: Headscale's SQLite database, its Noise and DERP private keys. These are the network: lose them and every machine has to join again. |
| `backup` | The default daily snapshot, databases and files. The snapshot holds private keys, so the backup target is as sensitive as the workspace `.env` ([backup.md](backup.md)). |
| `provides` | `status` (nodes, addresses, online, last seen, tags), `join-key` (one single-use, tagged pre-auth key, valid one hour), `remove-node` (by name). Callers: the space's own CLI and panel through the operator token; no other app. |
| Widget | Machines online and, for each pair the hub can see, direct or relayed. |

### Configuration (`apps/mesh/.env`)

```
MESH_URL=https://mesh.example.com          # Headscale's server_url: what every client is told to log in to
MESH_BASE_DOMAIN=ts.internal               # MagicDNS suffix; must not be MESH_URL's domain or a parent of it
MESH_CONTROL_PORT=8790                     # loopback port the front forwards to
MESH_STUN_PORT=3478                        # public UDP
MESH_PUBLIC_DERP=0                         # 1 = also offer Tailscale's public relays as a fallback
MESH_OWNER=owner                           # the Headscale user the operator's own devices belong to
```

`MESH_PUBLIC_DERP=0` is the default because the point is to depend on no outside service; with one relay in the hub's region, two machines far from it that cannot connect directly pay the round trip to the hub. A space whose machines are spread out may turn it on.

### Policy

Generated from the configuration, never edited by hand (a change is a redeploy):

- Machines that run ai-space join with the tag `tag:space`. Tagged nodes do not expire, so a server never drops off the network because a key aged out.
- The operator's own devices (laptop, phone) join as `MESH_OWNER` and expire on Headscale's default schedule.
- `MESH_OWNER` → everything; `tag:space` → `tag:space` on the ai-space port only (`SPACE_PORT`). Nothing else: an app's own port is not reachable over the network, it goes through ai-space's proxy as today.
- The [mesh origin](router.md#the-mesh-origin)'s port (`SPACE_MESH_PORT`) needs no line of its own today: only browsers on the operator's devices use it, and `MESH_OWNER` already reaches every port. `tag:space` → `tag:space` on that port is for programs calling another machine's gateway ([service tokens](cross-machine.md#service-tokens)), which are not built; it is added with them.

## The public endpoint

Clients reach the control server and the relay at `MESH_URL` over HTTPS, and STUN over UDP. Two constraints decide how:

- **Not through the tunnel or a proxying edge.** The Tailscale control protocol upgrades an HTTP POST to its own protocol, which Cloudflare's proxy and tunnel do not carry (Headscale's documentation lists them as unsupported). The control hostname's DNS record points straight at the hub's address, unproxied.
- **Port 443 may already belong to someone.** A hub can already have a web server on 443 that is not ai-space's. Headscale therefore never binds 443 itself; it listens on loopback, and a **front** terminates TLS for `MESH_URL`'s hostname and forwards to `127.0.0.1:<MESH_CONTROL_PORT>`, passing `Upgrade` and `Connection` through and with no response buffering.

Which front:

| The hub's 443 | Front |
| --- | --- |
| free | The router's Caddy gains a public site for this one hostname: `SPACE_ROUTER_PUBLIC=mesh.example.com=<port>`. Caddy obtains the certificate itself. Binding 443 as the operator's user needs one root step, printed by `setup`: `net.ipv4.ip_unprivileged_port_start=443` in `/etc/sysctl.d/`. |
| taken by the operator's own web server | A server block in that server, which the app's README gives for Caddy and nginx. A server in a container that cannot reach the host's loopback forwards to the container network's gateway address instead; Headscale then binds that address, never `0.0.0.0`. |

The firewall (or the cloud's security group) admits TCP 443 and UDP `MESH_STUN_PORT`. `setup` checks both from outside by asking the client on another node for a `netcheck`.

## Joining a machine (planned)

*Not implemented yet: the `space mesh join`, `up`, `approve` and `remove` commands below are planned; today nodes join through the `mesh` app and `tailscale` directly.*

The hub first, then each peer, the same way. On the hub:

```bash
space mesh join <name>         # name = the machine's SPACE_NAME
```

It calls `mesh/join-key` and prints, for the new machine:

1. The client install line for its OS (the distribution package on Linux, the app on macOS).
2. `sudo tailscale up --login-server=<MESH_URL> --auth-key=<key> --hostname=<name>`. The key carries `tag:space`, and Headscale makes a key's tags the node's; it refuses `--advertise-tags` together with a key.
3. The connection for both ends ([Connections over the mesh](#connections-over-the-mesh)): `space mesh join` creates the hub's incoming connection to the machine's Space ID when it is given one (`--space-id`), and prints the peer's `space connection create outgoing … --endpoint http://<hub>.<base domain>:<port> --fallback <hub's public origin>`.

On a machine that already runs ai-space, `space mesh up --key <key>` does steps 2 and 3 there and asks for the password through `sudo` in the terminal; it is the only command of ai-space that calls `sudo`, and only because the operator typed it. The key is single-use and expires in an hour, so a leaked printout is harmless afterwards.

The operator's own devices join with `tailscale login --login-server=<MESH_URL>`, approved on the hub with `space mesh approve <code>` (Headscale's registration flow). Phones use the official app's custom-server setting.

Removing a machine: `space mesh remove <name>` calls `mesh/remove-node`. The machine's client stops working at once; its ai-space keeps running and its connections move to their fallback, if they have one.

## Which control server

The core depends on the Tailscale client only: it reads `tailscale status --json` and dials a mesh address the client reports. It does not depend on which control server the client is logged in to. A space may use the `mesh` app's Headscale, or a tailnet of Tailscale's own service, and the changes below are the same for both; the `mesh` app is how a space runs its network without another account.

A client is in one tailnet at a time. A machine already on another tailnet (an employer's, a personal one) has to leave it, or switch to another profile with `tailscale switch`, to join this one, and is off the other while it is on this.

## Changes in ai-space

### Knowing the network (`src/space/mesh/`)

- Reads the local client's state through `tailscale status --json` (no socket access needed beyond what the CLI has as the operator's user): this node's name, addresses, online state, and for each other node its path and its home relay (`status.ts`). The CLI is `SPACE_MESH_CLI` when set, else `tailscale` on the search path, else the macOS app's `/Applications/Tailscale.app/Contents/MacOS/Tailscale`, `/usr/local/bin`, `/opt/homebrew/bin`, `/usr/bin` or `/usr/sbin`. `SPACE_MESH_SOCKET` adds `--socket=<path>`, for a machine whose mesh client is a second tailscaled beside a system one that belongs to another tailnet. One read takes at most 3 s and is reused for 10 s; a missing CLI, a stopped or logged-out client, a timeout or unreadable output is `available: false` with the reason, never an error.
- A peer's path is `direct` when the client has a current direct address for it (`CurAddr`), `relay` when it is online with a live WireGuard session (a handshake within three minutes) but no direct address, and `idle` otherwise: nothing is flowing, and the next packets decide. `relay` in the node is its home relay region, which a relayed path would use, not a claim that it is relayed.
- A **mesh host** is an address or full MagicDNS name the client lists for another node now, and nothing wider: an address in `100.64.0.0/10` the client does not report is not one, and neither is a short name. Addresses work as well as names, which matters where the client does not take the tailnet's DNS (macOS clients without MagicDNS).
- `GET /api/mesh` (owner, operator check): the status, every node with its path, and `connections`, each outgoing connection with its endpoint's host, `onMesh`, the node and its path. Incoming connections are left out: this Space does not know where the other one dialed from.
- `space mesh status [--json]` prints the nodes (name, address, online, path, relay, OS, tags) and the connections that ride the mesh; one line and exit 1 when there is no running client.
- Settings › Status lists the nodes (this machine first) with online and direct, relayed or idle, while a client runs.
- `linkOf(peer)` (`link.ts`) says how a peer is reached for the pages that list peers: `mesh-direct` or `mesh-relay` for an outgoing connection (or a legacy peer) whose endpoint is a mesh node, `hub` for one over a public HTTPS origin or whose channel is on its fallback now, and nothing where it is not known: an incoming connection, an idle node, loopback.
- Not done: the catalogue a Space sends over its connections gaining `mesh: { name, addresses, online }`, and a pair relayed for more than a few minutes saying so (a NAT that defeats hole punching, a blocked UDP port).

### A second listener

ai-space binds loopback only ([ingress.md](ingress.md)). A machine on the mesh adds one more listener, on its own tailnet address and the same port, when `SPACE_MESH=1` (`src/space/mesh/listener.ts`):

- It serves `/healthz` and `/api/connections/channel` only, the same handlers as the main listener: `/healthz` is public and says nothing but that the Space answers, and the channel's check is the connection's own token bound to the dialing Space's ID. Neither looks at the caller's address or `Host`, so a caller on the mesh is trusted exactly as one through the public edge. Every other path is a 404 there.
- Not built: the legacy `/api/peer/*` while `SPACE_HUB_TOKEN` is set, and the panel and the rest of the API under built-in sign-in, so that the operator's laptop on the mesh could open any machine's panel with a login. Without built-in sign-in the panel must stay loopback and tunnel only, because on loopback it relies on the access layer in front ([panel.md](panel.md#trust-boundary)).
- The host check ([auth.md](auth.md#host-names)) is unchanged: the two routes are `public` and `self`, which it does not check, so it needs no mesh names.
- The listener follows the address: it asks the client every 30 s, opens on this node's IPv4 mesh address when there is one, and closes and reopens when it changes or the node leaves, without a restart. It is skipped when `SPACE_HOST` is already a wildcard address.
- It is for a client whose tailnet address is a real interface: the kernel tailscaled on Linux, the macOS app's network extension. A **userspace client** (`tailscaled --tun=userspace-networking`) has no such interface: the bind fails, which is logged once per address, and the listener is not needed there, because such a client hands each inbound tailnet connection to `127.0.0.1` on the same port. That has a consequence of its own: every route of the main listener answers a mesh node as it answers this machine (with a forged `Host` of its choosing), and under `SPACE_AUTH=external` with no `SPACE_API_TOKEN` a caller from loopback is the operator. So run a userspace client only with `SPACE_AUTH=builtin` ([auth.md](auth.md)), where loopback alone is never trusted, and keep the policy's `tag:space` → `tag:space` on the Space port only.

### Connections over the mesh

A [connection](app-packages.md#connected-space-api) is what carries peers now, and the mesh changes only where it dials. An outgoing connection's endpoint may be the other Space's mesh address, with its public origin as a fallback (both implemented):

```bash
space connection create outgoing <hub's Space ID> \
  --endpoint http://hub.ts.internal:8700 \
  --fallback https://space.example.com \
  --token-env HUB_ACCESS
```

Two changes to the connection rules:

- **Plain HTTP to a mesh address** (implemented). Plain HTTP is accepted for loopback and for a host the local client reports as another node (its full MagicDNS name or one of the addresses it lists, never an address range), checked when the connection is created and again before every dial: WireGuard already encrypts and authenticates both machines, and a TLS certificate for a private name is a cost with no gain. If the client is gone or does not know the host, the dial is not made and the connection's state says `the endpoint is not on the mesh (the local mesh client does not report it)`; the link tries again on its usual schedule. `GET /api/connections` gives such a connection `mesh: { node, path }`, `space connection ls` shows `mesh (direct)`, `mesh (relay)` or `mesh` (when idle or unknown) in its `via` column, and the panel's connection rows say it too. The receiving Space needs nothing: the channel route checks the connection's token and Space ID, whatever address or name the request came for.
- **A fallback endpoint** (implemented). Optional, an HTTPS origin, set at creation like the endpoint (`--fallback`) and set or cleared later with `space connection fallback <id> <url> | --clear` (`PATCH /api/connections/:id` `{ fallback }`); a table from before gets the column empty. The link dials the endpoint first and the fallback after a **failed connect**: the endpoint is not on the mesh (the pre-dial check above), the socket could not connect (refused, unreachable, a DNS or TLS failure), or nothing upgraded within the handshake timeout (10 s). A **refused handshake** is an answer and is not followed by the fallback: an HTTP answer other than the upgrade (a 401 for a wrong token, a 426 for another protocol), or a `hello` with another Space ID or protocol. When both fail the state says both reasons (`fallback: …; endpoint: …`).
  - Back to the endpoint: every reconnect starts with the endpoint, and while the channel is on the fallback the link asks the endpoint `GET /healthz` (with the mesh check, and the connection's headers) at most every five minutes. A probe, not a second channel: the other Space keeps one channel per connection and closes the older one when another opens, so two channels cannot overlap and hand work over. When the endpoint answers, the channel moves back by a clean reconnect (endpoint first) at once if it carries no streams; a busy channel moves once it is idle, or at the next probe that still finds the endpoint up, whichever comes first, so the streams on it at that moment end as they do on any reconnect.
  - Reporting: while up, `GET /api/connections` gives the row `via: "endpoint"` or `"fallback"` beside its `fallback` origin, and a row on its fallback has no `mesh`; `space connection ls` shows `fallback (<host>)` in its `via` column; the panel's connection row says "on the fallback, <host>" next to its state; and `linkOf` says `hub` for it, so the Remote Desktop card does not claim a mesh path that is not in use.
  - A changed or cleared fallback reconnects a channel that is on the old one (endpoint first) and leaves a channel on the endpoint alone; it changes no grant.

Nothing else about a connection changes: the token, the Space ID handshake, the scopes and app grants are the same over either endpoint. Once every connection has run on the mesh for a while, the operator clears the fallbacks and removes the access-layer exemption for the channel path.

### Peer to peer

Connections are not limited to a hub: any two Spaces may have one, with scopes and grants per direction. On the mesh two peers can connect to each other directly (the laptop and the GPU machine, say) and their channel never touches the hub, which before the mesh was not possible for a peer without a public origin. Nothing in the connection protocol is new for that; the mesh only makes the endpoint reachable.

### Forwards (planned)

*Not implemented yet (`SPACE_MESH_FORWARD_*`).*

Apps written against `http://127.0.0.1:<port>` of an app on another machine need no change if ai-space opens that port for them:

```
SPACE_MESH_FORWARD_NEWS=8799 hub/news-feed     # 127.0.0.1:8799 on this machine → news-feed's /api/* on the hub
```

ai-space binds `127.0.0.1:8799` and passes each request as the owner through the app proxy of the connection to that Space (`/api/peers/<space>/apps/<app>/proxy/api/*`, [peers.md](peers.md#an-apps-own-api)). The limits are that proxy's: GET and WebSocket, paths under `/api/`, and the other Space must grant the app on the connection. That is what the SSH forwards in use today carry; a forward that needs more is a capability ([events.md](events.md)) instead. Forwards work over a connection on the public origin too; the mesh only makes them fast. The Status page lists the forwards and their last error.

### Manifest (planned)

*Not implemented yet (`service.public`).*

`service.public` lists sockets an app binds outside loopback, so the contract's "binds `127.0.0.1:${PORT}` and nothing else" ([app-spec.md](app-spec.md#service)) has a declared exception rather than a silent one:

```yaml
service:
  command: bun src/main.ts
  port: 8791
  health: /healthz
  public:
    - { port: 3478, protocol: udp, why: STUN for the mesh's clients }
```

The panel shows them on the app's service row and `setup` lists them as ports to open. A sync refuses two apps that declare the same public port.

## Trust boundary

- **Headscale's data is the network's root key.** Whoever has its database and keys can add nodes. It lives in the app's data directory with the workspace's permissions and goes into backups; the backup target must be treated like the `.env`.
- **The pre-auth key is the only secret that travels**, and it is single-use, tagged and short-lived.
- **The policy is defence in depth, not the gate.** A compromised peer on the mesh can open a socket to the hub's ai-space port; it still needs a connection token bound to its Space ID, exactly as over the public origin today, and gets only the scopes granted to it. The difference from today is that the port is no longer on a public hostname.
- **The control endpoint is public.** It must be: clients anywhere log in there. It exposes Headscale's API surface to the internet, behind its own key checks. The STUN port answers address queries to anyone, which is its job.
- **The operator's devices see every node's ai-space port**, and get the panel only with a login (built-in sign-in), never by being on the network.

## Failure

| Down | Effect |
| --- | --- |
| Headscale (control) | Existing connections keep working with the keys and policy they have. New machines cannot join, devices cannot log in, the policy cannot change. The mesh widget shows it down. |
| The hub's relay | Pairs with a direct path are unaffected. Pairs that needed the relay lose each other; their connections move to the fallback endpoint while one is configured. |
| The hub | All of the above, plus the hub itself. Peers connected to each other still reach each other directly. |
| A peer's client | That peer's connections move to their fallback, or show it down. |
| Clock or key expiry on an owner device | That device must log in again; tagged machines never expire. |

The tunnel stays in place until the mesh has run without it; nothing is removed in the first phase.

## What this does not decide

- **Ingress for browsers.** The panel and app hostnames for the operator's browser stay on [ingress.md](ingress.md)'s choice. Serving them without an edge needs the access layer rebuilt in the space first ([auth.md](auth.md), stage 2); the mesh does not change that.
- **A viewer on the same LAN.** A browser on the same LAN as the machine it watches or uses still goes through the hub, whether over the channel or, later, over the mesh. A direct path from the browser to the machine on a LAN needs a listener reachable beyond loopback, which is the same piece as [A second listener](#a-second-listener) and is not built.
- **Remote desktop.** It will want the mesh (a screen is the heaviest machine-to-machine stream there is) but is its own design: [desktop.md](desktop.md).
- **More than one control server**, or a tailnet shared with other people. One space, one network, one operator.

Direct open on the mesh, once listed here, is built: a package's page opens on its owner's mesh origin, a name with a certificate of its own on the owner's mesh address, for a browser on the operator's mesh devices ([router.md](router.md#the-mesh-origin), [cross-machine.md](cross-machine.md#the-mesh-road)).

## Rollout

1. **The app on the hub; the hub and one peer join.** Core (all built): the second listener, plain HTTP to a mesh address, the fallback endpoint. That peer's connection dials the mesh with the public origin as fallback: an existing connection gets it with `space connection fallback <id> https://<hub's public origin>` and its endpoint is changed by recreating it with `--endpoint http://<hub>.<base domain>:<port> --fallback …`. Measure: direct or relayed, latency, a large proxied download.
2. **Every peer joins**; `GET /api/mesh` and the Status page.
3. **Forwards** replace the SSH forwards; peers that should talk get connections to each other.
4. **Remove** the fallbacks (`space connection fallback <id> --clear`) and the access-layer exemptions for machine endpoints once a week has passed without a fallback being used (`space connection ls` shows a channel on its fallback).

## Open questions

- The relay's bandwidth on a small hub: relayed pairs pass all their traffic through it. Phase 1 measures how often a pair is relayed before anything depends on it.
- Whether `tailscale status --json` is enough for "direct or relayed" on every client version, or the core has to call `tailscale ping` for a pair it has doubts about.
- The macOS client: the App Store build and the standalone build differ in where the CLI is. `status.ts` looks for `tailscale` on the search path, then the app's own binary and the usual install locations; `SPACE_MESH_CLI` names any other.
