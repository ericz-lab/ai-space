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

`RELAY_LIMITS` (`relay.ts`) bounds what one Space, one address and everybody together can take. One address gets a share of a Space's connections, never all of them, and a visitor that says nothing after its first message loses its place. The Space bounds what it dials by itself too.

### Who gets a place

A relay may take a list of Spaces, or everybody (`--open`). Either way a Space that came in once has a **place** (`register.ts`) and always gets in again, whatever the relay is short of: only new ones are counted. There is no account and no e-mail address; the person turns one switch on.

A new Space is let in while there is

- a place: 500 of them. When all are taken, the Space that was away longest gives its place up, if that is 30 days or more. It comes back as a new one, with the same name;
- a share for its address: 3 new Spaces a day, and none for an address that has 10 connected. An IPv6 line (/64) counts as one address;
- a share of the day: 20 new Spaces;
- a certificate for it in this week ([below](#certificates-a-week)).

For the last two it waits in a queue, first come first served, and is told about when its turn is. A Space on a relay's own list is not counted by address or day. One that came in and never asked for a certificate is forgotten after a day, any other after 180 days away. An address that keeps knocking with new keys is not even answered (60 at once, then one every two seconds).

A refusal is `{error, label, at?}` (`Refusal` in `protocol.ts`), and Settings shows it as a sentence. The Space asks again by itself every ten minutes or so:

| `error` | What it means |
|---|---|
| `not-allowed` | the relay has a list, and this Space is not on it |
| `blocked` | the relay's owner blocked it; also said to one that is connected, which is cut with its visitors |
| `full` | no place is left |
| `address` | too many new Spaces from this network |
| `wait` | in the queue; `at` is about when it comes in |

### How much a Space may use

10 GB a month for each Space, counted once for what passes in either direction, and 1000 GB for the relay. That is about 330 MB a day, which should be far above what a person's panel, chats and pictures take (an estimate, not measured), and far below what a tunnel for films needs. A Space that used its amount up is slowed down, not cut off: 64 KB a second in place of 2 MB, and 24 visitors' connections in place of 192, until the first of the next month (UTC). A chat still works then; a page that is not in the phone's cache takes long. When the relay's own amount is used up, every Space is slowed down so. Each ping tells the Space what it used: `use: {bytes, of, slow, until}`. Settings and `space remote` say so while it is slowed down, and until when.

Slowed down is no hard end: 64 KB a second for a whole month is another 160 GB. What the relay's owner pays for traffic is bounded by the provider's own alarm, not by this.

### Certificates a week

Every Space has a certificate of its own, and all are under the relay's one registered domain. What Let's Encrypt allows, read on 2026-12-29:

- 50 new certificates for a registered domain in 7 days, for all accounts together; one comes back every 202 minutes ([rate limits](https://letsencrypt.org/docs/rate-limits/), of 2026-08-05).
- A renewal, the same names again, does not count there, with or without ARI. So the number bounds how many Spaces a week can be new, not how many there are.
- A name and its `*.` are one certificate. The same names get 5 a week.
- A higher number for a domain can be asked for with a form. It takes a few weeks. It is meant for hosting providers and large integrations.
- The other way is the [Public Suffix List](https://github.com/publicsuffix/list/wiki/Guidelines): on it, each Space's name would be a registered domain of its own. The list takes no entry whose only purpose is a rate limit, and generally none for small projects; it wants the request from the domain's owner and a registration that runs for more than two years.

The relay hands out **40 a week**, one back every 4.2 hours, and leaves 10 to whatever else has a certificate under the domain. A Space is let in only when one can be promised to it, so its request does not run into the limit: the Space waits in the queue before it asks the authority for anything. The promise holds for a day; after that it goes to the next, and a Space that asks late takes one that is free, or is told that there is none. The count is kept over a restart. After a yes from Let's Encrypt, `--limit certificatesPerWeek=N` raises it, and `newPerDay` with it.

### What one machine holds

Measured with `bun scripts/relay-load.ts` on 2026-12-29, on an Apple M-series Mac with Bun 1.4.5. **Not measured on Linux**, where the process itself and the kernel's part of each connection will differ.

| | |
|---|---|
| the relay alone | 14 MB (40 MB with the shared pages of its program) |
| a Space that is connected and idle | 64 KB, 3 open files |
| a visitor's connection | 25 KB, 4 open files, 0.4 ms of processor to open |
| 1 GB passed | 0.8 s of processor |
| a visitor that does not read | up to 1.3 MB, which is why these have a limit together |

For a machine with 2 GB that other services share, the relay gets 300 MB. 500 idle Spaces are 32 MB, 2000 visitors' connections 50 MB. What stands still gets 64 MB: past it the one that stood still longest is closed, as is one that does not move for a minute. 300 visitors that begin not to read in the same moment were seen to take 207 MB in all before that caught up. Above 300 MB no visitor gets in, while Spaces still do, and `MemoryMax` in the unit is above that again.

Memory would hold about 1000 connected Spaces, open files (16,384) about 2800. 500 is what this machine is given, because the line is shared and because at 40 a week it takes three months to get there. The line is held to 10 MB a second for all (`lineBytesPerSecond`), to be set below what the machine really has.

### What the relay's owner sees and keeps

The relay cannot read what passes. What it learns, and where that goes:

| | In memory | On disk |
|---|---|---|
| A Space's name, since when, last seen, whether it asked for a certificate, bytes this month | yes | `spaces.json` |
| Addresses of Spaces and visitors | while connected, and up to a day to count them; the networks (/24, /48) that visited a Space, until midnight UTC | never |
| The host name a visitor asks for, which names the app when an app page is opened | while the connection is set up | never |
| Questions to the name server | no | no |
| How often somebody was turned away, by reason | since the start | no |

`space relay status` shows this without any address, app or time of a visit. The log says when a Space gets a place, gives it up or is blocked. Whoever runs the machine could of course watch its network, and see which address visits which Space and app, and when. A Space's name says nothing about its owner, but it is public in the certificate logs.

### Abuse

An open relay gives strangers a name under its domain and a way out of a closed network. An unchanged Space shows a stranger `/pair` and nothing else, but a relay cannot tell a changed one apart: it sees only encrypted bytes. What is done:

- It is no open proxy: it dials nowhere, and passes bytes only to a Space that dialled in.
- As a tunnel it is a poor one, by the amounts and rates above.
- A page for many visitors, such as a phishing page, ends at 300 networks a day for each Space; `status` shows how many there were. A person's phones stay far below, but anybody who visits from 300 networks can shut a Space's new networks out for that day.
- `--block FILE` cuts a Space off within five seconds. That is how a complaint is answered.

What is not solved:

- Nobody notices a bad page before somebody complains or the numbers stand out. A look from outside would not find it either: a page can hide behind a path.
- A blocked person makes a new key. What stops them is 3 new Spaces a day for an address, and the queue. Somebody with many addresses can take the week's certificates, and new people wait meanwhile.
- One bad page can bring the whole registered domain into the browsers' warning lists, with everything else under it. An open relay is therefore better off under a domain used for nothing else.
- Somebody with many addresses can fill the relay's connections and keep phones out while they go on.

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
| The port is blocked | no answer, though the name is found | another network, outgoing connections to the relay's port allowed, or a proxy that leads out ([install.md](install.md#behind-a-proxy)) |
| The relay has a list (`not-allowed`) | its refusal | send the Space's name, shown with a copy button, to whoever runs the relay |
| New Spaces are let in a few at a time (`wait`), too many came from this network today (`address`), no place (`full`) | its refusal | wait |
| The relay blocked this Space (`blocked`) | its refusal | ask whoever runs the relay |
| Any other refusal | a word this version does not know, which is shown | update, then ask whoever runs the relay |
| Let's Encrypt's limit is reached | its answer | wait: hours, up to a few days |
| The relay has given out the week's certificates | its answer to the proof | wait: one comes free within days |
| Let's Encrypt cannot be reached | the request failed | check the network, a firewall or a proxy for `acme-v02.api.letsencrypt.org` |
| Let's Encrypt refused | its answer, which is shown | read it |

A Space that was refused asks again every ten minutes, and at once with Ask again now. A certificate is asked for again after 2 minutes, then 30 minutes, then 6 hours, and the page says when.

## The remote entry

`entry.ts`. A listener of its own, on a socket file in a directory only this user can open. There is no port, so nothing on the network or in a browser on this machine can dial it, no firewall asks about it, and a request through it has no address: it cannot pass for one from this machine, which the Space's own port would take for the owner's.

Windows has the same kind of socket (AF_UNIX, since Windows 10), and Bun serves and dials it there, so the entry is the same code on every system. What differs is who may connect. File modes mean nothing on Windows; the access list of the file decides, and to connect takes the right to write to it. `privateDirectory` (`host-fs.ts`) gives `<workspace>/remote/` a list of its own that names this user, SYSTEM and the administrators, and inherits nothing, and the socket and the keys made in it take that list. The workspace's place in the user's profile would do as much; one on another drive would not. If the folder cannot be closed to others, remote access does not turn on. A named pipe was no choice: `Bun.serve` does not listen on one. Neither was a loopback port, which every account and every web page on the machine can reach.

The lock is the second line, on every system: a program that does get to the socket is a stranger to it, like one from the internet.

The entry wraps every route of the Space the same way, so a new route is closed to strangers without anybody thinking of it:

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

## The Android client

`mobile/android` ([README](../mobile/android/README.md#a-paired-space)). It does what the iPhone client does, by the same rules: scan the code or paste the link, pair natively, keep the credential in the `CookieManager` of that Space's own WebView profile, say "scan again" when the device was removed. The scanner is the system's camera with ZXing's decoder, so it needs no Google Play services.

`WebView` has no way to close its pooled connections, and there were two ways round that. The client **uses the dead ones up**: a hidden empty page of the Space sends six small requests at once and gives up those that bring nothing, each with its connection. The other way, answering the page from the client's own HTTP library in `shouldInterceptRequest`, was not taken: that call is told neither the body of a write nor when the page gave a request up, and an event stream or a WebSocket cannot go through it, so the page would still have needed its own connections for the part that matters most.

## The desktop client

`desktop/electron` ([electron-desktop.md](electron-desktop.md#a-paired-space)). The link of Copy link goes into the field of a Space's address. The client pairs natively through `/pair/claim` and `/pair/wait` and keeps the credential in that Space's own Electron session, which its pages, its own requests and its app tabs share. It ends dead connections itself, comes back after sleep and a change of network, and asks for a new link when it was removed on the computer. The device list names it "Mac · AI Space".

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
space relay serve relay.example.com --address 203.0.113.7 --name-server ns-relay.example.com --allow allowed.txt
```

`--allow` names a file of the Spaces that may connect, one name a line; `--open` takes everybody, within [the limits](#who-gets-a-place). A Space that is not on the list shows its name in Settings and in `space remote`. `--block` names a file of those that may not, in either case. A change to a file counts within five seconds, also for a Space that is connected; while an allow file cannot be read, nobody comes in and nobody who is in is sent away.

`--limit NAME=N`, as often as needed, changes one of `RELAY_LIMITS`: `--limit bytesPerMonth=20gb --limit spaces=200`. `--listen`, `--dns`, `--public-port` and `--dir` change where it listens and where it keeps its certificate, the places (`spaces.json`) and the socket of its status. It needs no workspace and no running ai-space. A `spaces.json` that cannot be read stops the relay from starting: without it every known Space would have to queue again.

```bash
space relay status --dir /var/lib/ai-space-relay
```

shows the Spaces, their use, whom the relay turned away, the certificates left and the memory; `--json` gives it to a script. It reads a socket file that only the relay's user and root can open, so there is no port for it, and none of it on Windows. The log is held to 60 lines at once and one a minute after that.

Before a relay is opened to everybody, go through [dev/open-relay.md](dev/open-relay.md).

`deploy/relay/ai-space-relay.service` is a systemd unit. It runs one file, built on any machine:

```bash
bun build --compile --target=bun-linux-x64 src/cli/relay-main.ts --outfile ai-space-relay
```

The file is about 100 MB. Over a slow line, `bun build --target=bun src/cli/relay-main.ts --outfile relay.js` makes one of about 1 MB, and `bun build --compile relay.js --outfile ai-space-relay` finishes it on the server.

A machine with systemd-resolved already has 127.0.0.53:53 in use, so there `--dns` is given the address of its network interface in place of 0.0.0.0.

## Limits

- The relay is trusted for the names. Whoever runs the relay and its name server could have a certificate made for a Space's name and stand in the middle. It would show in the public certificate logs. A person who does not want to trust one runs their own.
- On Windows the workspace has to be on a local NTFS disk: a network drive, FAT and exFAT have no socket files or no access lists, and Settings says what failed. The other secrets of a workspace (`.env`, `run/`) have only the access list of the folder it is in, so keep it in the user's profile, where it is by default.
- The computer has to be awake. One that slept notices within about 80 seconds that its connection to the relay is gone, and dials again by itself. On Windows the Space also needs its user to be logged on ([release.md](release.md#the-background-service)).
- Apps installed from source, the remote desktop, webhooks and the links between machines do not use it. Those keep the road they have.
- A relay lets in only as many new Spaces a week as there are certificates for its domain ([certificates a week](#certificates-a-week)). One for many people has to ask Let's Encrypt for more.
- The entry speaks HTTP/1.1, and a browser opens six connections at most to one host. A page keeps two of them; many tabs of the panel on one device wait for each other.
- Somebody with several addresses can fill the places of one Space at the relay and keep its phones out while they go on. The Space at home and the others are not touched.
- One relay, one machine: while it is down, nobody gets in from outside. The Space at home is not affected.
