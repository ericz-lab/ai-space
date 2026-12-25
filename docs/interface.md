# Interface

How the shell looks and what stands where, changed by the person in Settings or by asking an agent ("make it green", "only apps in the rail", "put today's todos at the bottom of the rail"). One document for the Space, so every browser shows the same. Code: `src/space/interface/` (the shapes in `types.ts`), `src/cli/interface.ts`, drawn by `src/web/shell/`.

## Three layers

| Layer | What | Held to |
| --- | --- | --- |
| Look | a theme or four colours for light and for dark, text size, density, corners | colours must be readable (below) |
| Layout | the rail's side, width, entries and sections; what opens first; the start page's question and shortcuts | New, Search and Settings always stay |
| Parts | an app's widget or a component an agent wrote, in one of four places | a sandboxed frame, as on a dashboard |

An agent never changes the shell's own code for this. A plugin that runs in the page, as Pi Roam's do, could break every page and act as the owner; a part can break only itself.

**Places**: `rail-top` (under New), `rail-bottom` (above All, Inbox and Settings), `start` (under the start box) and `talk` (above a conversation's message box). Three parts a place, 40 to 480 px high. A narrow rail hides its parts.

## Colours

A scheme's colours are four: `ground`, `sheet`, `text` and `accent`; the rest is derived (`palette.ts`). A set is refused, with the pair and its ratio, when text on either surface is under 7:1, secondary text or the accent is under 4.5:1 on the sheet, or the sheet of a light scheme is dark or the other way round. Red, amber and green keep their meaning in every set.

With no `theme` and no colours each browser keeps its own choice of Settings, Appearance. One set here holds for all of them. Light, dark or following the system stays the browser's.

## Text size and spacing

Text size is the zoom of the whole page (`src/web/shell/interface.css`), 0.92, 1, 1.12 or 1.25, so everything keeps its proportions, frames included; a phone stops at 1.17, which leaves 320 px. Terminals and the remote desktop have their own scale. CSS that counts in `vw` or `dvh` divides by `--sh-zoom`, and code that mixes a pointer's position with a style's px divides by `pageZoom()` (`src/web/zoom.ts`). Spacing changes the height of rows and controls and the gaps of lists and conversations.

## In the browser

The page keeps the last answer (`shell-interface` in `localStorage`) and paints it before the first frame, beside the browser's own choice and never in it. The old panel at `/classic`, the desktop client and the phone apps do not read it. While the Space has a theme or colours, the Theme row of Settings, Appearance is the Space's; "Each browser's own" gives it back.

## The way back

- Every change of an agent shows a notice with **Undo**. What one turn changed step by step is one change and goes back at once. The last 20 can be undone one after another, in Settings, Appearance or by asking.
- **Restore defaults** puts look, layout and parts back, and can itself be undone. The rail's pinned entries have no default and stay.
- `/?interface=default` opens the shell without any of this, for a layout that cannot be used. The parameter stays in the address until Leave or Restore defaults. A document the page cannot be drawn with is left out the same way.

## History

Each change keeps the interface as it was, who made it (an agent, or the person) and what it touched. A change that changes nothing leaves no entry.

- **The rail's pinned entries** stay the dashboards' ([dashboards.md](dashboards.md)). A change here may set them too; both are written, and undone, together. What the person pinned or took off since stays so.
- **A deleted component** leaves its places, and a deleted dashboard is not opened any more. An undo does not bring them back. A widget keeps its place while its app or its machine is away.
- **A change carries `base`**, the `rev` it was made on. If the interface changed since, the answer is 409 with the present one, and the page and the command make their change again on that. The pinned entries, when the person moves them in the rail, do not raise `rev`.
- **A document of another version** is read field by field: what does not hold gets its default.

## Commands

`space interface show | set | rail | add | remove | undo | reset`; `--help` has every field, place and rule. In an agent's turn they use its run token, and run without the runtime's approval, as the dashboards' do.

```bash
space interface set --theme plain --light "ground=#f3f7f4,sheet=#ffffff,text=#16211b,accent=#1f7a4d"
space interface set --density compact --hide inbox,all --title default
space interface rail add app:calendar --at 1
space interface add rail-bottom component:3f9a --height 200
```

## Routes

Who may call is as for the dashboards ([dashboards.md](dashboards.md#who-may-call)): the person, also through their hub, and an agent's turn. An app's token or another Space's is refused. Each answers `{ok, interface, rail, rev, changes}` after it. What is refused names the field (400).

| Route | |
| --- | --- |
| `GET /api/interface` | the interface, the pinned entries, and the changes that can be undone, newest first |
| `PATCH /api/interface` | `{look?, layout?, parts?, rail?, base?}`: only the named fields of `look` and `layout` change; `parts` and `rail` are whole lists. 409 with the present one as `view` when `base` is old |
| `POST /api/interface/undo` | `{base?}`: takes the newest change back; 409 when there is none |
| `DELETE /api/interface` | the defaults again |

`GET /api/dashboards/watch` tells the open pages with `{type: "interface", rev}`.

## Data

`space.db`: `interface` (one row), `interface_changes`.
