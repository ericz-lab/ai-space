# Dashboards and components

A dashboard is a page of cards in the shell ([unified-shell.md](unified-shell.md)): widgets, whole apps, components, conversations and links to other dashboards. A component is a small interactive page an agent makes. Code: `src/space/dashboards/`, `src/space/components/`, `src/cli/dashboard.ts`, `src/cli/component.ts`, `src/web/shell/`.

## The first dashboards

The first read makes them from the panel's screens, which stay as they are:

- **Home** holds the home screen's widgets, or the first six widgets when it has none.
- Every other screen becomes a dashboard with its widgets, and its apps as icons.
- **The rail** starts with Home, the Space Assistant, the Director, the Engineer, then the home screen's first apps, ten entries in all. An app that is installed later, by the person or an agent, joins its end.

Home cannot be deleted. Deleting a dashboard or a component takes it off the rail and every dashboard.

## Cards

A dashboard has four columns; a row is 132 px. A card is `w` columns by `h` rows, at most 4 by 8.

| Ref | Shows | Size when none is given |
| --- | --- | --- |
| `widget:<app>/<name>` | the panel's widget card, with its refresh and actions | the widget's own: `1x1` is 1 by 2, `2x2` is 2 by 4 |
| `app:<app>` | its icon at 1 by 1, the app itself when larger | 1 by 1 |
| `component:<id>` | the component | 2 by 2 |
| `conversation:<id>` | who answers, its title and its state | 1 by 1 |
| `dashboard:<id>` | a link | 1 by 1 |

A peer's app or widget has the peer's name in front (`app:david/todo`). A new card must exist; one already there stays when its app is away, and says so.

A change carries `base`, the `updatedAt` it was made on. If the dashboard changed since, the answer is 409 with the present one, and the page and the command make their change again on that. So a person and an agent never undo each other's cards.

## The page

Four columns, two below 860 px, one below 520 px. **Edit** adds, removes, renames and deletes; a card is moved by dragging (a finger holds it for a moment first) or with the arrow keys, and resized at its corner or with Shift and the arrow keys. Every change saves by itself.

**Whole apps.** Four run at once; the others show their icon with Open, and opening one lets go of the one opened longest ago. An app runs in a frame only when it is on the page's own site, because its sign-in cookie is `SameSite=Strict`. Measured in Chrome 2026-12-24:

| The shell at | The app at | Cookie in the frame |
| --- | --- | --- |
| `127.0.0.1` or `localhost` | `<label>.localhost` (an installed app on this machine) | not sent |
| `localhost` | `127.0.0.1` | not sent |
| `127.0.0.1` | `127.0.0.1` | sent |
| a host of a domain | another host of that domain | sent |

An installed app also opens through the gateway's sign-in page, which refuses every frame (`frame-ancestors 'none'` in `src/space/packages/gateway.ts`), so it is offered in a tab on every host for now.

## Components

One HTML document of at most 1 MiB per version; the last twenty versions stay. One JSON state of at most 1 MiB, the same in every place the component is shown.

### The frame

`GET /api/components/:id/frame` answers a page of ours that holds the component in a second sandboxed frame. The policy covers both: `sandbox allow-scripts` and `default-src 'none'`, with inline scripts and styles and `data:` pictures, fonts and sound. The component has no origin, no cookie, no storage and no network. The page carries the policy as well as the header does, because the desktop client replaces that header on every page of a Space. The second frame is what stops it from carrying data away by navigating: a frame's navigation is checked against its parent's `frame-src`, which is `'none'`. Not covered by any policy Chrome has: a WebRTC connection.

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

The page takes a message only from the component's own window and only in the shapes of `src/space/components/bridge.ts`.

## A card in a conversation

A tool that prints `[[show component:ID]]` (or `widget`, `dashboard`, `app`) shows it there, live, with Pin and Open. Pin lists the dashboards; a dashboard is pinned to the rail.

## Commands

`space dashboard list | cards | show | create | add | remove | move | rename | delete` and `space component create | update | show | list | delete`; `create` and `show` end with the `[[show …]]` line. In an agent's turn they use its run token.

```bash
space component create "Trip budget" budget.html
space dashboard add home component:3f9a --size 2x3
```

## Who may call

| | The person | An agent's turn |
| --- | --- | --- |
| Read dashboards and components | yes | yes |
| Make one; change a dashboard | yes | yes |
| Delete a dashboard; change or delete a component | yes | only what its own agent made |
| The rail, a component's frame and state, the news stream | yes | no |

## Routes

| Route | |
| --- | --- |
| `GET`, `POST /api/dashboards` | the dashboards and the rail; make one `{title, items?}` |
| `PATCH`, `DELETE /api/dashboards/:id` | `{title?, items?, base?}` |
| `PUT /api/dashboards/rail` | `{refs}` |
| `GET /api/dashboards/cards` | the ids of the apps and widgets a card can show |
| `GET /api/dashboards/watch` | server-sent events: dashboards changed, a component has a new version, a state changed |
| `GET`, `POST /api/components` | the components; make one `{title, html}` |
| `GET`, `PATCH`, `DELETE /api/components/:id` | `?html=1[&version=N]` adds the HTML and the versions; `{title?, html?}` |
| `GET /api/components/:id/frame` | the component in its sandbox |
| `GET`, `PUT /api/components/:id/state` | `{state, by?}` |

## Data

`space.db`: `dashboards`, `dashboard_rail`, `components`, `component_versions`.
