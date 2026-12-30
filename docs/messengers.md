# Messengers: talk to an agent from a chat app

A person writes to a bot in Feishu, an agent in the Space reads it, and its answer comes back in the same chat. [notify.md](notify.md) is the other direction only: notices the Space sends out. Feishu is the one platform built; the part that knows Feishu sits behind a small interface (`Messenger`), so that another can follow.

## Connection

ai-space opens a WebSocket to Feishu (its "long connection" event mode) and events arrive on it. Nothing has to reach the Space from outside: no public address, tunnel or relay. Feishu checks the app's own credentials when the connection is made, so events carry no signature of their own.

The app is one the user creates in the Feishu console ([steps](#setting-it-up)). Its id and secret are `SPACE_FEISHU_APP_ID` and `SPACE_FEISHU_APP_SECRET` in the workspace's `.env`, set on the page or with `space messenger connect`; the secret is never shown again. `SPACE_FEISHU_API` and `SPACE_FEISHU_ACCOUNTS` change the addresses, for a stand-in in tests.

## Who is heard

Only a person the owner has bound, by the id Feishu gives them for this app (`open_id`), in a direct chat with the bot. Anyone else, every group, and other bots are ignored: no answer, no typing sign, no "you are not allowed". The page shows how many messages were ignored and why, never their text.

Binding, by the owner:

- **With a code.** The page or `space messenger bind NAME` shows a code, good once and for 10 minutes. The person sends it to the bot, and the sender's `open_id` is bound under that name. A wrong code is ignored like any stranger's message; after 20 wrong tries by anyone every open code ends.
- **By id**, when it is known: `space messenger bind NAME --id ou_…`.

A person has a name, the agent they talk to (the Assistant, unless changed; never one that takes no work from others, such as the Developer or the Director), and a switch for approvals, off at first. Removing a person ends it at once: their waiting messages are dropped and a turn of theirs that runs is stopped.

## One chat, one conversation

A person's chat is one ai-space conversation, seen in the panel like any other, until they send `/new`, which starts the next one. `/stop` stops the turn that runs, `/help` lists these. Text and rich-text messages are read; for a picture, a file or a voice message the person is told that only text works.

Feishu wants an acknowledgement within 3 seconds and sends an event again without one. So a message is stored first, acknowledged, and worked on after. Its `message_id` is the key: the same message sent again is acknowledged and starts nothing. What waits when the Server stops is taken up when it is back; a turn the stop cut off is reported to the person.

While a turn started from the chat runs, a next message is added to it where the runtime can take one, and waits for the end otherwise. It is never put into a turn the owner started in the panel. At most 20 messages a minute are taken from a person, and 20 may wait; beyond that they are told so once.

The answer is the turn's final text. When a message was added as the agent finished, there are two, each sent as it is given. One that cannot be sent (no access token, no network, Feishu failing) is kept in `space.db` and tried again when the connection is back and at growing intervals (1 to 30 minutes), also after a restart, for a day. Feishu knows a message it was sent twice for an hour only: an answer that may have arrived already is not tried again after 55 minutes. What is given up is logged and stays in the conversation. Words about the chat itself (a request to approve, "stopped") are not kept. Long ones are split. What the owner writes in the same conversation from the panel, and its answers, stay in the panel.

## What it may do

A bound person is not the owner:

- A turn runs at the level set for that agent ([permissions.md](permissions.md)), read at every turn, but **never above "ask first"**: with `edit` or `full` set, a turn from a chat still asks. `plan` stays `plan`. What "ask first" lets pass unasked in the panel passes here too: reading, and the tools an app's manifest allows its agent.
- The message is given to the agent under a line that says who it is from and that this is not the owner, with the characters that do not show removed and lines that imitate that line escaped, as issue intake does ([orders.md](orders.md#issues)).
- The turn has no run token: the `space` commands a turn may otherwise use unasked are asked about like any other, and it starts no conversations of other agents.
- A bound person can still have the agent read and tell what the agent can read, which is this machine's files as far as "ask first" lets them be read unasked. Bind only people who may know that. The app's own secret is taken out of answers; nothing else is.

When the agent asks for something:

| | Approvals off (default) | Approvals on |
|---|---|---|
| The runtime's own question to run a command, edit a file… | the person is told it waits for the owner | the person can answer `ok <code>` or `no <code>`: this once, or no |
| ai-space's own questions (work on another machine, make an app…) | the same | the same: only the owner, in ai-space |
| One open question of the agent's | the next message is the answer | the same |

"For this session" and "always" are not offered in the chat, since they widen what later turns may do; the owner has them in the panel. The code names one request, so a late "ok" cannot allow the next. The owner sees all of it in the inbox as for every waiting conversation ([notify.md](notify.md#the-inbox)).

One thing follows from using the same conversation: an "allow for this session" the owner gives in the panel holds for later turns of that conversation, the chat's too. `/new` starts without it.

## Managing it

For the Space's manager only, and read-only over remote access, as for [hooks](hooks.md#managing-hooks).

| Command | Does | Route |
|---|---|---|
| `space messenger ls` | connection, people, ignored messages | `GET /api/messengers` |
| `space messenger connect feishu` | asks for the app's id and secret and connects | `POST /api/messengers/feishu` |
| `space messenger disconnect feishu` | ends the connection and removes both | `DELETE /api/messengers/feishu` |
| `space messenger bind NAME [--id ID] [--agent A]` | a code to send to the bot, or binds an id | `POST /api/messengers/feishu/people` |
| `space messenger set NAME [--agent A] [--approve on\|off]` | changes a person | `PATCH /api/messengers/feishu/people/:name` |
| `space messenger unbind NAME` | removes a person | `DELETE /api/messengers/feishu/people/:name` |

The page is Settings › Chat apps.

## Setting it up

From Feishu's documents as of 2026-12-29; the console may word things differently.

1. Open <https://open.feishu.cn/app> and create a self-built app (企业自建应用).
2. 凭证与基础信息: copy the App ID (`cli_…`) and the App Secret into Settings › Chat apps, and wait for "Connected". Do this first: step 5 is only saved while a connection is there.
3. 添加应用能力: add 机器人 (bot).
4. 开发配置 › 权限管理 › 开通权限: `im:message.p2p_msg:readonly` (read direct messages to the bot) and `im:message:send_as_bot` (send as the bot).
5. 事件与回调 › 事件配置: choose 使用长连接接收事件 and save, then add the event 接收消息 v2.0 (`im.message.receive_v1`).
6. 应用发布 › 版本管理与发布: create a version whose 可用范围 includes the people who will use it, and have the organization's administrator approve it.
7. In ai-space, bind yourself: take the code from the page and send it to the bot in Feishu.

## Files

```
src/space/messengers/
├── types.ts           the Messenger interface, and the shapes the API answers
├── store.ts           people and messages
├── service.ts         who is heard, turns, answers, approvals: nothing of a platform
├── text.ts            the line above a message, commands, splitting an answer
├── settings.ts        the app's id and secret in the workspace's .env
├── api.ts             /api/messengers
├── feishu.ts          Feishu behind the interface: events in, messages out
├── feishu-frame.ts    the frames of the long connection
├── feishu-socket.ts   the long connection: connect, ping, acknowledge, reconnect
└── testing-feishu.ts  a stand-in Feishu for the tests
```

## Verified, and not

As of 2026-12-29, on macOS. **No real Feishu app was used**: everything about Feishu comes from its documents and the source of its SDK, and was tried against a stand-in (`testing-feishu.ts`) written from the same reading.

Verified by tests (`src/space/messengers/*.test.ts`), over the real chat route, stores and permissions with a stand-in runtime: strangers, groups, other bots and another organization ignored without an answer; codes used once, over after 10 minutes, ended by 20 wrong tries; a repeated event, also after a restart; the limits; the level never above "ask first"; approvals off, on, by a wrong code, by another person, and taken away; ai-space's own question never put to the chat; `/new`, `/stop`, adding to a running turn; a restart with a message waiting and a turn cut off; removing a person mid-turn; the frames, split events, reconnecting, a refused secret, rate limits and an expired token. By hand on an isolated Server with the stand-in: connecting with a wrong and a right secret, a code, a message, a lost connection, approvals and removal on the page, in English and Chinese, light and dark, at 1440 and 375 wide (not in every combination).

Not verified:

- Feishu itself: the connection, the console's steps and wording, the permissions a real app needs, how the answers' Markdown looks, and whether the message route takes the token of the current token address.
- An answer from a real model through the chat.
- Lark (`SPACE_FEISHU_API=https://open.larksuite.com`, and its accounts address).
- A connection held for days.
