# Progress: the work on every machine, on one page

The person asks "how is that task going" with a phone in hand. This page answers: what waits for them, what runs and what ended lately, on this machine and on every connected one, and it lets them allow, refuse or answer what an agent asks, with one tap or one sentence.

It is the conversation list ([unified-shell.md](unified-shell.md#as-built-the-record-beside-the-stores)) read another way, not a second record: a task here is a conversation. **Tasks** in ai-space are the scheduled ones ([scheduler.md](scheduler.md)), so this page is called Progress (进展).

- The page: `/#/work`. What one conversation asks: `/#/work/<id>`.
- The reading for a home screen or a voice card: [`GET /api/work`](#the-reading).
- The card for a dashboard: the widget `space/work`.

## The reading

`GET /api/work` is what a phone's home screen and a voice card draw. It is read only, and it is made from what is kept here: it never waits for another machine. Fields are only added; one that changes its meaning raises `version`.

```json
{
  "ok": true,
  "version": 1,
  "asOf": "2026-12-30T09:12:04.120Z",
  "counts": { "waiting": 1, "running": 2, "done": 3 },
  "machines": [
    { "name": null, "title": "phone", "online": true, "heardAt": "2026-12-30T09:12:04.120Z" },
    { "name": "mac", "title": "mac", "online": true, "heardAt": "2026-12-30T09:12:01.000Z" }
  ],
  "waiting": [
    {
      "id": "mac/0d6c…",
      "group": "waiting",
      "machine": "mac",
      "place": "mac",
      "online": true,
      "heardAt": "2026-12-30T09:12:01.000Z",
      "title": "Fix the login page",
      "project": "shop",
      "agent": "space/developer",
      "since": "2026-12-30T09:10:40.000Z",
      "ask": { "kind": "permission", "text": "Bash: bun run deploy", "count": 1 },
      "unread": false,
      "url": "/#/work/mac%2F0d6c…"
    }
  ],
  "running": [],
  "done": []
}
```

| Field | Meaning |
| --- | --- |
| `counts` | All there are; the lists hold at most 50 that wait, 50 that run and 20 that ended |
| `machines[].name` | The name a peer has here; `null` is this machine, whose own name is `title` |
| `id` | The conversation's id, `<machine>/<uuid>` for another machine's. It never changes |
| `group` | The list it is in: `waiting`, `running` or `done` |
| `machine`, `place` | Its machine as in `machines[].name`, and the word to show for it |
| `online`, `heardAt` | `false`: the machine does not answer; the row is what it said at `heardAt` (`null`: never heard) |
| `title`, `project`, `agent` | What it is about; the Develop project, or `null`; who works, `<app>/<agent>` |
| `since` | When it began to wait, began to run, or ended |
| `ask` | In `waiting`: `permission` (allow or refuse) or `question`; the first request in one line, secrets hidden, at most 300 characters; `zh`, the same in Chinese when ai-space itself asks; how many wait. Absent when the agent asked in words at the end of its turn, or its machine runs an ai-space from before this page: the conversation says what |
| `plan` | In `running`, when the agent keeps a to-do list: `{ "text", "done", "of" }`, the item being worked on and how many of them are done |
| `outcome` | In `done`: `done`, `failed`, or `stopped` by the person |
| `unread` | It ended and nobody has read it |
| `url` | Where a tap leads, on this Server: what is asked (`/#/work/<id>`) for a task with `ask`, else the conversation (`/#/talk/<id>`) |

Newest first in each list. `done` holds what ended in the last 24 hours. Work nobody talks with (an app's own, a script's) is left out unless only the person can answer what it asks, and a delegate's work is left out while the conversation it belongs to says the same.

**On a locked screen** read `GET /api/work?counts=1`: `{ ok, version, asOf, counts }` and nothing else. The titles and the words of `ask` are private; the Server cannot know that the screen is locked, so whoever draws over a lock must ask for the counts only and must not open a `url`.

**Keeping it fresh.** While the reading is asked for, or a page follows the list, each machine is asked every 5 seconds; otherwise once a minute. So read it while the screen shows it (every 5 seconds is enough) and stop when it does not. `?counts=1` does not make the Server ask more often. A program that would rather be told follows `GET /api/conversations/watch` (server-sent events) and reads again at each `{"type":"changed"}`.

**Who may read it.** The owner, like the conversation list ([auth.md](auth.md#access-policy)): the session cookie, a device credential or `SPACE_API_TOKEN`. An app's token is refused.

**The widget.** `space/work` is in `GET /api/widgets` and can be put on a dashboard. It lists what waits, and says so when nothing does. It is this Space's own: it is not part of what a Space tells its peers.

## What is asked

`GET /api/work/:id` (the id is one path segment, encoded) answers with the task and everything it waits for, whole:

```json
{ "ok": true, "task": { }, "requests": [ { "run": "…", "id": "…", "tool": "Bash", "title": "bun run deploy", "detail": "…", "shown": "5f0c…" } ] }
```

A request is the inbox's `PendingRequest` ([notify.md](notify.md#replying-from-the-inbox)), with `shown`: a digest of all that is asked. For another machine's conversation it is read there, now.

`POST /api/work/:id/answer` with `{ run, request, shown, decision, answers?, scope?, message? }` answers one request. `message` goes with a refusal: the words are added to the turn, so the agent does that instead.

**What is allowed is what was shown.** The machine that runs the work compares `shown` with what waits there and answers in the same step. Nothing is done when they differ:

| Answer | Meaning |
| --- | --- |
| `200 { ok, again?, said? }` | Taken. `again`: the same answer had been given before, and counted once. `said: false`: refused, but the turn could not take the words |
| `409 { code: "changed" }` | The request is another one than was shown. Read again |
| `409 { code: "gone" }` | It no longer waits: answered elsewhere, or the turn ended |
| `503 { code: "offline" }` | The machine does not answer. The answer was **not sent and is not kept**: nothing is allowed later behind the person's back |
| `504 { code: "unsure" }` | The connection broke while the answer was on its way. It may have arrived. Sending the same answer again is safe |
| `501 { code: "old" }` | That machine runs an ai-space without this page: answer in the conversation |

## Another machine

The machine that shows this page is a hub, and the others are its peers ([peers.md](peers.md)). A peer grants two scopes and no more: `panel`, so that it is a peer at all, and `agents`, which carries the conversations, the answers and new turns. `agents` is a strong right: whoever holds it can have an agent work on that machine. Nothing has to be granted the other way.

- `GET /api/peer/conversations` tells of each row what the list above needs: the project, since when, what it asks, the to-do list, and whether anyone looks at it there. A Space from before this page sends its rows without them; they show without the words, and a tap opens the conversation.
- `GET /api/peer/conversations/:id/asks` and `POST /api/peer/conversations/:id/answer` serve the two routes above.
- What a peer asks is kept in memory only. After a restart its rows are there and their words come with the first answer.

## Being told

Conversations of this machine notify as they always did ([notify.md](notify.md#conversations)). Those of other machines are told of here only when it is turned on, at the foot of the Progress page (`GET`, `PUT /api/work/notify`, `{ "on": true }`): a computer that has its own chat channel would otherwise tell the person twice. When is the one setting of every conversation, `needs-you` by default; **Also when a task ends**, below that switch, is its `all`.

- One notification when a conversation has waited for the person for ten seconds, with `all` one when it ends; each opens that task. A request that is answered settles its notification in the inbox.
- None while the conversation is open on a page here or on its own machine, and none for work nobody talks with.
- What was told is kept in `space.db`, so a restart or a lost connection repeats nothing. The first reading of a machine tells nothing: what waited before is on the page.
- The desktop client posts new inbox threads as system notifications ([electron-desktop.md](electron-desktop.md#notifications)). A phone that sleeps is told when it wakes.

## A new task

**New task** opens the start of a conversation ([unified-shell.md](unified-shell.md#as-built-the-start)): one sentence, typed or dictated, the machine and the project, with the last choice kept.

## Connecting a computer to a phone's Space

The phone is the hub and each computer its peer. The grant is one-way: the computer grants `panel` and `agents`, the phone nothing. Either side may dial; let the computer do it when the phone is the one the network lets others reach ([mesh.md](mesh.md#a-second-listener)): the phone then has `SPACE_MESH=1`, and the computer tries again on its own while the phone sleeps.

1. On the phone, `SPACE_MESH=1` in the workspace's `.env` and a restart, once.
2. On the phone: `space connection create incoming <the computer's Space ID> --alias mac`. The token is printed once.
3. On the computer, the token in its `.env` (`PHONE_ACCESS=…`) and a restart, then `space connection create outgoing <the phone's Space ID> --endpoint http://<the phone's mesh address>:8700 --token-env PHONE_ACCESS --scopes panel,agents --alias phone`.

A Space's ID is the first line of `space connection ls`. To undo it, `space connection rm <id>` on either side: the computer's tasks leave the phone at once. Remove it on the other side too, and the line in `.env`.

## Work started outside ai-space

A Claude Code session started in a terminal, an editor or the Claude app is not in the list: it is no run of ai-space, and Claude Code offers no supported way to list every session of a machine or to write into one that runs. What it does offer is hooks: a `PermissionRequest` hook is told what is asked and may answer allow or deny, and `SessionStart`, `Stop` and `SessionEnd` say when a session begins and rests. A plugin with these could list such sessions here and let them be allowed or refused, not answered in words. It is not built.
