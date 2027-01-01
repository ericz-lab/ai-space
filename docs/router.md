# Router: a hostname for every app without a registration

Status: implemented (`src/space/router/`). Ingress itself (why a tunnel) is decided in [ingress.md](ingress.md); this document decides what runs behind the tunnel.

## Problem

Today every app with a page needs a rule on the tunnel provider's side: hostname, target port, and an Access application in front ([install.md](install.md) steps 5, 6 and 10). Installing an app is therefore never just "clone and sync": it ends with a login to a third party and a form. A space should depend on the provider once, at install, and never again per app. The same problem exists on the second machine: its peer apps need the same forms.

Two more things follow from the per-app rule. The manifest of a public app has to name a hostname it cannot know (`url: https://my-app.example.com`), which is why `SPACE_APP_URL_<NAME>` exists; and the machine's table of "which hostname goes to which port" lives in a dashboard, where nothing in the workspace can read or rebuild it.

## Shape

One wildcard rule on the tunnel, created once: `*.example.com` to a **router** on loopback. The router is Caddy, run as a user unit next to `cloudflared`, with a configuration file that **ai-space renders** from its registry: one host block per app, `host` to `127.0.0.1:<service.port>`. Installing an app means the registry changes; the registry changing means the file is rewritten and Caddy reloads. Nothing outside the machine is touched.

```
browser ── edge (TLS, Access) ── tunnel ── 127.0.0.1:8080 Caddy ──┬── 127.0.0.1:8710  app a
                                            ▲                     ├── 127.0.0.1:8720  app b
                                            │                     └── 127.0.0.1:8700  panel (optional)
                                 ai-space renders run/Caddyfile
                                 on every registry change
```

ai-space is the controller, not the proxy: it never carries app traffic (the same rule as for services and backups). The router is a program the operator installs once, like `cloudflared`, and ai-space only writes its configuration.

Rules:

- **Off by default.** `SPACE_ROUTER=none` keeps today's behaviour exactly: nothing is rendered, no unit is expected, the tile URLs are what the manifest says. A laptop never needs the router.
- **The manifest's URL decides the hostname, not the app name.** An app that names its own hostname keeps it. The app name is only the default.
- **Explicit rules keep winning.** A hostname registered on the tunnel by hand goes straight to its port and never reaches Caddy; the block Caddy holds for it is idle and harmless. Existing installs migrate app by app, or never.
- **Rendering never breaks a sync.** A failed write or reload is logged and shown on `/api/router`; the app is still registered, its tasks still run.
- **No traffic through ai-space.** The router talks to app ports directly; ai-space's own port is just another target.

## The manifest's `url`

`url` accepts one more form: a **path** (`/`, `/docs`). A path means "my page, at this path, on whatever hostname the space gives me". ai-space resolves it when the manifest is loaded, after `SPACE_APP_URL_<NAME>` (which still wins, and must be absolute):

| Space has | `url: /docs` resolves to | a viewer at this machine gets |
| --- | --- | --- |
| `SPACE_DOMAIN=example.com` | `https://<app>.example.com/docs` | `http://127.0.0.1:<service.port>/docs` |
| no domain | `http://127.0.0.1:<service.port>/docs` | the same |

A path `url` requires a `service` with a `port`; the manifest is rejected otherwise. Everything downstream (tiles, widget links, `{lang}`, the peer snapshot) sees the resolved absolute URL and does not change. An absolute `url` behaves as today. A public app can now write `url: /` and be correct on every machine.

### A viewer at this machine

A panel opened on the machine that runs the app (`http://127.0.0.1:<SPACE_PORT>`, or a desktop client on its local Space) would otherwise be sent out through the tunnel and the access layer and back. So the server decides per request: a person's client calling from a loopback address with no forwarding header (a tunnel or Caddy always adds one) is a viewer here, and the answers built for it (`GET /api/apps` and `/api/apps/:app`, widget links and payload links, chat card links in a transcript or a card answer) give the loopback form of a path `url` (third column). Every client, web or native, gets it from the same API. A person's client is told by how the request is authenticated: the owner's browser session or no bearer at all (the panel in a browser), or a device credential (the desktop and phone clients). Any other bearer is not a viewer, however local its address: an app's `SPACE_APP_TOKEN`, the hub's token, an external consumer's key, one the server does not know, and the operator token too, which the CLI, agent runs, scheduled jobs and scripts use and whose links end up in todos, notifications and messages read elsewhere (the CLI shows the public url). An app that reads another app's `url` from `GET /api/apps` with its own token, from its server over loopback, always gets the public one, since it puts it in links for its own users, who may be anywhere (`localViewer` in `src/space/auth/hosts.ts`, `personsClient` in `src/space/auth/caller.ts`). The public `url` stays for everything that is stored, sent to another machine or routed: the routing table, the peer snapshot and every `/api/peer/*` answer, the connection catalogue, feedback's `todoUrl`, notifications, and the cards a run streams to every watcher. An absolute `url` or a `SPACE_APP_URL_<NAME>` override has no loopback form, and a peer's app or one shared over a connection is never rewritten.

On loopback the router is not in front, so the page loses what it adds: the `/_space/*` paths on the app's origin (the usage beat, Fix this, the assistant; `ui.css` falls back to the app's own copy) and `X-Space-User`. That is what a Space without a domain has always given. One exception, for apps that declare `assistant:`: when the Space has a [direct origin](#the-direct-origin) and can sign a browser in there (`SPACE_AUTH=builtin`, or `external` without `SPACE_API_TOKEN`), such an app's loopback form is the panel's open entry `/_space/open/<app>?path=<path>` instead, relative to the panel like a package's `/_space/apps/<app>`, and the links derived from it are open entries for their own paths; the entry issues a sign-in ticket and sends the browser to the app's direct site, router in front, with the assistant signed in ([assistant.md](assistant.md#signing-in-on-the-direct-origin)). Every other app keeps the loopback address exactly, and without a direct origin nothing changes. An operator whose panel comes through an SSH port forward looks like loopback but cannot reach the app ports: `SPACE_LOCAL_OPEN=off` gives everyone the public `url`.

## The direct origin

The loopback form helps only a panel of this very Space. A browser on this machine that shows **another** Space's panel (the hub's, `https://space.example.com`) cannot be told apart by that Space, and the tiles of this machine's apps go out through the tunnel and the access layer and back. The direct origin is the way back in: every app under the wildcard also gets an https address that only a browser on this machine reaches, and the panel finds out for itself whether it runs here.

The operator provides, once per Space:

- a DNS-only wildcard record `*.lan.example.com` → `127.0.0.1` (not proxied: the name must resolve to loopback on every machine), any domain that is not `SPACE_DOMAIN`;
- a real certificate for `*.lan.example.com` (a DNS-01 wildcard, since nothing can reach the name to validate it), as the full chain and its key, files the ai-space user can read.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SPACE_DIRECT_DOMAIN` | unset | the names' domain; on only with `SPACE_ROUTER=caddy` |
| `SPACE_DIRECT_PORT` | `8443` | the loopback port of the https sites; not `SPACE_ROUTER_PORT` |
| `SPACE_DIRECT_CERT`, `SPACE_DIRECT_KEY` | unset | absolute paths of the full chain and the key; both must exist when ai-space starts |
| `SPACE_DIRECT_ORIGINS` | unset | more panel origins allowed to probe (comma-separated `https://` origins), for a hub this Space does not dial, such as a legacy peer's hub |
| `SPACE_DIRECT_AUTO` | on | the [near hint](#the-near-hint) this Space gives as a hub; `off` (`0`, `false`, `no`) makes it always empty, so only the opt-in probes |

A missing or bad value turns the direct origin off with a `[router]` warning; the router itself is unaffected.

**The sites.** For every `wildcard` app route, the Caddyfile gets a second site on the same label, `https://<label>.<SPACE_DIRECT_DOMAIN>:<SPACE_DIRECT_PORT>`, with `bind 127.0.0.1`, `tls <cert> <key>` and the app site's handlers: `/_space/*` to ai-space with `X-Space-App` and the router key, everything else to the app, the same access log. The panel, `explicit` and `conflict` routes get none. Then the domain's wildcard site answers its other names: its `/_space/direct` goes to ai-space with the router key and `X-Space-Road: direct` (the probe, below), and everything else to the package gateway (`SPACE_PACKAGE_PORT`, Host kept) when there is one, so a package's ticket on the direct origin arrives there ([app-packages.md](app-packages.md#direct-open)), else `no such app`. A client's `X-Space-User` and `X-Space-App` are dropped on both. `GET /api/router` shows `direct: { domain, port }` and each route's `direct` origin.

```
# a (direct)
https://a.lan.example.com:8443 {
	bind 127.0.0.1
	tls /etc/ssl/lan/fullchain.pem /etc/ssl/lan/key.pem
	handle /_space/* {
		reverse_proxy 127.0.0.1:8700 {
			header_up X-Space-App a
			header_up X-Space-Router 3f9c…
			header_up -X-Space-User
		}
	}
	handle {
		reverse_proxy 127.0.0.1:8710 {
			header_up -X-Space-User
		}
	}
	log { … the app's log … }
}

https://*.lan.example.com:8443 {
	bind 127.0.0.1
	tls /etc/ssl/lan/fullchain.pem /etc/ssl/lan/key.pem
	handle /_space/direct {
		reverse_proxy 127.0.0.1:8700 {
			header_up X-Space-Router 3f9c…
			header_up X-Space-Road direct
			header_up -X-Space-User
			header_up -X-Space-App
		}
	}
	handle {
		reverse_proxy 127.0.0.1:8702 {
			header_up -X-Space-User
			header_up -X-Space-App
		}
	}
}
```

What the site is and is not:

- **Loopback only.** The name resolves to 127.0.0.1 and Caddy binds 127.0.0.1: the browser of whoever sits at this machine, and any program running here, reach it; nothing else does. It is not a LAN listener, and another machine resolving the same name reaches its own loopback.
- **No access layer.** Nothing checks a login on this path, so there is no `X-Space-User`, and one a client sends is dropped. An app that relies on that header for who is signed in sees nobody here, as on loopback. ai-space never treats a name under the direct domain as one of its own (`src/space/auth/hosts.ts`), even when `SPACE_DOMAIN` or `SPACE_ALLOWED_HOSTS` covers it: through the `/_space/*` block only the public routes answer (the usage beat, Fix this, `ui.css`, the probe), never a panel route; the assistant answers here only where loopback without a credential is the operator anyway ([assistant.md](assistant.md#trust)).
- **A real certificate**, not a local CA: the browser trusts it as it is, and an https page on another site may `fetch` it without mixed content.

**The probe.** `GET /_space/direct` on any app's direct site, and on any other name under the direct domain (a package's), through the router only, answers `{ ok: true, spaceId }` with `Cache-Control: no-store`. It answers what came with the router key and either `X-Space-App` (an app's site) or `X-Space-Road: direct` and no `X-Space-App` (the wildcard site); ai-space's own port and every other site answer 404, and the mesh probe still takes only `X-Space-Road: mesh` (`createDirectProbeRoutes` in `src/space/router/direct.ts`). A request whose `Origin` is allowed gets `Access-Control-Allow-Origin` with that origin, `Vary: Origin` and `Access-Control-Allow-Private-Network: true`, and an `OPTIONS` preflight is answered the same way; this is the one route that answers a preflight, and every other keeps refusing a cross-site write (`crossSiteWrite` in `src/space/auth/caller.ts`). Allowed: the origin of each enabled outgoing connection's url (the hubs this Space dials), `https://<SPACE_PANEL_HOST>`, and `SPACE_DIRECT_ORIGINS`. Another origin gets the answer without CORS headers, which its page cannot read.

**The panel.** `GET /api/apps` gives each local app with a direct site `direct: { url, space }`: its public `url` with the origin swapped (path, query and placeholders kept) and this Space's id. It passes unchanged through the peer snapshot and a hub's merge, and the loopback rewrite above does not touch it. While no app of this Space has a direct site, each of its packages with a page carries `direct: { url, space }` instead, `url` being the package's own origin there (`https://<origin label>.<SPACE_DIRECT_DOMAIN>:<port>`, the name a ticket would use), so a Space with only packages still has a url to probe. A shared package's tile carries `spaceId`, its owner's id. A connected Space's catalogue carries its direct origin as `directOrigin` (`https://<domain>:<port>`, sent while its package gateway has one, read as strictly as `meshOrigin` below), and its shared pages' tiles get `direct: { url, space }` from it, computed with the same origin label; an older Space sends none, and the field is ignored by an older hub. In a browser that opted in (Settings › General › "Open apps of this computer directly", kept in `localStorage`, off by default; [panel.md](panel.md)), on an https page not on loopback, the panel fetches `/_space/direct` on one direct url per Space, with a 3-second limit, and takes the Space as this machine only when the answer's `spaceId` is that Space's. Without the opt-in it probes the same way the Spaces the hub names as [near](#the-near-hint). Inside a host that offers a direct check (the desktop client, [panel.md](panel.md#a-hosts-direct-check)) the panel asks the host instead of probing, whatever the setting, and Settings shows no switch. The result holds five minutes in the tab and is asked again when the tab becomes visible after that; a failure is silent. For a confirmed Space, every link the panel renders or opens on one of its apps' public origins (tiles, the library and the command box, widget titles, items and blocks, chat cards, inbox links) goes to the direct origin instead, and its shared packages open with `?local=1` (`src/web/direct.ts`). An app of the panel's own Space that declares `assistant:` carries `direct.open` (`/_space/open/<app>`, under `SPACE_AUTH=builtin`), and its links go through that entry with their path instead, which signs this browser in on the direct site for the assistant ([assistant.md](assistant.md#signing-in-on-the-direct-origin)); a hub drops a peer's `open`, so a peer's app opens on its direct origin without the assistant.

**The prompt.** Chromium treats a public page's request to a loopback name as a local network access and asks once per site (the panel's origin) whether to allow it. That is why the setting is off by default, and why without it the panel probes only a Space the hub names as [near](#the-near-hint): a viewer on another device must not be asked about a network that is not theirs. Denied, the probe fails and the links stay public. Other browsers may block it silently, with the same result.

**Renewing the certificate.** Caddy reads the files when it loads its configuration, and a renewal under the same names leaves the Caddyfile unchanged, which a plain reload skips. After the files are replaced, `space router sync` (`POST /api/router/sync`) reloads with `caddy reload --force`; a restart of ai-space or of the Caddy unit does it too. Hook it into the renewal (certbot's `--deploy-hook`, acme.sh's `--reloadcmd`).

### The near hint

The opt-in protects a viewer on another device from a prompt about a network that is not theirs. A hub can tell the usual case apart: the browser of a person at machine M and M's own connection to the hub come from the same network address (one home or office behind one public address). `GET /api/direct/near` on the hub answers `{ spaces: [...] }`, the ids of the Spaces with a live incoming connection whose address is on the same network as the caller's, and the panel probes those Spaces' direct sites without the switch. The probe still decides; the hint only says where to ask.

- **The addresses.** A client's address is `CF-Connecting-IP`, else the first `X-Forwarded-For`, else the socket's peer (`clientAddress` in `src/space/router/near.ts`, the same headers the sign-in limiter reads). An incoming connection's is taken from its WebSocket upgrade and kept in memory with its channel, dropped when the channel closes (`PackageLinks.near`); it is never stored, logged or returned by any route.
- **The same network** (`sameNetwork`): two IPv4 addresses that are equal, or two IPv6 addresses in the same /64; an IPv4-mapped IPv6 address counts as IPv4. Different families, an empty or unparsable address, and loopback or unspecified ones (what every client looks like behind a proxy that names none) are not.
- **Who gets an answer.** Only a person's client, as for the [loopback form](#a-viewer-at-this-machine): a browser session or a device credential. An app's token, the operator token, a hub's or a peer's get an empty list, and so does everyone under `SPACE_DIRECT_AUTO=off`. A forwarded header the client wrote itself can at worst make its own panel probe, which is what the switch does.
- **The panel** reads it once per five minutes in a tab, only on a page that may probe, with the switch off, outside a host's direct check, and while the app list names a Space with a direct site. A hub without the route (an older version) answers 404, which is an empty set.

## The mesh origin

The direct origin reaches this machine only from itself. A device of the operator's on the [mesh](mesh.md) (a laptop away from home, a phone) reaches it too, but opens a package through the public wildcard and back, or through the connection channel ([cross-machine.md](cross-machine.md#the-roads)). The mesh origin is the road between them: the package gateway gets an https address that only a node of the mesh reaches, and the panel finds out for itself whether the browser is on the mesh. It is built like the direct origin, for packages only (a spec-1 app's page has no site here).

The operator provides, once per machine:

- a DNS-only wildcard record `*.box.mesh.example.com` → this machine's mesh (tailnet) address (`100.64.x.x`); the domain is this machine's own, since a wildcard covers one label, and it is neither `SPACE_DOMAIN` nor `SPACE_DIRECT_DOMAIN`;
- a real certificate for `*.box.mesh.example.com` (a DNS-01 wildcard), as the full chain and its key, files the ai-space user can read.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SPACE_MESH_DOMAIN` | unset | this machine's domain on the mesh; on only with `SPACE_ROUTER=caddy` and a package gateway (`SPACE_PACKAGE_PORT`) |
| `SPACE_MESH_PORT` | `8443` | the port the site binds on the mesh address; not `SPACE_ROUTER_PORT`, and may be `SPACE_DIRECT_PORT` (another address) |
| `SPACE_MESH_CERT`, `SPACE_MESH_KEY` | unset | absolute paths of the full chain and the key; both must exist when ai-space starts |

A missing or bad value turns the mesh origin off with a `[router]` warning; the router and the direct origin are unaffected. Without `SPACE_PACKAGE_PORT` it is off too, said once at boot.

**The site.** One site, `https://*.<SPACE_MESH_DOMAIN>:<SPACE_MESH_PORT>`, with `bind <mesh address>` and `tls <cert> <key>`: `/_space/mesh` goes to ai-space with the router key and `X-Space-Road: mesh` (the probe, below); every other path and name goes to the package gateway, `Host` kept. No access layer is in front, so a client's `X-Space-User` and `X-Space-App` are dropped on both. `GET /api/router` shows `mesh: { domain, port, address }`, `address` while the site is in the file Caddy last loaded.

```
# the mesh origin
https://*.box.mesh.example.com:8443 {
	bind 100.64.0.5
	tls /etc/ssl/mesh/fullchain.pem /etc/ssl/mesh/key.pem
	handle /_space/mesh {
		reverse_proxy 127.0.0.1:8700 {
			header_up X-Space-Router 3f9c…
			header_up X-Space-Road mesh
			header_up -X-Space-User
			header_up -X-Space-App
		}
	}
	handle {
		reverse_proxy 127.0.0.1:8702 {
			header_up -X-Space-User
			header_up -X-Space-App
		}
	}
}
```

**The address.** Caddy is never handed an address it cannot bind: a failed reload would hold back every app's routes. The site is rendered only while the mesh client reports this node's own IPv4 address ([mesh.md](mesh.md#knowing-the-network-srcspacemesh)) and that address is one of this machine's interfaces. A userspace client has none: then the road is off, logged once per address. The address is read every 30 seconds, as the [second listener](mesh.md#a-second-listener) does (`MeshRoad` in `src/space/router/mesh.ts`); a change re-renders through the router's own sync, so the Caddyfile keeps one writer. Should Caddy still refuse a file with the site, the router writes it again without the site, so the apps' routes load, and leaves the site out until the address changes; a failure that the file without the site has too (Caddy down) does not count against it. The package gateway hands out tickets on the mesh origin only once a sync that wrote the site succeeded, and stops when it goes (`Router.meshOrigin`).

What the site is and is not:

- **Reachable from the mesh.** Every node the [policy](mesh.md#policy) lets reach this machine's port can open a connection to it. It serves only the package gateway and the probe, never the panel or the Space API, which stay where [mesh.md](mesh.md#a-second-listener) put them.
- **The gateway stays closed.** A request needs a session made from a ticket, as on every other origin; the probe is the one unauthenticated path, and it names only the Space. ai-space never treats a name under the mesh domain as one of its own (`src/space/auth/hosts.ts`), for the same reason as the direct domain.
- **A real certificate**, so the page is a secure context: the session cookie is `Secure`, and the microphone and the clipboard work.

**The probe.** `GET /_space/mesh` on any name under the mesh domain answers like `/_space/direct`: `{ ok: true, spaceId }`, `Cache-Control: no-store`, the same CORS and private network headers, the same preflight, and the same allowed origins, plus any page on loopback: the panel of a Space on the viewer's own machine, as the desktop client opens it. It answers only what came through the mesh site: the router key with `X-Space-Road: mesh` and no `X-Space-App`. Every app site sets `X-Space-App` with the key and the mesh site drops a client's, so no other site and no client of ai-space's own port passes for it (`createDirectProbeRoutes` in `src/space/router/direct.ts`).

**The panel.** `GET /api/apps` gives each package of this Space with a page `mesh: { url, space }` while the site is up: `url` is the package's own origin there, `https://<origin label>.<SPACE_MESH_DOMAIN>:<port>` (the name a ticket would use), and `space` this Space's id. A connected Space's catalogue carries its mesh origin as `meshOrigin` (`https://<domain>:<port>`; not the planned `mesh` field of [mesh.md](mesh.md#knowing-the-network-srcspacemesh), which would describe the node), and its shared pages' tiles get `mesh: { url, space }` from it, computed with the same origin label; an older Space sends none, and there is nothing to probe. A legacy peer's snapshot passes the field on unchanged with the rest of its app views. In a browser that opted in (Settings › General › "Open apps over the mesh", kept in `localStorage`, off by default; [panel.md](panel.md)), on an https page or one on loopback (the desktop client's own Server), the panel fetches `/_space/mesh` on one mesh url per Space, with a 3-second limit and the same five-minute hold, and takes the Space as reachable over the mesh only when the answer's `spaceId` is that Space's. A confirmed Space's package entries then get `?mesh=1`: `/_space/connections/<id>/apps/…` of a connection to it, and `/_space/apps/…` when it is the panel's own Space. A Space the direct probe confirmed as this machine keeps `?local=1` and gets no `?mesh=1` (`meshLinks` in `src/web/direct.ts`).

**The open.** `?mesh=1` on `/_space/apps/<app>` gives a ticket on the mesh origin when there is one (after the loopback and the direct origin, before the public one). On `/_space/connections/<id>/apps/<app>` the opening Space asks the owner with `road: "mesh"` ([app-packages.md](app-packages.md#direct-open)).

## Routing table

From the registry, for every app that has a `service.port` and a `url` whose host is not a loopback address, one route:

| Field | Value |
| --- | --- |
| `app` | app name |
| `host` | hostname of the resolved `url`, lowercased |
| `target` | `127.0.0.1:<service.port>` |
| `status` | `wildcard` when `host` is exactly one label under `SPACE_DOMAIN` (`a.example.com`, not `a.b.example.com`, which the free wildcard certificate does not cover); `explicit` otherwise, meaning the hostname needs its own tunnel rule to arrive here |

Two apps resolving to the same host is a conflict: the first by app name gets the route, the other is listed with `status: conflict` and logged. Apps without a service, manifest-only link apps, `archived` apps, and apps whose URL is on loopback produce no route. `paused` apps keep their route (the page may still be useful). The panel's own hostname is added as a route to `127.0.0.1:<SPACE_PORT>` when `SPACE_PANEL_HOST` is set, so an install can put everything behind the one wildcard rule; leaving it unset keeps the panel on its own tunnel rule, which also keeps the panel reachable while Caddy is down.

## Caddyfile

Rendered from the table by a pure function (`caddyfile.ts`), deterministic, so the file is rewritten only when its content changes. Shape:

```
# Written by ai-space from its registry; edits are overwritten. See docs/router.md.
{
	admin unix//home/u/.ai-space/run/caddy.sock
	auto_https off
	default_bind 127.0.0.1
}

# a
http://a.example.com:8080 {
	handle /_space/* {
		reverse_proxy 127.0.0.1:8700 {
			header_up X-Space-App a
			header_up X-Space-Router 3f9c…
		}
	}
	handle {
		reverse_proxy 127.0.0.1:8710 {
			header_up X-Space-User {header.Cf-Access-Authenticated-User-Email}
		}
	}
	log {
		output file /home/u/.ai-space/logs/router/a.log {
			roll_size 10MiB
			roll_keep 3
		}
	}
}

http://:8080 {
	respond "no such app" 404
}
```

- `auto_https off` and `http://` addresses: TLS is the edge's job; Caddy never touches 80 or 443 and needs no root on any OS.
- `default_bind 127.0.0.1`: every site listens on loopback only, reachable from the tunnel and nothing else. Conflicting apps are left out of the file.
- The admin endpoint is a unix socket in the workspace `run/` directory, so `caddy reload` works the same way on Linux and macOS and nothing listens on a TCP port for it.
- `X-Space-User` hands the app the login that Access verified, without the app parsing a JWT. The header is set by the edge and an app should trust it only behind the edge.
- `/_space/*` on every app's hostname goes to ai-space itself (`SPACE_PORT`) with `X-Space-App` set to the app: the usage heartbeat script and its beats ([usage.md](usage.md#heartbeat)), the Fix this button ([feedback.md](feedback.md)) and the assistant ([assistant.md](assistant.md#routes), which also wants the access layer's `Cf-Access-Authenticated-User-Email` that reaches it on this path). The page calls its own origin, and the app name is the router's, not the page's. `X-Space-Router` carries a key ai-space makes at each start; ai-space reads `X-Space-App` only when that key comes with it, so a client that reaches `SPACE_PORT` directly cannot name an app. The key is why the Caddyfile is rewritten at every start, and why it is readable by its owner only. The panel's own site (`SPACE_PANEL_HOST`) has no such block and drops a client's `X-Space-App` (`header_up -X-Space-App`).
- The last block answers hostnames that arrive through the wildcard but belong to no app: `no such app` with a 404, or, when `SPACE_ROUTER_FALLBACK` is set, that loopback port with `X-Space-User` set and a client's `X-Space-App` dropped. The fallback is for a server that answers many names of its own, such as an app with one page per subdomain, or the package gateway (`SPACE_PACKAGE_PORT`) when `SPACE_PACKAGE_BASE_URL` is the router's own domain, so the gateway's `<app>-<hex>.<domain>` names arrive through the same wildcard (connected Spaces then open this one's shared apps [directly](app-packages.md#direct-open)). App hostnames still win, since Caddy matches a named site before the hostless one. It is the operator's setting, not a manifest field, because whatever listens there receives every unknown name under the wildcard.
- With the [direct origin](#the-direct-origin) and the [mesh origin](#the-mesh-origin) on, their https sites come before this last block.
- Tabs, not spaces: the Caddyfile formatter's convention.

## Rendering and reload

`router.ts` owns a `Router` with `sync()`: build the table, render, compare with the file on disk, write if different, then `caddy reload --config <file> --adapter caddyfile --address unix/<sock>`. `sync()` is called on boot after discovery, and after every `provision` and every removal (panel uninstall, `onGone`); calls are coalesced with a short debounce so a boot with thirty apps reloads once. The result of the last attempt (`at`, `ok`, `error`) is kept in memory for the API. When `SPACE_ROUTER=none`, `Router` is a no-op whose table still exists (the API can show what would be routed).

A reload is also retried on the next sync after a failure, even when the file did not change, so a Caddy that was not up yet is caught up by the next app. `caddy.ts` is the backend: `write(text)`, `reload()`, `installed()`. It takes its shell runner as a dependency so tests use a fake. The binary is `caddy` on `PATH` (the ai-space unit's `PATH` includes `~/.local/bin`), overridable with `SPACE_ROUTER_CADDY=/path/to/caddy`.

## Configuration

Workspace `.env`:

| Variable | Default | Meaning |
| --- | --- | --- |
| `SPACE_ROUTER` | `none` | `caddy` turns the router on |
| `SPACE_DOMAIN` | unset | the wildcard's domain; a path `url` resolves under it; required when the router is on |
| `SPACE_ROUTER_PORT` | `8080` | the loopback port Caddy binds; the wildcard tunnel rule's target |
| `SPACE_PANEL_HOST` | unset | route this hostname to the panel too |
| `SPACE_ROUTER_CADDY` | `caddy` | the binary |
| `SPACE_ROUTER_FALLBACK` | unset | a loopback port (`9071` or `127.0.0.1:9071`) that answers the hostnames no app claims, instead of the 404 |
| `SPACE_LOCAL_OPEN` | on | `off` (or `0`, `false`, `no`): a viewer at this machine gets the public `url` too ([above](#a-viewer-at-this-machine)) |
| `SPACE_DIRECT_DOMAIN`, `SPACE_DIRECT_PORT`, `SPACE_DIRECT_CERT`, `SPACE_DIRECT_KEY`, `SPACE_DIRECT_ORIGINS` | unset, `8443` | the direct origin ([above](#the-direct-origin)) |
| `SPACE_DIRECT_AUTO` | on | the near hint ([above](#the-near-hint)) |
| `SPACE_MESH_DOMAIN`, `SPACE_MESH_PORT`, `SPACE_MESH_CERT`, `SPACE_MESH_KEY` | unset, `8443` | the mesh origin ([above](#the-mesh-origin)) |

`run/` joins the workspace layout (`workspace.ts`): `run/Caddyfile`, `run/caddy.sock`. `logs/router/` holds the per-app access logs.

## API

`GET /api/router` (panel route, no token; the panel sits behind the access layer like the rest); `POST /api/router/sync` writes and reloads now, even when the file did not change (`caddy reload --force`), and answers the result:

```json
{
  "ok": true,
  "router": "caddy",
  "domain": "example.com",
  "port": 8080,
  "fallback": "",
  "file": "/home/u/.ai-space/run/Caddyfile",
  "routes": [
    { "app": "a", "host": "a.example.com", "target": "127.0.0.1:8710", "status": "wildcard" },
    { "app": "old", "host": "old.other.com", "target": "127.0.0.1:8720", "status": "explicit" }
  ],
  "lastSync": { "at": "2026-09-22T08:00:00Z", "ok": true, "changed": false }
}
```

`status: explicit` is the operator's list of hostnames that still depend on a hand-made rule. With the direct origin on, the answer has `direct: { domain, port }` and each route its `direct` site; with the mesh origin configured, `mesh: { domain, port, address }`, `address` only while its site is rendered.

## Install

Once per machine, next to the tunnel ([install.md](install.md) step 5):

1. Caddy's static binary into `~/.local/bin`, like `cloudflared`.
2. A user unit (`caddy.service` on Linux; a LaunchAgent on macOS) running `caddy run --config ~/.ai-space/run/Caddyfile --adapter caddyfile`. ai-space writes an empty but valid Caddyfile at `init` so the unit starts before any app exists.
3. On the tunnel: one public hostname `*.example.com` to `http://127.0.0.1:8080`, plus the wildcard CNAME the dashboard does not create by itself. One Access application on `*.example.com`. All three are `cf` commands in [cloudflare.md](cloudflare.md). The panel keeps its own rule and Access application, or sets `SPACE_PANEL_HOST` and joins the wildcard.
4. `.env`: `SPACE_ROUTER=caddy`, `SPACE_DOMAIN=example.com`. `setup` asks for both and checks that `caddy` is on `PATH` and its unit is active.

Installing an app afterwards is: clone, sync. Step 10's "add the hostname on the dashboard" goes away for apps under the wildcard.

## Cross-platform

Caddy is one binary on Linux and macOS; `bind 127.0.0.1` and `auto_https off` keep it root-free on both. The reload goes through the admin socket, so `router/` has no OS branch; only "how the unit is kept running" differs and lives in the install document. On a laptop with no domain the router stays `none` and a path `url` resolves to loopback, which is the correct tile there.

## Speed

The request path is the same as with per-app tunnel rules except for one loopback hop inside the machine (edge to `cloudflared` to Caddy to the app instead of edge to `cloudflared` to the app): tenths of a millisecond next to the tens of milliseconds between the browser and the edge. WebSockets and event streams pass through Caddy's `reverse_proxy` unchanged. Caddy's reload is graceful: open connections finish on the old configuration.

## Later

- **Peers under the wildcard.** A peer machine has its own tunnel and its own router; whether its apps get their own domain, a subdomain or explicit records is the naming decision left open in [ingress.md](ingress.md).
- **Per-app error page** (a 503 with the app's name while its service restarts) once services are supervised.
- **Public apps.** Everything under the wildcard is behind the one Access application; an app meant to be public still needs its own hostname outside the wildcard, or an Access bypass policy for its host.
