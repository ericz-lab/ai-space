# Sessions: fork and search

A chat session is a conversation with an agent as the runtime keeps it (Claude Code's
`~/.claude/projects/…/<sid>.jsonl`, Codex's rollouts, DeepSeek Harness's session log); ai-space
keeps a row per session in `chat_sessions` (`src/space/agents/sessions.ts`) and reads the
transcript back from the runtime when the panel opens one ([runtimes.md](runtimes.md),
[panel.md](panel.md#chat)). This doc adds two things to that: a conversation can be **forked**, and
every agent's sessions can be **searched**. It is part 2 of the development capabilities
([orders.md](orders.md#background-development-capabilities)).

## Why

- **Fork.** A conversation that has built up context (a design discussed, files read) is the best
  place to try something else, but trying it there changes the conversation for good. A fork goes on
  from a copy, and the original stays as it was, to be continued or compared.
- **Search.** The session list shows the newest ten per agent by title. "Which conversation was it
  where the Engineer found the invoice template?" had no answer short of opening them one by one.

## Fork

A chat turn with `fork: true` and the `sessionId` of an existing session runs on a copy of that
session's history up to now, under a new session id; the session it copied is not touched. The fork
is a field of the turn, not a route of its own, because a fork only exists once a turn runs on it:
Codex's `exec fork` and Claude Code's `--fork-session` both take the turn's prompt. The panel arms
it, and the next message carries it.

```
POST /api/agents/:app/:agent/chat  { message, sessionId: <the session to copy>, fork: true, … }
```

- The fork is a new row in `chat_sessions`, titled from its first message, with `parent_sid` naming
  the session it was copied from. `GET /api/agents/:app/:agent/sessions` answers each session's
  `parent` (null for one that was not forked) and `forkable` (whether its runtime can fork it).
- The turn's run has `sessionId: null`, as a new conversation's: the run is not a turn of the parent,
  so the parent may run a turn of its own at the same time, and nothing that follows the parent's
  runs (an order topic, a delegation) mistakes the fork's turn for one of its own.
- A live process (docs/runtimes.md#live-chat) is never reused for a fork: the fork opens a process of
  its own, and the parent's process stays the parent's.
- The fork in the chat is from the conversation's **latest point**. From an earlier message only the
  Develop page forks, on Claude Code and Codex, when a conversation is rewound
  ([develop.md](develop.md#checkpoints-and-rewind)).

### Which runtimes fork

`chatFeatures` (`src/space/runtimes/types.ts`) says it per kind, as for plan, effort and steer:

| runtime | fork | how |
| --- | --- | --- |
| Claude Code | yes | `--resume <sid> --fork-session` on the one-shot and the live command line (`claude --help`, 2.1.340: "When resuming, create a new session ID instead of reusing the original") |
| Codex CLI | yes | live: `thread/fork { threadId, … }` instead of `thread/resume` (the app-server's own JSON schema, `codex app-server generate-json-schema`, 0.167: `ThreadForkParams` with `threadId` required, `ThreadForkResponse.thread`); one-shot: `codex exec … fork <sid> -` instead of `resume` (`codex exec fork --help`) |
| Space harness | yes | Claude Code's flags; the copy is a file of its own in the harness's sessions ([harness.md](harness.md#files)) |
| DeepSeek Harness | no | its ACP adapter has `session/new` and `session/resume`; no session fork was found to rely on |
| Antigravity CLI | no | the same: `session/new`, `session/resume`, `session/load` |
| Anthropic API | no chat | |

A fork on a runtime without one is refused with `501 runtime <name> cannot fork a conversation;
start a new one instead`, and the panel does not offer it there.

### Retention

`chat_sessions` keeps every session; nothing is dropped by age, the person archives what is done
([unified-shell.md](unified-shell.md#conversations)). An agent's own list still names its newest ten,
then the older sessions an order topic points at ([orders.md](orders.md#data)) and the parents of the
forks it lists, at most fifty in all. A runtime that names a resumed conversation anew moves its forks'
`parent_sid` along.

### Forking a topic

An order topic is one conversation of its lead ([orders.md](orders.md#topics)), so it forks the same
way:

```
POST /api/orders/topics/:id/fork   → 201 { topic }
space orders fork TOPIC
```

The new topic is titled `<title> (fork)`, has the same lead, model, mode and effort, starts `done`,
and remembers the topic it came from (`forked_from`) and the session to copy (`fork_session`). Its
first order's turn is a fork of that session; from then on it has its own `session_id` and goes on
like any topic. Until that first turn, `fork_session` is among the topic's pinned sessions, so the
session it will copy stays listed. A topic with no conversation yet (409), a group (404) and a
runtime that cannot fork (501) are refused. The topic view carries `forkedFrom` (and `forkPending`
before the first turn), and the topic's rail in the Orders window shows "Forked from #N" and a Fork
button that opens the new topic.

## Search

### The index

`src/space/agents/search.ts` keeps a searchable copy of the transcripts in `space.db`:

| table | holds |
| --- | --- |
| `session_messages` | `id`, `agent`, `sid`, `seq` (the message's index in the transcript the session route answers), `role` (`user`, `ai`), `body` |
| `session_fts` | FTS5 over `session_messages.body` (external content, kept in step by triggers), tokenizer `trigram` |
| `session_index_state` | `agent`, `sid`, `indexed_at`, `messages`: which sessions were indexed |

- **What is indexed.** What the person wrote; what the agent wrote and the input of each tool it
  called (the command, the file, the query). Tool output is not: it is large, mostly repeats files,
  and would drown the conversation's own words. Nor is what a runtime writes into a user message for the
  model (a slash command's record, a reminder, what an editor has open): those blocks are known by their
  tags' names (`personWords` in `src/space/runtimes/tool-text.ts`), and are left out wherever a conversation
  is read back. A message of the person's that begins with a tag (HTML they ask about) is theirs.
- **When.** A turn's end (every run, whoever started it: the panel, an order, a delegation, a
  background wake) queues its session, which is read again whole from the runtime and replaces what
  the index held of it. At start, every session in `chat_sessions` the index has never seen is
  queued once (the backfill). The queue is read one session at a time, in the background.
- **What is searched.** The sessions in `chat_sessions`, which are all of them. A runtime's new id for a
  session takes the indexed text along.
- **When the runtime deleted a transcript** the index keeps the text it has, never replacing it by
  nothing. `GET /api/agents/:app/:agent/sessions/:sid` then answers those messages with
  `"archivedText": true`: words only (what the person wrote; what the agent wrote and its tools' inputs),
  to be read, not gone on with. A message that had no words (a picture alone) is there empty, so a hit's
  `seq` still names its message. So does a session whose agent is gone because its app was uninstalled,
  though not to a hub: the app may have been a package its channel did not share.
- **When Codex archived a conversation** its record is read as ever, and the same route answers it with
  `"archived": true`: Codex refuses to resume or fork it, so the page shows the command that takes it out of the
  archive in place of the message box ([runtimes.md](runtimes.md#codex-rollouts)).
- **Why trigram.** It matches any run of three characters, so text without spaces (Chinese) is found
  as well as English, and a word is found inside a longer one (`deploy` in `deployment`). A word of
  one or two characters (two Chinese characters are a common word) cannot use the trigram index; it
  is matched with `LIKE` over the same rows instead. FTS5 and the trigram tokenizer were checked in
  the SQLite Bun 1.4.4 carries on Linux (3.53.4); a SQLite without them logs one line at start and the
  search route answers 501.

### Asking

```
GET /api/sessions/search?q=<words>&agent=<app/agent>&limit=<n>
space chat search WORDS... [--agent APP/AGENT] [-n 20]
```

Every word must be in the message (a quoted phrase is one word); letter case is ignored. Results are
messages, ranked by FTS5's `bm25` when a word went through the index, newest session first otherwise;
each names its agent, session, title, last activity, runtime, `seq`, role and a snippet of about 160
characters around the first hit. The route is the owner's (an app's token is refused, as for every
agent route without `:app`); it searches this Space's agents, not a peer's.

### In the panel

The chat window has a search box above its session list (in the History list on a phone). While it
holds words, the results take the list's place: the agent, the session's title and age, and the
snippet with the words marked. Picking one switches to that agent if needed, opens the session, and
scrolls to the message, outlined for a moment. Strings are in both languages (`chat.search*`).

A session that is a fork shows a fork mark in the list and "forked from “<parent's title>”" under the
agent's name. The Fork button in the chat's head (shown on a session whose runtime can fork) arms a
fork: the line under the name says "your next message starts a fork", and the next message is sent
with `fork: true`; pressing it again disarms it.

## What came from where

Read for behaviour, nothing copied: `earendil-works/pi` (MIT), its coding agent's session tree.

| idea | from | here |
| --- | --- | --- |
| a fork is a new session that records its parent (`parentSession` in the session header) | pi | `parent_sid` on the session row; "forked from" in the chat |
| `/fork` and `/clone`: a copy goes on, the original stays | pi | fork from the latest point (pi's `/clone`); from an earlier message, pi's `/fork`, only as the Develop page's rewind, see above |
| the resume picker searches all message text, quoted phrases as one token, every token must match | pi (`session-selector-search.ts`) | the same query rules, but over an FTS5 index in SQLite instead of every session's text in memory: ai-space's sessions are spread over runtimes and machines' homes and are read back slowly (Antigravity spawns its CLI to replay one) |
| `--fork-session` | Claude Code | the Claude Code fork |
| `thread/fork`, `exec fork` | Codex | the Codex fork |

Left out, and why:

- **pi's session tree in one file (`/tree`, branch navigation).** The transcripts are the runtimes'
  files, which are linear; ai-space does not write into them. A fork is a sibling session instead.
- **Branch summaries** (pi summarises the branch you leave when you move in `/tree`). There is no
  leaving here: a fork carries the whole history, and both sessions stay whole.
- **pi's fuzzy matching and `re:` regular expressions in the picker.** Over an index the useful
  match is the exact word; a regular expression would have to scan every message.

## Verified / Not verified

Verified:

- `bun run check` (typecheck, lint, boundaries, casts, dead code, tests); the three test files that
  fail on this machine (`space-gateway`, `scheduler/targets`, `packages/fallback`) fail the same way
  on the base commit without these changes.
- Fork on stand-ins of both CLIs (`src/space/runtimes/live.test.ts`, `testing-live.ts`): the fork
  gets a new session in a process of its own; the parent's next turn reuses the parent's process;
  the fork's next turn resumes the fork. Command lines for one-shot Claude Code and Codex
  (`claude-code.test.ts`, `codex-cli.test.ts`).
- The chat route: a fork recorded beside its parent, `parent` and `forkable` in the list, 400 without
  a session, 501 on a runtime that cannot fork (`src/space/agents/sessions.test.ts`); retention and
  renames with forks; the index (English, Chinese, short words, phrases, wildcard characters, agent
  filter, replacement, retention), the indexer's backfill and failed reads; search through the route
  after a turn's end.
- Topic fork through the orders routes with a scripted runtime (`src/space/orders/desk.test.ts`):
  settings carried, the first turn sent with `fork: true` and the parent's session, the fork's run
  not taken for the parent's, its own session after, then resumed; refusals.
- `space chat search` and `space orders fork` (`src/cli/chat.test.ts`, `src/cli/orders.test.ts`).
- The panel, with `verify-space` on an isolated Server with seeded Claude transcripts: search at 1440 and 375, English and Chinese, light and dark (an English and a Chinese query, results in place of the list, the hit opened and outlined), the Fork button arming a fork, a forked session's mark and "forked from", and Fork in the Orders rail making a new topic that shows "Forked from #N". Sending the fork itself was not driven (no runtime is signed in there).

Not verified:

- A fork against the real Claude Code and Codex: their help and the app-server's schema were read,
  but no fork was run (it needs a signed-in CLI and model calls). In particular, whether Codex's
  forked rollout starts with a `session_meta` of its own id, which the transcript reader needs to
  show the fork's history, is not checked.
- DeepSeek Harness and Antigravity may have a session fork this doc does not know of; they are
  marked as not forking until one is checked.
- FTS5 with the trigram tokenizer in Bun on macOS and Windows (Bun's SQLite there may be the
  system's); without it search is off and says so, nothing else changes.
- The backfill's cost on a Space with many Antigravity sessions (each read spawns its CLI).
