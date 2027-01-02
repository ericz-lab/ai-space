# Dashboards, components and made widgets

A dashboard is a page of cards in the shell ([unified-shell.md](unified-shell.md)): widgets, whole apps, components, conversations and links to other dashboards. A component is a small interactive page an agent makes; a [made widget](#made-widgets) is a card of plain data it makes, which a phone can also show on its Home Screen. Code: `src/space/dashboards/`, `src/space/components/`, `src/space/made-widgets/`, `src/cli/dashboard.ts`, `src/cli/component.ts`, `src/cli/widget.ts`, `src/web/shell/`.

## The first dashboards

The first read makes them from the panel's screens, which stay as they are:

- **Home** holds the home screen's widgets, or the first six widgets when it has none.
- Every other screen becomes a dashboard with its widgets, and its apps as icons.
- **The rail** of a new Space starts with the App Store. A Space counts as new while it has no screens, no app (a connected Space's included), no conversation and no order. The Director and the Engineer are there and work all the same ([orders.md](orders.md#built-in-members)); All lists them, and the person can pin them.
- The rail of a Space that was in use before it had dashboards starts with Home, the Director, the Engineer, then the home screen's first apps, ten entries in all.
- An app that is installed later, by the person or an agent, joins the rail's end.

### A new Space's Home

It begins without a card and is not in the rail; All lists it.

- An app that is installed puts its first widget there, at the widget's own size, one card an app and six at most. An app that gets its first widget in a later version does so then.
- With its first card Home goes to the top of the rail, once: taken off after that, it stays off.
- The first change of its cards, by the person or by an agent for them, ends the filling for good, and so the cards are theirs: adding, removing, moving or resizing one. Its name and its layout do not count.

`dashboards.filling` holds how far that is: `waiting`, `filling`, or null for a Home the person arranged and in every Space that is not new. `fills` in the dashboard's view says it to the page.

The first dashboards are made once. A Space that has its dashboards keeps them, its rail and its order, whatever a later version would begin with.

Home cannot be deleted. Deleting a dashboard, a component or a made widget takes it off the rail and every dashboard.

## Cards

A dashboard is counted in columns of 264 px and rows of 132 px, 16 px apart. A card is `w` columns by `h` rows with its top left corner at `x`, `y`. A card without a place takes the first free one in the four columns, so an agent that only adds cards need not think of it. The list's order is the reading order.

`layout` says how the cards are laid out, for everyone who opens the dashboard:

- **`page`**, which every dashboard has until it is changed: four columns, 0 to 3, in a column of fixed width that only scrolls down. An icon (an app up to 1 by 1, or a link to a dashboard) takes half a column and one row, whatever size is saved, so eight stand in a row. A conversation is at least 1 by 1; a widget, a component and an app that runs are at least 1 by 2, the least a widget is drawn for at 100%. The most is 4 by 12.
- **`canvas`**: no edge. A place may be negative, a card is half a cell up to 8 by 12, and all go by quarters.

| Ref | Shows | Size when none is given |
| --- | --- | --- |
| `widget:<app>/<name>` | the panel's widget card, with its refresh and actions | the widget's own: `1x1` is 1 by 2, `2x2` is 2 by 4 |
| `app:<app>` | its icon at 1 by 1, the app itself when larger | 1 by 1 |
| `component:<id>` | the component | 2 by 2 |
| `conversation:<id>` | who answers, its title and its state | 1 by 1 |
| `dashboard:<id>` | a link | 1 by 1 |

A peer's app or widget has the peer's name in front (`app:david/todo`). A new card must exist; one already there stays when its app is away, and says so.

A change carries `base`, the `updatedAt` it was made on. If the dashboard changed since, the answer is 409 with the present one, and the page and the command make their change again on that. So a person and an agent never undo each other's cards.

A widget an agent made is `widget:space/made-<id>` ([made widgets](#made-widgets)). ai-space has one card of its own, the widget `space/work`: the tasks that wait for the person, on every machine ([work.md](work.md#the-reading)).

## The page

**The page.** It stands in the middle, 1104 px wide, and scrolls up and down. In a narrower window its four columns get narrower and the rows keep their height. Each card is as high up as the cards above it leave. Dragged, a card goes with the pointer, and the place it will take shows under it: over a card when it is before that one's middle, else under it. An icon goes in between the icons of a row, before or after a card one column wide, and what follows moves half a column over; in a full row the last icon goes on to where there is room. Pulled larger, an icon is the running app, and pulled small again it is an icon. Near the top or bottom edge the page scrolls on.

Cards saved on the canvas are brought into the columns when the page is drawn (`src/web/shell/page-rules.ts`): cards that fit beside each other but stand off the columns move over together; else each one outside goes, in reading order, where it comes highest, and all of them do when most are outside. Sizes and places are rounded to whole cells, an icon's place to half a column, and cards that stood right beside each other still do: so a widget after three icons starts at the half column where they end. Any other card starts at a whole one. Nothing of this is saved until the person moves, resizes or removes a card on the page, so until then the canvas is as it was.

**The canvas.** Chosen in Edit under Layout. Two fingers or the wheel move it, and so does dragging its empty ground; a pinch, or the wheel with ⌘ or Ctrl, zooms to the pointer, from 20% to 300%. The dashboard's head has − and +, and between them the zoom, which shows every card when pressed. A list inside a card scrolls first. Each browser keeps its own view of each dashboard; the first is as wide as the page.

**The cards.** A card is dragged to where it should be and pulled larger or smaller at its corner, at any time, and the cards it would cover move down. On the canvas it lands on a quarter of a cell and leaves room as it is. A widget larger than its own size is drawn larger, not only given more room.

<a id="where-a-card-opens"></a>**Where a card opens.** A click on a widget's title, on More or on a link in its body opens the app it leads to in the same window, at the link's own page, as the app's icon does, and Back returns; in a conversation the app opens beside it, in the right pane. A link to another site, a click with ⌘, Ctrl or Shift, and a link in the body to an app this page cannot frame open a tab as any link does; the title and More of such an app open its page here, which offers the tab (`src/web/shell/app-links.ts`).

**Edit** adds, removes, renames and deletes, changes the layout, and there a finger can move a card too, after holding it for a moment, and the keyboard: the arrow keys move a card (on the page up and down past the next one, and an icon by half a column), with Shift they resize it. Every change saves by itself.

**A phone** (below 520 px) shows the cards in one column, in their order, whatever the layout; moving one there changes the order only, and moving one on the page or the canvas gives it the turn its new place has.

**Whole apps.** Four run at once; the others show their icon with Open, and opening one lets go of the one opened longest ago. An installed app gets a session made for the frame ([app-packages.md](app-packages.md#in-a-frame)), so it runs there wherever the panel is https or one of this machine's own names. Any other app runs in a frame only on the page's own site, where its sign-in cookie reaches it; elsewhere its card opens it in a tab.

**Without a card** Home says what it is for and leads to the App Store and to a conversation that makes a card (its words are a draft, nothing is sent); Add is offered when there is something to choose from. Any other dashboard only offers Add. The Add list leads to the App Store while the Space has nothing a card can show.

## Components

One HTML document of at most 1 MiB per version; the last twenty versions stay. One JSON state of at most 1 MiB, the same in every place the component is shown.

### The frame

`GET /api/components/:id/frame` answers a page of ours that holds the component in a second sandboxed frame. The policy covers both: `sandbox allow-scripts allow-forms` and `default-src 'none'`, with inline scripts and styles and `data:` pictures, fonts and sound. The component has no origin, no cookie, no storage and no network. The page carries the policy as well as the header does, because the desktop client replaces that header on every page of a Space. The second frame is what stops it from carrying data away by navigating: a frame's navigation is checked against its parent's `frame-src`, which is `'none'`. A form tells the component of its `submit` and goes nowhere (`form-action 'none'`). Not covered by any policy Chrome has: a WebRTC connection.

### The bridge

`window.space` in a component:

| | |
| --- | --- |
| `space.state.get()` | the state, `null` at first |
| `space.state.set(value)` | replaces it, here and in every other place the component is shown |
| `space.onState(fn)` | calls `fn(state)` when it changed elsewhere |
| `space.send(text)` | puts at most 4000 characters into the conversation's message box as the person's draft, only while the person is in the frame; it is never sent by itself |
| `space.lang`, `space.theme` | `en` or `zh`, `light` or `dark` |

The theme's colours are there as custom properties: `--text`, `--muted`, `--accent`, `--on-accent`, `--link`, `--success`, `--warning`, `--danger`, `--hairline`, `--solid`, `--code-bg`. A change of theme or language draws the frame again. The body has the card's padding and a transparent ground; the document's own styles win.

⌘K and ⌘B (Ctrl on Windows and Linux) pressed in a component are the shell's search and rail, unless the component calls `preventDefault()` on them. No other key leaves the frame, and the shell takes the two only while the person is in it.

The page takes a message only from the component's own window and only in the shapes of `src/space/components/bridge.ts`.

**Links.** A component cannot leave its frame, so its bridge takes every click on a link (an `<a href>`, with or without `target`, or an `<area>`). An `http` or `https` address goes to the page, which shows the person the whole of it and opens it in a new tab when they agree: an address is a way to carry data out, so a component never opens one by itself, and may only ask just after the person pressed something in it. An address over 2000 characters and any other scheme do nothing; `#part` scrolls. A handler of the component that calls `preventDefault()` keeps the click for itself. `window.open` and `location` stay refused.

## Made widgets

An agent makes a widget from data, without an app behind it: the payload an app's widget source answers ([app-spec.md](app-spec.md#blocks-a-state-card-instead-of-a-list)), with a title, an emoji and a size, kept by the Space. It is in `GET /api/widgets` beside the apps' as `space/made-<id>`, `kind: "items"`, so it is hidden, resized, pinned and put on a dashboard like any of them, and the phone apps offer it for the Home Screen. Its `link` is the conversation it was made in, which `conversation` names too.

**The content** has `blocks`, `views` or `items`, and `asOf` and `staleAfter`. `items` may be left out: each block then gives one line, for a client without blocks. Without `asOf` the card says when the content was written. It goes through the same sanitizers as an app's, but what they would drop or cut is refused with the field's name (`blocks[1].tone must be positive, negative, warning or neutral`), since an agent reads the answer. So is half a character (an iPhone could then read no widget of the Space), and a control or reordering character. At most 32 KiB, 20 items and a hundred widgets.

**It is data.** Text is drawn as text, never as HTML. A link leads to an `http` or `https` address or to a place in this Space (`/#/talk/ID`, `/#/app/NAME`, `/#/dashboard/ID`, `/#/inbox` and the other pages); anything else is refused. The icon is one emoji, never an address.

**Checks.** A block may carry an `action` of kind `check`; `button` and `input` are refused, since no app is there to answer them. Ticking one is kept by the Space and shown as `done: true`; the same press again unticks it. The request says which state the person wants (`done`), so a card that is behind, as one on a phone's Home Screen may be, never undoes a tick made elsewhere. `space widget show` tells the agent what is ticked. New content replaces the old, and a tick stays on a check whose `id` is still there, unless the content says `done` itself. Only the person ticks.

**Keeping one current.** A widget shows what was last written; the page has a change at once, a phone within about half an hour, when it next reads. For one that should stay current the person gets a scheduled order ([orders.md](orders.md#scheduled-orders)) whose text says where the data comes from and runs `space widget update made-<id>`. Another agent than the widget's maker carries out that order (the Director, or the team member it hands the work to), so an agent of the Space (`space/…`) may also update a widget that a scheduled order of its topic names by `made-<id>`. The person wrote or approved that text. It may not delete the widget, and an app's agent never changes another agent's.

**On a hub.** A hub can neither make, change nor tick a peer's made widgets, also not with its token. A peer's made widgets are among its other widgets, as `<peer>/space/made-<id>`. Like every peer widget's their actions are left out, so the ticks are only on the machine that has them. Their links to a conversation or an app lead to the peer's, and a link to another page of that Space is left out.

### On a phone's Home Screen

The iPhone and Android apps show a widget of `GET /api/widgets` on the Home Screen: its first view, or its `items` when it has no blocks. They read it about every half hour; nothing is pushed to them.

An app that can do this says `data-client-widgets="1"` on the page's `<html>`. A widget's card in a conversation and on a dashboard then has **Add to Home Screen**, a link to `aispace://widget?id=<widget id>` (percent-encoded), which the app takes and opens its own page for adding it. In a conversation it is a button under the card, on a dashboard a picture in the card's corner. Only a tap follows it. In a browser and the desktop client nothing of this shows.

## A card in a conversation

A tool that prints `[[show component:<id>]]` (or `widget`, `dashboard`, `app`) alone on a line shows it there, live, with Pin and Open. Inside a sentence or a quoted string it is only words, so an agent may read a page or source that mentions one; examples write the id as `<id>`, which is never a card. A widget's links open its app beside the conversation ([where a card opens](#where-a-card-opens)). Pin lists the dashboards; a dashboard is pinned to the rail.

## Commands

`space dashboard list | cards | show | create | add | remove | move | rename | delete` `space component create | update | show | list | delete` and `space widget create | update | show | list | delete`; `create` and `show` end with the `[[show …]]` line. In an agent's turn they use its run token.

```bash
space component create "Trip budget" budget.html
space dashboard add home component:3f9a --size 2x3
space widget create "Shopping" shopping.json --size 2x1 --icon 🛒
```

## Who may call

| | The person | An agent's turn |
| --- | --- | --- |
| Read dashboards, components and made widgets | yes | yes |
| Make one; change a dashboard | yes | yes |
| Delete a dashboard; change or delete a component or a made widget | yes | only what its own agent made |
| Update a made widget for a scheduled order that names it | yes | an agent of the Space ([keeping one current](#made-widgets)) |
| Tick a check of a made widget | yes | no |
| The rail | yes | only with `space interface`, where the person can undo it ([interface.md](interface.md)) |
| A component's frame and state, the news stream | yes | no |

## Routes

| Route | |
| --- | --- |
| `GET`, `POST /api/dashboards` | the dashboards and the rail; make one `{title, items?}` |
| `PATCH`, `DELETE /api/dashboards/:id` | `{title?, items?, layout?, base?}`, `layout` being `page` or `canvas` |
| `PUT /api/dashboards/rail` | `{refs}` |
| `GET /api/dashboards/cards` | the ids of the apps and widgets a card can show |
| `GET /api/dashboards/watch` | server-sent events: dashboards changed, a component has a new version, a state changed, a made widget changed, the interface changed |
| `GET`, `POST /api/components` | the components; make one `{title, html}` |
| `GET`, `PATCH`, `DELETE /api/components/:id` | `?html=1[&version=N]` adds the HTML and the versions; `{title?, html?}` |
| `GET /api/components/:id/frame` | the component in its sandbox |
| `GET`, `PUT /api/components/:id/state` | `{state, by?}` |
| `GET`, `POST /api/made-widgets` | the made widgets without their content; make one `{title, payload, icon?, size?}` |
| `GET`, `PATCH`, `DELETE /api/made-widgets/:id` | one with its content and ticks; `{title?, icon?, size?, payload?}` |
| `POST /api/widgets/space/made-<id>/action` | `{action, done?}`: sets a check as `done` says, or without it ticks or unticks it; answers the card |

## Data

`space.db`: `dashboards`, `dashboard_rail`, `components`, `component_versions`, `made_widgets`.
