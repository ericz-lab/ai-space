# Widgets

Apps' widget cards on a screen: block state cards, lists and embeds, with views, copy, actions and refresh, laid out in a stepless widget area that edit mode resizes, aligns and reorders.

## Sub-features

- widget-feed: `GET /api/widgets`, every `items` source fetched and cached server-side, blocks validated, `src/space/panel/widgets.ts`, `src/space/panel/blocks.ts`
- widget-card: head (icon, title link, peer, as-of), body, `src/web/Tiles.tsx` (`Widget`)
- block-card: hero plus rows, paging dots, trends, deltas, `src/web/widgets/WidgetBlocks.tsx`
- embed-card: the app's page in a sandboxed iframe via `/api/widgets/:app/:name/embed?theme=&lang=`, `src/web/Tiles.tsx`
- views-copy-actions: segmented views (kept per widget), copy buttons, write-back buttons and inputs, `src/web/widgets/widget-interact.ts`; `POST /api/widgets/:app/:name/action`
- refresh: the as-of time is a button on a local card, `POST /api/widgets/:app/:name/refresh`, `src/web/Tiles.tsx`; a failed local card has a Reload button beside its error that calls the same route (`WidgetError`)
- widget-area: stepless rows, frames `{w, h}`, one column below 700 px, `src/web/widgets/WidgetArea.tsx`, `src/web/widgets/widget-layout.ts`
- edit-layout: resize handles (width, row height, both), snapping, toolbar Align / Center / Split evenly / Reset, Undo for 8 s, unpin ✕, drag to reorder, `src/web/widgets/WidgetArea.tsx`; saved by `PUT /api/panel/layout` (`src/space/panel/layout.ts`)
- library-previews: every widget as a live preview in the library with a size menu and Add, `src/web/Library.tsx`
- widgets-switch: Settings → General → Widgets hides every card in this browser, `src/web/App.tsx` (`prefs.noWidget`)
- widget-preview: fixed-data local review page, `bun run preview:widgets` (`src/web/widgets/widget-preview.tsx`)

## How to get to it (user POV)

- Cards sit under the tiles on any screen they are pinned to (home is `#screen=1`). The library (`#library`, one screen left of home) shows every widget as a preview with Add.
- Edit mode: press and hold the page background for about half a second (550 ms, under 8 px of movement); "Done" / "完成", a click on the background, or Escape leaves it.
- Arrow keys on a focused resize handle move it 8 px (Shift: 1 px); Left / Right on a focused paging dot or views tab moves between pages or views.

## Driving it with control-space

A fresh `up` has no app, so no widget (`SPACE_DEFAULT_APPS=none`). Edit mode itself still works on the tiles. Run live (2026-12-07):

```bash
bun .claude/skills/verify-space/control-space.ts doctor
bun .claude/skills/verify-space/control-space.ts viewport 1440
bun .claude/skills/verify-space/control-space.ts goto '/classic#screen=1'
bun .claude/skills/verify-space/control-space.ts wait-settle
bun .claude/skills/verify-space/control-space.ts eval '[...document.querySelectorAll("[data-widget]")].filter(e => e.checkVisibility()).map(e => e.dataset.widget + " " + Math.round(e.getBoundingClientRect().width))'   # [] when fresh
bun .claude/skills/verify-space/control-space.ts hold '.launcher'              # a real 700 ms press on the background
bun .claude/skills/verify-space/control-space.ts eval '!!document.querySelector(".launcher.editing")'   # true: "Done", ✕ on every tile
bun .claude/skills/verify-space/control-space.ts press Escape                  # leaves edit mode
bun .claude/skills/verify-space/control-space.ts hold '.launcher' --ms 200     # too short: stays out of edit mode
```

One widget in the isolated instance, from the repository's own app template (`space app new`, a spec-1 app whose `latest` widget is an `items` card) registered the documented way (a directory under `apps/`, then a sync). Its service is not started (`SPACE_SUPERVISOR=operator` runs nothing), so the card is real but shows its error state, "Unavailable: Unable to connect…". `<run>` is the run folder `up` printed; give `--port` one nothing on this machine listens on (`lsof -nP -iTCP:<port> -sTCP:LISTEN` prints nothing), since the template's `refresh` task posts to it at once on the sync and every 30 min after while the instance runs (seen in `server.log`: "task demo/refresh: error: Unable to connect"; the failure also lands in the Inbox as one unread alert):

```bash
env -i PATH="$PATH" HOME="<run>/home" SPACE_HOME="<run>/space" bun src/index.ts app new demo --dir "<run>/space/apps/demo" --no-github --port <free port>
curl -s -X POST <url>/api/apps/sync                                           # synced: demo
bun .claude/skills/verify-space/control-space.ts goto /classic                      # reload: the open page does not refetch the widget list
bun .claude/skills/verify-space/control-space.ts goto '#library'
bun .claude/skills/verify-space/control-space.ts click 'role=tab[name^="Widgets"]'          # "Widgets 1"
bun .claude/skills/verify-space/control-space.ts click 'text=Add to a screen'
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Add"]'            # pins demo/latest to Home
bun .claude/skills/verify-space/control-space.ts goto '#screen=1'
bun .claude/skills/verify-space/control-space.ts hold '.launcher'
bun .claude/skills/verify-space/control-space.ts snapshot                    # toolbar "Widget layout", ✕, "952 × 300", separators, the corner button
for i in $(seq 40); do bun .claude/skills/verify-space/control-space.ts press Tab | grep -q 'Width: drag' && break; done   # Tab until the width handle has focus
bun .claude/skills/verify-space/control-space.ts press ArrowLeft             # 8 px narrower: "944 × 300"
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Split evenly"]'   # back to full width; "↶ Undo" appears
bun .claude/skills/verify-space/control-space.ts click 'text=Undo'                          # "944 × 300" again
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Reset"]'          # asks in the page
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Cancel"]'
bun .claude/skills/verify-space/control-space.ts press Escape
bun .claude/skills/verify-space/control-space.ts viewport 375
bun .claude/skills/verify-space/control-space.ts theme dark
bun .claude/skills/verify-space/control-space.ts screenshot --name widgets-dark-375
```

Needs a live widget (an app whose service answers its `source`; not in this instance), not run live: `click '[data-widget="<app>/<name>"] .widget-refresh'` (the as-of button exists only on a card that loaded), `click '[data-widget="<app>/<name>"] [role=tab][data-view="<view id>"]'` (a payload with views), paging dots, copy and action buttons.

- Card: `[data-widget="<app>/<name>"]` (a peer's: `<peer>/<app>/<name>`); classes `has-blocks`, `stale`, `framed`.
- Refresh: the as-of button's `aria-label` ends in "Refresh now" / "立即刷新". Views: `role=tablist[name="Views"]` / "视图", tabs carry `data-view` and `aria-selected`. Paging: `role=group[name="Pages"]` / "分页" holding dots named "Page 1 of 3" / "第 1 页，共 3 页", `aria-current="page"` on the shown one.
- Edit mode: `.widgets.editing`; toolbar `role=toolbar[name="Widget layout"]` / "小组件布局" with "Align" / "对齐", "Center" / "居中" (`aria-pressed`), "Split evenly" / "平分", "Reset" / "重置" (asks in the page), "Undo" / "撤销".
- Handles: `role=separator` named by `widget.resizeWidth` / `widget.resizeHeight` (long hint strings; use `.wl-x`, `.wl-y`, `.wl-xy` or `aria-valuenow`), and the corner `role=button` (`widget.resizeBoth`). Unpin: `aria-label` "Remove from this screen (stays in the library)" / "从此屏幕移除（资源库中保留）".
- Network: `GET /api/widgets`, `PUT /api/panel/layout` with `frames`, `sizes`, `widgetAlign` or `screens`.

## Gotchas

- Layout is stored on the Space (`panel_kv` in `space.db`), not in the browser: a resize, Split, Reset or unpin in a test changes the real panel everywhere. Undo within 8 s, or read `GET /api/panel/layout` first and put it back.
- Edit mode is a real long press: `hold` on a point of the background. The press must land on the background: tiles, widgets, buttons, links, inputs and overlays are excluded (`App.tsx`, `blank`). At 1440 the centre of `.launcher` is background. At 375 `hold` is a touch, and Chrome's touch adjustment moves it onto the nearest tile (seen: the Settings tile, which then opened a tab), so enter edit mode at 1440; below 700 px it shows no toolbar or handles anyway.
- A click on a resize handle does not focus it; reach it with Tab (or drag it, which control-space cannot do yet). An arrow-key resize shows no Undo; the toolbar's Split evenly, Align and Reset do.
- With one card, Split evenly changes nothing (and shows no Undo) unless its width was changed first.
- Below 700 px the area is one column: frames are kept but not applied, and edit mode shows no toolbar or handles. Test resizing at 1440.
- In edit mode and in library previews the views, copy, action and refresh controls are drawn but do nothing; a peer's card has no write-back controls.
- Values flash on change and charts grow in, except under reduced motion; screenshot after `wait-settle`.
- Embed cards are iframes with `sandbox="allow-scripts"`, theme and language passed in the URL: switching `theme` or `lang` reloads them.
- Settings → General → Widgets off (`panel-prefs` in localStorage, `noWidget`) hides every card, previews included. Views are kept in `panel-widget-views`.
- Widgets removed the old way (`hiddenWidgets`) stay out of `/api/widgets`; Settings → General offers to show them again.
- Electron (`data-panel-host="desktop"`): all screens are mounted side by side in one scroller (`Pager.tsx`), so `[data-widget]` can match cards on screens not in front; scope to the page in front. Edit mode turns the sideways swipe off.
- The iPhone and Android clients port `widget-layout.ts` and `widget-interact.ts`; a rule change there needs the ports too (`WidgetLayout.swift`, `WidgetInteract.swift`).
- Strings: `widget.*`, `layout.*`, `screens.*` in `src/web/messages.ts`, both languages.
