# Runtimes

For detailed model selection and request examples, see [Model Tiers and Request Modes](model-tiers-and-modes.md).

Status: implemented for Claude Code (`claude-code`), DeepSeek Harness (`deepseek-harness`), the Anthropic Messages API (`anthropic-api`), Codex CLI (`codex-cli`: completions, agent runs, local chat and images), Antigravity CLI (`agy-cli`: local agent runs and chat only, never completions), and any agent that speaks the Agent Client Protocol (`acp`: local agent runs and chat, declared in `runtimes.yaml`; [below](#acp-agents)). ai-space's own agent harness is one too (`space-harness`: local agent runs and chat; [below](#the-space-harness)). Other coding agents and model APIs are added as further kinds; the interface below is what they implement.

## Why one layer

ai-space starts an AI runtime in three places: the model service answers an app's request (`POST /api/model/run`), the scheduler runs an agent task (a prompt file in the app directory), and the panel runs a chat turn. Before this layer each place spawned `claude` its own way and knew nothing of any other runtime. Now each asks a runtime adapter for one of three operations, the adapter knows its CLI or API, and a registry says which runtimes this space has. Adding a runtime means adding one adapter; the three callers do not change.

## Operations

| operation | caller | what it is |
| --- | --- | --- |
| `complete` | model service | One answer to one prompt with the request's own system prompt, model, tools and thinking cap. Uses slim mode by default; full mode retains native CLI context and tools (see [completion modes](#completion-modes)). May run on another machine (a peer or an ssh login) only when it needs nothing of this one: slim mode with no tools or only WebSearch/WebFetch ([placement](model-machines.md#placement)). |
| `agent` | scheduler | A coding agent at work: the runtime's own system prompt and tools, the prompt file on stdin, inside the app directory. Always local: it needs the directory. |
| `chat` | panel | One turn of a conversation, streamed as the runtime's own events; a session id gives continuity. Always local, for the same reason. An interactive turn goes to a process kept for the conversation ([Live chat](#live-chat)). |

A fourth, optional operation, `image`, makes pictures for the model service's `POST /api/model/image` ([model.md](model.md#images)): `codex-cli` has it, and so does a deprecated `anthropic-api` runtime through the built-in model gateway. A picture from the built-in model gateway needs no runtime: the app names a picture model of the gateway ([model.md](model.md#models)).

A runtime is an agent CLI (Codex CLI, Claude Code, DeepSeek Harness, Antigravity CLI, an ACP agent, or ai-space's own [harness](#the-space-harness)). The built-in model gateway is not one: an app's call that names a gateway model (`ds/deepseek-chat`) goes to the gateway with no runtime, and pictures and speech from the gateway never need one. A runtime may still use the gateway's Messages API (Claude Code with `gateway: space`). A gateway provider may not be named like a runtime, since `name/model` goes to the runtime.

An adapter declares which of the three it supports (`capabilities`). A caller asking for one it lacks gets a clear error (a 400 from the model API, a 501 from chat, a failed run from the scheduler), never a silent fallback to another runtime. The one way an answer moves to another runtime is a [fallback list](model-machines.md#fallback) the operator wrote, for account and link failures only, and the ledger row says so.

Every operation reports what the runtime said about the model call, token counts and cost when it gave them, and the model service or the scheduler hook writes the ledger row (`runtime`, `backend`, `model`, usage). Nothing is estimated: a runtime that reports no usage leaves the row without figures.

## Kinds

| kind | complete | agent | chat | login | notes |
| --- | --- | --- | --- | --- | --- |
| `claude-code` | yes, local or ssh | yes | yes | the CLI's own (`claude login`) | `claude -p --output-format json` for answers and agent runs, `stream-json` for chat, `--resume` for continuity. Answers over ssh: every argument validated, the system prompt base64-encoded. Files (chat attachments) are opened with `Read`; over ssh they travel with the prompt as one tar archive unpacked into a temporary directory. |
| `deepseek-harness` | yes, local or ssh | yes | yes, with ACP live chat | a DeepSeek API key in the harness home, or the harness's signed-in account | `dsh --profile headless --json` for answers and agent runs, the task on stdin; `--session-id` for continuity; `dsh --profile acp` (Agent Client Protocol over stdio) for live chat, approvals, resume and cancel (no steering). A `--patch` overlay per run sets the system prompt, model, thinking (`reasoningEffort`), tool rows and, for an agent task, the sandbox and approval preset: an answer runs with the harness identity, runtime context and every tool off (6,872 input tokens as shipped → 32), a chat keeps them and adds the agent's prompt as persona. `provider: deepseek-account` uses the signed-in account instead of an API key. Usage from the `step_end` events, cost from DeepSeek's list prices at peak (off-peak is half), from the price module ([prices.md](prices.md)). Chat events are translated into Claude Code's `stream-json`; transcripts read from the harness's session log. Live chat passes images when the harness advertises an image-capable route (the signed-in account route does); answers, agent runs and one-shot chats refuse files. |
| `codex-cli` | yes, local or ssh | yes | yes, local | the CLI’s own Codex login | Slim or full completions with per-request instructions; `codex exec` agent runs in the app directory; persistent full-context chat with `exec resume`; see below. |
| `agy-cli` | no | yes, local | yes, local, with ACP live chat | the CLI’s own login (`agy`) | `agy --input-format stream-json --output-format stream-json --disable-slash-commands` for agent runs and one-shot chat; `agy acp` (Agent Client Protocol over stdio) for live chat with approvals, cancel, images, model/mode/effort switching and `session/load` transcript replay. Intentionally does not implement `complete` (never used as a raw model proxy). Sign-in status is probed via `agy models` (token-free). |
| `acp` | no | yes, local | yes, local | the agent's own, in a terminal | One adapter for every agent that speaks the Agent Client Protocol over stdio: its command is in `runtimes.yaml`, what it can do is what it announces ([ACP agents](#acp-agents)). |
| `space-harness` | no | yes, local | yes, local | none: the built-in model gateway's keys | This installation's own `space harness`, an agent loop on any text model of the model gateway ([The Space harness](#the-space-harness)). Never the default by itself, and `init` does not write it: it is opted in to. |
| `anthropic-api` | yes | no | no | an API key, or the built-in model gateway's token (`gateway: space`) | `POST /v1/messages`. Files (images) go as base64 image blocks; tools refused. Cost from Anthropic's list prices in the price module ([prices.md](prices.md)): the owner's `anthropic/<model>`, the catalogue, models.dev. With `gateway: space` (deprecated: an app names a gateway model instead; it still loads and answers, and is no longer offered in Settings) and a gateway provider with an OpenAI-style base, also `image` ([model-gateway.md](model-gateway.md#the-messages-api-anthropic-api-with-gateway-space-deprecated)). |

## Configuration

`<workspace>/runtimes.yaml` names the runtimes. Keys never go in the file; `apiKeyEnv` names the environment variable that holds one (the workspace `.env` is loaded into the environment). A new workspace gets one from `init`: the agent CLIs found on the machine, by absolute path, with `default:` the first of Claude Code, Codex and DeepSeek Harness ([install.md](install.md#a-new-workspace)). Without the file, the `SPACE_MODEL_*` variables describe a single Claude Code runtime, as before the file existed.

```yaml
default: claude                  # optional: runtime a bare model name goes to; without it every model must be runtime/model
runtimes:
  claude:
    kind: claude-code
    ssh: box                     # optional: answers borrow that machine's login
    bin: /usr/local/bin/claude   # optional: the CLI command (string or list); default claude
    chatArgs: [--foo]            # optional: appended to every chat turn
    claudeAiPages: true          # optional: chats keep the tools that make pages on claude.ai; default false
    gateway: space               # optional: answer through a model gateway: space or an address (docs/model-gateway.md)
  api:
    kind: anthropic-api
    apiKeyEnv: ANTHROPIC_API_KEY # default shown
    url: https://…               # optional
    # gateway: space             # instead of apiKeyEnv and url: the built-in model gateway
  dsh:
    kind: deepseek-harness
    ssh: box                     # optional: answers run on that machine's harness
    bin: /home/me/.npm-global/bin/dsh   # optional; default dsh (must be on the login shell's PATH over ssh)
    home: /home/me/.dsh          # optional: DSH_HOME, where session logs are read; default the CLI's own
    profile: headless            # optional: answers and agent runs; default shown
    liveProfile: acp             # optional: live chat; default shown
    provider: deepseek-official  # optional: model route; use deepseek-account for the signed-in account
  gemini:
    kind: acp                    # any agent that speaks the Agent Client Protocol (#acp-agents)
    preset: gemini-cli           # optional: fills in what is left out below (#acp-presets)
    bin: gemini                  # the command (string or list); needed without a preset
    args: [--acp]                # optional: what makes it speak ACP
    title: Gemini CLI            # optional: what messages call it; default the runtime's name
    env: { REGION: eu }          # optional: added to its environment; never a secret
    modes: { ask: default }      # what stands for each permission level in it: ask, edit, plan, full
  space:
    kind: space-harness          # ai-space's own harness (#the-space-harness); takes only models:
machines:                        # optional: ssh logins that answer as <machine>:<runtime>/<model>
  bare: { ssh: bare-alias }      # (docs/model-machines.md); a runtime's own ssh: still works, with a boot warning
fallback:                        # optional: where a call goes when its account or link fails (docs/model-machines.md#fallback)
  claude/basic: [bare:claude/basic, dsh/basic]   # [machine:]runtime/tier, never a higher tier than the key's
```

Every runtime takes `models:`, which pins a tier to a concrete model (`models: { basic: haiku }`); the pins win over the runtime's own defaults and, for Codex, its catalogue.

A model may name a machine: `bare:codex/basic` runs this space's `codex` adapter over ssh on a `machines:` login, and `box:codex/basic` sends the answer to peer `box`, which runs it with its own login ([model-machines.md](model-machines.md)). Chat and agent tasks never take a machine: they run where their app lives.

### Preparing a DeepSeek Harness

On the machine that runs it (Node 22.19 or newer):

```sh
npm i -g @deepseek-ai/dsh@alpha            # the alpha channel has --json, --session-id and ACP
dsh --profile headless --help              # initialises ~/.dsh/profiles/headless
dsh --profile acp --help                   # initialises the live-chat profile (Agent Client Protocol)
```

The DeepSeek Harness desktop app ships the same CLI at
`DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`; point `bin` at it
when that is the installation to use.

Put the key in `~/.dsh/.env` as `DEEPSEEK_API_KEY=…` (mode 600), or sign in to
the desktop app and set `provider: deepseek-account`: the `headless` profile
disables the account plugins, so an account runtime's overlay turns their rows
back on (`authorization`, `deepseek-account`, `credentials`) and the harness
uses the account grant in `~/.dsh/.credentials.yaml`. The `acp` profile keeps
them enabled, so live chat uses the account with no extra rows.

Then, in `~/.dsh/cordis.patch.yml`, keep session logs on the machine and readable by ai-space: the harness otherwise sends them to DeepSeek with each request, exports telemetry after feedback, and compresses them.

History reads plain `session.v4.jsonl` logs, falling back to `session.v3.jsonl` for older sessions. When both exist, v4 takes precedence; no log migration is needed.

The `acp` app advertises `promptCapabilities.image` for an image-capable route; ai-space sends image blocks only when it does, and the chat API accepts images for an interactive DeepSeek Harness turn only (a one-shot turn has no image path).

```yaml
- id: session-log-deepseek
  config: { enabled: false }
- id: session-telemetry-otel
  disabled: true
- id: session-persistence-jsonl
  config: { root: !!js dshHomePath("sessions"), compression: none }
```

`dsh --profile headless --dump-config` (and `dsh --profile acp --dump-config`) shows the composed rows. Models are named as the harness names them (`deepseek-flash`, `deepseek-v4-pro`); `provider:model` selects another provider the harness has configured.

A runtime whose key variable is empty is skipped with a warning at boot rather than failing it, so a space keeps running when one login is missing. `default` must name a runtime that remains.

A chat on Claude Code runs without its Artifact tool and without the Claude Docs connector (`--disallowedTools`): both make pages on claude.ai, and with them on, Claude takes them before W-Pages ([pages.md](pages.md#when-an-agent-publishes)). `claudeAiPages: true` on the runtime keeps them. Scheduled agent tasks, and a session a person starts in a terminal, are not changed.

Without the file, the space has the one Claude Code runtime the `SPACE_MODEL_*` and `SPACE_CHAT_*` variables describe, as every space had before the file existed: `SPACE_MODEL_SSH_HOST` is its `ssh`, `SPACE_MODEL_BIN` (or `SPACE_CHAT_BIN`) its `bin`, `SPACE_CHAT_ARGS` its `chatArgs`; `SPACE_MODEL_API_KEY` adds an `api` runtime and makes it the default for answers. Chat and agent tasks always use the `claude` runtime in that shape.

## Naming a runtime

- A model request's `model` may carry the runtime as a prefix: `api/claude-haiku-5-5`, `claude/sonnet`. A bare name (`haiku`) goes to the default runtime. The ledger stores the bare model and the runtime name in separate columns.
- An agent in `space.yaml` (`agents[].runtime`) and an agent task (`run.agent.runtime`) name a runtime: `run.agent.runtime` defaults to `claude` when omitted, while an omitted `agents[].runtime` follows the app/space model selection order ([Agent runtime and model selection](#agent-runtime-and-model-selection)). The manifest accepts any well-formed name; whether the space has it is checked when the agent is used, so a manifest written for one machine parses on another.

`GET /api/model/status` lists the configured runtimes with their kind, backend and capabilities. The boot log line names them: `runtimes claude (claude-code, ssh:box)*, api (anthropic-api, api) (file)`, the asterisk marking the default and the parenthesis whether the file or the environment described them.

### When nobody chose

A runtime that is there and signed out answers nothing, so what nobody chose follows the probes ([model-machines.md](model-machines.md#inventory)); what someone chose does not (`src/space/model/unchosen.ts`).

- **A conversation that names no model** starts on Settings → Default model, else on `SPACE_CHAT_MODEL` (a bare name, `sonnet` unless set, means Claude Code).
- **A new conversation a person starts** while that default certainly cannot answer (a probe found its CLI missing or signed out, and it has no address, key or answer of its own to show otherwise) may run on what stands in for it: the first chat runtime of `runtimes.yaml` that can answer, at its `intermediate` tier, else a model of the built-in gateway (its `intermediate` tier, or the first model that has not refused its key). `GET /api/agents` tells it as `standIn` of the Space's own agents whose model nobody chose; the start page and the Develop page's new session show it as their model and send it with the first message, and the conversation stays on it. Signing in to the default again ends it. Nothing else follows it: an app's agents, scheduled jobs, delegations, apps' calls and any request that names no model keep their runtime and fail with the reason, and a Default model saved in Settings, a value with its runtime (`codex/junior`) and a conversation that has begun are never replaced by the Space. The shell's start page goes one step further for the one conversation it starts, and shows it beside Send: where the model picked last, or an agent's default, cannot answer there now, it begins with one that can (`modelToStart`, [unified-shell.md](unified-shell.md#as-built-the-conversation)).
- **An app's call that names no model** goes to `default:`. `SPACE_MODEL_DEFAULT`'s built-in `sonnet` is a Claude name, so where `default:` is another agent CLI it means that runtime's `junior` tier.
- **A workspace without `runtimes.yaml`**, and without a runtime in the environment, starts as one Claude Code runtime found on the service's `PATH`. When a probe finds that one missing or signed out and another CLI of this machine signed in, and no runtime of this workspace ever answered or was signed in (`runtime_worked` in `space.db`), ai-space writes the `runtimes.yaml` that `init` would have written, its `default:` one that is signed in, and runs it at once: a turn that is running finishes on the runtime it began on. A Claude Code that is off the service's `PATH` is run by its path meanwhile, with nothing written. So an agent CLI installed after ai-space needs no restart. A runtime that worked and is signed out now changes nothing: signing in brings it back.

A `runtimes.yaml` that exists is never rewritten for this, and its `default:` is not second-guessed: calls that go to a signed-out `default:` fail as before, or go where `fallback:` says.

## Signing in

Claude Code and Codex are signed in to from the page: the start page's card and Settings → Models have a button (`src/space/runtimes/login.ts`, `src/web/CliSignIn.tsx`). The Server runs the CLI's own command on its own machine, without a terminal, and follows it to the end. The account is entered on the vendor's page only.

| | The person is at the Server's machine | From another computer |
| --- | --- | --- |
| Claude Code | `claude auth login` opens the page and hears from it when it is done | the same with no browser: its page, then the code that page shows, brought back to ai-space, which hands it to the CLI |
| Codex | `codex login` opens the page and hears from it on `localhost:1455` | `codex login --device-auth`: its page and a one-time code to type there |

The page counts as "at the machine" when it is open at a loopback address. Over an SSH tunnel that is wrong, so the page's address stays in reach, and Codex can be switched to the one-time code.

- `GET /api/model/login`: `{ logins: [{ kind, state, here, url?, code?, takesCode?, problem?, said? }] }`; `state` is `starting`, `waiting`, `checking`, `done` or `failed`. `url` and `code` are told only while it waits. `POST {kind, here}` starts one, or answers the one of that kind that still runs, so a second page or device shows the same one; with `instead: true` and the other `here` it begins anew that way (the one-time code instead of the opened page). `DELETE {kind}` gives up; `POST /api/model/login/code {kind, code}` hands over the code Claude's page showed.
- **A CLI that is signed in already is left alone.** The CLI is asked again before anything is started, since `codex login` signs the account out before it shows a page. When it is signed in, nothing runs, the answer is `done` and what the page knows is read again; when it does not say in time, nothing runs either (`problem: "unsure"`).
- Several CLIs may be signed in to at the same time; each has its own Cancel.
- All of them are the manager's ([auth.md](auth.md#the-spaces-manager)), the reading too, as it carries the one-time code. Under `SPACE_AUTH=external` with `SPACE_API_TOKEN` set a page has no credential to show, so the buttons are refused; the page then says so and gives the command for the terminal. The request names a kind; the command is a fixed one of `KIND_TRAITS` and the path is the one the probes found.
- What the CLI prints is neither logged nor stored. Only an `https` address of the vendor's own hosts becomes a link, and the CLI's last words, shown when a failure has no wording of its own, come without addresses, codes and tokens.
- It ends after 16 minutes (the vendors' codes last 15), with the Server, and when it is given up. Once the CLI says it is signed in, every CLI here is probed again before the page is told.

A peer's CLI is signed in to on the peer: the card shows the command to run there. DeepSeek Harness and Antigravity have no such command.

## Installing

Claude Code and Codex are installed from the same two places (`src/space/runtimes/install.ts`, `src/web/CliInstall.tsx`), and only when someone pressed the button: nothing is installed at boot, by a turn or by an app. The Server fetches the vendor's own installer (`https://claude.ai/install.sh`, `https://chatgpt.com/codex/install.sh`; `install.ps1` on Windows) and runs it as the account ai-space runs as, without ai-space's settings and tokens. Both put the CLI under that account's home, with its command in `~/.local/bin`, and need no administrator; Codex's also adds that folder to the shell profile's `PATH`. ai-space finds the CLI there whatever the service's `PATH` is.

- `GET /api/model/install`: `{ installs: [{ kind, state, problem?, said? }] }`; `state` is `downloading`, `installing`, `checking`, `done` or `failed`. `POST {kind}` starts one, and does not start a second; `DELETE {kind}` stops it. All of them the manager's ([auth.md](auth.md#the-spaces-manager)), the reading too. Where a page is refused (`SPACE_AUTH=external` with `SPACE_API_TOKEN`), it says so and links the vendor's page. The request names a kind; the address is a fixed one of `KIND_TRAITS`, and only a CLI the probes know to be missing is installed.
- A failure is told apart where the installer lets it: the network, a region that is not served (also when a page comes in the installer's place), a full disk, no permission, a damaged download, no `curl`, too little memory, a system without a version. The card offers it again, and the vendor's page for doing it by hand.
- A `runtimes.yaml` that names another path for the CLI is not rewritten: the page says that it is installed and that the file points elsewhere, and "Use it" (Settings → Models: "Add to runtimes.yaml") adds the new one beside it ([model-machines.md](model-machines.md#inventory)).
- It ends after 20 minutes, with the Server, and when it is stopped.
- From the start page it goes on to the [sign-in](#signing-in), on the page where it was begun (another open one shows the CLI as there, to be signed in to), except where only the gateway's models need Claude Code, which nobody has to be signed in to for them.

A peer's CLI is installed on the peer: the card links the vendor's page.

## Model gateways

A runtime can answer through a model gateway instead of the vendor its CLI was made for: Claude Code with `gateway: space` (the built-in model gateway), [the Space harness](#the-space-harness) always, `gateway: <url>` (another one, by its address), and `anthropic-api` with a gateway's `url` (or `gateway: space`, deprecated: an app now names a gateway model and needs no runtime, [model.md](model.md#models)). What a model gateway is, the built-in one's `gateway.yaml` (with its `tiers:`, which every `gateway: space` runtime uses unless it pins its own `models:`), its limits (passthrough only: vendors with an Anthropic Messages endpoint for text, no Codex), and how to use another gateway are in [model-gateway.md](model-gateway.md).

The gateway's own models need no runtime in the file: a conversation picks one directly, and a runtime the registry derives from `gateway.yaml` runs it, in ai-space's own harness (`space_harness`) or in Claude Code (`model_gateway`), as the person chooses ([model-gateway.md](model-gateway.md#in-a-conversation)). `RuntimeRegistry.get` and `resolve` know both; `list`, `tierOptions` and `spec` do not, so whatever walks the configured runtimes is without them.

## Code

`src/space/runtimes/`: `types.ts` (operations, specs, adapter interface, `chatFeatures`), `kinds.ts` (what each kind can do: `KIND_TRAITS`), `process.ts` (spawn, collect, kill the process group on timeout), `tar.ts` (in-memory tar archives for SSH requests), `tool-text.ts` (clipping tool output), `plain-command.ts` (whether a command is one plain call), `claude-code.ts`, `codex-cli.ts` (Codex completions, agent runs, chat and images), `codex-stream.ts` (opt-in local `codex app-server` text-delta completions), `codex-upgrade.ts` (reading `codex debug models` at boot and `space codex-upgrade`), `live.ts` (live chat's process pool and events), `claude-live.ts`, `codex-live.ts`, `deepseek-live.ts` and `agy-live.ts` (live chat over each runtime's protocol), `acp-peer.ts` (the Agent Client Protocol's transport, shared by every runtime that speaks it), `acp.ts`, `acp-live.ts` and `acp-presets.ts` (any [ACP agent](#acp-agents)), `deepseek-harness.ts`, `agy-cli.ts`, `anthropic-api.ts`, `space-harness.ts` with `space-harness.bunfig.toml` and `harness-transcript.ts` ([the Space harness](#the-space-harness)), `gateway-env.ts` (a Claude Code process's environment for a model gateway, the built-in one or another by its address), `own-access.ts` (whether a CLI that is not signed in can answer all the same), `discover.ts` (installed agent CLI discovery and initial `runtimes.yaml`), `transcripts.ts` (past sessions from each runtime's records), `cli-handoff.ts` (finding and opening a CLI session that a chat continues), `config.ts` (`runtimes.yaml` and the environment fallback), `edit.ts` (the comment-keeping text edits of `runtimes.yaml` ai-space makes itself: a runtime added from the panel or `space setup`), `registry.ts` (by name, `runtime/model` resolution), `testing.ts`, `testing-codex.ts`, `testing-codex-stream.ts`, `testing-dsh.ts`, `testing-dsh-acp.ts`, `testing-agy.ts`, `testing-acp.ts` and `testing-live.ts` (the fake CLIs tests use).

### Adding a kind

An agent that speaks the Agent Client Protocol needs no kind and no code: declare it as [`kind: acp`](#acp-agents).

A new kind is a name in `RUNTIME_KINDS` (`types.ts`), its spec and the keys `config.ts` accepts for it, an adapter and its case in `registry.ts`, and two per-kind tables that the compiler makes complete (each is a `Record<RuntimeKind, ...>`, so a kind missing from one is a type error):

- `chatFeatures` in `types.ts`: what an interactive chat turn does with `plan`, `effort`, a steer and a fork. The panel imports this file, so it holds nothing server-only.
- `KIND_TRAITS` in `kinds.ts`: the rest of what follows from the kind alone, which the modules that use runtimes ask instead of comparing kind names: the agent CLI's command and sign-in check (the model status table and the inventory), the vendor whose list prices price a chat turn (the Develop page's ledger), whether a chat turn takes images and may resume at an earlier message, how the Develop page's rewind names a turn, the answer options it takes (`full` mode, `serviceTier`, tools, files), whether an agent's manifest tool list applies, the tool that writes a [list of steps](#the-list-of-steps), whether it can run on a `machines:` ssh login, and whether its tiers are offered as the workspace's default model. What also depends on a runtime's configuration (`gateway:`, `provider:`) stays with the code that reads it. `kinds.test.ts` pins one row per kind.

## Windows

A CLI installed with npm on Windows is a `.cmd` file, and cmd.exe changes or cuts a system prompt passed through it. ai-space reads which program the file starts and starts that one itself (`npm-shim.ts`); a `.cmd` of another form is started as it is. Tested on the text of npm's own files, not yet on a Windows machine.

## Follow-ups

- Further kinds: another coding agent's CLI (its one-shot mode for answers and agent runs, its event stream for chat, usage read from where it records it), model APIs of other vendors.
- Chat events normalised across runtimes, with ai-space keeping its own transcripts; today the browser reads Claude Code's `stream-json` (other runtimes' adapters translate into it) and past sessions are read from each runtime's own files.
- DeepSeek off-peak pricing in the ledger (the price table takes the peak rate). A model no source prices is priced in `gateway-prices.yaml` ([prices.md](prices.md#the-owners-file)).
- Routing by tag. Daily budgets per app and for the Space are built ([model.md](model.md#budgets)); they cover the model service's calls and agent tasks, not agent chat, which writes no ledger row. Every agent already offers a runtime and model-tier picker, and an app's override sets its agents' default. Fallback lists between machines and runtimes are built ([model-machines.md](model-machines.md#fallback)).
- The Codex CLI through [another gateway](model-gateway.md#other-gateways), as Claude Code does now. The built-in model gateway cannot serve Codex: it does not translate to OpenAI Responses.

## Capability tiers

Use these four names consistently when discussing models or selecting them in requests:

| Tier | Request alias | Claude Code | Codex CLI (fallback; the catalogue decides) | DeepSeek Harness | Antigravity CLI |
| --- | --- | --- | --- | --- | --- |
| Basic | `basic` | Haiku (`haiku`) | Luna (`gpt-6-luna`) | `deepseek-flash` | `gemini-4-hydrogen-medium` |
| Junior | `junior` | Sonnet (`sonnet`) | Terra (`gpt-5.6-terra`) | `deepseek-flash` | `gemini-4-carbon-medium` |
| Intermediate | `intermediate` | Opus (`opus`) | Sol (`gpt-6.1-sol`) | `deepseek-flash` | `gemini-4-neon-high` |
| Advanced | `advanced` | Fable (`fable`) | Astra (`gpt-6-astra`) | `deepseek-v4-pro` | `gemini-4-neon-xhigh` |

These are operator-defined tiers, not a claim that two providers' models perform identically. Availability depends on the CLI and account. `codex/basic` selects Codex Luna; `claude/advanced` selects Claude Fable. A bare `advanced` uses the default runtime. Concrete model IDs still work. Unknown or unavailable models fail without silently switching provider or using a more expensive model; a [fallback list](model-machines.md#fallback) switches only as written, never to a higher tier, and the ledger records it. The DeepSeek Harness tiers are defaults: Flash serves basic, junior and the default intermediate, and only advanced uses Pro; a `models` mapping pins other names. The Anthropic API has no default tier mapping; its `models:` pins give it one ([model-gateway.md](model-gateway.md)). An ACP agent has one tier of its own, `intermediate`, whose model is the runtime's name and means "whatever the agent itself runs on"; `models:` names others, by the ids the agent offers.

Each runtime may override versions with a `models` mapping. The ledger records the resolved concrete model, not the alias:

```yaml
default: claude
runtimes:
  claude:
    kind: claude-code
  codex:
    kind: codex-cli
    ssh: box                         # omit for local execution
    bin: /home/operator/.local/bin/codex
    models:                          # optional pins; omit to follow the CLI's catalogue
      intermediate: gpt-6-sol
```

### Keeping Codex tiers current

Codex tiers are not written down. At boot each codex runtime reads the installed CLI's catalogue (`codex debug models`) on every machine it uses (this one, where agent runs and chat happen, and its `ssh` host, where completions go) and gives each tier the newest listed model of its family: basic Luna, junior Terra, intermediate Sol, advanced Astra, preferring models the catalogue does not mark for upgrade. A model counts only when every machine lists it. Until the catalogue answers, or when it cannot, the built-in names in the table above serve. A `models` pin in `runtimes.yaml` wins over the catalogue; the boot log names a pin that keeps an older model than the catalogue has.

So a new model arrives with a new CLI, which is also what makes the account accept it (`gpt-6.1-sol` under codex 0.156 was refused with "not supported when using Codex with a ChatGPT account"). `space codex-upgrade run` (also `bun run codex-upgrade`; the bare noun prints its help) runs `codex update` on every such machine, sends each tier's model a one-line prompt there, and restarts the `ai-space` background service so the next boot reads the new catalogue. It never edits `runtimes.yaml`. `--dry-run` only reports the tiers the installed CLI gives; `--no-update` keeps the installed CLI; `--no-restart` leaves the restart to the operator. A tier model with no price from the price module ([prices.md](prices.md#the-order): the owner's `gateway-prices.yaml`, ai-space's catalogue, models.dev, as cached in the workspace) is named in the output: its ledger rows show no cost until it is priced. One priced only by models.dev is named too, as a hint to add it to `src/space/prices/tables/openai.json` for its Fast multiplier.

To default only application model calls to Codex, set `SPACE_MODEL_DEFAULT=codex/basic`. Space Assistant can select either configured CLI runtime independently of the model service default. Explicit application model settings take precedence; change those individually.

## Codex CLI completions

Local runtimes can opt into real text deltas for tool-free `slim` requests by adding `streamCompletions: true` to their `codex-cli` entry in `runtimes.yaml`. This uses `codex app-server` over stdio when the caller requests streaming; ordinary completions, full/tool/file requests and chat retain the existing paths. SSH runtimes reject this option. There is no fallback or replay after partial output: a fallback list moves on only before the first delta.

The adapter creates an ephemeral thread in a temporary directory, supplies the request's system prompt, disables optional context, native tools, plugins, hooks and configured MCP servers, and refuses any unexpected tool/approval request. The saved CLI login stays in place. Output is bounded, timeout/abort kills the process group on Linux, and token usage still reaches the model ledger. The app-server protocol is version-dependent: test the installed CLI before enabling the option. See the [official protocol](https://learn.chatgpt.com/docs/app-server).

The opt-in was tested with a fake stdio server and the deployment CLI: a short Chinese probe delivered 42 text deltas, first after 5.14 seconds and completion after 7.44 seconds. This enables overlap with TTS; it does not promise a sub-second first token. `src/space/runtimes/codex-stream.test.ts` covers isolation, incremental output, usage, cut streams, cancellation and unsupported tool requests.

Motivation: applications must be able to use a Codex login independently of a failed Claude login, with inexpensive models and their own instructions. `codex-cli` implements `complete` locally or through SSH, and `agent` and `chat` locally (see [Codex agent runs](#codex-agent-runs)). Requires a Codex CLI with `--ignore-user-config`, `--ignore-rules` and `--ephemeral` (validated with 0.156.1); the SSH host needs Bash, tar and GNU timeout. Authenticate on the machine that actually runs Codex, using `codex login`. Credentials remain in that machine's Codex home.

In the default slim mode, the adapter runs `codex exec --json` in a fresh temporary directory. The request's `system` becomes `model_instructions_file`, replacing Codex's built-in model instructions; `prompt` arrives on stdin separately. Quotes, Unicode, newlines and large instructions travel as file bytes, never interpolated shell code. Over SSH both files arrive in one tar stream before the CLI starts. Request files are removed afterwards. A remote timeout bounds execution if the SSH connection drops; cancellation kills the local process group immediately, while a disconnected remote call can remain until its timeout.

In slim mode, user configuration and exec rules are skipped, project instructions and skill instructions disabled, and shell, browser, apps, plugins, memories and subagents disabled. Execution uses a read-only sandbox. In explicit `slim` mode, requested tools and file attachments are rejected, not silently ignored (for `WebSearch`/`WebFetch` lists and image attachments in omitted or `full` mode, see [Completion modes](#completion-modes)). Machine-wide managed policies still apply.

In slim mode, reasoning effort is fixed to `low` to control usage. Full mode uses the CLI default. The existing `thinking` field is accepted for compatibility but does not impose a numeric budget or disable reasoning (including `thinking: 0`). As with other CLI adapters, `maxTokens` is not a hard output cap. Requests are single-turn and ephemeral; the adapter never switches model itself (a [fallback list](model-machines.md#fallback) in `runtimes.yaml` can, after the adapter has given up). Tool-free slim completions retry recognized transient transport failures (such as SSH broken pipes and connection resets) up to three times, waiting 1, 2 and 4 seconds. All attempts and waits share the original request timeout; cancellation interrupts backoff. Authentication, configuration, malformed output and completed answers are not retried. Full-mode, tool-using, agent, chat and image calls are never replayed by this policy. The CLI itself may also retry transient transport failures. A disconnected remote attempt may run until its original timeout, so retries can incur additional usage not reported by the interrupted process.

Only a complete successful JSON event stream with a nonempty final message is accepted. A zero exit code with `turn.failed`, malformed output or an incomplete stream is a failure. An `error` event (Codex may write one for a connection it then makes again) fails the call unless a nonempty answer and `turn.completed` follow it. Streaming callers receive one final text chunk after validation. Usage is recorded from Codex's actual counters; cached input is separated from total input, and no dollar cost is invented for subscription usage.

Example request (sent with the app's bearer token):

```json
{
  "model": "codex/basic",
  "system": "Translate financial news into Chinese. Return only JSON with key translation.",
  "prompt": "The Federal Reserve held interest rates steady.",
  "tag": "translate"
}
```

References: [non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode), [configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference), [Codex pricing](https://learn.chatgpt.com/docs/pricing). Standard mode is used; no fast service tier is requested.

## Completion modes

The model API and `space model run --mode slim|full` share two modes for both
`claude-code` and `codex-cli`. The model tier and the completion mode are independent.

| Behavior | `slim` | `full` |
| --- | --- | --- |
| Context | Isolated application request; optional CLI context disabled | Native CLI configuration, project instructions, skills, MCP and available tools |
| System prompt | Custom `system`, or the application default | Custom `system` replaces the native base instructions; omit it to keep the native base instructions |
| Tools | Explicit tool lists and attachments rejected | Native tool set; Claude also accepts a selective `tools` list and internal attachments |
| Working directory | Codex uses a temporary directory; Claude uses safe mode | Local service working directory, or the SSH login directory on the execution host |
| History | One request | One request with native context, not an automatic resume of earlier conversations |

The default for existing text-only calls is slim. For compatibility, requests that
omit `mode` may still request the legacy selective tool/attachment behavior. Other
runtime kinds reject explicit `full` instead of silently treating it as slim.
The ledger records the mode for new mode-aware and text-only model calls; older,
imported and legacy selective-tool records may have no mode.

Claude slim uses `--safe-mode --strict-mcp-config --tools "" --system-prompt ...`.
Safe mode requires a CLI version that supports that flag; it disables project
customizations, skills, plugins and hooks. Full omits those context restrictions.
Codex slim skips user configuration and rules, disables optional context messages,
sets `agents.enabled=false`, and disables execution, code-mode host, integrations
and discovery features. Full retains native configuration and tools. Both Codex
modes retain the read-only sandbox and never-approve policy: full context does not
authorize unrestricted writes. Only a full request's own `permissionMode`
([model.md](model.md#call)) widens it: `--permission-mode` for Claude Code, the
`workspace-write` or `danger-full-access` sandbox for Codex. Full uses the CLI's reasoning default; slim uses
low reasoning. Codex accepts WebSearch/WebFetch tool lists; full without an explicit
list exposes native tools. Image attachments are supported with omitted or full
mode (explicit slim rejects attachments): images are staged in the request directory
and passed with one `--image` flag per file, locally and over SSH. Temporary copies
are removed on completion; source files are preserved.

**Codex 0.156.1 limitation:** even with tool execution disabled, this CLI still sends
`exec`, `wait` and asynchronous-input definitions. Slim disables optional tool facilities, but cannot promise a completely empty
tool surface or zero tool-schema tokens in this CLI version. A measured
single-line translation dropped from 4,097 to 1,688 input tokens with optional context
disabled; these are example measurements, not a fixed budget.

```json
{"model":"codex/basic","mode":"slim","system":"Translate to Chinese. Return JSON only.","prompt":"Hello"}
```

```json
{"model":"claude/intermediate","mode":"full","system":"You are a code reviewer. Report concrete defects with file references.","prompt":"Review this workspace without changing files."}
```

These modes apply to model completions. Scheduler agent execution and persistent
panel chat keep their existing contracts.

Codex full completions, all panel agents (Space Assistant and app agents, including resumed
sessions), and scheduled agent runs explicitly set `web_search="live"`. Live web
search is available by default on every execution host, independently of its
Codex user configuration or the selected sandbox. Slim text-only completions and
image-only calls retain their tool restrictions.


## Live chat

Motivation: a one-shot chat turn (`claude -p`, `codex exec`) cannot ask before an action its permission tier does not cover, so the action was refused and the person had to raise the tier and ask again; and a message written while the agent worked waited for the whole turn to end. A turn that stays connected to its runtime can do both.

A chat request with `interactive: true` (every client sends it: the panel, the Mac, the iPhone and Android) goes to a process the runtime keeps for the conversation instead of a CLI started for the turn. The process stays open after the turn; the conversation's next turn reuses it when it names the same session and matches the process's working directory, system prompt, tool list and environment (a different identity starts a new process with `--resume` or `session/resume`). Model, tier and Claude Code's effort may change from turn to turn: the process switches in place where the runtime allows it ([a refused switch](#a-refused-switch)). A working directory that is gone ends the turn with its name, not with the CLI's. An idle process is closed after 10 minutes, at most 6 idle ones are kept per runtime (oldest out first), and all of them close when ai-space shuts down; one whose background jobs still run is kept longer ([Background work](#background-work)). A request without the flag (a client older than its Space) keeps the one-shot path.

| | Claude Code | Codex CLI | DeepSeek Harness | Antigravity CLI |
| --- | --- | --- | --- | --- |
| process | `claude -p --input-format stream-json --output-format stream-json --replay-user-messages --permission-prompt-tool stdio`, user messages on stdin | `codex app-server`, JSON-RPC over stdio; `thread/start`, or `thread/resume` for a session | `dsh --profile acp`, JSON-RPC over stdio; `session/new`, or `session/resume` for a session; the persona and first route travel in a `--patch` overlay | `agy acp`, JSON-RPC over stdio; `session/new`, or `session/resume` for a session; `session/set_model`, `session/set_config_option` (`thought_level`) and `session/set_mode` switch settings between turns |
| approvals | the CLI's `can_use_tool` control request; the answer allows with the input as asked or denies | `item/commandExecution/requestApproval`, `item/fileChange/requestApproval` (`accept` / `decline`), `item/permissions/requestApproval` (the requested grant for the turn, or none); a connector's tool: `mcpServer/elicitation/request` ([connectors](#a-connectors-tool)) | `session/request_permission` with one-shot options; the answer selects `allow_once` or `reject_once` | `session/request_permission`; the answer selects `allow_once` (or `allow_always`) / `reject_once` (or `reject_always`) |
| tier | `--permission-mode`: the read-only default becomes `default`, which asks before an edit or a command that changes files | read-only sandbox with `approvalPolicy: "on-request"`; edit files: `workspace-write`; all permissions: `danger-full-access` with `never`; plan: read-only with `never` | `DSH_PERMISSION_MODE`: read-only, workspace-write, or danger-full-access (approval `never`); plan is read-only | `session/set_mode`: `default`, `accept-edits`, or `plan`; `bypassPermissions` passes `--dangerously-skip-permissions` at spawn |
| message added to a running turn | a user message written to stdin; the CLI reads it once the running tool call ends. Written as the turn ends, it starts the CLI's next turn and the run lasts until that one ends too | `turn/steer` with the running turn's id; refused once the turn has ended | none: ACP carries one prompt at a time and has no way to add a message | none: ACP carries one prompt at a time and has no way to add a message |
| stop | `interrupt` control request; with a message still waiting in the CLI, the process is ended instead | `turn/interrupt` | `session/cancel`; the prompt settles `cancelled` and the process waits for the next turn | `session/cancel`; the prompt settles `cancelled` and the process waits for the next turn |
| questions | `AskUserQuestion`, which asks the host through `can_use_tool` in every permission mode; the answer allows it with `answers` (question text → the chosen labels, comma-joined) added to its input, or denies it as skipped | `request_user_input` (`item/tool/requestUserInput`), enabled outside plan mode with `--enable default_mode_request_user_input`; the answer is `answers` (question id → labels), empty when skipped | none | none |

A turn may name directories outside its working directory that the agent reads and writes in every tier, its memory ([app-spec.md](app-spec.md#memory)): `ChatTurn.addDirs`. Claude Code gets `--add-dir` and an `Edit(//<dir>/**)` allow rule for each (one-shot and live); Codex gets `--add-dir` (one-shot) or a writable root on `turn/start` (live) in the `workspace-write` sandbox only, so its read-only default cannot write them; DeepSeek Harness and Antigravity CLI are not passed them. They are part of a live process's fingerprint. `ChatTurn.workDirs` is for a directory that counts as part of the working directory, an app's source beside its installed copy ([panel.md](panel.md#an-app-without-an-agent)): Claude Code gets `--add-dir` without a rule, so edits there ask or pass as the permission mode says; Codex gets the same writable root.

<a id="space-commands"></a>`ChatTurn.spaceCommands` names the `space` commands ai-space asks the person about itself ([permissions.md](permissions.md#switches)), or that change only what the agent may or the person can undo ([interface.md](interface.md#the-way-back)). Claude Code gets them in its allowed tools. Codex's sandbox keeps a command from the Space, so it asks to run one outside; a request for plain calls of named commands (`plain-command.ts`: one, or several joined by `&&` when each is a named one; every word literal, its input at most a here-document with a quoted delimiter or literal words from `printf`) is let through, anything more is asked as before. Codex also keeps variables named TOKEN from the commands it runs: a live turn's `SPACE_RUN_TOKEN` is set in its thread's configuration (`shell_environment_policy.set`), so `space` calls as the turn and not as the owner.

What each kind does with the `plan` permission mode, an `effort`, a message added while it runs and a fork is recorded once, by kind, as `chatFeatures` in `src/space/runtimes/types.ts` (Claude Code and the Space harness all of them; Codex plan, steer and fork, no effort; Antigravity plan and effort, no steer or fork; [compact and side questions](#compact-and-side-questions) all three; DeepSeek Harness none, `plan` being its read-only default; an [ACP agent](#acp-agents) what it announced, so its adapter carries its own `features`); the Orders page reads it as `capabilities` ([orders.md](orders.md#mode-and-effort)).

A turn with `fork` runs on a copy of the session it names, under a new id ([sessions.md](sessions.md#fork)): Claude Code adds `--fork-session` to `--resume`, Codex's live process calls `thread/fork` instead of `thread/resume` and its one-shot turn runs `codex exec … fork <sid>`. A fork never goes to the live process of the session it copies.

Motivation for questions: an agent that needs a decision (which of two data sources, whether to keep a field) wrote the options as a list in its reply and ended the turn, so the person had to type the choice as a new message. A question now reaches the panel as an approval request with `questions`; the panel shows the options as buttons with a field for an answer of one's own, and the turn goes on with the answer. What is picked and typed is kept in the browser until then (`src/web/kept-answers.ts`), so a look at another conversation or a reload loses none of it. A client that does not know `questions` shows it as an ordinary approval: Allow without answers and Deny both skip it, so the turn never waits on a card it cannot answer.

Other requests either runtime sends that ai-space does not handle (dynamic tool calls) are refused rather than left waiting. A stop the runtime has not answered within 4 s ends the process. A process that is ended, for that or any other reason, gets SIGTERM, and SIGKILL with its children if it still runs 4 s later (`endProcess`). An event line over 8 MB, more than live chat reads, ends the process and the turn at once with that reason; the conversation's next turn resumes in a new process.

The turn's events are the runtime's, translated into Claude Code's `stream-json` shapes as for one-shot chat, plus these:

| event | meaning |
| --- | --- |
| `{"type":"approval_request","id","tool","title","body"?,"detail"?,"input"?,"questions"?}` | the turn waits for an answer: `title` is what the agent wants to do (the command, the file), `body` the rest of it (the text a file is given, an edit's old and new lines, other parameters), `detail` why. All three are whole, so nobody allows what they were not shown: past 200,000 characters the text ends with how many are missing. A question has `tool` `AskUserQuestion`, `title` the question text and `questions`: `[{id, header, question, options: [{label, description}], multiSelect}]` |
| `{"type":"approval_resolved","id","decision","answers"?}` | `allow`, `deny`, or `cancelled` when the turn ended or the runtime withdrew the request; an answered question carries `answers` (question id → labels or typed text), a skipped one is `deny` |
| `{"type":"steer","text"}` | the agent has read a message the person added to the turn |
| `{"type":"answered","text"}` | Claude Code answered in full while a message added to the turn still waited: the run goes on with that message and its answer follows. The answer is in the stream like any other; this line is for a reader that passes on answers, not steps (`answersOf` in `src/space/feedback/prompt.ts`: messengers, delegations) |
| `{"type":"system","subtype":"api_retry","error_status"?,"error"?}` | the model service failed a request and the runtime sends it again: Claude Code's own line (`error_status` null when nothing answered), and Codex's `error` notification with `willRetry` written as one (`src/space/runtimes/retry.ts`). The running turn's line says so with the reason, in the panel and the terminal chat, until the next word, call or `status` line; it is never a notification. ACP agents and DeepSeek Harness tell nothing of it |
| `{"type":"notice","kind":"limit","text"}` | the agent's turns of its own after background reports are no longer shown ([Background work](#background-work)) |
| `{"type":"notice","kind":"restart","text"}` | the process was started again for the turn's model, permission or effort while its background jobs ran, which ended with it ([a refused switch](#a-refused-switch)) |
| `{"type":"notice","kind":"declined","text"}` | a connector asked for something that cannot be shown, and it was declined ([connectors](#a-connectors-tool)) |
| `{"type":"commands","commands":[{name,description,argumentHint}]}` | the slash commands and skills the CLI named: Claude Code in its answer to `initialize`, Antigravity in `available_commands_update` (checked, at most 300; nothing else of that answer), once it answered and at the start of every later turn of the process; the Develop composer lists them ([develop.md](develop.md#composer)) |

The answers and the added messages go through the run ([panel.md](panel.md#background-runs)). Nothing waits for an approval except the turn: an unanswered one lasts until a stop or a shutdown, which deny it; the run's timeout stands still meanwhile, and ends only a turn nobody here talks with, after 24 hours.

Tested with Claude Code 2.1.302, Codex 0.163 and DeepSeek Harness 0.2.1-rc.2: the protocols are the runtimes' own, Codex's app-server marked experimental and ACP's automation surface intended for programmatic clients. `src/space/runtimes/live.test.ts` runs Claude Code and Codex against stand-ins (`testing-live.ts`), `deepseek-live.test.ts` runs DeepSeek Harness against `testing-dsh-acp.ts`, `acp.test.ts` runs the generic adapter against `testing-acp.ts` ([what is verified](#verified--not-verified)); approvals, steering where supported, stop and reuse were also checked against the real CLIs.

### A connector's tool

Codex asks before it runs a connector's (MCP) tool that is not marked as only reading, with `mcpServer/elicitation/request` and `_meta.codex_approval_kind: "mcp_tool_call"`. Any error in answer reads to the agent as "user rejected MCP tool call", so an unanswered request looked like the person's no. It is an approval request now: `tool` is the tool's name, `title` the connector and the tool's title, `detail` its arguments. Allow answers `accept`, allow for this session adds `_meta: { persist: "session" }` (Codex then does not ask for that tool again), Deny answers `decline`. "Always" is not offered: Codex would write it to the person's own configuration.

What a connector asks by itself, a form to fill in or a page to open, is declined, and the turn says so in a `notice`. Checked with Codex 0.175.0, a local MCP server and a stand-in for the model.

### A refused switch

Motivation: Claude Code refuses `set_permission_mode` to `bypassPermissions` in a process that was not started with full permission (2.1.358: "Cannot set permission mode to bypassPermissions because the session was not launched with --dangerously-skip-permissions"), and `set_model` for a model it cannot validate. Nothing read those answers, so a conversation switched to full permission went on asking, and one switched to a refused model was answered by the old one under the new one's name.

A turn that needs another model, permission or effort (`apply_flag_settings` with `effortLevel`, null for the model's own) is written only once the CLI has answered the switch (a few milliseconds; no answer within 15 s counts as refused). When it refuses, the pool closes the process and starts one with the asked settings on the same conversation (`--resume`), then sends the turn. A model refused there too ends the turn with the CLI's reason. Background jobs end with the old process; the turn then begins with a `notice` that says so. A stop meanwhile ends the turn unsent; an added message waits for the turn.

No process is started with a skip-permissions flag the person did not choose: the switch up costs one restart, and a process started in a narrower mode can never be moved to full permission.

### The list of steps

Motivation: in a long piece of work the person sees what is done, what runs and what is left. The list is for the person; it is not there to make the model work better, so it is kept cheap. Both CLIs had the tool and neither offered it any more, so no conversation showed a list.

| kind | the tool | what ai-space does |
| --- | --- | --- |
| Space harness | `TodoWrite`, the whole list in each call | nothing: the tool is always there |
| Claude Code | `TodoWrite`, the whole list in each call | Claude Code offers its to-do tools only on Opus 4.7, Sonnet 4.6, Haiku 4.5 and older models. A conversation's process is started with `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` (every model, since 2.1.233) and `CLAUDE_CODE_ENABLE_TASKS=0` (`TodoWrite` in place of the four Task tools); a variable the person or the app's `.env` sets stands |
| Codex | `update_plan`, the whole list in each call | Codex 0.175 leaves it out; the app server is started with `-c tools.update_plan.enabled=true` |
| DeepSeek Harness | `todo_write`, on by default with its own guidance | nothing; a list it writes is drawn |
| Antigravity | none over ACP | nothing |
| ACP agents | the protocol's `plan` update, the whole list each time | nothing is asked for; a list the agent sends is drawn as `TodoWrite` |

- **When.** A conversation's turn (`interactive`, no side question) gets one paragraph more in its system prompt, `stepsPrompt` in `src/space/agents/assistant-prompt.ts`: a list for about three or more separate steps, never for a question or a quick single action, one step in progress at a time, each checked off when done, in the person's language. It names the kind's own tool (`stepTool` in `KIND_TRAITS`); a kind without one gets no paragraph. The Fix Engineer and the page editor, whose pages show no list, get none. One-shot turns, completions (titles, classification) and agent runs get neither the tool nor the paragraph.
- **What it costs.** Measured on the requests Claude Code 2.1.358 and Codex 0.175 send. Claude Code on Anthropic's API names the tool and loads its definition when it is wanted: 12 characters a request. Through a model gateway the definition is in every request: 930 characters with `TodoWrite`, about 230 tokens; the Task tools would be 8,537, about 2,100, which is why it is `TodoWrite`. Codex: 524 bytes, about 130 tokens (`gpt-6-sol`). The paragraph is 312 characters. A turn that writes a list also makes a call for each step it checks off.
- **Reading it.** The page reads `TodoWrite`, `todo_write`, `update_plan` and Claude Code's Task tools (`TaskCreate`, `TaskUpdate`, `TaskList`), which a person's own setting or an older conversation may hold. A Task call tells one change, so the list is put together from the calls and their results, over the turns too (`readTodos` in `src/web/develop/develop-turns.ts`). Codex's plan is read back from its rollout, from the call or, in code mode, from the script that makes it (`scriptPlans` in `transcripts.ts`); a plan the script computes instead of writing out is not.

How it is drawn: [unified-shell.md](unified-shell.md#the-list-of-steps).

### A process before the turn

Motivation: on a phone the first answer came seconds after Send, and most of that was the runtime starting, not the model. Measured on a Mac (2026-12-27), from spawn to ready for a prompt: Antigravity 3.1–3.2 s for a new session and 2.8–4.3 s to resume one (its CLI makes two remote calls first), Claude Code 0.13–0.43 s, Codex 0.16 s. The person spends longer than that writing the message.

`POST /api/agents/:app/:agent/warm` takes the chat request's body without its message and starts the process that turn would run in; it starts no turn and no run, asks no model anything, and answers `{ ok, warm }`. It runs the chat route's own code up to where the run would start (`turnOptions(req).warm`), so the process has the working directory, prompt, tools and environment the message will need. The rules are `LivePool.warm`:

- **One spare per runtime** for a new conversation. The next new conversation's first turn takes it when the fingerprint and the model match; asked for with other settings, it is replaced. A conversation that has its process keeps it; one that has none gets it resumed.
- **It does not stay.** Nobody writing for 3 minutes (`LIVE_WARM_MS`) closes it, and it counts among the 6 idle ones. Antigravity stores a session as soon as it is made: one closed without a message is deleted again (`agy conversations clean --yes <id>`).
- **Its run token** is made ahead (`RunTokens.warm`): it opens nothing until the turn runs, and then has that turn's level.
- A copy (`fork`), a request without `interactive` and a Codex turn with a tool list have none: `warm` is false. For the Developer, `project` stands for a session not made yet, and no checkpoint is taken.
- Only the person's own page may ask; an app's token gets 403. On a peer it goes through `/api/peers/:peer/agents/:app/:agent/warm`; one without the route answers 404, and its turn starts the process as before.

The shell asks when a finger or the pointer goes into the box or the microphone, or at the first letter, and again when the model, the level or the effort changes (`warmUp` in `src/web/shell/talk-state.ts`); not while a turn runs, for a machine that is away, or where nothing can answer.

## ACP agents

Motivation: DeepSeek Harness and Antigravity each took an adapter of their own though both speak the same protocol. More agents speak it than ai-space could follow one by one, so one adapter runs any of them from a few lines of `runtimes.yaml`.

The [Agent Client Protocol](https://agentclientprotocol.com) is JSON-RPC, one message a line, over the agent's stdin and stdout. ai-space speaks version 1, the stable one; an agent that answers with another version is refused with that reason.

```yaml
runtimes:
  gemini: { kind: acp, preset: gemini-cli }     # all of it from the preset
  mine:
    kind: acp
    bin: /opt/mine/bin/agent                    # no preset: the command is needed
    args: [serve, --acp]
    env: { MINE_REGION: eu }
    models: { basic: acme/small, advanced: acme/large }
    modes: { ask: careful, edit: auto-edit, full: yolo }
```

An unknown key, preset or level is an error at load. `env` refuses names that look like a secret (`…KEY`, `…TOKEN`, `…SECRET`, `…PASSWORD`) and ai-space's own `SPACE_…`: a key belongs in the workspace `.env` or in the agent's own sign-in. A key in `runtimes.yaml` wins over the preset's; `modes` are put together level by level.

### Permission levels

The protocol has no permission levels, only modes that each agent names itself. `modes:` says which one stands for each [level](permissions.md#the-level). It is set before the prompt and must be one the agent offers; otherwise the turn ends with that reason and nothing was run.

| Level | with a mode | without one |
| --- | --- | --- |
| Ask first (the default) | that mode; each request goes to the person | **refused**: nothing says that the agent asks before it acts. `ask: own` is the owner's word that the agent's own settings make it ask; ai-space then leaves its mode alone, and it goes with no other mode |
| Edit files | that mode; what it still asks goes to the person | runs as Ask first and says so; with nobody there, refused |
| Plan only | that mode | refused |
| Full | that mode, and every request is answered yes | the `ask` mode, and every request is answered yes |

- **A yes is for one time.** ai-space picks `allow_once` and never `allow_always`: how far a lasting yes reaches is the agent's to say, not the card's. A request that offers no `allow_once` is refused, and the chat says so.
- Several `allow_once` answers to one request (accept a plan and go on in this or that way) are shown as a question with those choices, at Full too.
- **Nobody there** (an agent task, a one-shot turn): a request is refused.
- An agent that leaves the mode it was given says so in the chat, and the next turn sets it again.
- The level is as good as the agent's own mode. ai-space puts no sandbox around an ACP agent: what it does without asking, ai-space does not see beforehand.

### What an agent can do

Read from what it announces, never from its name:

| | from | when it is missing |
| --- | --- | --- |
| go on with a conversation | `sessionCapabilities.resume`, else `loadSession` | the turn says that a new conversation is needed; within one process it goes on as usual |
| history | `loadSession`: the agent plays the conversation back, no model is asked | the panel shows none for it |
| pictures | `promptCapabilities.image` | the turn is refused with that reason |
| effort | a config option of the category `thought_level`; a turn without one goes back to the effort the agent began with. One it refuses is told in a notice and the turn goes on with the effort it has; Antigravity's own adapter does the same | not offered |
| plan | `modes.plan`, and the agent offers that mode | not offered; the turn is refused |
| model | a config option of the category `model`, or the older `models` | `models:` is refused with that reason; without it the agent's own model |
| ai-space's instructions | `sessionCapabilities.systemPrompt` | sent before the conversation's first message, and left out when it is read back |
| directories beyond its own | `sessionCapabilities.additionalDirectories` | not passed |
| signed in | `auth/status` | unknown: the status table leaves it open, and a turn shows the agent's own refusal |

`plan` and `effort` are known once a process of the agent ran; until then `plan` follows `modes:` and `effort` is off. No ACP agent takes a message into a running turn, forks, compacts or answers side questions here: version 1 has no stable request for them. ai-space offers the agent no files, terminal or MCP servers of its own (`clientCapabilities` is empty), so it works with its own tools. Completions are not possible: the protocol has no request without the agent's own prompt and tools around it. A cost is not recorded, as the protocol's figures are the session's and not the turn's.

A stop sends `session/cancel` and answers open requests as cancelled; an agent that has not stopped after 4 s is ended with what it started. A line that is not JSON-RPC is passed over (the last one is quoted when the agent never answers the handshake); an agent that refuses to open the conversation is quoted with its error's `data.details`, else with the end of its stderr (credentials taken out, at most 500 characters); an agent that ends in mid-turn ends the turn with its last words, and the next message starts it again.

### ACP presets

Only what the agent's own documentation states (read 2026-12-29). None of these is installed on the machine this was built on, so **no preset has run against its real agent**.

| `preset` | command | `modes` it fills in | confirmed in |
| --- | --- | --- | --- |
| `gemini-cli` | `gemini --acp` | ask `default`, edit `autoEdit`, plan `plan`, full `yolo` | [ACP mode](https://geminicli.com/docs/cli/acp-mode/); `plan` is there only when plan mode is on in the CLI |
| `qwen-code` | `qwen --acp` | ask `default`, edit `auto-edit`, plan `plan`, full `yolo` | [`docs/users/integration-zed.md`](https://github.com/QwenLM/qwen-code/blob/main/docs/users/integration-zed.md) |
| `goose` | `goose acp` | ask `approve`, full `auto` | [`goose-cli-commands.md`](https://github.com/aaif-goose/goose/blob/main/documentation/docs/guides/goose-cli-commands.md), `goose-permissions.md`; the mode ids from its source. Its own default is `auto`, which asks nothing, so Ask first sets `approve` |
| `opencode` | `opencode acp` | none | [ACP](https://opencode.ai/docs/acp/), [permissions](https://opencode.ai/docs/permissions/). Allows everything unless its own configuration says `ask` |
| `copilot-cli` | `copilot --acp --stdio` | none | [ACP server](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server), a public preview; whether it asks by default is not said |
| `kiro-cli` | `kiro-cli acp` | none | [ACP](https://kiro.dev/docs/cli/acp/); whether it asks by default is not said |

To use one: install the CLI, sign in with its own command in a terminal, add the runtime, restart ai-space. The last three refuse Ask first until the owner has seen to it that the agent asks (for OpenCode 2: rules in `permissions` of its `opencode.jsonc` with `"effect": "ask"` for `edit` and `shell` at least; version 1 names them otherwise) and written `modes: { ask: own }`.

DeepSeek Harness and Antigravity keep their kinds: tiers, a `--patch` overlay, one-shot runs, compacting and their own session files have no counterpart in the protocol. They share its transport (`acp-peer.ts`) with this one. Those two still take `allow_always` where a request has no `allow_once`, as before.

### Verified / Not verified

Verified:

- Against a scripted stand-in (`testing-acp.ts`, `acp.test.ts`): streamed text and thoughts, tool calls and changes, plans, a permission allowed, refused, cancelled and with several choices, each level with and without its mode, stop, a stop the agent ignores, a crash in mid-turn, malformed lines, resume, load, models, effort, history, the sign-in state.
- Against a real agent, Antigravity CLI 1.6.5 (`agy acp`, declared as `kind: acp` with no preset), on a Mac, 2026-12-29: chat with streamed text, commands allowed and refused, a second turn, a stop, history. In an isolated Server's page: the approval card, the answer, and the conversation continued after the Server was restarted.
- DeepSeek Harness (`dsh --profile acp`) as `kind: acp`: opened and resumed a session. Its answer is not verified: that machine had no API key for the route, and the turn ended with that reason.

Not verified:

- The six presets with their real agents: command, mode names, and that each asks in its `ask` mode.
- `session/load` for going on (Antigravity has `resume`), several `allow_once` choices, `auth/status`, an agent's own plan and changes shown as diffs: with the stand-in only.
- Pictures and agent tasks with a real agent; Linux and Windows.

## The Space harness

Motivation: every other runtime is an agent CLI that somebody else makes, so an agent on a model of the gateway needed Claude Code installed around it. The harness is ai-space's own ([harness.md](harness.md)): a model in the gateway is all it needs.

```yaml
runtimes:
  space:
    kind: space-harness
    models: { advanced: deepseek/deepseek-v4-pro }   # optional pins: the gateway's provider/model, or a group
```

- **Opt-in as a runtime of the file**, for apps, tasks and defaults; a conversation has it without an entry ([above](#model-gateways)). No other key is accepted, nothing writes the entry (`init`, setup and Settings do not offer it), and it is not the default unless `default:` names it.
- **The model** always comes through the built-in [model gateway](model-gateway.md): each process gets its loopback address and a token of its own, and `ANTHROPIC_API_KEY` is left out. A pick is a tier (the runtime's pin, else the gateway's [tier](model-gateway.md#tiers), else the nearest) or a gateway model by name, `space/deepseek/deepseek-v4-pro`; none named is `intermediate`. With the gateway off, without any tier, or for a model that is gone, the turn or run ends at once with that reason and nothing is started. `ssh:`, `machines:` and [fallback lists](model-machines.md#fallback) do not take it.
- **The command** is this installation's own, run by the Bun that runs ai-space: the same from a checkout and from a release archive. It works in the conversation's directory, where Bun would load that project's `.env` and `bunfig.toml` (whose `preload` runs code) into the harness itself; `--no-env-file` and `--config=` with an empty file, `space-harness.bunfig.toml`, keep both out.
- **The protocol** is Claude Code's, with its flags, so the code is Claude Code's too: `ClaudeLive`, `chatArgs`, `agentArgs`. One difference: the harness counts tokens from zero in each process, also in a resumed conversation, so a resumed conversation's first turn is told whole (`ownTotals`).
- **Cost** is what the gateway's trace of the process grew by (`turn_cost_usd`; an agent run's outcome, also of one that failed), or nothing when an answer had no price. What the harness says of cost itself is dropped.
- **Sessions** are the harness's own files, in `SPACE_HARNESS_HOME`, else `harness/` in the workspace. `harness-transcript.ts` reads one as the lines of a Claude Code transcript, so the panel's history and the Develop page's transcript and rewind have no second form to know.
- **Status**: always installed; it counts as signed in while the gateway can answer.

`space-harness.test.ts` runs it against stand-ins that speak the protocol (`testing-live.ts`, `testing.ts`) and a real gateway over a stand-in vendor; `space-harness-real.test.ts` starts the real command through the registry, over the gateway and a scripted Messages server.

## Compact and side questions

Motivation: at 90% of its context a conversation had to be left for a new one, because `/compact` was only a Claude Code word typed as a message (and what ai-space puts before a message kept the CLI from reading it); and a small question in the middle of long work either interrupted it or waited for its end.

Both are fields of the chat request, not words the runtime has to find in a message, and `chatFeatures` says by kind which runtime has them (`compact`, `aside`): Claude Code, the Space harness, Codex and Antigravity both, DeepSeek Harness neither (501). The agent list carries the same table as `chat`, by runtime name, so a page knows what to offer on any machine; a peer too old to send it has only what its runtime reported.

**`command: "compact"`** compacts the conversation it names; `message` says what the summary should keep and may be empty. Nothing goes before it (context, changes, attachments), it takes no message while it runs (the client keeps those for after it), and a conversation with a running turn answers 409. A conversation in which nothing was said answers 409 too. Each adapter asks in its CLI's own way and tells it in one: `system`/`status` with `status: "compacting"`, then `system`/`compact_boundary` with `compact_metadata` (`trigger` `manual`, `pre_tokens` when known). A compaction the runtime starts by itself (`trigger` `auto`) is told the same way. One that was asked for and failed ends the turn with an error, `the conversation could not be compacted: <the runtime's reason>`: Claude Code says so only in a status line (`compact_result: "failed"`, `compact_error`) and ends with an empty success.

| | how it is asked | what is particular |
| --- | --- | --- |
| Claude Code | the message `/compact <what to keep>` | the summary it writes for the model in the person's name (`isCompactSummary`) is left out of the transcript |
| Codex | `thread/compact/start` | has no field for what to keep, so those words do nothing there; started during a turn it would replace that turn |
| Antigravity | the prompt `/compact <what to keep>` | answers with no word at all; with words after it, it compacts and then answers them |

**`aside: true`** answers `message` as a side question: on a fork of the conversation that is thrown away, in a process of its own, reading only (`plan`), whether or not the conversation has a turn running. The run is followed and stopped by its id like any other ([panel.md](panel.md#background-runs)) and is nobody's otherwise: no row in `agent_runs`, no news, no session, no conversation, no run token; what it asks permission for is refused at once. A note before the question tells the model to answer from what it has and not to take up the task. The copy leaves nothing behind: Claude Code gets `--no-session-persistence`, Codex an `ephemeral` fork, and Antigravity, which stores every fork, has it deleted with `agy conversations clean` once it has answered.

Checked with Claude Code, Codex 0.175.0 and Antigravity 1.6.4: a side question answered while the conversation ran a command, the command's turn unharmed; a compaction with words to keep, the next turn still knowing them. The stand-ins (`testing-live.ts`, `testing-agy.ts`) play the same.

## Background work

Motivation: Claude Code's agent can leave work running after its turn: a Bash call with `run_in_background: true` returns at once and reports when the command ends, and a Monitor watches a command or a socket and reports each line it prints. Each report makes the agent answer in a turn of its own. ai-space ended a conversation's run at the turn's `result` and dropped everything the process said between turns, and closed an idle process after 10 minutes, which also stopped its jobs; so the agent's answers never reached the person. DeepSeek Harness has the same idea (a job registry; a finished job wakes an idle agent, with a cap on wakes in a row; the web shows the session's jobs as one list).

What Claude Code 2.1.312 writes on stdout, recorded in `src/space/runtimes/fixtures/claude-background.jsonl` (a Monitor of three ticks and a `sleep 20` in the background):

| event | meaning |
| --- | --- |
| `system` `task_started` `{task_id, tool_use_id, description, task_type}` | a job started; a Monitor is a `local_bash` task too, told apart by its tool call |
| `system` `background_tasks_changed` `{tasks}` | the jobs still running, the whole list |
| `system` `task_updated` `{task_id, patch: {status, end_time}}`, `system` `task_notification` `{task_id, tool_use_id, status, summary}` | a job ended (`completed`, `failed`, `killed`) |
| `user` `<task-notification>…` with `isReplay` and `origin.kind: "task-notification"` | a report the agent read during a turn (a Monitor event: `<event>`; an end: `<status>`) |
| `system` `init`, the reply, `result` with `origin.kind: "task-notification"` | between turns, the turn the CLI starts by itself for a report; the report itself is not replayed. Two reports at once can make an empty turn (`num_turns: 0`) |

How ai-space follows it:

- **Turns of the agent's own.** Between turns `ClaudeLive` holds the CLI's events until one says something (a reply, a job's end), then hands the turn to the last turn's `onWake`; a turn that says nothing makes no run. The run registry makes it a run with `trigger: "background"`, an empty message and the conversation's session, with its own events, stop and steering ([panel.md](panel.md#background-runs)); it counts toward the agent's active time, not as an open. While it runs, the conversation is busy (a new message is a 409; the panel steers it into that turn instead). A third trigger, `delegation`, is a turn the platform starts on a delegator's session to hand it a delegation's result ([orders.md](orders.md#the-result-comes-back)); its message is the result, and it counts like `background`. A report read during the person's turn is shown in that turn and never mistaken for a message the person added. When the CLI answers a report just before it reads the person's next message, that turn goes on to its own result.
- **Limit.** At most 20 turns of its own in a row, counted from the person's last message; the 21st run only says the next ones are not shown, and the ones after it run unseen until the person writes again.
- **Jobs.** The process keeps its jobs (`id`, `kind` bash, monitor, agent or other, `description`, `status`, start and end, the tool call, the last summary) from those events and reports the whole list on each change; the registry keeps the last list per conversation and `GET …/watch` sends it.
- **Idle time.** A process with a job still running, or in a turn of its own, is not closed after 10 minutes; it stays up to `SPACE_CHAT_BACKGROUND_MINUTES` (120 by default, Claude Code's own limit on a background command outside an interactive session) after the person's last turn, and is never among the idle ones closed first when there are more than 6. After its jobs end it is closed 10 minutes after it last said anything.
- **A changed prompt.** The system prompt holds the memory index, so a memory the agent saved changes it. While a job runs, the conversation's process is kept for such a turn, on the prompt it was started with; the first turn after the jobs ended starts it again with the new one. Another directory, tool list or environment still replaces it at once.
- **Transcripts.** The session file keeps each report as a user message (`<task-notification>`, between turns) or as a queued command (during one); a restored conversation shows them as notices before the reply that answered them.

Codex has no background jobs over `app-server`, and DeepSeek Harness's ACP profile was not checked for a turn it starts by itself; their processes drop what comes between turns, as before, and report no jobs. Stopping a single job from the panel (Claude Code's `TaskStop`) is not offered yet; closing the conversation's process stops them all.

## Codex agent runs

Motivation: an app's scheduled agent task (`run: agent:`) must be able to run on a Codex login when the machine's Claude login is unusable, so the app does not spawn a CLI of its own and bypass the ledger and the panel's model choice.

`runAgent` starts `codex exec --json` locally in the app directory, the prompt file on stdin, with the CLI's own instructions, skills and tools, like a Claude Code agent run. `ssh` on the runtime applies only to completions. The task's `permissionMode` maps to a sandbox as for chat: none and `plan` to `read-only`, `acceptEdits` to `workspace-write`, `bypassPermissions` to `danger-full-access`; `approval_policy="never"` keeps the run headless. A task `tools:` list is refused, because Codex cannot enforce Claude tool names. Codex normally removes variables whose names contain KEY, SECRET or TOKEN from the commands it runs; an agent run keeps them (`shell_environment_policy.ignore_default_excludes=true`), since the environment is what ai-space handed the app, `SPACE_APP_TOKEN` included, as a Claude Code agent run receives it. The run succeeds only on a complete event stream with a final message; that message is the run's output, and the token counters go to the ledger without a dollar cost.

## Images

`codex-cli` makes pictures with Codex's own image tool, under the CLI's saved login. `codexImageArgs` starts `codex exec` with the slim isolation of a completion, but with `image_generation` as the only tool; this Codex routes that tool through Code Mode, so `code_mode` and `code_mode_host` stay on (with the host off the model reports the tool as unavailable). Each input image is attached with its own `--image` flag, because the flag takes several values and would otherwise swallow the `-` that reads the prompt from stdin.

Codex saves what the tool makes under `$CODEX_HOME/generated_images/<thread id>/`, even with `--ephemeral`, and the event stream does not name the file. So an image call is one shell script, the same locally (`bash -c`) and over ssh (`bash -lc`). The prompt, the system text and the input images arrive as one tar archive on stdin and are unpacked into `/tmp/space-codex-img-<uuid>`. The script runs the CLI there and prints its event stream. Then, for each file in that thread's directory, it prints a `@@space-image@@ <name>` line followed by the file as one base64 line, and removes the directory. The request directory is removed on exit. A local call that times out or is aborted kills the script and Codex below it (the process group on Linux, every descendant on macOS); since the script's own cleanup never ran, the adapter then removes the request directory and the thread's saved images itself. The adapter parses the stream as a completion's, so a turn failure is still a failure, and a turn that ends without a file is `no image produced`. Measured 2026-09-29 on `gpt-6-sol`: one 1254×1254 PNG edit in 73 s, about 7.5K input tokens.

## Agent runtime and model selection

Motivation: the workspace assistant should use either CLI login and all four model tiers without editing server configuration for each conversation. Configure `claude-code` and `codex-cli` entries in `runtimes.yaml` (as in the tier example above), then select the runtime and tier in Space Assistant's model menu. Only configured chat-capable runtimes are offered, and of those only the ones whose CLI is installed here; one that is not signed in is shown greyed ([model-machines.md](model-machines.md#inventory)); model aliases and overrides come from the same registry as model calls and scheduled tasks. App agents have the same menu; a new chat without a pick starts on the app's override, the agent's declared runtime, the app's `model.default`, then Space Assistant's default, skipping any the space cannot chat on ([panel.md](panel.md#agent-models)). `SPACE_CHAT_MODEL=codex/junior` sets a Codex Space Assistant default; unqualified legacy defaults such as `sonnet` apply to Claude. A Codex-only installation starts Space Assistant at the intermediate tier unless a qualified default is set.

Space Assistant chat always uses full native context: project instructions, configured skills, tools and user configuration remain available. The workspace identity is appended to Claude's system prompt and supplied as Codex developer instructions. Codex runs locally in the workspace even when its completion backend has `ssh` configured, matching the other CLI adapters' chat contract. The local CLI must be installed and authenticated.

Execution permissions remain separate. Codex maps the read-only default (and `plan`) to `read-only`, edit permission to `workspace-write`, and all permissions to `danger-full-access`. Workspace-write allows commands within Codex's sandbox, not just individual file edits. Headless turns use `approval_policy="never"`; unsupported actions fail instead of waiting for approval. Chat does not use the slim completion flags or ephemeral sessions. An app agent's `tools` list is not passed to Codex, because Codex cannot enforce Claude tool names; the sandbox is its bound.

Codex JSON events are translated into the panel's text and tool events. Sessions persist in Codex's own home and resume with `codex exec resume`. The session index stores the runtime and concrete model; existing rows remain readable as legacy Claude Space Assistant sessions. Switching runtime in the menu starts a new conversation, and the API rejects cross-runtime resumes. Restoring history reads the recorded runtime's transcript, verifying the workspace for Codex rollouts. Authentication errors, incomplete output and cancellation are surfaced without falling back to another runtime.

### Codex rollouts

Codex compresses the rollout of a conversation idle for about a week to `rollout-….jsonl.zst`, and `codex archive` moves one to `$CODEX_HOME/archived_sessions/`. `codex-rollouts.ts` finds and reads all of these for everything here that needs a rollout (the transcript and with it search, a rewind's turns, the conversation a terminal CLI wrote): one in use before an archived one, the plain file before its compressed twin. ai-space never writes there. Checked with Codex 0.175.0 (`thread/resume`, `thread/fork`, `codex exec resume`):

- **Compressed:** Codex loads it by itself, so the conversation goes on like any other.
- **Archived:** Codex refuses until `codex unarchive <sid>`. The conversation is shown in full, the page gives that command in place of the message box, and a Develop rewind says the same.

A conversation taken back to an earlier point can go on in a file of its own, a segment (`rollout-<time>-<sid>_<segment>.jsonl`), whose `history_base` says up to which `ordinal` the earlier lines still count. ai-space reads them as one conversation: what was left behind is not shown. Claude Code keeps such messages in the same file; they are told by their shared `parentUuid` and left out the same way.

### Per-request Codex speed tier

A model run may send `serviceTier: "priority"` (Fast, higher usage) or `"default"` for an explicit standard-speed request. This is supported only for local tool-free Codex streaming completions with `streamCompletions: true`; unsupported paths fail instead of ignoring the choice. Omission preserves the existing runtime behavior. The override belongs to the ephemeral request thread, so one app can opt in without changing other apps. See [App Server turn configuration](https://learn.chatgpt.com/docs/app-server).

Codex history accepts both legacy user-message events and current user response items. It omits injected workspace/environment instructions and deduplicates paired records, so saved conversations retain user turns on both native and Web clients.
