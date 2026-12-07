# Orders

The Orders window (口谕): orders given by voice from a client or typed here are sorted into topics, each topic one conversation of the built-in Director (`space/director`), who may delegate to team members.

## Sub-features

- orders-window: the dialog, list polled every 5 s while open, `src/web/Orders.tsx` (`Orders`)
- order-box: typed order with an optional pasted or attached picture; inside a topic it adds to that topic, `src/web/Orders.tsx` (`OrderBox`); `POST /api/orders` in `src/space/orders/api.ts`
- topics: list with state dot and mark (Working, Needs you, done, failed), Open / Archived filter, `src/web/Orders.tsx`; sorting in `src/space/orders/sort.ts`, state in `src/space/orders/service.ts`
- topic-detail: its orders (time, via, screenshot), the Director's conversation, the live turn with approvals and Stop, delegations, `src/web/Orders.tsx` (`TopicDetail`), `src/web/ChatWork.tsx` (`RunSteps`, `DelegationStep`)
- order-actions: Send again, Move to a new topic, Delete; topic Rename, Archive / Unarchive, Open in chat, `src/web/Orders.tsx`; routes `/api/orders/:id/resend|move`, `PATCH /api/orders/topics/:id`
- orders-settings: look-back days and where "needs you" is notified, `src/web/Orders.tsx` (`OrdersSettings`); `/api/orders/settings`
- team: members with title, summary, model, permission, switch; add a member, `src/web/Orders.tsx` (`TeamSection`); `src/space/team/api.ts` (`GET/PUT /api/team`)
- order-link: `#order=<id>` opens the window on that order's topic and scrolls to what waits, `src/web/panel-link.ts` (`parsePanelLink`)
- capture: the `space/order` capture target a client's spoken note posts to, `src/space/orders/api.ts` (capture handler), `src/space/bus/builtin.ts`

## How to get to it (user POV)

- Home or library: the Orders built-in tile (`builtin:orders`). In a browser it opens a new tab at `/?page=orders`.
- Links: `#orders` opens the window over the launcher; `#order=<id>` opens it on that order. A notification for a topic that needs you carries the order link.
- Command box: type "Orders" / "口谕" and Enter.
- Inside: Settings toggles the settings and Team panel; a topic row expands on click; Escape closes the window (not on its own page).

## Driving it with control-space

Run live against a fresh `up` (2026-12-07); every line works there:

```bash
bun .claude/skills/verify-space/control-space.ts doctor
bun .claude/skills/verify-space/control-space.ts lang en
bun .claude/skills/verify-space/control-space.ts goto '#orders'
bun .claude/skills/verify-space/control-space.ts wait-settle
bun .claude/skills/verify-space/control-space.ts snapshot --within 'role=dialog[name="Orders"]'
bun .claude/skills/verify-space/control-space.ts type 'role=textbox[name^="Give an order"]' 'Verification order: reply "noted" and do nothing else'   # typed, not sent
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Archived"]'      # "No archived topics."
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Open"]'
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Settings"]'     # settings and the Team
bun .claude/skills/verify-space/control-space.ts wait-settle                              # the Team loads after the click
# Team: add a member, then remove it through the native confirm() (no model involved)
bun .claude/skills/verify-space/control-space.ts click 'role=combobox[name="Add a member"]'
bun .claude/skills/verify-space/control-space.ts press ArrowDown                          # Space Assistant · space/assistant
bun .claude/skills/verify-space/control-space.ts press Enter
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Add to the team"]'
curl -s <url>/api/team                                                                    # members: director, engineer, assistant
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Remove"]'       # opens confirm("Remove Space Assistant from the team?")
bun .claude/skills/verify-space/control-space.ts dialog dismiss                           # the member stays
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Remove"]'
bun .claude/skills/verify-space/control-space.ts dialog accept                            # the member is gone from /api/team
bun .claude/skills/verify-space/control-space.ts screenshot --name orders-settings
bun .claude/skills/verify-space/control-space.ts goto '/?page=orders'
bun .claude/skills/verify-space/control-space.ts goto '#order=1'                          # fresh: "Unavailable: unknown order 1", a 404 in console
```

Needs a signed-in model runtime, which a fresh `up` never has; a sent order is a real sorting call and a Director turn, so send one only when the change needs it. This block was not run live (no runtime in the instance):

```bash
bun .claude/skills/verify-space/control-space.ts type 'role=textbox[name^="Give an order"]' 'Verification order: reply "noted" and do nothing else'
bun .claude/skills/verify-space/control-space.ts press Enter                              # sends
bun .claude/skills/verify-space/control-space.ts wait-settle --timeout 60                 # sorting can take up to 60 s
bun .claude/skills/verify-space/control-space.ts click 'role=button[name^="<topic title>"]'   # the row is a button[aria-expanded]; its name starts with the title
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Delete"]'       # confirm(); then dialog accept, and check the row is gone
bun .claude/skills/verify-space/control-space.ts dialog accept
```

- Window: `role=dialog[name="Orders"]` / "口谕". Always in the DOM; open means its `.overlay` lacks `.off`.
- Order box: the textarea has no label, but the placeholder names it in the accessibility tree: `role=textbox[name^="Give an order"]` ("Give an order… (paste a screenshot to send it along)" / "下一道口谕…（可粘贴截图一起发）"; inside a topic "Add to this topic…" / "补充到这个话题…"). CSS fallback `.orders-box:not(.inside) textarea`. Send: "Send" / "发送"; attach is `button "📎"` (`title` "Attach a screenshot" / "附上截图").
- Filters and marks: "Open" / "进行中", "Archived" / "已归档" (the shown one has class `on`, no `aria-pressed`), "Working" / "处理中", "Needs you" / "等你回复". A topic row is a `button[aria-expanded]` holding the title.
- Team: "Add a member" / "添加成员" is a `select` (click, ArrowDown, Enter), then "Add to the team" / "加入团队"; an added member's "Remove" / "移除" asks through `confirm()`. The built-in Director and Engineer have no Remove.
- Topic actions: "Open in chat" / "在对话中打开" (a link to `/?page=chat&agent=space/director&session=…`, new tab), "Rename" / "重命名", "Archive" / "归档", "Send again" / "重新发送", "Move to a new topic" / "移到新话题", "Delete" / "删除".
- Team: `section[aria-label="Team"]` / "团队"; "Add a member" / "添加成员".
- Network: `GET /api/orders` every 5 s (`?archived=1` for the archive), `POST /api/orders`, `GET /api/orders/<id>` for a link, `GET /api/team`.

## Gotchas

- A fresh `up` has no orders, topics or signed-in runtime: topic rows, topic actions, Delete, approvals and Needs you need the second block above. Team add and remove need none of that.
- A typed order is real: it is stored in `space.db`, sorted by a model call (tag `orders.topic`), and starts a Director turn on the Space's chat runtime. Archive or delete the topics a test made.
- Sorting can take up to 60 s; a failed or slow sort falls back to a new topic titled from the order's first words. Do not assert a topic title right after Send.
- Delete (an order) and Remove (a team member) ask through the browser's native `confirm()`: the click returns with the dialog's text, and nothing else reaches the page until `dialog accept` or `dialog dismiss`. Verify the row is gone (or still there) afterwards.
- The Director is read-only by default: anything else becomes an approval in the topic (Allow / Deny), and the topic shows Needs you. Under Full a warning shows at the top ("Full permission: …" / "完全权限：…").
- A topic going to Needs you sends one notification through the notify service (setting in Orders' Settings); a test can reach a real chat app.
- "Settings" is not ambiguous in practice: one floating window is open at a time (opening `#settings` closes Orders), and the home tile named Settings is a link, not a button.
- `#orders=<n>` is not a panel link (the parser refuses a value for `#orders`); use `#order=<id>`. The Electron client rewrites its own `#orders=<topic>` to `#orders` (`desktop/electron/src/shared/open.ts`).
- On `/?page=orders` Escape does nothing and ✕ goes to `/`.
- Changing a member's permission here or in the chat window's permission menu writes the same team row. A peer member runs on that peer with the permission set here (`docs/orders.md#trust`).
- Owner-only routes: with built-in sign-in a signed-out page cannot read them.
- Strings live under `orders.*` and `orders.team.*` in `src/web/messages.ts`, both `en` and `zh`. The Chinese name is 口谕, the Director 总管.
