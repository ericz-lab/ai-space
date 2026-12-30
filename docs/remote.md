# Remote access: your other devices, from anywhere

`src/space/remote/`, Settings › Connect a device, and `space remote` in a terminal. Off until the person turns it on. It is the first way to reach a Space from outside; a tunnel on a domain of one's own ([ingress.md](ingress.md)) stays for those who want that.

A Space listens on its own machine and opens no port. Its own port also takes a request without a token for the owner's, because only this machine can send one ([auth.md](auth.md#modes)). So the road from outside is a second door with its own lock: the Space dials out to a relay, the relay hands it the connections meant for it, and what comes that way needs a paired device, whatever the route.

```
device ── TLS, end to end ──────────────────────────────►┐
   └─► relay :8443 (reads the server name, nothing more)   │
              ▲ one waiting connection, one per visitor    ▼
              └──────── dialled by the Space ─── remote entry (a socket file) ─► routes
```

No account, no Cloudflare, no domain and no client on the device but a browser are needed: a phone, a tablet or another computer. The page is one page for all of them; the iPhone client does the same and comes back by itself ([The iPhone client](#the-iphone-client)). What is needed is a relay on a machine with a public address, and a name under a domain that points to it. The default is `relay.ai-space.me:8443`; `SPACE_RELAY=relay.example.com:8443` names another one, which anybody can run ([Running a relay](#running-a-relay)).

## The relay

`relay.ts`, and `link.ts` on the Space's side. The relay reads the server name of a visitor's first TLS message (`sni.ts`) and passes the bytes on as they are (`splice.ts`). It holds no key of a Space and cannot read what passes; it does see which address visits which Space, when, and how much.

A Space keeps one control connection open. It names its key, signs a challenge and is told its host. For each visitor the relay sends a token over it, and the Space dials a second connection that brings the token and then carries the visitor's bytes. Both ends ping every 25 seconds and give the connection up after 70 seconds of silence; the Space dials again by itself, slower each time.

`RELAY_LIMITS` bounds what one Space or one address can take: Spaces, connections at once and a second, bytes a second, idle time. One address gets a share of a Space's connections, never all of them, and a visitor that says nothing after its first message loses its place. The Space bounds what it dials by itself too.

## Names and certificates

A Space's name is made from its key: 20 characters of the SHA-256 of an Ed25519 public key. Nobody hands names out, and nobody else can hold one. The Space is at `https://<name>.<relay>`, an app page at `https://<app>-<hash>.<name>.<relay>`.

The certificate covers both and is the Space's own (`acme.ts`, `csr.ts`): the key is made on the machine and stays there. Let's Encrypt gives it for a DNS record. The Space sends that record to the relay over its control connection, and the relay's name server (`dns.ts`) answers with it, for that Space's name only. No key to the domain is involved. It is renewed when less than a third of its life is left; a failed request waits 2 minutes, then 30 minutes, then 6 hours.

Turning remote access on means having a certificate from Let's Encrypt, under its Subscriber Agreement; the page says so. Certificates are public: the name of the Space appears in the public logs, so a name is no secret and protects nothing.

What the Space keeps is in `<workspace>/remote/`, readable by its user alone: `settings.json`, `identity.pem`, `account.pem`, `certificate.json`. Deleting the directory gives the Space a new name.

## Pairing

1. On the computer, Settings › Connect a device shows a QR code for a phone's camera, and Copy link puts what is in it on the clipboard for another computer: `https://<name>.<relay>/pair#<code>`. The code is in the fragment, which a browser sends to nobody. It works once, for five minutes.
2. The device opens it and hands the code in, with a secret it made up (its claim). Both screens show the same four digits. From then on only that claim is answered, so a device whose network lost an answer asks again without a new code, and nobody else gets in on the old one.
3. The person clicks Allow on the computer. Only then is a device credential made ([auth.md](auth.md#device-credentials)); the device gets it, for a minute after it first asks, as a cookie no script can read (`__Host-space_device`: HttpOnly, Secure, SameSite=Lax).

A code somebody photographed lets nobody in without that click, and the digits tell two waiting devices apart. New devices are allowed and removed on the computer only, never from a paired device.

Removing a device ends its credential, its app sessions and every connection through the relay, at once. The other devices connect again by themselves. A device removed by `space auth device-revoke` is noticed within three seconds.

## In a terminal

`src/cli/remote.ts`, for a Server without a screen. `space remote pair` does all of it over SSH: it turns remote access on after a yes (with the Let's Encrypt note), waits for the certificate, prints the code and the link, then the device's name and its four digits, and asks to allow it.

| Command | What |
|---|---|
| `space remote` | the state, what keeps devices out, and the devices let in |
| `space remote pair` | connects a device, turning remote access on first when it is off |
| `space remote on`, `off [--yes]` | on without a device, or off; the devices stay paired |
| `space remote remove ID [--yes]` | signs a device out at once |

**Who may answer.** Agents, tasks and apps run on the same machine and can run `space` too, and a device let in acts as the owner. So `pair` and `on`:

- go to routes for the owner alone. The Server refuses an app's token and a turn's run token there with 403 ([auth.md](auth.md#the-spaces-manager)), as it does for the other owner-only commands;
- refuse to start in the environment of a turn, a task or an app, where a command could find the operator token by itself;
- ask at a terminal: input and output have to be one, nothing piped is taken for an answer, and there is no `--yes`. An Enter pressed while the device was awaited is no answer either;
- talk only to the Space of the machine they run on.

This keeps an agent from letting a device in by accident, or because a page it read told it to. It is no wall against a program that means to: whatever runs as the same user can read the operator token, or start a terminal of its own. What an agent may do there is bounded by its permission level ([permissions.md](permissions.md#limits)). A paired device that was given the terminal has a shell on the machine, and can run this as well; that is one more reason the terminal is off until the person turns it on.

The page needs none of this where the panel can act as the owner. Under `SPACE_AUTH=external` with a `SPACE_API_TOKEN`, as `space setup` leaves a Server, it cannot, and shows the command instead.

## A new Space

A new Space offers this once (`offer.ts`): a card under the box of a new conversation, from the first conversation on, "Open this Space on your phone or another computer". It opens the page and turns nothing on. The offer ends for the whole Space, in every browser, when it is put away or followed, or when remote access is turned on. A Space that was there before has no such offer and gets none: it begins only when the first dashboards of an unused Space are made ([dashboards.md](dashboards.md)).

## When it does not work

The page and `space remote` say what is wrong and what to do (`trouble.ts`, one list for both). The Space keeps trying by itself in every case.

| What is wrong | How it is known | What to do |
|---|---|---|
| No network | no answer from the relay for 8 seconds, and its name cannot be looked up | check the connection |
| The port is blocked | no answer, though the name is found | another network, or outgoing connections to the relay's port allowed |
| The relay has a list (`not-allowed`) | its refusal | send the Space's name, shown with a copy button, to whoever runs the relay |
| New Spaces are let in a few at a time (`wait`), too many came from this network today (`address`), no place (`full`) | its refusal | wait |
| The relay blocked this Space (`blocked`) | its refusal | ask whoever runs the relay |
| Any other refusal | a word this version does not know, which is shown | update, then ask whoever runs the relay |
| Let's Encrypt's limit is reached | its answer | wait: hours, up to a few days |
| Let's Encrypt cannot be reached | the request failed | check the network, a firewall or a proxy for `acme-v02.api.letsencrypt.org` |
| Let's Encrypt refused | its answer, which is shown | read it |

A Space that was refused asks again every ten minutes, and at once with Ask again now. A certificate is asked for again after 2 minutes, then 30 minutes, then 6 hours, and the page says when.

## The remote entry

`entry.ts`. A listener of its own, on a socket file in a directory only this user can open. It wraps every route of the Space the same way, so a new route is closed to strangers without anybody thinking of it:

- **No paired device, no answer.** An unpaired visitor gets `/pair` and what it needs. Everything else is a 401, or a redirect to `/pair` for a page visit. An operator token, an app's token and the owner's session do not open this door.
- **The route decides, not the look of the path.** A route is found by the path as it was sent, and a handler reads it with its `..` and `\` resolved. A request where the two do not agree is refused, so a path cannot pass for another one.
- **Claims are dropped.** Headers by which a proxy, an app or another Space says who is asking are removed before a route sees them.
- **Only its own pages.** Every Space on a relay is the same site to a browser, so `SameSite` does not keep them apart. The entry checks `Origin` and `Sec-Fetch-*` itself and refuses what another page sent, reads included.
- **Closed whatever the device:** the remote desktop, the machine links (`/api/peer`, `/api/connections`), service tokens, the model gateway, sign-in routes, and changing remote access itself.
- **To be read, not changed:** the machines this Space is joined to, the models' providers and keys, whose packages are trusted, the [webhooks](hooks.md) and the [chat apps](messengers.md). A device also makes no task and installs no package file: a task can be a command, which is a terminal by another name. Tasks that are there can be run, changed and stopped.
- **The terminal** is closed until the person turns it on in Settings.

A paired device otherwise acts as the owner. It can talk to the agents, and an agent can run commands within its permission mode, so a phone is let in with the same care as a second keyboard.

A webhook's address (`/hooks/…`) is behind the same lock, so none comes in through the relay: its sender is no paired device ([hooks.md](hooks.md#the-address)).

One address needs no device: a W-Page preview (`/pages/open/…`), whose signature is the permission, as on the Space's own port. A preview address somebody has stays readable until the Space restarts.

## App pages

A packaged app opens on a host of its own under the Space's name, through the package gateway ([app-packages.md](app-packages.md)), so an app's script never shares an origin with the panel. The panel opens it with a one-use address, as it does elsewhere. An app of a connected Space opens through this one too, never by a session at the other Space, which would outlive the phone's removal. An app installed from source runs on its own port outside the gateway and does not open this way.

## A phone's network

Seen twice on a real iPhone on China Mobile data on 2026-12-29: the connection opened, what the phone sent arrived at the Space, and nothing that was sent back was ever received, on every connection made in that moment, while the relay sent it again for over a minute. Connections made a little later worked. Nobody says that such a connection is dead, so a browser waits for ever; the page of `/pair` and a client have to end the wait themselves.

What helps is a short end to each try (4 to 6 seconds without a byte) and the next one on another connection. That connection has to be a new one: a browser, or a client's HTTP library, keeps connections for the next request and hands out the dead one again. A pairing can be asked again without harm, because the claim is what is answered. A write may have arrived, so it is not sent twice.

## The iPhone client

`mobile/ios` ([README](../mobile/ios/README.md#a-paired-space)). Add a Space, then Scan the code, or paste the link. The app pairs natively through `/pair/claim` and `/pair/wait`, keeps the credential in that Space's own WebKit store, and opens the shell. Its terminal, its own requests and the app pages use the same credential. It keeps the last picture of the shell on show while it connects again, and says "scan again" when the device was removed on the computer.

**Android is not done.** `mobile/android` has none of this, and whether the page `/pair` works in its web view has not been tried; a browser on the phone does. It would need:

- a scanner (CameraX with a QR decoder, or Google's code scanner where Play services are) and the paste way, with the same rules for the link;
- the two pairing requests, each on an HTTP client with an empty connection pool, and the credential put into the `CookieManager` of the Space's profile and read from there by the client's own requests;
- the host rule for a paired Space (its own name and one label below it, same port) in the client's navigation policy;
- short tries for the page load and for what the page reads. `WebView` has no way to close its pooled connections either, so the dead ones have to be used up as `Web/OldConnections.swift` does, or the client has to hand the page its answers from its own HTTP client (`shouldInterceptRequest`, which cannot stream);
- the screen that asks for a new code, on `/pair` as a page visit and on a 401 with `auth: "unpaired"`.

## Routes

`api.ts`, for the owner. From a paired device only the first one answers, without the right to change.

| Route | What |
|---|---|
| `GET /api/remote` | on or off, the state, the address, the devices; what keeps it: `problem`, `refusal` (the relay's word) with `refusalAt`, `apart` (`offline` or `blocked`), `retryAt`; `offer: true` while a new Space offers it |
| `PUT /api/remote` | `{enabled?, terminal?, offer?: false}` |
| `POST /api/remote/pairings` | a new code: `{id, url, svg, expiresAt}` |
| `GET /api/remote/pairings/:id` | how it stands: `waiting`, `claimed` (with the device and the digits), `approved`, `refused`, `expired` |
| `POST /api/remote/pairings/:id` | `{allow}` |
| `DELETE /api/remote/devices/:id` | removes a device |

## Running a relay

A relay needs a machine with a public IPv4 address, TCP 8443 and UDP and TCP 53 open to everybody, and two records at the domain:

| Name | Type | Value |
|---|---|---|
| `ns-relay.example.com` | A | the machine's address |
| `relay.example.com` | NS | `ns-relay.example.com` |

With these the relay answers for `relay.example.com` and everything below it, and the rest of the domain stays where it is.

```bash
space relay serve relay.example.com --address 203.0.113.7 --name-server ns-relay.example.com --allow spaces.txt
```

`--allow` names a file of the Spaces that may connect, one name a line, read each time one connects; `--open` lets everybody in. A Space that is not on the list shows its name in Settings and in `space remote`. `--listen`, `--dns`, `--public-port` and `--dir` change where it listens and where it keeps its certificate. It needs no workspace and no running ai-space.

`deploy/relay/ai-space-relay.service` is a systemd unit. It runs one file, built on any machine:

```bash
bun build --compile --target=bun-linux-x64 src/cli/relay-main.ts --outfile ai-space-relay
```

The file is about 100 MB. Over a slow line, `bun build --target=bun src/cli/relay-main.ts --outfile relay.js` makes one of about 1 MB, and `bun build --compile relay.js --outfile ai-space-relay` finishes it on the server.

A machine with systemd-resolved already has 127.0.0.53:53 in use, so there `--dns` is given the address of its network interface in place of 0.0.0.0.

## Limits

- The relay is trusted for the names. Whoever runs the relay and its name server could have a certificate made for a Space's name and stand in the middle. It would show in the public certificate logs. A person who does not want to trust one runs their own.
- Not on Windows yet, where the socket file and its permissions are missing.
- Apps installed from source, the remote desktop, webhooks and the links between machines do not use it. Those keep the road they have.
- Let's Encrypt gives a registered domain 50 new certificates a week, and every Space on a relay takes one. A relay for many people has to ask for more, or have its domain put on the Public Suffix List.
- The entry speaks HTTP/1.1, and a browser opens six connections at most to one host. A page keeps two of them; many tabs of the panel on one device wait for each other.
- `--open` lets one address fill the relay's places for Spaces. A relay for everybody needs a limit there first.
- Somebody with several addresses can fill the places of one Space at the relay and keep its phones out while they go on. The Space at home and the others are not touched.
- One relay, one machine: while it is down, nobody gets in from outside. The Space at home is not affected.
