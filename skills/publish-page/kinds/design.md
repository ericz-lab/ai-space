# Design pages: several screens on one canvas

Use when: several screens, states or variants of a UI to look at side by side (a flow, a component in its states, phone and desktop, alternatives).
Words: design, mockups, screens, artboards, boards, variants, UI states; 设计稿, 画板, 多个界面放在一起看, 几个方案对比.

When the work is several screens, states or variants to compare side by side (a component in
its states, a flow of screens, desktop and phone versions, three directions for a card), publish a
**design page** instead of one long page. Its folder has `canvas.json` at the root (no index.html
needed) and one ordinary HTML file per board. W-Pages shows the boards on an infinite canvas,
each live at its own size, with pan, zoom, a link per board and comments per board. A single page,
report or document stays an ordinary page.

```
cards/
  canvas.json
  chat-card.html
  states/empty.html
  states/error.html
```

```json
{
  "title": "Chat cards",
  "boards": [
    { "id": "chat-card", "title": "Card in a conversation", "file": "chat-card.html", "w": 640, "h": 400, "section": "Cards" },
    { "id": "empty", "title": "Empty", "file": "states/empty.html", "w": 480, "h": 320, "section": "States" },
    { "id": "error", "title": "Error", "file": "states/error.html", "w": 480, "h": 320, "section": "States" }
  ]
}
```

- `boards` is the only required list; each board needs `id` (letters, digits, `-`, `_`; stable:
  comments are pinned to it), `file` (an HTML file of the folder), `w` and `h` (40–8000 px: the
  size the design is drawn at, e.g. 390×844 for a phone, 1440×900 for a desktop screen). `title`
  is the label above the board; `section` groups boards under a heading, in the order sections
  first appear.
- Leave out `x`/`y`: the canvas lays boards out in rows by section. Order the list the way it
  should read. Give `x`/`y` only to place a board exactly.
- Optional `pages: [{ "id": "flow", "name": "Flow" }, ...]` with `"page": "flow"` on boards puts
  groups on separate canvas pages (alternatives, separate flows). Without it there is one canvas.
- Each board file is a complete, self-contained HTML document styled for exactly its `w`×`h` (no
  scrolling unless that is the point; `100vh` is the board's height). Shared CSS may be a file
  next to them, linked relatively. Boards are drawn live, so scripts, hover styles and fonts work.
- Publish the folder like any page: `space pages publish ./cards --name chat-cards`. Errors name
  the problem (`canvas_file_missing`, `canvas_bad_size`, `canvas_duplicate_board`, …).
- To change one board, edit its file (and canvas.json only to add, remove, resize or reorder
  boards) and publish the folder again under the same name.
