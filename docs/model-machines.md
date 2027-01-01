# Model calls by machine

Status: implemented, except budgets per calling Space, which stay a proposal (a Space's own daily budget covers the calls it answers for others: [model.md](model.md#budgets)). It builds on [runtimes.md](runtimes.md) (the adapters and `runtimes.yaml`), [model.md](model.md) (the model service and its ledger) and [peers.md](peers.md) (one panel over several machines). Code: `src/space/runtimes/registry.ts` (the machine prefix, `machines:`), `src/space/peers/model.ts` (the peer runtime), `src/space/model/api.ts` (`createPeerModelRoutes`), `src/space/model/health.ts` and `machines.ts` (the status table), `src/space/model/failure.ts` (failure causes and rests), `src/space/model/service.ts` (the fallback chain), `src/web/SettingsStatus.tsx` (its rows in Settings → Status). The [migration](#migration) at the end says what an operator does on an existing space.

## Problem

A space can use another machine in two different ways today, and the two do not know about each other.

| | a runtime's `ssh:` | a peer |
| --- | --- | --- |
| transport | `ssh <alias>` that runs the CLI on the far side, often through an access proxy | HTTP to the peer's `/api/peer/*` with the peer token |
| operations | `complete` only | agent chat (one-shot and live), background runs, app pages, the app proxy, the terminal |
| who records usage | only the calling space; the machine whose account pays has no row | the machine that ran it |
| configuration | an ssh alias in `runtimes.yaml` and the operator's `~/.ssh/config` | `SPACE_PEER_<NAME>` in `.env` |
| model tiers | the calling space reads the far CLI's catalogue over ssh | the peer's own registry |

The runtime name hides which machine runs a call. `codex/basic` may run on this machine or on another one, depending on a line in `runtimes.yaml` that nobody reads while looking at a failure. One deployment showed what that costs:

- Over seven days, 12,195 app answers went over `ssh:` to another machine's Codex login, and 379 of them failed. 317 of the failures were that account's quota (`usage limit`, `429`). The quota belonged to the other machine, but no ledger on that machine showed the load, and nothing on the calling machine said whose account it was.
- On the same space, the comment in `runtimes.yaml` said "agent tasks and chat run here on this machine's claude". Claude Code was not signed in on that machine, and the service's `PATH` did not contain the CLI at all. Nothing failed only because every agent fell back to the Codex default. The first agent set to `claude` would have failed, and no status page would have warned before that.

## Two layers, and which one holds a long connection

A call has two independent parts:

- **Runtime**: the process that talks to the model. A live chat keeps one CLI process per conversation (`claude -p --input-format stream-json`, `codex app-server`, `dsh --profile acp`, `agy acp`) and talks to it over stdio. Approvals, steering and stop go to that process (`src/space/runtimes/live.ts`). A runtime process always runs on one machine.
- **Peer**: forwarding between machines. For a peer agent, the hub forwards `/api/peers/<peer>/agents/<app>/<agent>/chat` and the run routes (`stop`, `steer`, `approvals`) to the peer and streams the SSE back unchanged. The peer holds no process for the hub; it only carries requests and event streams.

So the long connection of an agent chat belongs to the runtime, on the machine where the conversation runs: the one the app is on, unless the person chose [this one](#the-app-there-the-conversation-here). The peer only carries the browser's requests to that machine. This proposal keeps that split and gives `complete` the same shape.

## The rule

Every operation is handed to a machine: this one, or a peer.

| operation | where it may run | why |
| --- | --- | --- |
| `complete`, `image` | any machine that offers the runtime, when the call is [portable](#placement) | one prompt in, one answer out; it needs no files of the app |
| `agent` (scheduler task) | the machine where the app lives | it works in the app directory |
| `chat` (one-shot and live) | the machine where the app lives, or this one for an app on a peer | it works in the app's directory, or has the app's machine run each command there ([below](#the-app-there-the-conversation-here)) |

Choosing a machine for `agent` therefore means choosing the app's machine, and so it does for `chat` by default, which [peers.md](peers.md#agents-on-several-machines) already does (the Machine menu of the chat header). Only `complete` and `image` need a new way to name a machine.

## The app there, the conversation here

An app on a peer may be wanted with a model only this machine has: the app is on a server with Codex, and Claude Code is signed in here. The person then picks "Runs on: This machine" in the model menu of a new conversation with the app. The app stays where it is; the conversation, its model, its approvals and its transcript are here.

**An agent of its own.** Here it is `<app>@<peer>/<agent>` (`topics@hub/assistant`; `src/space/agents/away.ts`), an agent like any other for sessions, runs, model choice and permission. No app can be called so (a manifest's name has no `@`). `GET /api/agents?away=1` lists them for the owner, one for each app agent of each peer that can run its commands (`appCommands: true` in the peer's snapshot); the shell shows none in its lists, since the person sees one agent and a choice of where it runs. An app's token never reaches one, and no peer does: such a conversation is on this machine's list alone.

**What it is told.** Each turn's prompt says that the app is on the other machine and how to run a command there, then gives the app's own words as that machine reads them: the agent's prompt file, `AGENTS.md`, skills and capabilities (`GET /api/peer/agents/:app/:agent/brief`, kept for a minute). Its directory is an empty one of its own, `data/away/<peer>/<app>`.

**How it works in the app.** Every command goes `space app exec <app>@<peer> -- <command>` ([cli.md](cli.md#commands)):

1. the turn's run token takes it to `POST /api/away/exec` here, which serves a running turn of exactly that agent and refuses one that may only plan;
2. `POST /api/peer/agents/:app/:agent/exec` runs it on the app's machine, in the agent's directory with the installed app's variables, as the app's agent there would. No shell is put around it. It has two minutes, at most ten with `--timeout 10m`, and 200 KB of output on each stream; past its time, or when the turn is stopped, it ends with everything it started.

**What may run.** The peer serves it under the `agents` scope and the app's own grant, the ones a conversation there needs ([app-packages.md](app-packages.md#peer-scopes)), and that conversation can run any command already, so nothing new is opened to a hub. Here the command is one more command of a turn: the permission level decides and the person is asked before it, with the whole command in the card. It is not among the `space` commands a turn runs unasked.

**What it cannot do.**

- Change the app's code. It says that a conversation which runs on the app's machine can.
- Use the memory an app's agent keeps there.
- Move. A conversation stays on the machine it began on; the menu says so once it has begun. What was said stays readable while the app's machine is off, and a message then is refused with the reason.
- Work with a peer from before this: the choice is not in the menu.

## Placement

A call either needs the environment of the machine that runs it, or it does not. Sending one that does to another machine reads or changes the wrong machine, or fails there, so it is refused.

| the call | needs this machine | may run elsewhere |
| --- | --- | --- |
| slim mode, no tools | no | yes |
| slim mode, only `WebSearch` / `WebFetch` | no (the network is the same everywhere) | yes |
| files or input images | no: they travel with the request | yes |
| `mode: "full"` | yes: the CLI's own context and tools (working directory, `CLAUDE.md`, MCP servers) | no |
| any other tool (`Read`, `Bash`, `Grep`, an MCP tool, ...) | yes: it acts on the machine | no |
| `agent`, `chat` | yes | only on the app's machine ([the rule](#the-rule)) |

A tool is judged by its name before any `(...)` pattern. "Another machine" is anything the runtime's `machine` names: a peer, a `machines:` login, or a runtime's own `ssh:`.

Where it is checked:

- **Model service**: `/api/model/run` answers 400, and a call through the service records an error row under that runtime and machine. Nothing moves the call back to this machine silently: a model name that points elsewhere is the operator's choice, and the fix is in the app or the override.
- **The peer**: `/api/peer/model/run` refuses full mode and non-web tools in a forwarded call, so an older or misconfigured space cannot make it read the peer's files.

An app whose work needs a machine's data does one of two things:

1. **Collect, then ask.** The app reads the data itself on its own machine and puts it in the prompt (or as files); the model call is plain reasoning and may run anywhere.
2. **Hand the task over.** The work goes to an agent on the machine that has the data (an `agent` task or a chat with the app there), which uses that machine's own runtime.

## Naming a machine in a model

A model string may start with a machine:

```
codex/basic             this machine's codex runtime, tier basic (unchanged)
box:codex/basic         the codex runtime of peer "box"
box:dsh/deepseek-official:deepseek-flash
                        the part before the first "/" names machine and runtime;
                        a colon after it stays the runtime's own (DeepSeek's provider:model)
```

- The machine is a peer name: a `SPACE_PEER_<NAME>` one or a [connection peer](peers.md#adding-a-peer)'s (the same name after `space peer migrate`, so a model naming the machine keeps working), or a name from the [`machines:`](#machines-without-ai-space) section. No prefix means this machine.
- The model service, `SPACE_MODEL_DEFAULT`, the space's default model, the manifest's `model:` section and the panel's per-app and per-tag overrides (`model_overrides`) all accept the prefix. An operator can then move one app's answers to another machine without touching the others: the busy news app on `box:codex/basic`, the rest here.
- A chat or an agent task that names a machine prefix is refused with a 400 that names the peer agent to use instead (`box/<app>/<agent>`). Nothing switches machines silently.
- The registry resolves the prefix before the runtime. An unknown machine is an error, like an unknown runtime today.

## Answers through the peer

A peer that agrees to serve answers gets one more route:

| peer route | local equivalent | notes |
| --- | --- | --- |
| `POST /api/peer/model/run` | `POST /api/model/run` | The same body with the machine prefix removed, and the same answer including `call`. Streaming answers keep the same SSE. The calling space always asks for the stream, even when its own caller wants one answer: the response starts at once and keepalives flow, so a proxy on the link neither cuts a long call at its first-byte limit nor replaces a failure's body with its own error page. |
| `POST /api/peer/model/image` | `POST /api/model/image` | Same rule. Input images travel under the caller's file names, because the prompt refers to them by name. |

The peer's snapshot (`GET /api/peer/snapshot`) gains `model`: the runtimes it offers, each with its kind, whether it makes pictures, its concrete model per tier (the hub's model choices show them), and the peer's own status cells. The hub reads them from the cached snapshot, so a status page never waits on a peer. A runtime the peer does not list is refused on the hub before any request is sent, with the list of runtimes the peer does offer.

The peer runs the call with its own registry: its own runtimes, its own tier catalogue, its own concurrency cap. This has several effects:

- One transport and one credential (the peer token) for every cross-machine call. The ssh alias, the access proxy in `~/.ssh/config` and the shell quoting of [model.md](model.md) are no longer on this path.
- The machine that owns a login limits how hard it is used. Today, the hub's concurrency cap knows nothing about the other callers of the same account.
- Tiers resolve where the CLI is installed. The hub no longer needs to read another machine's catalogue at boot.
- Usage is recorded on the machine that paid for it (see [Ledger](#ledger)).

A peer reached over a package connection ([peers.md](peers.md#adding-a-peer)) serves the same routes over its channel, with no token: the hub needs the `model` scope there, which covers `model/run`, `model/image`, their cancel, the ledger and the app-model list ([app-packages.md](app-packages.md#peer-scopes)). Resuming works the same: a channel that drops and comes back is a dropped link like any other.

The peer serves answers only when its operator turns it on: `SPACE_PEER_MODEL=codex,dsh` lists the runtimes a hub may use, and the default is none, whatever scope or trust a connection has. The peer token can already open a chat with `bypassPermissions`, so the route gives no new power over the machine. It does spend the machine's accounts, though, and that should be a choice the operator makes on purpose. A runtime whose answers run on yet another machine (one with its own `ssh:`) is never offered: a forwarded call stays on the machine it was sent to.

### Resuming

The link between two spaces can drop while the model is still working: a tunnel reconnecting, a proxy restarting. Before this, the caller recorded a failure, its app tried again, and the peer, which had finished the first call, ran and billed a second one. Now an answer that crosses a link survives a drop. Code: `model/peer-runs.ts` (the peer's calls by ref), `createPeerModelRoutes` in `model/api.ts`, `createPeerRuntime` in `peers/model.ts`.

- The calling space sends each answer with a random `ref`, only to a peer whose snapshot says `model.resume: true`. An older peer would run the same request twice.
- On the peer, a call with a ref runs on its own signal: the connection closing does not stop it. A second request with the same ref from the same caller attaches to that call, running or finished, and never starts another; it needs no budget, which the call itself may have used up. The connection that started it gets the text as it comes; one that attached gets the end only, which carries the whole answer. The end of a finished call is kept for 15 minutes, at most 200 of them; after that, or after the peer restarts, the ref starts a new call.
- On the calling side, a stream that breaks before its end, a request that cannot reach the peer, or a proxy's 5xx (502, 503, 504, 52x, 530) sends the same request again with the same ref: after 1 s, then 2, 4, 8, at most 15 s apart, until the call's own deadline (its timeout plus a minute for the link). The log says `link dropped … asking again for call <ref>`. A call that runs out of time is a failure that says the link did not come back.
- A caller that gives up (its request aborted) sends `POST /api/peer/model/runs/<ref>/cancel`, and the peer stops the call.
- The ledger has one row on each side, as for any forwarded call. Pictures (`/api/peer/model/image`) are not resumed yet.

### Both directions

Hub and peer are roles of one link, not kinds of machine. Two spaces that list each other (`SPACE_PEER_<NAME>` with the other's `SPACE_HUB_TOKEN`) and each set `SPACE_PEER_MODEL` use each other's runtimes: the laptop sends `server:codex/basic` to the server, the server sends `laptop:claude/opus` to the laptop. Nothing loops: a forwarded call names no machine, the snapshot passes on only a space's own apps, and mirrored events are not exported again. Listing each other also merges each other's panels; that is what a peer is.

## Machines without ai-space

A machine that only has a signed-in CLI and an ssh login keeps today's path, but under a machine name instead of a hidden runtime option:

```yaml
machines:
  bare: { ssh: bare-alias }     # an ssh alias from the operator's ~/.ssh/config
default: codex
runtimes:
  codex: { kind: codex-cli }
  claude: { kind: claude-code }
```

`bare:codex/basic` runs this space's `codex` adapter over `ssh bare-alias`, exactly as `ssh:` does now, except that a path of this machine does not go along: a `bin` with an absolute path becomes the CLI's plain name, which must be on the login shell's `PATH` there, and `home` the far CLI's own. A runtime's own `ssh:` key keeps working: its answers run on that host, the ledger names the host as their machine, and the boot log tells the operator to move it into `machines:`. When a name exists both as a peer and under `machines:`, boot fails. A machine is either a space or an ssh login, never both.

## Ledger

`model_calls` gains a `machine` column. It holds the machine that ran the call: empty for this machine, otherwise the peer, the `machines:` name, or a runtime's own ssh host. `backend` keeps describing the path: `local`, `ssh:<alias>`, `api`, `gateway`, and `peer:<name>`.

A call forwarded to a peer writes two rows:

| where | app | origin | backend | figures |
| --- | --- | --- | --- | --- |
| hub | the calling app | `run` | `peer:box` | the tokens and cost the peer returned in `call` |
| peer | `<hub>/<app>` | `peer` | the peer's own (`local`) | the same figures |

The hub row keeps per-app views correct where the app lives. The peer row makes each login's load visible on the machine that owns it. A view that sums several machines must count a call once. That rule belongs to such a view; the core ledger keeps both rows.

### The hub's usage page

The hub's Settings → Usage → Model usage (`GET /api/model/usage`, `GET /api/model/calls`) shows every peer's calls with its own. Code: `model/report.ts` (the report, a peer's rows as the hub shows them, the merge), `peers/ledgers.ts` (asking the peers), `createPeerUsageRoutes` in `model/api.ts` (the peer side).

- **Who started the call** is the row kept: the caller's `origin: run` (or `task`) row. A peer's app shows as `<peer>/<app>`, under the name the hub gives the peer.
- **Where it ran** is the machine: a row the peer ran itself names the peer; a row it sent on keeps the machine it names. The page shows the model as `<machine>:<model>` (`david:gpt-6-luna`), whichever space made the call, and the bare model for a call the hub ran.
- **Counted once**: the hub asks each peer with `skip=<SPACE_NAME>`, and the peer leaves out its `origin: peer` rows under `<hub>/`, which the hub's own rows count (over a package connection the peer puts its own label for the hub there, the name it records the hub's calls under). The hub in turn leaves out its `origin: peer` rows under `<peer's SPACE_NAME>/` for every peer whose rows it has. Rows another space forwarded to a peer stay, labelled for other spaces.
- **Never waiting long**: a read asks every peer at once and waits at most 4 s. A peer that does not answer is shown from its last answer, and `peers` in the response says so (`ok: false`, `asOf`, `error`); the page shows that note. A peer that never answered contributes nothing, and the calls the hub ran for it stay in the hub's figures. A peer on an older ai-space answers 404 and is listed as not included.
- Apps the peer does not share with legacy peers (installed packages) are left out of its answer. An `app` filter reads the hub's own ledger only.

Recent calls from a peer carry `peer` and `peerId` (the peer's own id); their `id` is negative and distinct per peer, since clients key the list by id.

## Status

`GET /api/model/status` adds a table with one cell per machine and runtime. The hub merges each peer's own cells from the peer's snapshot with what it saw of the calls it forwarded there (the later success, the longer limit). Each cell says:

- **reachable**: false when ssh to a `machines:` login (or a runtime's own ssh host) fails; installed and signed in are then unknown.
- **installed**: the CLI is found on the `PATH` the service actually runs with, not the operator's login shell. Over ssh, on that machine's login `PATH`, as the adapters run it.
- **signed in**: probes that spend no tokens, at boot and every hour: `claude auth status` (its `loggedIn`), `codex login status` (exit 0), `agy models` for Antigravity CLI (local-only, chat and agent runs only), and for DeepSeek Harness the API key in the harness home's `.env` or, with `provider: deepseek-account`, its `.credentials.yaml`. An API runtime is signed in when its key is set. "Not signed in" is only said when it is certain: a command that failed because it found no network (`agy models` asks Google) leaves the earlier answer and is shown as a status check that could not reach the network. And Claude Code and Codex also answer through an address, a key, a key helper or a cloud account of their own (`ANTHROPIC_BASE_URL` with `ANTHROPIC_AUTH_TOKEN`, `apiKeyHelper`, Bedrock or Vertex; a `model_provider` in Codex's `config.toml`, `CODEX_API_KEY`), and still say they are not signed in. Where the environment, their settings or a script in their place has such a setting, or a settings file cannot be read, signed in is unknown (`src/space/runtimes/own-access.ts`). Only whether it is there is looked at, on an ssh login too; no value leaves that check. The same holds after it has answered: a call or a conversation's turn that succeeds while no probe calls the CLI signed in shows that it answers (kept over a restart for eight days), until a refused sign-in or a probe that finds it signed in. A conversation's turn is told to the table like a call's outcome, and a refused sign-in in one has every CLI probed again. Project settings (`.claude/settings.json` in a folder) are not looked at.
- **limited until**, with its cause: a failed call is sorted into one of six causes by its message (`src/space/model/failure.ts`), and four of them rest the cell:

  | cause | read from | rest |
  | --- | --- | --- |
  | `credit` | `credit balance is too low`, `insufficient balance`, `insufficient_quota`, `API 402`, a free quota or tier that is used up, 余额不足, 欠费 | 30 min |
  | `quota` | `usage limit`, `hit your limit`, `limit reached`, `quota` (unless per minute), tokens per day, 额度, 使用上限 (also where it adds that the balance does not cover more) | 15 min |
  | `rate` | `rate limit`, `429`, `too many requests`, `overloaded`, `529`, `at capacity`, a per-minute quota (Alibaba's "Allocated quota exceeded" is one), a limit of concurrent requests | 1 min, doubling on each one in a row up to 30 min |
  | `transport` | `connection refused` or `reset`, `broken pipe`, `ssh:`, `fetch failed`, the link dropped, HTTP 5xx | 1 min, doubling up to 10 min |
  | `auth` | `401`, `403`, `not logged in`, `invalid api key`, a peer that rejected the token, `Permission denied (publickey)` | none: the hourly probe says signed out |
  | `other` | anything else: a bad request, a timeout, an aborted call | none |

  When the message names when the limit resets, that time is the rest instead (`restSaid`): Claude's `limit reached|<unix time>` and `resets 3pm (America/Los_Angeles)`, Codex's `try again at 3:05 PM` (in this machine's zone) and `resets_in_seconds`, an API's `Retry-After`, `try again in 2h 5m`, or an ISO time. A time already past or more than eight days off is not trusted. A rest never shortens a longer one already set; a run of rate or transport failures starts over when the next one comes 30 min after the last rest ended. The next successful call clears the rest, the cause and the run.
- **last limit** (`lastLimit`): the last time a call met the account's or plan's limit here, `{ kind: credit | quota | rate, at, until, said? }`, `until` being the end of the rest it caused (the longer one when a rest was already running) and `said` when the runtime named that time. A success does not clear it: it is what the usage window's runtime limits and `space model status` show, so a limit met in the night is still visible in the morning. At boot each cell's last limit is read again from the ledger's last eight days, by the same reading of the same errors (each failed try of a trace, or a row's own error), so a restart does not forget it; when the rest it caused has not ended yet, the cell rests again until then, so a restart does not send calls back to an account that said when it is back. A hub keeps the later of a peer's own and what it saw of the calls it forwarded there. A call a [daily budget](model.md#budgets) refused never reached a runtime and is not a limit of one.
- **conversations count too**: a chat turn that ended is told here as a call's outcome is (`noteTurn`), so an account that runs out in a conversation rests for apps and shows in the choices. A turn that was stopped or ran out of time says nothing, and the model gateway's models answer for their provider instead. A refused sign-in has the CLIs probed again at once.
- **last error**: the last failure's message and cause (`lastErrorKind`), also for causes that do not rest.
- **last success**: the time of the last call that succeeded.
- **version**: the CLI's `--version`, read in the same probe (over ssh, in the same round trip).

For a runtime with its own `ssh:`, both machines get a cell: this one, where its chats and agent tasks run, and the ssh host, where its answers go. On the deployment above, that is exactly the pair that differed.

Settings → Status shows the table; a resting cell names its cause (quota used up, rate limited, …) and its tooltip says until when, and the fallback lists are listed under it. A cell is **used** when a default (the space's, `SPACE_MODEL_DEFAULT`, the runtimes.yaml default), an app override, a manifest's `model:` or an agent's declared runtime points at it. A used cell that is unreachable, not installed, not signed in or limited is a problem: red (limited is amber) and counted in the section's issues. An unused one with the same state is grey. `GET /api/model/status` returns the cells as `machines`, each with `used`, `problem`, `restKind`, `restSaid`, `lastErrorKind` and `lastLimit`, `servesPeers`, the runtimes this space offers, and `fallback`, the lists below. `GET /api/model/usage` adds `byMachine`.

## Inventory

The status table covers configured runtimes; the inventory answers "which agent CLIs does each machine have". At boot, every hour and on demand, each machine (this one and every `machines:` login) is probed for `claude`, `codex`, `dsh` and `agy` by name (with `agy-cli` local-only and chat/agent-only), whether or not a runtime uses them: installed, version, signed in. Here the search also covers the user's tool directories (`~/.local/bin`, `/opt/homebrew/bin`, …) and the DeepSeek Harness app's own CLI, so a CLI the service's `PATH` does not have is still found, with its path. A peer probes itself and puts its own row in its snapshot (`inventory`, without paths), whatever `SPACE_PEER_MODEL` says; an older peer has none and is shown as such.

- `GET /api/model/inventory`: `{ machines: [{ machine, via: local|ssh|peer, reachable?, stale?, old?, clis: [{ cli, kind, installed?, signedIn?, version?, path?, configured, runtimes, misplaced?, pending? }] }] }`. For a configured CLI the runtime's own probe (its own `bin`) wins; discovery fills in the rest. When every runtime of a kind here names a command that is not there and the CLI is at another path (an install from the panel puts it in `~/.local/bin`, while a hand-written `runtimes.yaml` names the old place), the row tells the CLI that is here, `configured: false`, with those runtimes as `misplaced`: the page says so, it can be signed in to, and adding it puts it beside them. The file is not changed until someone asks for that. On this space's own row, `pending` names the runtimes of that kind `runtimes.yaml` has and this space does not run yet: written there by hand, waiting for a restart. The panel says so in place of the add button, also after a reload.
- `POST /api/model/status/probe` (operator): probe every runtime and CLI again now and refresh the peers' snapshots; answers as `GET`. Settings → Models has a **Check again** button for it, so a CLI installed or signed in a minute ago does not wait for the hourly probe.
- `POST /api/model/runtimes {kind}` (operator): add a CLI found here that no runtime uses, or that is not where they look for it, to `runtimes.yaml`, under its name (`codex`, else `codex-2`, …) with the absolute path this side found. The path never comes from the request; the file is edited as text, so comments stay, and the result must parse before it is written. Without a file, it starts from the runtimes the environment describes (keys stay in the environment). The runtime is probed and offered at once, without a restart; it does not become the default. A peer's row is read-only: its CLIs are added on the peer.
- The [built-in model gateway](model-gateway.md#settings): `GET /api/model/inventory` includes `gatewayRuntimes` (the runtimes with `gateway: space`); full gateway status, providers, models, and tiers come from `GET /api/model/gateway`, and `PUT /api/model/gateway/tiers {tiers}` (operator) writes its tiers to `gateway.yaml`.

Settings → Models shows the inventory as a table (machine × CLI): version, signed in or not, the runtime that uses it, and on this machine's row the buttons that add it, sign in to it and install it ([runtimes.md](runtimes.md#signing-in)). Under it, a line names the runtimes whose tiers come from a model gateway and opens Settings → Model gateway, where the built-in model gateway is configured ([model-gateway.md](model-gateway.md#settings)).

**Choices follow the probes.** Every model picker (the chat's runtime menu, an agent's model, a task's model, the default model, each app's model) gets its options from the server, which leaves out a runtime whose CLI is not installed on its machine or whose machine cannot be reached, and marks one that is not signed in, or that sits on a peer that does not answer, with `unavailable` (`signed-out`, `offline`): shown greyed, not pickable. A cell never probed yet counts as available, so the choices are never empty while the first probe runs. A peer's own runtimes are filtered by the peer, from its own probes. A saved choice that is no longer offered is not rewritten: the picker keeps it selected and marks it, and a call on it fails as before, in the ledger.

## Readiness

Whether a conversation can get an answer on a machine, in one word (`src/space/model/readiness.ts`). The start page reads it before the first message, so that a person who has no AI yet is told so and shown the way instead of a failed run ([unified-shell.md](unified-shell.md#as-built-the-start)). It adds no probe of its own: it reads the status table, the inventory and the model gateway.

- `GET /api/model/readiness`: `{ name, machines: [{ machine, state, canSend, clis: [{ cli, kind, installed?, signedIn?, configured, misplaced? }], refused: [{ provider, vendor }], limited? }] }`, this space first with `machine: ""`; `name` is this space's own.
- `POST /api/model/readiness {machine?}` (operator): look again now and answer as `GET`. Here that probes every runtime and CLI and tries the refused gateway keys once more; for a peer it asks the peer to do the same (`POST /api/peer/model/readiness`, scope `agents`) and reads its snapshot. An older peer has no such route; its snapshot is read again all the same.

The first line that fits is the state:

| State | When | A message may go |
| --- | --- | --- |
| `ready` | a chat runtime is installed and signed in, or the gateway has a model: [the Space harness](runtimes.md#the-space-harness) runs it, so a key is enough | yes |
| `unknown` | not probed yet, a probe that ran out of time or found no network, a CLI that may answer without its own sign-in, a peer that does not answer or is too old to tell | yes |
| `limited` | what could answer rests after a credit, quota, rate or transport failure; `limited` says which, why and until when | yes, it may be back sooner |
| `key-refused` | nothing is left but gateway providers that refused their key (`refused`) | no |
| `needs-claude` | only from an older peer, whose gateway has models and no Claude Code to run them | no |
| `signed-out` | a CLI is installed, and none is signed in and used by a runtime | no |
| `none` | no CLI and no gateway model | no |

`canSend` is false only where it is certain that nothing answers: what is not known never holds a person up. The route does not refuse a run; the page holds the message. A peer sends its own answer in its snapshot (`readiness`); for an older one it is worked out from the choices and the inventory the snapshot has, and since that is no more than a guess, `canSend` is then always true.

## Fallback

Without a fallback list, behaviour does not change: a call goes to the machine and runtime it names, and fails there. A fallback is always written out explicitly, in `runtimes.yaml`:

```yaml
fallback:
  codex/basic: [box:codex/basic, dsh/basic]
  codex/intermediate: [claude/intermediate]  # keys always include runtime/tier; a bare `intermediate` request matches the default runtime's entry
```

**Loading.** The key and every entry are `[machine:]runtime/tier`. Each must name a configured runtime: here or on a `machines:` login (a peer's runtimes are checked when called, since the peer decides what it offers). The API runtime has no machine. An entry may not repeat itself or its key, and its tier may not be above the key's (`basic` < `junior` < `intermediate` < `advanced`), so a fallback never raises cost. A list that breaks a rule fails the load; an entry whose runtime was skipped for a missing key is dropped with a warning.

**Which calls.** A call to `/api/model/run` whose resolved model is a key: the request's own model, or the one its app's layers chose (`codex/basic`, or a bare `basic` on a space whose default runtime is `codex`). A call another space forwarded here (`origin: peer`) does not fall back here: the caller's list decides. Image calls do not fall back.

**Order.** The first choice, then the entries as written. Before anything runs, an entry that rests, is signed out, unreachable or not installed (as this space knows the cell: its own probes and the calls it sent there) moves after the others, in its own order, and is still tried: its rest may have ended, and dropping it could leave no candidate. An entry that cannot take this call is skipped with the reason: [placement](#placement) (full mode or machine tools on another machine), tools the runtime refuses (any for the API runtime, other than web tools for Codex and DeepSeek Harness), files (DeepSeek Harness).

**When it moves on.** Only after a `credit`, `quota`, `rate` or `transport` failure ([status](#status)), and only while no output has reached the caller: once a streamed call has sent its first `delta`, a failure ends it there, so the caller never sees two halves. A refused sign-in, a bad request, a timeout or an abort ends the call. The candidates share the request's `timeoutMs`: the first gets all of it, each later one what is left, and none starts with less than 5 s left. The call holds one slot of the concurrency cap throughout.

**Never silent.** The ledger row names the runtime and machine that answered, `fallback_from` the first choice and `tries` how many ran; the [trace](model.md#trace) has every candidate and try. The caller gets the same row as `call` in the answer (and `done` or `error` when streaming), and the service log says which entry it tried next and why.

## What does not change

- `runtimes.yaml` without `machines:`, a prefix or `fallback:` behaves exactly as today.
- Chat, live chat and agent tasks keep running on the app's machine through their runtime. Peer agents keep their routes.
- The three operations of a runtime adapter stay the same. Forwarding is a step in the model service before the registry, not a new adapter kind.

## Migration

What is in the code: the `machine` column and `peer` origin, the status table, `SPACE_PEER_MODEL` with the `/api/peer/model/*` routes, the `machine:` prefix (model service, panel overrides, `SPACE_MODEL_DEFAULT`), `machines:`, and the boot warning for a runtime's own `ssh:`. Codex tiers read the catalogue of every `machines:` login too, so a tier names a model all of them list.

What an operator does on a space that borrows another space's login over a runtime's `ssh:`:

1. **Look.** Settings → Status shows both cells of that runtime. Fix what is red first (a missing local login).
2. **Offer.** On the other space, set `SPACE_PEER_MODEL` to the runtimes to share and restart it; its snapshot now lists them.
3. **Move overrides.** On this space, set the default and the app overrides to `<peer>:codex/...`, check that calls arrive (the ledger's `machine` column, the peer's own rows), then remove `ssh:` from the runtime so that a bare `codex/...` means this machine.
4. **Machines without ai-space** move from a runtime's `ssh:` to `machines:`.

Not built: budgets per calling Space ([open questions](#open-questions)); a Space's own daily budget is built ([model.md](model.md#budgets)).

### Apps

The goal for app code: call `/api/model/run` and `/api/model/image` only, start no CLI, name no model, send a `tag` (its default tier in `space.yaml` under `model.tags`), and keep every call [portable](#placement). The space then picks the runtime and the machine, and moving machines changes no app code.

1. **Clean the apps** (one commit and deploy per app), before the core is deployed:
   - **Calls that need a machine but only want the web**: `finance-writer` drafts with `mode: "full"` only for web search. It sends `tools: ["WebSearch", "WebFetch"]` instead, and its `ModelRequest` type drops `mode`. Do this first: once the core is deployed, its full-mode calls over a runtime's `ssh:` are refused.
   - **Calls that do need their machine** (full mode with the app's own tools, like a group chat whose agents read the workspace) keep their mode. Before the core is deployed, the operator points their tag at a runtime of that machine that is signed in there; otherwise, once the core is deployed, those calls are refused and the ledger shows why.
   - **Fallbacks to a local CLI**: apps that try the model service and run `claude -p` when they have no token drop the CLI branch and fail with a clear error instead. The CLI path was never recorded in the ledger.
   - **Local CLI only**: an app that runs `claude -p` itself moves to the model service with its own tag.
   - **Model names in code**: apps that send `codex/...` drop it and declare their tags in `space.yaml`. A model a person picks by hand (a command-line choice) stays.
2. **Deploy the core** on every space.
3. **Offer and switch** as in the operator steps above.
4. **Keep it so**: the app check warns when app source runs `claude -p` or `codex exec`, reads `CLAUDE_BIN`, or calls a vendor API host.

## Open questions

- Should a peer be able to set a budget per calling space (calls or cost per day), or do its own Space-wide daily budget, the cap and the `SPACE_PEER_MODEL` list suffice? Deferred: those three for now; a forwarded call meets the peer's Space-wide budget ([model.md](model.md#budgets)).
- Should fallback lists be per app or tag, not only per model? One list per model for now: the same model fails the same way whoever calls it.
- Lanes: one concurrency cap per runtime or machine instead of one for the service, so a runtime that is slow or resting does not hold the slots of the others.
