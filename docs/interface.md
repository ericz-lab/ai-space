# Interface

How the shell looks and what stands where, changed by the person in Settings or by asking an agent ("make it green", "only apps in the rail", "put today's todos at the bottom of the rail"). One document for the Space, so every browser shows the same. Code: `src/space/interface/` (the shapes in `types.ts`), drawn by `src/web/shell/`.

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

## The way back

- Every change of an agent shows a notice with **Undo**. The last 20 changes can be undone one after another, in Settings, Appearance or by asking.
- **Restore defaults** takes everything back, and can itself be undone.
- `/?interface=default` opens the shell without any of this, for a layout that cannot be used.
