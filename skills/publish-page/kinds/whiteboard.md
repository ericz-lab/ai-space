# Whiteboard pages: notes, shapes and arrows on an infinite board

Use when: thinking laid out in space rather than read top to bottom: a brainstorm or retro with sticky notes grouped in frames, a flowchart, an architecture or system diagram, a mind map, a user journey, a workshop board.
Words: whiteboard, board, brainstorm, sticky notes, retro, flowchart, diagram, architecture diagram, mind map, user journey; 白板, 头脑风暴, 便利贴, 复盘, 流程图, 架构图, 思维导图, 用户旅程.

A **whiteboard page** is a folder with `board.json` at its root (no index.html) and, optionally,
image files it shows. W-Pages draws it as an infinite board with pan, zoom, a frames outline, a
link per item and SVG/PNG export; people comment on a note, a shape, a frame, a connector or a
spot on the board. Not for pixel-exact UI screens (use a design page), slides or a long document.

## A complete example

```json
{
  "title": "Checkout retro",
  "items": [
    { "id": "head", "type": "group", "layout": "column", "gap": 12, "items": [
      { "id": "title", "type": "text", "text": "Checkout retro — sprint 14", "size": "title", "bold": true },
      { "id": "sub", "type": "text", "text": "What we keep, what hurt, what we try next.", "color": "gray", "w": 700 }
    ] },
    { "id": "columns", "type": "group", "layout": "row", "items": [
      { "id": "keep", "type": "frame", "title": "Keep", "color": "green", "columns": 2, "items": [
        { "id": "k1", "type": "note", "color": "green", "text": "Daily demo at 4 pm" },
        { "id": "k2", "type": "note", "color": "green", "text": "Feature flags on every PR" }
      ] },
      { "id": "hurt", "type": "frame", "title": "Hurt", "color": "pink", "columns": 2, "items": [
        { "id": "h1", "type": "note", "color": "pink", "text": "Payment sandbox down twice" },
        { "id": "h2", "type": "note", "color": "pink", "text": "Late design changes" }
      ] }
    ] },
    { "id": "flow", "type": "frame", "title": "Retry flow", "layout": "flow", "items": [
      { "id": "pay", "type": "shape", "shape": "pill", "text": "Pay", "color": "blue" },
      { "id": "ok", "type": "shape", "shape": "diamond", "text": "Card accepted?" },
      { "id": "done", "type": "shape", "text": "Show receipt" },
      { "id": "retry", "type": "shape", "text": "Offer another card" }
    ] },
    { "id": "c1", "type": "connector", "from": "pay", "to": "ok", "route": "elbow" },
    { "id": "c2", "type": "connector", "from": "ok", "to": "done", "route": "elbow", "label": "yes" },
    { "id": "c3", "type": "connector", "from": "ok", "to": "retry", "route": "elbow", "label": "no" },
    { "id": "c4", "type": "connector", "from": "retry", "to": "pay", "route": "elbow", "dashed": true }
  ]
}
```

## The items

Every item has an `id` (letters, digits, `-`, `_`, up to 40; unique on the board; keep it when you
edit: comments are pinned to it) and a `type`:

| type | fields |
| --- | --- |
| `note` | sticky note: `text`, `color` (default yellow), `size`; 200×200 unless `w`/`h`, taller when the words need it |
| `text` | words with no box: `text`, `size` (`small` 14, `body` 18, `large` 28, `title` 44), `color` (an ink), `bold`, `align` (left, center, right), `w` to wrap at that width |
| `shape` | `shape`: `rect`, `rounded` (default), `pill`, `ellipse`, `diamond`; `text`, `color` (a fill; none: plain), `stroke` (an ink), `size` |
| `frame` | a titled region: `title`, `color`, `items`, and how it lays them out (below) |
| `group` | like a frame with no box or title: only to lay items out (a row of frames, a heading block) |
| `connector` | arrow: `from`, `to` (an item id, or a point `[x, y]` on the board), `route` (`straight` default, or `elbow`), `label`, `arrow` (`end` default, `start`, `both`, `none`), `dashed`, `color` (an ink; default gray) |
| `image` | `file` (png, jpg, gif, webp, svg, avif in the folder), `alt`, `w` or `h` (the other from the file; none: its own size, at most 480) |
| `stroke` | pen line: `points` `[[x, y], ...]` (relative to its `x`, `y`), `color`, `width` (1–40, default 4) |

Fills (`note`, `shape`, `frame`): yellow, orange, pink, green, blue, purple, gray, white. Inks (text,
connectors, strokes, outlines): ink, gray, red, orange, green, blue, purple. Either also takes
`#rrggbb`, which does not follow the dark theme, so prefer names. Text is plain; `\n` breaks a
line. Use at most four colours with a meaning, and say the meaning in a frame title.

## Positions: let the layout place things

Writing coordinates by hand is where boards go wrong, so leave out `x`/`y` and let containers lay
out what they hold. The board itself is a container whose items go top to bottom (`layout`
`column`, gap 80); set `layout`, `gap`, `columns`, `direction` at the top of board.json to change it.

- `grid` (a frame's default): notes in rows of `columns` (default: about square). Brainstorms,
  retros, clusters of ideas: one frame per theme, notes inside.
- `row` / `column`: side by side or stacked, `gap` apart (frames 24, groups 48). A `group` with
  `layout: "row"` puts frames next to each other (a group's default when it holds frames).
- `flow`: a layered graph. Items are placed by the connectors between them, layer after layer,
  `direction` `right` (default) or `down`; cycles are fine; labelled connectors get more room.
  Use it for flowcharts, pipelines, architecture and mind maps (a root with branches, direction
  right). Connectors between items of different frames count for the frames when the frames
  themselves are in a flow container.
- `x`/`y` place an item exactly (board units = px at 100%); inside a frame or group they are
  relative to its top left (a frame's content starts at 32, 64). The layout does not move other
  items out of the way, so give positions only to everything in a container or to annotations
  laid over others (a stroke circling a note). `w`/`h` set a size; a frame never shrinks below
  what it holds.

Connectors can be written anywhere in `items` (inside a frame or at the top level); `elbow` makes
right-angle routes, best for flowcharts; an elbow running back to the left (a loop) goes around
underneath. Keep labels to a word or two.

## Boards placed by hand

People edit a board in W-Pages itself: they draw, move, write and connect, and it saves as they go.
A board changed that way has `"canvas": true` at its top: nothing is laid out any more, every item has its
`x`, `y`, `w` and `h`, and the order in `items` is the drawing order (the last one is on top). When you
edit such a board, export it first (`space pages export <name>`: your own copy lacks the hand edits),
give new items places of their own in a free spot, and leave the others where they are. For a new
board leave `canvas` out and let the layout place things.

Any item also takes `rotation` (degrees), `opacity` (10 to 99), `locked`, `group` (items with the
same name move together) and `px` (font size), and

- `shape` has more kinds: `triangle`, `pentagon`, `hexagon`, `octagon`, `star`, `rhombus`,
  `rhombus-left`, `trapezoid`, `arrow-right`, `arrow-left`, `arrow-up`, `arrow-down`, `cloud`, `heart`,
  `x-box`, `check-box`; and `fill` (`none`, `paper`, `tint`, `hatch`, `solid`, in the `stroke` ink);
- lines take `dash` (`solid`, `dashed`, `dotted`, `draw`: as if drawn by hand) and, on shapes and
  connectors, `line` (the width);
- `image` takes `crop` (`[left, top, right, bottom]`, fractions of the picture), `stroke` takes
  `straight` and `highlight`; a `frame` takes `heading: "above"` and `clip`.

## Publishing and editing

```bash
space pages publish ./retro --name checkout-retro
```

Errors name the problem: `whiteboard_invalid` (with the field), `whiteboard_duplicate_id`,
`whiteboard_unknown_item` (a connector's end), `whiteboard_file_missing` (an image's file). To
change the board, edit board.json (keep ids, give new items new ids) and publish the folder again
under the same name. A comment names the item's type, words, id and frame, or a point on the board
with the frame it is in and the item nearest it. The page has `#item-<id>` links, and
`_k/board.svg` (and `_k/board-dark.svg`) is the whole board as one picture.
