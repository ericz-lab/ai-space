# The Space harness

Status: implemented, being tried. In a conversation it can run any model of the gateway, and does where Claude Code is not installed ([model-gateway.md](model-gateway.md#in-a-conversation)); as a runtime for apps and tasks it is opt-in. `src/space/harness/` is ai-space's own agent harness: the loop that asks a model, runs the tools it calls, and goes on until the work is done. The other runtimes ([runtimes.md](runtimes.md)) are agent CLIs that somebody else makes; this one needs only a model behind the [model gateway](model-gateway.md) or any address that speaks Anthropic Messages, or one of OpenAI's two APIs.

Goal: as good to work with as Claude Code and Codex, measured, not claimed. [The eval](#the-eval) runs the same tasks with the same model through this harness and through Claude Code.

It is written for this repository, with Bun and no new dependency. [Pi](https://github.com/earendil-works/pi) (MIT) was read for how it solves a problem; no code of it is copied.

## What it must do

Each row is a feature a person knows from Claude Code. `P0` is needed to use it at all, `P1` to use it daily. The eval column names the task that proves it.

| | feature | what "works" means | eval |
| --- | --- | --- | --- |
| P0 | Loop | tool calls until the answer; parallel reads; a failed tool goes back to the model; ends by itself | `loop-*` |
| P0 | Files | Read, Write, Edit, Glob, Grep; a change of an unread, changed or read-only file is refused, and so is replacing one whose text could not be shown whole | `edit-*` |
| P0 | Commands | Bash with timeout, which leaves a server started with `&` running, cut output, background jobs, stop | `bash-*` |
| P0 | Plan | a list of steps (TodoWrite) whose status changes while the work goes on, one in progress at a time, all closed at the end | `plan-list` |
| P0 | Plan mode | reads only, then a plan to approve (ExitPlanMode); works after the yes | `plan-mode` |
| P0 | Choice cards | AskUserQuestion with options; a reply that ends in a choice has buttons (`[[choices: A \| B]]`) | `card-*` |
| P0 | Permissions | default asks, acceptEdits, plan, bypassPermissions; allow rules; a no goes back to the model | `permission-*` |
| P0 | Sandbox | commands cannot write outside the work directories, and the model is told why | `sandbox-write` |
| P0 | AGENTS.md | AGENTS.md and CLAUDE.md of the home, the project and its folders; nearer wins | `agents-md` |
| P0 | Skills | names and descriptions in the prompt, the whole skill when used, `/name` by the person | `skill-*` |
| P0 | Sessions | stored, resumed, forked, rewound | `session-resume` |
| P0 | Compaction | by itself near the limit, on `/compact`, and after an overflow; facts, the open steps and the names of the skills in use survive; when no summary can be made the conversation stays as it was | `compact-*` |
| P0 | Stop and steer | stop within a second, history stays valid; a message sent mid-turn is read before the next step | `steer`, `stop` |
| P1 | BTW | a side question answered on a throwaway copy, also while a turn runs; the conversation never hears of it | `btw` |
| P1 | Status | `/status`: model, context used, tokens, cost, mode, sandbox, jobs, steps | `status` |
| P1 | Memory | facts kept between sessions as files with an index in the prompt | `memory` |
| P1 | Subagents | own context, own tools, several at once, in the background, in a worktree | `subagent-*` |
| P1 | Child sessions | a session starts another one that lives on by itself and reports back; the conversation that started it can stop it | `child-session` |
| P1 | Messages between sessions | by name or id; reach a running session before its next step, wake an idle one | `session-mail` |
| P1 | Swarm | several agents on one goal with a shared board: tasks are claimed once, findings are posted, one result | `swarm` |
| P1 | MCP | servers of `.mcp.json` over stdio and HTTP as tools | `mcp` |
| P1 | Web | fetch a page as text | `web-fetch` |
| P1 | Screenshot | see a page, of a file or an address, on a computer's screen and a phone's; its errors and what does not fit are said beside the pictures | `page-look` |
| P1 | Hooks | PreToolUse, PostToolUse, Stop commands that may refuse | `hook-*` |

## Protocol

`space harness` is one process per conversation and speaks Claude Code's `stream-json` over stdio, with Claude Code's flags, so `ClaudeLive` (`src/space/runtimes/claude-live.ts`) drives both and the panel reads both. The flags: `-p`, `--input-format`, `--output-format` (`text`, `json`, `stream-json`), `--verbose`, `--include-partial-messages`, `--replay-user-messages`, `--permission-prompt-tool stdio`, `--permission-mode`, `--model`, `--effort`, `--resume`, `--continue`, `--session-id`, `--fork-session`, `--resume-session-at`, `--no-session-persistence`, `--append-system-prompt`, `--system-prompt`, `--add-dir`, `--allowedTools`, `--disallowedTools`, `--tools`, `--max-turns`, `--mcp-config`, `--strict-mcp-config`, `--settings`. An unknown flag is an error that names it.

Out: `system` `init`, `status` (`compacting`), `compact_boundary`, `task_started`, `task_updated`, `task_notification`, `background_tasks_changed`; `stream_event`; `assistant`; `user` (tool results; replays with `isReplay`); `control_request` `can_use_tool`; `control_response`; `result`. In: `user`; `control_request` `initialize`, `interrupt`, `set_model`, `set_permission_mode`, `apply_flag_settings`; `control_response`. A subagent's lines carry `parent_tool_use_id`. Where a vendor uses an id of an earlier call again (`call_0` in every answer), the call has a new one in `assistant` and all that follows; only its `stream_event` still has the vendor's.

Added by this harness:

- `control_request` `status` (the figures of `/status`, and `text` as a person reads them) and `side_question` (`{question}`, answered `{answer}` while a turn runs).
- `/btw` and `/status` said while a turn runs answer at once in lines of their own, `{"type":"aside","id","question","status":"started"|"answered"|"failed","text"|"error"}`, always before that turn's `result`. Between turns they are turns of their own, whose words come as an `assistant` line of the model `<synthetic>`. Neither is written to the conversation. `/compact` and `/clear` wait for the turn to end. `/clear` stops the old conversation's background agents and swarms and says which; its background commands go on and report to the new one.

A turn is begun by a message, or by a background job's report or another session's mail when none runs (`result.origin.kind` is then `task-notification`). What comes in while one runs is read before its next model call; what comes too late for that begins the next turn. A turn also ends, as an error, when the agent repeats itself: the same call failed 6 times, whatever it said, or gave the same answer 12 times, and nothing was changed between, or 50 times in a row whatever was. So does one whose model twice in a row answers with nothing after its work, or a third time in a row writes a tool call as text: such a call is pointed out to it and never run. When stdin closes, the process finishes what it has begun, waits for its background agents and gives background commands five more seconds (what a command left running with `&` gets none); with `--input-format stream-json` it stops at once when the program that started it is gone too (not on Windows). Work that ends with the process sends no report: a resumed conversation is told once what it was, but not while the process that runs it goes on with the conversation too; a fork is not told. In a chat the Server closes the process: after 10 minutes without a word, or, while a background job runs, up to two hours after the person's last message ([runtimes.md](runtimes.md#background-work)); what was started with `&` is no job and does not hold it. So no command is a way to keep a server up, and the result of one that goes on tells the model so. Exit codes: 0 answered, 1 the turn or the start failed, 2 a wrong flag, 128 and the signal's number when stopped by one.

## The model

`ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` (or `ANTHROPIC_API_KEY`), as Claude Code reads them; `/v1/messages` is appended to the address. The context window comes from `SPACE_HARNESS_CONTEXT` or a table by model, 128,000 tokens when unknown. One answer of Read or Grep takes at most 15% of it, and Read says at which line to go on.

What a vendor refuses is learnt for as long as the process lives. An MCP tool it does not take is left out, and the person is told. A picture it does not take, or the oldest where it takes only so many (half of that number at once, so that its cache is not lost at every new one), is replaced by a line that says so; all pictures are left out only when the model takes none. A busy service or a lost line is tried again for about a minute and a half, an error nobody knows twice, and one that failed when nothing had come for minutes (it is given up after ten without a word of the answer, or two without a sign of life) once.

### OpenAI's APIs

A model that does not speak Messages is asked in OpenAI **Responses** (`/v1/responses`) or **Chat Completions** (`/v1/chat/completions`). `SPACE_HARNESS_API` says which: one word for all models (`messages`, `responses`, `chat`), or JSON that names the models that differ, `{"oa/gpt-6-sol":"responses"}`. Through the [model gateway](model-gateway.md#the-api-of-a-text-model) ai-space sets it. The key always goes as a bearer there.

The session stays in Messages' shape, in the file and in memory, whatever the model speaks. Only the request is written and the answer read in the other API (`wire.ts`, `responses-wire.ts`, `chat-wire.ts`): the events that come out are those of Messages, so the panel, the retries and a conversation that changes its model are the same. [Magpie](https://github.com/yetone/magpie) (MIT) was read for what vendors differ in; no code of it is copied.

- **Reasoning goes back to the model that gave it.** What a model wants returned (OpenAI's `encrypted_content` and `phase`, the field a vendor puts its thinking in, Gemini's `thought_signature`) is kept as the signature of a thinking block, with the API and the model it is for. Another model never gets it. Nothing is stored at OpenAI (`store: false`).
- **What a vendor refuses is left out from then on**, for that model in that process: an effort it does not have becomes the nearest it names, `max_completion_tokens` becomes `max_tokens`, and reasoning summaries, `prompt_cache_key`, `stream_options` or `reasoning_content` go.
- **Pictures of a tool** go in its result with Responses. Chat Completions has no place for them there, so they follow in the next message, and the result says so.

## Files

`SPACE_HARNESS_HOME`, default `~/.ai-space/harness`:

- `sessions/<directory>/<id>.jsonl`: one conversation, a `SessionHead` and then `SessionEntry` lines (`types.ts`). After a summary the agent may search its own conversation's file without asking, never another's. A process reads again before a turn what another one has added; where both went on at once, the branch the person spoke on last is the one opened later.
- `memory/<directory>/`: `MEMORY.md`, the index, and one file per fact.
- `mail/<session>/`, `live/<session>.json`, `swarms/<id>/`: messages, running sessions, boards.
- `outputs/<session>/`: a result too long for the model, whole; it is told the path. On a full disk commands still run: the last of their output is kept in memory, and the model is told what is lost.
- `worktrees/`: the git worktrees made for agents and child sessions. One with changes stays until somebody removes it; new files that `.gitignore` leaves out are changes too, installed packages, caches and build output are not.
- `AGENTS.md`, `skills/`, `agents/`, `settings.json`: the person's own, for every project.

A project's own are `AGENTS.md`, `CLAUDE.md`, `.agents/skills/`, `.claude/skills/`, `.claude/agents/`, `.mcp.json`.

## Permissions

A tool says what a call will do (`Access` in `types.ts`); `permissions.ts` answers allow, ask or deny. Deny rules beat ask rules beat allow rules, then the mode decides:

| | read in the work directories | read elsewhere | write | command | web page, MCP tool |
| --- | --- | --- | --- | --- | --- |
| `default` | runs | asks | asks | asks, unless it only reads | asks |
| `acceptEdits` | runs | asks | runs in the work directories, else asks | runs in the sandbox; asks when it names a network program, `sudo` or throws work away, and always where there is no sandbox | asks |
| `plan` | runs | asks | refused | refused, unless it only reads | asks; an MCP tool that does not call itself read-only is refused |
| `bypassPermissions` | runs | runs | runs | runs, without the sandbox | runs |

Writes to `.git`, `.mcp.json`, `.claude/settings*`, `.claude/hooks`, the harness's own settings, shell profiles and `~/.ssh` ask in every mode but the last, whatever a rule allows. So do writes to the files that the commands of hooks and of MCP servers name, for those run outside the sandbox: also through `~`, `$HOME`, `$PWD`, `$CLAUDE_PROJECT_DIR` or after a `cd`, and a script that is not there yet. Of the files that a server is given only those that can be run count, not its database. What such a file imports, or a name in another variable, is not covered. Reading a file that holds keys or tokens (`secrets.ts`) asks as well: the Space's `.env`, `run/`, `remote/`, `space.db` and the apps' `space.env`, private keys in `~/.ssh`, the logins of Claude Code, Codex, dsh and other agents, their and the harness's settings files, `~/.aws`, `~/.config/gh`, `~/.netrc` and the like. Grep asks for a directory with such a file in it. Paths are judged where they really lead. Whether a command only reads is decided by `command.ts` from a list of programs and flags; what it does not understand does not only read.

An agent or a swarm in the background can ask only while a turn runs. Between turns what would ask is refused, in `default` every edit too, a question still open when the turn ends is taken back and refused as well, and the agent says in its report what it left out; work that must ask belongs in the foreground.

Rules have Claude Code's syntax: `Bash(git status:*)`, `Edit(//abs/**)`, `Read(~/x)`, `WebFetch(domain:example.com)`, `mcp__server`, `mcp__server__tool`. A rule that forbids a command finds it in every part of a longer one and behind `sudo`, `xargs` or `sh -c`, but it is text: a script can still do the same. The sandbox is the limit that holds. What a rule such as `Read(./private/**)` forbids is also left out of a Grep that starts above it, and Grep says that such files are left out. A command that would print such a file without naming it (`grep -r x .`, `cat */*`) is refused and sent to Grep; a script, or the history in git, can still show it. A deny or ask rule that cannot match, for a key or a tool with a wrong name, is told at the start.

### Looking at a page

Screenshot runs a browser of its own (Chrome, Chromium, Edge, Brave, or one Playwright brought along; `CHROME` in the harness's own environment names another), which the sandbox would not let a command start. So it has limits of its own, by where the page is:

| The page | Asks as | May load |
|---|---|---|
| a file | reading the file, or its folder when that is outside the work directories | files of the work directories, without those that hold keys and those a rule hides |
| an address of this machine | a web page | what this machine serves, without the Space's own Server |
| another address | a web page | the internet, without this machine and its network |
| the first two with `online: true` | a web page, each time | the internet too |

- A page that loads from the internet can also send there, so a rule for one site does not allow `online`; the rule `Screenshot` does. A `script` runs only in the first two.
- Each call has an empty profile, deleted afterwards: nobody is signed in. Downloads are refused. `bypassPermissions` lifts these limits but for rules that hide files.
- The browser keeps its own sandbox. Where Linux refuses it that (Ubuntu 23.10 and later do for a Chromium of Playwright's), the call fails and says so; Google's package of Chrome works there.
- The pictures are screens one below the other, each taken where the page then stands, after what moves in has come to rest. One picture of the whole length would show a fixed header in the middle and parts that appear on scrolling not at all.

### Trusted projects

`<home>/settings.json` is the person's; `.claude/settings.json` and `.claude/settings.local.json` of the repository and the directory are somebody else's words. Their deny and ask rules always count, also when another field of the file is one the harness does not know; the person is told of that field. Their hooks, allow rules, directories, environment and mode, and the servers of `.mcp.json`, count only when the person's own settings (or `--settings`) name the directory or one above it:

```json
{ "trustedDirectories": ["~/my-software"] }
```

Without that the person is told what was left out. A project can never switch `bypassPermissions` on.

Hooks are `PreToolUse`, `PostToolUse`, `UserPromptSubmit` and `Stop`, with Claude Code's input, exit codes and JSON answers. One that fails, takes longer than its `timeout` (60 seconds) or answers with JSON that is broken or decides something unknown refuses nothing, and the person is told. `UserPromptSubmit` judges a message added to a running turn too; one it refuses, or that is stopped before it was judged, is not kept in the conversation.

MCP servers run over stdio and streamable HTTP; the old SSE transport and OAuth are not supported. The first turn waits ten seconds for them. One that is not there is tried again in the background, a program once and an address for an hour and a half; `/status` says why it is missing, and the model is told which are missing and what the others say of their tools. One that ends later keeps its tools and is not missing: the next call starts it again. A tool is named `mcp__<server>__<tool>` with `_` for every letter but A-Z, a-z, 0-9, `_` and `-`; where two would have one name, those not called so themselves have eight more characters at the end, so allow and deny rules for them name that.

## Sandbox

macOS: `sandbox-exec` with a profile. Linux: `bwrap` when it is there and works. `bypassPermissions` runs without. Where a machine has neither, commands ask.

- Writes go to the work directories, a temporary directory (`$TMPDIR`), new files in `/tmp` (what was there when the session began is kept; where that is more than 500 things, 200 on Linux, `/tmp` is read-only and commands use `$TMPDIR`) and package managers' caches in a directory of the sandbox's own. In a repository above, or of a linked worktree, git's own directory too, so that commits work.
- `.git/hooks`, `.git/config`, `.mcp.json`, `.claude/settings*`, `.claude/hooks` and the files that hooks and MCP servers run stay read-only.
- Everything can be read but the files with keys or tokens listed under [Permissions](#permissions), and on macOS the keychain. A command that only reads and names one is refused with the advice to use Read, which asks. git over ssh works through ssh-agent; with a key that is only a file, or a login kept in the keychain or by `gh`, it has to run outside. `SPACE_*TOKEN` variables are taken out of the environment.
- The Space's own Server does whatever its operator asks, so on macOS its ports are closed: `SPACE_PORT`, the package gateway, the pages, and Caddy's when it is the router, from the Space's `.env` and environment. A call of `space` (alone, after `cd`, or into a filter such as `jq`) runs outside the sandbox, and asks unless a rule such as `Bash(space app:*)` allows it. Within a script, or beside other programs, it stays inside and does not reach the Server.
- The network: in `acceptEdits` only for a command that names a network program, which asks first; in `plan` never. This machine's other ports are always open on macOS, for dev servers and tests, so a program in the sandbox reaches the apps and services that run here.
- macOS: no program outside is signalled or started (`launchctl`, `open`, `osascript`, Docker's socket). A server started by one command is stopped with KillShell, not `kill`.
- macOS does not hide the environment that other programs of the person were started with, so a token passed that way can be read.
- Linux: `bwrap` cannot close single ports. Without the network the commands of a conversation have one loopback to themselves: a dev server started by one is reached by the next, and nothing else of this machine is; with it, as a command has that was asked for or a rule allows, it reaches the Server too, and only the hidden token stands between. Under `SPACE_AUTH=external` without `SPACE_API_TOKEN` nothing does.
- Linux: each command has its processes to itself: it ends none outside, and what it leaves behind with `&` ends with it. A timeout therefore ends that too. `/run` is empty and what holds a socket in `/tmp` is hidden, for Docker's, D-Bus's or tmux's socket would lead out.
- Linux: Ubuntu 23.10 and later refuse `bwrap` its namespaces, and commands ask as if there were no sandbox. This allows them to `bwrap` alone, as the packages of Chrome, VS Code and others do for theirs: a file `/etc/apparmor.d/bwrap` with `abi <abi/4.0>, include <tunables/global> profile bwrap /usr/bin/bwrap flags=(unconfined) { userns, }`, then `sudo apparmor_parser -r /etc/apparmor.d/bwrap`.
- Linux: a `.mcp.json`, a `.claude/settings.json` or a hook's script that does not exist yet can be made.

A command that cannot work inside asks to run outside (`outside_sandbox` of Bash).

## Windows

- There is no sandbox, so commands ask unless they only read what may be read, and `bypassPermissions` is the only mode in which they run by themselves.
- Commands and hooks run in the bash of [Git for Windows](install.md); `SPACE_SHELL` names another. Without one they are refused with what to install. WSL's `bash.exe` is never taken.
- A path in a command is read as Git Bash has it: `/c/x` and `C:/x` are drives, `/tmp` the person's temporary folder, any other `/x` lies where Git is installed. `C:x`, `/proc`, `/dev` (but `/dev/null`) and an `/etc/fstab` that somebody changed are not known, so such a command asks.
- Paths are judged by the file they lead to, through links and junctions; `.env::$DATA`, `.env.` and `.ENV` are `.env`. A path on another machine (`\\host\share`) is not looked at before the person said yes, for the look alone would send their sign-in.
- A rule for a path outside the project is written `Edit(//c/work/**)` or `Edit(//C:/work/**)`; `Read(//**)` is every drive.
- What a command leaves running with `&` lives on, is stopped with KillShell, and ends with the conversation. The system has no gentle stop: a stopped program ends at once, and a timeout ends all of the command, also what it started with `&`.

## The eval

```bash
bun scripts/harness-eval/run.ts --list
bun scripts/harness-eval/run.ts --engine space,claude --tasks 'code-*' --repeat 3 --concurrency 6 --json out.json
```

A task ([scripts/harness-eval/tasks/](../scripts/harness-eval/tasks/)) is a directory's files, what the person says (also while a turn runs, or a stop), how they answer approvals and cards, and checks. Checks are facts (a hidden test passes, a file is untouched, the step list changed in order, an event came), never another model's opinion, and go by what a call does, not by what an engine names its tool. Both engines, `space harness` and the installed `claude`, get the same model, protocol, time limit and checks.

- **The model** is `--model`, a `provider/model` of the workspace's `gateway.yaml` (`new-api/deepseek-flash`). The engines get the address of a relay on this machine, which adds the key: no engine, command or transcript holds it. The relay counts tokens the same way for both, refuses other models, and plays faults: an overload, a request that is too long, an answer that breaks off.
- **Nothing of the person's.** Each run has a temporary home, no login and no settings; every other host is refused and named in the report.
- **Model-written commands** run in a sandbox: `space` in its own, `claude` and every check inside an outer one (`sandbox.ts`) that writes only to the run's directory, cannot read the person's home and reaches only this machine. A request to leave the sandbox, and an approval no task lists, is refused and reported. macOS, and Linux with `bwrap` and `socat`.
- **`--json`** keeps the results after each run, so a run that was cut short goes on where it was; `--redo <glob>` does some again. `--checkout <dir>` runs `space` from another checkout, such as an export of one commit, so that a half-written edit is not measured. Beside it are the report (`out.md`: passes by feature and task, failed checks, model calls, tokens, cache share, time) and the transcripts of failed runs.
- A feature an engine lacks by design is `n/a`, with the reason, and counts for nothing.

One model run says little about a task that sometimes fails: compare with `--repeat 3`. Every task fails when the engine does nothing and says it is done.
