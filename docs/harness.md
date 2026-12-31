# The Space harness

Status: being built on `feat/space-harness`. `src/space/harness/` is ai-space's own agent harness: the loop that asks a model, runs the tools it calls, and goes on until the work is done. The other runtimes ([runtimes.md](runtimes.md)) are agent CLIs that somebody else makes; this one needs only a model behind the [model gateway](model-gateway.md) or any address that speaks Anthropic Messages.

Goal: as good to work with as Claude Code and Codex, measured, not claimed. [The eval](#the-eval) runs the same tasks with the same model through this harness and through Claude Code.

It is written for this repository, with Bun and no new dependency. [Pi](https://github.com/earendil-works/pi) (MIT) was read for how it solves a problem; no code of it is copied.

## What it must do

Each row is a feature a person knows from Claude Code. `P0` is needed to use it at all, `P1` to use it daily. The eval column names the task that proves it.

| | feature | what "works" means | eval |
| --- | --- | --- | --- |
| P0 | Loop | tool calls until the answer; parallel reads; a failed tool goes back to the model; ends by itself | `loop-*` |
| P0 | Files | Read, Write, Edit, Glob, Grep; an edit of an unread or changed file is refused | `edit-*` |
| P0 | Commands | Bash with timeout, cut output, background jobs, stop | `bash-*` |
| P0 | Plan | a list of steps (TodoWrite) whose status changes while the work goes on, one in progress at a time, all closed at the end | `plan-list` |
| P0 | Plan mode | reads only, then a plan to approve (ExitPlanMode); works after the yes | `plan-mode` |
| P0 | Choice cards | AskUserQuestion with options; a reply that ends in a choice has buttons (`[[choices: A \| B]]`) | `card-*` |
| P0 | Permissions | default asks, acceptEdits, plan, bypassPermissions; allow rules; a no goes back to the model | `permission-*` |
| P0 | Sandbox | commands cannot write outside the work directories, and the model is told why | `sandbox-write` |
| P0 | AGENTS.md | AGENTS.md and CLAUDE.md of the home, the project and its folders; nearer wins | `agents-md` |
| P0 | Skills | names and descriptions in the prompt, the whole skill when used, `/name` by the person | `skill-*` |
| P0 | Sessions | stored, resumed, forked, rewound | `session-resume` |
| P0 | Compaction | by itself near the limit, on `/compact`, and after an overflow; facts and the open steps survive | `compact-*` |
| P0 | Stop and steer | stop within a second, history stays valid; a message sent mid-turn is read before the next step | `steer`, `stop` |
| P1 | BTW | a side question answered on a throwaway copy, also while a turn runs; the conversation never hears of it | `btw` |
| P1 | Status | `/status`: model, context used, tokens, cost, mode, sandbox, jobs, steps | `status` |
| P1 | Memory | facts kept between sessions as files with an index in the prompt | `memory` |
| P1 | Subagents | own context, own tools, several at once, in the background, in a worktree | `subagent-*` |
| P1 | Child sessions | a session starts another one that lives on by itself and reports back | `child-session` |
| P1 | Messages between sessions | by name or id; reach a running session before its next step, wake an idle one | `session-mail` |
| P1 | Swarm | several agents on one goal with a shared board: tasks are claimed once, findings are posted, one result | `swarm` |
| P1 | MCP | servers of `.mcp.json` over stdio and HTTP as tools | `mcp` |
| P1 | Web | fetch a page as text | `web-fetch` |
| P1 | Hooks | PreToolUse, PostToolUse, Stop commands that may refuse | `hook` |

## Protocol

`space harness` is one process per conversation and speaks Claude Code's `stream-json` over stdio, with Claude Code's flags, so `ClaudeLive` (`src/space/runtimes/claude-live.ts`) drives both and the panel reads both. The flags: `-p`, `--input-format`, `--output-format` (`text`, `json`, `stream-json`), `--verbose`, `--include-partial-messages`, `--replay-user-messages`, `--permission-prompt-tool stdio`, `--permission-mode`, `--model`, `--effort`, `--resume`, `--continue`, `--session-id`, `--fork-session`, `--resume-session-at`, `--no-session-persistence`, `--append-system-prompt`, `--system-prompt`, `--add-dir`, `--allowedTools`, `--disallowedTools`, `--tools`, `--max-turns`, `--mcp-config`, `--strict-mcp-config`, `--settings`. An unknown flag is an error that names it.

Out: `system` `init`, `status` (`compacting`), `compact_boundary`, `task_started`, `task_updated`, `task_notification`, `background_tasks_changed`; `stream_event`; `assistant`; `user` (tool results; replays with `isReplay`); `control_request` `can_use_tool`; `control_response`; `result`. In: `user`; `control_request` `initialize`, `interrupt`, `set_model`, `set_permission_mode`, `apply_flag_settings`; `control_response`. A subagent's lines carry `parent_tool_use_id`.

Added by this harness: `control_request` `status` (the figures of `/status`) and `side_question` (`{question}`, answered while a turn runs).

## The model

`ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` (or `ANTHROPIC_API_KEY`), as Claude Code reads them. The context window comes from `SPACE_HARNESS_CONTEXT` or a table by model, 128,000 tokens when unknown.

## Files

`SPACE_HARNESS_HOME`, default `~/.ai-space/harness`:

- `sessions/<directory>/<id>.jsonl`: one conversation, a `SessionHead` and then `SessionEntry` lines (`types.ts`).
- `memory/<directory>/`: `MEMORY.md`, the index, and one file per fact.
- `mail/<session>/`, `live/<session>.json`, `swarms/<id>/`: messages, running sessions, boards.
- `AGENTS.md`, `skills/`, `agents/`, `settings.json`: the person's own, for every project.

A project's own are `AGENTS.md`, `CLAUDE.md`, `.agents/skills/`, `.claude/skills/`, `.claude/agents/`, `.mcp.json`.

## Sandbox

macOS: `sandbox-exec` with a profile. Linux: `bwrap` when it is there. Writes go to the work directories and a temporary one; `.git/hooks` and `.git/config` stay read-only; the network follows the permission mode. `bypassPermissions` runs without. Where a machine has neither, commands ask.

## The eval

`bun scripts/harness-eval/run.ts` ([scripts/harness-eval/](../scripts/harness-eval/)). A task is a directory's files, what the person says, how the person answers cards, and checks. Checks are facts (a hidden test passes, a file is untouched, the step list changed in order, an event came), never another model's opinion. Both harnesses get the same model, limits and checks over the same protocol, each in a temporary home.
