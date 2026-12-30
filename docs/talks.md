# Conversations an app starts

A button in an app ("work on this", "plan it") starts a real conversation in the Space, and the app follows it. It is the person's conversation like any other: in the rail, with a title, open to their messages, asking for approvals, counted as "needs you". Its head says which app it came from, with the way back. An app uses this for work: something that takes steps, tools or a project's files, or that the person will want to read and go on with. A single answer the app itself shows (a summary, a translation) is still a model call ([model.md](model.md)), and a chat on the app's own page is the [assistant](assistant.md) or the [chat widget](chat.md).

Implemented in `src/space/talks/`; the page's script is `src/web/talk/`.

## Routes

With the app's `SPACE_APP_TOKEN`, from its server or a task:

| Route | |
| --- | --- |
| `POST /api/talks` | `{ ref, title, text, project?, agent?, model?, permission? }` starts one: `{ ok, talk }` |
| `GET /api/talks?ref=` | `{ ok, talks }`, newest first (the last 200); without `ref`, all of this app's |
| `POST /api/talks/:id/messages` | `{ text }` goes on with it: `{ ok, talk }` |

- `ref`: the app's own name for the thing it is about (`todo/42`), at most 200 characters. An app finds its conversations again by it; several may have the same.
- `title`, `text`: the conversation's title and its first message (at most 20,000 characters). The message stands alone: what the agent needs to know is in it.
- `project`: the absolute path of a folder that is a Develop project of this Space. The Developer works there, in the project's own checkout, as a session of the [Develop page](develop.md). Any other path is a 400: the person adds a folder there first. `agent` is left out.
- `agent`: who answers without a `project`: one of the app's own agents (`helper` or `todo/helper`; an app that declares none has `assistant`), else the Space's assistant. Another app's agent only for an app in `SPACE_AGENT_CALLERS`.
- `model`: a runtime and tier as the chat route takes it. Leave it out: the person's choice holds.
- `permission`: `plan`, `ask`, `edit` or `full`, to work with less than the person allows ([The level](#the-level)).

A `talk`:

```json
{ "id": "…", "ref": "todo/42", "title": "Book the hall", "state": "needs-you", "summary": "",
  "url": "https://space.example.com/#/talk/…", "createdAt": "…", "updatedAt": "…" }
```

`state` is the conversation's own: `working`, `needs-you` (it waits for the person, also before it may start), `done` (ended, not read yet), `idle` (ended and read), `failed`. A failed one says why in `error` when the Space knows ("the person said no"). `summary` is the last words of the newest answer, at most 240 characters. `url` opens it in the shell. An app that shows the state reads the list again while something is `working` or `needs-you`, every few seconds while its page is open; there is no event for it yet.

Refusals: 400 names the field; 401 is no app's token, 403 the person's Off (or no app at all); 404 a conversation that is not this app's; 409 on a message while a turn runs, before the person's yes, or once they put it away; 429 over a limit.

## On the page

```html
<script src="/_space/talk.js" defer></script>
```

(added at run time where a bundler builds the page, as [usage.js](app-spec.md#usage)) gives

```js
const talk = await spaceTalk.start({ ref: "todo/42", title: "Book the hall", text: "Find a hall for 40 people in May." }); // project?, agent?
spaceTalk.open(talk.id);
```

`open` shows the conversation in the shell's right pane, beside the app. On a page outside the shell it opens in a tab. `start` rejects with the reason.

<a id="one-way-in"></a>**The app has no chat of its own.** The way in to the AI is "New conversation" in the bar the shell draws over every app: it opens a conversation with the app's first agent (or its assistant, [panel.md](panel.md#an-app-without-an-agent)) in the right pane, the app staying as it is. The page tells it what the person looks at, and brings its own words where it has a button for that:

```js
spaceTalk.context({ summary: "Note “Budget”", items: [{ kind: "note", id: 12, title: "Budget", open: true }] }); // or null
spaceTalk.compose({ selection: "the words picked on the page", text: "" });
const stop = spaceTalk.onAnswer(() => reload());
```

- `context` is what is on screen now, in the shape and with the limits of [Page context](panel.md#page-context): metadata, never a document's text, which the agent reads by id with the app's commands. Call it whenever that changes, and once as the page opens; `null` is nothing in particular. The person reads `summary` above the message box ("In view: …") and can take it off. The first message carries it as the conversation's anchor. Later, the item with `open: true` goes with the next message whenever it is another one than the agent was last told of, as an attachment.
- `compose` opens a new conversation beside the app with these words in its box, the selection (at most 2,000 characters) as a quotation before them. Nothing is sent. Outside the shell it opens the panel in a tab. It is absent for an app opened from another Space: hide the button then.
- `onAnswer` calls back when an agent of this app has answered in the shell (any conversation with it, also one that only read), so the page reads its data again; keep what the person is typing. It returns the way to stop.

What the page shows goes only to the shell it can trust, by the system bar's rule ([app-spec.md](app-spec.md#the-system-bar)). Everything the agent is to do must be a command it can run or a file it can edit: a page cannot act on what an answer says.

`start` needs the app's page on an origin that ai-space stands in front of, with a signed-in person: an installed package, or a source app behind the router, by the assistant's rules ([assistant.md](assistant.md#trust)); a source app opened on its own port has no `/_space/`. So the way that works everywhere is the app's server calling `POST /api/talks` and the page calling `spaceTalk.open(id)`, or a link to `url` where `window.spaceTalk` is missing. `permission` and `model` are the server's to give, not the page's. An app opened from another Space starts conversations on its own Space, from its server; `open` shows them there in the shell when that Space is a peer.

## The question

The first time, ai-space asks the person, in the conversation itself and in its own words, not on the app's page: whether this app may start it. Allow is for this conversation, with the messages the app sends to it later; Always is for this app from now on; Refuse puts the conversation away. Nothing runs before the answer: the question is a run with no runtime behind it (`RunRegistry.ask`). It waits as long as it takes, also through a restart, and the inbox has it, so a night job's conversation starts in the morning.

- Working in a project's folder is asked for by itself, per app and project. Always there says nothing about any other folder.
- Always also answers what else the app has waiting for the same place.
- Settings › Permissions lists the apps that ever asked, with Allow, Ask first or Off for each and for each folder. Off for an app is off everywhere: nothing starts, what waits is refused, and it cannot write to the conversations it has.
- When a started turn waits for the person for a minute, the inbox says so; when that request is answered and another still waits, it says so again a minute later.
- A conversation the person refused and then went on with themselves stays closed to the app: it reads `failed`, with nothing of what was said.
- Removing an app takes its answers with it, and its way into the conversations it started: an app of the same name later begins its own and is not shown the old ones. The person keeps them, with the app they came from. A new version of an installed package is the same app.

## The level

A turn runs at the level the person set for that place ([permissions.md](permissions.md#the-level)): the agent's, else the project's or the Space's, never above the app's own where one is set, never above what they set on the Develop session. An app's `permission` can only make it narrower. It is read when each turn starts, not when the app asked. Approvals are the person's.

An app reaches its conversations through these routes alone: with its token or from its page, the agents' routes refuse to write to one, steer it, stop it or answer in it (403), also where the agent is the app's own.

## Limits

One app may start 20 conversations and send 30 messages an hour, and have 5 questions waiting. A second start with the same `ref` and `text` while the first still waits answers the first: a button pressed twice is one conversation.

This bounds an app that keeps to the API. A source app is a program that runs as the Space's user on the Space's machine; where a request on loopback without a credential is the owner's ([auth.md](auth.md)), these rules do not hold back one that means harm.

## Data

In `space.db`: `app_talks`, one row per conversation (its id, the app, `ref`, title, first message, agent, project and session, what the app asked for, the status, the last summary, and `removed` once the app is gone), and `app_talk_grants` (app, project or 0, `allow`/`ask`/`off`, when). The conversation is in the ordinary stores ([unified-shell.md](unified-shell.md)); `ConversationView.from` names the app and the thing.

| Route | |
| --- | --- |
| `GET /api/permissions/talks` | `{ ok, apps: [{ app, grants: [{ project, value }] }] }`; `project` null is "start conversations" |
| `PUT /api/permissions/talks` | `{ app, project?, value }`; answers the same |

The owner's only.
