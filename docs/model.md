# Model service design

For the operator guide to capability tiers, request modes, and custom system prompts, see [Model Tiers and Request Modes](model-tiers-and-modes.md).

The model service is the Space-layer answer to "run this prompt through a model". An app hands ai-space a prompt and a purpose; ai-space runs it on the backend the workspace is configured for, returns the answer with the usage the runtime reported, and writes one row to a ledger. Agent tasks the scheduler runs land in the same ledger. The panel shows the ledger by app, purpose, model and backend over a rolling window.

Status: implemented in `src/space/model/` (runtime and model gateway runner, ledger, service, API, scheduler hook, daily budgets, panel view).

## Why a Space service

Before this service every app carried its own copy of the same runner: pick a backend (an API key, an ssh host whose `claude` login to borrow, or the local `claude`), spawn `claude -p --output-format json`, feed the prompt on stdin, parse the envelope, time out, and keep a private table of calls if the author remembered to. The copies drifted the way the notification copies did (`docs/notify.md`): some recorded usage, most did not; the ssh host was configured in every app's `.env`; and the question "which calls are eating the subscription" could only be answered by reading the CLI's own session logs on every machine.

The lesson from those logs is worth stating because it shapes the design: a `claude -p` call, left alone, carries the CLI's own system prompt, every built-in tool's description, the machine's MCP servers and its CLAUDE.md files as cached input on every call, on the order of twenty thousand tokens, whatever the prompt. An app that translates one headline per call spends nearly all of its tokens on that fixed overhead. The service therefore starts the CLI lean (see [Backends](#backends)), and the ledger records the four token kinds separately so whatever overhead remains shows up as it is: a cache-read column next to the input column.

Moving the function down into ai-space follows app-spec rule 5, *declare, do not integrate*: an app sends one loopback HTTP call and gets an answer; where it ran, how many run at once, and what it cost are the workspace's business.

## Goals and non-goals

Goals:

- One backend configuration per workspace. Apps never hold an API key or an ssh host.
- One ledger for every model call on the machine, whether an app asked for it or the scheduler ran an agent task.
- Honest figures: token counts are what the runtime reported. Reported costs take precedence; GPT calls without a reported cost use the standard API-equivalent estimate described below. A call whose runtime reported nothing is recorded with the count of calls and no token figures; nothing is estimated from prompt length.
- A concurrency cap, so an app in a loop cannot start fifty runtimes at once.
- Apps in any language can participate. The contract is one HTTP request.

Non-goals, for now:

- Prompt design and batching. Whether to translate one headline per call or twenty is the app's decision; the ledger makes the cost of that decision visible.
- Conversations. One call is one prompt and one answer; there is no session or history.
- Files other than images over `/api/model/run`, and images by URL. A call's images come inside the request (`images`, below); ai-space never fetches what a request names, since it sits on loopback next to every app. The one fetch is of a picture a model vendor answered as a link to ai-space's own request through the built-in gateway, under the rules in [model-gateway.md](model-gateway.md#images).
- Switches (turning an app's calls off from the panel). Daily budgets are built ([Budgets](#budgets)); a switch that stops an app at once is not.
- Copying peers' rows into the hub's ledger. A hub reads its peers' ledgers when its usage page asks and adds them to the answer ([model-machines.md](model-machines.md#ledger)); each row stays on the machine that wrote it.

## Models

An app names one of two kinds of model in a call's `model`, per call, or names none and lets the space choose ([App models](#app-models)):

| kind | written as | examples | goes to |
| --- | --- | --- | --- |
| a runtime's model | `runtime/<model or tier>`, `machine:runtime/<model or tier>`, a bare tier, or a bare model on the default runtime | `codex/intermediate`, `claude/haiku`, `david:codex/basic`, `basic`, `sonnet` | that runtime, an agent CLI (Codex CLI, Claude Code, DeepSeek Harness), with its fallback list ([runtimes.md](runtimes.md)) |
| a model gateway model | `provider/model` with a provider of `gateway.yaml`, or a group of it by its bare name | `ds/deepseek-chat`, `or/anthropic/claude-sonnet-4.5` (the name after the first `/` is the vendor's and may hold more), `oa/gpt-image-1`, `fast` | the built-in model gateway directly, with no runtime ([model-gateway.md](model-gateway.md)) |

```jsonc
{ "model": "ds/deepseek-chat", "tag": "summary", "prompt": "…" }          // POST /api/model/run: the gateway answers
{ "model": "codex/intermediate", "tag": "summary", "prompt": "…" }        // POST /api/model/run: Codex CLI answers
{ "model": "oa/gpt-image-1", "tag": "cover", "prompt": "a red circle" }   // POST /api/model/image: the gateway draws
```

How a value is read, in order:

1. `machine:runtime/…` is a runtime on another machine, as before ([model-machines.md](model-machines.md)).
2. With a `/`: a first segment that is a runtime name goes to that runtime; one that is a provider of `gateway.yaml` goes to the gateway; anything else is `unknown runtime: …`.
3. Without a `/`: a tier (`basic` … `advanced`) is the default runtime's tier; a group of `gateway.yaml` goes to the gateway; anything else is a model of the default runtime.

A provider may not be named like a runtime, so step 2 is never ambiguous: `gateway.yaml` with such a provider does not load (the gateway answers 503 with the reason, the space keeps running), and Settings → Model gateway refuses to add one. A call to the gateway always names its model: the gateway has no default model and no picture tier.

A gateway model of the wrong kind is a `400` that names the route it belongs to: a picture model sent to `/api/model/run`, a text model sent to `/api/model/image`. Speech models (`asr`, `tts`) are the speech service's ([speech.md](speech.md)) and are refused on both. A text call to the gateway goes out as Anthropic Messages on the gateway's loopback route with a token issued for that call; a picture call as OpenAI Images, under the same rules for a vendor's picture link as before ([Images](#images)). A text call to the gateway takes no `tools`, no `mode: "full"` and no `serviceTier` (those are an agent CLI's); `images` travel as image blocks.

Failover is the gateway's own: a group's next member when one fails on credit, quota, rate or transport, and the rests ([model-gateway.md](model-gateway.md#failover)). runtimes.yaml's `fallback:` lists are for runtime models and do not apply. The call shares the concurrency cap, the in-flight list, the drain on restart and the ledger with runtime calls; its row has no `runtime`, `backend: gateway`, the `model` as asked (the group or `provider/model`), what answered (`trace.tries[].served`) and the gateway's cost at that model's price. It is not a runtime, so the runtime status table has no row for it.

## Backends

A call to a runtime runs on one of the space's runtimes ([runtimes.md](runtimes.md)): the request's `model` names it as a prefix (`api/claude-haiku-5-5`), a bare model goes to the default runtime. Which runtimes exist is `<workspace>/runtimes.yaml`, or, without the file, the one Claude Code runtime the `.env` variables describe:

| variable | backend | how a call runs |
| --- | --- | --- |
| `SPACE_MODEL_API_KEY` | `api` | `POST /v1/messages` on the Anthropic API. Aliases `haiku`, `sonnet`, `opus` map to `claude-haiku-5-5`, `claude-sonnet-5-5` and `claude-opus-5-5`; any other model name is passed through. Cost is computed from list prices for the models the service knows. Tools are refused: the API backend has none. |
| `SPACE_MODEL_SSH_HOST` | `ssh:<host>` | `ssh <host> bash -lc 'claude -p --output-format json --model … [--allowedTools …]'` with the prompt on stdin, borrowing that machine's `claude` login. Every argument is validated against a safe character set before it becomes part of the remote command. |
| neither | `local` | This machine's `claude -p …`, same arguments, same stdin. |

The Claude Code runtime starts `claude` lean. Measured on one machine with a one-line translation prompt on `haiku`:

| command | tokens ahead of the prompt |
| --- | --- |
| `claude -p` as is | 23,975 (cache read) |
| `--system-prompt "…"` | 17,709 |
| `--system-prompt "…" --strict-mcp-config` | 15,460 |
| `--system-prompt "…" --strict-mcp-config --tools ""` | 393 in total, nothing cached |
| the same with `--tools WebSearch --allowedTools WebSearch` | 1,538 |

So a default slim call gets `--safe-mode` (no project customizations, skills, plugins or hooks), `--system-prompt` (the request's `system`, or a two-sentence default), `--strict-mcp-config` (no MCP servers), and `--tools` set to exactly the tools the request named, with `""` when it named none. Over ssh the system prompt travels base64-encoded and is decoded by the remote shell, so free text never meets the command line. The prompt itself is spooled into a temporary file on the remote machine (`cat > "$f"`) before the CLI starts, because the CLI stops waiting for stdin after three seconds and a prompt of a few hundred KB can take longer than that to cross a slow link (measured 2026-09-19 over a Cloudflare-proxied ssh: 600 KB arrived at once, 780 KB only after three seconds, and the call failed).

A call may carry files (`CompleteInput.files`: the chat service's image attachments, or a request's `images`). The Claude Code runtime then adds `Read` to the call's tools and ends the prompt with a note naming each file and where it is. Locally that is the path the caller gave. Over ssh the prompt and the files travel on the one stdin as a tar archive built in memory (`src/space/runtimes/tar.ts`); the remote command is `dir=/tmp/sc-<16 hex>; mkdir "$dir" && tar -xf - -C "$dir" && claude … < "$dir/prompt"; rc=$?; rm -rf "$dir"; exit $rc`, so the directory is gone whatever the CLI did. File names are generated (`a17.png`), never the person's, and are checked against the same safe character set as every other word. Codex completions stage images locally or carry them in the SSH archive, attach them with `--image`, and remove the staged copies after completion. The API runtime sends each image as a base64 image block after a text block naming it. The dsh runtime refuses a call with files.

Thinking is the other fixed cost. The CLI thinks before every answer; on that same translation it spent 500 to 800 thinking tokens for a 46-token answer, so output tokens, priced five times input, were nine tenths of the call. A request's `thinking` becomes `MAX_THINKING_TOKENS` in the runtime's environment: `0` turns thinking off (the translation then costs a third and takes a third of the time), a positive number caps it. Absent, the runtime's default applies. Claude Code applies the cap only to models with a fixed thinking budget: on Opus 5.5, Sonnet 5.5, Haiku 5.5 and the Fable models it has no effect (`0` included) and the effort level decides how much they think. The API backend ignores `thinking`. Its `haiku` alias is sent with thinking off; Sonnet 5.5, Opus 5.5 and a model named by its id think as the API's default has it, and that counts toward `maxTokens`.

`SPACE_MODEL_BIN` replaces the `claude` command (a wrapper script, the test stand-in); with a `runtimes.yaml` the runtime's `bin` does. `SPACE_MODEL_MAX_CONCURRENCY` (default 4) caps the calls running at once; the rest wait in order, and one whose request is cancelled while waiting leaves the queue at once, recorded as `aborted`. `SPACE_MODEL_DEFAULT` (default `sonnet`) is the model when a request names none. `SPACE_MODEL_RETENTION_DAYS` limits how much ledger is kept (older rows are pruned on insert); the default, 0, keeps everything, since the panel's history reads from the ledger.

The CLI answers with one JSON envelope (`type: result`): the text under `result`, token counts under `usage`, and its own cost figure under `total_cost_usd`. `is_error` in the envelope is a failure even though the process exited 0. The envelope is found also when a login shell's profile printed lines around it. A CLI that answers in plain text (an older one, or one started without the json flag) still works: the text is the answer and no usage is recorded.

## Model

### Call

What an app sends to `POST /api/model/run`:

| field | type | meaning |
| --- | --- | --- |
| `prompt` | string | The whole prompt. Required; at most 2 MB. |
| `mode` | `"slim"` or `"full"`? | Text-only calls default to slim. Full retains the native CLI context and tools; supported by Claude Code and Codex CLI. See [completion modes](runtimes.md#completion-modes). |
| `system` | string? | The system prompt. Replaces the CLI's native base instructions in either mode. Full without `system` retains native instructions; slim default: "You answer one request from an application. Reply with exactly what it asks for and nothing else." At most 200K characters: an app may put a slowly changing reference list (the catalogue a classification maps onto) here, where the CLI caches it across calls, and keep only the varying material in `prompt`. |
| `model` | string? | A runtime's model: an alias or id as `claude --model` accepts it, a tier (`basic`), or `runtime/tier` (`codex/intermediate`); or a model gateway model (`ds/deepseek-chat`, a group), [Models](#models). Omit it to let the space choose by app and tag ([App models](#app-models)); an app names one only when the call cannot work on another. |
| `tag` | string? | The purpose of the call inside the app: `translate`, `story`, `digest`. Default `other`. This is the grain the panel groups by. |
| `tools` | string[]? | Tools the CLI may use, as `--allowedTools` takes them (`WebSearch`, `Bash(git:*)`). None in slim (nonempty lists are rejected); native tools in full when omitted. Explicit lists are supported by Claude Code; Codex CLI and DeepSeek Harness accept `WebSearch`/`WebFetch` lists only; `anthropic-api` refuses all tools. Omitting mode retains the legacy selective-tool behavior. |
| `permissionMode` | string? | Write tier of a full-mode call: `acceptEdits`, `bypassPermissions` or `plan`, as for a chat turn or an agent task. Only with `mode: "full"`. Absent keeps the headless default: Claude Code refuses tools that need approval, Codex stays in its read-only sandbox. `bypassPermissions` lets the call run any command as the service's user (Claude Code `--permission-mode bypassPermissions`, Codex `--sandbox danger-full-access`): an app asks for it only for work the operator handed over, and never with a prompt someone else can write. |
| `timeoutMs` | number? | Default 120 s, at most 30 min. |
| `maxTokens` | number? | Output cap on the API backend; the CLI has none. Default 4096. |
| `thinking` | number? | Cap on thinking tokens; `0` turns thinking off where the runtime and model take a cap (current Claude models do not; the API runtime ignores it). Absent = the runtime's default. A translation or a rating needs none; a classification over a long list may want a few thousand. |
| `serviceTier` | `"priority"` or `"default"`? | Per-request Codex speed tier (`"priority"` for Fast, `"default"` for standard speed); supported only for local, tool-free Codex streaming completions with `streamCompletions: true` ([Per-request Codex speed tier](runtimes.md#per-request-codex-speed-tier)). |
| `images` | `{ data }[]`? | Images the model looks at: `data` is base64 (a `data:image/…;base64,` prefix is accepted). At most 8, each at most 5 MB, 20 MB together; png, jpeg, gif or webp, sniffed from the bytes. They are written to a temporary directory for the call, handed to the runtime as files named `img1.png`, `img2.jpg`… in order, and removed when it ends; the prompt may refer to them by those names. Not in slim mode (omit `mode`, or `full`); the dsh runtime refuses them. |
| `stream` | boolean? | Answer as server-sent events while the text is produced (below). Default false: one JSON answer at the end. |

The caller is identified by its bearer token, the same way as notify: an app's own `SPACE_APP_TOKEN` (handed over in its `space.env`) maps to that app; the operator's `SPACE_API_TOKEN` requires an explicit `app` in the body.

The answer is `200 { ok: true, text, call }` where `call` is the ledger row (id, app, tag, model, backend, status, usage, costUsd, durationMs). A failed call is `502 { ok: false, error, call }`, still with its ledger row: a failure is a call that cost something and must be counted. A malformed request is `400` with the reason and leaves no row.

With `stream: true` the same call answers `200 text/event-stream` as soon as the request is validated (a malformed one is still a `400` JSON), and the events are:

| event | data | when |
| --- | --- | --- |
| `delta` | `{ text }` | a piece of the answer, in order, as the runtime produces it |
| `done` | `{ ok: true, text, call }` | the whole answer and the ledger row; the last event |
| `error` | `{ ok: false, error, call }` | the model failed; the last event, with its ledger row |

A comment line (`: keepalive`) goes out every 15 s while nothing else does, so a proxy or the server's own idle timeout does not close the connection while the model thinks. The Claude Code runtime streams (`--output-format stream-json --include-partial-messages`, text deltas only, the result envelope is the stream's last line); a runtime that cannot stream sends no `delta` and the answer arrives whole in `done`, so a client concatenates the deltas but takes `done.text` as the answer. A chat-shaped app (ai-notes) shows the deltas as they come; a pipeline has no reason to ask for them.

### Ledger row

| field | meaning |
| --- | --- |
| `app`, `tag`, `model` | Who, why, what was asked for. |
| `modelSource` | Which layer chose the model: `choice` (the chat widget's picker), `request`, `override-tag`, `override-app`, `manifest-tag`, `manifest-default` or `default` ([App models](#app-models)). Absent on older rows, imports and agent tasks. |
| `runtime` | The configured runtime name (`claude`, `codex`, `dsh`, …); absent on direct model gateway calls (`backend: gateway`) and imports. |
| `mode` | `slim` or `full` for mode-aware and text-only completions; absent on older rows, imports, agent/chat runs, and legacy selective-tool calls. |
| `backend` | `local`, `ssh:<host>`, `api`, `peer:<name>` for a call forwarded to another space ([model-machines.md](model-machines.md)), `gateway` for a call that named a model gateway model (no runtime; [Models](#models)), `budget` for a call a daily budget refused before any runtime ([Budgets](#budgets)), or `agent:<runtime>` for scheduler tasks. |
| `machine` | The machine that ran it when not this one: a peer, a `machines:` login or a runtime's own ssh host; absent for this machine. |
| `origin` | `run` (an app's request, or a call the Server made itself: a Live Desk session, app `livedesk`), `task` (an agent task the scheduler ran) or `peer` (a call another space forwarded here, recorded under `<space>/<app>`). |
| `status`, `error` | `ok` or `error` with the reason. |
| `startedAt`, `durationMs` | When the call got its slot, and the wall clock from there to its end, over every runtime tried. The wait for a slot is not counted; a call cancelled while waiting has 0. |
| `promptChars`, `outputChars` | Sizes only; prompts and answers are not stored. |
| `usage` | `inputTokens`, `cacheWriteTokens`, `cacheReadTokens`, `outputTokens`, as reported; absent when the runtime reported none. |
| `fallbackFrom` | The first choice (`[machine:]runtime/model`) when another entry of its [fallback list](model-machines.md#fallback) answered; absent otherwise. |
| `tries` | How many runtimes were tried: 1 for a plain call, more after a fallback; absent on rows that never ran (a refused request, a task, an import). |
| `trace` | How the call was placed ([Trace](#trace)), when there was more to it than the row says. |
| `costUsd` | The CLI's own figure (an equivalent API price, informational under a subscription), or the list price on the API backend. Through the built-in model gateway, the gateway's own figure at the answering models' prices ([model-gateway.md](model-gateway.md#prices)). Through another gateway, the list price of the model the call names, else none ([model-gateway.md](model-gateway.md#other-gateways)): the CLI's figure would price another vendor's model at Claude's list prices. GPT-6 Astra/Sol/Luna, GPT-6.1 Sol/Terra, GPT-6.2 Astra/Sol and GPT-5.6 Sol/Terra/Luna calls without a reported cost use standard API list prices (verified 2026-09-23; GPT-6.1 Sol and Terra 2026-10-28; GPT-6.2 Sol 2026-11-20; GPT-6.2 Astra 2026-11-24); absent for unknown models or incomplete usage. |

### Trace

A row says which runtime, machine and model answered and which [layer](#app-models) chose it. When there was more to the decision, the row also carries `trace`, written where the decision was made, with the values it used:

- `skippedLayers`: layers above the one that chose, which named a model this space cannot run (`{ source, model }`).
- `candidates`: the first choice and its fallback list, in the order they were considered. An entry that could not take the call is `skipped` with the reason (full mode on another machine, tools or files the runtime refuses, a runtime this space lacks). An entry put after the others says why (`later`: `resting` with `restKind` and `until`, `signed-out`, `unreachable`, `not-installed`).
- `tries`: each runtime tried, with `runtime` (absent for a call to a model gateway model, which has none), `machine`, `model`, `ok`, `ms`, and for a failure the error (cut to 200 characters), its `kind` (`credit`, `quota`, `rate`, `auth`, `transport`, `other`; [model-machines.md](model-machines.md#status)) and `streamed` when output had already reached the caller. `served` is what a model gateway said answered it: the built-in model gateway's trace, for a call to one of its models or a runtime with `gateway: space` ([model-gateway.md](model-gateway.md#trace-not-a-second-ledger)), or the model another gateway's answer names, for an `anthropic-api` runtime with its `url`.
- `stop`: why the chain stopped: `answered`, `not-switched` (a failure a call does not move on for), `streamed`, `no-time` (the request's timeout was spent), `exhausted` (every candidate failed), `aborted`, or `budget` (a daily budget refused it before anything was tried; `tries` is empty).

A call with one candidate, one try and nothing skipped stores no trace: its row is the whole story. Settings → Usage → Model usage shows `fallback from …` and the number of tries on the call's line, and the trace under it.

### App models

A call that names no `model` runs on the first of these layers that this space can run:

| layer | set by |
| --- | --- |
| `override-tag` | Settings → Models, on the app's page, for this app and tag |
| `override-app` | Settings → Models, on the app's page, for the app as a whole |
| `manifest-tag` | `model.tags.<tag>` in the app's `space.yaml` |
| `manifest-default` | `model.default` in the app's `space.yaml` |
| `default` | Settings → Default model (left out while its runtime is not configured), else `SPACE_MODEL_DEFAULT` |

A model named in the request (`request`) is above all of them: the panel does not overrule an app that asked for a specific model, so an app should name one only when the call cannot work on another. A task's model choice reaches the app as `x-space-model` / `SPACE_TASK_MODEL` and the app sends it as `model`, so it counts as the request's.

The manifest declares tiers, not machines:

```yaml
model:
  default: junior
  tags:
    translate: basic
    curate: intermediate
```

A bare tier runs on the runtime of the space's default (`codex/basic` makes `intermediate` mean `codex/intermediate`); `runtime/tier` pins the runtime. A layer naming a runtime or tier this space lacks is skipped, so a manifest written for another machine falls through instead of failing the call. Overrides are kept in `space.db` (`model_overrides`) and may name a configured runtime tier (on this machine or another) or a model of the built-in model gateway: the page offers the gateway's text models and groups under "Model gateway · text (/api/model/run)" and its picture models under "Model gateway · pictures (/api/model/image)", and no speech models. The space default stays a Claude Code or Codex tier. A layer naming a gateway model counts as runnable when the gateway has it as a text or a picture model; a picture model given to a text call is refused with the route it belongs to. Chat turns from the widget resolve the same way under the tag `chat`. The app's agents in the panel's chat start on the app-wide override too, then their own declaration, then `model.default` ([panel.md](panel.md#agent-models)).

`GET /api/model/apps` lists every app with one row for the app and one per tag (declared, overridden, or seen in the ledger over the last 30 days): the declared value, the override, the model it runs on now and the layer that chose it, and `options`, what an override may take: runtime tiers (`{ value, runtime, tier, model }`) and gateway models (`{ value, gateway: "text" | "image", model }`). `GET /api/apps/:app/model` is one app. `PATCH /api/panel/apps/:app/model` with `{tag?, model}` sets an override and `{tag?, model: null}` clears it; like the task model route it takes only same-origin browser requests.

On a hub the page also lists each peer's apps under the peer's name: the hub forwards the list and the change to the peer (`/api/peers/:peer/model/apps`, `/api/peers/:peer/apps/:app/model`), and the choices for those apps are the peer's own ([peers.md](peers.md)).

### Restarts

A call is a process (`claude -p` over `ssh`, usually) and the calling app is blocked on it, so a
restart of ai-space waits for the calls in flight: `SPACE_DRAIN_SECONDS` of grace (300, enough for
the long-form calls that take minutes), then a ledger
row with `interrupted: …` for whatever is still running, so a cut call is visible next to the ones
that cost money. `deploy/ai-space.service` uses `KillMode=mixed` for the same reason — with the
systemd default the `ssh` children die the moment the restart begins. See `docs/scheduler.md`.

### Images

`POST /api/model/image` asks for pictures instead of text: create from the prompt, or edit the images the request carries. It takes `prompt` (at most 32K characters), `images` (as for `run`: base64, up to 8, named `img1.png`… in order), and optional `model`, `tag` (default `image`), `system` and `timeoutMs` (default 10 min, at most 30). The model resolves through the same layers as a run, under the tag, so a manifest's `model.tags.image: codex/intermediate` pins it. Two kinds of model draw ([Models](#models)): a picture model of the built-in model gateway, named by the call (`oa/gpt-image-1`, or a group with one), which goes to the gateway with no runtime; or a runtime whose capabilities say `image`, `codex-cli` ([runtimes.md](runtimes.md#images)). Any other runtime is a `400`. A call that names no model resolves as before, to whatever the layers give. Settings → Model gateway → Pictures lists the gateway's picture models and draws a test picture with one ([model-gateway.md](model-gateway.md#image-group)); a vendor that answers with a link is fetched under strict rules (https, public addresses only, no redirect, 20 MB, 30 s, image bytes), never a URL a request names.

The answer is `200 { ok: true, text, images: [{ type, data }], call }`: `data` is base64, `text` the runtime's one-line account, `call` the ledger row. A failed call, including one where the model answered without making a picture, is `502 { ok: false, error, call }`. The call shares the concurrency cap with runs, and its ledger row carries the tokens the runtime reported for driving its image tool. What the image tool itself costs is not reported, so the row's cost figure covers the text tokens only.

### Imported history

An app that kept its own call table before the service existed can bring it along: `bun src/index.ts model-import <app> <file.jsonl>` reads one JSON object per line (`ts`, epoch milliseconds or an ISO time ending in `Z` or an offset; `tag`, `model`, `backend`, `ok`, `durationMs`, `promptChars`, `outputChars`, `inputTokens`, `outputTokens`, `cacheReadTokens` / `cacheWriteTokens` or one combined `cacheTokens`, `costUsd`) and writes the rows with `origin: import`. A row already present (same app, start time, tag and duration) is skipped, so the command can be run again after an app exported more. The export itself is the app's business: one query over its table, one line per row.

### Agent tasks

A task with an `agent` target (`docs/scheduler.md`) runs on the runtime the target names, from the scheduler, inside the app directory with the prompt file on stdin. The adapter reads the runtime's own envelope: the answer becomes the run's output, a reported error fails the run, and the usage and cost travel on the run result to a scheduler hook that writes the ledger row with `tag` = the task name, the runtime's name and `origin: task`. The row exists even when no usage came back (a timeout, an older CLI), so the count of calls stays honest.

## Budgets

A daily budget caps what an app's model calls may spend in one day, in tokens, in money or both; a budget without an app caps the whole Space. A call an app sends while its own budget or the Space's is used up is refused before it reaches a runtime, answered `429 budget exceeded`, and recorded in the ledger as refused. Budgets live in `space.db` (`model_budgets`) and are set in Settings → Usage → Model usage or with `space model budget`. The form there adds one only for the Space or an app that has none; one that is set is changed in its row. Budgets are part 4 of the development capabilities ([orders.md](orders.md#background-development-capabilities)); the first design also drew a line on a topic whose turn fell back, left out because topic turns write no ledger row (the last row of the table below).

**What counts.** The ledger, read when a call starts: the rows of the budget's day for that app (for the Space's budget, every app's), all four token kinds added up as the usage window counts them, and the cost as the window shows it (a reported figure, or the price estimate of [GPT cost estimates](#gpt-cost-estimates)). Imported history is not counted. A call the built-in gateway could not price counts its tokens and no cost, so a money budget does not see it: give such an app a token budget. Calls already running are not counted until they end, and the call that crosses the cap runs to its end: a budget stops the next call, it does not cut one off, so a day can end a little over its cap.

**The day.** A calendar day in the zone stored with the budget ([time.md](time.md#aggregation-and-clocks)): `[start of the local date, start of the next)`, so a day around a daylight-saving change has 23 or 25 hours, and a zone whose clocks skip midnight starts its day at the first instant it has. The zone is given when the budget is set: the panel sends the browser's zone and shows it in the form, the command needs `--tz` for a new budget and keeps a budget's zone when it changes the limits. The Server's own zone is never assumed. A budget's figures name their `day` and `resetsAt`, the instant the next day starts.

**Which calls it covers.**

| call | counted | refused past the budget |
| --- | --- | --- |
| an app's `POST /api/model/run` and `/api/model/image` (with its token, or the operator's with `app`) | yes | yes, `429` |
| a call another Space forwarded here (`/api/peer/model/*`, recorded under `<space>/<app>`) | in the Space's budget | yes, by the Space's budget; the caller reads the refusal as a `quota` failure with the reset time, rests that cell until then and moves to its next fallback |
| a scheduled agent task (`agent:` target) | yes | yes: the run fails with the budget's words before its runtime starts, and the task's failure notice says so |
| a chat turn in an app's chat widget ([chat.md](chat.md)) | yes, under the app and tag `chat` | no: a person typed it and sees the answer; a budget never blocks the person's own turn, silently or otherwise |
| the Space's own calls (`space`: the command box's interpretation, the orders desk's sorting and schedule proposals, app links; not the goal check, below) | yes, in the Space's budget | no: each runs because the person did something; a budget for the app `space` cannot be set |
| the orders desk's goal check (`space`, tag `orders.goal`, [orders.md](orders.md#goals)) | yes, in the Space's budget | yes: it runs because a loop did, not the person; a refusal is a failed check, the topic waits for the person and no round starts |
| a Developer turn on the Develop page (`space`, tag `develop.turn`, [develop.md](develop.md#usage-and-status)) | yes, in the Space's budget: one row per turn with the runtime's tokens and its cost, else the list price | yes: checked before the turn starts; a refusal is `429` and a notice in the session, never a turn cut off |
| a Develop session's title (`space`, tag `develop.title`, basic tier) | yes, in the Space's budget | yes: a refusal keeps the first line as the title |
| a drafted commit message on the Develop page (`space`, tag `develop.commit`, basic tier, [develop.md](develop.md#hand-in-commit-push-pull-request)) | yes, in the Space's budget | yes: a refusal drafts none, and the person writes it |
| a chat's title (`space`, tag `conversation.title`, basic tier, [unified-shell.md](unified-shell.md#as-built-the-conversation)) | yes, in the Space's budget | yes: a refusal keeps the first message as the title |
| other agent chat in the panel, orders' topic turns and delegations | no | no |

The last row is a finding, not a choice: those turns run on their runtime through `src/space/agents/` and write no ledger row, so their tokens and cost are not in the ledger and no budget can count them. Developer turns are the first recorded ([develop.md](develop.md#usage-and-status)); when others are, the table gains them.

**The refusal.** Before the request reaches a runtime, and before an event stream starts (so `stream: true` gets JSON too):

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 18342
content-type: application/json

{ "ok": false,
  "error": "budget exceeded: the daily budget of notes is used up for 2026-12-09 (Asia/Tokyo): 2104000 of 2000000 tokens; it resets at 2026-12-09T15:00:00.000Z",
  "budget": { "app": "notes", "tokens": 2000000, "timezone": "Asia/Tokyo", "day": "2026-12-09", "since": "2026-12-08T15:00:00.000Z",
              "resetsAt": "2026-12-09T15:00:00.000Z", "used": { "tokens": 2104000, "costUsd": 1.92, "calls": 311 }, "exceeded": "tokens", "updatedAt": "…" },
  "call": { "id": 9120, "backend": "budget", "status": "error", "durationMs": 0, "trace": { "tries": [], "stop": "budget" }, … } }
```

The ledger row has the app, tag, model and layer as asked, no runtime, machine or usage, `backend: budget`, the message as its error and a trace that stops at `budget`; the status table is not told, since no runtime did anything. `Retry-After` is the seconds until `resetsAt`.

**What an app does with it.** Treat `429` with `budget` as *skipped for today*: keep the item for later and stop calling until `resetsAt` (or `Retry-After`); do not retry sooner, and do not fall back to a runner of its own, which would spend the same account outside the ledger. Work that must not wait goes to the person (a notification) rather than around the cap. An app that wants to know its room before a batch reads `GET /api/model/budgets` with its token.

**API.**

```
GET    /api/model/budgets                every budget with today's figures (`budgets`, the Space's first); an app's token may read
PUT    /api/model/budgets/space          { tokens?, costUsd?, timezone } set or replace the Space's budget; null or absent = no such limit
PUT    /api/model/budgets/apps/:app      the same for one of this Space's apps (404 for an unknown one)
DELETE /api/model/budgets/space          remove it: { ok, removed }
DELETE /api/model/budgets/apps/:app
```

The writes are the owner's (the panel, the operator token, the signed-in owner); an app's token gets `403`, so an app cannot raise its own cap. `tokens` is a whole number from 1 to 10^12, `costUsd` above 0 and at most 10^6, `timezone` an IANA zone (`CST` or `UTC+9` are refused); at least one limit; unknown keys are refused.

**Where it was compared.** Orca (`stablyai/orca`, MIT) and OpenChamber (`openchamber/openchamber`, MIT) were read for how they show limits; no code was copied. Both show the vendor's own windows (Claude's 5 h and 7 d, Codex's, a dozen others) as a used percentage with a reset time, read from the vendor's usage endpoints with the signed-in account's credentials, with colour as the window fills and the last known figure when a read fails. Taken from them: a bar per limit that turns amber near the cap and red past it, "resets in …" next to the figure, the reset instant carried as data (Orca's `resetsAt`, OpenChamber's `resetAfterSeconds`, here `resetsAt` and `Retry-After`), and the runtime's own reset time when the error names one. Left out: polling vendors' private usage endpoints with the person's OAuth tokens (another credential path and an API that changes under them; the status table reads limits from the calls' own errors instead), switching to another account when one is limited (Orca's managed accounts; the fallback list is the explicit form of that here), redeeming reset credits, and a used/remaining toggle. Neither has a cap of its own on what an app may spend: that is this Space's addition, because here unattended apps make the calls.

### Verified / Not verified

Verified: the budget table, the local day (Tokyo, UTC, Los Angeles across both daylight-saving changes, Santiago where midnight does not exist, month and year ends, the same answer under `TZ=UTC` and `TZ=Asia/Tokyo`), today's use with imports and other days left out, the app's budget refusing before the Space's, a new day starting with room, the `429` with its budget, `Retry-After` and ledger row for `run` with and without `stream`, a forwarded call meeting the Space's budget, a scheduled agent task refused without resting its runtime, a direct service call (the chat widget's path) counted and not refused, the routes with an app's token refused (`src/space/model/budgets.test.ts`); the command's transcripts (`src/cli/__golden__/model.txt`); the panel's budgets and runtime limits in an isolated Server in both languages, both themes, at 1440 and 375 (`verify-space`).

Not verified: a refusal read by a real hub forwarding to a real peer (the classification of the message as a quota with its reset time is tested; the two-machine round trip is not); budgets under load, where calls in flight make a day end over its cap by up to the concurrency cap's worth of calls.

## API

```
POST /api/model/run                       run one call (app token, or operator token + app)
POST /api/model/image                     pictures from a prompt and optional input images (same tokens)
GET  /api/model/status                    backend, configured `runtimes`, concurrency cap, calls running and waiting, `servesPeers`, the fallback lists (`fallback`), the status cells (`machines`)
GET  /api/model/usage?window=24h&app=x    totals and sums by app, by app/tag/model/machine, by model/machine, by backend/origin over 5h | 24h | 7d | 30d, plus `history`: lifetime totals and per-day sums since the first row; on a hub without `app`, the peers' rows too and `peers` (which answered)
GET  /api/model/calls?app&tag&limit       recent calls, newest first, with `fallbackFrom`, `tries` and `trace` when they have them; on a hub without `app` or `tag`, the peers' calls too
GET  /api/model/apps                      every app's model per tag and the layer that chose it
GET  /api/apps/:app/model                 the same for one app
PATCH /api/panel/apps/:app/model          set or clear a panel override (same-origin browser only)
GET  /api/model/budgets                   daily budgets with today's figures; PUT/DELETE …/budgets/space and …/budgets/apps/:app (owner) ([Budgets](#budgets))
```

The read routes carry no token, like the scheduler's: the panel runs in a browser that never holds the operator token (`docs/panel.md`).

## Panel

Settings → Models lists every app on one line under the default model, sorted by title: the model its calls run on now, the layer that chose it, and how many of its tags run on another model. A click opens the app's page, with a row for the app and one per tag: the model it runs on now, the layer that chose it and the `space.yaml` value, with a select that sets or clears the override (saved at once, used by the next call); back returns to the list.

Settings → Usage → Model usage opens a floating window. It reads the open Space's own ledger, and its header names that Space: the calls of the apps that run there, including those it sent to another machine (`machine` and `peer:<name>` in the backend rows). On a hub it also shows its peers' calls, read from their ledgers ([model-machines.md](model-machines.md#the-hubs-usage-page)). It starts with the daily budgets: each with a bar per limit (amber from 80 %, red when used up), the day and its zone, when it resets, edit and remove, and a form that adds one for the Space or one of its apps ([Budgets](#budgets)); then the runtime limits: each runtime that met its account's credit, quota or rate limit, whether it rests now and until when, and the last limit it met and how long it rested ([model-machines.md](model-machines.md#status)). Then: the window selector (5 h matches a subscription's rolling quota), four cards (calls, tokens, cost, model time), a table by app, purpose and model with the four token kinds side by side, a table by model and backend, and the last thirty calls with their outcome (a fallback and the [trace](#trace) included). Below the window comes the history: days recorded, lifetime calls, tokens and cost with the daily average, a day grid over the last year (one square per day, shade by that day's tokens, cost or calls) and weekly bars. The panel refreshes every 30 s while open.

## Adopting it in an app

An app that has its own runner keeps it and adds one more backend, tried first when `SPACE_API_URL` (ai-space's loopback address) and `SPACE_APP_TOKEN` are set:

```ts
const res = await fetch(`${process.env.SPACE_API_URL}/api/model/run`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${process.env.SPACE_APP_TOKEN}` },
  body: JSON.stringify({ prompt, model: "haiku", tag: "translate", timeoutMs: 120_000 }),
  signal: AbortSignal.timeout(130_000),
});
const body = await res.json();
if (res.status === 429) return SKIP_TODAY;   // a daily budget is used up: keep the item, call again after body.budget.resetsAt
if (!body.ok) return null;   // body.error says why; the call is already in the ledger
return body.text;
```

The app's own accounting can go once every call it makes goes through the service. Its `CLAUDE_SSH_HOST` and `ANTHROPIC_API_KEY` move to the workspace `.env` as `SPACE_MODEL_SSH_HOST` and `SPACE_MODEL_API_KEY`.

An app that shows the answer while it is written adds `stream: true` and reads the body as `text/event-stream`: split on blank lines, skip blocks starting with `:`, take `event:` and `data:` (JSON), append every `delta` text to the page, and finish on `done` (the answer, authoritative) or `error`. A Bun client passes `timeout: false` to `fetch` on either shape: Bun drops a connection idle for five minutes, and a non-streamed call sends nothing until it answers.

## Failure modes

| situation | behaviour |
| --- | --- |
| The runtime is not installed or not logged in | Every call fails with the runtime's message; each failure is a ledger row, so the panel shows a column of errors rather than silence. A fallback list does not move on for a refused sign-in. |
| Out of credit, quota used up, rate limited | The cell rests for a time set by the cause or named by the runtime ([model-machines.md](model-machines.md#status)); a call with a fallback list moves to its next entry. |
| An app's daily budget, or the Space's, is used up | `429 budget exceeded` before any runtime, with the budget and `Retry-After`; one ledger row with `backend: budget` ([Budgets](#budgets)). |
| ssh host unreachable | Same: `ssh` exits non-zero, the call fails with its stderr. |
| Call longer than `timeoutMs` | The process is killed; the call fails with `timed out`. |
| More calls than the cap | They wait in order; `GET /api/model/status` shows how many. `durationMs` starts when a call gets its slot, so the wait is not in it. |
| ai-space restarts mid-call | Graceful restarts wait up to `SPACE_DRAIN_SECONDS` (default 300 s) for in-flight calls to finish, then record `interrupted` ledger rows for any still running ([Restarts](#restarts)). Only an ungraceful crash or `SIGKILL` kills the process without writing a row. |
| An app sends the operator token | It must name `app` in the body; without it, 400. |
| A prompt over 2 MB | 400. |

## Follow-ups

- Per-app and per-tag switches, with the panel able to flip them once it holds a credential for mutating routes.
- Budgets over other periods (a week, a rolling 5 h like a subscription's), per tag, and a warning before a budget is used up.
- Lanes: a concurrency cap per runtime or machine, so a slow runtime does not hold the slots another one could answer with. The cap is still one for the whole service, and a fallback keeps its slot.
- Fallback for image calls: `/api/model/image` runs its one runtime, as before.
- Batch hints: the service could tell an app, from its own ledger, that its calls are mostly fixed overhead.

### GPT cost estimates

A Codex CLI row is priced at OpenAI's list price from the price module ([prices.md](prices.md#the-order)): the owner's `openai/<model>` in `gateway-prices.yaml`, else ai-space's catalogue (`src/space/prices/tables/openai.json`, fetched daily), else models.dev's `openai` catalogue, so a new model has a cost from the day either lists it, on every machine, without a release or a deploy. A model priced from models.dev gets models.dev's input, cache read, cache write (null when models.dev has none: a call that wrote to the cache stays unpriced) and output, its one long-context tier as multipliers (a model whose tier does not fit one input multiplier is not filled), and no Fast multiplier. When any of them changes, the table is rebuilt and earlier rows follow. The ledger estimates costs per call at read time, including existing rows, without rewriting the stored cost. Non-cached input, cache writes, cache reads and output are charged separately. Above 272,000 total input tokens in one request, input/cache rates double and output rates multiply by 1.5. Only a `slim` row is known to be one request (it has no tools): a full call's, an agent run's or an imported row is the sum of its requests (`codex exec` reports nothing finer), so it is estimated at the base rate, which is too low when a request was over the threshold. A Developer turn on Codex is priced request by request before its row is written ([develop.md](develop.md#list-prices-and-long-context)). Being worked out at read time, this holds for earlier rows without a stored cost too; a row with one, as Developer turns have, keeps it. The same expression feeds recent calls, grouped totals and daily history. Reported costs (including zero) always win. Unknown models and missing input/output usage stay unpriced and contribute nothing to cost totals.

These are standard API-equivalent estimates, not subscription bills. The ledger does not record service tier, regional processing or tool charges, so those adjustments are excluded. Historical estimates follow the prices in force.

### Shared GPT price catalogue

`GET /api/model/pricing` is a read-only route, with the same loopback access boundary as model usage. It returns `{ ok: true, version: 1, asOf, currency: "USD", unitTokens: 1000000, source, models, filled, sources, anthropic?, deepseek? }`. Each model has `input`, `cacheWrite`, `cacheRead`, `output`, `longContext` (`{ threshold, inputMultiplier, outputMultiplier }` or null; for one request whose prompt is over the threshold, never for a turn's sum), and `fastMultiplier` (number or null). Null means unavailable, not zero. Rates come from the price module's vendor list prices ([prices.md](prices.md#the-order)); `sources` says where each came from (`price file`, `ai-space openai <asOf>`, `models.dev openai`), `filled` names the ones from models.dev (`{ "gpt-…": "models.dev 2026-11-24" }`), `asOf` is the catalogue's OpenAI date, and `fastMultiplier` only ever comes from ai-space's own data. Both the ledger SQL and the HTTP route read the same table. `anthropic` and `deepseek` are `{ source, fetchedAt, unitTokens, models, sources }` with those vendors' list prices per model id (`claude-opus-5-5`, `deepseek-flash`, …) in the same shape without `fastMultiplier`, from the same sources; the ledger does not use them, they are there for apps that price Claude and DeepSeek transcripts (ai-usage), so an app needs no price table of its own. It also covers GPT-5.4 and GPT-5.3 Codex so consumers can price their older history. Date-suffixed snapshot ids use the base model rate.

ai-usage fetches and caches this catalogue instead of maintaining GPT prices itself. A change of any price source (the owner's file, the fetched catalogue, models.dev) updates consumer estimates after their next refresh; historical rows use the current catalogue. The ledger assumes Standard because it has no service-tier data, while ai-usage can apply Fast multipliers when its transcript records a tier.
