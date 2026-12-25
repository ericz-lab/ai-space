# Chat

The floating agent chat over the launcher (and as its own page): pick an agent, model and permission, send text and pictures, follow, steer, stop and approve a turn that runs on the server.

## Sub-features

- chat-window: the floating dialog, always mounted and hidden when closed, `src/web/Chat.tsx` (`Chat`)
- chat-page: the chat alone in a tab, `/classic?page=chat&agent=<id>&session=<sid>`, `src/web/panel-link.ts` (`chatHref`, `pageAgent`, `pageSession`)
- chat-link: `#chat=<app>/<agent>&text=…` puts a draft in the field and never sends it, `src/web/panel-link.ts` (`parsePanelLink`, `linkedAgent`, `withDraft`)
- composer: textarea, Enter sends, Shift+Enter breaks the line, IME-safe, `src/web/chat-steps.ts` (`submitsChat`)
- pictures: paper clip, paste or drop, at most 4, `src/web/chat-images.ts` (`readChatImages`)
- model-menu: runtime and tier per agent (`agent.modelOptions`), or the older model menu, `src/web/Chat.tsx`; the choice is captured per queued turn, `src/web/chat-request.ts` (`queuedChatTurn`)
- permission-menu: ask before changes / edit files / all permissions; for a team member it shows and writes the team's setting, `src/web/chat-request.ts` (`chatPermOfTeam`)
- machine-menu: shown only when the agent exists on more than one machine, `src/web/agent-groups.ts` (`preferredMachine`, `rememberMachine`)
- sessions: Recent sessions in the side list, History button, New conversation, `src/web/Chat.tsx`; server `src/space/agents/sessions.ts`
- background-runs: a turn is a server run; reload re-attaches and follows it, `src/space/agents/runs.ts`, `src/web/run-follow.ts`
- steer-and-stop: a message sent mid-turn goes into the turn where the runtime allows; Stop ends the run, `POST /api/agents/:app/:agent/runs/:id/steer|stop` in `src/space/agents/api.ts`
- approvals: Allow / Deny and question cards in the reply, `src/web/ChatWork.tsx` (`ApprovalStep`, `QuestionStep`)
- chat-cards: an app CLI's `::space-card` lines as cards with Undo, `src/web/ChatCards.tsx`, `src/space/agents/cards.ts`

## How to get to it (user POV)

- Home screen: click an agent tile; or type a sentence in the command box and press Enter on "Ask Space Assistant" (Cmd/Ctrl+Enter always asks), which sends it as the first message of a new conversation.
- Library (one screen left of home): click an agent tile.
- Links: `#chat` (the agent shown last), `#chat=space/assistant&text=hello` (draft only). Page: `/classic?page=chat&agent=space/assistant`.
- In the header: "Open in a new tab" moves the conversation to `/classic?page=chat&agent=…&session=…` (new browser tab).
- Escape closes the window (or the History list first). The window has no keyboard shortcut of its own; Cmd/Ctrl+K focuses the home command box only while no window floats.

## Driving it with control-space

Run live against a fresh `up` (2026-12-07); every line works there:

```bash
bun .claude/skills/verify-space/control-space.ts doctor
bun .claude/skills/verify-space/control-space.ts lang en
bun .claude/skills/verify-space/control-space.ts goto '/classic#chat=space/assistant&text=Reply with the single word pong'   # a draft, never sent
bun .claude/skills/verify-space/control-space.ts wait-settle
bun .claude/skills/verify-space/control-space.ts snapshot --within 'role=dialog[name="Space Assistant"]'   # textbox "Message" [value=the draft], Send enabled
bun .claude/skills/verify-space/control-space.ts click 'aside.chat textarea[aria-label="Message"]'
bun .claude/skills/verify-space/control-space.ts screenshot --name chat-draft
bun .claude/skills/verify-space/control-space.ts press Escape                  # closes the window; the aside stays in the DOM
bun .claude/skills/verify-space/control-space.ts eval '[...document.querySelectorAll("aside.chat")].map(a => a.checkVisibility())'   # [false]
bun .claude/skills/verify-space/control-space.ts goto '/classic?page=chat&agent=space/assistant'
bun .claude/skills/verify-space/control-space.ts network-log --failed
```

Needs a signed-in model runtime, which a fresh `up` never has (every tier shows "not signed in"); a send is a real model call, so run it only when the reply is what is under test. This block was not run live (no runtime in the instance):

```bash
bun .claude/skills/verify-space/control-space.ts goto '#chat=space/assistant&text=Reply with the single word pong'
bun .claude/skills/verify-space/control-space.ts click 'aside.chat textarea[aria-label="Message"]'
bun .claude/skills/verify-space/control-space.ts press Enter                   # sends
bun .claude/skills/verify-space/control-space.ts wait-settle --timeout 120     # the reply's event stream does not hold a settle back
bun .claude/skills/verify-space/control-space.ts eval '[...document.querySelectorAll("aside.chat .msg.ai")].pop()?.innerText'
```

- Window: `aside.chat` with `role=dialog`, named after the agent's title. It is in the DOM even when closed; open means its parent `.overlay` lacks `.off`.
- Field: `aria-label` `chat.inputLabel` = "Message" / "消息". Send: `role=button[name="Send"]` / "发送" (disabled while the field is empty). Attach: "Add images" / "添加图片".
- Header buttons: "Stop" / "停止" (only while busy, `aria-busy` while stopping), "History" / "历史" (`aria-pressed`), "New conversation" / "新对话", "Open in a new tab" / "在新标签页打开" (a link). The close button is the window shell's (`button.win-close.win-x`, top right): `role=button[name="Close"]` (`关闭`), or press Escape. The header buttons are `.icon-btn` with SVG glyphs.
- Menus: `select[aria-label]` with "Runtime and model tier (full context)" / "运行时与模型级别（完整上下文）", or "Model (next message)" / "模型（下一条消息生效）"; "Permission" / "权限"; "The machine the agent runs on" / "智能体所在的机器".
- Messages: `.msg.user`, `.msg.ai` (class names: `<div className={`msg ${m.role}`}>` in Chat.tsx; messages have no role or label); a streaming reply's text block has `.md.live`; approvals show buttons "Allow" / "允许" and "Deny" / "拒绝". In a fresh instance there are none: "No past sessions".
- Network: `POST /api/agents/<app>/<agent>/chat` answers `x-run-id`; events stream from `…/runs/<id>/events`; one `GET /api/agents/watch` stays open.

## Gotchas

- A fresh `up` cannot show a reply: its temporary HOME has no runtime credentials, so the menus list every tier "(not signed in)". The send block above is the prerequisite part; without it, report the reply as not verified.
- `lang` and `theme` reload the page, which closes the chat: reopen it with the `#chat=` link afterwards.
- Every send is a real turn on a real runtime (tokens, and with a write tier, real edits in the agent's directory). Use a harmless prompt and the read-only tier ("ask before changes").
- A chat link never sends: the text is appended to whatever the field already holds (blank line between). Assert the field's value, then press Enter yourself.
- New conversation, or picking a past session, stops the running turn of the conversation you leave. A turn started elsewhere (an order's) is only detached from.
- Switching runtime starts a new conversation; the model menu is disabled while a turn runs.
- Persisted in localStorage: `chat-model`, `chat-perm`, `chat-base-model:<agent id>`, the per-agent machine (`agent-groups.ts`). Clear them or set them back after a test. Sessions (last 10 per agent) and runs (last 200) live in `space.db`.
- For a team member (Director, Engineer, added members) the permission menu writes `PUT /api/team`: changing it in a test changes the team. Full shows a warning under the menu.
- On a `/classic?page=chat` tab Escape does nothing and "Open in a new tab" is not shown; Close goes to `/classic`. "Open in a new tab" itself opens a new browser tab the driver does not follow: `goto` the `/classic?page=chat…` address instead.
- A stale agent (its machine offline) disables the field and shows a note; a peer agent's model and runtime come from that machine.
- Electron: the same `Chat.tsx` runs in the panel (`aispace-ui://space-<id>/`) and in Quick Chat (`/_desktop/quick-chat.html`, phone tabs hidden). The client's Space menu takes Mod+K for Quick Chat. A `/classic?page=chat` link becomes a chat tab of the client, not a browser tab.
- Every visible string goes through `t()`; a new key goes into both `en` and `zh` in `src/web/messages.ts` (`zh` is typed `Record<Key, string>`, so a missing one fails typecheck). The iPhone and Android clients draw their own chat; a behaviour change here may need them too (`docs/dev/web-chat-parity.md`).
