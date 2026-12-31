# Notify design

The notify service is the Space-layer answer to "tell a human something happened". Apps, scheduled tasks and agents hand ai-space a message; ai-space renders it for each configured chat app, delivers it with retries and rate limits, and keeps a record. Credentials for chat apps live in the workspace once, never in an app.

Status: implemented in `src/space/notify/` (channels, rendering, transports for every kind listed below, outbox engine, API, CLI, task hooks, the `space:notify` skill). This document covers **outbound notifications** to chat channels, the panel's [inbox](#inbox), and the way back from it: a reply or an answer given in the inbox reaches the agent ([Replying from the inbox](#replying-from-the-inbox)). Talking to an agent from a chat app is a service of its own ([messengers.md](messengers.md), Feishu so far) and does not use these channels; answering a notification in the chat it arrived in is not built ([Two-way later](#two-way-later)).

## Why a Space service

Before ai-space, every app carried its own copy of the same forty lines: read `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`, escape HTML, split at 4000 characters, retry on 429 with `retry_after`, prefix `[app-name]`, throttle repeated alerts. The copies drifted: one used GET with a query string and no retries, one added a second bot for a second kind of message, one added a 1.5 s minimum gap between sends, one degraded a failed photo to a text message. A shared library was written to end the copying, but a library still has to be adopted per app, per language, and every app still holds the bot token.

Moving the function down into ai-space follows app-spec rule 5, *declare, do not integrate*: an app says in `space.yaml` which channels it may use, and sends through one loopback HTTP call. The lessons from the copies become engine rules that every app gets for free.

## Goals and non-goals

Goals:

- One place for chat-app credentials: the workspace `.env`. Apps never see a bot token or a webhook URL.
- One message model that renders correctly on every supported chat app. An app writes the message once.
- Delivery that survives the failure modes seen in practice: 429s, network blips, messages over the size limit, alert storms, an app that sends from a loop.
- Apps in any language can participate. The contract is one HTTP request, or a CLI call from a shell task, or a skill for an agent.
- Every notification is recorded with its delivery result per channel, so "did the alert go out" has an honest answer.
- The scheduler can use it to report task failures without any app doing anything.

Non-goals, for now:

- Two-way messaging through these channels: replies to a notification, inline buttons that call back. See [Two-way later](#two-way-later); for a conversation with an agent, [messengers.md](messengers.md). (Replies and buttons in the panel's inbox are built: [Replying from the inbox](#replying-from-the-inbox).)
- Rich formatting beyond title, body, link and one image. No tables, no embeds, no per-channel layouts.
- End-user notifications at scale (an app notifying its own users). Channels are the operator's own chats. Fan-out is a few chat ids, not a subscriber list.
- WhatsApp and personal WeChat. Neither has an official API for a bot to message a person proactively without a business account and approved templates; the unofficial routes risk the account. Enterprise WeChat (WeCom) group robots are supported instead.
- Email as an alert channel. It can be added as a channel kind later; it is not a first-class target because nobody reads it in time.

## Model

Three things: a **channel** is where messages go, a **notification** is what an app sent, a **delivery** is one attempt to put one notification on one channel.

### Channel

A channel is a kind plus credentials plus a recipient, named by the operator and configured once for the workspace.

| Field | Meaning |
| --- | --- |
| `name` | Operator-chosen, `[a-z0-9][a-z0-9-]*`. `default` is recommended: apps naming no channel send there (recorded as `skipped` if unconfigured). |
| `kind` | `telegram`, `discord`, `slack`, `feishu`, `dingtalk`, `wecom`, `bark`, `ntfy`, `webhook`, `stdout`. |
| `url` | Kind-specific URL holding credentials and recipient (see [Channel URLs](#channel-urls)). |
| `enabled` | Kill switch. Disabled channels accept notifications and record them as `skipped`. |
| `limits` | Derived from the kind: where to split long text, and the minimum gap between two sends. |

Channels are the operator's, not the app's. An app that wants a second destination for a second class of message (orders on one bot, alerts on another) does not get a second token; the operator defines a second channel and the app names it.

### Notification

What an app hands over. Everything is plain JSON.

| Field | Type | Meaning |
| --- | --- | --- |
| `app` | string | Owning app. Set by ai-space from the caller's identity, never trusted from the body. |
| `level` | enum | `info` (default), `success`, `warn`, `alert`, `report`. Drives the leading emoji and, per channel, priority. |
| `title` | string? | One line. Rendered bold where the channel can. |
| `text` | string | Plain text body. Newlines are kept. No markup is interpreted; the service escapes for each channel. |
| `url` | string? | One link, rendered as the last line or as the title link where the channel supports it. |
| `image` | object? | `{ url }` or `{ data: base64, type: "image/png" }`, at most 5 MB. Sent as a photo with the text as caption; falls back to text when the channel cannot or the upload fails. |
| `channels` | string[]? | Channel names. Default: the app's manifest default, otherwise `["default"]`. |
| `key` | string? | Dedup key. A second notification with the same `app` and `key` inside `window` is recorded as `deduped` and not sent, if the first one was sent or is still queued (a skipped or failed one holds nothing back). |
| `window` | duration? | Dedup window for `key`. Default `10m`. |
| `wait` | boolean? | `true` makes the API call return only after delivery is attempted (still `queued` when the provider cannot be reached). Default `false` (202 immediately). |
| `reply` | object? | Where a reply from the inbox goes: `{ "topic": 12 }` (an Orders topic) or `{ "agent": "<app>/<agent>", "session": "<id>" }` (a chat session of one of the sender's own agents). See [Replying from the inbox](#replying-from-the-inbox). |
| `actions` | object[]? | Up to three buttons the inbox shows on the thread: `{ "id", "label", "zh"?, "reply"? }`. See [Replying from the inbox](#replying-from-the-inbox). |

A notification to a channel that is not configured is recorded as `skipped` with reason `channel not configured` and the call still succeeds. Unconfigured is not an error; a fresh machine must not fail its apps.

Levels map to the leading emoji the existing apps already use by convention, so a chat that mixes old and new senders stays consistent:

| level | emoji | meaning |
| --- | --- | --- |
| `alert` | 🚨 | act now |
| `warn` | ⚠️ | something to look into, not urgent: the [inbox](#inbox) keeps it under "to handle" until it is done |
| `success` | ✅ | something finished |
| `report` | 📊 | periodic digest |
| `info` | none | everything else |

The rendered first line is `<emoji> [<app title>] <title or first line of text>`. The `[app]` tag exists because several apps post into the same chat.

### Delivery

One row per notification per channel: `channel`, `status` (`queued`, `sent`, `error`, `skipped`, `deduped`), `attempts`, `lastError`, `sentAt`, and `providerId` (the chat app's own message id when it returns one). `providerId` is what a later two-way stage needs to edit or reply to a message.

## Channel URLs

Channels are configured in `<workspace>/.env` as `SPACE_NOTIFY_<NAME>=<url>`, one line per channel. This keeps one configuration file, matches how storage hands over `DATABASE_URL` and `BLOB_URL`, and keeps credentials out of every manifest.

```
# Chat channels. NAME becomes the channel name in lowercase. "default" is recommended:
# apps that name no channel send there (recorded as skipped if unconfigured).
SPACE_NOTIFY_DEFAULT=telegram://123456:AAxx@-1001234567890
SPACE_NOTIFY_TRADES=telegram://987654:BBxx@-1009876543210?thread=42
SPACE_NOTIFY_TEAM=discord://1234567890/abcdefghijkl
SPACE_NOTIFY_OPS=feishu://open.feishu.cn/open-apis/bot/v2/hook/xxxx?secret=yyyy
# Disable a channel without deleting it.
# SPACE_NOTIFY_TEAM_ENABLED=false
# Apps that may send to a channel besides those whose manifest declares it.
SPACE_NOTIFY_OPS_APPS=task-shelf,my-other-app
```

URL grammar per kind. Credentials sit in the URL; nothing else is needed.

| kind | URL | notes |
| --- | --- | --- |
| `telegram` | `telegram://<bot_token>@<chat_id>[,<chat_id>…][?thread=<topic_id>]` | Bot API `sendMessage` / `sendPhoto`, `parse_mode=HTML`, previews off. Several chat ids fan out. |
| `discord` | `discord://<webhook_id>/<webhook_token>` | Webhook `content`, plain text with a link line. Photo as multipart file. |
| `slack` | `slack://hooks.slack.com/services/<a>/<b>/<c>` | Incoming webhook, `text` in mrkdwn with escaping. Image as a link (webhooks cannot upload). |
| `feishu` | `feishu://open.feishu.cn/open-apis/bot/v2/hook/<token>[?secret=…]` | Custom bot, `text` message, signed when `secret` is set. Photo as a link (image upload needs an app, not a bot hook). |
| `dingtalk` | `dingtalk://oapi.dingtalk.com/robot/send?access_token=…[&secret=…]` | Custom robot, `markdown` message with a signed timestamp when `secret` is set. |
| `wecom` | `wecom://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…` | Group robot, `text` message; photo through the `image` message (base64 + md5, 2 MB limit). |
| `bark` | `bark://<host>/<device_key>` | iOS push. `title` + `body`, `url` opens on tap, `level` maps to Bark's `level`. |
| `ntfy` | `ntfy://<host>/<topic>[?token=…]` | `title`, `message`, `click`, `priority` from level, `attach` from image url. |
| `webhook` | `webhook://<host>/<path>[?token=…]` | Generic `POST` of the notification JSON, bearer token from `token`. For anything not listed. |
| `stdout` | `stdout://` | Prints to the ai-space log. Development and tests. |

The parsing is strict, like manifests: a malformed URL rejects that one channel with a log line at boot and marks it `error` in `GET /api/notify/channels`. Other channels are unaffected.

`SPACE_NOTIFY_<NAME>_APPS` opens channel NAME to apps whose manifest does not declare it, for an app whose manifest the operator cannot edit (a signed package such as Task Shelf running the operator's own jobs). The value is a comma-separated list of app ids, `*` for every app. It only adds permission: the app's default channel and what its manifest allows stay as they are, and a disabled or unconfigured channel still records `skipped`. A value containing `://` is a channel URL, so `SPACE_NOTIFY_OPS_APPS=telegram://…` is still channel `ops-apps`. An item that is not an app id is logged at boot and shown as `error` under the variable's name in `GET /api/notify/channels`; the line's other items apply. Boot logs every grant, and a grant naming a channel that is not configured. `GET /api/notify/channels` lists a channel's granted apps in `apps` (`["*"]` for every app), and `space notify channels` in its "also open to" column.

Why URLs instead of a YAML file: the operator already edits `.env` for every other secret, `${VAR}` placeholders in manifests already read from it, and the shape is well known from other notification tools. If the list outgrows `.env`, a `notify.yaml` in the workspace can be added with the same fields; the model does not change.

## Manifest: `space.yaml`

An app declares its use of notifications in a `notify` section. It is optional; an app without one may still send to `default`.

```yaml
notify:
  default: ops                   # channel used when a request names none; default: default
  channels: [ops, trades]        # channels this app may name; default: [default]
  title: My App                  # tag in the first line; default: the app title, then the name
  window: 10m                    # default dedup window for keyed messages; default: 10m
```

Rules:

- A request naming a channel outside `channels` is rejected with 400, unless the operator opened that channel to the app in `.env` (`SPACE_NOTIFY_<NAME>_APPS`, see [Channel URLs](#channel-urls)). The operator decides which of their chats an app can reach: in the manifest, or with a grant for an app that did not declare the channel.
- A channel named in the manifest but not configured in `.env` is a warning at sync, not an error. The app works; sends to it are `skipped`.
- Tasks may ask for delivery reports (see [Scheduler integration](#scheduler-integration)).

## Sending

### From a service: HTTP

```
POST /api/notify
Authorization: Bearer <SPACE_APP_TOKEN>
Content-Type: application/json

{ "level": "alert", "title": "Feed stalled", "text": "No items for 3 hours.\nLast ok: 09:12 UTC", "url": "https://…", "key": "feed-stalled" }
```

Response `202` (or `200` when `wait: true`) with `{ "ok": true, "notification": { "id": "n_…", …, "deliveries": […] } }`. The app identity comes from the token: ai-space writes a per-app `SPACE_APP_TOKEN` into `space.env` alongside `DATABASE_URL`, and the notify route maps token to app. The shared `SPACE_API_TOKEN` is also accepted and then requires an explicit `app` in the body; that is the path for the CLI and for operators.

`SPACE_API_URL` is already in every app's environment, so the whole client is one `fetch`. No SDK.

### From a shell or a scheduled command

```
bun src/index.ts notify --app my-app --level warn --title "Backup" "Restore check failed"
```

The command posts to the running ai-space over loopback; when ai-space is not running it prints the message to stderr and exits 3, so a cron-style script notices. A `space-notify` wrapper on `PATH` is a deployment nicety, not part of the contract.

### From an agent

A shared skill `space:notify` documents the HTTP call and the level conventions so an agent session (declared in `agents:` or run as a task) can send a message with `curl` when a prompt asks for it. The skill is the same text as this section, shortened.

### From ai-space itself

Space services call the same function in-process. The first internal consumer is the scheduler.

## Rendering

The service owns rendering. An app never writes channel markup and never escapes anything; the double-escaping bug that bit the earlier copies cannot happen because there is no escape function on the app side.

Per channel, from the same notification:

| kind | title | text | url | image | limit |
| --- | --- | --- | --- | --- | --- |
| telegram | `<b>` | HTML-escaped | last line (HTML-escaped; Telegram auto-links plain URLs) | `sendPhoto` with caption (≤ 1024), else text | 4096, split at 4000 by line |
| discord | `**bold**` | markdown special chars escaped | last line | multipart file | 2000, split at 1900 by line |
| slack | `*bold*` | `& < >` escaped | `<url|text>` | link only | 40000 |
| feishu | first line | as is | last line | link only | 30000 |
| dingtalk | markdown title | markdown-escaped | last line | `![](url)` | 20000 |
| wecom | first line | as is | last line | separate image message | 2048 bytes, split by line |
| bark | `title` | `body` | `url` | `icon` when url given | 4000 |
| ntfy | `title` | `message` | `click` | `attach` | 4000 |
| webhook | JSON | JSON | JSON | JSON (url only, data stripped) | none |

Splitting: a message longer than the channel limit is split at line boundaries into numbered parts; only the first part carries the image. Nothing is truncated silently.

Emoji and the `[app]` tag are prepended after rendering the title, and only once per message, so a title that already starts with an emoji is not doubled.

## Delivery

The engine is an outbox with per-channel workers.

1. **Accept.** Validate, resolve channels, check dedup, write the notification and one `queued` delivery per channel. Return.
2. **Send.** Each channel has one worker that drains its queue in order. Between two sends it waits the channel's minimum gap, applied per channel (`telegram`/`slack` 1 s, `feishu` 0.6 s, `discord` 0.5 s, `dingtalk`/`wecom` 3 s, `bark`/`ntfy`/`webhook` 0.2 s). This is the global rate limit the earlier copies lacked and one app's loop cannot starve another app.
3. **Retry.** 5xx, timeouts and connections that broke retry three times with 1 s, 3 s, 10 s waits, no more, as the message may have arrived. When no connection was made at all (this machine is offline, the provider's address does not resolve or answer) nothing arrived, so the delivery goes on after those waits, 30 s and then 60 s apart, until the notification is an hour old; it stays `queued`, and what is behind it on the channel waits and goes out in order. Given up, it is `error` with the last reason. A 429 waits for the provider's `retry_after` (Telegram `parameters.retry_after`, Discord `retry_after`, `Retry-After` header otherwise), at most 60 s, and does not count as an attempt. Other 4xx are final: the message is wrong, retrying cannot help. A message sent in several requests (split parts, several chats, a photo then text) is retried from the request that failed: the parts that arrived are not sent again. That record is kept in memory, so a message cut off by a restart is sent whole.
4. **Degrade.** A failed photo upload retries as text with the same content, once. Text never gets lost because an image was too large.
5. **Record.** Every attempt updates the delivery row. The last error text is kept as is, including the provider's body, which is what one needs to fix a broken webhook.

Rules the engine enforces:

- **Never block the app.** The default call returns before any network activity. `wait: true` exists for the last message before a process exits; when the provider cannot be reached it returns after the first tries with the delivery still `queued` and the reason as its `error`. A channel's test message is given up then.
- **Storms are throttled twice.** `key` dedups identical alerts inside the window. On top of that, each app is limited to 30 notifications per channel per 10 minutes; past the limit the engine records the rest as `skipped` and sends one `⚠️ [app] Notifications suppressed` notice per window saying until when. A chat that receives 300 messages is a chat nobody reads.
- **Restart.** Queued deliveries survive in SQLite and are drained on start, oldest first, those that waited for a connection too. Deliveries older than one hour that were never sent are marked `skipped` with reason `stale` instead of arriving late and confusing whoever reads them.
- **Disabled means skipped, not lost.** A channel with `_ENABLED=false` records `skipped`; flipping it on does not replay history.

## Storage

Five tables in `<workspace>/data/space.db`, following the additive migration rule: `notifications` (id, app, level, title, text, url, key, has image, reply target and actions as JSON (`reply_to`, `actions`, added in place), created) and `deliveries` (notification id, channel, status, attempts, last error, provider id, sent at), `inbox_state` (thread, read at, done at) and `inbox_quiet` (app, set at, mode `alerts` or `off`, added in place; both see [Inbox](#inbox)) and `inbox_replies` (what was sent from a thread and how it went, the latest 50 per thread; see [Replying from the inbox](#replying-from-the-inbox)). Images are not stored in the database; `data` payloads are written to `<workspace>/data/<app>/notify/` and deleted after delivery, or at once when no channel is to deliver them (all skipped). The store keeps the latest 2000 notifications per app.

## API

Listens with the other Space routes on `SPACE_HOST:SPACE_PORT`. Mutating routes require `SPACE_APP_TOKEN` or `SPACE_API_TOKEN` as a bearer token.

```
POST   /api/notify                       send; body as in Sending; 202 or 200 with wait
GET    /api/notify/channels              every channel: name, kind, enabled, last sent, last error, granted apps; no credentials
POST   /api/notify/channels/:name/test   send a test message to one channel; operator token only
GET    /api/notifications?app&limit      history, newest first, with deliveries
GET    /api/notifications/:id            one notification and its deliveries
GET    /api/inbox?app&filter&action&limit  every app's notifications as threads, with read and done state (see Inbox)
GET    /api/inbox/watch                  server-sent events: {"type":"inbox"} after each notification stored (a repeat inside
                                         its window too) and each change of read, done or quiet; the open inbox window reads
                                         its list again on each, and still every 30 s for a stream cut without a word
POST   /api/inbox/mark                   { threads, read?, done? }
POST   /api/inbox/read-all               { app? }
GET    /api/inbox/thread?thread          one thread, its reply target now and what was sent from it
POST   /api/inbox/reply                  { thread, text }
POST   /api/inbox/answer                 { thread, run, request, decision, answers?, scope? }
POST   /api/inbox/action                 { thread, action }
POST   /api/inbox/quiet                  { app, quiet }: an app to alerts only, or back
GET    /api/inbox/apps                   every app with notifications or a mode: { app, mode, count, lastAt }, most first
POST   /api/inbox/mode                   { app, mode }: all, alerts (alerts only) or off (none of it in the inbox)
GET    /api/inbox/asked-text             { on }: whether ai-space's own notice of a waiting request says what is asked
POST   /api/inbox/asked-text             { on }
```

## Inbox

Channels are for being interrupted; the inbox is where everything an app sent can be found again, whether or not a channel was configured, enabled or under its cap. A notification that was skipped, deduped or capped is still recorded, and on a busy space that can be most of them: a task can fail hundreds of times without a message reaching anyone. The panel's Inbox tile shows the same notifications, read and unread.

- **Threads.** Notifications with the same `app` and `key` are one thread, shown as its latest notification with a count and the time of the first (`k:<app>:<key>`); a notification without a key is a thread of its own (its id). A task's failure streak, which the scheduler already keys as `task:<id>:error`, becomes one row instead of hundreds. The `key` an app sends for dedup is the same key that groups it here, so no new field is needed.
- **State.** One `inbox_state` row per thread in `space.db`: when it was read and when it was done. A notification newer than either time makes the thread unread and open again, so "done" means done up to then and a failure that comes back is not hidden. Done implies read. Rows whose notifications were all pruned (2000 per app) are dropped at boot.
- **Needs action.** `alert` and `warn` are the levels that ask for something to be done; the rest are results. The "to handle" filter is `filter=open&action=1`: threads at those levels that are not done.
- **Filters.** `filter` is `all` (default), `unread`, `open`, `done` or `focus` (unread, or at an action level and not done: what the panel opens on, as "New"); `app` narrows to one app; `limit` defaults to 100, at most 500. The answer always carries `summary: { unread, open }`, which the tile's badge shows, and `quiet`, the apps set to alerts only (sorted ids). Another `filter` is a 400.
- **Alerts only.** A person can set an app quiet, for an app that reports a steady feed (market signals, news) next to the failures that matter: `POST /api/inbox/quiet { app, quiet: true }` (one `inbox_quiet` row per app), and `quiet: false` undoes it; the answer is `{ ok, quiet, summary }`. A quiet app's threads whose latest notification is not `alert` or `warn` are then left out of the list, the summary (so the tile's badge and the desk pet's mood) and read-all without an app; its alert and warn threads still show, and a thread whose latest notification turns `alert` comes back. Nothing is deleted, channels deliver as before, and notifications already stored follow the setting at once. Asked for that app (`app=<id>`), the list shows all of it; the summary stays the inbox's own, without what is hidden.
- **Off.** An app can also be set off, for one whose feed nobody needs to see at all (a trading agent's every signal): `POST /api/inbox/mode { app, mode: "off" }` (the same `inbox_quiet` row, `mode = 'off'`; `mode: "alerts"` is alerts only and `"all"` removes the row, as `quiet: false` does). Its threads, alerts included, are then left out of the list, the summary, `alerts` (the desk pet) and read-all without an app; the list answers name such apps in `muted`, and `quiet` keeps only the alerts-only ones. As with alerts only, nothing is deleted, channels deliver as before, and asked for that app the list shows all of it. The desktop client's system notifications and badges read `filter=open`, so they follow both settings without a change of their own. The panel sets each app in Settings › Notifications, which lists `GET /api/inbox/apps`, and from a thread.
- **Who may write.** Like the panel's layout, the routes carry no token: the panel's page is the caller, and the same-origin guard refuses another site's writes ([panel.md](panel.md#trust-boundary)).

Not in this version: events in the inbox (they are machine-to-machine signals, not messages for a person) and peers' inboxes in the hub's panel. Replying to an agent from a thread and actions an app declares are built: [Replying from the inbox](#replying-from-the-inbox).

## Replying from the inbox

A notification that asks the person something can say where the answer goes. The inbox thread then has a reply box, shows what the target waits on (an approval, a question) with the chat's own cards, and keeps what was sent and how it went. An app can also put up to three buttons on it. Both are optional: a sender that sets neither, and a panel that does not know them, work as before. This is part 3 of the development capabilities ([orders.md](orders.md#background-development-capabilities)).

### The contract

Two fields of the notification ([Notification](#notification)), checked when it is sent:

| Field | Shape | Meaning |
| --- | --- | --- |
| `reply` | `{ "topic": <id> }` | An Orders topic. A reply becomes an order in it (`via: inbox`), steered into its running turn or starting the next, as an order typed in the topic's box ([orders.md](orders.md#notification)). |
| | `{ "agent": "<app>/<agent>", "session": "<id>" }` | A chat session. A reply is a message in it: added to the running turn there, or the next turn on that session through the agents' chat route, interactive. An app names only its own agents (`agent` starts with `<app>/`; 400 otherwise); ai-space's own messages name any. |
| | `{ "develop": <id> }` | A Develop session ([develop.md](develop.md#notifications)), from ai-space's own messages only (app `space`; 400 for any other app). Kept as `{ kind: "develop", session }`. A reply steers its running turn or starts the next one, interactive, on the session's model, permission and effort; `waiting` lists the approval or question of its running turn. |
| `actions` | `[{ "id", "label", "zh"?, "reply"? }]`, 1 to 3 | Buttons. `id` is `[a-z0-9-]`, at most 40; `label` (and `zh`, its Chinese, shown when the panel is in Chinese) at most 40 characters. With `reply` (text, at most 4000 characters; the notification needs a `reply` target) the button sends that text as a reply. Without, the press is published on the bus as `space/inbox.action` `{ app, action, thread, notification, key? }` ([events.md](events.md#inboxaction)); the sender consumes it with `filter: { app: <its name> }` and does what the button says. |

Stored in the notification's row; the thread shows the latest notification's target and actions. A stored value a later version wrote differently reads as none.

```json
{ "level": "warn", "title": "Import paused", "text": "40 files have an unknown format. Skip them?", "key": "import:42",
  "reply": { "agent": "my-app/importer", "session": "9d3f…" },
  "actions": [{ "id": "skip", "label": "Skip them", "zh": "跳过", "reply": "Skip the files with an unknown format." },
              { "id": "later", "label": "Remind me tomorrow", "zh": "明天提醒" }] }
```

Orders' `needs-you` notification carries its topic as the target (`{ "topic": <id> }`), so a topic that waits is answered from the inbox; it declares no actions: what it waits on is drawn from the topic itself.

### What the thread does

- **Read.** Opening a thread with a target or actions reads `GET /api/inbox/thread?thread=<id>`: the item, the target now (`title`, `state`, `url` in the panel, `waiting`), `canReply`, and `replies`. `waiting` lists the approvals and questions the target waits on now, each with its run and request id: for a topic, its lead's running turn and its delegates' runs on this Space (named: "Engineer asks"); for a session, the turn running there. A target that no longer exists is `null` with `targetError: "gone"`, and the thread says so and takes no reply. The panel reads it again every 10 s while the thread is open.
- **Reply.** `POST /api/inbox/reply { thread, text }` sends the text to the target. The answer is the reply as kept (`how`: `order` with the order's number, `steer`, `turn`) or the target's refusal with its status (a group as a topic: 400; a busy session that took no message: 409). What is typed and not sent stays with its thread while the panel is open, also when the row is closed or another is opened.
- **Answer.** `POST /api/inbox/answer { thread, run, request, decision, answers?, scope? }` answers one of `waiting` as the agents' approval route does (`allow` or `deny`; a question's `answers` by question id). A request that is not the target's, or no longer waits, is 409. `scope: "session"` (with `allow` only) is "Allow for this session": a chat session's and a Develop session's waiting requests list the scopes the runtime offers (`scopes: ["session"]`), and the answer passes it to the run as the approval route does; it is kept as `allow:session`. A topic does not pass a scope on, so its waiting requests carry none and a scope sent to it is 400; an answer without `scope` is the one-time allow as before.
- **Act.** `POST /api/inbox/action { thread, action }` presses a declared button: a reply, or the bus event.
- **Record.** Each of the three is kept in `inbox_replies` with what was sent and its result, also when it failed, and a success marks the thread done (the person answered it). A newer notification in the thread opens it again, as for any done thread. A question of ai-space's own (an Orders topic or group, a conversation, a Develop session) that is answered anywhere else, or whose conversation the person goes on with, marks its thread done too (`NotifyService.settleSpace`); one whose turn failed or timed out unanswered stays to be handled. The thread lists them as "You: … · sent as order #12".

The routes carry no token, like the rest of the inbox: the panel's page is the caller and the same-origin guard refuses another site's writes ([panel.md](panel.md#trust-boundary)). What a reply does is what the person could do on the Orders page or in the chat themselves: an order in the topic, a message in the session, an answer to the run's own request.

### Compared with other projects

Read for behaviour (MIT; no code copied):

- **`slopus/happy`.** Its push carries the session id and a kind (`done`, `permission`, `question`); a tap opens the session, where the permission is answered in the conversation's footer, and the push is suppressed while the person is looking at a client. Taken: the notification names its target, and a permission or question is answered with the same controls as in the conversation. Left out: suppression by focus (channels here are the operator's chats, and the inbox keeps everything anyway) and phone push actions (iOS push is out of this version).
- **`stablyai/orca`.** Its inbox lists what is addressed to the person, asks (an agent blocked on a permission or a question) and outcomes; a row jumps to the worktree and pane it came from; a worker an agent dispatched reports to that agent, and the coordinator's row speaks for it; payloads from older or newer hosts are read leniently. Taken: the target's Open link, a delegate's approval shown under its topic with who asks, lenient reading of stored targets and actions. Left out: keeping an ask listed and lit until it is answered whatever its read state (here the topic's `needs-you` notification and the "to handle" filter already do that), per-workspace mute and custom sounds.

### Verified / Not verified

Verified: the request checks, storage and the four routes with stand-in targets (`src/space/notify/api.test.ts`): a sender without the fields unchanged, an app refused another app's agent, the reply kept with its result and the thread done, a refusal kept with its status, an approval answered once, a question's answers passed on, an action as a reply and as a bus event, a target that is gone. A topic as target over the real run registry (`src/space/orders/orders.test.ts`): the lead's approval and question listed with their run, answered only for that topic, the reply an order `via: inbox` steered into the running turn, the `needs-you` notification carrying its topic. A session as target (`src/space/agents/inbox-reply.test.ts`): a new interactive turn when idle, steering when running, the running turn's approval answered, a refusal's message and status. The thread's words in both languages (`src/web/InboxThread.test.tsx`). On an isolated Server (`verify-space`) in the panel, 1440 and 375, English and Chinese, light and dark: a topic's thread showed the topic and its state, a typed reply became order #2 in that topic (`via: inbox`, checked through `/api/orders/topics/1`) and started its turn, which failed with the runtime's "Not logged in" as that instance has no model login; a session's reply started a turn on that session; an app's action without reply text published `space/inbox.action` (checked through `/api/events`) and both presses were listed in the thread.

Not verified: an approval or a question answered from the thread on a real agent's run (the instance has no model login; the stand-in runtimes in the tests answer as Claude Code's live protocol does), a delegate's approval on another machine (not listed in the thread: it is answered on the Orders page), and an app consuming `space/inbox.action` on its own service.

## Conversations

A conversation tells the person when it needs them, whoever it is with: an ordinary chat with an agent (`src/space/conversations/notices.ts`) as a Develop session does ([develop.md](develop.md#notifications)). Sent as app `space` through the `default` channel; without one, the inbox alone has it.

- **When.** A turn waits for the person, on an approval or a question: level `warn`, what is asked. With the setting `all` also when a turn ends (`success`) or fails (`warn`); never when the person stopped it. One message per wait (naming the first request; when that one is answered and another it was not told of still waits, one for that too, 20 seconds later), keyed `conversation:<id>:needs` and `conversation:<id>:end`, so each is one thread in the inbox.
- **A result nobody read.** A delegate's result (or a race's) that is held, since no turn may or can take it ([orders.md](orders.md)), stops the work until the person goes on: one message for each, at once, with the reason (the limit of result-triggered turns, a turn that did not start, the person's Stop, a delegator that had ended), leading to the conversation the work started from. Key `conversation:<id>:held`, dealt with when the person writes there; like an end, not told of when that conversation was open. A topic's is told of by Orders.
- **One setting.** `all`, `needs-you` (default) or `off`, the Develop page's own (`/api/develop/settings`), in Settings › Notifications and in the Develop sidebar: a person who wants to hear of an agent that waits wants it of every agent.
- **What it says.** What is asked in one line, a command's or a question's own words, through `redact` ([feedback.md](feedback.md#context)), since it goes out through a chat app. Settings › Notifications › Say what is asked (`/api/inbox/asked-text`, on by default), set off, leaves only that something is asked ("The agent asks you something."), in the inbox and its system notifications as well; the thread still shows the request itself to answer. It holds for Develop, Orders and groups alike: `askedWords` (`src/space/notify/turn.ts`) gives both texts, `sendSpace` picks one. A title (the conversation's name) is always sent.
- **Of other machines.** Conversations of a peer are told of by the peer; a hub tells of them too when that is turned on ([work.md](work.md#being-told)).
- **After 20 seconds.** A request is told of when it still waits after that long. The shell says which conversation it shows; the old panel, an app's assistant and the phone apps' own chat do not, and whoever sits in front of one of those has answered by then. An end is told of at once.
- **Not while it is open** in a page someone looks at. The shell names what it shows on its stream (`GET /api/conversations/watch?open=<id>`), which closes when the page is hidden; a hub passes it on to the machine of the conversation with each reading of its list (`GET /api/peer/conversations?open=<id>`, every 5 s, good for 15 s). A page that goes away and leaves the request unanswered starts the 20 seconds again. A Develop session open in the shell counts as open for its own notifications too.
- **No second message.** Orders tells of its topics and groups, Develop of its sessions, [talks](talks.md) of what a conversation an app started asks. A delegate's end is its delegator's to hear; a delegate that waits is told of here, as its own conversation, unless a topic started it. One on another machine is told of by the Space that delegated, not by the machine it runs on: the message leads to the delegator's conversation and has no reply target. A run nobody talks with (not `interactive`, so a script's or a scheduled one's, or an app's by its token) tells of nothing, except a question of ai-space's own, which only the person may answer. A side question is no conversation.
- **The way back.** `reply` is the chat session, so the approval or the question is answered in the inbox thread, with "Allow for this session" where it is offered ([Replying from the inbox](#replying-from-the-inbox)). The link is `<panel address>/#/talk/<conversation id>`, the conversation in the shell. The address is `SPACE_PANEL_HOST`'s; without one the link is relative, right in the inbox and of no use in a chat app, as every link of ai-space's own.

An https link opens in the phone's browser, not in the ai-space app.

## Scheduler integration

The scheduler is the first sender and needs no app cooperation. Two hooks:

- **Workspace level.** `SPACE_NOTIFY_TASKS=default` makes the scheduler send `🚨 [app] task <name> failed 3 times: <error>` after three consecutive errors, and `✅ [app] task <name> recovered` on the next success. Three matches the backoff table; one failure is noise. Empty disables it.
- **Task level.** A task may ask for its own reports:

```yaml
tasks:
  - name: daily-digest
    schedule: "30 14 * * *"
    notify: { when: [error, ok], channel: reports }   # when: error (default) | ok | recover | skipped
    run:
      agent: { prompt: prompts/daily-digest.md }
```

`notify: true` is shorthand for `when: [error]`. The key is `when`, not `on`, because YAML 1.1 reads a bare `on` as the boolean true. `when: ok` for a task that runs once a day gives the daily "the digest went out" message without the task's own code sending anything.

Rules per event: `error` fires on the first failure of a streak and then at most once per hour while the streak continues (key `task:<id>:error`), so a failing five-minute task produces one alert, not sixty; `recover` fires on the first success after failures; `ok` and `skipped` fire on every run with that status. Task-level messages are sent as the app, so the app's `notify.channels` allow-list applies, with the operator's grants; a channel the app has not declared and is not granted is logged and dropped. Workspace-level reports are ai-space's own and bypass it.

## Two-way later

A conversation with an agent from Feishu is built beside this service, with its own app, people and state ([messengers.md](messengers.md)). Nothing here is inbound, but three choices keep the door open for answering a notification where it arrived:

- Channel URLs already hold the bot token, which is what an inbound Telegram or Discord bot needs. Adding inbound means one long-poll or webhook per channel, not a new credential model.
- `providerId` on every delivery lets a later stage edit a sent message or thread a reply under it.
- The `agents` section of the app spec is the natural target for an inbound message: a channel gets a `route: my-app/assistant` and messages become chat turns. That stage is where the panel's chat route and this service meet.

What that will need that this design does not provide: per-sender identity and allow-lists, and message state (which user, which thread); messengers.md has both for its own chats. App-to-app events already exist on the scheduler side ([event triggers](scheduler.md#event-triggers)); an inbound chat message would become one of those events.

## Failure modes considered

| Situation | Behaviour |
| --- | --- |
| No channel configured | Recorded as `skipped`; the API succeeds; the app never errors because of notifications. |
| Bot token revoked | 401 from the provider is final; delivery `error` with the body; `GET /api/notify/channels` shows the last error; nothing retries forever. |
| Offline, or the provider cannot be reached | Tried again until the notification is an hour old, across a restart; then `error`. |
| Provider rate limits | Wait `retry_after`, resend; the app already returned. |
| App sends from a tight loop | Per-app cap, one suppression message, rest `skipped`. |
| Same alert every minute for an hour | `key` dedup; one message per window. |
| Message over the limit | Split by line, numbered parts. |
| Image too large or upload fails | Sent as text with a note that the image was dropped. |
| ai-space restarts with queued messages | Drained on start; anything older than one hour is marked `stale`. |
| App names a channel it is not allowed | 400 with the channel name; nothing sent. |
| Operator needs a channel for an app whose manifest cannot be edited | `SPACE_NOTIFY_<NAME>_APPS=<app>` opens it to that app; nothing else changes. |
| Malformed channel URL in `.env` | That channel is `error` at boot with a log line; others work. |

## Implementation

One file per concern in `src/space/notify/`, tests next to each:

| File | Holds |
| --- | --- |
| `types.ts` | The model: channel kinds, levels and their emoji, notification, delivery, `NotifySpec`. |
| `channels.ts` | `SPACE_NOTIFY_*` loading, the URL grammar per kind, per-kind limits (split size, minimum gap), the `_APPS` grants. |
| `render.ts` | Headline / body / url composition, per-channel escaping styles, line-based splitting with numbered parts. |
| `transports.ts` | One function per kind: request shape, signing (Feishu, DingTalk), photo upload, response and rate-limit interpretation. All go through an injected `fetch`. |
| `spec.ts` | The `notify:` manifest section and the request body validation. |
| `store.ts` | `notifications` and `deliveries` tables in `space.db` (bun:sqlite), 2000 per app. |
| `engine.ts` | `NotifyService`: accept, dedup, cap, one worker per channel, retries, stale handling, image parking. |
| `api.ts` | The routes; app identity from `SPACE_APP_TOKEN` (resolved by the storage service) or the operator token plus `app`. |
| `tasks.ts` | The scheduler hook that turns run results into messages. |
| `inbox.ts` | The inbox: notifications grouped into threads by `app` and `key`, read and done state (`inbox_state`), apps set to alerts only or off (`inbox_quiet`), the summary, what was sent from a thread (`inbox_replies`). |
| `turn.ts` | The words of a conversation's notification, shared by `src/space/develop/status.ts` and `src/space/conversations/notices.ts`. |
| `reply.ts` | A notification's reply target and actions, their checks and stored form, the `ReplyPort` a kind of target is handed to, an approval request as the thread shows it. The ports are `src/space/orders/inbox.ts` (a topic) and `src/space/agents/inbox-reply.ts` (a session), wired by the entry point. |

The scheduler exposes an `onFinish` callback and stores `tasks[].notify`; the storage service issues the per-app token (`app_tokens` table) and writes it into `space.env`; the entry point wires the three together and adds the `notify` subcommand. The shared skill lives in `skills/notify/SKILL.md`.

Migrating an app: delete its notify module, replace each call with the `POST /api/notify` request (or the CLI in a script), move its token and chat id lines from the app `.env` to `SPACE_NOTIFY_*` in the workspace `.env`, and drop its `escapeHtml` calls. Apps that kept a per-class kill switch (`NOTIFY_TRADES=0`) keep it in their own code; the channel-level switch is the operator's, not the app's.

## Open questions

- **Per-app token.** `SPACE_APP_TOKEN` in `space.env` identifies the caller without trusting the body, and other services (widgets, chat) will want it too. The shared `SPACE_API_TOKEN` plus a self-declared `app` is also accepted, for the CLI and for operators.
- **Markdown subset.** Plain text only in this version. If apps need bold and code spans in the body, the next step is a small markdown subset (`**bold**`, `` `code` ``, links) that the renderer converts per channel, still with no app-side escaping.
- **Channel config in YAML.** `.env` URLs are enough for a handful of channels. A workspace `notify.yaml` becomes worth it when channels need per-channel overrides (custom limits, a display name) that do not fit a URL query string.
