# Built-in sign-in

ai-space can sign its owner in by itself, so a space reachable from the network does not depend on an access layer such as Cloudflare Access for its panel. This is stage 1 of the plan in todo #181: one owner, a password set from the machine, revocable sessions, and an access policy on every route of the Space API. Cloudflare Access stays available as an outer layer.

## Modes

`SPACE_AUTH` in the workspace `.env` chooses who signs browsers in:

| Value | Who signs in | What ai-space checks |
| --- | --- | --- |
| `external` (default) | The access layer in front (Cloudflare Access), or nobody on loopback | Nothing new: the routes behave as before ([panel.md](panel.md#trust-boundary)) |
| `builtin` | ai-space, with the owner's password | Every route needs the caller its policy names (below) |

The default stays `external` until the installer and the migration path are done (stage 3), so an existing space keeps working after an upgrade. A new value other than these two stops the boot.

### Turning it on

On the server:

```bash
space auth init               # asks for the password twice, without echo
# or, from a script:  printf '%s\n' "$PASSWORD" | space auth init --password-stdin
```

Then set `SPACE_AUTH=builtin` in `~/.ai-space/.env` and restart ai-space. The order does not matter: under `builtin` with no owner yet, every management route answers 401 with `"auth": "uninitialized"` and the panel says to run `space auth init`. There is no route that sets the first password, so a visitor from the network cannot claim the space before its operator does.

With Cloudflare Access still in front, the owner signs in twice (Access, then ai-space). That is intended for now; trusting a verified Access identity instead is later work and is never done by reading an unverified header.

## The owner and sessions

- One owner per space. No registration, no other accounts yet.
- The password is stored as an Argon2id hash (`Bun.password`) in `auth_owner` in `space.db`. It is never passed as a command argument, logged, or written to `.env`. At least 8 characters.
- A sign-in creates a random 256-bit session token. The browser holds it in the `space_session` cookie (`HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` when the request came over HTTPS). `auth_sessions` stores only its SHA-256, with its creation, expiry (30 days after sign-in) and last-seen instants (Unix milliseconds, [time.md](time.md)) and the client's user agent.
- Failed sign-ins: 5 per client within 15 minutes, then that client waits; 50 across the whole space within 15 minutes, then everyone waits. The client is the connecting address plus `CF-Connecting-IP`/`X-Forwarded-For`, which a caller can vary, so the space-wide limit is the real bound. The answer to a wrong password is the same whatever was wrong. The limits live in memory and start over on a restart. A caller that keeps failing can lock the owner out of the web sign-in for a quarter of an hour; the CLI on the machine still works.
- Sign-in, sign-out and the password change are `POST`s and go through the same-origin check of the whole route table (`guardBrowserWrites`), so another site cannot sign the browser in or out.

| Action | Effect on sessions |
| --- | --- |
| `POST /api/auth/logout` | ends this session, clears the cookie, and ends every assistant session on the direct origin ([assistant.md](assistant.md#signing-in-on-the-direct-origin)) |
| Change password in the panel (`POST /api/auth/password`) | keeps this session, ends every other one |
| `space auth reset-password` on the machine | ends every session |
| `space auth revoke-sessions` on the machine | ends every session |
| Revoke one in the panel (`DELETE /api/auth/sessions/:id`) | ends that one |

An assistant session on an app's direct origin also counts only while the panel session that opened it is live, so each of the actions above ends the ones it opened. A session is checked when a request arrives, including the request that opens an SSE stream or a WebSocket (chat streams, events, the terminal). A stream that is already open is not cut when its session ends; it ends when it closes, and the next request needs a live session. Signing out or a session ending never stops work already started: chat turns and task runs are background runs ([panel.md](panel.md#chat)).

## Access policy

Each route table is composed with a policy in `src/index.ts`; a key overrides it where a table mixes callers. A route without a policy gets `owner`.

| Policy | Who passes | Routes |
| --- | --- | --- |
| `public` | anyone | `/hooks/:id` (a webhook: it checks its own signature, [hooks.md](hooks.md)), `/api/auth/session`, `/api/auth/login`, `/api/auth/logout`, `/healthz`, `/api/space` (what the service is; its id and name only for the operator, [editions.md](editions.md#service-identity)), the page shell and its static files, `/api/chat/widget.js` and `.css`, `/_space/ui.css`, `/_space/usage.js`, `/_space/usage/beat`, `/_space/feedback.js`, `/_space/feedback/config`, `/_space/feedback/recent`, `/_space/feedback` (the feedback button; each checks the router's `X-Space-App` and the owner's switches, [feedback.md](feedback.md#trust)), `/_space/direct` (the direct origin's probe: this Space's id, through the router only, [router.md](router.md#the-direct-origin)), `/_space/preview/check` (whether a Develop page's token is live and which panel origin it was made for, [develop.md](develop.md#picking-an-element)) |
| `self` | the route's own strict check | `/_space/assistant.js` and `/_space/assistant/*` (the assistant on app pages: the router's `X-Space-App` with its key or the package gateway's session, the page's own origin, and the access layer's login or, on a direct site, the session the panel handed over, [assistant.md](assistant.md#trust)), `/_space/talks` (a conversation an app's page starts: the same check, [talks.md](talks.md#on-the-page)), `/api/auth/device/session` (a device credential), `/api/delegations/*` and `/api/worktrees/*` (the owner, or the turn that delegated or works in the worktree), `/api/peer/*` (the hub's `SPACE_HUB_TOKEN`; this includes `POST /api/peer/connections/adopt`, by which a hub on that channel has this Space open a connection back to it, HTTPS only, [peers.md](peers.md#trust-boundary)), `/api/connections/channel` (a package connection's token and space id), `/api/work/outside` (the hooks of the Claude Code plugin: a token of their own, good for nothing else, [work.md](work.md#how-it-is-made)), `/api/model-gateway/*` (the built-in model gateway: a token ai-space issued to a process it started, from loopback with no proxy in between, whatever `SPACE_AUTH` is; [model-gateway.md](model-gateway.md#who-may-call-it)). Over a connection the `/api/peer/*` handlers are not reached as HTTP routes at all: the channel's `peer` operation calls them, each under the scope the connection grants ([app-packages.md](app-packages.md#peer-scopes)), and nothing else of the route table is reachable that way. |
| `app` | the owner, the operator token, an app's `SPACE_APP_TOKEN`, an external consumer's key | tasks and events (`createRoutes`), the bus, notify, model, chat, speech (`/api/speech/*` and the older `/api/voice*`), and `/api/peers/:peer/apps/:app/proxy/*` (an app's `/api/` paths on a peer, which an app here could reach on this machine's ports anyway; over a package connection only the owner and the app of the same name, [peers.md](peers.md#an-apps-own-api)), and the agent routes under `/api/agents/:app/:agent/` and `/api/peers/:peer/agents/:app/:agent/` (an app reaches its own agents, and every app's, on the peers too, only when `SPACE_AGENT_CALLERS` lists it); each route then decides what that caller may do, as before |
| `app-read` | as `app` for `GET`/`HEAD`; `owner` otherwise | `/api/apps`, `/api/apps/:app`, `/api/peers/:peer/apps/:app`, `/api/services`, `/api/peers`, `/api/agents`, `/api/checks`, `/api/panel/packages/apps/:app/checks/:check`, `/api/space/uptime`, `/api/ops`: what apps such as ai-usage, ai-spark and voice-chat read today |
| `owner` | the owner's session, a device credential, or the operator token | everything else: the panel (`/_space/open/:app`, which opens an app signed in on its direct origin, also refuses every bearer itself: only the owner's session gets a ticket, [assistant.md](assistant.md#signing-in-on-the-direct-origin)), settings, chat with agents, the terminal, packages, storage, backups, logs, services, shortcuts, the router, usage. The package connection routes and `POST /api/peers/:peer/migrate` (`space peer migrate`, which creates a connection and may print its token) also check the operator credential themselves (`isOperator`), whatever `SPACE_AUTH` is |

Rules the gate (`src/space/auth/gate.ts`) holds:

- A bearer token that is not the operator's, nor an app's or consumer's where the policy allows those, is a 401, even when a valid session cookie comes with it. A forged `Authorization` header never reads as "no token".
- A request with no credential gets 401 JSON (`"auth": "signed-out"` or `"uninitialized"`); a page navigation (`Sec-Fetch-Mode: navigate`) is sent to `/?next=<path>`, and the panel returns there after signing in when the path is on the same origin.
- <a id="the-spaces-manager"></a>**The Space's manager.** The routes that change what the Space runs on (the model gateway's settings, `POST /api/model/runtimes`, `/api/model/status/probe` and `/api/model/readiness`, the CLI sign-ins, `/api/model/login`, and the installs, `/api/model/install`) check for themselves in both modes (`src/space/auth/manager.ts`): the owner's session, a device credential or the operator token, or, under `external` with no operator token, a request without a bearer. A bearer that is anything else is refused there too: an app's token, a turn's run token, a consumer's key and a hub's token get a 403, an unknown one a 401. Under `external` with `SPACE_API_TOKEN` set the panel's own requests carry no bearer, so they get a 401 and the page says to turn on the built-in sign-in.
- A request let through by the owner's session is marked, and `isOperator` and `identify` (`src/space/auth/caller.ts`) count it as the operator. So a session can do what the operator token can, and an app token cannot reach an `owner` route.
- The operator token is never empty under `builtin`: with no `SPACE_API_TOKEN` in `.env`, ai-space writes one to `<workspace>/run/operator-token` (mode 0600). The CLI reads that file when it talks to a space on this machine (loopback, or one of the machine's own addresses) and has no other token, so `space …` on the machine keeps working. Being able to read the file is the local permission; a request from loopback without a credential is refused like any other, because the tunnel's requests come from loopback too.
- A static route value (a page bundle, a fixed `Response`) has no handler to guard, so it must be `public`; anything else stops the boot.
- Settings → Model gateway's routes (`/api/model/gateway` and everything under it, [model-gateway.md](model-gateway.md#routes)) are `owner`, and their handlers also refuse an app's `SPACE_APP_TOKEN` and an external consumer's key with 403 in every mode, including `external` with no `SPACE_API_TOKEN`, where any other caller counts as the operator. They write `gateway.yaml`, `runtimes.yaml` and model keys in `.env`; no answer of theirs carries a key. Loopback alone is not trusted for them: tunnel traffic arrives from loopback too.

## Host names

In both modes, the Space API answers only names it knows (`src/space/auth/hosts.ts`). The same-origin check on writes compares `Origin` with `Host`, and under `external` with no `SPACE_API_TOKEN` a request without a token is the operator. A page on another site whose owner points its name at 127.0.0.1 (DNS rebinding) passes both, because its `Origin` and `Host` are its own name. So a request for an unknown name is refused with 421, unless it carries a credential this space issued (the operator, hub, device, app or consumer token).

Known names are: any IP address, `localhost` and `*.localhost`, `SPACE_PANEL_HOST`, `SPACE_DOMAIN` with its subdomains, and each entry of `SPACE_ALLOWED_HOSTS` (comma or space separated; `*.example.com` covers subdomains). A name under `SPACE_DIRECT_DOMAIN` or `SPACE_MESH_DOMAIN` never is, even when one of those covers it: the direct and mesh sites have no access layer in front ([router.md](router.md#the-direct-origin), [router.md](router.md#the-mesh-origin)). Routes whose policy is `public` or `self` (`/healthz`, sign-in, `/api/peer/*`, package connections) are not checked: they need no secret, or check their own. The delegation and worktree routes are `self` routes that take a request without a token as the owner; they refuse such a request for an unknown name with the same 421. A refused name is logged once, so a space reached through a tunnel hostname that is not set as `SPACE_PANEL_HOST` shows what to add; the page says it as well ([unified-shell.md](unified-shell.md#connection)). Over the private network ([mesh.md](mesh.md#a-second-listener)) a connection's channel arrives for a mesh address or name; it is a `self` route, which the check does not apply to, so no mesh name needs listing, and the second listener serves nothing else. A userspace mesh client hands its inbound connections to loopback, where under `external` with no `SPACE_API_TOKEN` a caller without a token is the operator: run such a client only with `builtin`.

## Listening beyond this machine

`external` trusts whatever is in front of ai-space, so it belongs on loopback (`SPACE_HOST=127.0.0.1`, the default). With `SPACE_HOST=0.0.0.0`, `::` or a LAN address and `external`, every machine that reaches the port uses the panel and its agents without a sign-in; `SPACE_API_TOKEN` protects the API's operator routes, not the panel. ai-space starts, and warns in its log (`[auth] WARNING`). Turn on `builtin` before you open the port.

## Behind a reverse proxy

A proxy of your own (nginx, Caddy, Traefik) in front of ai-space must pass on the name the browser asked for: either the original `Host` header, or that name in `X-Forwarded-Host`. Every write of the panel, the sign-in first, is compared with it (`sameOrigin`, `src/space/auth/caller.ts`), so a proxy that puts its upstream's address into `Host` and sends nothing else has them all refused with 403; the sign-in card says so. Caddy and Cloudflare Tunnel keep `Host` by themselves. In nginx:

```nginx
location / {
  proxy_pass http://127.0.0.1:8700;
  proxy_http_version 1.1;
  proxy_set_header Host $http_host;              # with the port, as the browser sends it
  proxy_set_header X-Forwarded-Proto $scheme;    # https: the session cookie is marked Secure
  proxy_set_header X-Forwarded-For $remote_addr;
  proxy_set_header Upgrade $http_upgrade;        # the terminal's socket
  proxy_set_header Connection "upgrade";
  proxy_buffering off;                           # answers and lists are streamed
}
```

With `Host` kept, the name must also be one this space knows ([Host names](#host-names)): set it as `SPACE_PANEL_HOST` or in `SPACE_ALLOWED_HOSTS`. The panel is served at the root of a name; a path prefix (`example.com/space/`) does not work.

## The panel

`src/web/Auth.tsx`. When `GET /api/auth/session` says `builtin` and not signed in, the panel shows only the sign-in card. When a session ends while the page is open, the next API call's 401 opens the card over the page: what was open stays open, and the page carries on after signing in ([below](#a-sign-in-that-expired)). Settings has an Account section under `builtin`: change password, the live sessions with their last activity, sign out one, sign out.

### A sign-in that expired

`src/web/gate.ts`. An access layer in front of the Space (`external`) answers an expired session with a redirect to its login on another site. A `fetch` cannot follow that, and the page sees a network that failed. So when a request to the Space's API fails, the page asks `GET /api/auth/session` without following a redirect: the route is public and never redirects by itself.

| Answer | Meaning |
| --- | --- |
| a redirect, 401 or 403 | the layer wants a sign-in, as the clients read it too |
| `builtin` and not signed in | the Space does: its card opens |
| none, or a tunnel's error page | an outage, and the page goes on trying ([panel.md](panel.md#following-over-a-poor-network)) |

- **While a sign-in is wanted** no request of the page goes out to `/api/*`; each fails as it would have. Only the question is asked again, every 30 s at most and when the page is shown again, since the person may sign in in another tab. After the sign-in everything the page follows is had again at once.
- **At an access layer** the shell's line says that the sign-in has expired, with "Sign in again" ([unified-shell.md](unified-shell.md#connection)). It loads the same address again, so that the layer shows its login and then the page. The layer never sees the part after `#`; the tab keeps it (`sessionStorage`) and puts it back. What is typed and what was not sent are kept as for any page that goes.
- A layer that answers with a login page of its own and status 200 is not recognised.

## Device credentials

A client that is its own device holds a device credential instead of the owner's password.
`space auth device-add <name>` on the machine makes one and prints the token (`spd_…`) once;
`auth_devices` keeps its SHA-256, a name, and when it was made and last seen. Under `builtin` a
bearer device token passes the gate as the owner, with or without an owner password set. `POST
/api/auth/device/session` with it opens an ordinary session for the device's web view and sets the
cookie. `space auth device-revoke <id>`, or `DELETE /api/auth/devices/:id`, ends it; the sessions it
opened live on until they are revoked or expire, like any other.

A device paired by a QR code or a link holds the same credential, as a cookie of the remote entry
([remote.md](remote.md)). There it opens no session of its own, and removing it ends all it has open.

## Clients

The iPhone client sends the cookies of its WebKit store with its own HTTP calls, and the desktop client those of its Electron session ([electron-desktop.md](electron-desktop.md#signing-in)); both treat a 401 or a redirect as "sign-in required", which opens the panel in the web view. The built-in sign-in sets an ordinary cookie there, so the same flow applies; verifying it on each client (API, SSE, WebSocket, app pages) is stage 2.

## API

| Route | Policy | Body / answer |
| --- | --- | --- |
| `GET /api/auth/session` | public | `{ mode, initialized, signedIn, session? }`; under `external` only `{ mode }` |
| `POST /api/auth/login` | public | `{ password }` → `{ session }` and the cookie; 401 wrong password, 429 with `Retry-After`, 409 no owner yet |
| `POST /api/auth/logout` | public | ends the cookie's session |
| `POST /api/auth/password` | owner (a session) | `{ current, next }` → `{ revoked }` |
| `GET /api/auth/sessions` | owner | `{ sessions: [{ id, createdAt, expiresAt, lastSeenAt, userAgent, current }] }` |
| `DELETE /api/auth/sessions/:id` | owner | ends one session |
| `POST /api/auth/sessions/revoke-others` | owner | ends every session but this one |
| `POST /api/auth/device/session` | self (a device credential) | `{ device, session }` and the cookie |
| `GET /api/auth/devices` | owner | `{ devices: [{ id, name, createdAt, lastSeenAt }] }` |
| `DELETE /api/auth/devices/:id` | owner | revokes one device credential |

Under `external` the routes other than `session` answer 404.

## CLI

`space auth` works on `space.db` directly, with or without ai-space running:

| Command | Does |
| --- | --- |
| `space auth status` | the mode, whether the owner is set, live sessions, the operator-token file |
| `space auth init [--password-stdin]` | sets the owner's password the first time; refused afterwards |
| `space auth reset-password [--password-stdin]` | a new password, every session ended |
| `space auth revoke-sessions [--yes]` | every session ended |
| `space auth device-add <name>` | a device credential; the token is printed once |
| `space auth devices` | the live device credentials |
| `space auth device-revoke <id> [--yes]` | ends one |

## The terminal's and the desktop's passphrase

Not part of the sign-in, but kept beside it: `passphrase.ts` holds the optional passphrase check with its lockout (`PassphraseGate`) and the one-time socket tickets (`TicketBook`) that the [web terminal](terminal.md#trust-boundary) and the [remote desktop](desktop.md) put in front of a session. It works the same under every `SPACE_AUTH` mode; each service holds its own gate and its own tickets.

## Not done yet

- **App hostnames.** Under the router ([router.md](router.md)) an app's own hostname goes from the proxy straight to the app's port, without passing ai-space. The built-in sign-in does not protect those yet, so a space that publishes app hostnames still needs Access in front of them. Stage 2 adds a check route for the proxy (`forward_auth`) and a cookie the app hostnames share. Until then this document does not claim a space can go without an access layer.
- **Apps reading `app-read` routes** must send their `SPACE_APP_TOKEN`; an app that relied on loopback with no token gets a 401 under `builtin`.
- The installer's default (`builtin` for a new space), migration of existing spaces, device credentials for the Mac and iPhone clients connecting to a remote Space, more accounts and roles: stages 2 and 3 of #181. A device credential made on the machine is done (above).
