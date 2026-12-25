# Orders

The Orders window (口谕): an agent command desk. Orders given by voice from a client or typed here are sorted into topics; each topic is one conversation of its lead (the built-in Director `space/director`, or a team member), who may delegate. Views: Topics (话题), Board (调度台), Scheduled (定时). Design: docs/orders.md#the-command-desk-page-as-built.

## Sub-features

- orders-window: the dialog, the three views, keys and the shortcut sheet, `src/web/orders/Orders.tsx` (`Orders`, `ShortcutSheet`); list polled every 5 s while open
- list: views, New order, search, topics grouped needs you / working / ended (today, earlier), unread, nested delegations, Open / Archived, `src/web/orders/OrdersList.tsx`; rules in `src/web/orders-rules.ts`; sorting in `src/space/orders/sort.ts`
- composer: attach, To / Mode / Model / Effort / Permission pills, `/` and `@` menus, steer and queue, queued chips, drafts, `src/web/orders/OrdersComposer.tsx`; `POST /api/orders`, `PATCH /api/orders/topics/:id`, `POST /api/orders/:id/now`, `PUT /api/team`
- topic: title bar (glyph, state, lead, plan, elapsed), conversation (never blank), live turn and Stop, Jump to latest, `src/web/orders/OrdersConversation.tsx` (`TopicCentre`); the New order hero (`NewCentre`)
- rail: folding cards Agents / Orders / Topic, order and topic actions, `src/web/orders/OrdersRail.tsx`; routes `/api/orders/:id/resend|move`, `DELETE /api/orders/:id`, `PATCH /api/orders/topics/:id`
- board: team strip, Needs you / Working / Done (24 h) cards, Stop, `src/web/orders/OrdersBoard.tsx`
- scheduled: propose, form, list, `src/web/orders/OrdersSchedules.tsx`, `src/web/orders/orders-schedule.ts`; `/api/orders/schedules*` in `src/space/orders/api.ts`
- orders-settings and team: `src/web/orders/Orders.tsx` (`OrdersSettings`, `TeamSection`); `/api/orders/settings`, `GET/PUT /api/team`
- order-link: `#order=<id>` opens the window on that order's topic, `src/web/panel-link.ts`
- goal: a topic's goal band, the Goal pill (New order adds the fields; in a topic it opens the band's form), a round drawn as the goal check, `src/web/orders/OrdersGoal.tsx`; `PUT|DELETE /api/orders/topics/:id/goal`, `goal` on `POST /api/orders` (docs/orders.md#goals). Tables `order_goals` (`topic_id`, `text`, `done_when`, `max_rounds`, `rounds`, `status`) and `order_goal_checks` (`goal_id`, `topic_id`, `round`, `at`, `verdict` met|not-met|error, `reason`) for seeding; a fresh `up` runs the real check on Save, which fails "Not logged in" and leaves the topic needs you
- capture: the `space/order` capture target, `src/space/orders/api.ts`, `src/space/bus/builtin.ts`

## How to get to it (user POV)

- Home or library: the Orders built-in tile (`builtin:orders`). In a browser it opens a new tab at `/classic?page=orders`.
- Links: `#orders` opens the window over the launcher; `#order=<id>` opens it on that order.
- Command box: type "Orders" / "口谕" and Enter.
- With no topics the window opens on New order (the hero).

## Seeding data (no runtime needed)

A fresh `up` has no topics and no signed-in runtime. To see the list, board and rail, add a member through the real route and insert rows with `bun:sqlite` into `<run folder>/space/data/space.db` (the run folder is printed by `up`). Tables: `order_topics` (`title, session_id, created_at, last_active_at` in ms, `state` working|needs-you|done|failed, `summary`, `agent` for a member lead, `mode`, `effort`), `orders` (`client_id` unique, `topic_id, text, via, created_at, run_id, routed_by, queued`), `delegations` (`from_agent, from_session` = the topic's `session_id`, `to_agent, to_role, to_title, run_id, state` running|waiting|done…, `permission, created_at, ended_at`), `delegation_notes` (`delegation_id, seq, at, kind` brief|result, `text`), `order_schedules` (`title, text, to_role, schedule` JSON, `"into"`, `enabled, next_at, last_at, last_order_id`). The page reads them on its next poll. Seeded sessions and runs do not exist on disk, so the console shows 404s for `/api/agents/.../sessions/<id>` and `/runs/<id>`; the centre then shows the orders and the summary with "The full conversation is not available on this machine".

```bash
curl -s -X PUT <url>/api/team -H 'content-type: application/json' \
  -d '{"members":[{"role":"researcher","agent":"space/assistant","title":"Researcher","i18n":{"zh":{"title":"研究员"}},"summary":"Researches"},{"role":"engineer","permission":"full"}]}'
```

## Driving it with control-space

Run live against a fresh `up` (2026-12-08), one command at a time; every line works there:

```bash
bun .claude/skills/verify-space/control-space.ts viewport 1440 900
bun .claude/skills/verify-space/control-space.ts lang en              # lang reloads the panel: open the window again after it
bun .claude/skills/verify-space/control-space.ts goto '/classic#orders'
bun .claude/skills/verify-space/control-space.ts wait-settle            # no topics: the hero, "What should get done?"
bun .claude/skills/verify-space/control-space.ts type 'role=textbox[name="New order"]' '/'      # the command menu (.orders-slash)
bun .claude/skills/verify-space/control-space.ts press Backspace
bun .claude/skills/verify-space/control-space.ts type 'role=textbox[name="New order"]' '@'      # the members
bun .claude/skills/verify-space/control-space.ts press Backspace
bun .claude/skills/verify-space/control-space.ts click '.orders-pill-mode .orders-pill'          # also -to, -model, -effort, -perm
bun .claude/skills/verify-space/control-space.ts press Escape                                    # closes the menu, focus back on the pill
bun .claude/skills/verify-space/control-space.ts click 'role=tab[name="Board"]'
bun .claude/skills/verify-space/control-space.ts click 'role=tab[name="Scheduled"]'
bun .claude/skills/verify-space/control-space.ts click 'text=Set it up by hand'                  # the form
bun .claude/skills/verify-space/control-space.ts click 'role=tab[name="Topics"]'
bun .claude/skills/verify-space/control-space.ts press '?'                                       # the keys sheet, role=dialog "Keyboard shortcuts"
bun .claude/skills/verify-space/control-space.ts press Escape
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Settings"]'
bun .claude/skills/verify-space/control-space.ts wait-settle                                     # the Team loads after the click
bun .claude/skills/verify-space/control-space.ts click 'role=combobox[name="Add a member"]'
bun .claude/skills/verify-space/control-space.ts press ArrowDown
bun .claude/skills/verify-space/control-space.ts press Enter
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Add to the team"]'
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Remove"]'              # arms: the label becomes "Remove?" for 3 s
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Remove?"]'             # removes; check /api/team
```

With seeded topics (above): `click 'text=<title words>'` opens a topic row (its accessible name starts with the state, e.g. "Needs you Q4 budget…", so prefer `text=`); on a 375 px viewport the list, centre and rail are separate panes: `role=button[name="Back"]` returns, `.orders-rail-btn` opens the rail. Delete in the rail or a schedule row, and Stop on a board card, act on a second click ("Delete?" / "确认删除？", "Stop?" / "确认停止？").

A sent order needs a signed-in runtime (never in a fresh `up`) and is a real sorting call and lead turn; this was not run live:

```bash
bun .claude/skills/verify-space/control-space.ts type 'role=textbox[name="New order"]' 'Verification order: reply "noted" and do nothing else'
bun .claude/skills/verify-space/control-space.ts press Enter
bun .claude/skills/verify-space/control-space.ts wait-settle --timeout 60
```

## Handles

- Window: `role=dialog[name="Orders"]` / "口谕". Views: `role=tab` "Topics" / "话题", "Board" / "调度台", "Scheduled" / "定时". New order: `role=button[name="New order"]` / "新口谕" (`.orders-new`). Search: `role=searchbox[name="Search topics"]` / "搜索话题".
- Composer: `role=textbox[name="New order"]` / "新口谕"; inside a topic the label is the follow-up label. Pills: `.orders-pill-to|mode|model|effort|perm .orders-pill`, each a button named "<Pill>: <value>" (e.g. "Model: Default model" / "模型: 默认模型") with `aria-haspopup="listbox"`; the open menu is `.orders-menu[role=listbox]`, options `role=option`, digits 1–9 pick. Send: "Send" / "发送"; attach "Attach a screenshot" / "附上截图". While a turn runs: `.orders-queue-btn` "Queue", `.orders-stop` on an empty box, queued chips `.orders-queued` with "Send now" / "立即发送".
- Rows: `.orders-topic` (classes: state, `on`, `unread`), groups `.orders-group-head` ("Needs you", "Working", "Today", "Earlier"). Glyphs: `.orders-glyph.working|needs|done|failed|idle` (role img, named by state).
- Rail cards: `.orders-rail-card` headed "Agents" / "执行者", "Orders" / "口谕记录", "Topic" / "话题"; folding is remembered in `localStorage` `orders-rail-folded`.
- Board: `.orders-member-chip`, `.orders-column.needs|working|done`, cards `.orders-work`, Stop `.orders-work-stop`.
- Scheduled: `.orders-sched-say` input, "Set it up by hand" / "手动设置", rows `.orders-sched-row` (`.off` when disabled), the switch `role=switch[name="<title> runs"]` / "启用「<title>」".
- Unread: `localStorage` `orders-seen`.
- Network: `GET /api/orders` every 5 s (`?archived=1`), `GET /api/team`, `GET /api/agents`, `GET /api/orders/schedules`, `POST /api/orders`, `PATCH /api/orders/topics/:id`, `PUT /api/team`.

## Gotchas

- `lang` and `theme` reload the panel and close the window: `goto '#orders'` again after them.
- The schedule switch is the panel's one switch (`input.switch.orders-sched-switch`, `role=switch`): `click` on `role=switch[name="… runs"]` works.
- A typed order is real: stored, sorted by a model call (tag `orders.topic`), and a lead turn on the Space's runtime. Archive or delete what a test made.
- No native `confirm()` is left: Delete, Remove and Stop arm on the first click and act on a second within 3 s.
- Escape closes, in turn: an open pill menu, the keys sheet, the rail over the centre, the phone's pane back to the list, then the window. On `/classic?page=orders` it never closes the window.
- A topic row's accessible name starts with its state ("Needs you", "等你回复"), so `role=button[name^="<title>"]` misses: use `text=`.
- `#orders=<n>` is not a panel link; use `#order=<id>`.
- Changing Permission in the composer writes the member's team row (the same as Settings → Team and the chat's permission menu).
- Strings live under `orders.*` in `src/web/messages.ts`, both `en` and `zh`. 口谕, 总管, 调度台, 定时, 插话, 排队, 计划模式, 等你.
